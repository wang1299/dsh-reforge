import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { digest } from '../src/domain.js';
import { projectFilePort, projectSchemaFacts } from '../src/project-facts.js';
import { RepairAgent } from '../src/repair-agent.js';
import { newStudyRoot } from './benefit-study-preflight.js';
import { studyProjectSentinel } from './benefit-study-files.js';
import { candidateSearchGate } from './candidate-memory-evaluate.js';
import { ContrastiveAdapter, LookupInteraction, type Arm } from './contrastive-agent.js';
import { buildContrastiveBank, openContrastiveBank, type Choose } from './contrastive-bank.js';
import { postcheckTargets, targetCase, targets, type Facts } from './contrastive-fixtures.js';
import { decideMemory, type BoundMemory } from './contrastive-memory.js';
import { openChoiceModel } from './contrastive-model.js';
import { runRepairLoop } from './repair-agent-demo.js';
import { repairWorkspace } from './repair-agent-workspace.js';
import { boundedStudyExecution, studyChildEnvironment, type StudyExecutionPort } from './study-bounded-python.js';
import { installStudyVendor } from './study-python-vendor.js';

export type Rank = (query: string, pool: BoundMemory[]) => unknown;
export function localRanker(python: string, root: string): Rank {
  return (query,pool) => JSON.parse(execFileSync(python, ['-I','-B',
    fileURLToPath(new URL('../../scripts/candidate-memory-score.py', import.meta.url)), 'rank'], {
    input: JSON.stringify({ query, candidates: pool.map(m => ({ id: m.id, text: m.strategy })) }), encoding: 'utf8',
    env: studyChildEnvironment(root), stdio: ['pipe','pipe','pipe'], timeout: 30000, maxBuffer: 8192, windowsHide: true })).rows;
}
export function studyOutcome(accepted: boolean, reason: string, policy: ContrastiveAdapter['stopReason']) {
  if (accepted && reason === 'independent_acceptance') return reason;
  if (!accepted && reason === 'incomplete_turn' && policy) return policy;
  throw new Error('Unscored infrastructure or controller outcome: '+reason);
}
export async function runContrastiveTrial(root: string, index: number, arm: Arm, execution: StudyExecutionPort,
  eligible: () => BoundMemory[], rank: Rank, choose: Choose, postcheck = false,
  variant?: { statedPolicy: boolean; schemaAtLookup: boolean; chooseRoute: Choose }) {
  const trial = await newStudyRoot(root), project = join(trial, 'project'); await mkdir(project);
  await writeFile(join(project, 'contract.py'), studyProjectSentinel);
  const item = targetCase(index,postcheck,variant?.statedPolicy); const task = (postcheck ? postcheckTargets : targets)[index]!;
  const path = 'input.schema.json';
  const bytes = JSON.stringify({ $schema: 'http://json-schema.org/draft-07/schema#', ...item.schema });
  await writeFile(join(project, path), bytes);
  const binding = { namespace: digest(project), taskId: randomUUID(), revision: 1 };
  const workspace = await repairWorkspace(trial, item, execution);
  const check = workspace.check.bind(workspace);
  let symptoms: string[] = [];
  workspace.check = async phase => {
    const receipt = await check(phase);
    if (receipt.exitCode === 1 && !receipt.timedOut && !receipt.cases.some(c => c.status === 'error' || c.status === 'skipped'))
      symptoms = receipt.cases.filter(c => c.status === 'failed').map(c => c.id);
    return receipt;
  };
  const gate = candidateSearchGate();
  let pinnedPool: string | undefined;
  const lookup = new LookupInteraction(arm, (query, clarify) => {
    const pool = eligible();
    const identity = digest(JSON.stringify(pool.map(m => [m.id,m.revision,m.verificationId,m.condition]).sort((a,b) => String(a[0]).localeCompare(String(b[0])))));
    if (clarify && identity !== pinnedPool) return { memory: null, question: null, reason: 'memory_changed' };
    pinnedPool = identity;
    const facts: Partial<Facts> = {};
    if (clarify || (variant?.schemaAtLookup ?? task.explicit)) {
      const actual = projectSchemaFacts({ ...binding, property: item.property, path, sha256: digest(bytes) }, binding, projectFilePort(project, binding));
      if (actual.state !== 'confirmed') return { memory: null, question: null, reason: 'unconfirmed_schema' };
      for (const f of actual.observations) if (f.field !== 'field_type' && typeof f.value === 'boolean') facts[f.field] = f.value;
    }
    return pool.length ? decideMemory(rank(query, pool), pool, facts, gate) : { memory: null, question: null, reason: 'no_verified_memory' };
  }, () => item.prompt+' '+symptoms.join(' ').replaceAll('_',' '));
  const initial = arm === 'initial' ? JSON.stringify(lookup.lookup()) : undefined;
  const adapter = new ContrastiveAdapter(choose, arm, item.prompt, item.property, index, lookup,postcheck,variant?.chooseRoute);
  const agent = new RepairAgent(item.prompt, workspace);
  await runRepairLoop(agent, adapter, ctx => lookup.register(ctx), initial, { provider: 'reforge-local-choice', model: 'bounded-choice' });
  const r = agent.report();
  if (adapter.failure) throw adapter.failure;
  assert(adapter.choices > 0, 'Trial ended without a model decision');
  return { task: item.id, arm, accepted: r.accepted, reason: studyOutcome(r.accepted,r.reason,adapter.stopReason), searches: lookup.searches, emptySearches: Number(lookup.searches > 0 && !lookup.delivered),
    clarifications: lookup.answers, provided: lookup.delivered, searchStage: adapter.searchStage, patches: adapter.patches, decisions: adapter.choices,
    tools: adapter.tools + Number(arm === 'initial'), ...(variant ? { lookupReason: lookup.lookupReason,
      clarifiedBeforePatch: adapter.clarifiedBeforePatch, codeDigest: workspace.initialDigest, contractDigest: workspace.contractDigest } : {}) };
}

async function askOwner(eligible: () => BoundMemory[], rank: Rank) {
  const query = 'Repair integer setting handling of an explicit null. Investigate the failure.';
  const pool = eligible(), scores = rank(query,pool), gate = candidateSearchGate();
  const initial = decideMemory(scores,pool,{},gate);
  if (!initial.question) return { reason: initial.reason };
  const reader = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await reader.question(initial.question.text+' [yes/no/unknown] ')).trim().toLowerCase();
    if (!['yes','no'].includes(answer)) return { reason: 'owner_unsure', strategy: null };
    if (JSON.stringify(eligible()) !== JSON.stringify(pool)) return { reason: 'memory_changed', strategy: null };
    const resolved = decideMemory(scores,pool,{ [initial.question.field]: answer === 'yes' },gate);
    return { reason: resolved.reason, strategy: resolved.memory?.strategy, revision: resolved.memory?.revision,
      verificationId: resolved.memory?.verificationId };
  } finally { reader.close(); }
}

export async function contrastiveStudy(mode: 'contracts' | 'clarify' | 'model' | 'model-postcheck', savedBank?: string) {
  if (savedBank) assert(mode === 'clarify' && /^run-[a-zA-Z0-9]{6}$/.test(savedBank), 'Expected a study run directory name');
  const root = await newStudyRoot(resolve('.probe-work/cm'));
  const python = process.env.EVOLVE_PYTHON ?? 'python';
  const execution = savedBank ? null : boundedStudyExecution(python,(await installStudyVendor(python, root)).vendor,root);
  const postcheck = mode === 'model-postcheck';
  const model = mode === 'model' || postcheck ? await openChoiceModel(process.env.REFORGE_LOCAL_MODEL_PYTHON ?? 'python', root) : null;
  try {
    const bank = savedBank ? await openContrastiveBank(resolve('.probe-work/cm',savedBank),python)
      : await buildContrastiveBank(root, python, execution!, model?.choose);
    try {
      assert.equal(bank.eligible().length, 2);
      const rank = localRanker(python,root);
      const trials: (Awaited<ReturnType<typeof runContrastiveTrial>> & { inputTokens: number })[] = [];
      if (model) for (const [index] of (postcheck ? postcheckTargets : targets).entries()) for (const arm of ['none','initial','active'] as const) {
        const start = model.tokens.length;
        const row = await runContrastiveTrial(root, index, arm, execution!, bank.eligible, rank, model.choose,postcheck);
        trials.push({ ...row, inputTokens: model.tokens.slice(start).reduce((sum, n) => sum+n, 0) });
      }
      const clarification = mode === 'clarify' ? await askOwner(bank.eligible,rank) : undefined;
      const summary = (['none','initial','active'] as const).map(arm => {
        const group = trials.filter(t => t.arm === arm);
        return { arm, total: group.length, accepted: group.filter(t => t.accepted).length,
          searches: group.reduce((sum,t) => sum+t.searches,0), emptySearches: group.reduce((sum,t) => sum+t.emptySearches,0),
          meanPatches: group.length ? group.reduce((sum,t) => sum+t.patches,0) / group.length : null };
      });
      const report = { protocol: postcheck ? 'contrastive-postcheck-v1' : 'contrastive-memory-v1', clarification, model: model && { name: 'Qwen2.5-Coder-0.5B-Instruct', weights: model.weights, device: model.device },
        providerCalls: 0, sources: bank.reports, trials, summary };
      await writeFile(join(root,'report.json'), JSON.stringify(report,null,2), { flag: 'wx' }); return { root, report };
    } finally { bank.close(); }
  } finally { model?.close(); }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2] ?? 'contracts'; assert(['contracts','clarify','model','model-postcheck'].includes(mode));
  assert(process.argv.length <= 4); console.log(JSON.stringify(await contrastiveStudy(mode as Parameters<typeof contrastiveStudy>[0],process.argv[3]),null,2));
}
