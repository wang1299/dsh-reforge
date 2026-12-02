import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { digest } from '../src/domain.js';
import { orderCandidates, selectCandidate, shortlist, type Gate, type Method } from '../src/candidate-memory-ranking.js';

const corpusPath = new URL('../../test/fixtures/candidate-memory-v1.json', import.meta.url);
const scoresPath = new URL('../../test/fixtures/candidate-memory-v1-scores.json', import.meta.url);
const family = z.object({ split: z.enum(['dev', 'test']), id: z.string(), strategies: z.array(z.string()).length(2),
  queries: z.array(z.object({ text: z.string(), target: z.union([z.literal(0), z.literal(1), z.null()]) })).length(6) });
const receipt = z.object({ rows: shortlist, denseMs: z.number().nonnegative().finite(), rerankMs: z.number().nonnegative().finite() });
const snapshot = z.object({ schema: z.literal(1), crossRevision: z.literal('1427fd652930e4ba29e8149678df786c240d8825'),
  fixtureSha: z.string(), results: z.object({ dev: z.record(z.string(), receipt), test: z.record(z.string(), receipt) }) });

function loadStudy() {
  const raw = readFileSync(corpusPath, 'utf8').replaceAll('\r\n', '\n');
  const families = family.array().parse(JSON.parse(raw));
  const scores = snapshot.parse(JSON.parse(readFileSync(scoresPath, 'utf8')));
  assert.equal(scores.fixtureSha, digest(raw), 'Scores refer to a different corpus');
  assert.equal(new Set(families.map(f => f.id)).size, families.length);
  function split(name: 'dev' | 'test') {
    const group = families.filter(f => f.split === name);
    assert.equal(group.length, 3);
    const eligible = group.flatMap(f => f.strategies.map((_, i) => f.id + '-' + i));
    const queries = group.flatMap(f => f.queries.map((q, i) => {
      const id = f.id + '-' + i;
      const record = scores.results[name][id];
      assert(record && orderCandidates(record.rows, eligible, 'dense'), 'Missing or invalid shortlist');
      return { id, target: q.target === null ? null : f.id + '-' + q.target, ...record };
    }));
    assert.equal(Object.keys(scores.results[name]).length, queries.length);
    return { eligible, queries };
  }
  return { dev: split('dev'), test: split('test') };
}
type Partition = ReturnType<typeof loadStudy>['dev'];
function evaluate(part: Partition, method: Method, gate: Gate) {
  let correct = 0, wrong = 0, missedPositive = 0, correctAbstentions = 0;
  for (const q of part.queries) {
    const { id } = selectCandidate(q.rows, part.eligible, method, gate);
    if (id !== null) { if (id === q.target) correct++; else wrong++; }
    if (q.target !== null && id !== q.target) missedPositive++;
    if (q.target === null && id === null) correctAbstentions++;
  }
  return { correct, wrong, offered: correct + wrong, total: part.queries.length, missedPositive, correctAbstentions };
}
function calibrate(part: Partition, method: Method): Gate {
  let bestUtility = -Infinity, bestCorrect = -1;
  let chosen: Gate | undefined;
  for (const minimum of method === 'dense' ? [0, .25, .5, .75] : [-8, -4, 0, 4])
    for (const margin of method === 'dense' ? [0, .05, .1, .2] : [0, .5, 1, 2]) {
      const gate = { minimum, margin };
      const { correct, wrong } = evaluate(part, method, gate);
      const utility = correct - 2 * wrong;
      if (utility > bestUtility || utility === bestUtility && correct > bestCorrect) {
        bestUtility = utility; bestCorrect = correct; chosen = gate;
      }
    }
  return chosen!;
}
export function candidateMemoryEvaluation() {
  const { dev, test } = loadStudy();
  function ranks(method: Method) {
    return test.queries.map(q => {
      const [first, second] = orderCandidates(q.rows, test.eligible, method)!;
      return { id: q.id, correct: first!.id === q.target, gap: first![method] - second![method] };
    });
  }
  function summary(method: Method) {
    const gate = calibrate(dev, method);
    const ranked = ranks(method);
    const half = ranked.sort((a,b) => b.gap - a.gap || a.id.localeCompare(b.id, 'en')).slice(0, ranked.length / 2);
    return { gate, development: evaluate(dev, method, gate), holdout: evaluate(test, method, gate),
      matchedCoverage: { offers: half.length, wrong: half.filter(q => !q.correct).length },
      topOneCorrect: ranked.filter(q => q.correct).length };
  }
  const denseRanks = ranks('dense'), crossRanks = ranks('cross');
  const times = (stage: 'denseMs' | 'rerankMs') => {
    const samples = test.queries.map(q => q[stage]).sort((a,b) => a-b);
    return { p50: samples[Math.ceil(samples.length*.5)-1], p95: samples[Math.ceil(samples.length*.95)-1] };
  };
  return { kind: 'frozen-synthetic-candidate-comparison', dense: summary('dense'), cross: summary('cross'),
    gained: crossRanks.filter((q,i) => q.correct && !denseRanks[i]!.correct).length,
    lost: crossRanks.filter((q,i) => !q.correct && denseRanks[i]!.correct).length,
    positiveQueries: test.queries.filter(q => q.target !== null).length,
    retrievedInThree: test.queries.filter(q => q.rows.some(r => r.id === q.target)).length,
    cpuMs: { queryAndDenseSearch: times('denseMs'), additionalCrossScoring: times('rerankMs') } };
}
export function candidateSearchGate() { return calibrate(loadStudy().dev, 'cross'); }
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(candidateMemoryEvaluation(), null, 2));
}
