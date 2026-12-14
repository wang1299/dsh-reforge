import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { digest } from '../src/domain.js';
import { reciprocalRanks, hybridCrossDecision } from '../src/candidate-memory-ranking.js';
import { RepairMailbox, projectRepair, recoverRepair, PendingWindow, reviewCoverage } from '../src/repair-agent.js';
import { coverageScope, type Rule } from '../src/repair-memory.js';
import { matchRuntime, type ModelRuntime } from '../scripts/repair-model.js';
import { repairCorpus } from '../scripts/repair-corpus.js';
import { badcases, summarize, runSyntheticRepair } from '../scripts/repair-trajectories.js';
import { runTeam } from '../scripts/repair-team.js';
import { studyRepository } from '../scripts/study-owned-path.js';
import type { StudyExecutionPort } from '../scripts/study-bounded-python.js';
import { checkpoint } from '../scripts/repair-checkpoint.js';
import { parseHoldout, compareRuns } from '../scripts/repair-comparison.js';

const scope = digest('scope'), session = digest('session'), source = digest('candidate');
const fresh: Rule = { scope, source, strategy: 'Save a receipt', conditions: { committed: true } };
const old: Rule = { ...fresh, strategy: 'Record the key', source: digest('old') };
const never = async (): Promise<never> => { throw new Error('Unexpected model call'); };

function ready() {
  const w = new PendingWindow(session, scope);
  for (const [turn, signal] of (['proposal', 'verified', 'correction'] as const).entries())
    w.observe({ session, scope, source, signal, turn });
  return w;
}

test('coverage identity distinguishes files, dependencies and hashes, independent of key order', () => {
  const base = { repoId: scope, dependencyDigest: session, requiredFiles: { a: scope, b: source } };
  assert.equal(coverageScope(base), coverageScope({ ...base, requiredFiles: { b: source, a: scope } }));
  assert.notEqual(coverageScope(base), coverageScope({ ...base, dependencyDigest: source }));
  assert.notEqual(coverageScope(base), coverageScope({ ...base, requiredFiles: { a: scope } }));
  assert.notEqual(coverageScope(base), coverageScope({ ...base, requiredFiles: { a: source, b: scope } }));
});

test('paired inference requires matching effective precision and device, flags historical reports', () => {
  const gpu: ModelRuntime = { device: 'cuda', compute: 'torch.float16', format: 'nf4', architecture: 'qwen2' };
  assert.equal(matchRuntime(), 'legacy-unverified');
  assert.deepEqual(matchRuntime(gpu, { ...gpu }), gpu);
  assert.throws(() => matchRuntime(gpu, undefined));
  assert.throws(() => matchRuntime(gpu, { ...gpu, compute: 'torch.bfloat16' }));
  assert.throws(() => matchRuntime(gpu, { device: 'cpu', compute: 'torch.float32', format: 'fp32', architecture: 'qwen2' }));
});

test('pending evidence waits for independent verification, stays isolated and expires', () => {
  const w = new PendingWindow(session, scope);
  const event = { session, scope, source, turn: 1, signal: 'proposal' } as const;
  assert.equal(w.observe(event), 'DEFER');
  w.observe({ ...event, signal: 'correction', turn: 2 });
  assert.equal(w.decision(source), 'DEFER');
  assert.throws(() => w.observe({ ...event, signal: 'verified', session: digest('different'), turn: 3 }));
  assert.throws(() => w.observe(event));
  const restored = new PendingWindow(session, scope, w.checkpoint());
  assert.equal(restored.observe({ ...event, signal: 'verified', turn: 3 }), 'READY');
  assert.equal(restored.observe({ ...event, signal: 'rejected', turn: 3 }), 'NONE');
  assert.equal(restored.observe({ ...event, signal: 'verified', turn: 4 }), 'NONE');
  w.observe({ ...event, signal: 'verified', turn: 6 });
  assert.equal(w.decision(source), 'NONE');
  for (let i = 0; i < 40; i++) w.observe({ ...event, source: digest(String(i)), turn: 7 });
  assert.equal(w.checkpoint().length, 32);
});

test('coverage decisions are advisory, local conflicts outrank the judge and multiple merges abstain', async () => {
  assert.equal((await reviewCoverage(ready(), fresh, [{ ...old, scope: digest('other') }], never)).decision, 'CREATE');
  assert.equal((await reviewCoverage(ready(), fresh, [{ ...old, strategy: fresh.strategy }], never)).decision, 'SKIP');
  assert.equal((await reviewCoverage(ready(), fresh, [{ ...old, conditions: { committed: false } }], never)).decision, 'CONFLICT');
  const merged = await reviewCoverage(ready(), fresh, [old], async () => 'MERGE');
  assert.deepEqual(merged.sources, [old.source, fresh.source]);
  assert(merged.requiresOwnerReview);
  const two = [old, { ...old, source: digest('other') }];
  assert.equal((await reviewCoverage(ready(), fresh, two, async () => 'MERGE')).decision, 'CONFLICT');
  await assert.rejects(reviewCoverage(ready(), fresh, [fresh], never), /Duplicate/);
  await assert.rejects(reviewCoverage(new PendingWindow(session, scope), fresh, [], never), /Insufficient/);
});

test('judge cannot leak raw credential fields or complete against changed evidence', async () => {
  const w = ready();
  await assert.rejects(reviewCoverage(w, fresh, [{ ...old, strategy: 'secret=private' }], async prompt => {
    assert.doesNotMatch(prompt, /private/);
    w.observe({ session, scope, source, turn: 3, signal: 'rejected' });
    return 'MERGE';
  }), /Evidence changed/);
});

test('RRF bounds cross-encoder inputs, verifies membership and keeps the margin gate', () => {
  const dense = ['a','b','c'], lexical = ['d','c','e'], all = ['a','b','c','d','e'];
  assert.deepEqual(reciprocalRanks(dense, lexical), ['c','a','d','b','e']);
  const rows = ['c','a','d'].map((id, i) => ({ id, dense: 0.5, cross: i === 0 ? 4 : 0 }));
  const decide = (scores: unknown) => hybridCrossDecision(scores, dense, lexical, all, true);
  assert.equal(decide(rows)?.decision.id, 'c');
  assert.equal(decide(rows.map(r => ({ ...r, cross: 1 })))?.decision.reason, 'ambiguous');
  assert.equal(decide(rows.map(r => ({ ...r, cross: -9 })))?.decision.reason, 'low_score');
  assert.equal(decide(rows.map(r => ({ ...r, id: r.id === 'd' ? 'b' : r.id }))), null);
  assert.equal(decide(rows.slice(1)), null);
});

test('failure classes distinguish policy rejection, counterexample, uncertainty and confirmed no-effect', () => {
  assert.match(recoverRepair('admission', 1, { schema: 1, rule: 'attribute', node: 'Call' }).guidance, /attribute \(Call\)/);
  assert.doesNotMatch(recoverRepair('behavior', 1, undefined, ['private note']).guidance, /private note/);
  assert.equal(recoverRepair('conflict', 1).action, 'withdraw');
  assert.equal(recoverRepair('unknown', 2).action, 'stop');
  assert.equal(recoverRepair('transient', 2, undefined, [], 1).delayMs, 500);
  assert.equal(recoverRepair('transient', 2, undefined, [], 2).action, 'stop');
  assert.equal(recoverRepair('behavior', 0).action, 'stop');
});

test('projection pins goal and active tools, compacts old events and keeps the last duplicate', () => {
  const events = Array.from({ length: 12 }, (_, i) => ({ tool: 'verify' as const, outcome: 'failed' as const, artifact: digest(String(i)) }));
  const result = projectRepair('修复', 'edit', [...events, events[0]!], 512);
  const view = JSON.parse(result.text);
  assert.equal(view.goal, '修复'); assert.deepEqual(view.tools, ['submit_patch']);
  assert.equal(result.omittedDuplicates, 1);
  assert.equal(view.counts.failed + view.recent.length, 12);
  assert.equal(view.recent.at(-1).artifact, events[0]!.artifact);
  assert(result.bytes <= 512);
  assert.throws(() => projectRepair('字'.repeat(300), 'edit', [], 512));
});

async function temporary() {
  const dir = join(studyRepository, '.probe-work');
  await mkdir(dir, { recursive: true });
  return mkdtemp(join(dir, 'repair-test-'));
}

test('SQLite claim is unique across connections and reconciliation never repeats an uncertain effect', async () => {
  const root = await temporary(), file = join(root, 'mailbox.sqlite');
  const a = new RepairMailbox(file), b = new RepairMailbox(file);
  try {
    a.enqueue('edit', 'worker', scope);
    assert.throws(() => b.enqueue('edit', 'worker', source));
    assert.equal(a.claim('edit', 'planner'), null);
    const claim = a.claim('edit', 'worker')!;
    assert.equal(b.claim('edit', 'worker'), null);
    const receipt = { status: 'failed' as const, result: digest('receipt') };
    assert.throws(() => b.reconcile('edit', source, receipt));
    b.reconcile('edit', scope, receipt);
    assert.throws(() => a.acknowledge(claim, receipt));
    assert.throws(() => b.verify('edit', 'tampered'));
    assert.equal(a.verify('edit', 'receipt').status, 'failed');
    await assert.rejects(checkpoint(root, a, 'interrupted', 'worker', scope, never), /Unexpected/);
    await assert.rejects(checkpoint(root, b, 'interrupted', 'worker', scope, never), /reconcile/);
  } finally { a.close(); b.close(); }
});

test('synthetic train, development and held-out families never overlap', () => {
  assert.equal(repairCorpus.length, 100);
  assert.equal(new Set(repairCorpus.map(c => c.id)).size, 100);
  assert.equal(new Set(repairCorpus.map(c => c.checks)).size, 100);
  const splits = ['train', 'dev', 'test'].map(s => repairCorpus.filter(c => c.split === s));
  assert.deepEqual(splits.map(c => c.length), [60, 20, 20]);
  assert.equal(new Set(repairCorpus.map(c => c.family)).size, 10);
  assert.equal(splits.reduce((count, cases) => count + new Set(cases.map(c => c.family)).size, 0), 10);
});

test('paired comparisons recompute outcomes and reject mismatched base models, task splits and contracts', () => {
  const item = repairCorpus.find(c => c.split === 'test')!;
  const manifest = { cases: [item.id], mode: 'control', teacher: scope, model: scope, adapted: false, corpus: digest(JSON.stringify(repairCorpus)) };
  const attempt = { status: 'passed', failed: [], patch: digest(item.reference), input: 5, output: 6 };
  const record = { id: item.id, family: item.family, split: item.split, attempts: [attempt], accepted: true, contractDigest: digest(item.checks) };
  const a = parseHoldout({ manifest, traces: [record], summary: { accepted: 99 } });
  const runtime = { device: 'cuda', compute: 'torch.bfloat16', format: 'nf4', architecture: 'qwen2' } as const;
  const unchanged = { ...attempt, patch: digest(item.before), status: 'duplicate' };
  const retry = { runtime, manifest: { ...manifest, mode: 'evaluate' },
    traces: [{ ...record, attempts: [unchanged, attempt] }] };
  assert.equal(parseHoldout(retry).traces[0]!.attempts[0]!.status, 'duplicate');
  assert.throws(() => compareRuns(a, parseHoldout(retry)), /settings/);
  assert.throws(() => parseHoldout({ ...retry, traces: [{ ...record, attempts: [
    { ...unchanged, status: 'behavior', failed: ['test_contract'] }, attempt] }] }), /Inconsistent/);
  const b = parseHoldout({ manifest: { ...manifest, mode: 'evaluate', adapted: true, baseModel: scope, model: source, teacher: source },
    traces: [{ ...record, attempts: [{ ...attempt, status: 'admission' }, { ...attempt, status: 'duplicate' }], accepted: false }] });
  assert.equal(compareRuns(a, b).lost, 1);
  assert.equal(compareRuns(a, b).before.accepted, 1);
  assert.throws(() => compareRuns(a, { ...b, manifest: { ...b.manifest, baseModel: source } }));
  assert.throws(() => parseHoldout({ manifest, traces: [{ ...record, split: 'train' }] }));
  assert.throws(() => parseHoldout({ manifest, traces: [{ ...record, contractDigest: source }] }));
  assert.throws(() => parseHoldout({ manifest, traces: [{ ...record, accepted: false }] }));
});

// Exercising the orchestrator with a deterministic port is separate from the real pytest qualification.
const fake: StudyExecutionPort = {
  kind: 'bounded-study-v1', validate() {},
  async run(project, tests) {
    const code = await readFile(join(project, 'target.py'), 'utf8');
    const checks = await readFile(join(tests, 'test_contract.py'), 'utf8');
    const passed = repairCorpus.some(c => c.checks === checks && c.reference === code);
    return { exitCode: passed ? 0 : 1, tests: 2, failures: passed ? 0 : 2, errors: 0, skipped: 0, durationMs: 1,
      timedOut: false, summary: '', cases: ['test_boundary', 'test_contract'].map(id => ({ id, status: passed ? 'passed' : 'failed' })) };
  },
};

test('only independently accepted training actions are retained, badcases carry no code', async () => {
  const root = await temporary();
  const traces = [];
  for (const split of ['train', 'test']) {
    const item = repairCorpus.find(c => c.split === split)!;
    let n = 0;
    const result = await runSyntheticRepair(root, fake, item, async prompt => {
      assert(!prompt.includes(item.checks));
      return { answer: n++ ? item.reference : item.before, input: 4, output: 6 };
    }, true);
    assert.equal(result.rows.length, split === 'train' ? 1 : 0);
    assert.equal(result.trace.attempts[0]!.status, 'duplicate');
    assert.equal(result.acceptedCode, item.reference);
    traces.push(result.trace);
  }
  const summary = summarize(traces);
  assert.equal(summary.first, 0); assert.equal(summary.recoveryRate, 1); assert.equal(summary.callsPerPass, 2);
  const failures = badcases([...traces, ...traces]);
  assert.equal(Object.keys(failures).length, 2); assert(Object.values(failures).every(f => f.count === 2));
  assert.doesNotMatch(JSON.stringify(failures), /def repair/);
});

test('planner, workers and reviewer resume from bound artifacts without a second model call', async () => {
  const root = await temporary();
  const report = await runTeam(root, fake, async (prompt, labels) => {
    const item = repairCorpus.find(c => prompt.includes(c.prompt) && c.split === 'dev');
    return { answer: labels?.includes('CREATE') ? 'CREATE' : labels ? 'search' : item!.reference, input: 10, output: 4 };
  }, scope);
  assert.equal(report.calls, 5); assert(report.jobs.every(j => j.accepted));
  const resumed = await runTeam(root, fake, never, scope);
  assert.equal(resumed.calls, 0); assert.deepEqual(resumed.jobs, report.jobs);
  await assert.rejects(runTeam(root, fake, never, source), /Idempotency/);
  await writeFile(join(root, 'cache-1-plan.receipt.json'), '{}');
  await assert.rejects(runTeam(root, fake, never, scope), /checkpoint/);
});
