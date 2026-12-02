import { z } from 'zod';

const scored = z.object({ id: z.string().min(1).max(96), dense: z.number().finite().min(-1.00001).max(1.00001), cross: z.number().finite() }).strict();
export const shortlist = z.array(scored).min(1).max(3);
export type Scores = z.infer<typeof shortlist>;
export type Method = 'dense' | 'cross';
export interface Gate { minimum: number; margin: number }

/** Frozen development thresholds for the pinned multilingual Cross-Encoder (ADR070). */
export const localCrossGate: Gate = { minimum: -8, margin: 2 };

/** Accept only unique eligible IDs and a full shortlist (or the entire smaller pool). */
export function orderCandidates(raw: unknown, eligible: readonly string[], method: Method) {
  const parsed = shortlist.safeParse(raw);
  if (!parsed.success || parsed.data.length !== Math.min(3, eligible.length)
    || new Set(eligible).size !== eligible.length || new Set(parsed.data.map(x => x.id)).size !== parsed.data.length
    || parsed.data.some(row => !eligible.includes(row.id))) return null;
  return parsed.data.sort((a, b) => b[method] - a[method] || (a.id < b.id ? -1 : 1));
}

export function selectCandidate(raw: unknown, eligible: readonly string[], method: Method, gate: Gate) {
  const ordered = orderCandidates(raw, eligible, method);
  if (!ordered || !Number.isFinite(gate.minimum) || !Number.isFinite(gate.margin) || gate.margin < 0)
    return { id: null, reason: 'invalid_scores' } as const;
  const top = ordered[0]!;
  if (top[method] < gate.minimum) return { id: null, reason: 'low_score' } as const;
  const next = ordered[1];
  if (next && (top[method] === next[method] || top[method] - next[method] < gate.margin))
    return { id: null, reason: 'ambiguous' } as const;
  return { id: top.id, reason: 'provided' } as const;
}
