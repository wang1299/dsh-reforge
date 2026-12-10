import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { access, copyFile, mkdir, readFile, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { gitBytes } from '../src/repository.js';
import { EvolveService, type ActiveLookupPolicy } from '../src/service.js';
import { Store } from '../src/store.js';
import { reproduceForLookup, type VerificationPolicy } from '../src/verification.js';
import { citeFact, fixture } from './fixture.js';
import { verifiedRetrievalFixture } from './retrieval-fixture.js';

function policy(acceptanceDir: string): VerificationPolicy {
  return { trusted: true, python: process.env.EVOLVE_PYTHON ?? 'python', acceptanceDir, regressionPath: 'tests', timeoutMs: 15000 };
}
function active(store: Store, repo: string, verification: VerificationPolicy, ranker?: ActiveLookupPolicy['ranker']) {
  return new EvolveService(store, repo, verification, false, undefined, true, false, undefined, undefined, { mode: 'after-failure', ranker });
}
const signal = () => new AbortController().signal;

async function untilCreated(path: string) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    try { await access(path); return; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    await pause(25);
  }
  throw new Error('Timed out waiting for the synthetic pytest process');
}

test('active acceptance directories must be disjoint and a retargeted configuration invalidates its witness even with identical tests', async () => {
  const f = await fixture();
  for (const dir of [f.repo, join(f.repo, 'tests'), f.home])
    await assert.rejects(reproduceForLookup(f.repo, policy(dir), signal()), /outside the repository/);
  const twin = join(f.home, 'same-tests'), link = join(f.home, 'owner-selection');
  await mkdir(twin);
  await copyFile(join(f.acceptance, 'test_acceptance.py'), join(twin, 'test_acceptance.py'));
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  await symlink(f.acceptance, link, type);
  const witness = await reproduceForLookup(f.repo, policy(link), signal());
  assert.equal(witness.reason, 'reproduced'); assert(await witness.stillCurrent());
  await unlink(link); await symlink(twin, link, type);
  assert.equal(await witness.stillCurrent(), false);
});

test('probe timeout and cancellation reap a sleeping pytest before removing its workspace', { timeout: 90000 }, async () => {
  const f = await fixture(), file = join(f.acceptance, 'test_acceptance.py');
  for (const stop of ['deadline', 'cancel']) {
    const entered = join(f.home, stop);
    await writeFile(file, [
      'import os, pathlib, signal, time',
      'def test_slow_check():',
      '    if os.name == "posix": signal.signal(signal.SIGTERM, signal.SIG_IGN)',
      '    pathlib.Path(' + JSON.stringify(entered) + ').write_text(str(pathlib.Path.cwd()), encoding="utf-8")',
      '    time.sleep(40)'
    ].join('\n'));
    const controller = new AbortController();
    const probe = reproduceForLookup(f.repo, { ...policy(f.acceptance), timeoutMs: stop === 'deadline' ? 7000 : 30000 }, controller.signal);
    await untilCreated(entered);
    const began = Date.now();
    if (stop === 'cancel') controller.abort();
    assert.deepEqual(await probe, { reason: 'reproduction_unavailable' });
    assert(Date.now() - began < 20000, 'Sleeping test exceeded the probe stop bound');
    const disposable = await readFile(entered, 'utf8');
    await assert.rejects(access(disposable), { code: 'ENOENT' });
  }
});

test('completed pytest does not wait for an unrelated background helper holding its standard output', { timeout: 60000 }, async () => {
  const f = await fixture(), release = join(f.home, 'release'), entered = join(f.home, 'helper-ready');
  const helper = ['import pathlib, time', 'pathlib.Path(' + JSON.stringify(entered) + ').touch()',
    'for _ in range(1200):', '    if pathlib.Path(' + JSON.stringify(release) + ').exists(): break', '    time.sleep(0.025)'].join('\n');
  await writeFile(join(f.acceptance, 'test_acceptance.py'), [
    'import subprocess, sys', 'def test_background_helper(capfd):',
    '    with capfd.disabled():',
    '        subprocess.Popen([sys.executable, "-c", ' + JSON.stringify(helper) + '], cwd=' + JSON.stringify(f.home) + ', stdout=sys.stdout, stderr=sys.stderr)'
  ].join('\n'));
  const probe = reproduceForLookup(f.repo, policy(f.acceptance), signal());
  try {
    await untilCreated(entered);
    const began = Date.now();
    assert.deepEqual(await probe, { reason: 'tests_passed' });
    assert(Date.now() - began < 15000, 'A background helper kept pytest transport open');
  } finally { await writeFile(release, 'done'); }
});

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

test('ordinary lookup scores fields from verified source baselines and respects the same lexical admission', { timeout: 120000 }, async () => {
  const f = await fixture(), store = new Store(':memory:');
  try {
    const service = new EvolveService(store, f.repo, policy(f.acceptance), false, undefined, true, false,
      undefined, undefined, { mode: 'after-failure', lexical: 'failure-fields' });
    const testFile = join(f.acceptance, 'test_acceptance.py'), template = await readFile(testFile, 'utf8');
    const fact = 'The balance changed after a failed transaction.';
    const sources = ['retry atomic', 'retry receipt'].map((label) => {
      const task = service.begin(randomUUID(), 'Repair transaction ' + label);
      const evidence = service.correction(task.id, fact);
      return service.propose(task.id, { title: 'transaction rollback ' + label, strategy: 'Restore the previous balance.',
        observedFacts: [fact], inferences: [], recommendations: [], requiredFiles: ['contract.py'] }, [citeFact(evidence, fact)]);
    });
    await f.fix();
    for (const [i, source] of sources.entries()) {
      await writeFile(testFile, template.replace('test_exception_rolls_back', i === 0 ? 'test_atomic_update' : 'test_receipt_update'));
      assert.equal((await service.verify(source.id)).status, 'source_verified');
      service.finish(source.sourceTaskId);
    }
    await writeFile(join(f.repo, 'ledger.py'), gitBytes(f.repo, ['show', f.base + ':ledger.py']));
    const task = service.begin(randomUUID(), 'Fix transaction rollback retry atomic');
    const reply = await service.searchAfterFailure(task.id, task.sessionId, signal());
    assert.equal(reply.route, 'failure-fields');
    assert.equal(reply.reason, 'provided');
    assert.equal(store.applications()[0]?.experienceId, sources[1]!.id);
    assert.equal(service.retrievalStatus().attempts[0]?.activeLookup?.fieldFusionApplied, true);
  } finally { store.close(); }
});
