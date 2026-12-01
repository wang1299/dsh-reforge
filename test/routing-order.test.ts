import assert from 'node:assert/strict';
import { test } from 'node:test';
import { directOption, routingPrompt, searchOption } from '../scripts/contrastive-agent.js';
import { targetCase } from '../scripts/contrastive-fixtures.js';
import { route } from '../scripts/routing-order-study.js';

test('same semantic action keeps its score when the presentation changes; balanced scoring removes a positional advantage', async () => {
  const prompt = 'Identical task evidence';
  const score = async (received: string, options: string[]) => {
    assert.equal(received,prompt); assert.deepEqual([...options].sort(),[directOption,searchOption].sort());
    const logits = options.map((option,i) => (i === 0 ? 5 : 0) + (option === searchOption ? 2 : 0));
    return { logits, choice: logits.indexOf(Math.max(...logits)), inputTokens: 111 };
  };
  assert.equal((await route(score,prompt,'search','single')).chosen,'search');
  assert.equal((await route(score,prompt,'direct','single')).chosen,'direct');
  for (const first of ['search','direct'] as const) {
    const result = await route(score,prompt,first,'balanced');
    assert.equal(result.margin,2); assert.equal(result.chosen,'search');
    assert.deepEqual(result.views.map(v => v.first),[first,first === 'search' ? 'direct' : 'search']);
    assert.equal(result.views.reduce((n,v) => n+v.inputTokens,0),222);
  }
});
test('the predeclared exact-tie decision is independent of the first label', async () => {
  const firstOnly = async () => ({ logits: [3,1], choice: 0, inputTokens: 10 });
  for (const first of ['search','direct'] as const) {
    const result = await route(firstOnly,'ambiguous',first,'balanced');
    assert.equal(result.margin,0); assert.equal(result.chosen,'direct');
  }
});
test('varying the evidence leaves the code, independent tests and original postcheck wording intact', () => {
  const explicit = targetCase(2,true,true), implicit = targetCase(2,true,false);
  assert.deepEqual(explicit,targetCase(2,true));
  assert.deepEqual({ ...explicit, prompt: implicit.prompt },implicit);
  assert.equal(explicit.prompt,implicit.prompt+' An explicit null must raise ValueError.');
  const failures = ['test_explicit_null','test_integer_values'];
  assert.equal(routingPrompt(implicit.prompt,implicit.before,failures),
    implicit.prompt+'\nSource function:\n'+implicit.before+'\nVerified failing tests: test_explicit_null, test_integer_values'+
    '\nDecide whether the available evidence is sufficient to choose how the setting handles null.');
});
