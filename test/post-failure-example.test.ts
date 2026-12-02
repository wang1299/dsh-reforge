import assert from 'node:assert/strict';
import { test } from 'node:test';
import { postFailureExample } from '../scripts/post-failure-example.js';

test('ordinary DSH lookup supplies a tested strategy to the next provider request before the checkout repair', { timeout: 180000 }, async () => {
  const { report } = await postFailureExample();
  assert.equal(report.route, 'bm25');
  assert.deepEqual(report.failedTests, ['test_failed_persistence_restores_remaining']);
  assert.equal(report.nextRequestReceivedReference, true);
  assert.deepEqual(report.toolCalls, ['evolve_begin_task', 'evolve_search_experience', 'fixture_patch_stock', 'fixture_verify_stock', 'evolve_finish_task']);
  assert.equal(report.passedAcceptance, 1);
  assert.equal(report.passedRegressions, 3);
  assert.equal(report.providerHttpCalls, 0);
});
