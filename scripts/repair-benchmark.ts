import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { digest } from '../src/domain.js';
import { repairCorpus, type RepairCase } from './repair-corpus.js';
import { boundedStudyExecution, probeStudyPython, type StudyExecutionPort } from './study-bounded-python.js';
import { makeStudyDirectory, ownedStudyPath, studyRepository } from './study-owned-path.js';
import { installStudyVendor } from './study-python-vendor.js';

export async function benchmarkRoot(resume?: string) {
  const python = process.env.EVOLVE_PYTHON || 'python';
  await mkdir(join(studyRepository, '.probe-work'), { recursive: true });
  const parent = await makeStudyDirectory(join(studyRepository, '.probe-work', 'repair-benchmark'));
  if (resume !== undefined && !/^run-[a-zA-Z0-9]{6}$/.test(resume)) throw new Error('Invalid run name');
  const root = resume ? await ownedStudyPath(join(parent, resume)) : await mkdtemp(join(parent, 'run-'));
  const temp = join(root, 'worker');
  await probeStudyPython(python, temp);
  const vendor = process.env.REFORGE_VENDOR ? await ownedStudyPath(process.env.REFORGE_VENDOR)
    : resume ? await ownedStudyPath(join(root, 'vendor')) : (await installStudyVendor(python, root)).vendor;
  const execution = boundedStudyExecution(python, vendor, temp);
  return { root, execution };
}

export async function checkRepair(root: string, execution: StudyExecutionPort, item: RepairCase, code: string) {
  execution.validate(code);
  const work = await mkdtemp(join(await ownedStudyPath(root), item.id + '-'));
  const tests = await makeStudyDirectory(join(work, 'checks'));
  const project = await makeStudyDirectory(join(work, 'project'));
  const target = join(project, 'target.py'), contract = join(tests, 'test_contract.py');
  await writeFile(target, code, { flag: 'wx', mode: 0o600 });
  await writeFile(contract, item.checks, { flag: 'wx', mode: 0o600 });
  const result = await execution.run(project, tests, join(work, 'result.xml'));
  assert.equal(await readFile(target, 'utf8'), code);
  assert.equal(await readFile(contract, 'utf8'), item.checks);
  assert.deepEqual(result.cases.map(c => c.id.split('::').at(-1)).sort(), ['test_boundary', 'test_contract']);
  assert(result.cases.every(c => ['passed', 'failed'].includes(c.status)) && !result.timedOut && !result.skipped && !result.errors);
  const failed = result.cases.filter(c => c.status === 'failed').map(c => c.id.split('::').at(-1)!);
  assert.equal(result.exitCode, failed.length ? 1 : 0);
  return { failed, codeDigest: digest(code), contractDigest: digest(item.checks) };
}

async function qualify() {
  const { root, execution } = await benchmarkRoot();
  const queue = [...repairCorpus];
  const results = new Map();
  console.log('Synthetic examination', root);
  async function worker() {
    for (let item = queue.shift(); item; item = queue.shift()) {
      const before = await checkRepair(root, execution, item, item.before);
      const after = await checkRepair(root, execution, item, item.reference);
      if (!before.failed.length || after.failed.length) console.error('Invalid fixture', item.id, before.failed, after.failed);
      results.set(item.id, { before, after });
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  const passed = [...results.values()].filter(r => r.before.failed.length && !r.after.failed.length).length;
  await writeFile(join(root, 'qualification.json'), JSON.stringify({ digest: digest(JSON.stringify(repairCorpus)), passed,
    results: Object.fromEntries(results) }, null, 2), { flag: 'wx' });
  console.log('Fault reproduced and reference accepted', passed, '/', repairCorpus.length);
  assert.equal(passed, 100);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await qualify();
