import { z } from 'zod';
import { compileAgentContext, type AgentContextInput } from './agent-context.js';
import { digest, hashSchema, idSchema, redact, type Experience, type Verification } from './domain.js';

export const repairApprovalsSchema = z.array(z.object({ verificationId: idSchema, diffSha256: hashSchema }).strict()).max(32)
  .refine(rows => new Set(rows.map(r => r.verificationId)).size === rows.length, 'Duplicate verification approval');
export type RepairApproval = z.infer<typeof repairApprovalsSchema>[number];

/** Preserve the frozen fact-selection algorithm. Append only an intact approved example that fits. */
export function compileRepairContext(input: AgentContextInput & { repairExample?: string }) {
  const base = compileAgentContext(input);
  if (!input.repairExample || base.decision.status === 'invalid_source') return base;
  const extra = JSON.stringify({ repairExample: input.repairExample }).slice(1);
  const bytes = Buffer.byteLength(extra);
  const decision = { ...base.decision, fullBytes: base.decision.fullBytes + bytes };
  if (decision.status !== 'provided' || decision.providedBytes + bytes > decision.budgetBytes)
    return { text: base.text, decision };
  if (!base.text.endsWith('}')) throw new Error('Unexpected experience notice format');
  const text = base.text.slice(0, -1) + ',' + extra;
  return { text, decision: { ...decision, providedBytes: Buffer.byteLength(text) } };
}

/** Adapted from the ExpeRepair patch writer's paired example formatter (MIT, see LICENSE). */
type SourceDiff = Pick<Verification, 'id' | 'verified' | 'sourceTaskId' | 'repoId' | 'diff'>;
export function approvedRepairExample(experience: Experience, proof: SourceDiff | null, approvals: readonly RepairApproval[]): string | undefined {
  if (!proof?.verified || experience.status !== 'source_verified' || experience.verificationId !== proof.id
    || experience.scope.repoId !== proof.repoId || experience.sourceTaskId !== proof.sourceTaskId
    || !approvals.some(a => a.verificationId === proof.id && a.diffSha256 === digest(proof.diff))) return;
  const diff = proof.diff;
  if (Buffer.byteLength(diff) > 3000 || redact(diff) !== diff || /\[(?:REDACTED|EMAIL|LOCAL_PATH)\]|```|[\u0000-\u0008\u000b-\u001f\u007f]/u.test(diff)) return;
  const [header, index, oldFile, newFile, hunk, ...body] = diff.replace(/\n$/, '').split('\n');
  const path = /^diff --git a\/([\w./-]+\.py) b\/\1$/.exec(header ?? '')?.[1];
  if (!path || path.split('/').some(part => !part || part.startsWith('.') || /^(?:tests?|test_.+|conftest\.py)$|_test\.py$/i.test(part))
    || !/^index [0-9a-f]+\.\.[0-9a-f]+ 100(?:644|755)$/.test(index ?? '') || oldFile !== '--- a/' + path || newFile !== '+++ b/' + path) return;
  const counts = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(?: .*)?$/.exec(hunk ?? '');
  if (!counts || !body.some(l => l.startsWith('-')) || !body.some(l => l.startsWith('+'))) return;
  const before: string[] = [], after: string[] = [];
  for (const line of body) {
    if (!/^[ +-]/.test(line)) return;
    if (line[0] !== '+') before.push(line.slice(1));
    if (line[0] !== '-') after.push(line.slice(1));
  }
  if (before.length !== Number(counts[1] ?? 1) || after.length !== Number(counts[2] ?? 1)
    || Math.max(before.length, after.length) > 24) return;
  const example = ['Historical repair example from another task. Adapt its change to the current function.',
    '=== Example 1 ===', '### Wrong Patch:', '```python', ...before, '```', '', '### Correct Patch:', '```python', ...after, '```'].join('\n');
  return Buffer.byteLength(example) <= 1800 ? example : undefined;
}
