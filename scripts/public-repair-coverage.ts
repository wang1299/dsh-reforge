import { mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { digest } from '../src/domain.js';
import { gradePublic, loadPublicTasks, type PublicTask } from './public-repair.js';
import { enumerateEdits } from './repair-search.js';
import { StudyValidationError } from './study-admission.js';
import { ownedStudyPath, studyRepository } from './study-owned-path.js';

// Post-selection only. The controller never imports this module or receives these grades.
export function inspectMenu(root: string, task: PublicTask, enumerate = enumerateEdits) {
  const edits = enumerate(root, task.before).map(({ action, code }) => {
    const offer = { action, patch: digest(code) };
    try {
      const outcomes = gradePublic(root, task, code, true);
      return { ...offer, status: outcomes.every(s => s === 'pass') ? 'passed'
        : task.online.every(i => outcomes[i] === 'pass') ? 'online-only' : 'failed' };
    } catch (e) {
      if (!(e instanceof StudyValidationError) || e.kind !== 'rejected') throw e;
      return { ...offer, status: 'admission' };
    }
  });
  return { id: task.id, edits };
}

async function main() {
  if (process.argv.length !== 2) throw new Error('No input arguments expected');
  const tasks = await loadPublicTasks();
  const root = await mkdtemp(join(await ownedStudyPath(join(studyRepository, '.probe-work/public-repair')), 'coverage-'));
  const rows = tasks.cases.map(t => inspectMenu(root, t));
  const summary = { tasks: rows.length, withMenu: rows.filter(r => r.edits.length).length,
    edits: rows.flatMap(r => r.edits).length, solvable: rows.filter(r => r.edits.some(e => e.status === 'passed')).map(r => r.id) };
  await writeFile(join(root, 'coverage.json'), JSON.stringify({ summary, rows }), { flag: 'wx' });
  console.log(root, JSON.stringify(summary));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
