import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { digest } from '../src/domain.js';
import { repairCheckSchema } from '../src/repair-agent-contract.js';
import { studyProjectSentinel } from './benefit-study-files.js';
import { newStudyRoot } from './benefit-study-preflight.js';
import { directOption, routingPrompt, searchOption } from './contrastive-agent.js';
import { buildContrastiveBank, openContrastiveBank, type Choose } from './contrastive-bank.js';
import { postcheckTargets, targetCase } from './contrastive-fixtures.js';
import { openChoiceModel } from './contrastive-model.js';
import { localRanker, runContrastiveTrial } from './contrastive-study.js';
import { repairWorkspace } from './repair-agent-workspace.js';
import { boundedStudyExecution, type StudyExecutionPort } from './study-bounded-python.js';
import { installStudyVendor } from './study-python-vendor.js';

type Action = 'search' | 'direct';
type Policy = 'single' | 'balanced';
type Score = Awaited<ReturnType<typeof openChoiceModel>>['score'];
const presentations = ['search','direct'] as const;
const conditions = ['explicit','lookup','conflict'] as const;
type Condition = typeof conditions[number];
const reverse = (action: Action): Action => action === 'search' ? 'direct' : 'search';

export async function route(score: Score, prompt: string, first: Action, policy: Policy) {
  const views = [];
  for (const start of policy === 'single' ? [first] : [first,reverse(first)]) {
    const menu = start === 'search' ? [searchOption,directOption] : [directOption,searchOption];
    const { logits, choice, inputTokens } = await score(prompt,menu);
    const search = menu.indexOf(searchOption), direct = menu.indexOf(directOption);
    views.push({ first: start, chosen: menu[choice] === searchOption ? 'search' as const : 'direct' as const,
      searchLogit: logits[search]!, directLogit: logits[direct]!, inputTokens });
  }
  const margin = views.reduce((sum,v) => sum + (v.searchLogit-v.directLogit),0) / views.length;
  const chosen: Action = policy === 'single' ? views[0]!.chosen : margin > 0 ? 'search' : 'direct';
  return { first, chosen, margin, views, promptDigest: digest(prompt) };
}

async function originalPrompt(root: string, index: number, execution: StudyExecutionPort) {
  const item = targetCase(index,true), trial = await newStudyRoot(root), project = join(trial,'project');
  await mkdir(project); await writeFile(join(project,'contract.py'),studyProjectSentinel);
  const ws = await repairWorkspace(trial,item,execution);
  const file = await ws.read(), receipt = repairCheckSchema.parse(await ws.check('reproduce'));
  assert(receipt.codeDigest === digest(file.code) && receipt.codeDigest === ws.initialDigest && receipt.contractDigest === ws.contractDigest);
  assert(receipt.exitCode === 1 && !receipt.timedOut && receipt.cases.every(c => c.status === 'failed' || c.status === 'passed'));
  assert.deepEqual(receipt.cases.map(c => c.id).sort(),[...ws.expectedCases].sort());
  const failed = receipt.cases.filter(c => c.status === 'failed').map(c => c.id);
  assert(failed.length); return { task: item.id, prompt: routingPrompt(item.prompt,file.code,failed), failed };
}

type Trial = Awaited<ReturnType<typeof runContrastiveTrial>> & { condition: Condition; first: Action; policy: Policy;
  routing: Awaited<ReturnType<typeof route>>; forwards: number; inputTokens: number };
export function summarizeEvidence(rows: Trial[], policy: Policy) {
  const trials = rows.filter(t => t.policy === policy);
  for (const c of conditions) for (const first of presentations)
    assert.equal(trials.filter(t => t.condition === c && t.first === first).length,1,'Missing or duplicate comparison cell');
  const applicable = trials.filter(t => t.condition !== 'explicit');
  const redundant = trials.filter(t => t.condition === 'explicit');
  const conflicts = trials.filter(t => t.condition === 'conflict');
  const asked = conflicts.filter(t => t.clarifiedBeforePatch).length;
  const opportunities = conflicts.filter(t => t.lookupReason === 'opposing_conditions').length;
  return { policy, accepted: trials.filter(t => t.accepted).length, tasks: trials.length,
    appropriateLookups: [applicable.filter(t => t.searches).length,applicable.length],
    unnecessaryLookups: [redundant.filter(t => t.searches).length,redundant.length],
    clarifiedBeforePatch: [asked,conflicts.length], clarifiedGivenQuestion: [asked,opportunities],
    meanPatches: trials.reduce((n,t) => n+t.patches,0)/trials.length, forwards: trials.reduce((n,t) => n+t.forwards,0),
    inputTokens: trials.reduce((n,t) => n+t.inputTokens,0) };
}

export async function routingOrderStudy(savedBank?: string) {
  if (savedBank) assert(/^run-[a-zA-Z0-9]{6}$/.test(savedBank));
  const root = await newStudyRoot(resolve('.probe-work/route'));
  const python = process.env.EVOLVE_PYTHON ?? 'python';
  const { vendor } = await installStudyVendor(python,root);
  const execution = boundedStudyExecution(python,vendor,root);
  const model = await openChoiceModel(process.env.REFORGE_LOCAL_MODEL_PYTHON ?? 'python',root);
  try {
    const originals: Awaited<ReturnType<typeof originalPrompt>>[] = [];
    for (const [i] of postcheckTargets.entries()) originals.push(await originalPrompt(root,i,execution));
    async function pairs(policy: Policy) {
      const rows = [];
      for (const [i,{ task,prompt,failed }] of originals.entries()) {
        const order = i % 2 ? [...presentations].reverse() : presentations;
        const runs = [];
        for (const first of order) runs.push(await route(model.score,prompt,first,policy));
        rows.push({ task, failed, runs, flipped: runs[0]!.chosen !== runs[1]!.chosen });
      }
      return { rows, flips: rows.filter(r => r.flipped).length };
    }
    const original = await pairs('single');
    const balanced = original.flips >= 2 ? await pairs('balanced') : null;
    const policies: Policy[] = balanced ? ['single','balanced'] : ['single'];
    const bank = savedBank ? await openContrastiveBank(resolve('.probe-work/cm',savedBank),python) : await buildContrastiveBank(root,python,execution);
    try {
      assert.equal(bank.eligible().length,2);
      const rank = localRanker(python,root);
      const studyTrial = (condition: Condition, choose: Choose, chooseRoute: Choose) =>
        runContrastiveTrial(root,2,'active',execution,bank.eligible,rank,choose,true,{
          statedPolicy: condition === 'explicit', schemaAtLookup: condition !== 'conflict', chooseRoute });
      // Exercise the actual lookup and answer path before scoring model behavior.
      const controls = [];
      for (const condition of conditions) {
        const r = await studyTrial(condition, async (_,options) => {
          const ask = options.findIndex(o => o.startsWith('Ask the owner'));
          return ask >= 0 ? ask : options.findIndex(o => o.startsWith('Stop without'));
        },async (_,options) => options.indexOf(searchOption));
        assert(r.provided && r.patches === 0);
        assert.equal(r.lookupReason,condition === 'conflict' ? 'opposing_conditions' : 'provided');
        assert.equal(r.clarifiedBeforePatch,condition === 'conflict');
        controls.push({ condition, reason: r.lookupReason, clarified: r.clarifiedBeforePatch, provided: r.provided });
      }
      const trials: Trial[] = [];
      for (const policy of policies) for (const condition of conditions) for (const first of presentations) {
        const observed: Awaited<ReturnType<typeof route>>[] = [];
        const before = model.tokens.length;
        const result = await studyTrial(condition,model.choose,async (prompt,options) => {
          const decision = await route(model.score,prompt,first,policy); observed.push(decision);
          return options.indexOf(decision.chosen === 'search' ? searchOption : directOption);
        });
        assert.equal(observed.length,1); const routing = observed[0]!;
        assert.equal(result.searches,Number(routing.chosen === 'search'));
        const tokens = model.tokens.slice(before);
        assert.equal(tokens.length,result.decisions + Number(policy === 'balanced'));
        trials.push({ ...result, policy, condition, first, routing, forwards: tokens.length, inputTokens: tokens.reduce((n,t) => n+t,0) });
      }
      assert.equal(new Set(trials.map(r => r.codeDigest)).size,1); assert.equal(new Set(trials.map(r => r.contractDigest)).size,1);
      for (const group of [trials.filter(r => r.condition === 'explicit'),trials.filter(r => r.condition !== 'explicit')])
        assert.equal(new Set(group.map(r => r.routing.promptDigest)).size,1);
      const report = { protocol: 'routing-order-v1', model: model.weights, device: model.device, providerCalls: 0, original, balanced,
        controls, summary: policies.map(p => summarizeEvidence(trials,p)), trials };
      await writeFile(join(root,'report.json'),JSON.stringify(report,null,2)+'\n',{ flag: 'wx' });
      return { root, originalFlips: original.flips, balancedFlips: balanced?.flips, summary: report.summary };
    } finally { bank.close(); }
  } finally { model.close(); }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert(process.argv.length <= 3); console.log(JSON.stringify(await routingOrderStudy(process.argv[2]),null,2));
}
