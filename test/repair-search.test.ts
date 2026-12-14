import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { digest } from '../src/domain.js';
import { studyRepository } from '../scripts/study-owned-path.js';
import type { StudyExecutionPort } from '../scripts/study-bounded-python.js';
import { regressionCases, searchRepair, selectionPrompt } from '../scripts/repair-search.js';
import { aggregate, verifyArm } from '../scripts/repair-search-report.js';
import { auditCase } from '../scripts/repair-search-audit.js';
import { repairCorpus } from '../scripts/repair-corpus.js';
import { StudyValidationError } from '../scripts/study-admission.js';

const item = regressionCases[0]!;
const wrong = 'def repair(state, key, send):\n    send(key)\n';
const menu = () => [{ action: 'capture_result' as const, code: wrong }, { action: 'swap_adjacent' as const, code: item.reference }];
const yes = async () => ({ answer: 'A', input: 10, output: 1 });
const never = async (): Promise<never> => { throw new Error('Unexpected model call'); };
async function setup() {
  const dir = join(studyRepository, '.probe-work');
  await mkdir(dir, { recursive: true });
  const root = await mkdtemp(join(dir, 'patch-test-'));
  const executed: string[] = [];
  // A deterministic protocol double. The measured study executes independent Python tests.
  const execution: StudyExecutionPort = { kind: 'bounded-study-v1', validate() {},
    async run(project) {
      const code = await readFile(join(project, 'target.py'), 'utf8');
      executed.push(code);
      const passed = code === item.reference;
      return { exitCode: passed ? 0 : 1, tests: 2, failures: passed ? 0 : 2, errors: 0, skipped: 0, durationMs: 1,
        timedOut: false, summary: '', cases: ['test_boundary', 'test_contract'].map(id => ({ id, status: passed ? 'passed' : 'failed' })) };
    } };
  return { root, execution, executed };
}

test('enumerator sees only original source and a single remaining edit never incurs a second ranking call', async () => {
  const { root, execution, executed } = await setup();
  const t = await searchRepair(root, execution, item, yes, (...args) => {
    assert.deepEqual(args, [root, item.before]); return menu();
  });
  assert.deepEqual(t.attempts.map(a => a.method), ['rank','fixed']);
  assert.deepEqual(executed, [item.before, wrong, item.reference]);
  const s = aggregate([t], [false]);
  assert.equal(s.recovered, 1); assert.equal(s.audited, 0);
  assert.equal(s.rankCalls, 1); assert.equal(s.executions, 2);
});

test('selector stops at first pass, with no reference, tests or task ID in the prompt', async () => {
  const { root, execution, executed } = await setup();
  const data = { ...item, reference: 'private-reference', id: 'private-id', checks: 'private-checks' };
  const t = await searchRepair(root, execution, data, async (prompt, labels) => {
    assert.equal(prompt, selectionPrompt(item, menu(), ''));
    assert.doesNotMatch(prompt, /private-/); assert.deepEqual(labels, ['A','B']);
    return { answer: 'B', input: 30, output: 1 };
  }, menu);
  assert.equal(t.accepted, true); assert.equal(t.attempts.length, 1);
  assert.deepEqual(executed, [item.before, item.reference]);
  assert.doesNotMatch(JSON.stringify(t), /def repair/);
});

test('fixed arm abstains on an empty menu, guided fallback respects admission and the two-slot cap', async () => {
  const { root, execution, executed } = await setup();
  const fixed = await searchRepair(root, execution, item, undefined, () => []);
  assert.equal(fixed.accepted, false); assert.deepEqual(fixed.attempts, []);
  const outputs = ['not a function', item.before, item.reference];
  const guided = await searchRepair(root, execution, item, async () => ({ answer: outputs.shift()!, input: 10, output: 4 }), () => []);
  assert.deepEqual(guided.attempts.map(a => a.status), ['admission','duplicate']);
  assert.equal(outputs.length, 1); assert.deepEqual(executed, [item.before, item.before]);
});

test('unknown execution or invalid selector output stops without trying another patch', async () => {
  const { root, execution, executed } = await setup();
  await assert.rejects(searchRepair(root, execution, item, async () => ({ answer: 'Z', input: 1, output: 1 }), menu), /Invalid selector/);
  execution.validate = code => { if (code !== item.before) throw new StudyValidationError('unknown'); };
  await assert.rejects(searchRepair(root, execution, item, yes, menu), /validator_unavailable/);
  assert.deepEqual(executed, [item.before, item.before]);
});

test('failed checks reach the second decision and the failed action is no longer offered', async () => {
  const { root, execution } = await setup();
  let calls = 0;
  const trace = await searchRepair(root, execution, item, async (prompt, labels) => {
    if (calls++) {
      assert.deepEqual(labels, ['A','B']); assert.match(prompt, /test_boundary/);
      assert.doesNotMatch(prompt.split('Options:\n')[1]!, /capture_result/);
    }
    return yes();
  }, () => [...menu(), { action: 'guard_nonnull' as const, code: wrong + '\n' }]);
  assert(trace.accepted); assert.equal(calls, 2);
  await assert.rejects(searchRepair(root, execution, item, never, menu), /Unexpected model/);
});

test('extra checks cover all 20 cases with different contracts and paired audit rejects a changed binding', () => {
  const corpus = digest(JSON.stringify(repairCorpus));
  assert.equal(regressionCases.length, 20);
  assert.equal(new Set(regressionCases.map(c => auditCase(c).checks)).size, 20);
  for (const c of regressionCases) assert.notEqual(auditCase(c).checks, c.checks);
  const input = { manifest: { mode: 'static', model: null, corpus, cases: regressionCases.map(c => c.id), editor: corpus, limit: 2 },
    traces: regressionCases.map(c => ({ id: c.id, contractDigest: digest(c.checks), accepted: false, elapsedMs: 10, offered: [], attempts: [] })) };
  assert.equal(verifyArm(input, 'static', corpus, corpus).traces.length, 20);
  assert.throws(() => verifyArm(input, 'guided', corpus, corpus));
  input.traces[0]!.accepted = true;
  assert.throws(() => verifyArm(input, 'static', corpus, corpus), /binding/);
  input.traces[0]!.accepted = false;
  input.traces.reverse();
  assert.throws(() => verifyArm(input, 'static', corpus, corpus), /binding/);
});
