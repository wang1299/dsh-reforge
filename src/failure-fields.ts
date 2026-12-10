import { digest } from './domain.js';
import { prepareTextIndex } from './retrieval-index.js';
import { rankText, type TextDocument, type TextMatch } from './retrieval.js';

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

/** Only rerank records already admitted by the lexical and evidence gates. */
export class FailureFieldRanker {
  private previous?: { key: string; failure: FieldIndex; task: FieldIndex };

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
        this.previous = { key, failure: prepareTextIndex(failureDocs), task: prepareTextIndex(docs) };
      }
      pair = this.previous;
    } else {
      this.previous = undefined;
      pair = { failure: rebuiltIndex(failureDocs), task: rebuiltIndex(docs) };
    }
    const failure = normalizedScores(pair.failure.rank(testNameTerms(failedTests)));
    if (!failure.size) return null;
    const task = normalizedScores(pair.task.rank(summary));
    return new Map(docs.map(({ id }) => [id, 0.9 * failure.get(id)! + 0.1 * (task.get(id) ?? 0)]));
  }
}
