import { orderCandidates, selectCandidate, type Gate } from '../src/candidate-memory-ranking.js';
import { factors, questions, type Facts, type Predicate } from './contrastive-fixtures.js';

export interface Observation { facts: Facts; passes: boolean; controlsPass: boolean; split: 'discovery' | 'validation' }
export function hypotheses(rows: readonly Observation[]) {
  const examples = rows.filter(r => r.split === 'discovery');
  if (!examples.some(r => r.passes) || !examples.some(r => !r.passes) || examples.some(r => !r.controlsPass)) return [];
  return factors.flatMap(field => [true, false].map(value => ({ field, value })))
    .filter(p => examples.every(r => (r.facts[p.field] === p.value) === r.passes));
}

/** Require a fresh crossed design and a real regression control at every cell. */
export function validateHypothesis(rows: readonly Observation[], p: Predicate) {
  const controls = rows.filter(r => r.split === 'validation');
  const cells = new Set(controls.map(r => JSON.stringify(factors.map(f => r.facts[f]))));
  return hypotheses(rows).some(h => h.field === p.field && h.value === p.value)
    && cells.size === 4 && controls.every(r => r.controlsPass && r.passes === (r.facts[p.field] === p.value));
}

export interface BoundMemory {
  id: string; revision: number; verificationId: string; strategy: string; property: string; condition: Predicate;
}
export function decideMemory(raw: unknown, pool: readonly BoundMemory[], facts: Partial<Facts>, gate: Gate) {
  const empty = (reason: string) => ({ reason, memory: null, question: null });
  const ids = pool.map(m => m.id);
  const rows = orderCandidates(raw, ids, 'cross');
  if (!rows || !Number.isFinite(gate.minimum) || !Number.isFinite(gate.margin) || gate.margin < 0
    || new Set(pool.map(m => m.property)).size !== 1) return empty('invalid_scores');
  const relevant = rows.filter(r => r.cross >= gate.minimum).filter(r => {
    const { field, value } = pool.find(m => m.id === r.id)!.condition;
    return facts[field] === undefined || facts[field] === value;
  });
  if (!relevant.length) return empty('no_applicable_candidate');
  const plausible = relevant.map(r => pool.find(m => m.id === r.id)!);
  const unresolved = plausible.find(m => facts[m.condition.field] === undefined);
  if (unresolved) {
    const { field, value } = unresolved.condition;
    const opposed = plausible.some(m => m.condition.field === field && m.condition.value !== value);
    return { reason: opposed ? 'opposing_conditions' : 'condition_unknown', memory: null, question: { field, text: questions[field] } };
  }
  const ranked = selectCandidate(relevant, relevant.map(r => r.id), 'cross', gate);
  return { reason: ranked.reason, memory: pool.find(m => m.id === ranked.id) ?? null, question: null };
}
