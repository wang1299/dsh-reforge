import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join, resolve } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { newStudyRoot } from '../scripts/benefit-study-preflight.js';
import { buildContrastiveBank } from '../scripts/contrastive-bank.js';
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
    await writeFile(join(root,bank.reports[0]!.proofDigest+'.json'),'{}');
    assert.equal(bank.eligible().length,1);
  } finally { bank.close(); }
});
