import { z } from 'zod';

const scored = z.object({ id: z.string().min(1).max(96), dense: z.number().finite().min(-1.00001).max(1.00001), cross: z.number().finite() }).strict();
export const shortlist = z.array(scored).min(1).max(3);
const hybridShortlist = z.array(scored).min(1).max(6);
export type Scores = z.infer<typeof shortlist>;
export type Method = 'dense' | 'cross';
export interface Gate { minimum: number; margin: number }

/** Frozen development thresholds for the pinned multilingual Cross-Encoder (ADR070). */
export const localCrossGate: Gate = { minimum: -8, margin: 2 };

/** Accept only unique eligible IDs and a full shortlist (or the entire smaller pool). */
export function orderCandidates(raw: unknown, eligible: readonly string[], method: Method, limit: 3 | 6 = 3) {
  const parsed = (limit === 3 ? shortlist : hybridShortlist).safeParse(raw);
  if (!parsed.success || parsed.data.length !== Math.min(limit, eligible.length)
    || new Set(eligible).size !== eligible.length || new Set(parsed.data.map(x => x.id)).size !== parsed.data.length
    || parsed.data.some(row => !eligible.includes(row.id))) return null;
  return parsed.data.sort((a, b) => b[method] - a[method] || (a.id < b.id ? -1 : 1));
}

export function selectCandidate(raw: unknown, eligible: readonly string[], method: Method, gate: Gate, limit: 3 | 6 = 3) {
  const ordered = orderCandidates(raw, eligible, method, limit);
  if (!ordered || !Number.isFinite(gate.minimum) || !Number.isFinite(gate.margin) || gate.margin < 0)
    return { id: null, reason: 'invalid_scores' } as const;
  const top = ordered[0]!;
  if (top[method] < gate.minimum) return { id: null, reason: 'low_score' } as const;
  const next = ordered[1];
  if (next && (top[method] === next[method] || top[method] - next[method] < gate.margin))
    return { id: null, reason: 'ambiguous' } as const;
  return { id: top.id, reason: 'provided' } as const;
}

/** One-based reciprocal ranks. Equal scores retain dense-then-lexical insertion order. */
export function reciprocalRanks(denseIds: readonly string[], lexicalIds: readonly string[]) {
  const scores = new Map<string, number>();
  for (const ranking of [denseIds, lexicalIds]) {
    ranking.forEach((id, rank) => scores.set(id, (scores.get(id) ?? 0) + 1 / (61 + rank)));
  }
  return [...scores.keys()].sort((a, b) => scores.get(b)! - scores.get(a)!);
}

export function hybridCrossDecision(raw: unknown, denseIds: unknown, lexicalIds: readonly string[], eligible: readonly string[], fuse = false) {
  const dense = z.array(z.string()).max(3).safeParse(denseIds);
  if (!dense.success || dense.data.length !== Math.min(3, eligible.length)
    || new Set(dense.data).size !== dense.data.length || dense.data.some(id => !eligible.includes(id))
    || lexicalIds.length > 3 || new Set(lexicalIds).size !== lexicalIds.length || lexicalIds.some(id => !eligible.includes(id))) return null;
  const union = [...new Set([...dense.data, ...lexicalIds])];
  const candidates = fuse ? reciprocalRanks(dense.data, lexicalIds).slice(0, 3) : union;
  const decision = selectCandidate(raw, candidates, 'cross', localCrossGate, fuse ? 3 : 6);
  if (decision.reason === 'invalid_scores') return null;
  return { decision, shortlist: { lexical: lexicalIds.length, dense: dense.data.length,
    overlap: dense.data.length + lexicalIds.length - union.length, union: union.length } };
}
