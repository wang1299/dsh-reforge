import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FailureFieldRanker } from '../src/failure-fields.js';
import { configSchema } from '../src/config.js';

const candidates = [
  { id: 'atomic', title: 'batch retry', strategy: 'roll back the entire delivery' },
  { id: 'partial', title: 'batch delivery', strategy: 'resume with pending records' },
];
const source = new Map([['atomic', ['test_atomic_rollback']], ['partial', ['test_partial_delivery']]]);
const ranker = new FailureFieldRanker();
const scoreFailureFields = ranker.score.bind(ranker);

test('failure-field fusion can reverse a lexical preference, and ties contribute zero', () => {
  const scores = scoreFailureFields('batch retry atomic rollback', ['test_partial_delivery'], candidates, source)!;
  assert(Math.abs(scores.get('atomic')! - 0.1) < 1e-6);
  assert(Math.abs(scores.get('partial')! - 0.9) < 1e-6);
  const tiedText = scoreFailureFields('', ['test_partial_delivery'], candidates, source)!;
  assert.equal(tiedText.get('atomic'), 0);
  assert(Math.abs(tiedText.get('partial')! - 0.9) < 1e-6);
});

test('missing or non-discriminating evidence retains the baseline without partial reranking', () => {
  assert.equal(scoreFailureFields('batch', ['test_other'], candidates, source), null);
  assert.equal(scoreFailureFields('batch', [], candidates, source), null);
  assert.equal(scoreFailureFields('batch', ['test_partial_delivery'], candidates, new Map([['partial', ['test_partial_delivery']]])), null);
  assert.equal(scoreFailureFields('batch', ['test_partial_delivery'], candidates.slice(1), source), null);
  const shared = new Map([['atomic', ['test_retry_atomic']], ['partial', ['test_retry_preserves_previously_acknowledged_items']]]);
  assert.equal(scoreFailureFields('batch', ['test_new_scheduler_retry'], candidates, shared), null);
});

test('failure fields and the neural ranker are mutually exclusive', () => {
  const config = { repoRoot: '.', acceptanceDir: '../tests', shareWithModel: true, executionTrusted: true };
  const activeLookup = { mode: 'after-failure', lexical: 'failure-fields' };
  assert(configSchema.safeParse({ ...config, activeLookup }).success);
  assert(!configSchema.safeParse({ ...config, activeLookup: { ...activeLookup, ranker: { python: 'python', modelDir: 'models' } } }).success);
});

test('cache reuse and invalidation preserve unindexed scores as eligible IDs, text and source evidence change', () => {
  const cached = new FailureFieldRanker(), reference = new FailureFieldRanker(false);
  const compare = (docs: typeof candidates, failures: Map<string, string[]>) => {
    const args = ['batch retry', ['test_partial_delivery'], docs, failures] as const;
    assert.deepEqual(cached.score(...args), reference.score(...args));
  };
  compare(candidates, source);
  compare([...candidates].reverse(), source);
  compare(candidates.map(c => ({ ...c, title: 'batch retry' })), source);
  compare(candidates, new Map([...source.entries()].reverse().map(([id, names]) => [id === 'atomic' ? 'partial' : 'atomic', names])));
  compare(candidates.slice(1), source);
});
