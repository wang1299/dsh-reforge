import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { digest } from '../src/domain.js';
import { recoverRepair } from '../src/repair-recovery.js';
import { benchmarkRoot, checkRepair } from './repair-benchmark.js';
import { repairCorpus, type RepairCase } from './repair-corpus.js';
import { modelIdentity, withLocalModel, type Infer, type ModelRuntime } from './repair-model.js';
import { codeArgument, patchPrompt } from './repair-trajectories.js';
import { studyChildEnvironment, type StudyExecutionPort } from './study-bounded-python.js';
import { StudyValidationError } from './study-admission.js';
import { studyRepository } from './study-owned-path.js';

const actions = ['swap_adjacent', 'capture_result', 'guard_on_result', 'temporary_mark', 'cleanup_finally',
  'consume_on_success', 'snapshot_membership', 'explicit_false', 'guard_unseen', 'batch_distinct', 'guard_nonnull'] as const;
const edit = z.object({ action: z.enum(actions), code: z.string().min(1).max(4096) }).strict();
type Edit = z.infer<typeof edit>;
const protocol = z.array(edit).max(5);
const worker = join(studyRepository, 'scripts/repair-edits.py');
export const regressionCases = repairCorpus.filter(c => c.split === 'test');

export function enumerateEdits(root: string, source: string): Edit[] {
  const stdout = execFileSync(process.env.EVOLVE_PYTHON || 'python',
    ['-I', '-B', '-X', 'utf8', worker], { input: JSON.stringify({ source }), encoding: 'utf8',
      windowsHide: true, timeout: 15000, maxBuffer: 32768, cwd: root, env: studyChildEnvironment(root) });
  const edits = protocol.parse(JSON.parse(stdout));
  if (new Set([source, ...edits.map(e => e.code)]).size !== edits.length + 1) throw new Error('Duplicate structural edit');
  return edits;
}

export interface Attempt {
  method: 'fixed' | 'rank' | 'generate'; action: Edit['action'] | 'generate'; patch: string;
  status: 'admission' | 'behavior' | 'duplicate' | 'passed'; input: number; output: number; failed: string[];
}

export function selectionPrompt(task: Pick<RepairCase, 'prompt' | 'before'>, edits: Edit[], feedback: string) {
  const menu = edits.map((e,i) => String.fromCharCode(65 + i) + '. ' + e.action + '\n' + e.code).join('\n');
  return 'Choose the correct Python fix. Respect ordering, side effects and return values. Reply with the letter only.\n'
    + 'Goal: ' + task.prompt + '\nOriginal:\n' + task.before + '\n' + feedback + '\nOptions:\n' + menu;
}

export async function searchRepair(root: string, execution: StudyExecutionPort, item: RepairCase,
  infer?: Infer, enumerate: typeof enumerateEdits = enumerateEdits, admissionHint?: string) {
  const start = performance.now();
  const original = await checkRepair(root, execution, item, item.before);
  if (!original.failed.length) throw new Error('Not reproduced');
  const pool = enumerate(root, item.before);
  const offered = pool.map(e => ({ action: e.action, patch: digest(e.code) }));
  const attempts: Attempt[] = [];
  const tried = new Set([digest(item.before)]);
  let feedback = '';
  for (let slot = 0; slot < 2; slot++) {
    let input = 0, output = 0, code: string, action: Attempt['action'], method: Attempt['method'];
    if (pool.length) {
      let index = 0;
      method = 'fixed';
      if (infer && pool.length > 1) {
        const labels = pool.map((_, i) => String.fromCharCode(65 + i));
        const choice = await infer(selectionPrompt(item, pool, feedback), labels);
        index = labels.indexOf(choice.answer);
        if (index < 0) throw new Error('Invalid selector output');
        input = choice.input; output = choice.output; method = 'rank';
      }
      const proposal = pool.splice(index, 1)[0]!;
      action = proposal.action; code = proposal.code;
    } else {
      if (!infer) break;
      const answer = await infer(patchPrompt(item, feedback));
      input = answer.input; output = answer.output; code = codeArgument(answer.answer);
      method = action = 'generate';
    }
    const patch = digest(code);
    const attempt: Attempt = { method, action, patch, input, output, status: 'duplicate', failed: [] };
    attempts.push(attempt);
    if (tried.has(patch)) {
      feedback = 'The previous proposal was identical to code that already failed. Propose a different edit.';
      continue;
    }
    tried.add(patch);
    try {
      if (!code.startsWith(item.before.split('\n')[0]! + '\n'))
        throw new StudyValidationError('rejected', { schema: 1, rule: 'function_shape', node: 'FunctionDef' });
      const result = await checkRepair(root, execution, item, code);
      attempt.failed = result.failed;
      attempt.status = result.failed.length ? 'behavior' : 'passed';
      if (attempt.status === 'passed') break;
      feedback = recoverRepair('behavior', 1, undefined, result.failed).guidance;
    } catch (error) {
      if (!(error instanceof StudyValidationError) || error.kind !== 'rejected') throw error;
      attempt.status = 'admission';
      feedback = admissionHint ?? recoverRepair('admission', 1, error.diagnostic).guidance;
    }
    if (Buffer.byteLength(code) <= 4096) feedback += '\nPrevious failed proposal:\n' + code;
  }
  return { id: item.id, contractDigest: original.contractDigest, offered, attempts,
    accepted: attempts.at(-1)?.status === 'passed', elapsedMs: Math.round(performance.now() - start) };
}

async function main() {
  const [mode, ...extra] = process.argv.slice(2);
  if (extra.length || (mode !== 'static' && mode !== 'guided')) throw new Error('Choose static or guided');
  const { root, execution } = await benchmarkRoot();
  console.log('Local search', root);
  const model = process.env.REFORGE_MODEL!;
  const manifest = { mode, cases: regressionCases.map(c => c.id), corpus: digest(JSON.stringify(repairCorpus)),
    editor: digest(await readFile(worker)), model: mode === 'guided' ? await modelIdentity(model) : null, limit: 2 };
  await writeFile(join(root, 'plan.json'), JSON.stringify(manifest), { flag: 'wx' });
  const run = async (infer?: Infer, runtime?: ModelRuntime) => {
    const traces = [];
    for (const item of regressionCases) {
      const trace = await searchRepair(root, execution, item, infer);
      traces.push(trace);
      await writeFile(join(root, trace.id + '.json'), JSON.stringify(trace), { flag: 'wx' });
      console.log(item.id, trace.attempts.map(a => a.action + '/' + a.status).join(' -> ') || 'abstained');
    }
    await writeFile(join(root, 'search.json'), JSON.stringify({ manifest, runtime, traces }, null, 2), { flag: 'wx' });
    console.log(mode, 'accepted', traces.filter(t => t.accepted).length, '/', traces.length);
  };
  if (mode === 'guided') await withLocalModel(root, model, run);
  else await run();
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
