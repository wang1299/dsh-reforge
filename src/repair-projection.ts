import { z } from 'zod';
import { digest, hashSchema } from './domain.js';

const signal = z.object({ tool: z.enum(['reproduce', 'search_experience', 'submit_patch', 'verify', 'judge']),
  outcome: z.enum(['passed', 'failed', 'unavailable', 'duplicate', 'admission', 'behavior', 'provided', 'withdrawn']),
  artifact: hashSchema }).strict();
export type RepairSignal = z.infer<typeof signal>;
const skills = {
  diagnose: { rule: 'Use reproduced failure evidence to decide whether a prior repair applies.', tools: ['search_experience'] },
  edit: { rule: 'Preserve the function signature and submit only a replacement function.', tools: ['submit_patch'] },
  review: { rule: 'Consider current constraints before historical advice.', tools: ['judge'] },
} as const;
export type RepairSkill = keyof typeof skills;

/** Pin goal and active skill. Offloaded results are addressed by digest, never by a model-provided path. */
export function projectRepair(goal: string, skill: RepairSkill, history: RepairSignal[], budget = 4096) {
  z.string().trim().min(1).max(1500).parse(goal);
  z.number().int().min(512).max(16384).parse(budget);
  if (!Object.hasOwn(skills, skill)) throw new Error('Unknown repair skill');
  const events = z.array(signal).max(128).parse(history);
  const unique = [...new Map(events.reverse().map(e => [digest(JSON.stringify(e)), e])).values()].reverse();
  const recent = unique.slice(-4);
  const counts: Record<string, number> = {};
  function compact(event: RepairSignal) {
    counts[event.outcome] = (counts[event.outcome] ?? 0) + 1;
  }
  unique.slice(0, -4).forEach(compact);
  for (;;) {
    const text = JSON.stringify({ goal, skill, ...skills[skill], counts, recent });
    const bytes = Buffer.byteLength(text);
    if (bytes <= budget) return { text, bytes, omittedDuplicates: events.length - unique.length, retained: recent.length };
    if (!recent.length) throw new Error('Required repair projection exceeds budget');
    compact(recent.shift()!);
  }
}
