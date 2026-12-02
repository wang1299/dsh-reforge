import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { createUserMessage, ToolCallId, type UserMessage } from '@deepseek-ai/dsh-llm';
import { SessionId, SessionStore } from '@deepseek-ai/dsh-session';
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt';
import { ToolRuntime } from '@deepseek-ai/dsh-tools';
import { createService } from '../src/config.js';
import { bindDsh } from '../src/dsh.js';
import { fixture } from './fixture.js';

const lookup = 'evolve_search_experience';
const user = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] });
async function host(automatic = false) {
  const f = await fixture();
  const { service } = createService({ repoRoot: f.repo, dataDir: join(f.home, 'host-data'),
    executionTrusted: true, shareWithModel: true, acceptanceDir: f.acceptance,
    activeLookup: { mode: 'after-failure' }, automaticLearning: automatic, backgroundVerification: automatic,
    ...(automatic ? { extraction: { grantId: randomUUID(), provider: 'offline', model: 'scripted', maxCalls: 1 } } : {}),
  });
  const ctx = new Context();
  await ctx.plugin(SessionStore).await();
  await ctx.plugin(SystemPrompt, {}).await();
  await ctx.plugin(ToolRuntime, { mode: 'native' }).await();
  await ctx.plugin({ name: 'active-lookup-test', inject: ['sessions', 'tools', 'systemPrompt'],
    apply(child: Context) { bindDsh(child, service, true); } }).await();
  function session(id: string, options: { outside?: boolean; origin?: 'subagent' } = {}) {
    const session = ctx.sessions.create(SessionId(id), { meta: { cwd: options.outside ? f.home : f.repo, origin: options.origin } });
    return { id: session.id, session } as Agent;
  }
  function admit(agent: Agent, messages: UserMessage[], turn = 1, signal = new AbortController().signal) {
    return ctx.waterfall('agent/pre-step', { agent, messages, signal, step: 1, turn }, async () => ({ kind: 'enter', messages }));
  }
  function run(agent: Agent, name = lookup, args: object = {}) {
    return ctx.tools.execute({ agent, name, arguments: args, callId: ToolCallId(randomUUID()), signal: new AbortController().signal });
  }
  return { ctx, service, session, admit, run };
}

test('active native tool binds to a single admitted human request, defers opening recall, and cancels on steering', { timeout: 30000 }, async t => {
  const { ctx, service, session, admit, run } = await host();
  try {
    const agent = session('explicit'), neighbor = session('neighbor'), subagent = session('child', { origin: 'subagent' });
    const message = user('Fix a failing save.');
    assert.match(JSON.stringify((await run(agent)).content), /no_active_repair_task/);
    await admit(agent, [message]);
    const opened = await run(agent, 'evolve_begin_task', { summary: 'Fix a failing save.' });
    assert.equal(opened.isError, false);
    assert.match(JSON.stringify(opened.content), /lookup_after_failure/);
    assert.equal(service.retrievalStatus().attempts.length, 0);
    let started!: () => void;
    const entered = new Promise<void>(resolve => { started = resolve; });
    const probe = t.mock.method(service, 'searchAfterFailure', async (_task: string, sessionId: string, signal: AbortSignal) => {
      assert.equal(sessionId, String(agent.id));
      started();
      await new Promise<void>(resolve => AbortSignal.any([signal, t.signal]).addEventListener('abort', () => resolve(), { once: true }));
      return { reason: 'provided', notice: 'stale result', route: 'bm25', failedTests: ['test_save'] };
    });
    assert.equal((await run(session('outside', { outside: true }))).isError, true);
    await admit(neighbor, [message]);
    assert.match(JSON.stringify((await run(neighbor)).content), /no_active_repair_task/);
    await admit(subagent, [message]);
    await run(subagent, 'evolve_begin_task', { summary: 'Another repair' });
    assert.match(JSON.stringify((await run(subagent)).content), /no_active_repair_task/);
    assert.equal((await run(agent, lookup, { taskId: 'other', symptoms: ['made_up'] })).isError, true);
    assert.equal(probe.mock.callCount(), 0);
    const pending = run(agent);
    await Promise.race([entered, pending.then(() => { throw new Error('Native tool did not reach the bound task'); })]);
    const steering = user('Switch to a different repair.');
    ctx.emit('agent/inbox/inserted', { agent, message: steering });
    const result = await pending;
    assert.equal(result.isError, false);
    assert.match(JSON.stringify(result.content), /no_active_repair_task/);
    assert.doesNotMatch(JSON.stringify(result.content), /stale result/);
    await admit(agent, [steering]);
    assert.match(JSON.stringify((await run(agent)).content), /no_active_repair_task/);
    // A new turn cannot pick up an older explicit task even in the same session.
    await admit(agent, [user('Investigate another issue.')], 2);
    assert.match(JSON.stringify((await run(agent)).content), /no_active_repair_task/);
    assert.equal(probe.mock.callCount(), 1);
  } finally { await ctx.fiber.dispose(); }
});

test('automatic ordinary requests defer the opening notice while owner-prepared input retains its own notice', async t => {
  const { ctx, service, session, admit, run } = await host(true);
  try {
    const ordinary = session('ordinary');
    const opening = t.mock.method(service.automatic, 'context', () => 'unexpected opening recall');
    const admitted = await admit(ordinary, [user('Investigate failing preferences save')]);
    assert.equal(admitted.kind, 'enter');
    assert.equal(admitted.messages.length, 1);
    assert.equal(opening.mock.callCount(), 0);
    const segment = service.store.automatic.rows().find(row => row.sessionId === ordinary.id);
    assert.equal(segment?.state, 'open');
    const search = t.mock.method(service, 'searchAfterFailure', async (id: string) => {
      assert.equal(id, segment?.taskId);
      return { reason: 'no_reproduced_failure', notice: '', route: 'none', failedTests: [] };
    });
    assert.match(JSON.stringify((await run(ordinary)).content), /no_reproduced_failure/);
    const owner = session('owner');
    t.mock.method(service.ownerInput, 'admit', () => ({ owned: true, context: 'owner-confirmed context' }));
    const result = await admit(owner, [user('Owner-prepared task')]);
    assert.equal(result.kind, 'enter');
    assert.match(JSON.stringify(result.messages), /owner-confirmed context/);
    assert.match(JSON.stringify((await run(owner)).content), /no_active_repair_task/);
    assert.equal(search.mock.callCount(), 1);
  } finally { await ctx.fiber.dispose(); }
});
