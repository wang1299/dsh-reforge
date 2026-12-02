import assert from 'node:assert/strict';
import { test } from 'node:test';
import { afterCheckoutProbe, postFailureExample } from '../scripts/post-failure-example.js';

test('ordinary DSH lookup supplies a tested strategy to the next provider request before the checkout repair', { timeout: 180000 }, async () => {
  const { report } = await postFailureExample();
  assert.equal(report.route, 'bm25');
  assert.deepEqual(report.initialProbe, { status: 'failed', failedTest: 'test_failed_persistence_restores_remaining' });
  assert.deepEqual(report.failedTests, ['test_failed_persistence_restores_remaining']);
  assert.equal(report.nextRequestReceivedReference, true);
  assert.deepEqual(report.toolCalls, ['evolve_begin_task', 'fixture_reproduce_stock', 'evolve_search_experience', 'fixture_patch_stock', 'fixture_verify_stock', 'evolve_finish_task']);
  assert.equal(report.passedAcceptance, 1);
  assert.equal(report.passedRegressions, 3);
  assert.equal(report.providerHttpCalls, 0);
});

test('the scripted agent closes without a search or patch for a passing or inconclusive checkout probe', () => {
  for (const status of ['passed', 'inconclusive'] as const) {
    assert.deepEqual(afterCheckoutProbe({ status }, 'checkout'), { name: 'evolve_finish_task', args: { taskId: 'checkout' } });
  }
});
