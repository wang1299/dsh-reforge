import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { digest, hashSchema } from '../src/domain.js';
import { modelIdentity, withLocalModel, type Infer } from './repair-model.js';
import { enumerateEdits, searchRepair } from './repair-search.js';
import type { RepairCase } from './repair-corpus.js';
import { StudyValidationError } from './study-admission.js';
import { studyChildEnvironment, type StudyExecutionPort } from './study-bounded-python.js';
import { ownedStudyPath, studyRepository } from './study-owned-path.js';

const frozen = '61111b3d7fb4d6cd43da7e086a11b1f087bd37a88327f2cb8bf077391e699377';
const editor = '1fbaa725419bd3b92df16655b5b35251ac0980f913bf3b24f95c91d2e8159c51';
const worker = join(studyRepository, 'scripts/public-repair-worker.py');
const base = join(studyRepository, '.probe-work/public-repair');
const outcome = z.enum(['pass', 'exception', 'limit', 'mismatch']);
const taskSchema = z.object({
  id: z.string().regex(/^(?:quixbugs-[a-z_]+|humanevalfix-\d+)$/), name: z.string().regex(/^[A-Za-z][A-Za-z0-9_]*$/),
  signature: z.string().max(512), prompt: z.string().min(1).max(1500), before: z.string().min(1).max(1024),
  tests: z.array(z.string()).min(3).max(256), online: z.array(z.number().int().nonnegative()).length(2),
  original: z.array(outcome), referenceHash: hashSchema,
}).strict().refine(t => t.original.length === t.tests.length && t.online.every(i => i < t.tests.length)
  && new Set(t.online).size === 2 && t.original[t.online[0]!] !== 'pass');
export type PublicTask = z.infer<typeof taskSchema>;
const dataSchema = z.object({
  sources: z.array(z.string().regex(/^[0-9a-f]{40}$/)).length(2), version: z.literal(1),
  inventory: z.record(z.string(), z.object({ total: z.number(), eligible: z.number(), excluded: z.record(z.string(), z.number()) })),
  cases: z.array(taskSchema).length(20),
}).strict();
const reply = z.object({ limits: z.enum(['windows-job', 'linux-rlimit']), status: z.enum(['rejected','graded']),
  outcomes: z.array(outcome).max(256) }).strict();
export async function loadPublicTasks() {
  const bytes = await readFile(await ownedStudyPath(join(base, frozen + '.json')));
  if (digest(bytes) !== frozen || digest(await readFile(join(studyRepository, 'scripts/repair-edits.py'))) !== editor)
    throw new Error('Changed dataset or structural editor');
  return dataSchema.parse(JSON.parse(bytes.toString('utf8')));
}

export function gradePublic(root: string, item: PublicTask, code: string, final: boolean) {
  const tests = final ? item.tests : item.online.map(i => item.tests[i]!);
  if (Buffer.byteLength(code) > 4096) throw new StudyValidationError('rejected');
  const stdout = execFileSync(process.env.EVOLVE_PYTHON || 'python', ['-I', '-S', '-B', worker], {
    input: JSON.stringify({ code, name: item.name, signature: item.signature, tests }), encoding: 'utf8',
    cwd: root, env: studyChildEnvironment(root), windowsHide: true, maxBuffer: 16384, timeout: 16000 });
  const verdict = reply.parse(JSON.parse(stdout));
  if (verdict.status === 'rejected') throw new StudyValidationError('rejected');
  if (verdict.outcomes.length !== tests.length) throw new Error('Incomplete evaluation');
  return verdict.outcomes;
}

const hint = 'Rejected by the validator. Keep the original signature. Use one Python function, basic built-ins, no imports or helpers.';
type Trace = Awaited<ReturnType<typeof searchRepair>>;
type Arm = { trace: Trace; selected: string | null };
type Menu = ReturnType<typeof enumerateEdits>;

async function executeArm(root: string, task: PublicTask, menu: Menu, infer?: Infer): Promise<Arm> {
  const marker = '# Public input digest ' + digest(JSON.stringify(task.online.map(i => task.tests[i]))) + '\n';
  const fixture: RepairCase = { id: task.id, family: task.id.split('-')[0]!, split: 'test',
    prompt: task.prompt, before: task.before, reference: '', checks: marker };
  const codes = new Map<string,string>();
  const port: StudyExecutionPort = {
    kind: 'bounded-study-v1',
    validate(code) { if (Buffer.byteLength(code) > 4096) throw new StudyValidationError('rejected'); },
    async run(project, tests) {
      const code = await readFile(await ownedStudyPath(join(project, 'target.py')), 'utf8');
      if (await readFile(await ownedStudyPath(join(tests, 'test_contract.py')), 'utf8') !== marker)
        throw new Error('Test binding changed');
      const states = gradePublic(root, task, code, false);
      if (code === task.before && states.some((s,i) => s !== task.original[task.online[i]!])) throw new Error('Baseline drift');
      const failures = states.filter(s => s !== 'pass').length;
      if (!failures) codes.set(digest(code), code);
      return { exitCode: failures ? 1 : 0, tests: 2, failures, errors: 0, skipped: 0, timedOut: false, summary: '', durationMs: 0,
        cases: states.map((s,i) => ({ id: i ? 'test_contract' : 'test_boundary', status: s === 'pass' ? 'passed' : 'failed' })) };
    },
  };
  const trace = await searchRepair(root, port, fixture, infer, () => structuredClone(menu), hint);
  const selected = trace.accepted ? codes.get(trace.attempts.at(-1)!.patch) : null;
  if (selected === undefined) throw new Error('Missing patch receipt');
  return { trace, selected };
}

function audit(root: string, task: PublicTask, arm: Arm) {
  const { trace, selected } = arm;
  const grades = selected === null ? null : gradePublic(root, task, selected, true);
  if (grades && task.online.some(i => grades[i] !== 'pass')) throw new Error('Online acceptance not reproduced');
  return { attempts: trace.attempts, online: trace.accepted, passed: grades !== null && grades.every(s => s === 'pass'),
    failedExtra: grades?.filter(s => s !== 'pass').length ?? null };
}

export async function publicTask(root: string, task: PublicTask, infer: Infer, enumerate = enumerateEdits) {
  const menu = enumerate(root, task.before);
  const direct = await executeArm(root, task, [], infer);
  const fixed = await executeArm(root, task, menu);
  const guided = menu.length ? await executeArm(root, task, menu, infer) : direct;
  // All proposals have been selected before any full-suite result is available.
  const directResult = audit(root, task, direct);
  return { id: task.id, checks: task.tests.length, originalFailures: task.original.filter(o => o !== 'pass').length,
    testDigest: digest(JSON.stringify(task.tests)), sourceDigest: digest(task.before), offered: fixed.trace.offered,
    direct: directResult, fixed: audit(root, task, fixed),
    guided: menu.length ? audit(root, task, guided) : directResult, reused: !menu.length };
}

type Row = Awaited<ReturnType<typeof publicTask>>;
type MetricRow = Pick<Row, 'id' | 'reused'> & { offered: readonly unknown[] } & Record<'direct' | 'fixed' | 'guided',
  { online: boolean; passed: boolean; attempts: Pick<Row['direct']['attempts'][number], 'input' | 'output' | 'method' | 'status'>[] }>;
export function publicMetrics(rows: MetricRow[]) {
  const totals = (key: 'direct' | 'fixed' | 'guided') => {
    const arms = rows.map(r => r[key]);
    const attempts = arms.flatMap(a => a.attempts);
    const actual = rows.flatMap(r => key === 'guided' && r.reused ? [] : r[key].attempts);
    return { online: arms.filter(a => a.online).length, passed: arms.filter(a => a.passed).length,
      calls: attempts.filter(a => a.method !== 'fixed').length, physicalCalls: actual.filter(a => a.method !== 'fixed').length,
      input: attempts.reduce((n,a) => n + a.input, 0), output: attempts.reduce((n,a) => n + a.output, 0),
      executions: attempts.filter(a => a.status === 'behavior' || a.status === 'passed').length,
      rejected: attempts.filter(a => a.status === 'admission').length, duplicate: attempts.filter(a => a.status === 'duplicate').length };
  };
  return { tasks: rows.length, withMenu: rows.filter(r => r.offered.length).length, reused: rows.filter(r => r.reused).length,
    direct: totals('direct'), fixed: totals('fixed'), guided: totals('guided'),
    gained: rows.filter(r => r.guided.passed && !r.direct.passed).map(r => r.id),
    lost: rows.filter(r => !r.guided.passed && r.direct.passed).map(r => r.id) };
}

async function main() {
  if (process.argv.length !== 2 || process.env.REFORGE_ADAPTER) throw new Error('Run the frozen unadapted public pilot without arguments');
  const data = await loadPublicTasks();
  const root = await mkdtemp(join(await ownedStudyPath(base), 'run-'));
  console.log('Local public pilot', root);
  const model = process.env.REFORGE_MODEL!;
  const identity = await modelIdentity(model);
  if (identity !== 'a01136afdb2f50e58db7396ec439f84a2b9667454d496dba598b47ffb0de9388') throw new Error('Expected the ADR078 base model');
  const plan = { inputs: frozen, editor, worker: digest(await readFile(worker)), model: identity, sources: data.sources,
    cases: data.cases.map(t => t.id), inventory: data.inventory, proposals: 2 };
  await writeFile(join(root, 'plan.json'), JSON.stringify(plan), { flag: 'wx' });
  const rows: Row[] = [];
  const runtime = await withLocalModel(root, model, async (infer, settings) => {
    if (settings.device !== 'cuda' || settings.compute !== 'torch.bfloat16') throw new Error('Expected ADR078 CUDA NF4 BF16');
    for (const task of data.cases) {
      const row = await publicTask(root, task, infer);
      rows.push(row);
      await writeFile(join(root, row.id + '.json'), JSON.stringify(row), { flag: 'wx' });
      console.log(task.id, row.offered.length, row.direct.passed, row.fixed.passed, row.guided.passed);
    }
    return settings;
  });
  const summary = { all: publicMetrics(rows), quixbugs: publicMetrics(rows.slice(0,10)), humanevalfix: publicMetrics(rows.slice(10)) };
  await writeFile(join(root, 'report.json'), JSON.stringify({ plan, runtime, summary, rows }), { flag: 'wx' });
  console.log(JSON.stringify(summary.all));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
