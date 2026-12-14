import { readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { digest, hashSchema } from '../src/domain.js';
import { repairCorpus } from './repair-corpus.js';
import { matchRuntime, runtimeSchema } from './repair-model.js';
import { ownedStudyPath, studyRepository } from './study-owned-path.js';

const tag = z.enum(['passed', 'behavior', 'admission', 'duplicate']);
const count = z.number().int().positive().max(32768);
const trace = z.object({ id: z.string(), family: z.string(), split: z.literal('test'), contractDigest: hashSchema,
  accepted: z.boolean(), attempts: z.array(z.object({ status: tag, patch: hashSchema,
    failed: z.array(z.enum(['test_boundary', 'test_contract'])).max(2), input: count, output: count }).strict()).min(1).max(2) }).strict();
const report = z.object({
  runtime: runtimeSchema.optional(),
  manifest: z.object({ mode: z.enum(['control', 'evaluate']), cases: z.array(z.string()).min(1).max(20),
    corpus: hashSchema, teacher: hashSchema, model: hashSchema, baseModel: hashSchema.optional(), adapted: z.boolean() }).strict(),
  traces: z.array(trace).min(1).max(20),
});

/** Compare only native reports for the same frozen contracts, independent of their summary fields. */
export function parseHoldout(data: unknown) {
  const { manifest, runtime, traces } = report.parse(data);
  if (manifest.corpus !== digest(JSON.stringify(repairCorpus)) || manifest.teacher !== manifest.model
    || (manifest.adapted ? !manifest.baseModel : (manifest.baseModel ?? manifest.model) !== manifest.model)
    || traces.length !== manifest.cases.length || new Set(manifest.cases).size !== traces.length) throw new Error('Unmatched study');
  traces.forEach((record, index) => {
    const expected = repairCorpus.find(c => c.id === manifest.cases[index] && c.split === 'test');
    if (!expected || expected.id !== record.id || expected.family !== record.family || digest(expected.checks) !== record.contractDigest)
      throw new Error('Unexpected task or contract');
    if (record.accepted !== (record.attempts.at(-1)!.status === 'passed')) throw new Error('Missing acceptance');
    record.attempts.forEach((a,i) => {
      const repeated = (runtime && a.patch === digest(expected.before)) || (i > 0 && a.patch === record.attempts[0]!.patch);
      if ((a.status === 'behavior') !== !!a.failed.length || (a.status === 'passed' && i !== record.attempts.length - 1)
        || (a.status === 'duplicate') !== (manifest.mode === 'evaluate' && repeated)) throw new Error('Inconsistent attempt');
    });
  });
  return { manifest, runtime, traces };
}

export async function readHoldout(name: string) {
  if (!/^run-[a-zA-Z0-9]{6}$/.test(name)) throw new Error('Invalid study name');
  const path = await ownedStudyPath(join(studyRepository, '.probe-work', 'repair-benchmark', name, 'report.json'));
  if ((await stat(path)).size > 131072) throw new Error('Report too large');
  return parseHoldout(JSON.parse(await readFile(path, 'utf8')));
}

export function compareRuns(base: ReturnType<typeof parseHoldout>, next: ReturnType<typeof parseHoldout>) {
  if (JSON.stringify(base.manifest.cases) !== JSON.stringify(next.manifest.cases)
    || (base.manifest.baseModel ?? base.manifest.model) !== (next.manifest.baseModel ?? next.manifest.model))
    throw new Error('Not a paired comparison');
  const total = (v: typeof base) => {
    const attempts = v.traces.flatMap(t => t.attempts);
    return { tasks: v.traces.length, accepted: v.traces.filter(t => t.accepted).length, calls: attempts.length,
      input: attempts.reduce((n,a) => n + a.input, 0), output: attempts.reduce((n,a) => n + a.output, 0) };
  };
  const pairs = base.traces.map((t,i) => {
    const b = next.traces[i]!;
    return { id: t.id, before: t.attempts.map(a => a.status), after: b.attempts.map(a => a.status),
      outcome: t.accepted === b.accepted ? t.accepted ? 'retained' : 'unsolved' : b.accepted ? 'gained' : 'lost' };
  });
  return { runtime: matchRuntime(base.runtime, next.runtime), before: total(base), after: total(next), gained: pairs.filter(t => t.outcome === 'gained').length,
    lost: pairs.filter(t => t.outcome === 'lost').length, pairs };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv.length !== 4) throw new Error('Expected two local run names');
  const comparison = compareRuns(await readHoldout(process.argv[2]!), await readHoldout(process.argv[3]!));
  console.log(JSON.stringify(comparison, null, 2));
}
