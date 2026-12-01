import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join, resolve } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { newStudyRoot } from '../scripts/benefit-study-preflight.js';
import { buildContrastiveBank, openContrastiveBank } from '../scripts/contrastive-bank.js';
import { Store } from '../src/store.js';
import { snapshot } from '../src/repository.js';
import { withStudyGit } from '../scripts/study-git.js';
import { runContrastiveTrial, type Rank } from '../scripts/contrastive-study.js';
import { boundedStudyExecution } from '../scripts/study-bounded-python.js';
import { installStudyVendor } from '../scripts/study-python-vendor.js';

test('verified SQLite revisions drive native search, owner clarification and independent repair acceptance', { timeout: 240000 }, async () => {
  const root = await newStudyRoot(resolve('.probe-work/cm-test'));
  const python = process.env.EVOLVE_PYTHON ?? 'python';
  const { vendor } = await installStudyVendor(python,root);
  const execution = boundedStudyExecution(python,vendor,root);
  // Deliberately propose the perfectly correlated but wrong discovery factor.
  const bank = await buildContrastiveBank(root,python,execution,async (_prompt, options) => options.findIndex(o => o.startsWith('field_required')));
  try {
    assert.equal(bank.eligible().length,2);
    assert(bank.reports.every(r => r.proposed?.field === 'field_required' && r.condition.field === 'field_nullable' && r.revised > r.previous));
    const rank: Rank = (_,pool) => pool.map((m,i) => ({ id:m.id, dense:.8, cross:4+i }));
    const active = await runContrastiveTrial(root,1,'active',execution,bank.eligible,rank,async (prompt,options) => {
      let wanted = 'Reproduce';
      if (prompt.includes('test_explicit_null')) {
        if (prompt.includes('"strategy":"Read')) wanted = 'Apply edit: Read an integer setting by key. Reject';
        else if (prompt.includes('opposing_conditions')) wanted = 'Ask the owner';
        else wanted = 'Search';
      }
      const index = options.findIndex(o => o.startsWith(wanted)); assert(index >= 0); return index;
    });
    assert.deepEqual([active.accepted,active.searchStage,active.clarifications,active.emptySearches,active.patches],[true,'after_reproduction',1,0,1]);
    const skip = await runContrastiveTrial(root,0,'active',execution,bank.eligible,rank,async (_,options) =>
      options.findIndex(o => o.startsWith('Reproduce') || o.startsWith('Apply edit: Read an integer setting by key. Preserve')));
    assert(skip.accepted && skip.searches === 0);
    for (const route of ['Look up','Continue repairing']) {
      const run = await runContrastiveTrial(root,2,'active',execution,bank.eligible,rank,async (prompt,options) => {
        if (options.length === 2 && options.some(o => o.startsWith('Look up'))) {
          assert(prompt.includes('Verified failing tests:') && prompt.includes('test_explicit_null'));
          return options.findIndex(o => o.startsWith(route));
        }
        return options.findIndex(o => o.startsWith('Apply edit: Read an integer setting by key. Reject'));
      },true);
      assert(run.accepted && run.searches === Number(route === 'Look up') && run.decisions === 2);
    }
    for (const schemaAtLookup of [true,false]) {
      const hidden = await runContrastiveTrial(root,2,'active',execution,bank.eligible,rank,async (_,options) => {
        const ask = options.findIndex(o => o.startsWith('Ask the owner'));
        return ask >= 0 ? ask : options.findIndex(o => o.startsWith('Apply edit: Read an integer setting by key. Reject'));
      },true,{ statedPolicy: false,schemaAtLookup,chooseRoute: async (prompt,options) => {
        assert(!prompt.includes('An explicit null must raise')); return options.findIndex(o => o.startsWith('Look up'));
      } });
      assert(hidden.accepted && hidden.searches === 1 && hidden.provided);
      assert.equal(hidden.lookupReason,schemaAtLookup ? 'provided' : 'opposing_conditions');
      assert.equal(hidden.clarifiedBeforePatch,!schemaAtLookup);
    }
    const [first, second] = bank.reports;
    await writeFile(join(root,first!.proofDigest+'.json'),'{}');
    assert.equal(bank.eligible().length,1);
    const changedStore = new Store(join(root,'experiences.sqlite'));
    const repoId = withStudyGit(() => snapshot(join(root,'sources')).scope.repoId);
    try {
      const state = changedStore.ownerInputs.snapshot(repoId);
      const rule = state.rules.find(r => r.experienceId === second!.experienceId)!;
      changedStore.ownerInputs.putRule({ ...rule, contract: { schemaVersion: 1, requires: [{ field: 'field_nullable', oneOf: [true] }], excludes: [] } },
        state.revision,rule.revision);
    } finally { changedStore.close(); }
    const manifest = join(root,'boundary-index.json');
    const altered = JSON.parse(await readFile(manifest,'utf8')); altered[1].condition.value = true;
    await writeFile(manifest, JSON.stringify(altered));
    const reopened = await openContrastiveBank(root,python);
    try { assert.equal(reopened.eligible().length,0, 'An old witness cannot certify the opposite rule'); }
    finally { reopened.close(); }
  } finally { bank.close(); }
});
