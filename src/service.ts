import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import { Store } from './store.js';
import { applicability, snapshot, requestScopeReader } from './repository.js';
import { candidateSchema, digest, feedbackSchema, idSchema, redact, textSchema, RevisionConflict,
  type Application, type Candidate, type Evidence, type Experience, type Feedback, type Scope, type Task } from './domain.js';
import { boundedFailedTests, reproduceForLookup, verifyRepair, verifyWorkspaceRepair, type VerificationPolicy } from './verification.js';
import { FailureFieldRanker, testNameTerms } from './failure-fields.js';
import { approvedRepairExample, compileRepairContext, type RepairApproval } from './repair-demonstration.js';
import { coverageScope, PendingWindow, reviewCoverage, type CoverageJudge, type Rule } from './repair-memory.js';
import { rankActiveMemory, type ActiveRankerConfig, type HybridShortlist } from './active-memory-ranker.js';
import { AutomaticLearning } from './automatic-learning.js';
import { retrievalPolicy, type TextMatch } from './retrieval.js';
import { RetrievalRuntime, explanationTerms, type CandidateExplanation, type CandidateReason, type RetrievalStatus } from './retrieval-runtime.js';
import { contextKey, feedbackMemory, rankFeedback, type ContextEvidence } from './feedback-retrieval.js';
import { legacyExperienceNotice, memoryContextSchema, type MemoryContextPolicy } from './agent-context.js';
import { correctionEvidence, factProvenance, validateCitations, verificationEvidence } from './evidence.js';
import { EvidenceJobs } from './evidence-jobs.js';
import { ExtractionJobs, extractionMaterial } from './extraction.js';
import { modelFailureReasons, type ExtractionJob, type ExtractionPolicy } from './extraction-domain.js';
import { OwnerTaskInput } from './owner-task-input.js';
import { assertOrdinaryVerificationAllowed } from './memory-revalidation.js';

type SelectionMode = 'evidence-v1' | 'feedback-v1' | 'bm25-v1';
export interface ActiveLookupPolicy { mode: 'after-failure'; lexical?: 'failure-fields'; ranker?: ActiveRankerConfig; approvedRepairExamples?: RepairApproval[] }
type LookupRoute = 'neural' | 'hybrid' | 'rrf' | 'bm25' | 'bm25_fallback' | 'failure-fields';
interface LookupSelection {
  query: string; route: LookupRoute; fallbackReason?: string; pool?: string;
  candidateId?: string; abstention?: string; shortlist?: HybridShortlist;
  failedTests?: string[];
}
interface LookupReply {
  reason: string; notice: string; route: LookupRoute | 'none'; failedTests: string[];
  fallbackReason?: string; shortlist?: HybridShortlist;
}
const poolIdentity = (experiences: readonly Experience[]) =>
  digest(JSON.stringify(experiences.map(e => [e.id, e.revision, e.verificationId])));

function cleanCandidate(value: unknown): Candidate {
  const item = candidateSchema.parse(value);
  return { ...item, title: redact(item.title, 160), strategy: redact(item.strategy),
    observedFacts: item.observedFacts.map((s) => redact(s)), inferences: item.inferences.map((s) => redact(s)),
    recommendations: item.recommendations.map((s) => redact(s)) };
}
export function similarity(query: string, text: string): number {
  const tokens = (s: string): Set<string> => new Set(s.toLowerCase().match(/[a-z0-9_]+|[\u4e00-\u9fff]/g) ?? []);
  const q = tokens(query); const t = tokens(text);
  if (!q.size) return 0;
  return [...q].filter((word) => t.has(word)).length / q.size;
}
export class EvolveService {
  private readonly fieldRanker = new FailureFieldRanker();
  get sharingEnabled(): boolean { return this.modelSharingAllowed; }
  get repositoryId(): string { return this.repoId; }
  readonly jobs: EvidenceJobs;
  readonly extraction: ExtractionJobs;
  readonly automatic: AutomaticLearning;
  readonly ownerInput: OwnerTaskInput;
  private readonly repoId: string;
  constructor(readonly store: Store, readonly root: string, readonly policy: VerificationPolicy, backgroundVerification = false, extractionPolicy?: ExtractionPolicy, private readonly modelSharingAllowed = false, automaticLearning = false, private readonly retrievalRuntime = new RetrievalRuntime(), private readonly memoryContext?: MemoryContextPolicy, readonly activeLookup?: ActiveLookupPolicy) {
    if (memoryContext) memoryContextSchema.parse(memoryContext);
    if (activeLookup && (!policy.trusted || !modelSharingAllowed)) throw new Error('Active lookup requires execution trust and sharing');
    if (activeLookup?.lexical && activeLookup.ranker) throw new Error('Select one after-failure retrieval policy');
    if (automaticLearning && (!policy.trusted || !backgroundVerification || !extractionPolicy || !modelSharingAllowed)) throw new Error('Automatic learning requires explicit execution, background verification, sharing and extraction authorization');
    this.jobs = new EvidenceJobs(store, root, policy, backgroundVerification, verifyRepair, automaticLearning);
    this.repoId = snapshot(root).scope.repoId;
    this.extraction = new ExtractionJobs(store, root, extractionPolicy, automaticLearning);
    this.automatic = new AutomaticLearning(this, automaticLearning);
    this.ownerInput = new OwnerTaskInput(this);
  }
  begin(sessionId: string, summary: string): Task {
    this.store.assertOwnerSessionLearningAllowed(this.repoId, sessionId);
    return this.createTask(sessionId, summary);
  }
  /** Host-owned context-only entry; does not grant learning or background execution. */
  beginOwnerContext(sessionId: string, summary: string): Task {
    return this.createTask(sessionId, redact(summary, 256));
  }
  private createTask(sessionId: string, summary: string): Task {
    z.string().min(1).max(128).parse(sessionId); textSchema.parse(summary);
    return this.store.transaction(() => {
      this.store.automatic.lock(this.repoId);
      if (this.store.tasks().some((t) => t.sessionId === sessionId && t.state === 'open')) throw new Error('Session already has an open task');
      this.automatic.blockCapturesForManual();
      const current = snapshot(this.root);
      const task: Task = { schemaVersion: 1, id: randomUUID(), sessionId, summary: redact(summary),
        scope: current.scope, baseCommit: current.commit, state: 'open', createdAt: new Date().toISOString() };
      this.store.putTask(task); return task;
    });
  }
  requireTask(id: string, sessionId?: string): Task {
    return this.checkedTask(id, sessionId).task;
  }
  private checkedTask(id: string, sessionId?: string): { task: Task; current: ReturnType<typeof snapshot> } {
    const task = this.store.task(idSchema.parse(id));
    if (!task) throw new Error('Unknown task');
    if (sessionId !== undefined && task.sessionId !== sessionId) throw new Error('Task belongs to a different session');
    const current = snapshot(this.root);
    if (task.scope.repoId !== current.scope.repoId) throw new Error('Task belongs to a different repository');
    return { task, current };
  }
  finish(id: string): Task {
    const task = this.requireTask(id); if (task.state === 'closed') return task;
    if (this.store.ownerInputs.classification(task) === 'context_only') {
      const closed = { ...task, state: 'closed' as const }; this.store.putTask(closed); return closed;
    }
    this.store.assertLearningAllowed(task);
    const automatic = this.store.automatic.forTask(id);
    if (automatic && automatic.state !== 'queued') throw new Error('Automatic capture closes from the host boundary');
    const closed = { ...task, state: 'closed' as const };
    return this.store.transaction(() => {
      this.store.putTask(closed); const job = this.jobs.enqueue(closed); this.extraction.enqueue(closed, job.id); return closed;
    });
  }
  /** Owner-only append recovery. This queues work and never executes pytest or a model. */
  recoverEvidence(taskId: string, expectedJobId: string): ReturnType<EvidenceJobs['recover']> {
    const task = this.requireTask(taskId); if (task.state !== 'closed') throw new Error('Recovery requires a closed task');
    this.store.assertLearningAllowed(task);
    const policy = this.extraction.policy;
    if (!policy) throw new Error('Recovery requires the original extraction policy');
    return this.store.transaction(() => {
      this.store.lockTask(task.id); // First operation is a write, before any recovery read.
      const recovered = this.jobs.recover(task, expectedJobId, () => {
        const old = this.store.extraction.jobs().find(j => j.evidenceJobId === expectedJobId);
        const grant = this.store.extraction.grants().find(g => g.id === policy.grantId);
        if (!old || old.state !== 'blocked' || old.reason !== 'evidence_incomplete' || old.inputDigest !== null
          || old.candidateId !== null || old.usage !== null || old.policyDigest !== digest(JSON.stringify(policy))
          || !grant || grant.policyDigest !== old.policyDigest || grant.used !== 0 || grant.used >= grant.maxCalls) throw new Error('Extraction has started, changed or lacks unused authorization');
      });
      if (!this.store.extraction.jobs().some(j => j.evidenceJobId === recovered.id)) this.extraction.enqueue(task, recovered.id);
      return recovered;
    });
  }
  /** Owner-only fresh authorization. Unknown attempts and their grants are immutable. */
  reauthorizeExtraction(taskId: string, expectedJobId: string): ExtractionJob {
    const task = this.requireTask(taskId); const policy = this.extraction.policy;
    this.store.assertLearningAllowed(task);
    if (task.state !== 'closed' || !policy || !this.policy.trusted || !this.modelSharingAllowed) throw new Error('Reauthorization requires a closed task and current owner execution/model-sharing authorization');
    return this.store.transaction(() => {
      this.store.lockTask(task.id);
      const old = this.store.extraction.job(idSchema.parse(expectedJobId));
      if (!old || old.taskId !== task.id || old.repoId !== task.scope.repoId) throw new Error('Invalid original extraction');
      const links = this.store.extraction.reauthorizations();
      if (links.some(r => r.newJobId === old.id)) throw new Error('Reauthorization chains are prohibited');
      const link = links.find(r => r.originalJobId === old.id);
      if (link) {
        const existing = this.store.extraction.job(link.newJobId)!;
        if (existing.policyDigest !== digest(JSON.stringify(policy))) throw new Error('Existing reauthorization uses a different grant or policy');
        return existing;
      }
      const controls = (p: ExtractionPolicy): string => JSON.stringify({ ...p, grantId: '' });
      const grant = this.store.extraction.grants().find(g => g.id === old.policy.grantId);
      if (old.state !== 'unknown' || !modelFailureReasons.some(r => r === old.reason) || !old.inputDigest || old.candidateId !== null
        || old.policyDigest !== digest(JSON.stringify(old.policy)) || policy.grantId === old.policy.grantId || policy.maxCalls !== 1
        || controls(policy) !== controls(old.policy) || !grant || grant.used !== 1 || grant.maxCalls !== 1 || grant.policyDigest !== old.policyDigest
        || this.store.extraction.grants().some(g => g.id === policy.grantId)) throw new Error('Reauthorization requires an unknown attempt and a fresh single-call grant with unchanged controls');
      if (digest(extractionMaterial(this.store, this.root, old).text) !== old.inputDigest) throw new Error('Extraction material changed');
      return this.store.extraction.appendReauthorization(old, policy);
    });
  }
  observe(sessionId: string, eventId: string, kind: string, name?: string): void {
    const tasks = this.store.tasks().filter((t) => t.sessionId === sessionId && t.state === 'open');
    if (tasks.length !== 1) return; const task = tasks[0]!;
    if (task.scope.repoId !== this.repoId) return;
    this.store.event(redact(eventId, 200), task.id, new Date().toISOString(), {
      kind: redact(kind, 60), ...(name ? { tool: redact(name, 100) } : {}),
    });
  }
  correction(taskId: string, note: string): Evidence {
    const task = this.requireTask(taskId); if (task.state !== 'open') throw new Error('Task is closed');
    this.store.assertLearningAllowed(task);
    const evidence = correctionEvidence(task, redact(textSchema.parse(note)));
    this.store.transaction(() => {
      this.store.putEvidence(evidence);
      this.store.event(evidence.id, task.id, evidence.createdAt, { kind: 'explicit_correction', evidenceId: evidence.id });
    });
    return evidence;
  }
  propose(taskId: string, input: unknown, inputCitations: unknown = []): Experience {
    const task = this.requireTask(taskId); const item = cleanCandidate(input);
    this.store.assertLearningAllowed(task);
    const current = snapshot(this.root, item.requiredFiles);
    const result: Experience = {
      schemaVersion: 1, id: randomUUID(), revision: 1, sourceTaskId: task.id,
      title: item.title, strategy: item.strategy, observedFacts: item.observedFacts,
      inferences: item.inferences, recommendations: item.recommendations, scope: current.scope,
      status: 'candidate', verificationId: null, reason: 'Proposed; source evidence not verified', createdAt: new Date().toISOString(),
    };
    this.store.transaction(() => this.store.putExperience(result, validateCitations(this.store, result, inputCitations)));
    return result;
  }
  facts(experience: Experience): { factIndex: number; factDigest: string }[] {
    return experience.observedFacts.map((fact, factIndex) => ({ factIndex, factDigest: digest(fact) }));
  }
  provenance(experience: Experience): ReturnType<typeof factProvenance> { return factProvenance(this.store, experience); }
  /** Owner-invoked, advisory comparison. Only verified same-scope strategies reach the supplied judge. */
  async reviewExperienceCoverage(id: string, revision: number, judge: CoverageJudge) {
    if (!this.modelSharingAllowed || !this.policy.trusted) throw new Error('Trust and sharing permission required');
    const collect = () => {
      const current = this.requireExperience(idSchema.parse(id));
      if (current.revision !== revision || current.scope.repoId !== this.repoId) throw new RevisionConflict();
      const task = this.requireTask(current.sourceTaskId);
      this.store.assertLearningAllowed(task);
      const scope = coverageScope(current.scope);
      const window = new PendingWindow(digest(task.sessionId), scope);
      const source = digest(JSON.stringify([id, revision, current.verificationId]));
      const observe = (signal: 'proposal' | 'verified' | 'correction', turn: number) =>
        window.observe({ session: window.session, scope, source, signal, turn });
      observe('proposal', 0);
      const eligible = (exp: Experience) => {
        if (coverageScope(exp.scope) !== scope || exp.status !== 'source_verified' || !exp.verificationId) return false;
        const owner = this.store.task(exp.sourceTaskId);
        if (!owner || owner.scope.repoId !== this.repoId || exp.strategy.length > 1500) return false;
        this.store.assertLearningAllowed(owner);
        const proof = this.store.verification(exp.verificationId);
        return proof?.verified && proof.repoId === this.repoId && proof.sourceTaskId === exp.sourceTaskId
          && this.provenance(exp).complete && !applicability(exp.scope, snapshot(this.root, Object.keys(exp.scope.requiredFiles)).scope);
      };
      if (eligible(current)) observe('verified', 1);
      const usesCorrection = this.store.citations(current.id, current.revision).some(c => this.store.evidence(c.evidenceId)?.kind === 'correction');
      const applications = new Set(this.store.applications().filter(a => a.experienceId === id && a.revision === revision).map(a => a.id));
      const approved = this.store.feedback().filter(f => applications.has(f.applicationId) && f.outcome !== 'unknown').at(-1)?.outcome === 'accepted';
      if (usesCorrection || approved) observe('correction', 2);
      if (window.decision(source) !== 'READY') return null;
      const rule = (exp: Experience): Rule => ({ source: digest(JSON.stringify([exp.id, exp.revision, exp.verificationId])),
        scope: coverageScope(exp.scope), strategy: exp.strategy, conditions: {} });
      const bank = this.store.experiences().filter(e => e.id !== id && eligible(e)).map(rule);
      return { window, fresh: rule(current), bank };
    };
    const initial = collect();
    if (!initial) return { decision: 'DEFER' as const };
    const check = () => {
      const latest = collect();
      if (!latest || JSON.stringify(latest) !== JSON.stringify(initial)) throw new RevisionConflict();
    };
    const result = await reviewCoverage(initial.window, initial.fresh, initial.bank, async (prompt, choices) => {
      check();
      return judge(prompt, choices);
    });
    check();
    return result;
  }
  linkEvidence(id: string, expectedRevision: number, input: unknown): Experience {
    return this.store.transaction(() => {
      const old = this.requireExperience(id);
      this.store.assertLearningAllowed(this.requireTask(old.sourceTaskId));
      if (old.revision !== expectedRevision) throw new RevisionConflict();
      const citations = validateCitations(this.store, old, input);
      const normalized = (items: typeof citations): string => JSON.stringify([...items].sort((a, b) => a.factIndex - b.factIndex || a.evidenceId.localeCompare(b.evidenceId)));
      if (normalized(citations) === normalized(this.store.citations(id, old.revision))) return old;
      assertOrdinaryVerificationAllowed(old);
      if (old.status === 'source_verified' && this.provenance(old).complete) {
        throw new Error('Sources are locked for a verified experience with complete provenance; the owner must explicitly revise before changing sources');
      }
      const next: Experience = { ...old, revision: old.revision + 1,
        reason: 'Source references updated; citations do not certify claim semantics', createdAt: new Date().toISOString() };
      this.store.putExperience(next, citations); return next;
    });
  }
  async verify(experienceId: string, signal?: AbortSignal, expectedRevision?: number): Promise<Experience> {
    const experience = this.requireExperience(experienceId); const revision = experience.revision;
    if (expectedRevision !== undefined && revision !== expectedRevision) throw new RevisionConflict();
    const task = this.requireTask(experience.sourceTaskId);
    this.store.assertLearningAllowed(task);
    if (experience.status === 'disabled') throw new Error('Disabled experience must be revised before verification');
    assertOrdinaryVerificationAllowed(experience);
    const current = snapshot(this.root, Object.keys(experience.scope.requiredFiles));
    if (applicability(experience.scope, current.scope)) throw new Error('Candidate scope changed; revise before verification');
    const segment = this.store.automatic.forTask(task.id);
    const report = segment?.base && segment.fixed && this.automatic.snapshots
      ? await verifyWorkspaceRepair(this.root, task.id, segment.base, segment.fixed, this.automatic.snapshots, this.policy, signal)
      : await verifyRepair(this.root, task.id, task.baseCommit, current.commit, this.policy, signal);
    return this.store.transaction(() => {
      if (this.requireExperience(experienceId).revision !== revision) throw new Error('Experience changed during verification');
      if (segment?.fixed && !this.automatic.snapshots!.matches(segment.fixed)) throw new Error('Workspace changed during candidate verification');
      const citations = validateCitations(this.store, experience, this.store.citations(experienceId, revision));
      this.store.putVerification(report);
      this.store.putEvidence(verificationEvidence(report));
      const result: Experience = { ...experience, revision: revision + 1, verificationId: report.id,
        status: report.verified ? 'source_verified' : 'candidate', reason: report.reason, createdAt: new Date().toISOString() };
      this.store.putExperience(result, citations); return result;
    });
  }
  requireExperience(id: string): Experience {
    const value = this.store.experience(idSchema.parse(id)); if (!value) throw new Error('Unknown experience'); return value;
  }
  /** Current automatic candidates only. Reading is not review, acceptance or an application. */
  pendingCandidates(sessionId?: string, taskId?: string): { total: number; more: boolean; items: {
    experienceId: string; revision: number; taskId: string; summary: string; title: string; strategy: string; strategyTruncated: boolean;
  }[] } {
    if (taskId !== undefined) this.requireTask(taskId, sessionId);
    const tasks = new Map(this.store.tasks().filter(t => t.scope.repoId === this.repoId && (sessionId === undefined || t.sessionId === sessionId)
      && (taskId === undefined || t.id === taskId)).map(t => [t.id, t]));
    const experiences = new Map(this.store.experiences().map(e => [e.id, e]));
    const rows = this.store.extraction.jobs().filter(j => {
      const e = j.candidateId ? experiences.get(j.candidateId) : undefined;
      return j.repoId === this.repoId && j.state === 'candidate' && tasks.has(j.taskId) && e?.status === 'candidate'
        && e.scope.repoId === this.repoId && e.sourceTaskId === j.taskId;
    }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
    return { total: rows.length, more: rows.length > 10, items: rows.slice(0, 10).map(j => {
      const e = experiences.get(j.candidateId!)!;
      return { experienceId: e.id, revision: e.revision, taskId: j.taskId, summary: tasks.get(j.taskId)!.summary.slice(0, 160),
        title: e.title, strategy: e.strategy.slice(0, 512), strategyTruncated: e.strategy.length > 512 };
    }) };
  }
  select(taskId: string, mode: 'evidence-v1' | 'feedback-v1' | 'bm25-v1' = 'evidence-v1'): { application: Application | null; experience: Experience | null; reasons: string[] } {
    return this.selectMemory(taskId, mode);
  }
  /** Trusted host caller enforces sharing, as for select(); budgets only its memory notice. */
  contextForTask(taskId: string): string {
    const selection = this.selectMemory(taskId, 'evidence-v1', this.memoryContext);
    return selection.notice ?? legacyExperienceNotice(selection.experience, selection.application);
  }
  /** Reproduce once per open ordinary task; no model-supplied tests, commands, query or corpus. */
  async searchAfterFailure(taskId: string, sessionId: string, signal: AbortSignal): Promise<LookupReply> {
    const skip = (reason: string): LookupReply => ({ reason, notice: '', route: 'none', failedTests: [] });
    if (!this.activeLookup || !this.modelSharingAllowed || !this.policy.trusted || signal.aborted) return skip('unavailable');
    const ordinaryTask = () => {
      const task = this.requireTask(taskId, sessionId);
      return task.state === 'open' && !this.store.ownerInputs.classification(task) ? task : null;
    };
    const task = ordinaryTask();
    if (!task) return skip('task_unavailable');
    if (this.store.applications().some(a => a.taskId === task.id)) return skip('already_applied');
    if (!this.store.event('post-failure:' + task.id, task.id, new Date().toISOString(), { kind: 'post_failure_lookup_started' }))
      return skip('already_attempted');
    const started = performance.now();
    const recordSkip = (reason: string) => {
      this.retrievalRuntime.record({ taskId, mode: 'evidence-v1', completedAt: new Date().toISOString(), outcome: 'abstained',
        selectedId: null, selectedRevision: null, applicationId: null, candidatesConsidered: 0, eligibleCount: 0, omittedCandidates: 0, candidates: [],
        cache: 'not_searched', generation: 0, activeLookup: { route: 'none', reason }, timings: { qualificationMs: 0,
          lookupMs: 0, buildMs: null, queryMs: 0, selectionMs: 0, totalMs: performance.now() - started } });
      return skip(reason);
    };
    const witness = await reproduceForLookup(this.root, this.policy, signal).catch(() => null);
    if (signal.aborted) return skip('cancelled');
    if (!witness || witness.reason !== 'reproduced') return recordSkip(witness?.reason ?? 'reproduction_unavailable');
    if (!ordinaryTask()) return skip('task_unavailable');
    const query = task.summary.slice(0, 600) + ' ' + testNameTerms(witness.failedTests);
    const lookup: LookupSelection = { query: query.slice(0, 1000), route: this.activeLookup.lexical ?? 'bm25',
      ...(this.activeLookup.lexical && { failedTests: witness.failedTests }) };
    const ranker = this.activeLookup.ranker;
    if (ranker) {
      const { current } = this.checkedTask(taskId, sessionId);
      const { experiences } = this.qualifyMemory(task, current, 'evidence-v1', lookup.query);
      if (experiences.length) {
        const lexicalIds = ranker.recall
          ? this.retrievalRuntime.search(lookup.query, experiences, this.repoId + ':evidence-v1').matches
            .filter(match => match.reason === null).slice(0, 3).map(match => match.id)
          : undefined;
        const result = await rankActiveMemory(ranker, lookup.query,
          experiences.map(e => ({ id: e.id, text: e.title + '\n' + e.strategy })), signal, lexicalIds);
        if (result.kind === 'aborted' || signal.aborted) return skip('cancelled');
        if (result.kind === 'unavailable') { lookup.route = 'bm25_fallback'; lookup.fallbackReason = result.reason; }
        else {
          lookup.route = ranker.recall ?? 'neural';
          lookup.pool = poolIdentity(experiences);
          lookup.shortlist = result.shortlist;
          if (result.kind === 'selected') lookup.candidateId = result.id;
          else lookup.abstention = result.reason;
        }
      }
    }
    if (signal.aborted) return skip('cancelled');
    if (!await witness.stillCurrent().catch(() => false)) return recordSkip('workspace_changed');
    if (signal.aborted) return skip('cancelled');
    return this.store.transaction(() => {
      this.store.lockTask(taskId);
      if (!ordinaryTask()) return skip('task_unavailable');
      const selection = this.selectMemory(taskId, 'evidence-v1', this.memoryContext ?? { policy: 'evidence-mmr-v1', maxNoticeBytes: 4096 }, lookup);
      return { reason: selection.notice ? 'provided' : selection.skip ?? 'no_eligible_match', notice: selection.notice ?? '',
        failedTests: witness.failedTests, route: lookup.route,
        ...(lookup.fallbackReason ? { fallbackReason: lookup.fallbackReason } : {}),
        ...(lookup.shortlist ? { shortlist: lookup.shortlist } : {}) };
    });
  }
  private qualifyMemory(task: Task, taskSnapshot: ReturnType<typeof snapshot>, mode: SelectionMode, query: string, useFailureFields = false) {
    const reasons: string[] = [];
    const bank = this.store.experiences();
    const scopeReader = this.retrievalRuntime.scopeReads === 'request' ? requestScopeReader(this.root, taskSnapshot) : null;
    let snapshotPasses = 1;
    const excluded: CandidateExplanation[] = [];
    const explain = (experience: Experience, reason: CandidateReason, match?: { score: number; anchors: number }, combinedScore: number | null = null, alias?: string): CandidateExplanation => ({
      id: experience.id, revision: experience.revision, title: redact(experience.title, 80), reason,
      textScore: match?.score ?? null, combinedScore, anchors: match?.anchors ?? null,
      ...(match ? explanationTerms(query, alias ?? experience.title, experience.strategy) : { titleTerms: [], strategyTerms: [] }),
    });
    const exclude = (experience: Experience, reason: CandidateReason): void => {
      if (experience.scope.repoId === this.repoId && excluded.length < 5) excluded.push(explain(experience, reason));
    };
    const eligible = new Map<string, { experience: Experience; scope: Scope }>();
    const sourceFailures = new Map<string, string[]>();
    for (const experience of bank) {
      if (experience.sourceTaskId === task.id) { reasons.push(experience.id + ':source_task'); exclude(experience, 'source_task'); continue; }
      if (experience.status !== 'source_verified') { reasons.push(experience.id + ':' + experience.status); exclude(experience, experience.status); continue; }
      const proof = experience.verificationId ? this.store.verification(experience.verificationId) : null;
      if (!proof?.verified || proof.sourceTaskId !== experience.sourceTaskId || proof.repoId !== experience.scope.repoId) {
        reasons.push(experience.id + ':missing_or_invalid_source_evidence'); exclude(experience, 'missing_or_invalid_source_evidence'); continue;
      }
      if (mode === 'evidence-v1') {
        const provenance = this.provenance(experience);
        if (!provenance.complete) { reasons.push(experience.id + ':incomplete_fact_sources:' + provenance.reasons.join(',')); exclude(experience, 'incomplete_fact_sources'); continue; }
      }
      let current;
      try {
        if (scopeReader) current = scopeReader.read(Object.keys(experience.scope.requiredFiles));
        else { snapshotPasses++; current = snapshot(this.root, Object.keys(experience.scope.requiredFiles)); }
      }
      catch { reasons.push(experience.id + ':missing_code_condition'); exclude(experience, 'missing_code_condition'); continue; }
      const mismatch = applicability(experience.scope, current.scope);
      if (mismatch) { reasons.push(experience.id + ':' + mismatch); exclude(experience, mismatch.startsWith('code_condition_changed:') ? 'code_condition_changed' : mismatch as CandidateReason); continue; }
      eligible.set(experience.id, { experience, scope: current.scope });
      if (useFailureFields) sourceFailures.set(experience.id, boundedFailedTests(proof.base));
    }
    const memory = mode !== 'bm25-v1' ? feedbackMemory(this.store, [...eligible.values()].map((e) => e.experience)) : new Map();
    for (const [id] of eligible) {
      const negative = memory.get(id)?.irrelevant.get(contextKey(task.summary));
      if (negative) { exclude(eligible.get(id)!.experience, 'owner_irrelevant_context'); eligible.delete(id); reasons.push(`${id}:owner_irrelevant_context; feedback=${negative.feedbackId}; application=${negative.applicationId}; task=${negative.taskId}`); }
    }
    const experiences = [...eligible.values()].map((e) => e.experience);
    return { bank, eligible, scopeReader, snapshotPasses, reasons, excluded, explain, memory, experiences, sourceFailures };
  }
  private selectMemory(taskId: string, mode: SelectionMode, contextPolicy?: MemoryContextPolicy, lookup?: LookupSelection): { application: Application | null; experience: Experience | null; reasons: string[]; notice?: string; skip?: string } {
    const started = performance.now();
    z.enum(['evidence-v1', 'feedback-v1', 'bm25-v1']).parse(mode);
    const { task, current: taskSnapshot } = this.checkedTask(taskId); if (task.state !== 'open') throw new Error('Task is closed');
    if (this.store.applications().some((a) => a.taskId === task.id)) return { application: null, experience: null, reasons: ['already_applied_one_experience'], ...(lookup && { skip: 'already_applied' }) };
    const query = lookup?.query ?? task.summary;
    const { bank, eligible, scopeReader, snapshotPasses, reasons, excluded, explain, memory, experiences, sourceFailures }
      = this.qualifyMemory(task, taskSnapshot, mode, query, lookup?.route === 'failure-fields');
    const ranked: { experience: Experience; score: number; textScore: number; utility: number; anchors: number; scope: Scope; evidence?: ContextEvidence }[] = [];
    const qualified = performance.now();
    const neural = lookup?.route === 'neural' || lookup?.route === 'hybrid' || lookup?.route === 'rrf';
    const search = neural ? { matches: [], cache: 'not_searched' as const, generation: 0, lookupMs: 0, buildMs: null, queryMs: 0 }
      : this.retrievalRuntime.search(query, experiences, this.repoId + ':' + mode);
    const original: TextMatch[] = search.matches;
    for (const m of original) if (m.reason) reasons.push(m.id + ':' + m.reason);
    const originalMatches = original.filter((m) => m.reason === null);
    const fieldStart = performance.now();
    const fieldScores = lookup?.failedTests ? this.fieldRanker.score(task.summary.slice(0, 600), lookup.failedTests,
      originalMatches.map(m => eligible.get(m.id)!.experience), sourceFailures) : null;
    if (fieldScores) {
      for (const match of originalMatches) match.score = fieldScores.get(match.id)!;
      original.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
    }
    const searched = performance.now();
    if (lookup?.failedTests) search.queryMs += searched - fieldStart;
    const matches: { id: string; score: number; anchors: number; evidence?: ContextEvidence }[] = neural || originalMatches.length || mode === 'bm25-v1'
      ? originalMatches : rankFeedback(query, experiences, memory);
    for (const match of matches) {
      const { experience, scope } = eligible.get(match.id)!;
      const uses = new Set(this.store.applications().filter((a) => a.experienceId === experience.id && a.revision === experience.revision).map((a) => a.id));
      const latest = new Map<string, Feedback>();
      for (const feedback of this.store.feedback()) if (uses.has(feedback.applicationId) && feedback.outcome !== 'unknown') latest.set(feedback.applicationId, feedback);
      const feedback = [...latest.values()].filter((f) => f.outcome !== 'irrelevant');
      const utility = (feedback.filter((f) => f.outcome === 'accepted').length + 1) / (feedback.length + 2);
      ranked.push({ experience, score: 0.7 * match.score + 0.3 * utility, textScore: match.score, utility, anchors: match.anchors, scope,
        ...(match.evidence ? { evidence: match.evidence } : {}) });
    }
    ranked.sort((a, b) => b.score - a.score || a.experience.id.localeCompare(b.experience.id));
    const lexical = ranked[0];
    const neuralSkip = neural && lookup.pool !== poolIdentity(experiences) ? 'candidates_changed' : lookup?.abstention;
    const originalTop = neural ? (!neuralSkip && lookup.candidateId ? eligible.get(lookup.candidateId)?.experience : undefined) : lexical?.experience;
    const ownerReason = originalTop ? this.ownerInput.veto(task, originalTop) : null;
    let selected = ownerReason ? undefined : originalTop;
    if (ownerReason && originalTop) reasons.push(originalTop.id + ':' + ownerReason);
    const applicationId = selected ? randomUUID() : null;
    const approvals = lookup && this.activeLookup?.approvedRepairExamples;
    const repairExample = selected?.verificationId && approvals?.length
      ? approvedRepairExample(selected, this.store.verification(selected.verificationId), approvals) : undefined;
    const compiled = selected && contextPolicy ? compileRepairContext({ experience: selected,
      citations: this.provenance(selected).citations, applicationId: applicationId!, query, policy: contextPolicy, repairExample }) : null;
    const contextReason = compiled && compiled.decision.status !== 'provided'
      ? compiled.decision.status === 'mandatory_over_budget' ? 'context_budget_exceeded' : 'context_invalid_source' : null;
    if (contextReason && originalTop) { reasons.push(originalTop.id + ':' + contextReason); selected = undefined; }
    const record = (application: Application | null): void => {
      const candidates: CandidateExplanation[] = [];
      if (originalTop) {
        const reason = ownerReason ?? contextReason ?? (neural ? 'neural_rerank' : lexical?.evidence ? 'owner_accepted_context' : 'original_text');
        candidates.push(explain(originalTop, reason, lexical && { score: lexical.textScore, anchors: lexical.anchors },
          lexical?.score ?? null, lexical?.evidence?.summary));
      }
      for (const match of original) {
        if (candidates.length >= 5) break;
        if (match.id === originalTop?.id) continue;
        candidates.push(explain(eligible.get(match.id)!.experience, match.reason ?? 'lower_rank', match,
          ranked.find(row => row.experience.id === match.id)?.score ?? null));
      }
      for (const row of excluded) if (candidates.length < 5) candidates.push(row);
      const considered = bank.filter(e => e.scope.repoId === this.repoId).length;
      const completed = performance.now();
      this.retrievalRuntime.record({ taskId: task.id, mode, completedAt: new Date().toISOString(),
        ...(lookup ? { activeLookup: { route: lookup.route, reason: neuralSkip ?? ownerReason ?? contextReason ?? (selected ? 'provided' : 'no_eligible_match'),
          ...(lookup.failedTests && { fieldFusionApplied: fieldScores !== null }),
          ...(lookup.fallbackReason ? { fallbackReason: lookup.fallbackReason } : {}),
          ...(lookup.shortlist ? { shortlist: lookup.shortlist } : {}) } } : {}),
        outcome: selected ? 'selected' : 'abstained', selectedId: selected?.id ?? null,
        selectedRevision: selected?.revision ?? null, applicationId: application?.id ?? null,
        candidatesConsidered: considered, eligibleCount: eligible.size, omittedCandidates: Math.max(0, considered - candidates.length), candidates,
        cache: search.cache, generation: search.generation,
        scopeChecks: { snapshotPasses, conditionPathsChecked: scopeReader?.pathsChecked() ?? null, lifetime: scopeReader ? 'request' : 'per-experience' },
        ...(compiled ? { context: compiled.decision } : {}),
        timings: { qualificationMs: qualified - started, lookupMs: search.lookupMs, buildMs: search.buildMs,
          queryMs: search.queryMs, selectionMs: completed - searched, totalMs: completed - started } });
    };
    if (!selected) { record(null); return { application: null, experience: null, reasons: reasons.length ? reasons : ['no_experiences'],
      ...(lookup ? { skip: neuralSkip ?? ownerReason ?? contextReason ?? 'no_eligible_match' } : {}), ...(compiled ? { notice: '' } : {}) }; }
    const reason = lexical ? (lookup ? 'post_failure_' + lookup.route + '; ' : '') + `Applicable code/dependency scope; ${mode}${mode === 'evidence-v1' ? ':complete_fact_sources; feedback-v1' : ''}; text=${fieldScores ? 'failure-fields-v1' : retrievalPolicy.version}:${lexical.textScore.toFixed(3)}; utility=${lexical.utility.toFixed(3)}; anchors=${lexical.anchors}; combined=${lexical.score.toFixed(3)}`
      + (lexical.evidence ? `; fallback_owner_accepted_inference; feedback=${lexical.evidence.feedbackId}; application=${lexical.evidence.applicationId}; task=${lexical.evidence.taskId}` : '; original_text')
      : 'Applicable code/dependency scope; evidence-v1:complete_fact_sources; '
        + (lookup?.route === 'rrf' ? 'post_failure_rrf_cross' : lookup?.route === 'hybrid' ? 'post_failure_hybrid_cross' : 'post_failure_dense_cross');
    const application: Application = { id: applicationId!, taskId: task.id, experienceId: selected.id,
      revision: selected.revision, reason, createdAt: new Date().toISOString() };
    if (!this.store.putFirstApplication(application)) return { experience: null, application: null, reasons: ['already_applied_one_experience'], ...(lookup && { skip: 'already_applied' }) };
    record(application);
    return { application, experience: selected, reasons: [application.reason], ...(compiled ? { notice: compiled.text } : {}) };
  }
  /** Process-local, read-only projection; no task, model, verification or database operation. */
  retrievalStatus(): RetrievalStatus { return this.retrievalRuntime.status(); }
  feedback(input: Omit<Feedback, 'createdAt'>): Feedback {
    const existing = this.store.feedback().find((f) => f.id === input.id);
    const value = feedbackSchema.parse({ ...input, note: redact(input.note), createdAt: existing?.createdAt ?? new Date().toISOString() });
    const application = this.store.application(value.applicationId); if (!application) throw new Error('Unknown application');
    this.requireTask(application.taskId);
    return this.store.transaction(() => {
      const inserted = this.store.putFeedback(value);
      const current = this.requireExperience(application.experienceId);
      if (inserted && application.revision === current.revision && (value.outcome === 'rejected' || value.outcome === 'counterexample')) this.disable(application.experienceId, value.note);
      return value;
    });
  }
  revise(id: string, expectedRevision: number, input: unknown, reason: string, inputCitations: unknown = []): Experience {
    const previous = this.requireExperience(id);
    if (previous.revision !== expectedRevision) throw new RevisionConflict();
    const item = cleanCandidate(input);
    const current = snapshot(this.root, item.requiredFiles);
    const result: Experience = { ...previous, ...item, scope: current.scope,
      revision: previous.revision + 1, status: 'candidate', verificationId: null,
      reason: redact(textSchema.parse(reason)), createdAt: new Date().toISOString() };
    // Candidate input's requiredFiles is an input selector, not an extra persisted experience property.
    const { requiredFiles: _selectors, ...persisted } = result as Experience & { requiredFiles?: string[] };
    this.store.transaction(() => this.store.putExperience(persisted, validateCitations(this.store, persisted, inputCitations)));
    return persisted;
  }
  disable(id: string, reason: string, expectedRevision?: number): Experience {
    return this.store.transaction(() => {
    const previous = this.requireExperience(id);
    if (expectedRevision !== undefined && previous.revision !== expectedRevision) throw new RevisionConflict();
    const next: Experience = { ...previous, revision: previous.revision + 1, status: 'disabled',
      reason: redact(textSchema.parse(reason)), createdAt: new Date().toISOString() };
    this.store.putExperience(next, this.store.citations(id, previous.revision)); return next;
    });
  }
  restore(id: string, revision: number, reason: string, expectedRevision?: number): Experience {
    return this.store.transaction(() => {
    const previous = this.requireExperience(id); const old = this.store.history(id).find((r) => r.revision === revision);
    if (expectedRevision !== undefined && previous.revision !== expectedRevision) throw new RevisionConflict();
    if (!old) throw new Error('Unknown historical revision');
    const next: Experience = { ...old, revision: previous.revision + 1, status: 'candidate', verificationId: null,
      reason: redact(textSchema.parse(reason)), createdAt: new Date().toISOString() };
    this.store.putExperience(next, validateCitations(this.store, next, this.store.citations(id, old.revision))); return next;
    });
  }
}
