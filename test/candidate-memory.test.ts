import test from 'node:test';
import assert from 'node:assert/strict';
import { localCrossGate, selectCandidate } from '../src/candidate-memory-ranking.js';
import { candidateMemoryEvaluation } from '../scripts/candidate-memory-evaluate.js';

const rows = [{ id: 'a', dense: .9, cross: 3 }, { id: 'b', dense: .7, cross: 6 }];
const pool = ['a','b'];
const gate = { minimum: 0, margin: 0 };
test('the two rankers choose from identical candidates; missing, foreign and duplicate identities fail closed', () => {
  assert.equal(selectCandidate(rows, pool, 'dense', gate).id, 'a');
  assert.equal(selectCandidate(rows, pool, 'cross', gate).id, 'b');
  for (const invalid of [[], [rows[0]], [rows[0], rows[0]], [rows[0], { ...rows[1], id: 'other' }],
    [rows[0], { ...rows[1], cross: Infinity }]]) {
    assert.deepEqual(selectCandidate(invalid, pool, 'cross', gate), { id: null, reason: 'invalid_scores' });
  }
});
test('ties, weak scores and insufficient separation abstain; a sufficient exact margin qualifies', () => {
  assert.equal(selectCandidate([{ ...rows[0], dense: .7 }, rows[1]], pool, 'dense', gate).reason, 'ambiguous');
  assert.equal(selectCandidate(rows, pool, 'cross', { minimum: 7, margin: 0 }).reason, 'low_score');
  assert.equal(selectCandidate(rows, pool, 'cross', { minimum: 6, margin: 4 }).reason, 'ambiguous');
  assert.equal(selectCandidate(rows, pool, 'cross', { minimum: 6, margin: 3 }).id, 'b');
});
test('public CPU score replay preserves matched coverage, rank flips, denominators and abstentions', () => {
  const result = candidateMemoryEvaluation();
  assert.deepEqual(result.cross.gate, localCrossGate);
  assert.equal(result.positiveQueries, 12);
  assert.equal(result.retrievedInThree, 12);
  assert.deepEqual([result.gained,result.lost], [3,3]);
  assert.equal(result.dense.topOneCorrect, 8);
  assert.equal(result.cross.topOneCorrect, result.dense.topOneCorrect + result.gained - result.lost);
  assert.deepEqual(result.dense.matchedCoverage, { offers: 9, wrong: 4 });
  assert.deepEqual(result.cross.matchedCoverage, { offers: 9, wrong: 5 });
  for (const m of [result.dense,result.cross]) {
    assert.equal(m.holdout.total, 18);
    assert.equal(m.holdout.offered, m.holdout.correct + m.holdout.wrong);
    assert.equal(m.holdout.missedPositive, 12 - m.holdout.correct);
  }
});
