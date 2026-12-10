import { digest } from './domain.js';
import { prepareTextIndex } from './retrieval-index.js';
import { rankText, retrievalTokens, type TextDocument, type TextMatch } from './retrieval.js';

// TypeScript adaptation of ExpeRepair's retrieve_examples_with_weights (MIT).
// Source and attribution are documented in ADR075 and LICENSE.
function normalizedScores(rows: TextMatch[]): Map<string, number> {
  let min = Infinity, max = -Infinity;
  for (const { rawScore } of rows) {
    min = Math.min(min, rawScore);
    max = Math.max(max, rawScore);
  }
  if (min === max) return new Map();
  return new Map(rows.map(({ id, rawScore }) => [id, (rawScore - min) / (max - min + 1e-8)]));
}

export function testNameTerms(names: readonly string[]): string {
  return names.map(name => name.slice(5).replaceAll('_', ' ')).join(' ');
}

type FieldIndex = Pick<ReturnType<typeof prepareTextIndex>, 'rank'>;
const rebuiltIndex = (docs: TextDocument[]): FieldIndex => ({ rank: query => rankText(query, docs) });

function buildPair(docs: TextDocument[], failureDocs: TextDocument[], index: (rows: TextDocument[]) => FieldIndex) {
  const counts = new Map<string, number>();
  for (const doc of failureDocs) {
    for (const term of new Set(retrievalTokens(doc.strategy))) counts.set(term, (counts.get(term) ?? 0) + 1);
  }
  // A token shared by every candidate can only separate records by length or repetition.
  const distinguishing = new Set([...counts].filter(([, n]) => n < docs.length).map(([term]) => term));
  return { task: index(docs), failure: index(failureDocs), distinguishing };
}

/** Only rerank records already admitted by the lexical and evidence gates. */
export class FailureFieldRanker {
  private previous?: { key: string } & ReturnType<typeof buildPair>;

  constructor(private readonly reuse = true) {}

  score(summary: string, failedTests: readonly string[], candidates: TextDocument[],
    sourceFailures: ReadonlyMap<string, string[]>): Map<string, number> | null {
    if (candidates.length < 2 || !failedTests.length) return null;
    const docs = [...candidates].sort((a, b) => a.id.localeCompare(b.id));
    const failureDocs: TextDocument[] = [];
    let textBytes = 0;
    for (const { id, title, strategy } of docs) {
      const names = sourceFailures.get(id);
      if (!names?.length) return null;
      const terms = testNameTerms(names);
      failureDocs.push({ id, title: '', strategy: terms });
      textBytes += Buffer.byteLength(id) + Buffer.byteLength(title) + Buffer.byteLength(strategy) + Buffer.byteLength(terms);
    }
    let pair;
    if (this.reuse && docs.length <= 1024 && textBytes <= 512 * 1024) {
      const key = digest(JSON.stringify(docs.map(({ id, title, strategy }, i) => [id, title, strategy, failureDocs[i]!.strategy])));
      if (this.previous?.key !== key) {
        this.previous = { key, ...buildPair(docs, failureDocs, prepareTextIndex) };
      }
      pair = this.previous;
    } else {
      this.previous = undefined;
      pair = buildPair(docs, failureDocs, rebuiltIndex);
    }
    const symptoms = testNameTerms(failedTests);
    if (!retrievalTokens(symptoms).some(term => pair.distinguishing.has(term))) return null;
    const failure = normalizedScores(pair.failure.rank(symptoms));
    if (!failure.size) return null;
    const task = normalizedScores(pair.task.rank(summary));
    return new Map(docs.map(({ id }) => [id, 0.9 * failure.get(id)! + 0.1 * (task.get(id) ?? 0)]));
  }
}
