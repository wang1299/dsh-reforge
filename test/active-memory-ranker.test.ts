import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import test from 'node:test';
import { activeRankerConfigSchema, rankActiveMemory } from '../src/active-memory-ranker.js';

const unavailable = { python: resolve('never-installed-ranker', 'python'), modelDir: resolve('never-installed-ranker', 'models') };
const candidates = [{ id: 'a', text: 'Preserve fields omitted by a partial form update.' }];

test('owner selects an absolute runtime and local assets; excessive input skips the worker', async () => {
  assert(!activeRankerConfigSchema.safeParse({ ...unavailable, python: 'python' }).success);
  assert(!activeRankerConfigSchema.safeParse({ ...unavailable, modelDir: './models' }).success);
  assert(!activeRankerConfigSchema.safeParse({ ...unavailable, timeoutMs: 30001 }).success);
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
