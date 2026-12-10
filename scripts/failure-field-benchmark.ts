import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { FailureFieldRanker } from '../src/failure-fields.js';
import type { TextDocument } from '../src/retrieval.js';
import { studySources } from './benefit-study-cases.js';

// Timing fixture only. Synthetic variants are not independent historical repairs.
const symptoms = ['missing_key', 'duplicate_receipt', 'null_timeout', 'rollback', 'invalid_amount', 'expired_record'];
const docs: TextDocument[] = [];
const names = new Map<string, string[]>();
for (let i = 0; i < 256; i++) {
  const source = studySources[i % studySources.length]!;
  const id = String(i).padStart(3, '0');
  docs.push({ id, title: source.title, strategy: source.strategy });
  names.set(id, ['test_' + symptoms[i % symptoms.length] + '_in_batch_' + id]);
}
const queries = Array.from({ length: symptoms.length }, (_, i) => ({
  summary: studySources[i % studySources.length]!.title,
  tests: ['test_' + symptoms[i % symptoms.length] + '_with_retries'],
}));
const baseline = new FailureFieldRanker(false), indexed = new FailureFieldRanker();
for (const q of queries) {
  const expected = baseline.score(q.summary, q.tests, docs, names);
  assert.equal(expected?.size, docs.length);
  assert.deepEqual(indexed.score(q.summary, q.tests, docs, names), expected);
}
function measure(ranker: FailureFieldRanker) {
  return queries.map(q => {
    const start = performance.now();
    const scores = ranker.score(q.summary, q.tests, docs, names);
    const ms = performance.now() - start;
    assert.equal(scores?.size, docs.length);
    return ms;
  });
}
function summarize(times: number[]) {
  times.sort((a, b) => a - b);
  return { p50Ms: times[Math.ceil(times.length * 0.5) - 1], p95Ms: times[Math.ceil(times.length * 0.95) - 1] };
}
const rebuild: number[] = [], warm: number[] = [];
for (let round = 0; round < 32; round++) {
  const order = round % 2 ? [indexed, baseline] : [baseline, indexed];
  for (const ranker of order) (ranker === indexed ? warm : rebuild).push(...measure(ranker));
}
console.log(JSON.stringify({ documents: docs.length, queries: queries.length, scorePairsChecked: docs.length * queries.length,
  timedQueriesPerArm: warm.length, rebuild: summarize(rebuild), warm: summarize(warm) }, null, 2));
