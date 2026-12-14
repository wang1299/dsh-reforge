import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { digest } from '../src/domain.js';
import { recoverRepair } from '../src/repair-recovery.js';
import { benchmarkRoot, checkRepair } from './repair-benchmark.js';
import { readHoldout } from './repair-comparison.js';
import { repairCorpus, type RepairCase } from './repair-corpus.js';
import { withLocalModel, trainAdapter, modelIdentity, type Infer, type TrainingRow } from './repair-model.js';
import { StudyValidationError } from './study-admission.js';
import type { StudyExecutionPort } from './study-bounded-python.js';

export const patchPrompt = (item: Pick<RepairCase, 'prompt' | 'before'>, retry = '') =>
  'Repair this Python function, preserving its exact signature. ' + item.prompt +
  '\nCurrent code:\n' + item.before + '\n' + retry +
  '\nCall submit_patch(code) by returning just the complete replacement function in a single python code block. No imports, tests or explanations. Use simple loops and built-ins.';

export function codeArgument(text: string) {
  const block = /^```(?:python)?\s*\n([\s\S]*?)\n```$/.exec(text.trim());
  const code = (block?.[1] ?? text).trim();
  return code + '\n';
}

export async function runSyntheticRepair(root: string, execution: StudyExecutionPort, item: RepairCase,
  infer: Infer, adaptive: boolean, limit = 2) {
  const baseline = await checkRepair(root, execution, item, item.before);
  if (!baseline.failed.length) throw new Error('Failure not reproduced');
  const attempts: { status: string; patch: string; failed: string[]; input: number; output: number }[] = [];
  const rows: TrainingRow[] = [];
  let retry = '', acceptedCode: string | null = null;
  for (let index = 0; index < limit; index++) {
    const prompt = patchPrompt(item, retry);
    const { answer, input, output } = await infer(prompt);
    const code = codeArgument(answer), patch = digest(code);
    const receipt = { status: '', patch, failed: [] as string[], input, output };
    if (adaptive && (code === item.before || attempts.some(a => a.patch === patch))) {
      receipt.status = 'duplicate'; attempts.push(receipt);
      retry = 'The previous proposal was identical to code that already failed. Propose a different edit.';
      continue;
    }
    try {
      if (!code.startsWith(item.before.split('\n')[0]! + '\n')) throw new StudyValidationError('rejected', { schema: 1, rule: 'function_shape', node: 'FunctionDef' });
      const checked = await checkRepair(root, execution, item, code);
      receipt.failed = checked.failed;
      receipt.status = checked.failed.length ? 'behavior' : 'passed';
      if (!checked.failed.length) acceptedCode = code;
      if (receipt.status === 'passed' && item.split === 'train')
        rows.push({ split: 'train', accepted: true, prompt, completion: answer });
      retry = adaptive ? recoverRepair('behavior', limit - index - 1, undefined, checked.failed).guidance : 'Tests failed.';
    } catch (error) {
      if (!(error instanceof StudyValidationError) || error.kind !== 'rejected') throw error;
      receipt.status = 'admission';
      retry = adaptive ? recoverRepair('admission', limit - index - 1, error.diagnostic).guidance : 'Invalid code.';
    }
    attempts.push(receipt);
    if (receipt.status === 'passed') break;
    if (adaptive && Buffer.byteLength(code) <= 4096) retry += '\nPrevious failed proposal:\n' + code;
  }
  return { trace: { id: item.id, family: item.family, split: item.split, contractDigest: baseline.contractDigest,
    accepted: attempts.at(-1)?.status === 'passed', attempts }, rows, acceptedCode };
}

export function summarize(traces: Awaited<ReturnType<typeof runSyntheticRepair>>['trace'][]) {
  const attempts = traces.flatMap(t => t.attempts);
  const first = traces.filter(t => t.attempts[0]?.status === 'passed').length;
  const accepted = traces.filter(t => t.accepted).length;
  const retries = traces.filter(t => t.attempts.length > 1);
  const repeated = retries.filter(t => new Set(t.attempts.map(a => a.patch)).size < t.attempts.length).length;
  const ratio = (n: number, d: number) => d ? n / d : null;
  return { tasks: traces.length, first, accepted, recovered: accepted - first, initialFailures: traces.length - first,
    passAtOne: ratio(first, traces.length), recoveryRate: ratio(accepted - first, traces.length - first),
    callsPerPass: ratio(attempts.length, accepted), repeatedRate: ratio(repeated, retries.length), retries: retries.length, repeated,
    calls: attempts.length, inputTokens: attempts.reduce((n,a) => n + a.input, 0), outputTokens: attempts.reduce((n,a) => n + a.output, 0) };
}

export function badcases(traces: Awaited<ReturnType<typeof runSyntheticRepair>>['trace'][]) {
  const index = new Map<string, { id: string; category: string; count: number; regressionOnly: boolean; recovered: boolean }>();
  for (const trace of traces) for (const attempt of trace.attempts) {
    if (attempt.status === 'passed') continue;
    const key = digest(JSON.stringify([trace.id, trace.contractDigest, attempt.patch, attempt.status]));
    index.set(key, { id: trace.id, category: attempt.status, count: (index.get(key)?.count ?? 0) + 1,
      regressionOnly: trace.split !== 'train', recovered: trace.accepted });
  }
  return Object.fromEntries(index);
}

async function main() {
  const [mode, count = '10', steps = '8'] = process.argv.slice(2);
  const replay = mode === 'regress' ? await readHoldout(count) : undefined;
  if (!replay && (!['distill', 'evaluate', 'control'].includes(mode!) || !/^(?:[1-9]|10)$/.test(count) || !/^[1-9]\d{0,2}$/.test(steps) || Number(steps) > 512))
    throw new Error('Use distill|evaluate|control [cases per family 1..10] [steps 1..512], or regress run-XXXXXX');
  const training = mode === 'distill';
  const cases = repairCorpus.filter(c => replay ? replay.traces.some(t => !t.accepted && t.id === c.id)
    : c.split === (training ? 'train' : 'test') && Number(c.id.split('-').at(-1)) <= Number(count));
  if (!cases.length) throw new Error('No unresolved cases');
  const { root, execution } = await benchmarkRoot();
  const model = process.env.REFORGE_MODEL!;
  const teacher = training ? process.env.REFORGE_TEACHER || model : model;
  console.log('Local run', root);
  const adapter = training ? undefined : process.env.REFORGE_ADAPTER;
  const identity = await modelIdentity(model, adapter);
  const manifest = { mode, cases: cases.map(c => c.id), corpus: digest(JSON.stringify(repairCorpus)),
    baseModel: adapter ? await modelIdentity(model) : identity,
    teacher: teacher === model ? identity : await modelIdentity(teacher), model: identity, adapted: !!adapter };
  await writeFile(join(root, 'plan.json'), JSON.stringify(manifest), { flag: 'wx' });
  const traces: Awaited<ReturnType<typeof runSyntheticRepair>>['trace'][] = [], rows: TrainingRow[] = [];
  const elapsedMs: Record<string, number> = {};
  const runtime = await withLocalModel(root, teacher, async (infer, settings) => {
    for (const item of cases) {
      const start = performance.now();
      const result = await runSyntheticRepair(root, execution, item, infer, mode !== 'control');
      elapsedMs[item.id] = Math.round(performance.now() - start);
      traces.push(result.trace); rows.push(...result.rows);
      await writeFile(join(root, item.id + '.json'), JSON.stringify(result.trace), { flag: 'wx' });
      console.log(item.id, result.trace.attempts.map(a => a.status).join(' -> '));
    }
    return settings;
  }, adapter);
  const summary = summarize(traces);
  console.log(JSON.stringify(summary));
  await writeFile(join(root, 'report.json'), JSON.stringify({ manifest, runtime, summary, traces, elapsedMs }, null, 2), { flag: 'wx' });
  await writeFile(join(root, 'badcases.json'), JSON.stringify(badcases(traces), null, 2), { flag: 'wx' });
  if (training) {
    if (!rows.length) throw new Error('No accepted teacher demonstrations');
    const dataset = join(root, 'train.json');
    await writeFile(dataset, JSON.stringify(rows), { flag: 'wx', mode: 0o600 });
    await trainAdapter(root, model, rows, Number(steps));
    const receipt = JSON.parse(await readFile(join(root, 'adapter/training.json'), 'utf8'));
    if (receipt.samples !== rows.length || receipt.steps !== Number(steps)) throw new Error('Training receipt mismatch');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
