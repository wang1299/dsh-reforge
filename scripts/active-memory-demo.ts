/** Scripted policy in isolated synthetic workspaces. No model service. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { EvolveService } from '../src/service.js';
import { RepairAgent } from '../src/repair-agent.js';
import { applicability, snapshot } from '../src/repository.js';
import { candidateSearchGate } from './candidate-memory-evaluate.js';
import { selectCandidate } from '../src/candidate-memory-ranking.js';
import { studyCases } from './benefit-study-cases.js';
import { createStudySourceBank, newStudyRoot } from './benefit-study-preflight.js';
import { repairWorkspace } from './repair-agent-workspace.js';
import { RepairScript, runRepairLoop } from './repair-agent-demo.js';
import { boundedStudyExecution, studyChildEnvironment } from './study-bounded-python.js';
import { installStudyVendor } from './study-python-vendor.js';

type Arm = 'none' | 'initial' | 'active';
const goal = 'Repair the preferences persistence failure.';
const item = studyCases.find(c => c.id === 'preferences_patch')!;
const toolName = 'search_experience';
type Reference = { reason: string; memory: { id: string; revision: number; verificationId: string; strategy: string } | null };
class SearchScript extends RepairScript {
  searches = 0;
  delivered?: Reference;
  sawInitial = false;
  private lookupId?: ReturnType<typeof ToolCallId>;
  constructor(private arm: Arm, private initial?: string) { super(item.reference, item.before, 'happy', null); }
  protected override last(options: GenerateOptions) {
    // The patch policy needs the most recent repair receipt, independent of the lookup result.
    const messages = options.messages.filter(m => m.role !== 'tool' || !this.lookupId || m.toolCallId !== this.lookupId);
    return super.last({ ...options, messages });
  }
  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (this.initial && options.messages.some(m => m.role === 'user' && m.content.some(b => b.type === 'text' && b.text === this.initial))) this.sawInitial = true;
    const lastTool = options.messages.findLast(m => m.role === 'tool');
    if (lastTool?.role === 'tool' && this.lookupId && lastTool.toolCallId === this.lookupId) {
      const text = lastTool.content[0]; assert(!lastTool.isError && text?.type === 'text');
      const result: Reference = JSON.parse(text.text);
      assert(result.reason === 'provided' ? result.memory?.verificationId : result.memory === null);
      this.delivered = result;
      yield* super.stream(options);
      return;
    }
    const prior = this.last(options);
    if (this.arm === 'active' && !this.searches && prior?.result.reason === 'failure_reproduced') {
      const symptoms = prior.result.cases!.filter(c => c.status === 'failed').map(c => c.id);
      assert(symptoms.length && options.tools?.some(t => t.name === toolName));
      this.lookupId = ToolCallId(randomUUID()); this.searches++; this.calls++; this.nativeCalls++;
      const args = JSON.stringify({ symptoms });
      yield { type: 'block-start', index: 0, blockType: 'tool-call' };
      yield { type: 'tool-call-delta', index: 0, id: this.lookupId, name: toolName, argumentsDelta: args };
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: this.lookupId, name: toolName, arguments: args } };
      yield { type: 'finish', reason: { kind: 'tool-calls' } }; return;
    }
    yield* super.stream(options);
  }
}

export async function activeMemoryDemo() {
  const python = process.env.EVOLVE_PYTHON ?? 'python';
  const root = await newStudyRoot(resolve('.probe-work/active-mem'));
  const gate = candidateSearchGate();
  const { vendor } = await installStudyVendor(python, root);
  const execution = boundedStudyExecution(python, vendor, root);
  const arms = [];
  for (const arm of ['none','initial','active'] as const) {
    const trial = await newStudyRoot(root);
    const bank = await createStudySourceBank(trial, python, studyChildEnvironment(trial));
    try {
      const service = new EvolveService(bank.store, bank.repo, { trusted: false, python, acceptanceDir: join(trial, 'runner-checks'),
        regressionPath: 'tests', timeoutMs: 15000 });
      function search(query: string): Reference {
        const eligible = bank.store.experiences().filter(e => {
          const proof = e.verificationId && bank.store.verification(e.verificationId);
          return e.status === 'source_verified' && proof && proof.verified && proof.sourceTaskId === e.sourceTaskId && proof.repoId === e.scope.repoId
            && service.provenance(e).complete && !applicability(e.scope, snapshot(bank.repo, Object.keys(e.scope.requiredFiles)).scope);
        });
        if (!eligible.length) return { reason: 'no_eligible_memory', memory: null };
        const candidates = eligible.map(e => ({ id: e.id, text: e.title + '\n' + e.strategy }));
        const response = execFileSync(python, ['-I', '-B', fileURLToPath(new URL('../../scripts/candidate-memory-score.py', import.meta.url)), 'rank'], {
          input: JSON.stringify({ query, candidates }), env: studyChildEnvironment(trial), encoding: 'utf8',
          stdio: ['pipe','pipe','pipe'], timeout: 30000, maxBuffer: 8192, windowsHide: true });
        const decision = selectCandidate(JSON.parse(response).rows, candidates.map(c => c.id), 'cross', gate);
        const match = eligible.find(e => e.id === decision.id);
        return { reason: decision.reason, memory: match ? { id: match.id, revision: match.revision, verificationId: match.verificationId!, strategy: match.strategy } : null };
      }
      const workspace = await repairWorkspace(trial, item, execution);
      let symptoms: string[] = [];
      const check = workspace.check.bind(workspace);
      workspace.check = async phase => {
        const receipt = await check(phase);
        if (phase === 'reproduce') symptoms = receipt.cases.filter(c => c.status === 'failed').map(c => c.id);
        return receipt;
      };
      let reference = arm === 'initial' ? search(goal) : null;
      const first = reference ? JSON.stringify(reference) : undefined;
      const adapter = new SearchScript(arm, first);
      const agent = new RepairAgent(goal, workspace);
      let lookups = 0;
      await runRepairLoop(agent, adapter, ctx => {
        if (arm !== 'active') return;
        ctx.tools.register(defineTool({ name: toolName, description: 'Look up qualified synthetic repair experience using the reproduced test failures.',
          parameters: { symptoms: { type: 'array', required: true, items: { type: 'string' } } },
          output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
          async execute(args, execution) {
            const state = agent.snapshot();
            if (execution.signal.aborted || lookups || !symptoms.length || state.status !== 'running'
              || !state.steps.some(s => s.action === 'reproduce' && s.state === 'completed') || JSON.stringify(args.symptoms) !== JSON.stringify(symptoms))
              return { reason: 'unavailable', memory: null };
            lookups++;
            reference = search(goal + ' ' + symptoms.join(' ').replaceAll('_', ' '));
            return reference;
          } }));
      }, first);
      const accepted = agent.report().accepted;
      assert(accepted && adapter.sawInitial === (arm === 'initial') && !!adapter.delivered === (arm === 'active') && lookups === adapter.searches);
      if (arm === 'active') assert.deepEqual(adapter.delivered, reference);
      if (arm !== 'none') assert(reference && reference.reason !== 'invalid_scores');
      arms.push({ arm, accepted, requests: adapter.calls, nativeCalls: adapter.nativeCalls, searches: (first ? 1 : 0) + lookups,
        lookupReason: reference?.reason ?? null, referenceProvided: !!reference?.memory, observedToolReply: !!adapter.delivered });
    } finally { bank.store.close(); }
  }
  const report = { kind: 'scripted-active-memory', arms, providerHttpCalls: 0, benefitMeasured: false };
  await writeFile(join(root, 'result.json'), JSON.stringify(report, null, 2), { flag: 'wx' });
  return report;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) console.log(JSON.stringify(await activeMemoryDemo(), null, 2));
