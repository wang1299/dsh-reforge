import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { digest } from '../src/domain.js';
import { applicability, git, snapshot } from '../src/repository.js';
import { Store } from '../src/store.js';
import { EvolveService } from '../src/service.js';
import { newStudyRoot } from './benefit-study-preflight.js';
import { contract, implementation, schema, strategies, type Facts, type Predicate } from './contrastive-fixtures.js';
import { hypotheses, validateHypothesis, type BoundMemory, type Observation } from './contrastive-memory.js';
import { studyChildEnvironment, type StudyExecutionPort } from './study-bounded-python.js';
import { ownedStudyPath } from './study-owned-path.js';
import { withStudyGit } from './study-git.js';

export type Choose = (prompt: string, options: string[]) => Promise<number>;
export interface SourceReport {
  edit: 'preserve' | 'reject'; experienceId: string; previous: number; revised: number; condition: Predicate;
  proposed: Predicate; discovery: number; validation: number; proofDigest: string; modelFirst: boolean;
}
const property = 'timeout';
const predicate = z.object({ field: z.enum(['field_nullable','field_required']), value: z.boolean() }).strict();
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const proofSchema = z.object({ condition: predicate, strategyDigest: hash, testsDigest: hash,
  rows: z.array(z.object({ facts: z.object({ field_nullable: z.boolean(), field_required: z.boolean() }).strict(),
    split: z.enum(['discovery','validation']), passes: z.boolean(), controlsPass: z.boolean() }).strict()).length(6) }).strict();
function readSmall(path: string) {
  assert.equal(realpathSync(path), resolve(path));
  const item = lstatSync(path); assert(item.isFile() && item.nlink === 1 && item.size <= 8192);
  const fd = openSync(path,'r');
  try {
    const opened = fstatSync(fd); assert(opened.ino === item.ino && opened.dev === item.dev && opened.size === item.size);
    const bytes = Buffer.alloc(item.size+1);
    const n = readSync(fd,bytes,0,bytes.length,0);
    assert(n === item.size && realpathSync(path) === resolve(path)); return bytes.subarray(0,n);
  } finally { closeSync(fd); }
}
function contractDigest(rows: readonly Observation[]) {
  return digest(rows.map(r => contract(property,r.facts,r.split === 'discovery' ? 7 : 31)).join('\n'));
}
async function observe(root: string, execution: StudyExecutionPort, code: string, split: Observation['split']) {
  const folder = await newStudyRoot(root);
  await writeFile(join(folder, 'target.py'), code, { flag: 'wx' }); execution.validate(code);
  const rows: Observation[] = [];
  for (const nullable of [false, true]) for (const required of [false, true]) {
    if (split === 'discovery' && nullable !== required) continue;
    const facts: Facts = { field_nullable: nullable, field_required: required };
    const checks = await newStudyRoot(folder);
    await writeFile(join(checks, 'test_contract.py'), contract(property, facts, split === 'discovery' ? 7 : 31));
    const result = await execution.run(folder, checks, join(checks, 'report.xml'));
    const outcome = (id: string) => result.cases.find(c => c.id.split('::').at(-1) === id)?.status;
    assert(!result.timedOut && result.tests === 2 && result.errors === 0 && result.skipped === 0
      && result.cases.length === 2 && result.exitCode === (result.failures ? 1 : 0));
    const behavior = outcome('test_explicit_null'); assert(behavior === 'passed' || behavior === 'failed');
    rows.push({ facts, passes: behavior === 'passed', controlsPass: outcome('test_integer_values') === 'passed', split });
  }
  return rows;
}

export async function buildContrastiveBank(root: string, python: string, execution: StudyExecutionPort, choose?: Choose) {
  return withStudyGit(() => buildSources(root,python,execution,choose));
}
async function buildSources(root: string, python: string, execution: StudyExecutionPort, choose?: Choose) {
  const repo = join(root, 'sources'); await mkdir(repo);
  git(repo, ['init', '-b', 'codex/contrastive-source']);
  git(repo, ['config', 'user.name', 'Reforge Study']); git(repo, ['config', 'user.email', 'study@example.invalid']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  await writeFile(join(repo, 'contract.py'), 'SCHEMA_VERSION = 1\n');
  const store = new Store(join(root, 'experiences.sqlite'));
  const reports: SourceReport[] = [];
  try {
    for (const edit of ['preserve', 'reject'] as const) {
      const module = 'source_' + edit;
      const path = edit + '.schema.json';
      const facts = { field_nullable: edit === 'preserve', field_required: false };
      const original = implementation(property, 'broken');
      const fixed = implementation(property, edit);
      const acceptanceDir = join(root, 'accept-' + edit), regressionPath = 'regression-' + edit;
      await mkdir(acceptanceDir); await mkdir(join(repo, regressionPath));
      await writeFile(join(repo, module + '.py'), original);
      await writeFile(join(repo, path), JSON.stringify({ $schema: 'http://json-schema.org/draft-07/schema#', ...schema(property, facts) }));
      await writeFile(join(acceptanceDir, 'test_contract.py'), contract(property, facts, 5, module));
      await writeFile(join(repo, regressionPath, 'test_regression.py'), 'from '+module+' import repair\ndef test_integer():\n    assert repair({"timeout": 23}, 4) == 23\n');
      git(repo, ['add', '--', 'contract.py', path, module + '.py', regressionPath]);
      git(repo, ['commit', '-m', 'capture '+edit+' source baseline']);
      const service = new EvolveService(store, repo, { trusted: true, python, acceptanceDir, regressionPath, timeoutMs: 15000,
        probeEnvironment: studyChildEnvironment(root) });
      const task = service.begin('contrast-'+edit, 'Repair explicit-null handling in the integer setting.');
      const fact = 'The source regression concerns zero and explicit null in a configured integer field.';
      const evidence = service.correction(task.id, fact);
      const input = { title: 'Integer setting: '+edit+' explicit null', strategy: strategies[edit], observedFacts: [fact],
        inferences: [], recommendations: [], requiredFiles: ['contract.py'] };
      const citations = [{ factIndex: 0, factDigest: digest(fact), evidenceId: evidence.id, evidenceDigest: evidence.digest }];
      const first = service.propose(task.id, input, citations);
      await writeFile(join(repo, module+'.py'), fixed); git(repo, ['add', '--', module+'.py']); git(repo, ['commit', '-m', 'repair '+edit+' source']);
      const previous = await service.verify(first.id);
      assert(previous.status === 'source_verified' && service.provenance(previous).complete);
      const source = await readFile(join(repo, module+'.py'), 'utf8');
      const examples = await observe(root, execution, source, 'discovery');
      const options = hypotheses(examples); assert(options.length);
      const firstChoice = choose ? await choose('Infer an applicability predicate from observed pass/fail rows: '+JSON.stringify(examples),
        options.map(p => p.field+' equals '+p.value)) : 0;
      assert(Number.isInteger(firstChoice) && options[firstChoice]);
      const controls = await observe(root, execution, source, 'validation');
      const rows = [...examples, ...controls];
      const candidates = [options[firstChoice]!, ...options.filter((_, i) => i !== firstChoice)];
      const validated = candidates.filter(p => validateHypothesis(rows, p));
      assert.equal(validated.length, 1, 'Condition is not uniquely supported'); const condition = validated[0]!;
      const proof = { strategyDigest: digest(source), testsDigest: contractDigest(rows), rows, condition };
      const proofDigest = digest(JSON.stringify(proof));
      await writeFile(join(root, proofDigest+'.json'), JSON.stringify(proof), { flag: 'wx' });
      const revision = service.revise(first.id, previous.revision, { ...input, recommendations: [
        'Apply only when '+condition.field+' equals '+condition.value+'. Contrastive proof SHA-256 '+proofDigest] }, 'Validated paired behavior', citations);
      const verified = await service.verify(first.id, undefined, revision.revision);
      assert(verified.status === 'source_verified' && service.provenance(verified).complete);
      const preview = service.ownerInput.sourcePreview({ path, property });
      assert.equal(preview.facts[condition.field], condition.value);
      service.ownerInput.declare({ previewId: preview.previewId, experienceId: verified.id, experienceRevision: verified.revision,
        expectedGlobal: preview.rulesRevision, expectedRule: 0, fields: [condition.field], allowedGoals: ['repair_behavior'] });
      reports.push({ edit, experienceId: verified.id, previous: previous.revision, revised: verified.revision, condition, proposed: candidates[0]!,
        discovery: examples.length, validation: controls.length, proofDigest, modelFirst: !!choose });
      service.finish(task.id);
    }
    await writeFile(join(root,'boundary-index.json'), JSON.stringify(reports), { flag: 'wx' });
    store.close();
  } catch (error) { store.close(); throw error; }
  return openContrastiveBank(root,python);
}

/** Reopen the study's own evidence and owner rules in a later session. */
export async function openContrastiveBank(root: string, python: string) {
  const manifest = z.array(z.object({ edit: z.enum(['preserve','reject']), experienceId: z.string().uuid(),
    previous: z.number().int().positive(), revised: z.number().int().positive(), condition: predicate, proposed: predicate,
    discovery: z.number().int().positive(), validation: z.number().int().positive(), proofDigest: z.string().regex(/^[0-9a-f]{64}$/),
    modelFirst: z.boolean() }).strict()).length(2);
  const repo = await ownedStudyPath(join(root,'sources'));
  const reports = manifest.parse(JSON.parse(readSmall(await ownedStudyPath(join(root,'boundary-index.json'))).toString()));
  const store = new Store(await ownedStudyPath(join(root,'experiences.sqlite')));
  return { reports, eligible: (): BoundMemory[] => withStudyGit(() => {
      const rules = store.ownerInputs.snapshot(snapshot(repo).scope.repoId).rules;
      return store.experiences().flatMap(e => {
        const rule = rules.find(r => r.enabled && r.experienceId === e.id && r.experienceRevision === e.revision);
        const term = rule?.contract.requires[0], value = term?.oneOf[0];
        const proof = e.verificationId && store.verification(e.verificationId);
        if (e.status !== 'source_verified' || !proof || !proof.verified || proof.sourceTaskId !== e.sourceTaskId || proof.repoId !== e.scope.repoId
          || !rule || rule.property !== property || !rule.allowedGoals.includes('repair_behavior') || rule.contract.requires.length !== 1
          || !term || (term.field !== 'field_nullable' && term.field !== 'field_required') || typeof value !== 'boolean'
          || applicability(e.scope, snapshot(repo, Object.keys(e.scope.requiredFiles)).scope)) return [];
        const record = reports.find(r => r.revised === e.revision && r.experienceId === e.id);
        if (!record || record.condition.field !== term.field || record.condition.value !== value
          || !e.recommendations.some(s => s.endsWith('Contrastive proof SHA-256 '+record.proofDigest))) return [];
        try {
          const content = readSmall(join(root,record.proofDigest+'.json'));
          if (digest(content) !== record.proofDigest || rule.path !== record.edit+'.schema.json'
            || digest(readSmall(join(repo,rule.path))) !== rule.declaredFromDigest) return [];
          const witness = proofSchema.parse(JSON.parse(content.toString()));
          if (witness.condition.field !== term.field || witness.condition.value !== value || !validateHypothesis(witness.rows,witness.condition)
            || contractDigest(witness.rows) !== witness.testsDigest || digest(readSmall(join(repo,'source_'+record.edit+'.py'))) !== witness.strategyDigest) return [];
        } catch { return []; }
        const service = new EvolveService(store, repo, { trusted: false, python, acceptanceDir: root, regressionPath: 'tests', timeoutMs: 15000 });
        return service.provenance(e).complete ? [{ id: e.id, revision: e.revision, verificationId: proof.id, strategy: e.strategy,
          condition: { field: term.field, value }, property }] : [];
      });
    }), close: () => store.close() };
}
