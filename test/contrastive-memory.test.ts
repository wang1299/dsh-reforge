import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ContrastiveAdapter, LookupInteraction } from '../scripts/contrastive-agent.js';
import type { GenerateOptions } from '@deepseek-ai/dsh-llm';
import { decideMemory, hypotheses, validateHypothesis, type BoundMemory, type Observation } from '../scripts/contrastive-memory.js';
import { implementation, strategies } from '../scripts/contrastive-fixtures.js';
import { studyOutcome } from '../scripts/contrastive-study.js';

const pool: BoundMemory[] = [true,false].map(value => ({ id: String(value), revision: 4, verificationId: 'source-proof',
  strategy: strategies[value ? 'preserve':'reject'], property: 'timeout', condition: { field: 'field_nullable', value } }));
const scores = [{ id: 'false', cross: 8, dense: .8 }, { id: 'true', cross: 2, dense: .7 }];
const gate = { minimum: 0, margin: 2 };
test('the final tool receipt is checked even when the twelfth action exhausts the budget', async () => {
  const lookup = new LookupInteraction('none', () => { throw new Error('unused'); }, () => '');
  const adapter = new ContrastiveAdapter(async () => 0,'none','synthetic','quota',0,lookup);
  adapter.tools = 12;
  const failed = { messages: [{role: 'tool', isError: true, content: [{ type:'text', text:'{}' }]}] } as unknown as GenerateOptions;
  await assert.rejects(adapter.stream(failed)[Symbol.asyncIterator]().next(),/Unknown native tool result/);
  assert(adapter.failure); assert.equal(adapter.stopReason,null);
});
test('infrastructure and invalid baselines never count as observed model failures', () => {
  for (const r of ['acceptance_unknown','execution_unknown','failure_not_reproduced','file_drift','cancelled'])
    assert.throws(() => studyOutcome(false,r,'tool_cap'));
  assert.throws(() => studyOutcome(false,'incomplete_turn',null));
  assert.equal(studyOutcome(false,'incomplete_turn','model_stop'),'model_stop');
  assert.equal(studyOutcome(true,'independent_acceptance',null),'independent_acceptance');
});
test('a large score gap still requires a specific question; a host answer can choose the lower-ranked strategy', () => {
  for (const candidates of [pool,[...pool].reverse()]) {
    const missing = decideMemory(scores, candidates, {}, gate);
    assert.equal(missing.reason,'opposing_conditions'); assert.match(missing.question!.text,/explicitly null/); assert.equal(missing.memory,null);
    assert.equal(decideMemory(scores, candidates, { field_nullable: true },gate).memory?.id,'true');
    assert.equal(decideMemory(scores, candidates, { field_nullable: false },gate).memory?.id,'false');
  }
});
test('no fabricated question or advice from invalid identities, mixed fields or irrelevant scores', () => {
  for (const r of [decideMemory(scores.slice(1),pool,{},gate), decideMemory(scores,[pool[0]!,{ ...pool[1]!, property: 'quota' }],{},gate),
    decideMemory(scores,pool,{}, { ...gate, minimum: 9 }), decideMemory(scores,pool,{}, { ...gate, margin: NaN })]) {
    assert.equal(r.memory,null); assert.equal(r.question,null);
  }
});
test('model can decline clarification, cannot supply the owner answer and gets at most one resolution', () => {
  const calls: boolean[] = [];
  const interaction = new LookupInteraction('active', (_, resolve) => {
    calls.push(resolve); return decideMemory(scores,pool,resolve ? { field_nullable: true } : {},gate);
  }, () => 'configured timeout');
  assert.equal(interaction.clarify().reason,'unavailable'); assert.equal(interaction.lookup().reason,'opposing_conditions');
  assert.equal(interaction.lookup().reason,'unavailable'); assert.equal(interaction.delivered,false);
  assert.equal(interaction.clarify().strategy,strategies.preserve); assert.equal(interaction.clarify().reason,'unavailable');
  assert.deepEqual(calls,[false,true]); assert.equal(interaction.delivered,true);
});
test('paired discovery confounds two factors; crossed validation eliminates the spurious one', () => {
  const rows: Observation[] = [];
  for (const nullable of [true,false]) for (const required of [true,false]) {
    const row = { facts: { field_nullable: nullable, field_required: required }, passes: nullable, controlsPass: true };
    if (nullable === required) rows.push({ ...row, split: 'discovery' });
    rows.push({ ...row, split: 'validation' });
  }
  const truth = { field: 'field_nullable', value: true } as const;
  const nuisance = { field: 'field_required', value: true } as const;
  assert.deepEqual(hypotheses(rows),[truth,nuisance]); assert(validateHypothesis(rows,truth)); assert(!validateHypothesis(rows,nuisance));
  assert(!validateHypothesis(rows.slice(0,-1),truth));
  assert(!validateHypothesis(rows.map((r,i) => ({ ...r, controlsPass: i !== 1 })),truth));
  assert(!validateHypothesis(rows.map(r => ({ ...r, passes: true })),truth));
});
test('each selectable edit changes the broken implementation and offers distinct behavior', () => {
  assert.equal(new Set((['broken','fallback','reject','preserve'] as const).map(edit => implementation('limit',edit))).size,4);
});
