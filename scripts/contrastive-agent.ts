import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import { LlmAdapter, ToolCallId, resolveRetryPolicy, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { type RepairReceipt } from '../src/repair-agent.js';
import { exampleRepairPlan } from './repair-agent-demo.js';
import { edits, implementation, strategies, type Edit } from './contrastive-fixtures.js';
import type { Choose } from './contrastive-bank.js';
import type { decideMemory } from './contrastive-memory.js';

export type Arm = 'none' | 'initial' | 'active';
export type Decision = ReturnType<typeof decideMemory>;
type Action = { name: string; args: Record<string, unknown> };
export const searchOption = 'Look up source-verified experience using the reproduced symptoms.';
export const directOption = 'Continue repairing directly from the available evidence.';
export function routingPrompt(goal: string, code: string, failures: string[]) {
  return goal+'\nSource function:\n'+code+'\nVerified failing tests: '+failures.join(', ')+
    '\nDecide whether the available evidence is sufficient to choose how the setting handles null.';
}
export class LookupInteraction {
  searches = 0; answers = 0; delivered = false; pending: Decision['question'] = null;
  lookupReason: string | null = null;
  private query = '';
  constructor(private readonly arm: Arm, private readonly retrieve: (query: string, clarify: boolean) => Decision,
    private readonly currentQuery: () => string) {}
  private deliver(answer: Decision) {
    this.pending = answer.question; this.delivered ||= !!answer.memory;
    return { reason: answer.reason, question: answer.question?.text ?? null, strategy: answer.memory?.strategy ?? null };
  }
  lookup() {
    if (this.arm === 'none' || this.searches) return { reason: 'unavailable', question: null, strategy: null };
    this.searches++; this.query = this.currentQuery();
    const result = this.retrieve(this.query, false); this.lookupReason = result.reason;
    return this.deliver(result);
  }
  clarify() {
    if (!this.pending || this.answers) return { reason: 'unavailable', question: null, strategy: null };
    this.answers++;
    return this.deliver(this.retrieve(this.query, true));
  }
  register(ctx: Context) {
    const add = (name: string, description: string, perform: () => ReturnType<LookupInteraction['lookup']>) =>
      ctx.tools.register(defineTool({ name, description, parameters: {},
        output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
        async execute(_args, exec) { return exec.signal.aborted ? { reason: 'cancelled', question: null, strategy: null } : perform(); } }));
    if (this.arm === 'active') add('search_experience', 'Look up a source-verified strategy using observed task symptoms.', () => this.lookup());
    if (this.arm !== 'none') add('clarify_experience', 'Resolve the pending question from this task’s owner-provided field schema.', () => this.clarify());
  }
}

/** Host expands plan steps and bounded edits. Only the local model selects each optional action. */
export class ContrastiveAdapter extends LlmAdapter {
  choices = 0; tools = 0; patches = 0; searchStage: string | null = null;
  clarifiedBeforePatch = false;
  failure: unknown = null;
  stopReason: 'model_stop' | 'decision_cap' | 'tool_cap' | 'patch_cap' | null = null;
  private revision = 0; private code = ''; private fileDigest = ''; private failed: string[] = [];
  private note = ''; private checked = false; private attempted = new Set<Edit>();
  private lastName = '';
  private routed = false;
  constructor(private readonly choose: Choose, private readonly arm: Arm, private readonly goal: string,
    private readonly key: string, private readonly rotation: number, private readonly lookup: LookupInteraction,
    private readonly postcheck = false, private readonly chooseRoute: Choose = choose) { super(); }
  override providerRetryPolicy() { return resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, 'local constrained decoder'); }
  private atToolCap() {
    if (this.tools + Number(this.arm === 'initial') < 12) return false;
    this.stopReason = 'tool_cap'; return true;
  }
  private async action(options: GenerateOptions): Promise<Action | null> {
    const last = options.messages.findLast(m => m.role === 'tool');
    assert(!this.tools || last, 'Last native tool receipt missing');
    if (last?.role === 'tool') {
      const block = last.content[0]; assert(!last.isError && block?.type === 'text', 'Unknown native tool result');
      const data = JSON.parse(block.text);
      if (this.lastName === 'search_experience' || this.lastName === 'clarify_experience') {
        assert(typeof data.reason === 'string' && data.reason !== 'cancelled' &&
          (data.strategy === null || typeof data.strategy === 'string') && (data.question === null || typeof data.question === 'string'));
        this.note = block.text;
        if (this.lastName === 'clarify_experience' && data.strategy && this.patches === 0) this.clarifiedBeforePatch = true;
        if (this.atToolCap()) return null;
      }
      else {
        const r: RepairReceipt = data.result;
        if (r.status === 'stopped' || r.status === 'accepted') return null;
        assert(typeof r.reason === 'string' && (r.ok === true || r.status === 'needs_replan'), 'Invalid repair receipt');
        if (this.atToolCap()) return null;
        if (r.status === 'needs_replan') {
          if (this.revision >= 2) { this.stopReason = 'patch_cap'; return null; }
          if (r.cases) this.failed = r.cases.filter(c => c.status === 'failed').map(c => c.id);
          this.checked = false; return this.plan();
        }
        assert(r.ok, 'Host rejected a study action: '+r.reason);
        if (this.lastName === 'repair_plan') return { name: 'repair_read', args: this.args('inspect', { path: 'target.py' }) };
        if (r.reason === 'file_read') { this.code = r.code!; this.fileDigest = r.codeDigest!; }
        if (r.reason === 'failure_reproduced') { this.checked = true; this.failed = r.cases!.filter(c => c.status === 'failed').map(c => c.id); }
        if (r.reason === 'patched') return { name: 'repair_check', args: this.args('validate') };
      }
    } else {
      if (this.arm === 'initial') {
        const user = options.messages.findLast(m => m.role === 'user');
        const block = user?.role === 'user' ? user.content[1] : undefined;
        assert(block?.type === 'text'); this.note = block.text;
      }
      return this.plan();
    }
    if (this.choices >= 8) { this.stopReason = 'decision_cap'; return null; }
    if (this.postcheck && !this.checked) return { name: 'repair_check', args: this.args('reproduce') };
    if (this.postcheck && this.arm === 'active' && !this.routed) {
      this.routed = true; this.choices++;
      const options = this.rotation < 2 ? [searchOption,directOption] : [directOption,searchOption];
      const index = await this.chooseRoute(routingPrompt(this.goal,this.code,this.failed),options);
      assert(options[index]);
      if (options[index] === searchOption) {
        this.searchStage = 'after_reproduction';
        return { name: 'search_experience', args: {} };
      }
      if (this.choices >= 8) { this.stopReason = 'decision_cap'; return null; }
    }
    const menu: { label: string; action: string }[] = [];
    if (!this.checked) menu.push({ label: 'Reproduce the failure with the test tool.', action: 'check' });
    else for (let i = 0; i < edits.length; i++) {
      const edit = edits[(i+this.rotation) % edits.length]!;
      if (!this.attempted.has(edit)) menu.push({ label: 'Apply edit: '+strategies[edit], action: edit });
    }
    if (this.arm === 'active' && !this.lookup.searches && !this.routed) menu.push({ label: 'Search for relevant verified repair experience now.', action: 'search' });
    if (this.lookup.pending && !this.lookup.answers) menu.push({ label: 'Ask the owner to resolve the pending field-policy question.', action: 'clarify' });
    menu.push({ label: 'Stop without making a further repair.', action: 'stop' });
    const prompt = this.goal+'\nCurrent function:\n'+this.code+'\nObserved failed tests: '+(this.failed.join(', ') || 'none observed yet')+
      '\nMemory response: '+(this.note || 'none')+'\nChoose the next action.';
    this.choices++;
    const index = await this.choose(prompt, menu.map(m => m.label));
    const chosen = menu[index]?.action; assert(chosen);
    if (chosen === 'stop') { this.stopReason = 'model_stop'; return null; }
    if (chosen === 'check') return { name: 'repair_check', args: this.args('reproduce') };
    if (chosen === 'search') {
      this.searchStage = this.checked ? 'after_reproduction' : 'after_read';
      return { name: 'search_experience', args: {} };
    }
    if (chosen === 'clarify') return { name: 'clarify_experience', args: {} };
    const edit = edits.find(e => e === chosen)!; this.attempted.add(edit);
    return { name: 'repair_patch', args: this.args('fix', { path: 'target.py', expectedDigest: this.fileDigest, code: implementation(this.key, edit) }) };
  }
  private args(stepId: string, rest: object = {}) { return { revision: this.revision, stepId, ...rest }; }
  private plan() { return { name: 'repair_plan', args: { revision: this.revision++, steps: exampleRepairPlan } }; }
  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    try { yield* this.turn(options); } catch (error) { this.failure = error; throw error; }
  }
  private async *turn(options: GenerateOptions): AsyncIterable<StreamChunk> {
    // Initial lookup also consumes one action from the shared twelve-tool allowance.
    const action = await this.action(options);
    if (!action) {
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Study turn ended.' } };
      yield { type: 'finish', reason: { kind: 'stop' } }; return;
    }
    assert(options.tools?.some(t => t.name === action.name)); this.tools++; this.lastName = action.name;
    if (action.name === 'repair_patch') this.patches++;
    const id = ToolCallId(randomUUID()); const args = JSON.stringify(action.args);
    yield { type: 'block-start', index: 0, blockType: 'tool-call' };
    yield { type: 'tool-call-delta', index: 0, id, name: action.name, argumentsDelta: args };
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: action.name, arguments: args } };
    yield { type: 'finish', reason: { kind: 'tool-calls' } };
  }
}
