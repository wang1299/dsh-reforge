import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { gitBytes } from '../src/repository.js';
import { EvolveService, type ActiveLookupPolicy } from '../src/service.js';
import { Store } from '../src/store.js';
import { reproduceForLookup, type VerificationPolicy } from '../src/verification.js';
import { fixture } from './fixture.js';
import { verifiedRetrievalFixture } from './retrieval-fixture.js';

function policy(acceptanceDir: string): VerificationPolicy {
  return { trusted: true, python: process.env.EVOLVE_PYTHON ?? 'python', acceptanceDir, regressionPath: 'tests', timeoutMs: 15000 };
}
function active(store: Store, repo: string, verification: VerificationPolicy, ranker?: ActiveLookupPolicy['ranker']) {
  return new EvolveService(store, repo, verification, false, undefined, true, false, undefined, undefined, { mode: 'after-failure', ranker });
}
const signal = () => new AbortController().signal;

test('reproduction binds the current tracked workspace and independent tests, strips parameter labels, and rejects collection errors', { timeout: 90000 }, async () => {
  const f = await fixture(), acceptance = join(f.acceptance, 'test_acceptance.py'), run = () => reproduceForLookup(f.repo, policy(f.acceptance), signal());
  await writeFile(acceptance, [
    'import pytest', 'from ledger import apply_change',
    '@pytest.mark.parametrize("balance", [2, 3], ids=["fixture-note-42", "fixture-note-77"])',
    'def test_transaction_rollback(balance):', '    state = {"balance": balance}',
    '    with pytest.raises(ValueError): apply_change(state, True)', '    assert state["balance"] == balance, "fixture-note-42"'
  ].join('\n'));
  const failure = await run();
  assert.equal(failure.reason, 'reproduced');
  assert.deepEqual(failure.failedTests, ['test_transaction_rollback']);
  assert(!JSON.stringify(failure).includes('fixture-note'));
  assert(await failure.stillCurrent());
  await f.fix();
  assert.equal(await failure.stillCurrent(), false);
  assert.deepEqual(await run(), { reason: 'tests_passed' });
  await writeFile(acceptance, 'from deliberately_absent_reforge_fixture import target\n');
  assert.deepEqual(await run(), { reason: 'reproduction_unavailable' });
});

test('only one connected service can reserve the attempt; open-task retention and restart do not repeat a passing probe', { timeout: 90000 }, async () => {
  const f = await fixture();
  await writeFile(join(f.acceptance, 'test_acceptance.py'), 'def test_intact():\n    assert True\n');
  const path = join(f.home, 'lookup.sqlite'), config = policy(f.acceptance);
  const first = new Store(path), second = new Store(path);
  let taskId: string;
  try {
    const a = active(first, f.repo, config), b = active(second, f.repo, config);
    const task = a.begin('ordinary-session', 'Fix checkout.');
    taskId = task.id;
    const [result, concurrent] = await Promise.all([a.searchAfterFailure(task.id, task.sessionId, signal()), b.searchAfterFailure(task.id, task.sessionId, signal())]);
    assert.deepEqual(result, { reason: 'tests_passed', route: 'none', notice: '', failedTests: [] });
    assert.equal(concurrent.reason, 'already_attempted');
    first.event('fixture-old-event', task.id, '2000-01-01T00:00:00.000Z', { kind: 'unrelated' });
    assert.equal(first.cleanEvidenceWithRetention('2099-01-01T00:00:00.000Z').removedEventSummaries, 1);
    assert.deepEqual(first.events(task.id), [{ kind: 'post_failure_lookup_started' }]);
    assert.equal(first.applications().length, 0);
  } finally { second.close(); first.close(); }
  const reopened = new Store(path);
  try {
    const service = active(reopened, f.repo, config);
    const afterRestart = await service.searchAfterFailure(taskId, 'ordinary-session', signal());
    assert.equal(afterRestart.reason, 'already_attempted');
    assert.equal(reopened.applications().length, 0);
  } finally { reopened.close(); }
});

test('local inference failure falls back after reproduction and respects original owner feedback, scope and current revision', { timeout: 120000 }, async () => {
  const f = await verifiedRetrievalFixture();
  try {
    const ranker = { python: join(f.home, 'missing-ranker-python'), modelDir: f.home };
    const service = active(f.store, f.repo, f.policy, ranker);
    // Reintroduce the original bug in the uncommitted worktree so the independent test genuinely fails.
    await writeFile(join(f.repo, 'ledger.py'), gitBytes(f.repo, ['show', f.base + ':ledger.py']));
    const file = join(f.acceptance, 'test_acceptance.py');
    await writeFile(file, (await readFile(file, 'utf8')).replace('test_exception_rolls_back', 'test_transaction_rollback_exception'));
    const request = 'Investigate yesterday’s report';
    async function lookup(summary: string) {
      const task = service.begin(randomUUID(), summary);
      return service.searchAfterFailure(task.id, task.sessionId, signal());
    }
    const selected = await lookup(request);
    assert.equal(selected.route, 'bm25_fallback'); assert.equal(selected.fallbackReason, 'runtime');
    assert.equal(selected.reason, 'provided'); assert(selected.notice.includes(f.experience.id));
    assert.deepEqual(selected.failedTests, ['test_transaction_rollback_exception']);
    const application = f.store.applications()[0]!;
    service.feedback({ id: randomUUID(), applicationId: application.id, outcome: 'irrelevant', note: 'Synthetic owner decision', extraCost: null, humanRework: null });
    assert.equal((await lookup(request)).notice, '');
    assert(service.retrievalStatus().attempts[0]?.candidates.some(c => c.reason === 'owner_irrelevant_context'));
    const contract = join(f.repo, 'contract.py'), original = await readFile(contract);
    await writeFile(contract, 'TRANSACTION_POLICY = "changed"\n');
    assert.equal((await lookup('Another checkout')).notice, '');
    assert(service.retrievalStatus().attempts[0]?.candidates.some(c => c.reason === 'code_condition_changed'));
    await writeFile(contract, original);
    const sourcePath = 'contract.schema.json';
    await writeFile(join(f.repo, sourcePath), JSON.stringify({ $schema: 'http://json-schema.org/draft-07/schema#', type: 'object',
      properties: { balance: { type: 'object' } }, required: ['balance'] }));
    const preview = service.ownerInput.sourcePreview({ path: sourcePath, property: 'balance' });
    service.ownerInput.declare({ previewId: preview.previewId, experienceId: f.experience.id, experienceRevision: f.experience.revision,
      expectedGlobal: 0, expectedRule: 0, fields: ['field_nullable'], allowedGoals: ['repair_behavior'] });
    const ownerGate = await lookup('A fresh ordinary repair');
    assert.equal(ownerGate.reason, 'owner_context_missing'); assert.equal(ownerGate.notice, '');
    service.disable(f.experience.id, 'Synthetic owner withdrew this revision', f.experience.revision);
    assert.equal((await lookup('Repair another issue')).notice, '');
    assert.equal(f.store.applications().length, 1); assert.equal(f.store.extraction.grants().length, 0);
  } finally { f.store.close(); }
});
