import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { gradePublic, publicMetrics, publicTask, type PublicTask } from '../scripts/public-repair.js';
import { inspectMenu } from '../scripts/public-repair-coverage.js';
import { StudyValidationError } from '../scripts/study-admission.js';
import { studyRepository } from '../scripts/study-owned-path.js';

async function temp() {
  const root = join(studyRepository, '.probe-work');
  await mkdir(root, { recursive: true });
  return mkdtemp(join(root, 'public-repair-test-'));
}

const item: PublicTask = {
  id: 'humanevalfix-999', name: 'plus', signature: 'x', prompt: 'Add one.', before: 'def plus(x):\n    return x\n',
  tests: ['([0], 1)', '([118], 119)', '([1], 2)'], original: ['mismatch', 'mismatch', 'mismatch'], online: [0, 2],
  referenceHash: 'a'.repeat(64),
};
const partial = 'def plus(x):\n    return x+1 if x < 2 else x\n';
const correct = 'def plus(x):\n    return x+1\n';
const menu = () => [{ action: 'capture_result' as const, code: partial }, { action: 'swap_adjacent' as const, code: correct }];

test('empty menu explicitly shares a single execution and the extra check cannot trigger reselection', async () => {
  const root = await temp();
  let calls = 0;
  const row = await publicTask(root, item, async prompt => {
    assert.doesNotMatch(prompt, /118|119|humanevalfix|aaa{8}/);
    return { answer: ++calls === 1 ? partial : correct, input: 23, output: 8 };
  }, () => []);
  assert.equal(calls, 1);
  assert.equal(row.direct.online, true);
  assert.equal(row.direct.passed, false);
  assert.equal(row.direct.failedExtra, 1);
  assert.equal(row.reused, true);
  assert.equal(row.fixed.attempts.length, 0);
  assert.doesNotMatch(JSON.stringify(row), /def plus|return x/);
  const result = publicMetrics([row]);
  assert.equal(result.guided.calls, 1);
  assert.equal(result.guided.physicalCalls, 0);
  assert.equal(result.direct.physicalCalls, 1);
  assert.equal(result.guided.passed, 0);
});

test('fixed and ranked selection see identical proposals, offline menu coverage cannot affect search', async () => {
  const root = await temp();
  const row = await publicTask(root, item, async (prompt, labels) => {
    assert.doesNotMatch(prompt, /118|119|humanevalfix/);
    return { answer: labels ? 'B' : partial, input: 9, output: 1 };
  }, menu);
  assert.equal(row.reused, false);
  assert.equal(row.fixed.online, true);
  assert.equal(row.fixed.passed, false);
  assert.equal(row.fixed.attempts.length, 1);
  assert.equal(row.guided.passed, true);
  assert.equal(row.guided.attempts[0]!.method, 'rank');
  const totals = publicMetrics([row]);
  assert.deepEqual(totals.gained, [item.id]);
  assert.equal(totals.guided.physicalCalls, 1);
  assert.equal(totals.fixed.calls, 0);
  const coverage = inspectMenu(root, item, menu);
  assert.deepEqual(coverage.edits.map(e => e.status), ['online-only', 'passed']);
  assert.deepEqual(coverage.edits.map(e => e.patch), row.offered.map(e => e.patch));
});

test('public worker enforces one approved function, signature, operations and step limit', async () => {
  const root = await temp();
  for (const invalid of ['import os\n' + correct, correct + 'def f(): pass\n', correct.replaceAll('x', 'y'),
    'def plus(x): return x.__class__', 'def plus(x): return open("example")', 'def plus(x): return eval("x")']) {
    assert.throws(() => gradePublic(root, item, invalid, false), StudyValidationError);
  }
  assert.deepEqual(gradePublic(root, item, 'def plus(x):\n    while True: pass', false), ['limit', 'limit']);
  assert.deepEqual(gradePublic(root, item, 'def plus(x): return 1//x', false), ['exception', 'mismatch']);
  assert.deepEqual(gradePublic(root, item, correct, true), ['pass', 'pass', 'pass']);
});

test('baseline drift aborts the arm before inference', async () => {
  const root = await temp();
  await assert.rejects(publicTask(root, { ...item, original: ['pass', 'mismatch', 'mismatch'] },
    async () => { throw new Error('should not infer'); }, () => []), /Baseline drift/);
});

test('dataset preparation admits only qualified literal test suites without ML dependencies', () => {
  execFileSync(process.env.EVOLVE_PYTHON || 'python', ['-I', '-B', '-S', join(studyRepository, 'test/public_repair_data_test.py')],
    { cwd: studyRepository, windowsHide: true, timeout: 30000, stdio: 'pipe' });
});

test('published paired pilot totals match the individual receipts, including shared calls and abstentions', async () => {
  const data = JSON.parse(await readFile(join(studyRepository, 'docs/evaluation/public-repair-results.json'), 'utf8'));
  const rows: (Parameters<typeof publicMetrics>[0][number] & { coverage: { patch: string; status: string }[] })[] = data.rows;
  assert.equal(rows.length, 20);
  assert.deepEqual(rows.map(r => r.id), data.plan.cases);
  assert.equal(new Set(rows.map(r => r.id)).size, 20);
  for (const [i, r] of rows.entries()) {
    assert.ok(r.id.startsWith(i < 10 ? 'quixbugs-' : 'humanevalfix-'));
    assert.equal(r.reused, !r.offered.length);
    assert.deepEqual(r.coverage.map(e => e.patch), r.offered.map(e => e.patch));
    assert.equal(new Set(r.offered.map(e => e.patch)).size, r.offered.length);
    if (r.reused) assert.deepEqual(r.direct, r.guided);
    for (const arm of [r.direct, r.fixed, r.guided]) {
      assert.ok(arm.attempts.length <= 2);
      assert.equal(arm.online, arm.attempts.at(-1)?.status === 'passed');
      if (arm.passed) assert.equal(arm.online, true);
      const remaining = arm === r.direct ? [] : [...r.offered];
      for (const attempt of arm.attempts) {
        assert.match(attempt.patch, /^[0-9a-f]{64}$/);
        if (attempt.method === 'generate') {
          assert.equal(remaining.length, 0);
          assert.notEqual(arm, r.fixed);
          continue;
        }
        const index = remaining.findIndex(e => e.patch === attempt.patch && e.action === attempt.action);
        assert.ok(index >= 0);
        if (arm === r.fixed) assert.equal(index, 0);
        remaining.splice(index, 1);
        const grade = r.coverage.find(e => e.patch === attempt.patch)!.status;
        assert.equal(attempt.status === 'passed', grade === 'passed' || grade === 'online-only');
        assert.equal(arm.passed && attempt === arm.attempts.at(-1), grade === 'passed');
      }
    }
  }
  assert.deepEqual(publicMetrics(rows), data.summary.all);
  assert.deepEqual(publicMetrics(rows.slice(0, 10)), data.summary.quixbugs);
  assert.deepEqual(publicMetrics(rows.slice(10)), data.summary.humanevalfix);
  assert.equal(rows.flatMap(r => r.coverage).length, data.coverage.edits);
  assert.deepEqual(rows.filter(r => r.coverage.some(e => e.status === 'passed')).map(r => r.id), data.coverage.solvable);
});
