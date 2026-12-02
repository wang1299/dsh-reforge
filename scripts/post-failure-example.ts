/** Ordinary plugin + native AgentLoop, with a scripted provider and a disposable inventory repository. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import { AgentRegistry } from '@deepseek-ai/dsh-agent';
import AgentLoop from '@deepseek-ai/dsh-agent-loop';
import { createUserMessage, LlmAdapter, LlmRuntime, resolveRetryPolicy, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm';
import { SessionId, SessionStore } from '@deepseek-ai/dsh-session';
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection';
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt';
import { defineTool, ToolRuntime } from '@deepseek-ai/dsh-tools';
import { z } from 'zod';
import * as plugin from '../src/dsh.js';
import { createService, type Config } from '../src/config.js';
import { digest, idSchema, type Experience } from '../src/domain.js';
import { git } from '../src/repository.js';
import { Store } from '../src/store.js';
import { passes, reproduces } from '../src/verification.js';
import { newStudyRoot } from './benefit-study-preflight.js';
import { createPilotFixture, offlineRepair, runPilotTests } from './pilot-fixtures.js';

const provider = 'reforge-post-failure-fixture';
const goal = 'Fix the intermittent checkout inventory discrepancy.';
const symptom = 'test_failed_persistence_restores_remaining';
const checkoutProbe = z.discriminatedUnion('status', [
  z.object({ status: z.literal('failed'), failedTest: z.literal(symptom) }).strict(),
  z.object({ status: z.enum(['passed', 'inconclusive']) }).strict(),
]);
const lookupReceipt = z.object({ reason: z.string(), notice: z.string(), failedTests: z.array(z.string()),
  route: z.enum(['none', 'bm25', 'bm25_fallback', 'neural']), fallbackReason: z.string().optional() });

export function afterCheckoutProbe(receipt: z.infer<typeof checkoutProbe>, taskId: string): { name: string; args: Record<string, string> } {
  if (receipt.status === 'failed') return { name: 'evolve_search_experience', args: {} };
  return { name: 'evolve_finish_task', args: { taskId } };
}

async function seedSource(config: Config) {
  const { service } = createService(config);
  try {
    const task = service.begin('historical-ledger-repair', 'Restore the balance after a failed transaction.');
    const fact = 'A failed transaction left a changed balance.';
    const source = service.correction(task.id, fact);
    const candidate = service.propose(task.id, { title: 'Rollback restores state after a failed transaction',
      strategy: 'Keep the original value and restore it before propagating an error from the transaction.',
      observedFacts: [fact], inferences: [], recommendations: [], requiredFiles: ['contract.py'] },
    [{ factIndex: 0, factDigest: digest(fact), evidenceId: source.id, evidenceDigest: source.digest }]);
    await writeFile(join(config.repoRoot, 'ledger.py'), offlineRepair);
    git(config.repoRoot, ['add', '--', 'ledger.py']);
    git(config.repoRoot, ['commit', '-m', 'Restore prior balance on a failed ledger transaction']);
    const experience = await service.verify(candidate.id);
    assert(experience.verificationId && service.provenance(experience).complete);
    const proof = service.store.verification(experience.verificationId);
    assert(proof?.verified && reproduces(proof.base) && passes(proof.fixed) && passes(proof.regression));
    service.finish(task.id);
    return experience;
  } finally { service.store.close(); }
}

class CheckoutAdapter extends LlmAdapter {
  calls = 0;
  error?: unknown;
  taskId?: string;
  applicationId?: string;
  initialProbe?: z.infer<typeof checkoutProbe>;
  lookup?: z.infer<typeof lookupReceipt>;
  readonly actions: string[] = [];
  private lastCall?: { id: ToolCallId; name: string };

  constructor(private readonly expected: Experience) { super(); }
  override providerRetryPolicy() { return resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, 'offline repair example'); }

  private next(options: GenerateOptions): { name: string; args: Record<string, string> } | null {
    assert(options.provider === provider && options.model === 'scripted' && ++this.calls <= 7);
    if (!this.lastCall) {
      assert(!JSON.stringify(options.messages).includes(this.expected.strategy), 'Experience arrived before reproduction');
      return { name: 'evolve_begin_task', args: { summary: goal } };
    }
    const response = options.messages.findLast(m => m.role === 'tool');
    assert(response?.role === 'tool' && response.toolCallId === this.lastCall.id && !response.isError, 'Expected the last native tool receipt');
    const block = response.content.find(b => b.type === 'text');
    assert(block?.type === 'text');
    const value: unknown = JSON.parse(block.text);
    switch (this.lastCall.name) {
      case 'evolve_begin_task':
        this.taskId = z.object({ taskId: idSchema }).parse(value).taskId;
        assert(!block.text.includes(this.expected.strategy));
        return { name: 'fixture_reproduce_stock', args: {} };
      case 'fixture_reproduce_stock':
        assert(!JSON.stringify(options.messages).includes(this.expected.strategy), 'Experience arrived before the agent requested it');
        this.initialProbe = checkoutProbe.parse(value);
        return afterCheckoutProbe(this.initialProbe, this.taskId!);
      case 'evolve_search_experience': {
        const receipt = lookupReceipt.parse(value);
        assert(this.initialProbe?.status === 'failed');
        assert.deepEqual(receipt.failedTests, [this.initialProbe.failedTest]);
        assert(receipt.route !== 'none' && receipt.notice.includes(this.expected.strategy),
          'Expected a verified rollback reference in the next model request (' + receipt.reason + ', ' + receipt.route + ')');
        const notice = JSON.parse(receipt.notice.slice(receipt.notice.indexOf('\n') + 1));
        assert.equal(notice.experienceId, this.expected.id);
        assert.equal(notice.revision, this.expected.revision);
        assert.equal(notice.verificationId, this.expected.verificationId);
        this.applicationId = idSchema.parse(notice.applicationId);
        this.lookup = receipt;
        return { name: 'fixture_patch_stock', args: {} };
      }
      case 'fixture_patch_stock':
        assert.equal(value, 'patched');
        return { name: 'fixture_verify_stock', args: {} };
      case 'fixture_verify_stock':
        assert.equal(value, 'accepted');
        return { name: 'evolve_finish_task', args: { taskId: this.taskId! } };
      case 'evolve_finish_task':
        assert.equal(z.object({ state: z.literal('closed') }).parse(value).state, 'closed');
        return null;
      default: throw new Error('Unknown example tool');
    }
  }
  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    try {
      const action = this.next(options);
      if (action) {
        assert(options.tools?.some(t => t.name === action.name), 'Missing registered tool ' + action.name);
        const id = ToolCallId(randomUUID()), args = JSON.stringify(action.args);
        this.lastCall = { id, name: action.name }; this.actions.push(action.name);
        yield { type: 'block-start', index: 0, blockType: 'tool-call' };
        yield { type: 'tool-call-delta', index: 0, id, name: action.name, argumentsDelta: args };
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name: action.name, arguments: args } };
        yield { type: 'finish', reason: { kind: 'tool-calls' } };
      } else {
        const text = this.lookup ? 'The inventory repair passed its acceptance and regression checks.'
          : 'The initial checkout test did not reproduce the reported failure. No lookup or patch was requested.';
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'block-end', index: 0, block: { type: 'text', text } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      }
    } catch (error) { this.error = error; throw error; }
  }
}

export async function postFailureExample(ranker?: { python: string; modelDir: string }) {
  const root = await newStudyRoot(resolve('.probe-work/post-failure'));
  const { repo, acceptance } = await createPilotFixture(join(root, 'fixture'));
  const python = process.env.EVOLVE_PYTHON ?? 'python';
  const config = { repoRoot: repo, acceptanceDir: acceptance, dataDir: join(root, 'data'), python, executionTrusted: true, shareWithModel: true };
  const experience = await seedSource(config);
  const stockChecks = join(root, 'fixture', 'stock-checks');
  const adapter = new CheckoutAdapter(experience);
  const ctx = new Context();
  let acceptedCases = 0, regressionCases = 0;
  try {
    for (const service of [SessionStore, SessionProjectionRegistry, AgentRegistry, LlmRuntime]) await ctx.plugin(service).await();
    await ctx.plugin(SystemPrompt, {}).await(); await ctx.plugin(ToolRuntime, { mode: 'native' }).await();
    await ctx.plugin(plugin, { ...config, acceptanceDir: stockChecks, activeLookup: { mode: 'after-failure', ...(ranker ? { ranker } : {}) } }).await();
    const output = { schema: { type: 'string' as const }, render: (_: unknown, s: string) => [{ type: 'text' as const, text: JSON.stringify(s) }] };
    ctx.tools.register(defineTool({ name: 'fixture_reproduce_stock', description: 'Run the checkout acceptance test on the current stock.py.', parameters: {},
      output: { schema: { type: 'json' }, render: (_args, receipt) => [{ type: 'text', text: JSON.stringify(receipt) }] },
      async execute(): Promise<z.infer<typeof checkoutProbe>> {
        const result = await runPilotTests(python, repo, join(stockChecks, 'test_acceptance.py'), join(root, 'initial.xml'));
        if (reproduces(result) && result.cases.some(c => c.status === 'failed' && c.id.endsWith('::' + symptom))) {
          return { status: 'failed', failedTest: symptom };
        }
        return { status: passes(result) ? 'passed' : 'inconclusive' };
      } }));
    ctx.tools.register(defineTool({ name: 'fixture_patch_stock', description: 'Apply the fixture rollback edit to stock.py.', parameters: {}, output,
      async execute() {
        assert(adapter.lookup && adapter.applicationId, 'Edit attempted before verified experience delivery');
        const path = join(repo, 'stock.py'), before = await readFile(path, 'utf8');
        const from = '    stock["remaining"] -= quantity\n    persist(dict(stock))';
        assert(before.includes(from));
        await writeFile(path, before.replace(from, '    previous = stock["remaining"]\n    stock["remaining"] -= quantity\n    try:\n        persist(dict(stock))\n    except Exception:\n        stock["remaining"] = previous\n        raise'));
        return 'patched';
      } }));
    ctx.tools.register(defineTool({ name: 'fixture_verify_stock', description: 'Run the independent checkout acceptance and regression tests.', parameters: {}, output,
      async execute() {
        const repaired = await runPilotTests(python, repo, join(stockChecks, 'test_acceptance.py'), join(root, 'fixed.xml'));
        const regressions = await runPilotTests(python, repo, join(stockChecks, 'test_regression.py'), join(root, 'regression.xml'));
        assert(passes(repaired) && repaired.cases.some(c => c.id.endsWith('::' + symptom) && c.status === 'passed'));
        assert(passes(regressions) && regressions.tests === 3 && regressions.skipped === 0);
        acceptedCases = repaired.tests; regressionCases = regressions.tests; return 'accepted';
      } }));
    ctx.llm.registerAdapter([provider], adapter);
    await ctx.plugin(AgentLoop, { agents: [], maxParallelToolCalls: 1 }).await();
    const handle = await ctx.agents.create({ sessionId: SessionId('checkout-' + randomUUID()), meta: { cwd: repo }, agentOptions: { provider, model: 'scripted', maxTokens: 512 } });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      handle.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: goal }] }));
      await Promise.race([handle.agent.whenIdle(), new Promise<never>((_, reject) => { timer = setTimeout(() => {
        handle.agent.cancel({ kind: 'hook', reason: 'example_deadline' }); reject(new Error('Example deadline exceeded'));
      }, 90000); })]);
      if (adapter.error) throw adapter.error;
      assert.equal(adapter.calls, 7);
      assert.equal(acceptedCases, 1); assert.equal(regressionCases, 3);
    } finally { clearTimeout(timer); await handle.dispose(); }
  } finally { await ctx.fiber.dispose(); }
  const store = new Store(join(config.dataDir, 'evolve.sqlite'));
  try {
    const applications = store.applications();
    assert.equal(applications.length, 1);
    assert.equal(applications[0]!.id, adapter.applicationId);
    assert.equal(applications[0]!.taskId, adapter.taskId);
    assert.equal(applications[0]!.experienceId, experience.id);
    assert.equal(store.feedback().length, 0);
    assert.equal(store.extraction.grants().length, 0);
  } finally { store.close(); }
  const report = { kind: 'ordinary-dsh-post-failure', model: 'scripted', providerHttpCalls: 0, benefitMeasured: false,
    sourceVerified: true, initialProbe: adapter.initialProbe, failedTests: adapter.lookup!.failedTests, route: adapter.lookup!.route, fallbackReason: adapter.lookup!.fallbackReason ?? null,
    nextRequestReceivedReference: true, experienceId: experience.id, revision: experience.revision, applicationId: adapter.applicationId!,
    toolCalls: adapter.actions, passedAcceptance: acceptedCases, passedRegressions: regressionCases };
  const path = join(root, 'report.json'); await writeFile(path, JSON.stringify(report, null, 2), { flag: 'wx' });
  return { report, path };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert.equal(process.argv.length, 2, 'This example uses its own isolated repository');
  const modelDir = process.env.REFORGE_EXAMPLE_MODEL_DIR, python = process.env.REFORGE_EXAMPLE_MODEL_PYTHON;
  assert(Boolean(modelDir) === Boolean(python), 'Set both REFORGE_EXAMPLE_MODEL_DIR and REFORGE_EXAMPLE_MODEL_PYTHON to enable local neural ranking');
  console.log(JSON.stringify(await postFailureExample(modelDir && python ? { modelDir, python } : undefined), null, 2));
}
