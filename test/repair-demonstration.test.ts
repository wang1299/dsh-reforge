import test from 'node:test';
import assert from 'node:assert/strict';
import { digest } from '../src/domain.js';
import { compileAgentContext } from '../src/agent-context.js';
import { approvedRepairExample, compileRepairContext, repairApprovalsSchema } from '../src/repair-demonstration.js';
import { syntheticContextInput } from './context-fixture.js';

const input = syntheticContextInput(['transaction rollback']);
const experience = input.experience;
const diff = ['diff --git a/cache.py b/cache.py', 'index 1234567..abcdef0 100644', '--- a/cache.py', '+++ b/cache.py',
  '@@ -1,2 +1,2 @@', ' def count(rows):', '-    return 0', '+    return len(rows)'].join('\n');
const proof = { id: experience.verificationId!, verified: true, sourceTaskId: experience.sourceTaskId, repoId: experience.scope.repoId, diff };
const approvals = [{ verificationId: proof.id, diffSha256: digest(diff) }];

test('an owner-approved source hunk renders a bounded pair and omits repository metadata', () => {
  const rendered = approvedRepairExample(experience, proof, approvals)!;
  assert.match(rendered, /### Wrong Patch:[\s\S]+def count\(rows\):\n    return 0/);
  assert.match(rendered, /### Correct Patch:[\s\S]+def count\(rows\):\n    return len\(rows\)/);
  assert.doesNotMatch(rendered, /cache\.py|abcdef0/);
  assert.equal(approvedRepairExample(experience, proof, []), undefined);
  for (const change of [{ verified: false }, { sourceTaskId: 'other' }, { repoId: 'other' }, { id: 'other' }, { diff: diff + '\n' }])
    assert.equal(approvedRepairExample(experience, { ...proof, ...change }, approvals), undefined);
  assert.equal(approvedRepairExample({ ...experience, status: 'disabled' }, proof, approvals), undefined);
  assert.ok(!repairApprovalsSchema.safeParse([...approvals, ...approvals]).success);
});

test('omit non-source, partial, redacted or multiple hunks even when their exact bytes were approved', () => {
  for (const invalid of [diff + '\n' + diff, diff + '\n@@ -2 +3 @@', diff.replace('1,2', '1,8'),
    diff.replaceAll('cache.py', 'tests/cache.py'), diff.replaceAll('cache.py', 'conftest.py'), diff.replaceAll('cache.py', '../cache.py'),
    diff.replace('return 0', 'return [REDACTED]'), diff.replace('return 0', 'return [EMAIL]'), diff + '\n+' + 'x'.repeat(3000)]) {
    assert.equal(approvedRepairExample(experience, { ...proof, diff: invalid }, [{ ...approvals[0]!, diffSha256: digest(invalid) }]), undefined);
  }
});

test('the full paired example fits atomically after selected facts including JSON escaping', () => {
  const repairExample = approvedRepairExample(experience, proof, approvals)!;
  const baseline = compileAgentContext(input);
  const expanded = compileRepairContext({ ...input, repairExample });
  assert.deepEqual(compileRepairContext(input), baseline);
  assert.equal(expanded.decision.providedBytes, Buffer.byteLength(expanded.text));
  assert.equal(expanded.decision.fullBytes - baseline.decision.fullBytes, Buffer.byteLength(expanded.text) - Buffer.byteLength(baseline.text));
  assert.equal(JSON.parse(expanded.text.split('\n')[1]!).repairExample, repairExample);
  assert.deepEqual(expanded.decision.includedFacts, baseline.decision.includedFacts);
  const budget = { ...input.policy, maxNoticeBytes: Buffer.byteLength(expanded.text) };
  assert.equal(compileRepairContext({ ...input, repairExample, policy: budget }).text, expanded.text);
  assert.equal(compileRepairContext({ ...input, repairExample, policy: { ...budget, maxNoticeBytes: budget.maxNoticeBytes - 1 } }).text, baseline.text);
});
