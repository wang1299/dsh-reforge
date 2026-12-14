import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { digest } from '../src/domain.js';
import { PendingWindow, reviewCoverage, verdicts, type Rule } from '../src/repair-memory.js';
import { RepairMailbox } from '../src/repair-mailbox.js';
import { projectRepair, type RepairSignal } from '../src/repair-projection.js';
import { rankText } from '../src/retrieval.js';
import { recoverRepair } from '../src/repair-recovery.js';
import { benchmarkRoot, checkRepair } from './repair-benchmark.js';
import { checkpoint } from './repair-checkpoint.js';
import { repairCorpus, type RepairCase } from './repair-corpus.js';
import { modelIdentity, withLocalModel, type Infer } from './repair-model.js';
import { runSyntheticRepair } from './repair-trajectories.js';
import { ownedStudyPath } from './study-owned-path.js';
import type { StudyExecutionPort } from './study-bounded-python.js';

const sources = repairCorpus.filter(c => ['defaults-1', 'defaults-2'].includes(c.id));
const targets = repairCorpus.filter(c => ['cache-1', 'cache-2'].includes(c.id));
const scope = digest('synthetic-dictionary-v1');

export async function runTeam(root: string, execution: StudyExecutionPort, infer: Infer, identity: string) {
  const queue = new RepairMailbox(await ownedStudyPath(join(root, 'mailbox.sqlite'), true));
  const campaign = digest(JSON.stringify(['team-v1', identity, sources, targets]));
  let calls = 0, input = 0, output = 0;
  const ask: Infer = async (prompt, labels) => {
    const response = await infer(prompt, labels);
    calls++; input += response.input; output += response.output;
    return response;
  };
  try {
    // Validate both historical contracts separately. No target acceptance evidence is visible here.
    const history = await checkpoint(root, queue, 'history', 'reviewer', campaign, async () => {
      const rules: Rule[] = [];
      const window = new PendingWindow(campaign, scope);
      for (const item of sources) {
        const source = digest(JSON.stringify(item));
        const signal = (turn: number, type: 'proposal' | 'verified' | 'correction') =>
          window.observe({ source, session: campaign, scope, turn, signal: type });
        const start = rules.length * 3;
        signal(start, 'proposal');
        const before = await checkRepair(root, execution, item, item.before);
        if (!before.failed.length) throw new Error('Historical failure not reproduced');
        // This correction is authored in the synthetic corpus, never synthesized from a target.
        if (item.before !== item.reference) signal(start + 1, 'correction');
        const after = await checkRepair(root, execution, item, item.reference);
        if (after.failed.length) throw new Error('Unverified historical correction');
        signal(start + 2, 'verified');
        rules.push({ scope, source, strategy: item.prompt, conditions: {} });
      }
      const projection = projectRepair('Review overlap between verified rules.', 'review', []);
      const result = await reviewCoverage(window, rules[1]!, [rules[0]!], async (prompt, choices) =>
        z.enum(verdicts).parse((await ask(projection.text + '\n' + prompt, [...choices])).answer));
      return { result, evidence: window.checkpoint(), rules };
    });
    // Only the separately approved first fixture is searchable. The proposed second one stays pending.
    const rule = history.rules[0]!;
    async function dispatch(item: RepairCase) {
      const plan = await checkpoint(root, queue, item.id + '-plan', 'planner', campaign, async () => {
        const before = await checkRepair(root, execution, item, item.before);
        if (!before.failed.length) throw new Error('No failure to diagnose');
        const observations: RepairSignal[] = [{ tool: 'reproduce', outcome: 'failed', artifact: digest(JSON.stringify(before)) }];
        const view = projectRepair(item.prompt, 'diagnose', observations);
        const choice = await ask(view.text + '\nFailed checks: ' + before.failed.join(', ') +
          '\nA: search_experience for relevant fallback and zero handling. B: repair directly. Choose one letter.', ['search', 'direct']);
        let advice = '';
        if (choice.answer === 'search') {
          const [hit] = rankText(item.prompt, [{ id: rule.source, title: rule.strategy, strategy: rule.strategy }]);
          const conflict = history.result.decision === 'CONFLICT';
          if (hit?.reason === null && !conflict) advice = 'Prior observation (check applicability): ' + rule.strategy;
          if (conflict) advice = recoverRepair('conflict', 1).guidance;
          observations.push({ tool: 'search_experience', outcome: conflict ? 'withdrawn' : advice ? 'provided' : 'unavailable',
            artifact: digest(JSON.stringify([hit?.id, hit?.reason, history.result.snapshot])) });
        }
        return { route: choice.answer, advice, observations };
      });
      const worker = await checkpoint(root, queue, item.id + '-edit', 'worker', [campaign, plan], async () => {
        const view = projectRepair(item.prompt, 'edit', plan.observations);
        const result = await runSyntheticRepair(root, execution, { ...item, prompt: view.text + '\n' + plan.advice }, ask, true);
        return { trace: result.trace, code: result.acceptedCode };
      });
      const review = await checkpoint(root, queue, item.id + '-check', 'reviewer', [campaign, worker], async () => {
        if (!worker.code) return { accepted: false, reason: 'no_verified_patch' };
        if (worker.trace.attempts.at(-1)?.patch !== digest(worker.code) || digest(item.checks) !== worker.trace.contractDigest)
          throw new Error('Changed candidate or checks');
        const receipt = await checkRepair(root, execution, item, worker.code);
        return { accepted: !receipt.failed.length, reason: 'independent_rerun', receipt };
      }, r => r.accepted);
      return { task: item.id, route: plan.route, reference: plan.observations[1]?.outcome ?? 'not_requested',
        attempts: worker.trace.attempts.map(a => a.status), accepted: review.accepted };
    }
    // Settle siblings before closing shared resources. Never relaunch an unacknowledged effect.
    const settled = await Promise.allSettled(targets.map(dispatch));
    const jobs = settled.map(result => {
      if (result.status === 'rejected') throw result.reason;
      return result.value;
    });
    return { jobs, judge: history.result.decision, pendingOwnerReview: true, calls, input, output };
  } finally { queue.close(); }
}

async function main() {
  const [resume, ...extra] = process.argv.slice(2);
  if (extra.length) throw new Error('Use repair:team [run-XXXXXX]');
  const { root, execution } = await benchmarkRoot(resume);
  if (resume) await ownedStudyPath(join(root, 'mailbox.sqlite'));
  console.log('Private campaign', root);
  const model = process.env.REFORGE_MODEL!, adapter = process.env.REFORGE_ADAPTER;
  const identity = await modelIdentity(model, adapter);
  const report = await withLocalModel(root, model, infer => runTeam(root, execution, infer, identity), adapter);
  console.log(JSON.stringify(report));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
