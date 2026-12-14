import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { digest, hashSchema } from '../src/domain.js';
import { benchmarkRoot, checkRepair } from './repair-benchmark.js';
import { parseHoldout } from './repair-comparison.js';
import { matchRuntime, runtimeSchema } from './repair-model.js';
import { repairCorpus, type RepairCase } from './repair-corpus.js';
import { regressionCases } from './repair-search.js';
import { auditCase } from './repair-search-audit.js';
import { ownedStudyPath, studyRepository } from './study-owned-path.js';

const tag = z.string().regex(/^[a-z_]{1,32}$/);
const count = z.number().int().min(0).max(32768);
const ms = z.number().int().min(0).max(900000);
const attemptSchema = z.object({ method: z.enum(['fixed', 'rank', 'generate']), action: tag, patch: hashSchema,
  status: z.enum(['admission', 'behavior', 'duplicate', 'passed']), input: count, output: count,
  failed: z.array(z.enum(['test_boundary', 'test_contract'])).max(2) }).strict();
const runSchema = z.object({
  runtime: runtimeSchema.optional(),
  manifest: z.object({ mode: z.enum(['static','guided']), cases: z.array(z.string()).length(20), model: hashSchema.nullable(),
    corpus: hashSchema, editor: hashSchema, limit: z.literal(2) }).strict(),
  traces: z.array(z.object({ id: z.string(), contractDigest: hashSchema, accepted: z.boolean(), elapsedMs: ms,
    offered: z.array(z.object({ action: tag, patch: hashSchema }).strict()).max(5), attempts: z.array(attemptSchema).max(2) }).strict()).length(20),
}).strict();
type Run = z.infer<typeof runSchema>;
type Trace = Run['traces'][number];

export function verifyArm(input: unknown, mode: 'static' | 'guided', editor: string, model: string) {
  const run = runSchema.parse(input);
  const plan = run.manifest;
  if ((mode === 'static' && run.runtime) || plan.mode !== mode || plan.model !== (mode === 'guided' ? model : null) || plan.editor !== editor
    || plan.corpus !== digest(JSON.stringify(repairCorpus))) throw new Error('Different arm, editor, model or corpus');
  for (const [i, trace] of run.traces.entries()) {
    const item = regressionCases[i]!;
    if (trace.id !== item.id || plan.cases[i] !== item.id || trace.contractDigest !== digest(item.checks)
      || trace.accepted !== (trace.attempts.at(-1)?.status === 'passed')) throw new Error('Invalid result binding');
    const remaining = [...trace.offered];
    const seen = new Set([digest(item.before)]);
    if (!trace.accepted && trace.attempts.length !== (mode === 'static' ? Math.min(2, remaining.length) : 2))
      throw new Error('Incomplete search');
    for (const [index, a] of trace.attempts.entries()) {
      const method = remaining.length ? mode === 'static' || remaining.length === 1 ? 'fixed' : 'rank' : 'generate';
      if (a.method !== method || (method === 'fixed' ? a.input !== 0 || a.output !== 0 : !a.input || !a.output)
        || (a.status === 'passed' && index + 1 !== trace.attempts.length)
        || (a.status === 'behavior') !== !!a.failed.length || (a.status === 'duplicate') !== seen.has(a.patch))
        throw new Error('Inconsistent attempt');
      if (method !== 'generate') {
        const at = remaining.findIndex(e => e.patch === a.patch && e.action === a.action);
        if (at < 0 || (method === 'fixed' && at !== 0)) throw new Error('Unexpected action');
        remaining.splice(at, 1);
      } else if (a.action !== 'generate' || mode !== 'guided') throw new Error('Unexpected generation');
      seen.add(a.patch);
    }
  }
  return run;
}

async function load(name: string, file: string) {
  if (!/^run-[A-Za-z0-9]{6}$/.test(name)) throw new Error('Expected a study directory name');
  const dir = await ownedStudyPath(join(studyRepository, '.probe-work', 'repair-benchmark', name));
  const path = await ownedStudyPath(join(dir, file));
  if ((await stat(path)).size > 131072) throw new Error('Excessive report');
  const raw = await readFile(path, 'utf8');
  return { dir, data: JSON.parse(raw) as unknown, sha256: digest(raw) };
}

async function selectedCode(dir: string, item: RepairCase, hash: string) {
  const paths = (await readdir(dir)).filter(n => n.startsWith(item.id + '-') && /^[A-Za-z0-9]{6}$/.test(n.slice(item.id.length + 1)));
  for (const name of paths) {
    const path = await ownedStudyPath(join(dir, name, 'project', 'target.py'));
    if ((await stat(path)).size > 4096) throw new Error('Excessive candidate');
    const code = await readFile(path, 'utf8');
    if (hash === digest(code) && code.startsWith(item.before.split('\n')[0]! + '\n')) return code;
  }
  throw new Error('Missing selected code');
}

type Metrics = Pick<Trace, 'id' | 'accepted' | 'elapsedMs'> & {
  attempts: Pick<Trace['attempts'][number], 'method' | 'input' | 'output' | 'status'>[];
};
export function aggregate(traces: Metrics[], audited: boolean[]) {
  if (traces.length !== audited.length || audited.some((pass,i) => pass && !traces[i]!.accepted))
    throw new Error('Audit must be a subset of selected patches');
  const attempts = traces.flatMap(t => t.attempts);
  const sum = (values: number[]) => values.reduce((n,v) => n + v, 0);
  const first = traces.filter(t => t.attempts[0]?.status === 'passed').length;
  const accepted = traces.filter(t => t.accepted).length;
  return { tasks: traces.length, first, recovered: accepted - first, accepted, audited: audited.filter(Boolean).length,
    abstained: traces.filter(t => !t.attempts.length).length,
    ordering: traces.filter((t,i) => t.id.startsWith('ordering-') && audited[i]).length,
    idempotence: traces.filter((t,i) => t.id.startsWith('idempotence-') && audited[i]).length,
    submissions: attempts.length, executions: attempts.filter(a => ['behavior','passed'].includes(a.status)).length,
    rejected: attempts.filter(a => a.status === 'admission').length, duplicate: attempts.filter(a => a.status === 'duplicate').length,
    rankCalls: attempts.filter(a => a.method === 'rank').length, generationCalls: attempts.filter(a => a.method === 'generate').length,
    input: sum(attempts.map(a => a.input)), output: sum(attempts.map(a => a.output)), elapsedMs: sum(traces.map(t => t.elapsedMs)) };
}

async function main() {
  if (process.argv.length !== 5) throw new Error('Expected evaluate, static and guided run names');
  const [baseline, fixed, guided] = await Promise.all([load(process.argv[2]!, 'report.json'),
    load(process.argv[3]!, 'search.json'), load(process.argv[4]!, 'search.json')]);
  const original = parseHoldout(baseline.data);
  if (original.manifest.mode !== 'evaluate' || original.manifest.adapted || original.traces.length !== regressionCases.length
    || original.traces.some((t,i) => t.id !== regressionCases[i]!.id || !t.accepted && t.attempts.length < 2))
    throw new Error('Expected complete unadapted baseline');
  const times = z.object({ elapsedMs: z.record(z.string(), ms) }).parse(baseline.data).elapsedMs;
  const editor = digest(await readFile(join(studyRepository, 'scripts/repair-edits.py')));
  const model = original.manifest.model;
  const selected = verifyArm(guided.data, 'guided', editor, model);
  const runtime = matchRuntime(original.runtime, selected.runtime);
  const arms = [
    { name: 'baseline', ...baseline, traces: original.traces.map(t => ({ ...t, elapsedMs: ms.parse(times[t.id]), offered: [],
      attempts: t.attempts.map(a => ({ ...a, method: 'generate' as const, action: 'generate' })) })) },
    { name: 'static', ...fixed, traces: verifyArm(fixed.data, 'static', editor, model).traces },
    { name: 'guided', ...guided, traces: selected.traces },
  ];
  const { root, execution } = await benchmarkRoot();
  console.log('Audit', root);
  const rows: { id: string; audit: string; results: { name: string; online: boolean; audited: boolean; ms: number;
    attempts: Omit<Trace['attempts'][number], 'patch' | 'failed'>[] }[] }[] = [];
  for (const [i,item] of regressionCases.entries()) {
    if (JSON.stringify(arms[1]!.traces[i]!.offered) !== JSON.stringify(arms[2]!.traces[i]!.offered))
      throw new Error('Different candidate menus');
    const audit = auditCase(item);
    const [before, after] = await Promise.all([checkRepair(root, execution, audit, item.before), checkRepair(root, execution, audit, item.reference)]);
    if (!before.failed.length || after.failed.length) throw new Error('Bad audit contract: ' + item.id);
    const results = await Promise.all(arms.map(async ({ dir, name, traces }) => {
      const t = traces[i]!;
      const last = t.attempts.at(-1);
      let audited = false;
      if (t.accepted && last) {
        const code = await selectedCode(dir, item, last.patch);
        if ((await checkRepair(root, execution, item, code)).failed.length) throw new Error('Original result not reproduced');
        audited = !(await checkRepair(root, execution, audit, code)).failed.length;
      }
      return { name, online: t.accepted, audited, ms: t.elapsedMs,
        attempts: t.attempts.map(a => ({ method: a.method, action: a.action, status: a.status, input: a.input, output: a.output })) };
    }));
    rows.push({ id: item.id, audit: after.contractDigest, results });
    console.log(item.id, results.map(r => r.audited ? 'pass' : r.online ? 'audit_fail' : 'miss').join(' '));
  }
  const summary = arms.map((a,i) => ({ name: a.name, report: a.sha256, ...aggregate(a.traces, rows.map(r => r.results[i]!.audited)) }));
  await writeFile(join(root, 'paired.json'), JSON.stringify({ model, runtime, editor, corpus: original.manifest.corpus, summary, rows }, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(summary));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
