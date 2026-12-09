import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { activeRankerConfigSchema, rankActiveMemory } from '../src/active-memory-ranker.js';
import { hybridCrossDecision } from '../src/candidate-memory-ranking.js';

const unavailable = { python: resolve('never-installed-ranker', 'python'), modelDir: resolve('never-installed-ranker', 'models') };
const candidates = [{ id: 'a', text: 'Preserve fields omitted by a partial form update.' }];

test('hybrid reranks the exact deduplicated union, including a lexical-only winner, and preserves abstention', () => {
  const eligible = ['a', 'b', 'c', 'd', 'e'];
  const rows = [
    { id: 'a', dense: 0.92, cross: -4 }, { id: 'b', dense: 0.82, cross: -5 },
    { id: 'c', dense: 0.72, cross: -6 }, { id: 'd', dense: 0.4, cross: 4 },
  ];
  const decide = (scores: unknown, dense: unknown = ['a', 'b', 'c']) => hybridCrossDecision(scores, dense, ['b', 'd'], eligible);
  assert.deepEqual(decide(rows), { decision: { id: 'd', reason: 'provided' }, shortlist: { lexical: 2, dense: 3, overlap: 1, union: 4 } });
  assert.deepEqual(decide(rows.map(row => row.id === 'a' ? { ...row, cross: 3 } : row))?.decision,
    { id: null, reason: 'ambiguous' });
  assert.equal(decide(rows.slice(0, 3)), null);
  assert.equal(decide([...rows.slice(0, 3), { ...rows[3], id: 'e' }]), null);
  assert.equal(decide(rows, ['a', 'b', 'foreign']), null);
});

test('owner selects an absolute runtime and local assets; excessive input skips the worker', async () => {
  assert(!activeRankerConfigSchema.safeParse({ ...unavailable, python: 'python' }).success);
  assert(!activeRankerConfigSchema.safeParse({ ...unavailable, modelDir: './models' }).success);
  assert(!activeRankerConfigSchema.safeParse({ ...unavailable, timeoutMs: 30001 }).success);
  assert(!activeRankerConfigSchema.safeParse({ ...unavailable, recall: 'unknown' }).success);
  const hybrid = { ...unavailable, recall: 'hybrid' as const };
  assert.deepEqual(await rankActiveMemory(hybrid, 'repair a form', candidates), { kind: 'unavailable', reason: 'configuration' });
  assert.deepEqual(await rankActiveMemory(hybrid, 'repair a form', candidates, undefined, ['foreign']), { kind: 'unavailable', reason: 'capacity' });
  for (const pool of [[], [...candidates, ...candidates], [{ id: 'a', text: '字'.repeat(6000) }],
    Array.from({ length: 13 }, (_, i) => ({ id: String(i), text: 'strategy' }))]) {
    assert.deepEqual(await rankActiveMemory(unavailable, 'repair a form', pool), { kind: 'unavailable', reason: 'capacity' });
  }
});

test('local worker faults give a fixed fallback, concurrent private requests do not queue, cancellation releases the slot', async () => {
  const controller = new AbortController();
  const first = rankActiveMemory(unavailable, 'repair a form', candidates, controller.signal);
  const concurrent = rankActiveMemory(unavailable, 'another request', candidates);
  controller.abort();
  assert.deepEqual(await concurrent, { kind: 'unavailable', reason: 'busy' });
  assert.deepEqual(await first, { kind: 'aborted' });
  assert.deepEqual(await rankActiveMemory(unavailable, 'another request', candidates, controller.signal), { kind: 'aborted' });
  assert.deepEqual(await rankActiveMemory(unavailable, 'another request', candidates), { kind: 'unavailable', reason: 'runtime' });
});
