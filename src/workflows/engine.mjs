import { resolve, dirname } from 'node:path';
import { FactoryControl, hasSchema } from '../control.mjs';
import { FactoryArtifactStore, contentDigest } from './artifacts.mjs';
import { getWorkflowTemplate } from './templates.mjs';
import { interpretVerification } from './verifier.mjs';
import { randomUUID } from 'node:crypto';
import { verifyWorkspaceArtifacts, workspacePath } from './workspace.mjs';
import { assignedChecklist, checklistSummary, updatedChecklist } from './checklist.mjs';
import { hasLimits, minutesInWords, taskLimits, MAX_TASK_MINUTES } from './limits.mjs';
import { PartLedger, STATUS_WORDS } from '../work-parts/ledger.mjs';
import { ledgerShare } from '../work-parts/budget.mjs';
import { NOT_WAITED_FOR, asChanged, changeInput, policyFor, revisionsOf, sameTests, words } from './changes.mjs';
import { keepMailCounts } from '../team-messages.mjs';
import { partPlanInput, partDefaultsInput, partProblem, partChecklist, boardLedgerStore, planSummary, candidateDigest, attemptTaskId } from './parts.mjs';

const parse = row => row ? JSON.parse(row.body) : null;
const required = (value, name) => { if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${name} is required.`); return value; };
const id = value => { if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value ?? '')) throw new TypeError('Invalid workflow identifier.'); return value; };
const list = value => { if (!Array.isArray(value)) throw new TypeError('Expected an array.'); return value; };
/** Minutes from start to end, to the hundredth: what an attempt at a planned part spent of its plan's budget. */
const minutesBetween = (start, end) => Math.max(0, Math.round(((end ?? start ?? 0) - (start ?? end ?? 0)) / 600) / 100);
/** A child task the parent integrates. One taken back does not count, nor does an earlier attempt at a planned part that a later one replaced. */
const integrates = (child, parentTask) => child.parentTask === parentTask && child.coreStatus !== 'cancelled' && (!child.part || child.part.current);
/** Core statuses of a parent task that more work can still go into. */
const TAKES_WORK = ['ready', 'running', 'rejected'];
/** Outcomes of a test that send a hand-in back to its builder. */
const FAILED = ['failed', 'cancelled', 'timed_out'];

/** Durable workflow authority, backed by the same tasks, leases and delivery fences as FactoryControl. */
export class FactoryWorkflow {
  constructor(database, { control, artifactDirectory, clock = Date.now } = {}) {
    this.ownedControl = !control; this.control = control ?? new FactoryControl(database, { clock }); this.db = this.control.db;
    this.artifacts = new FactoryArtifactStore(artifactDirectory ?? resolve(dirname(database), 'workflow-artifacts'));
    this.clock = this.control.clock;
    const schema = `
      CREATE TABLE IF NOT EXISTS workflow_tasks(id TEXT PRIMARY KEY REFERENCES tasks(id), body TEXT NOT NULL, current TEXT, paused INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS workflow_leases(task TEXT PRIMARY KEY REFERENCES tasks(id), body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS workflow_candidates(id TEXT PRIMARY KEY, task TEXT NOT NULL REFERENCES tasks(id), round INTEGER NOT NULL, body TEXT NOT NULL, UNIQUE(task,round));
      CREATE TABLE IF NOT EXISTS workflow_reviews(candidate TEXT PRIMARY KEY REFERENCES workflow_candidates(id), body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS workflow_verifications(candidate TEXT NOT NULL REFERENCES workflow_candidates(id), gate TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(candidate,gate));
      CREATE TABLE IF NOT EXISTS workflow_events(seq INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, task TEXT, actor TEXT, body TEXT NOT NULL, observed INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS workflow_knowledge(id TEXT NOT NULL, version INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(id,version));
      CREATE TABLE IF NOT EXISTS workflow_runs(id TEXT PRIMARY KEY, candidate TEXT NOT NULL, gate TEXT NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS workflow_meta(id INTEGER PRIMARY KEY CHECK(id=1), stream TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS workflow_checklists(task TEXT PRIMARY KEY REFERENCES tasks(id), body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS workflow_owners(task TEXT PRIMARY KEY REFERENCES tasks(id), body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS workflow_limit_state(task TEXT PRIMARY KEY REFERENCES tasks(id), body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS workflow_turns(agent TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS workflow_part_plans(parent TEXT PRIMARY KEY REFERENCES tasks(id), body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS workflow_parts(parent TEXT NOT NULL REFERENCES tasks(id), part TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY(parent,part));
      CREATE TABLE IF NOT EXISTS workflow_part_tasks(task TEXT PRIMARY KEY REFERENCES tasks(id), parent TEXT NOT NULL, part TEXT NOT NULL, attempt INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS workflow_task_changes(task TEXT NOT NULL REFERENCES tasks(id), revision INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY(task,revision));
      CREATE TABLE IF NOT EXISTS workflow_mail(id INTEGER PRIMARY KEY CHECK(id=1), body TEXT NOT NULL);
    `;
    // Only a board that lacks something is written to: looking at one must not wait for its writers.
    if (!hasSchema(this.db, schema)) { this.db.exec(schema); this.control.transaction(() => keepMailCounts(this.db)); }
    if (!this.db.prepare('SELECT 1 FROM workflow_meta WHERE id=1').get()) this.db.prepare('INSERT OR IGNORE INTO workflow_meta VALUES(1,?)').run(randomUUID());
  }
  close() { if (this.ownedControl) this.control.close(); }
  event(type, task, actor, body = {}) {
    this.db.prepare('INSERT INTO workflow_events(type,task,actor,body,observed) VALUES(?,?,?,?,?)').run(type, task ?? null, actor ?? null, JSON.stringify(body), this.clock());
  }
  actor(actor, roles) {
    const cell = this.db.prepare("SELECT id,role FROM cells WHERE id=? AND status='ready'").get(id(actor));
    if (!cell || roles && !roles.includes(cell.role)) throw new Error('Actor lacks the required workflow role.');
    return cell;
  }
  /** `whilePaused`: also while the whole factory is paused; nobody can claim the task before it goes on. */
  createTask(input, { whilePaused = false } = {}) {
    const { taskId, projectId = 'swarm', branch = `codex/task-${contentDigest(taskId ?? '').slice(0,24)}`, problem, acceptance, baseline = 'initial', assignee, reviewerId, parentTask = null,
      dependencies = [], gates = [], template = { name: 'verified-task', revision: 1 }, context = {}, verificationPolicy = { mode:'objective' } } = input;
    const checklist = assignedChecklist(input.checklist), limits = taskLimits(input);
    id(taskId); id(projectId); this.actor(assignee, ['developer','coordinator']); this.actor(reviewerId, ['verifier']);
    if (assignee === reviewerId) throw new Error('Implementer and reviewer must be independent.');
    required(problem, 'problem'); required(acceptance, 'acceptance'); required(baseline, 'baseline');
    const definition = getWorkflowTemplate(template.name);
    if (template.revision !== definition.revision) throw new TypeError('Unsupported template revision.');
    const taskContext = template.name==='verified-task' ? {requirement:problem,acceptance,...context} : context;
    for(const field of definition.requiredContext)if(!taskContext?.[field])throw new TypeError(`Template context requires ${field}.`);
    if(!['objective','review-only'].includes(verificationPolicy.mode) || verificationPolicy.mode==='review-only' && (!verificationPolicy.reason || gates.length)
      || verificationPolicy.mode==='objective' && !gates.length)throw new TypeError('Declare objective gates, or an explicit review-only policy with its reason.');
    list(dependencies).forEach(id); if (new Set(dependencies).size !== dependencies.length || dependencies.includes(taskId)) throw new TypeError('Dependencies must be unique and acyclic.');
    this.checkGates(gates);
    const partInstructions = input.partInstructions ?? undefined;
    if (partInstructions !== undefined && (typeof partInstructions !== 'string' || !partInstructions.trim())) throw new TypeError('partInstructions is a text.');
    const partDefaults = partDefaultsInput(input.partDefaults);
    for (const member of Array.isArray(limits.releaseTo) ? limits.releaseTo : [])
      if (member === 'root' || !this.db.prepare("SELECT 1 FROM cells WHERE id=? AND status='ready' AND role IN ('developer','coordinator')").get(member)) throw new Error(`releaseTo names ${member}, who is not a ready builder or lead on this board.`);
    // A task without a checklist or limits keeps exactly the body (and so the identity) it always had.
    const body = JSON.parse(JSON.stringify({ taskId, projectId, branch, problem, acceptance, baseline, assignee, reviewerId, parentTask, dependencies, gates, template, context:taskContext, verificationPolicy, ...(checklist ? { checklist } : {}), ...limits,
      ...(partInstructions ? { partInstructions: partInstructions.trim() } : {}), ...(partDefaults ? { partDefaults } : {}) }));
    return this.control.transaction(() => {
      for (const dependency of dependencies) this.getTask(dependency);
      if (parentTask) {
        const parent=this.getTask(id(parentTask));
        if(!['ready','running','revision_required'].includes(parent.status))throw new Error('Add child work before submitting the integrated parent candidate.');
      }
      const old = this.db.prepare('SELECT body FROM workflow_tasks WHERE id=?').get(taskId);
      if (old && contentDigest(parse(old)) !== contentDigest(body)) throw new Error('Task identity has different immutable input.');
      this.control.createTask({ taskId, projectId, branch, specification: { problem, acceptance, baseline, workflow: body } }, { whilePaused });
      if (!old) {
        if (parentTask && this.#waitsFor(dependencies, parentTask)) throw new Error(`${taskId} cannot depend on ${parentTask}, directly or through other tasks: ${parentTask} itself waits for this part of its work, so neither could ever finish.`);
        this.db.prepare('INSERT INTO workflow_tasks(id,body) VALUES(?,?)').run(taskId, JSON.stringify(body));
        // The clock of a limited task starts now; one waiting for a dependency starts again once it can begin.
        if (hasLimits(body)) this.#saveLimitState(taskId, { since: this.clock(), idleTurns: 0, bestDone: 0 });
        this.event('assignment_available', taskId, assignee, { dependencies });
        // Splitting work into child tasks is progress on the parent.
        if (parentTask) this.#progressed(parentTask);
      }
      return this.getTask(taskId);
    });
  }
  /** Whether one of these tasks can only finish after `target`: a task waits for its dependencies and for its child tasks. */
  #waitsFor(taskIds, target) {
    if (!taskIds.length) return false;
    const tasks = this.db.prepare('SELECT body FROM workflow_tasks').all().map(parse), seen = new Set(), open = [...taskIds];
    while (open.length) {
      const next = open.pop(); if (next === target) return true;
      if (seen.has(next)) continue; seen.add(next);
      for (const task of tasks) if (task.taskId === next) open.push(...task.dependencies); else if (task.parentTask === next) open.push(task.taskId);
    }
    return false;
  }
  /** The board's own check of executable gates, also used for the gates of planned parts. */
  checkGates(gates) {
    list(gates).forEach(gate => {
      id(gate.id); required(gate.command, 'gate command'); list(gate.args).forEach(arg => { if (typeof arg !== 'string') throw new TypeError('Command arguments must be strings.'); });
      if (!['exit-code','node-tap','json-summary'].includes(gate.adapter)) throw new TypeError('Gate adapter must be exit-code, node-tap or json-summary. Use exit-code for assertion scripts; $node selects the runner Node binary.');
      if (!['development','publication','release','live'].includes(gate.scope)) throw new TypeError('Gate scope must be development, publication, release or live; choose the scope authorized by the task.');
      if (gate.timeoutMs !== undefined && (!Number.isSafeInteger(gate.timeoutMs) || gate.timeoutMs < 1)) throw new TypeError('Invalid optional verifier timeout.');
      if (gate.minimumTests !== undefined && (!Number.isSafeInteger(gate.minimumTests) || gate.minimumTests < 1)) throw new TypeError('minimumTests must be positive.');
      if(gate.writablePaths!==undefined)list(gate.writablePaths).forEach(path=>workspacePath(this.artifacts.directory,path));
    });
    if (new Set(gates.map(g => g.id)).size !== gates.length) throw new TypeError('Gate identifiers must be unique.');
  }
  candidate(candidateId) {
    const value = parse(this.db.prepare('SELECT body FROM workflow_candidates WHERE id=?').get(candidateId));
    if (!value) throw new Error('Candidate not found.');
    this.artifacts.get(value.manifestRef); for (const artifact of value.artifacts) this.artifacts.get(artifact.ref);
    if(value.source.kind==='workspace')verifyWorkspaceArtifacts(this.artifacts,value.source.snapshot);
    return value;
  }
  /** The task exactly as it was given out. `getTask` shows how it stands now: its text, its owner, the checklist's progress. */
  taskSpecification(taskId) {
    const body = parse(this.db.prepare('SELECT body FROM workflow_tasks WHERE id=?').get(id(taskId)));
    if (!body) throw new Error('Workflow task not found.');
    return body;
  }
  getTask(taskId) {
    const row = this.db.prepare('SELECT * FROM workflow_tasks WHERE id=?').get(id(taskId));
    if (!row) throw new Error('Workflow task not found.');
    const spec = parse(row), core = this.control.task(taskId);
    const candidate = row.current ? this.candidate(row.current) : null;
    const review = candidate && parse(this.db.prepare('SELECT body FROM workflow_reviews WHERE candidate=?').get(candidate.id));
    const waitingFor = spec.dependencies.filter(dependency => !NOT_WAITED_FOR.includes(this.control.task(dependency).status));
    let status = ({ ready: 'ready', running: 'running', review: review?.accepted ? 'verification' : 'review', verified: 'accepted', rejected: 'revision_required', delivered: 'delivered' })[core.status] ?? core.status;
    if (core.status === 'cancelled') status = 'cancelled'; else if (row.paused) status = 'paused'; else if (waitingFor.length) status = 'waiting_dependency';
    const progress = this.checklist(taskId, spec);
    // A task that was changed, or that a limit took from its owner: its text and who has it now, and each time a limit moved it.
    const change = this.#lastChange(taskId), now = asChanged(spec, change), verifications = candidate ? this.#results(candidate.id, now.gates) : [];
    const owner = parse(this.db.prepare('SELECT body FROM workflow_owners WHERE task=?').get(taskId));
    const limit = hasLimits(spec) ? this.#limitState(taskId, false) : null;
    // A task that is one attempt at a planned part, and a task split into planned parts (factory_plan_parts).
    const part = this.#partTask(taskId), plan = this.#hasPlan(taskId) ? this.#summary(taskId) : null;
    return { ...now, ...(change ? { revision: change.revision, ...(change.textRevision ? { textRevision: change.textRevision } : {}), ...(change.testsRevision ? { testsRevision: change.testsRevision } : {}), changedAt: change.at, changedBy: change.by } : {}),
      ...(owner ? { assignee: owner.assignee, reviewerId: owner.reviewerId, ...(owner.releases.length ? { releases: owner.releases } : {}) } : {}), ...(progress ? { checklist: progress } : {}),
      ...(part ? { part: { parentTask: part.parent, id: part.part, attempt: part.attempt, current: part.attempt === this.#latestAttempt(part.parent, part.part) } } : {}),
      ...(plan ? { parts: plan } : {}),
      ...(limit ? { limitState: { since: this.#since(limit), idleTurns: limit.idleTurns, ...(spec.maxTaskMinutes ? { dueAt: this.#since(limit) + spec.maxTaskMinutes * 60000 } : {}) } } : {}),
      status, coreStatus: core.status, candidate, review, verifications, waitingFor, paused: Boolean(row.paused),
      lease: core.status === 'running' ? { owner: core.owner, epoch: core.epoch, expires: core.expires, controlEpoch: core.control_epoch } : null };
  }
  /** The task's checklist as its owner last reported it ("3 of 5 done"), or null for a task without one. */
  checklist(taskId, spec = parse(this.db.prepare('SELECT body FROM workflow_tasks WHERE id=?').get(taskId))) {
    const reported = parse(this.db.prepare('SELECT body FROM workflow_checklists WHERE task=?').get(taskId));
    if (!reported && !spec?.checklist) return null;
    const items = reported?.items ?? spec.checklist.map(content => ({ content, status: 'pending' }));
    return { ...checklistSummary(items), ...(reported ? { updatedAt: reported.updatedAt } : {}) };
  }
  /** The owner reports the whole checklist; items given out with the task that it left out are kept. */
  reportProgress(taskId, actor, items, { supervisor = false } = {}) {
    return this.control.transaction(() => {
      const task = this.getTask(taskId);
      if (actor !== task.assignee && !supervisor) throw new Error(this.#notOwner(task, actor, `Only ${task.assignee}, who owns ${taskId}, reports its progress.`));
      if (['accepted','delivered'].includes(task.status)) throw new Error(`${taskId} is already accepted; its checklist is final.`);
      if (task.status === 'cancelled') throw new Error(`${taskId} was taken back: it is no longer to be done.`);
      const previous = parse(this.db.prepare('SELECT body FROM workflow_checklists WHERE task=?').get(taskId))?.items ?? [];
      const assigned = parse(this.db.prepare('SELECT body FROM workflow_tasks WHERE id=?').get(taskId)).checklist ?? [];
      const { items: next, kept } = updatedChecklist(assigned, previous, items);
      const body = { items: next, by: actor, updatedAt: this.clock() };
      this.db.prepare('INSERT INTO workflow_checklists VALUES(?,?) ON CONFLICT(task) DO UPDATE SET body=excluded.body').run(taskId, JSON.stringify(body));
      const summary = checklistSummary(next);
      // Progress for the no-progress limit: more items done than ever before, so ticking one item off and on again does not count.
      const limit = this.#limitState(taskId, false), best = limit ? limit.bestDone : checklistSummary(previous).done;
      if (summary.done > best) { if (limit) this.#saveLimitState(taskId, { ...limit, bestDone: summary.done }); this.#progressed(taskId); }
      this.event('checklist_updated', taskId, task.assignee, { done: summary.done, total: summary.total, summary: summary.summary });
      this.control.event('task_progress', taskId, { done: summary.done, total: summary.total });
      return { taskId, checklist: { ...summary, updatedAt: body.updatedAt }, ...(this.#unreadTexts(actor, taskId).length ? { changed: `The text of ${taskId} changed: read your messages before you go on.` } : {}), ...(kept.length ? { kept, note: 'Items given out with the task that you left out were kept with their last status; mark one cancelled instead of leaving it out.' } : {}) };
    });
  }
  listTasks() { return this.db.prepare('SELECT id FROM workflow_tasks ORDER BY id').all().map(row => this.getTask(row.id)); }
  active(taskId) {
    this.control.active(); const task = this.getTask(taskId);
    if (task.status === 'cancelled') throw new Error(`${taskId} was taken back: it is no longer to be done.`);
    // An attempt at a planned part that went to another builder says so, rather than only "paused".
    const moved = task.paused && task.releases?.at(-1)?.to === 'next-attempt' ? task.releases.at(-1) : null;
    if (moved) throw new Error(`${taskId} was taken from ${moved.from}: ${moved.reason}. Another builder tries this part now.`);
    if (task.paused || task.waitingFor.length) throw new Error('Task is paused or waiting for a dependency.');
    return task;
  }
  claim(taskId, actor, { ttlMs = 300000 } = {}) {
    return this.control.transaction(() => {
      const task = this.active(taskId); if (task.assignee !== actor) throw new Error(this.#notOwner(task, actor, 'Only the assigned implementer may claim work.'));
      const existing = parse(this.db.prepare('SELECT body FROM workflow_leases WHERE task=?').get(taskId));
      let lease;
      if (task.coreStatus === 'running' && existing?.cellId === actor && existing.epoch === task.lease.epoch && existing.expires === task.lease.expires && existing.expires > this.clock()
        && existing.controlEpoch === this.control.control().epoch) lease = this.control.renew(existing, ttlMs);
      else lease = this.control.claimTask(taskId, actor, ttlMs);
      this.db.prepare('INSERT INTO workflow_leases VALUES(?,?) ON CONFLICT(task) DO UPDATE SET body=excluded.body').run(taskId, JSON.stringify(lease));
      this.event('task_claimed', taskId, actor, { epoch: lease.epoch }); return this.getTask(taskId);
    });
  }
  submit(taskId, actor, { submissionId, source, artifacts, summary, resolvedFindings = [] }) {
    id(submissionId); required(summary, 'summary');
    if (source?.kind === 'workspace') {
      required(source.baseline, 'baseline'); verifyWorkspaceArtifacts(this.artifacts, source.snapshot);
      if (!artifacts?.some(artifact => artifact.kind === 'workspace-snapshot' && artifact.ref === source.snapshot)) throw new Error('Candidate must include its workspace manifest.');
    } else if (!source || typeof source.repository !== 'string' || !/^[a-f0-9]{40}$/.test(source.commit ?? '') || !/^[a-f0-9]{40}$/.test(source.tree ?? '') || !/^[a-f0-9]{40}$/.test(source.baseline ?? '')) throw new TypeError('Select an immutable workspace snapshot or Git source identity.');
    if (!list(artifacts).length) throw new TypeError('A candidate needs portable artifact bytes.');
    for (const artifact of artifacts) { required(artifact.name, 'artifact name'); required(artifact.kind, 'artifact kind'); this.artifacts.get(artifact.ref); }
    const contributions=this.listTasks().filter(child=>integrates(child,taskId)).map(child=>({taskId:child.taskId,candidateRef:child.candidate?.manifestRef??null}));
    const manifest = { schemaVersion: 1, taskId, submissionId, source, artifacts, summary, resolvedFindings: list(resolvedFindings).map(id), ...(contributions.length?{contributions}:{}) };
    const manifestRef = this.artifacts.putJSON(manifest).ref;
    const result = this.control.transaction(() => {
      const task = this.active(taskId); if (actor !== task.assignee) throw new Error(this.#notOwner(task, actor, 'Only the assigned implementer may submit.'));
      if (this.#madeForAnotherText(task, submissionId)) return { outdated: words.outdated(task) };
      const old = parse(this.db.prepare('SELECT body FROM workflow_candidates WHERE id=?').get(submissionId));
      if (old) { if (old.manifestRef !== manifestRef || old.taskId !== taskId) throw new Error('Submission identity conflicts.'); return old; }
      const children=this.listTasks().filter(child=>integrates(child,taskId));
      if(task.parts&&task.parts.status!=='done')throw new Error(`Integrate once every part is finished. Still open: ${task.parts.parts.filter(p=>!['done','dropped'].includes(p.status)).map(p=>`${p.id} (${p.words})`).join(', ')}.`);
      if(children.some(child=>!['accepted','delivered'].includes(child.status)))throw new Error('Integrate child work only after its independent acceptance; unfinished requirements remain open.');
      if(contentDigest(children.map(child=>({taskId:child.taskId,candidateRef:child.candidate?.manifestRef??null})))!==contentDigest(contributions))throw new Error('Child work changed during integration capture.');
      if (source.baseline !== task.baseline) throw new Error('Candidate baseline differs from the frozen task.');
      const lease = parse(this.db.prepare('SELECT body FROM workflow_leases WHERE task=?').get(taskId));
      if (!lease || lease.cellId !== actor) throw new Error('Claim the task before submission.');
      const previous = task.candidate;
      if (previous) {
        const priorReview = parse(this.db.prepare('SELECT body FROM workflow_reviews WHERE candidate=?').get(previous.id));
        const outstanding = (priorReview?.findings ?? []).map(finding => finding.id);
        if (outstanding.some(finding => !resolvedFindings.includes(finding))) throw new Error('Each previous finding needs an explicit disposition in resolvedFindings; reviewer independently checks the repair.');
        if (resolvedFindings.some(finding => !outstanding.includes(finding))) throw new Error('Unknown finding disposition.');
      } else if (resolvedFindings.length) throw new Error('Initial candidates cannot resolve nonexistent findings.');
      const round = this.db.prepare('SELECT COALESCE(max(round),0)+1 AS n FROM workflow_candidates WHERE task=?').get(taskId).n;
      // The checklist as it stood at hand-in, with the items still open, so the reviewer sees what is not done.
      const progress = this.checklist(taskId);
      const candidate = { ...manifest, id: submissionId, manifestRef, round, supersedes: previous?.id ?? null, specDigest: this.control.task(taskId).spec_digest, submittedAt: this.clock(), ...(task.textRevision ? { textRevision: task.textRevision } : {}),
        ...(progress ? { checklist: { summary: progress.summary, done: progress.done, total: progress.total, open: progress.open } } : {}) };
      this.db.prepare('INSERT INTO workflow_candidates VALUES(?,?,?,?)').run(submissionId, taskId, round, JSON.stringify(candidate));
      this.db.prepare('UPDATE workflow_tasks SET current=? WHERE id=?').run(submissionId, taskId);
      this.control.submit(lease, { artifactPath: this.artifacts.path(manifestRef) });
      this.event('candidate_submitted', taskId, task.reviewerId, { candidateId: submissionId, round, ...(progress ? { checklist: progress.summary, openItems: progress.open } : {}) });
      this.#progressed(taskId);
      return candidate;
    });
    // The refusal is on the board before it is thrown, so the same hand-in stays refused when it is sent once more.
    if (result.outdated) throw Object.assign(new Error(result.outdated), { code: 'TEXT_CHANGED' });
    return result;
  }
  review(candidateId, actor, { accepted, findings = [], rationale }) {
    if (typeof accepted !== 'boolean') throw new TypeError('Review verdict must be boolean.'); required(rationale, 'rationale');
    list(findings).forEach(finding => { id(finding.id); required(finding.description, 'finding description'); required(finding.requirement, 'finding requirement'); });
    if (new Set(findings.map(f => f.id)).size !== findings.length || accepted && findings.length) throw new Error('Accepted reviews cannot have unresolved findings.');
    return this.control.transaction(() => {
      const candidate = this.candidate(candidateId), task = this.active(candidate.taskId);
      this.actor(actor, ['verifier']); if (actor !== task.reviewerId || actor === task.assignee) throw new Error('Only the assigned independent reviewer may review.');
      if ((candidate.textRevision ?? 0) !== (task.textRevision ?? 0)) throw new Error(`The text of ${task.taskId} changed after this hand-in, so there is nothing to review here. A new hand-in follows.`);
      if (task.candidate?.id !== candidateId) throw new Error('Review targets a superseded candidate.');
      const body = { candidateId, reviewerId: actor, accepted, findings, rationale, specDigest: candidate.specDigest, manifestRef: candidate.manifestRef };
      const old = parse(this.db.prepare('SELECT body FROM workflow_reviews WHERE candidate=?').get(candidateId));
      if (old && contentDigest(old) !== contentDigest(body)) throw new Error('A frozen review cannot be replaced.');
      if (!old) {
        if (task.coreStatus !== 'review') throw new Error('Candidate is not awaiting review.');
        this.db.prepare('INSERT INTO workflow_reviews VALUES(?,?)').run(candidateId, JSON.stringify(body));
        this.event('review_recorded', task.taskId, task.assignee, { candidateId, accepted, findings: findings.map(f => f.id) });
      }
      this.settle(task.taskId); return this.getTask(task.taskId);
    });
  }
  /** Trusted verifier/supervisor only. Agent-facing transports must not expose this mutation. */
  recordVerification(candidateId, gateId, result) {
    return this.control.transaction(() => {
      const candidate = this.candidate(candidateId), task = this.active(candidate.taskId), gate = task.gates.find(g => g.id === gateId);
      if (!gate || task.candidate?.id !== candidateId) throw new Error('Unknown gate or superseded candidate.');
      if (!['passed','failed','unknown','cancelled','timed_out'].includes(result.outcome)
        || result.candidateRef !== candidate.manifestRef || result.gateDigest !== contentDigest(gate)
        || !result.environment || !result.diagnosticsRef || !result.runId) throw new TypeError('Verifier evidence must bind candidate, gate, environment, diagnostics and run.');
      this.artifacts.get(result.diagnosticsRef);
      if (result.outcome === 'passed') {
        const diagnostics = this.artifacts.getJSON(result.diagnosticsRef);
        if (typeof diagnostics.stdout !== 'string' || typeof diagnostics.stderr !== 'string'
          || interpretVerification(gate, diagnostics).outcome !== 'passed'
          || result.source?.dirty !== false
          || (candidate.source.kind === 'workspace'
            ? result.source?.kind !== 'workspace' || result.source.snapshot !== candidate.source.snapshot || result.sourceRef !== candidate.source.snapshot
            : result.source?.commit !== candidate.source.commit || result.source?.tree !== candidate.source.tree || !candidate.artifacts.some(artifact => artifact.kind === 'git-archive' && artifact.ref === result.sourceRef))
          || !['executable-runner','reused-executable-runner'].includes(result.provenance)) throw new Error('Passing verification contradicts its executable source or diagnostic evidence.');
      }
      const [old] = this.#results(candidateId, [gate]);
      const reconciling = old?.outcome === 'unknown' && result.outcome !== 'unknown' && old.runId === result.runId
        && contentDigest(old.environment) === contentDigest(result.environment);
      if (old && !reconciling && contentDigest(old) !== contentDigest(result)) throw new Error('Verifier result is immutable; submit another candidate for another attempt.');
      if (reconciling) {
        const previousRef = this.artifacts.putJSON(old).ref;
        this.db.prepare("UPDATE workflow_verifications SET body=? WHERE candidate=? AND json_extract(body,'$.gateDigest')=?").run(JSON.stringify(result),candidateId,result.gateDigest);
        this.event('verification_reconciled',task.taskId,task.assignee,{candidateId,gateId,runId:result.runId,previousRef,outcome:result.outcome});
      }
      if (!old) {
        // A changed test keeps the name of the one before it, and both results stay.
        const taken = this.db.prepare('SELECT 1 FROM workflow_verifications WHERE candidate=? AND gate=?').get(candidateId, gateId);
        this.db.prepare('INSERT INTO workflow_verifications VALUES(?,?,?)').run(candidateId, taken ? `${gateId}@${result.gateDigest}` : gateId, JSON.stringify(result));
        this.event('verification_recorded', task.taskId, task.assignee, { candidateId, gateId, outcome: result.outcome });
      }
      this.settle(task.taskId); return this.getTask(task.taskId);
    });
  }
  /** The results of these tests on a hand-in; a changed test has a result of its own. */
  #results(candidateId, gates) {
    const wanted = new Set(gates.map(contentDigest));
    return this.db.prepare('SELECT body FROM workflow_verifications WHERE candidate=? ORDER BY gate').all(candidateId).map(parse).filter(result => wanted.has(result.gateDigest));
  }
  settle(taskId, { whilePaused = false } = {}) {
    const task = this.getTask(taskId); if (task.coreStatus !== 'review') return;
    const failed = task.verifications.some(result => FAILED.includes(result.outcome));
    const accepted = task.review?.accepted && task.gates.every(gate => task.verifications.some(result => result.gateDigest === contentDigest(gate) && result.outcome === 'passed'));
    if (!task.review || !accepted && task.review.accepted && !failed) return;
    if (failed && task.review.accepted) {
      // Machine failure is distinct from the semantic review. Keep both original records.
      const core = this.control.task(taskId);
      this.db.prepare("UPDATE tasks SET status='rejected' WHERE id=? AND status='review'").run(taskId);
      this.control.event('verification_rejected', taskId, { candidateDigest: core.candidate.sha256 });
    } else {
      const receipt = this.artifacts.putJSON({ taskId, candidate: task.candidate.id, review: task.review, verifications: task.verifications });
      this.control.reviewTask(taskId, task.reviewerId, { accepted: Boolean(accepted), evidencePath: this.artifacts.path(receipt.ref) }, { whilePaused });
    }
    this.event(accepted ? 'candidate_accepted' : 'revision_required', taskId, task.assignee, { candidateId: task.candidate.id });
    if (!accepted && !task.assignee) this.#tell('root', this.#leadOf(task), task, words.cameBackToNobody(task));
    if (accepted) for (const dependent of this.listTasks().filter(t => t.dependencies.includes(taskId) && !t.waitingFor.length)) {
      this.event('dependency_ready', dependent.taskId, dependent.assignee, { dependency: taskId });
      this.#restartClock(dependent.taskId);
    }
    // A planned part wakes the parent's owner only once every part is finished (#planState), not part by part.
    if(accepted && task.parentTask && !task.part){const parent=this.getTask(task.parentTask);this.event('dependency_ready',parent.taskId,parent.assignee,{child:taskId,candidateRef:task.candidate.manifestRef});}
    if (task.part?.current) this.#partSettled(task, accepted);
  }
  revise(taskId, actor) {
    return this.control.transaction(() => {
      const task = this.active(taskId); if (actor !== task.assignee) throw new Error(this.#notOwner(task, actor, 'Only the implementer can start a revision.'));
      this.control.reviseTask(taskId, this.control.task(taskId).candidate?.sha256);
      this.event('assignment_available', taskId, actor, { previousCandidate: task.candidate.id }); return this.getTask(taskId);
    });
  }
  pauseTask(taskId, paused, actor = 'root') {
    if (typeof paused !== 'boolean') throw new TypeError('paused must be boolean.');
    this.actor(actor, ['coordinator']);
    return this.control.transaction(() => {
      const task = this.getTask(taskId);
      if (task.paused !== paused) {
        this.db.prepare('UPDATE workflow_tasks SET paused=? WHERE id=?').run(paused ? 1 : 0, taskId);
        // Revoke any outstanding implementer lease; a resumed worker must claim again.
        if (task.coreStatus === 'running') this.db.prepare('UPDATE tasks SET expires=0 WHERE id=?').run(taskId);
        this.event(paused ? 'interrupted' : 'resumed', taskId, task.assignee, {});
        // A resumed task gets its limits afresh: a new stretch of work starts the count again.
        if (!paused) this.#restartClock(taskId);
        // The parts of a planned task stop and go on with it.
        if (task.parts) this.#holdParts(taskId, paused);
      }
      return this.getTask(taskId);
    });
  }
  reviewPacket(candidateId) {
    const candidate = this.candidate(candidateId), task = this.getTask(candidate.taskId);
    const open = candidate.checklist?.open ?? [];
    const texts = task.parts ? this.#ledger(task.taskId).plan.texts ?? {} : {};
    // A task built in parts: the reviewer of the whole checks every part's point and test on the integrated result.
    const ledger = task.parts ? this.#ledger(task.taskId) : null;
    const parts = ledger ? ledger.ids().map(part => ledger.planned(part)).filter(planned => !planned.together && (ledger.part(planned.id).status !== 'dropped' || ledger.part(planned.id).output)).map(planned => {
      const current = task.parts.parts.find(item => item.id === planned.id);
      return { id: planned.id, title: planned.title, acceptance: planned.acceptance, test: planned.test, ...texts[planned.id], taskId: current?.taskId ?? null, candidateId: current?.candidateId ?? null };
    }) : null;
    return { problem: task.problem, acceptance: task.acceptance, baseline: task.baseline, gates: task.gates, candidate,
      contributions:candidate.contributions??[], ...(task.checklist ? { checklist: task.checklist } : {}), ...(parts ? { parts } : {}),
      instructions: 'Inspect frozen bytes against the original requirements. Return findings; do not silently repair the candidate.'
        + (parts ? ` This job was built in ${parts.length} parts: check each part's acceptance and run each part's test on this integrated result.` : '')
        + (candidate.checklist ? ` Checklist at hand-in: ${candidate.checklist.summary}.${open.length ? ` Still open: ${open.join('; ')}.` : ''}` : '') };
  }
  /**
   * One turn of `agentId` ended (any end: done, failed or stopped). For each task with `maxIdleTurns` that waits on
   * this agent, a turn in which the agent made no progress on any of its tasks counts; at the limit the task is released.
   * `turnId` makes a replayed report count once. Boards without limits write nothing.
   */
  recordTurn(agentId, { turnId } = {}) {
    id(agentId);
    if (turnId !== undefined && turnId !== null && (typeof turnId !== 'string' || !turnId || turnId.length > 200)) throw new TypeError('turnId is a short text that names the turn.');
    const none = { agentId, counted: [], released: [] };
    // A paused factory waits as a whole: no agent can make progress then, so its turns do not count.
    if (!this.#limitsInUse() || !this.db.prepare("SELECT 1 FROM cells WHERE id=? AND status='ready'").get(agentId) || this.control.control().status !== 'active') return none;
    return this.control.transaction(() => {
      const state = this.#turnState(agentId);
      if (turnId && state.recent.includes(turnId)) return { ...none, duplicate: true };
      this.#saveTurnState(agentId, { turns: state.turns + 1, progressed: false, recent: turnId ? [...state.recent, turnId].slice(-50) : state.recent, lastTurnAt: this.clock() });
      // Work on one task is not idleness on another: an agent that finishes its tasks one after the other is never stuck.
      if (state.progressed) return { ...none, progressed: true };
      const tasks = this.listTasks();
      const waiting = new Set(this.nextActions(agentId, tasks).filter(action => action.action !== 'review').map(action => action.taskId));
      const counted = [], released = [];
      for (const task of tasks) {
        if (task.assignee !== agentId || !task.maxIdleTurns || !waiting.has(task.taskId)) continue;
        const limit = this.#limitState(task.taskId), idleTurns = limit.idleTurns + 1;
        this.#saveLimitState(task.taskId, { ...limit, idleTurns });
        counted.push({ taskId: task.taskId, idleTurns });
        if (idleTurns >= task.maxIdleTurns) released.push(this.#release(task, 'no-progress',
          `${idleTurns} turn${idleTurns === 1 ? '' : 's'} of ${agentId} in a row without a hand-in, a new child task or a further checklist item done`));
      }
      return { agentId, counted, released };
    });
  }
  /**
   * `agentId` is broken, not idle: its model refused its thread for good (the cloud board sees a turn refused for an image
   * or for too much context), so no later turn of that thread can make progress. Each of its tasks with a stop rule
   * (`maxTaskMinutes` or `maxIdleTurns`) is released at once, rule `broken`, to where its releaseTo says, instead of
   * waiting out the limit. A hand-in waiting for review stays, as with the other rules. `reason` says why, in plain words.
   */
  releaseBroken(agentId, { reason } = {}) {
    id(agentId);
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 500) throw new TypeError('reason says in short words why the agent is broken.');
    const none = { agentId, released: [] };
    // A paused factory waits as a whole: nothing is released while it is paused.
    if (!this.#limitsInUse() || this.control.control().status !== 'active') return none;
    return this.control.transaction(() => {
      const released = [];
      for (const task of this.listTasks()) {
        if (task.assignee !== agentId || !hasLimits(task) || !['ready', 'running', 'revision_required'].includes(task.status)) continue;
        // While its parts are being worked on, a planned task waits for them: each part has its own owner and limits.
        if (task.parts?.status === 'working') continue;
        released.push(this.#release(task, 'broken', reason));
      }
      return { agentId, released };
    });
  }
  /**
   * Releases every task whose `maxTaskMinutes` passed without an accepted hand-in. Hosts call it now and then (the
   * cloud board every 30 seconds); it is cheap when nothing is due. A hand-in waiting for review is never released:
   * if it comes back rejected after the limit, the task is released then. `now` is for callers with their own clock.
   */
  enforceLimits({ now = this.clock() } = {}) {
    if (!Number.isSafeInteger(now)) throw new TypeError('now is a time in milliseconds.');
    const due = this.db.prepare('SELECT s.task, s.body AS state, w.body AS spec FROM workflow_limit_state s JOIN workflow_tasks w ON w.id=s.task').all()
      .filter(row => { const minutes = JSON.parse(row.spec).maxTaskMinutes; return minutes && this.#since(JSON.parse(row.state)) + minutes * 60000 <= now; });
    // A paused factory waits as a whole: nothing is released while it is paused.
    if (!due.length || this.control.control().status !== 'active') return { released: [] };
    return this.control.transaction(() => {
      const released = [];
      for (const { task: taskId } of due) {
        const task = this.getTask(taskId), limit = this.#limitState(taskId);
        if (!task.assignee || !['ready', 'running', 'revision_required'].includes(task.status) || this.#since(limit) + task.maxTaskMinutes * 60000 > now) continue;
        // While its parts are being worked on, a planned task waits for them: each part has its own limits and the plan its budget.
        if (task.parts?.status === 'working') continue;
        released.push(this.#release(task, 'time-limit', `no accepted hand-in ${minutesInWords(task.maxTaskMinutes)} after it was given to ${task.assignee}`, now));
      }
      return { released };
    });
  }
  /** Takes a task from its owner, records why, and gives it to the next owner its releaseTo names, or to the supervisor (paused). */
  #release(task, rule, reason, at = this.clock()) {
    const from = task.assignee, previous = parse(this.db.prepare('SELECT body FROM workflow_owners WHERE task=?').get(task.taskId));
    const releases = previous?.releases ?? [], original = parse(this.db.prepare('SELECT body FROM workflow_tasks WHERE id=?').get(task.taskId)).assignee;
    const tried = new Set([original, from, ...releases.flatMap(release => [release.from, release.to])]);
    // An attempt at a planned part is not handed on: its part gets a new attempt with another builder, or, with no tries left, waits for the supervisor.
    const target = task.part ? null : this.#releaseTarget(task, tried);
    const release = { at, rule, reason, from, to: target?.assignee ?? (task.part?.current && this.#triesLeft(task.part.parentTask, task.part.id) ? 'next-attempt' : 'supervisor') };
    // The old owner's claim ends at once: it can no longer renew it or hand in, and a new owner can claim.
    if (task.coreStatus === 'running') this.db.prepare('UPDATE tasks SET expires=0 WHERE id=?').run(task.taskId);
    const owner = target ?? { assignee: from, reviewerId: task.reviewerId };
    this.db.prepare('INSERT INTO workflow_owners VALUES(?,?) ON CONFLICT(task) DO UPDATE SET body=excluded.body')
      .run(task.taskId, JSON.stringify({ assignee: owner.assignee, reviewerId: owner.reviewerId, since: at, releases: [...releases, release] }));
    if (!target) this.db.prepare('UPDATE workflow_tasks SET paused=1 WHERE id=?').run(task.taskId);
    const limit = this.#limitState(task.taskId);
    this.#saveLimitState(task.taskId, { ...limit, since: at, idleTurns: 0 });
    this.event('task_released', task.taskId, from, release);
    if (target) this.event('assignment_available', task.taskId, target.assignee, { releasedFrom: from, rule, reason });
    if (!target && task.parts) this.#holdParts(task.taskId, true);
    if (task.part?.current) this.#partFailed(task, release);
    return { taskId: task.taskId, ...release };
  }
  /**
   * Changes a task that is already given out (factory_change_task; WORKFLOWS.md "Change a task"): its text, its tests,
   * who has it (null for nobody), or whether it is still to be done. The newest change counts, the earlier ones stay
   * readable (`taskHistory`), and everyone it concerns is told in the same step. A hand-in belongs to the text it was
   * made for: with a new text the claim ends and the hand-in no longer counts, and when the task has exactly that text
   * again, it counts again. New tests are for whatever is handed in, also before. A task that is done keeps its accepted work: with a new text, a
   * new task is made from it, and that one is returned. The same change once more changes nothing.
   */
  changeTask(taskId, input, actor, { supervisor = false, authorize = () => {} } = {}) {
    const change = changeInput(input), by = supervisor ? 'root' : actor;
    return this.control.transaction(() => {
      let task = this.getTask(taskId);
      this.#mayChange(task, change.assignee, by, authorize);
      if (task.part && !task.part.current) {
        const now = this.getTask(this.#attempts(task.part.parentTask).get(task.part.id).taskId);
        if (this.#whatChanges(now, change).length) throw new Error(`${taskId} was an earlier try at this part. ${now.taskId} is the one that counts now: change that one.`);
        return now;
      }
      const what = this.#whatChanges(task, change, Boolean(change.assignee));
      if (!what.length) return task;
      if (what.includes('tests')) {
        this.checkGates(change.gates);
        if (!change.gates.length && !change.reason) throw new Error(`Say in reason why ${taskId} needs no test: its review is the only check then.`);
      }
      if (what.includes('assignee') && change.assignee) this.#checkOwner(change.assignee);
      const done = ['verified', 'delivered'].includes(task.coreStatus);
      if (done && (!what.includes('text') || change.takenBack)) throw new Error(`${taskId} is done, and its accepted work stays. To have something different, give its new text: a new task is made from it.`);
      const ended = task.part && (done || ['planned', 'failed'].includes(this.#ledger(task.part.parentTask).part(task.part.id).status));
      if (ended && !what.includes('taken_back')) return this.#changeEndedPart(task, what, change, by);
      return done ? this.#makeFrom(task, change, by) : this.#change(task, what, change, by);
    });
  }
  /** A task as it was given out and every change since, oldest first: who changed what, when, and the text, tests and owner after it. */
  taskHistory(taskId) {
    const { problem, acceptance, gates, assignee, reviewerId } = this.taskSpecification(taskId);
    const given = this.db.prepare("SELECT observed FROM events WHERE type='task_created' AND subject=? ORDER BY seq LIMIT 1").get(taskId);
    return { taskId, changes: [{ revision: 0, at: given?.observed ?? null, by: null, what: ['given_out'], problem, acceptance, gates, assignee, reviewerId, takenBack: false },
      ...this.#changes(taskId).map(({ was, children, textRevision, testsRevision, verificationPolicy, ...change }) => ({ ...change, gates: change.gates ?? gates }))] };
  }
  /** Notes that `agentId` has read the new texts of its tasks, for a host whose inbox does not mark messages read. */
  newTextsRead(agentId) {
    const unread = this.#unreadTexts(id(agentId));
    if (unread.length) this.control.transaction(() => this.#markRead(agentId, unread));
  }
  #changes(taskId) { return this.db.prepare('SELECT revision,body FROM workflow_task_changes WHERE task=? ORDER BY revision').all(taskId).map(row => ({ revision: row.revision, ...parse(row) })); }
  #lastChange(taskId) {
    const row = this.db.prepare('SELECT revision,body FROM workflow_task_changes WHERE task=? ORDER BY revision DESC LIMIT 1').get(taskId);
    return row ? { revision: row.revision, ...parse(row) } : null;
  }
  /** The task as it was given out and as every change left it, oldest first. */
  #states(taskId) {
    const { problem, acceptance, gates, verificationPolicy, assignee } = this.taskSpecification(taskId);
    return [{ revision: 0, at: 0, textRevision: 0, testsRevision: 0, problem, acceptance, gates, verificationPolicy, assignee },
      ...this.#changes(taskId).map(change => ({ gates, verificationPolicy, testsRevision: 0, ...change }))];
  }
  #whatChanges(task, { problem = task.problem, acceptance = task.acceptance, gates = task.gates, assignee = task.assignee, takenBack = task.coreStatus === 'cancelled' }, given = false) {
    // A task a limit took waits for a decision under the name of whoever had it: giving it to that one again is one.
    const waits = given && assignee && task.paused && ['supervisor', 'next-attempt'].includes(task.releases?.at(-1)?.to);
    return [...(problem !== task.problem || acceptance !== task.acceptance ? ['text'] : []), ...(sameTests(gates, task.gates) ? [] : ['tests']), ...(assignee !== task.assignee || waits ? ['assignee'] : []),
      ...(takenBack !== (task.coreStatus === 'cancelled') ? [takenBack ? 'taken_back' : 'brought_back'] : [])];
  }
  /** The supervisor changes any task; a lead the child tasks of its own tasks and the tasks of its team, never the job it was given itself. */
  #mayChange(task, target, by, authorize) {
    if (by !== 'root') {
      this.actor(by);
      const holder = task.assignee ?? this.#lastChange(task.taskId)?.from;
      const owns = task.parentTask && this.getTask(task.parentTask).assignee === by;
      if (!owns && (holder === by || !this.#leads(by, holder))) throw new Error(`Only the lead of the team that has ${task.taskId}, or the supervisor, changes it. Tell your lead what should be different: factory_message {recipient:"lead", text}.`);
      if (target && !this.#leads(by, target)) throw new Error(`Give it only to your own team; ${target} is not in it.`);
    }
    for (const assignee of [task.assignee, target]) if (assignee) authorize({ assignee, reviewerId: assignee === task.assignee ? task.reviewerId : this.#reviewerFor(assignee, task.reviewerId) });
  }
  /** One change of a task that is not done: the new state is stored beside the old ones, the task moves, and its members are told. */
  #change(task, what, change, by, { withParent = false } = {}) {
    const { taskId, coreStatus } = task, { reason } = change, at = this.clock(), previous = this.#lastChange(taskId);
    const newText = what.includes('text'), newTests = what.includes('tests'), handedOn = what.includes('assignee'), gone = what.includes('taken_back'), back = what.includes('brought_back');
    const wasGone = coreStatus === 'cancelled', takenBack = gone || wasGone && !back, revision = (previous?.revision ?? 0) + 1;
    const parent = task.parentTask ? this.getTask(task.parentTask) : null;
    if (back && !withParent && parent?.coreStatus === 'cancelled') throw new Error(`${taskId} belongs to ${parent.taskId}, which was taken back too. Bring ${parent.taskId} back first.`);
    if (back && !withParent && parent && !TAKES_WORK.includes(parent.coreStatus)) throw new Error(`${parent.taskId} was already handed in without ${taskId}, so it cannot be brought back now.`);
    const now = { taskId, problem: change.problem ?? task.problem, acceptance: change.acceptance ?? task.acceptance, assignee: handedOn ? change.assignee : task.assignee, gates: change.gates ?? task.gates, newTests };
    const states = this.#states(taskId), { textRevision, testsRevision } = revisionsOf(now, states, revision);
    const stood = wasGone ? previous.was : coreStatus;
    // The hand-in that counts from now on, if this change decides which one or how it is checked.
    const handIn = newText ? this.#handInFor(taskId, textRevision) : newTests && ['review', 'rejected'].includes(stood) ? task.candidate : null;
    const review = parse(this.db.prepare('SELECT body FROM workflow_reviews WHERE candidate=?').get((newText ? handIn : task.candidate)?.id ?? null)), reviewed = review?.accepted;
    // Where the task stands while it is to be done: where its hand-in left it, else a new text starts it over. Whoever was
    // working on it claims it again, unless only its tests are new.
    const refused = review && (!reviewed || this.#results(handIn?.id ?? null, now.gates).some(result => FAILED.includes(result.outcome)));
    const stands = handIn ? refused ? 'rejected' : 'review' : newText || stood === 'running' && what.some(kind => kind !== 'tests') ? 'ready' : stood;
    const reviewerId = stands === 'review' && reviewed ? review.reviewerId : handedOn && now.assignee && stands !== 'review' ? this.#reviewerFor(now.assignee, task.reviewerId) : task.reviewerId;
    const children = gone ? this.listTasks().filter(child => child.parentTask === taskId && !NOT_WAITED_FOR.includes(child.coreStatus) && (!child.part || child.part.current)) : [];
    this.db.prepare('INSERT INTO workflow_task_changes VALUES(?,?,?)').run(taskId, revision, JSON.stringify({ at, by, ...(reason ? { reason } : {}), what, problem: now.problem, acceptance: now.acceptance, textRevision,
      ...(testsRevision || previous?.gates ? { gates: now.gates, verificationPolicy: newTests ? states.find(state => state.testsRevision === testsRevision)?.verificationPolicy ?? policyFor(now.gates, reason) : task.verificationPolicy, testsRevision } : {}),
      ...(newText && handIn ? { countsAgain: handIn.id } : {}), assignee: now.assignee, reviewerId, ...(handedOn ? { from: task.assignee } : {}), takenBack, ...(takenBack ? { was: stands, children: gone ? children.map(child => child.taskId) : previous.children } : {}) }));
    const target = takenBack ? 'cancelled' : stands;
    if (target !== coreStatus || handIn) this.control.placeTask(taskId, target, handIn ? { candidatePath: this.artifacts.path(handIn.manifestRef) } : {});
    if (newText) this.db.prepare('UPDATE workflow_tasks SET current=? WHERE id=?').run(handIn?.id ?? null, taskId);
    if (handedOn || reviewerId !== task.reviewerId) {
      this.db.prepare('INSERT INTO workflow_owners VALUES(?,?) ON CONFLICT(task) DO UPDATE SET body=excluded.body')
        .run(taskId, JSON.stringify({ assignee: now.assignee, reviewerId, since: at, releases: task.releases ?? [] }));
      if (handedOn && now.assignee && !(task.part && parent.paused)) this.db.prepare('UPDATE workflow_tasks SET paused=0 WHERE id=?').run(taskId);
    }
    if (!takenBack) this.#restartClock(taskId);
    if (task.part && !withParent) this.#changePartOf(task, { newText, newTests, gone, back, now, at });

    const inReview = coreStatus === 'review' && !task.review?.accepted && (newText || gone), again = (back || newText) && stands === 'review' && !reviewed && !takenBack;
    const concerned = [...new Set([task.assignee, now.assignee, ...(inReview ? [task.reviewerId] : []), ...(again ? [reviewerId] : [])])].filter(Boolean);
    // `ended`: what this member was doing on the task ended with the change.
    const ended = agent => agent === (inReview ? task.reviewerId : coreStatus === 'running' && stands !== 'running' || coreStatus === 'rejected' && stands === 'review' ? task.assignee : null);
    for (const agent of concerned.length ? concerned : [null]) this.event('task_changed', taskId, agent, { revision, what, by, ...(agent && ended(agent) ? { ended: true } : {}) });
    if (handedOn && now.assignee && !takenBack) this.event('assignment_available', taskId, now.assignee, { givenBy: by, from: task.assignee });
    this.#tellOfChange({ task, now, by, reason, what, stands, takenBack, revision, textRevision, handIn, reviewed, inReview, again, reviewerId, parent, withParent });

    for (const child of children) this.#change(child, ['taken_back'], { reason: `it belongs to ${taskId}` }, by, { withParent: true });
    if (back) for (const child of (previous.children ?? []).map(childId => this.getTask(childId))) if (child.coreStatus === 'cancelled') this.#change(child, ['brought_back'], {}, by, { withParent: true });
    if (back && task.parts) this.#advanceSafely(taskId);
    // With other tests or an earlier hand-in, everything the task needs may be there already.
    if (stands === 'review') this.settle(taskId, { whilePaused: true });
    return this.getTask(taskId);
  }
  /** The newest hand-in made for this text of the task. */
  #handInFor(taskId, textRevision) {
    return this.db.prepare('SELECT body FROM workflow_candidates WHERE task=? ORDER BY round DESC').all(taskId).map(parse).find(candidate => (candidate.textRevision ?? 0) === textRevision) ?? null;
  }
  /** Tells the members a change concerns, except whoever made it. While a task is taken back, its other changes wait with it. */
  #tellOfChange({ task, now, by, reason, what, stands, takenBack, revision, textRevision, handIn, reviewed, inReview, again, reviewerId, parent, withParent }) {
    const lead = [task.assignee, now.assignee].includes(this.#leadOf(task)) || withParent ? null : this.#leadOf(task);
    const tell = (recipient, text, extra) => this.#tell(by, recipient, task, text, extra);
    if (what.includes('taken_back')) {
      const waiting = this.listTasks().filter(other => other.dependencies.includes(task.taskId) && !NOT_WAITED_FOR.includes(other.coreStatus) && !(withParent && other.parentTask === task.parentTask));
      for (const other of waiting) {
        if (!other.waitingFor.length) { this.event('dependency_ready', other.taskId, other.assignee, { dependency: task.taskId, takenBack: true }); this.#restartClock(other.taskId); }
        tell(other.assignee, words.goesOnWithout(by, task, other.taskId));
      }
      if (parent && !withParent && !task.part) this.event('dependency_ready', parent.taskId, parent.assignee, { child: task.taskId, takenBack: true });
      tell(task.assignee, words.takenBack(by, task, reason));
      tell(lead, words.takenBackToLead(by, task, [...(parent ? [parent.taskId] : []), ...waiting.map(other => other.taskId)], reason));
    }
    const text = what.includes('text'), counts = { handIn, stands, reviewed };
    if (text && again) tell(reviewerId, words.reviewAgain(by, task, counts));
    if (inReview && !(text && again && reviewerId === task.reviewerId)) tell(task.reviewerId, words.nothingToReview(by, task, what));
    if (takenBack) return;
    // An owner who had another text must have read this one before a hand-in counts (#madeForAnotherText).
    const before = this.#textsGiven(now.assignee, task.taskId).findLast(given => given.revision < revision);
    const mark = before && before.textRevision !== textRevision ? { newTextOf: task.taskId, textRevision, revision } : {};
    const last = (text ? handIn : task.candidate)?.id;
    if (what.includes('brought_back')) {
      tell(now.assignee, words.broughtBack(by, task, now, reason), mark);
      tell(lead, words.broughtBack(by, task, now, reason));
    } else if (what.includes('assignee')) {
      if (task.assignee !== now.assignee) tell(task.assignee, words.handedOn(by, task, now, stands === 'review', reason));
      tell(now.assignee, words.yours(by, task, now, last, reason), mark);
      tell(lead, words.handedOnToLead(by, task, now, reason));
    } else if (!text) {
      tell(now.assignee, words.newTests(by, task, now, counts, reason));
      tell(lead, words.newTests(by, task, now, counts, reason));
    } else if (handIn) {
      tell(now.assignee, words.earlierText(by, task, now, counts, reason), mark);
      tell(lead, words.earlierTextToLead(by, task, now, counts, reason));
    } else {
      tell(now.assignee, words.newText(by, task, now, reason), mark);
      tell(lead, words.newTextToLead(by, task, now, reason));
    }
  }
  /** What a change of the current try at a planned part means for the plan: later tries keep the text and the tests, and the others go on without a part taken back. */
  #changePartOf(task, { newText, newTests, gone, back, now, at }) {
    const { parentTask, id: part } = task.part, ledger = this.#ledger(parentTask), state = ledger.part(part);
    if (newTests) ledger.updatePlan({ tests: { ...ledger.plan.tests, [part]: now.gates } });
    if (newText) ledger.updatePlan({ texts: { ...ledger.plan.texts, [part]: { problem: now.problem, acceptance: now.acceptance } } });
    if (gone) ledger.drop(part, { spent: state.status === 'running' ? { minutes: minutesBetween(state.startedAt, at) } : {}, at });
    if (back) {
      ledger.resume(part, { at });
      for (const other of ledger.parts()) if (other.status === 'dropped' && !this.#attempts(parentTask).has(other.id)) ledger.resume(other.id, { at });
    }
    if (gone || back) this.#advanceSafely(parentTask);
  }
  /** The last try at a planned part has ended: the part is done again, with the new text and by the builder it was given to. */
  #changeEndedPart(task, what, change, by) {
    const { parentTask, id: part } = task.part, ledger = this.#ledger(parentTask);
    if (what.includes('text')) ledger.updatePlan({ texts: { ...ledger.plan.texts, [part]: { problem: change.problem ?? task.problem, acceptance: change.acceptance ?? task.acceptance } } });
    if (what.includes('tests')) ledger.updatePlan({ tests: { ...ledger.plan.tests, [part]: change.gates } });
    if (change.assignee) ledger.updatePlan({ wanted: { ...ledger.plan.wanted, [part]: change.assignee } });
    if (ledger.part(part).status !== 'planned') this.redoPart(parentTask, part, by, { reason: change.reason ?? (what.includes('text') ? 'its text changed' : what.includes('tests') ? 'its tests changed' : `it was given to ${change.assignee}`), supervisor: by === 'root' });
    return this.getTask(this.#attempts(parentTask).get(part).taskId);
  }
  /** A new task made from one that is done, with the new text. The one already made with this text is returned while it is open. */
  #makeFrom(task, change, by) {
    const text = { problem: change.problem ?? task.problem, acceptance: change.acceptance ?? task.acceptance }, tasks = this.listTasks();
    const made = tasks.find(other => other.context?.madeFrom?.taskId === task.taskId && !NOT_WAITED_FOR.includes(other.coreStatus) && !this.#whatChanges(other, text).length);
    if (made) return made;
    const parent = task.parentTask ? this.getTask(task.parentTask) : null;
    if (parent && !TAKES_WORK.includes(parent.coreStatus)) throw new Error(`${task.taskId} is done, and ${parent.taskId}, which it belongs to, was already handed in, so nothing more can go into it now.`);
    const assignee = change.assignee === undefined ? task.assignee : change.assignee;
    if (!assignee) throw new Error(`Say who gets the new task made from ${task.taskId} (assignee).`);
    this.#checkOwner(assignee);
    const taken = new Set(tasks.map(other => other.taskId)), name = (task.context?.madeFrom ? task.taskId.replace(/-\d+$/, '') : task.taskId).slice(0, 110);
    let number = 2; while (taken.has(`${name}-${number}`)) number++;
    const { branch, ...given } = this.taskSpecification(task.taskId), { context } = asChanged(given, text);
    const { gates, verificationPolicy } = change.gates ? { gates: change.gates, verificationPolicy: policyFor(change.gates, change.reason) } : task;
    const next = this.createTask({ ...given, taskId: `${name}-${number}`, ...text, gates, verificationPolicy, assignee, reviewerId: this.#reviewerFor(assignee, task.reviewerId),
      context: { ...context, madeFrom: { taskId: task.taskId, candidateId: task.candidate.id } } }, { whilePaused: true });
    this.#tell(by, assignee, next, words.madeFrom(by, task, next));
    if (this.#leadOf(next) !== assignee) this.#tell(by, this.#leadOf(next), next, words.madeFromToLead(by, task, next));
    return next;
  }
  /** A message to one member about a task. Root sees every change on the board itself, and nobody is told what they did themselves. */
  #tell(by, recipient, task, text, extra = {}) {
    if (!recipient || recipient === by || recipient === 'root' || !this.db.prepare("SELECT 1 FROM cells WHERE id=? AND status='ready'").get(recipient)) return;
    // Numbered, so messages of one moment are read in the order they were sent.
    const { number } = this.db.prepare('SELECT COALESCE(max(rowid),0)+1 AS number FROM messages').get();
    this.control.sendMessage({ sender: by, messageId: `change-${String(number).padStart(12, '0')}`, recipient, payload: { text, kind: 'progress', audience: 'direct', taskId: task.taskId, ...extra } });
  }
  /** Who leads the work a task belongs to: the owner of its parent task, else the lead of the team that reviews it. */
  #leadOf(task) {
    return task.parentTask ? this.getTask(task.parentTask).assignee
      : this.db.prepare("SELECT p.id FROM cells c JOIN cells p ON p.id=c.parent_id WHERE c.id=? AND p.role='coordinator'").get(task.reviewerId)?.id ?? null;
  }
  /** The states of the task in which `agent` was given its text, oldest first: by a change, or when a limit moved it there. */
  #textsGiven(agent, taskId) {
    const states = this.#states(taskId), moved = (this.getTask(taskId).releases ?? []).filter(release => release.to === agent).map(({ at }) => states.findLast(state => state.at <= at));
    return states.filter(state => state.assignee === agent && !state.takenBack || moved.includes(state));
  }
  #unreadTexts(agent, taskId = null) {
    return this.db.prepare(`SELECT m.sender,m.message_id,json_extract(m.payload,'$.revision') AS revision FROM messages m LEFT JOIN message_reads r ON r.sender=m.sender AND r.message_id=m.message_id
      WHERE m.recipient=? AND r.read_at IS NULL AND json_extract(m.payload,'$.newTextOf')${taskId ? '=?' : ' IS NOT NULL'} ORDER BY m.rowid`).all(...[agent, ...(taskId ? [taskId] : [])]);
  }
  #markRead(agent, messages) {
    for (const message of messages) this.db.prepare('INSERT OR IGNORE INTO message_reads(sender,message_id,recipient,read_at) VALUES(?,?,?,?)').run(message.sender, message.message_id, agent, this.clock());
  }
  /**
   * A hand-in made for another text never counts for the one the task has now. It was made for the text it was sent for
   * before, else for the last one its maker has read. The refusal brings the text of now, so the next hand-in is made for it.
   */
  #madeForAnotherText(task, submissionId) {
    const { taskId, assignee, textRevision = 0 } = task;
    const sent = parse(this.db.prepare('SELECT body FROM workflow_candidates WHERE id=? AND task=?').get(submissionId, taskId));
    if (sent) return (sent.textRevision ?? 0) !== textRevision;
    const refused = this.db.prepare("SELECT json_extract(body,'$.madeFor') AS madeFor FROM workflow_events WHERE task=? AND type='hand_in_outdated' AND json_extract(body,'$.submissionId')=?").get(taskId, submissionId);
    if (refused) return refused.madeFor !== textRevision;
    const unread = this.#unreadTexts(assignee, taskId);
    if (!unread.length) return false;
    const madeFor = this.#textsGiven(assignee, taskId).findLast(given => given.revision < unread[0].revision)?.textRevision;
    if (madeFor === textRevision) return false;
    this.#markRead(assignee, unread);
    this.event('hand_in_outdated', taskId, assignee, { submissionId, madeFor });
    return true;
  }
  /**
   * Splits `parentTask` into small parts (factory_plan_parts; src/workflows/parts.mjs, WORKFLOWS.md "Plan large jobs in
   * parts"). Its owner or the supervisor calls it. The parts that can start get builders at once; the others follow as
   * the parts they build on are accepted. Giving the same plan again returns it as it stands.
   */
  planParts(input, actor, { supervisor = false, authorize = () => {} } = {}) {
    const parentTask = id(input?.parentTask);
    return this.control.transaction(() => {
      const parent = this.getTask(parentTask);
      if (!supervisor && actor !== parent.assignee) throw new Error(this.#notOwner(parent, actor, `Only ${parent.assignee}, who owns ${parentTask}, or the supervisor splits it into parts.`));
      if (parent.part) throw new Error(`${parentTask} is already one part of ${parent.part.parentTask}: build it as it is. If it is still too big, tell the owner of ${parent.part.parentTask}.`);
      const checked = partPlanInput(input, { checkGates: gates => this.checkGates(gates), partInstructions: parent.partInstructions, partDefaults: parent.partDefaults });
      const builders = checked.builders ?? this.db.prepare("SELECT id FROM cells WHERE parent_id=? AND role='developer' AND status='ready' ORDER BY id").all(this.#teamOf(parent.assignee)).map(row => row.id);
      if (!builders.length) throw new Error(`The team of ${parent.assignee} has no builder for the parts; name them in builders.`);
      for (const builder of builders) {
        this.#checkOwner(builder);
        if (!supervisor && !this.#leads(actor, builder)) throw new Error(`builders may name only your own team; ${builder} is not in it.`);
        authorize({ assignee: builder, reviewerId: this.#reviewerFor(builder, parent.reviewerId) });
      }
      const store = boardLedgerStore(this.db, parentTask), existed = Boolean(store.readPlan());
      if (!existed && !['ready','running','revision_required'].includes(parent.status)) throw new Error(`${parentTask} is ${parent.status}; plan its parts while its owner works on it.`);
      const body = { parentTask, builders, ...checked.options, budget: checked.budget, instructions: checked.instructions, verificationPolicy: checked.verificationPolicy, parts: checked.parts, state: { status: 'working' } };
      try { PartLedger.create(store, body, { clock: this.clock }); }
      catch (error) {
        if (!/another plan/.test(error.message)) throw error;
        throw new Error(`${parentTask} already has another plan. Read it with factory_plan_parts {action:"get", parentTask:"${parentTask}"}; to do one part again use {action:"redo", part, reason}.`);
      }
      if (!existed) {
        this.event('parts_planned', parentTask, null, { parts: checked.parts.map(part => part.id), builders });
        this.#progressed(parentTask);
        this.#advanceParts(parentTask);
      }
      return this.partPlan(parentTask);
    });
  }
  /** The plan of a task split into parts: each part with where it stands, its current attempt, and the budget. */
  partPlan(parentTask) {
    id(parentTask);
    if (!this.#hasPlan(parentTask)) throw new Error(`${parentTask} has no plan of parts.`);
    const plan = this.#ledger(parentTask).plan;
    return { ...this.#summary(parentTask), builders: plan.builders, options: { maxParallel: plan.maxParallel ?? plan.builders.length, maxAttempts: plan.maxAttempts, maxRejections: plan.maxRejections,
      ...(plan.partMinutes ? { partMinutes: plan.partMinutes } : {}), ...(plan.maxIdleTurns ? { maxIdleTurns: plan.maxIdleTurns } : {}), minPartMinutes: plan.minPartMinutes, finalCheck: plan.finalCheck } };
  }
  /**
   * One finished or failed part is done again, for a reason (for example the review of the whole found it wrong). The
   * parent's owner or the supervisor decides. The part gets a fresh set of tries; parts that built on it are checked
   * again if it comes out different.
   */
  redoPart(parentTask, part, actor, { reason, supervisor = false } = {}) {
    id(parentTask); required(reason, 'reason');
    return this.control.transaction(() => {
      const parent = this.getTask(parentTask);
      if (!parent.parts) throw new Error(`${parentTask} has no plan of parts.`);
      if (!supervisor && actor !== parent.assignee) throw new Error(this.#notOwner(parent, actor, `Only ${parent.assignee}, who owns ${parentTask}, or the supervisor has a part done again.`));
      if (!['ready','running','revision_required','paused'].includes(parent.status)) throw new Error(`${parentTask} is ${parent.status}; have a part done again before or after the review of the whole, not during it.`);
      const ledger = this.#ledger(parentTask), state = ledger.part(part), at = this.clock();
      if (!['done','needs-check','failed'].includes(state.status)) throw new Error(`Part ${part} is ${STATUS_WORDS[state.status]}; only a finished or failed part is done again.`);
      ledger.retry(part, { reason: `${supervisor ? 'the supervisor' : actor} asked for it: ${reason.trim()}`, at });
      ledger.updatePlan({ extraAttempts: { ...(ledger.plan.extraAttempts ?? {}), [part]: state.attempt } });
      this.event('part_redo', parentTask, null, { part, reason: reason.trim(), by: supervisor ? 'supervisor' : actor });
      this.#advanceParts(parentTask);
      return this.partPlan(parentTask);
    });
  }
  /** The supervisor changes the budget of a plan: { minutes, attempts }, each a whole number or null for no limit. */
  setPartBudget(parentTask, budget) {
    id(parentTask);
    if (!budget || typeof budget !== 'object' || Array.isArray(budget) || !Object.keys(budget).length || Object.keys(budget).some(key => !['minutes','attempts'].includes(key))
      || Object.values(budget).some(value => value !== null && (!Number.isSafeInteger(value) || value < 1))) throw new TypeError('budget is {minutes, attempts}: whole numbers, or null for no limit.');
    return this.control.transaction(() => {
      if (!this.#hasPlan(parentTask)) throw new Error(`${parentTask} has no plan of parts.`);
      const ledger = this.#ledger(parentTask), next = { ...ledger.plan.budget };
      for (const [key, value] of Object.entries(budget)) { if (value === null) delete next[key]; else next[key] = value; }
      ledger.updatePlan({ budget: next });
      this.event('parts_budget', parentTask, null, { budget: next });
      this.#advanceParts(parentTask);
      return this.partPlan(parentTask);
    });
  }
  #hasPlan(taskId) { return Boolean(this.db.prepare('SELECT 1 FROM workflow_part_plans WHERE parent=?').get(taskId)); }
  #ledger(parentTask) { return new PartLedger(boardLedgerStore(this.db, parentTask)); }
  #partTask(taskId) { return this.db.prepare('SELECT parent,part,attempt FROM workflow_part_tasks WHERE task=?').get(taskId) ?? null; }
  #latestAttempt(parentTask, part) { return this.db.prepare('SELECT max(attempt) AS n FROM workflow_part_tasks WHERE parent=? AND part=?').get(parentTask, part).n; }
  #summary(parentTask) { return planSummary(this.#ledger(parentTask), this.#attempts(parentTask)); }
  /** The latest attempt of each part: its task, who has it, and its hand-in. */
  #attempts(parentTask) {
    const latest = new Map(), accepted = new Set();
    for (const row of this.db.prepare('SELECT p.task,p.part,p.attempt,w.body,w.current,t.status,o.body AS owner FROM workflow_part_tasks p JOIN workflow_tasks w ON w.id=p.task JOIN tasks t ON t.id=p.task LEFT JOIN workflow_owners o ON o.task=p.task WHERE p.parent=? ORDER BY p.attempt').all(parentTask)) {
      // A new check that was taken back leaves the work accepted before it.
      if (row.status === 'cancelled' && accepted.has(row.part)) continue;
      if (['verified', 'delivered'].includes(row.status)) accepted.add(row.part);
      latest.set(row.part, { taskId: row.task, attempt: row.attempt, assignee: JSON.parse(row.owner ?? row.body).assignee, candidateId: row.current ?? null });
    }
    return latest;
  }
  #checkOwner(agent) {
    if (agent === 'root' || !this.db.prepare("SELECT 1 FROM cells WHERE id=? AND status='ready' AND role IN ('developer','coordinator')").get(agent)) throw new Error(`${agent} is not a ready builder or lead on this board.`);
  }
  /** A lead gives work to its own team, or to a lead directly below it, as with factory_assign. */
  #leads(lead, agent) {
    const cell = this.db.prepare('SELECT role,parent_id FROM cells WHERE id=?').get(agent);
    return Boolean(cell) && (cell.parent_id === lead || cell.role === 'coordinator' && agent === lead);
  }
  #teamOf(agent) { const cell = this.db.prepare('SELECT role,parent_id FROM cells WHERE id=?').get(agent); return cell?.role === 'coordinator' ? agent : cell?.parent_id ?? null; }
  /** The reviewer of a builder's part: its own team's one ready reviewer, as factory_assign picks it, or the parent's. */
  #reviewerFor(builder, fallback) {
    const reviewers = this.db.prepare("SELECT id FROM cells WHERE parent_id=? AND role='verifier' AND status='ready'").all(this.#teamOf(builder));
    return reviewers.length === 1 && reviewers[0].id !== builder ? reviewers[0].id : fallback;
  }
  #triesLeft(parentTask, part) {
    const ledger = this.#ledger(parentTask), plan = ledger.plan;
    return ledger.part(part).attempt < plan.maxAttempts + (plan.extraAttempts?.[part] ?? 0);
  }
  /** The builder this part was given to; else a ready one who has not tried it yet if there is one, and of those the one with the fewest open tasks. */
  #pickBuilder(parentTask, part, { builders, wanted }) {
    const isReady = agent => this.db.prepare("SELECT 1 FROM cells WHERE id=? AND status='ready' AND role IN ('developer','coordinator')").get(agent);
    if (wanted?.[part] && isReady(wanted[part])) return wanted[part];
    const ready = builders.filter(isReady);
    if (!ready.length) return null;
    const owner = row => JSON.parse(row.owner ?? row.body).assignee;
    const tried = new Set(this.db.prepare('SELECT w.body,o.body AS owner FROM workflow_part_tasks p JOIN workflow_tasks w ON w.id=p.task LEFT JOIN workflow_owners o ON o.task=p.task WHERE p.parent=? AND p.part=?').all(parentTask, part).map(owner));
    const open = new Map();
    for (const row of this.db.prepare("SELECT w.body,o.body AS owner FROM workflow_tasks w JOIN tasks t ON t.id=w.id LEFT JOIN workflow_owners o ON o.task=w.id WHERE w.paused=0 AND t.status NOT IN ('verified','delivered','cancelled')").all())
      open.set(owner(row), (open.get(owner(row)) ?? 0) + 1);
    const fresh = ready.filter(agent => !tried.has(agent)), pool = fresh.length ? fresh : ready;
    return pool.reduce((best, agent) => (open.get(agent) ?? 0) < (open.get(best) ?? 0) ? agent : best);
  }
  /** Gives the parts that can start now to builders, within the plan's places and budget, then updates the plan's status. */
  #advanceParts(parentTask) {
    const ledger = this.#ledger(parentTask), plan = ledger.plan, parent = this.getTask(parentTask);
    let short = null;
    if (!parent.paused && ['ready','running','revision_required'].includes(parent.status)) for (;;) {
      const states = ledger.parts(), next = ledger.ready()[0];
      const slots = (plan.maxParallel ?? plan.builders.length) - states.filter(state => state.status === 'running').length;
      if (slots <= 0 || !next) break;
      // With every part taken back there is nothing to put together.
      if (ledger.planned(next).together && ledger.planned(next).dependsOn.every(dep => ledger.part(dep).status === 'dropped')) { ledger.drop(next, { at: this.clock() }); continue; }
      const used = states.reduce((sum, state) => sum + state.attempt, 0);
      if (plan.budget.attempts && used >= plan.budget.attempts) { short = `all ${plan.budget.attempts} attempts of its budget are used`; break; }
      let minutes = plan.partMinutes ?? null;
      if (plan.budget.minutes) {
        const counts = ledger.counts();
        // A fair share: what is left after what the running parts hold, split between every part still to do.
        const waiting = counts.planned + counts['needs-check'];
        const share = ledgerShare(ledger, { minutes: plan.budget.minutes }, { slots: waiting, floor: { minutes: plan.minPartMinutes }, waiting });
        if (share.refused) { short = `its budget has ${share.left} of ${share.cap} minutes left, and a part needs at least ${plan.minPartMinutes}`; break; }
        minutes = Math.min(minutes ?? Infinity, Math.floor(share.share.minutes), MAX_TASK_MINUTES);
      }
      const builder = this.#pickBuilder(parentTask, next, plan);
      if (!builder) { short = 'none of its builders is ready on the board'; break; }
      this.#startPart(parent, ledger, next, builder, minutes);
    }
    this.#planState(parent, ledger, short);
  }
  /** Can never undo the review or release that ended another part: a part that cannot be given out shows on the plan. */
  #advanceSafely(parentTask) {
    try { this.control.transaction(() => this.#advanceParts(parentTask)); }
    catch (error) {
      try { this.control.transaction(() => this.#planState(this.getTask(parentTask), this.#ledger(parentTask), `a part could not be given out (${error.message})`)); }
      catch { /* The plan keeps its last status; the next event tries again. */ }
    }
  }
  /** One attempt at one part: a small child task of the parent, for one builder, with the part's limits. */
  #startPart(parent, ledger, part, builder, minutes) {
    const planned = ledger.planned(part), state = ledger.part(part), plan = ledger.plan, attempt = state.attempt + 1, gates = plan.tests?.[part] ?? planned.gates ?? [];
    const attempts = this.#attempts(parent.taskId), changed = plan.texts?.[part];
    const builtOn = planned.dependsOn.filter(dep => ledger.part(dep).output).map(dep => ({ id: dep, title: ledger.planned(dep).title, acceptance: plan.texts?.[dep]?.acceptance ?? ledger.planned(dep).acceptance, test: ledger.planned(dep).test, ...attempts.get(dep) }));
    const check = state.status === 'needs-check';
    const taskId = attemptTaskId(parent.taskId, part, attempt, contentDigest(parent.taskId));
    const problem = partProblem({ parent: parent.taskId, part: planned, plan, attempt, why: state.why, builtOn, together: builtOn, changed,
      previous: check ? attempts.get(part) : null, staleBecause: check ? state.staleBecause : null });
    this.createTask({ taskId, projectId: parent.projectId, baseline: parent.baseline, assignee: builder, reviewerId: this.#reviewerFor(builder, parent.reviewerId),
      problem, acceptance: changed?.acceptance ?? planned.acceptance, parentTask: parent.taskId, gates, verificationPolicy: gates.length ? { mode: 'objective' } : plan.verificationPolicy,
      checklist: partChecklist(planned), context: { plan: parent.taskId, part, attempt },
      ...(minutes ? { maxTaskMinutes: minutes } : {}), ...(plan.maxIdleTurns ? { maxIdleTurns: plan.maxIdleTurns } : {}) }, { whilePaused: true });
    this.db.prepare('INSERT INTO workflow_part_tasks VALUES(?,?,?,?)').run(taskId, parent.taskId, part, attempt);
    if (plan.wanted?.[part]) { const { [part]: _, ...wanted } = plan.wanted; ledger.updatePlan({ wanted }); }
    ledger.start(part, { inputs: ledger.inputsOf(part), reserve: minutes && plan.budget.minutes ? { minutes } : {}, at: this.clock(), note: check ? undefined : state.why ?? undefined });
    this.event('part_started', parent.taskId, null, { part, attempt, taskId, assignee: builder, ...(minutes ? { maxTaskMinutes: minutes } : {}) });
  }
  /** The current attempt at a part was reviewed: accepted, the part is finished; sent back too often, it is tried again. */
  #partSettled(task, accepted) {
    const { parentTask, id: part } = task.part, ledger = this.#ledger(parentTask), state = ledger.part(part), at = this.clock();
    if (state.status !== 'running') return;
    if (accepted) {
      const { stale } = ledger.finish(part, { output: candidateDigest(task.candidate), spent: { minutes: minutesBetween(state.startedAt, at) }, at });
      this.event('part_done', parentTask, null, { part, attempt: state.attempt, taskId: task.taskId, ...(stale.length ? { needsCheck: stale } : {}) });
      this.#advanceSafely(parentTask);
      return;
    }
    // A new text or another builder starts the count again.
    const rejections = this.db.prepare("SELECT count(*) AS n FROM workflow_events WHERE task=? AND type='revision_required' AND seq>(SELECT COALESCE(max(seq),0) FROM workflow_events WHERE task=? AND type='task_changed')").get(task.taskId, task.taskId).n;
    if (rejections >= ledger.plan.maxRejections) this.#release(this.getTask(task.taskId), 'rejected', `its reviewer sent it back ${rejections} time${rejections === 1 ? '' : 's'}`);
  }
  /** The current attempt at a part was taken from its builder: the part is tried again alone, or waits with no tries left. */
  #partFailed(task, release) {
    const { parentTask, id: part } = task.part, ledger = this.#ledger(parentTask), state = ledger.part(part);
    if (state.status !== 'running') return;
    ledger.fail(part, { reason: release.reason, spent: { minutes: minutesBetween(state.startedAt, release.at) }, at: release.at });
    if (release.to === 'next-attempt') {
      ledger.retry(part, { reason: release.reason, at: release.at });
      this.event('part_retry', parentTask, null, { part, attempt: state.attempt, taskId: task.taskId, reason: release.reason });
    } else this.event('part_failed', parentTask, null, { part, attempts: state.attempt, taskId: task.taskId, reason: release.reason });
    this.#advanceSafely(parentTask);
  }
  /** Where the plan stands: working, done (its owner is woken to integrate) or blocked (its owner is told why). */
  #planState(parent, ledger, short) {
    const old = ledger.plan.state ?? { status: 'working' }, states = ledger.parts();
    const failed = states.find(state => state.status === 'failed'), running = states.some(state => state.status === 'running');
    const next = ledger.complete() ? { status: 'done' }
      : failed ? { status: 'blocked', reason: `part ${failed.id} did not finish after ${failed.attempt} ${failed.attempt === 1 ? 'try' : 'tries'}: ${failed.why}` }
        : !running && short ? { status: 'blocked', reason: `no part can start: ${short}` } : { status: 'working' };
    if (old.status === next.status && old.reason === next.reason) return;
    ledger.updatePlan({ state: { ...next, at: this.clock() } });
    if (next.status === 'done') {
      this.event('dependency_ready', parent.taskId, parent.assignee, { parts: 'done', candidates: Object.fromEntries([...this.#attempts(parent.taskId)].filter(([part]) => ledger.part(part).output).map(([part, attempt]) => [part, attempt.candidateId])) });
      // Its owner's own work, putting the parts together, starts now: so does its clock.
      this.#restartClock(parent.taskId);
    } else if (next.status === 'blocked') {
      this.event('parts_blocked', parent.taskId, parent.assignee, { reason: next.reason });
      if (old.status !== 'blocked') this.#restartClock(parent.taskId);
    }
  }
  /** The attempts being worked on stop with their parent, and go on with it. */
  #holdParts(parentTask, paused) {
    const ledger = this.#ledger(parentTask), attempts = this.#attempts(parentTask);
    if (!paused) {
      for (const taskId of ledger.plan.held ?? []) {
        this.db.prepare('UPDATE workflow_tasks SET paused=0 WHERE id=?').run(taskId);
        this.event('resumed', taskId, this.getTask(taskId).assignee, { parentTask });
        this.#restartClock(taskId);
      }
      ledger.updatePlan({ held: [] });
      this.#advanceSafely(parentTask);
      return;
    }
    const held = [];
    for (const state of ledger.parts()) {
      const taskId = attempts.get(state.id)?.taskId;
      if (state.status !== 'running' || !taskId || this.db.prepare('SELECT paused FROM workflow_tasks WHERE id=?').get(taskId).paused) continue;
      if (this.control.task(taskId).status === 'running') this.db.prepare('UPDATE tasks SET expires=0 WHERE id=?').run(taskId);
      this.db.prepare('UPDATE workflow_tasks SET paused=1 WHERE id=?').run(taskId);
      this.event('interrupted', taskId, attempts.get(state.id).assignee, { parentTask });
      held.push(taskId);
    }
    ledger.updatePlan({ held: [...new Set([...(ledger.plan.held ?? []), ...held])] });
  }
  #releaseTarget(task, tried) {
    const rule = task.releaseTo ?? 'lead';
    if (rule === 'supervisor') return null;
    const usable = agent => agent !== 'root' && !tried.has(agent)
      && Boolean(this.db.prepare("SELECT 1 FROM cells WHERE id=? AND status='ready' AND role IN ('developer','coordinator')").get(agent));
    // 'lead': the owner's team lead. A lead's own task, or one its lead already had, goes to the supervisor.
    const next = rule === 'lead'
      ? [this.db.prepare("SELECT p.id FROM cells c JOIN cells p ON p.id=c.parent_id WHERE c.id=? AND p.role='coordinator'").get(task.assignee)?.id].find(agent => agent && usable(agent))
      : rule.find(usable);
    if (!next) return null;
    // The new owner's team reviews: its one ready reviewer, as factory_assign picks it, or the current reviewer.
    const cell = this.db.prepare('SELECT role,parent_id FROM cells WHERE id=?').get(next);
    const reviewers = this.db.prepare("SELECT id FROM cells WHERE parent_id=? AND role='verifier' AND status='ready'").all(cell.role === 'coordinator' ? next : cell.parent_id);
    return { assignee: next, reviewerId: reviewers.length === 1 ? reviewers[0].id : task.reviewerId };
  }
  #notOwner(task, actor, text) {
    const release = (task.releases ?? []).findLast(item => item.from === actor);
    const change = this.#changes(task.taskId).findLast(item => item.what.includes('assignee') && item.from === actor);
    if (change && !(release?.at > change.at)) return `${task.taskId} was taken from you by ${change.by === 'root' ? 'the supervisor' : change.by}${change.reason ? ` (${change.reason})` : ''}. ${task.assignee ?? 'Nobody'} has it now.`;
    if (!task.assignee) return `Nobody has ${task.taskId} now.`;
    if (release?.to === 'next-attempt') return `${task.taskId} was taken from you: ${release.reason}. Another builder tries this part now.`;
    return release ? `${task.taskId} was taken from you: ${release.reason}. It belongs to ${release.to === 'supervisor' ? 'the supervisor' : release.to} now.` : text;
  }
  /** When a task's clock started: given to its owner, able to start, resumed, or the whole factory resumed, whichever came last. */
  #since(limit) {
    const resumed = this.db.prepare("SELECT max(observed) AS at FROM events WHERE type='resumed' AND subject='root'").get().at ?? 0;
    return Math.max(limit.since, resumed);
  }
  #limitsInUse() { return Boolean(this.db.prepare('SELECT 1 FROM workflow_limit_state LIMIT 1').get()); }
  #limitState(taskId, create = true) {
    return parse(this.db.prepare('SELECT body FROM workflow_limit_state WHERE task=?').get(taskId)) ?? (create ? { since: this.clock(), idleTurns: 0, bestDone: 0 } : null);
  }
  #saveLimitState(taskId, state) {
    this.db.prepare('INSERT INTO workflow_limit_state VALUES(?,?) ON CONFLICT(task) DO UPDATE SET body=excluded.body').run(taskId, JSON.stringify(state));
  }
  #restartClock(taskId) {
    const limit = this.#limitState(taskId, false);
    if (limit) this.#saveLimitState(taskId, { ...limit, since: this.clock(), idleTurns: 0 });
  }
  #turnState(agentId) { return parse(this.db.prepare('SELECT body FROM workflow_turns WHERE agent=?').get(agentId)) ?? { turns: 0, progressed: false, recent: [] }; }
  #saveTurnState(agentId, state) {
    this.db.prepare('INSERT INTO workflow_turns VALUES(?,?) ON CONFLICT(agent) DO UPDATE SET body=excluded.body').run(agentId, JSON.stringify(state));
  }
  /** A hand-in, a new child task or a further checklist item done: the task's idle count starts again, and its owner's turn counts as working. */
  #progressed(taskId) {
    if (!this.#limitsInUse()) return;
    const limit = this.#limitState(taskId, false);
    if (limit?.idleTurns) this.#saveLimitState(taskId, { ...limit, idleTurns: 0 });
    const owner = this.getTask(taskId).assignee, state = owner && this.#turnState(owner);
    if (state && !state.progressed) this.#saveTurnState(owner, { ...state, progressed: true });
  }
  /** `tasks`: the board's task list when the caller has just read it, so it is not read a second time. */
  nextActions(actor, tasks = null) {
    this.actor(actor);
    tasks ??= this.listTasks();
    return tasks.flatMap(task => {
      if (task.paused || task.waitingFor.length) return [];
      if (task.assignee === actor && ['ready','running','revision_required'].includes(task.status)) {
        // A task split into child tasks waits for its team: nothing to do until every child is accepted, then integrate.
        // The same holds for a parent sent back: when the lead hands out more child work, it is woken once that is done.
        // A planned task waits for its parts; when they are stuck, its owner is told (and its own limits count again).
        if (task.parts && task.parts.status !== 'done')
          return task.parts.status === 'blocked' ? [{ taskId: task.taskId, action: 'parts_blocked', reason: task.parts.reason, candidateId: task.candidate?.id ?? null }] : [];
        const children = tasks.filter(child => integrates(child, task.taskId));
        const done = children.every(child => ['accepted','delivered'].includes(child.status));
        if (children.length && !done) return [];
        const action = task.status === 'revision_required' ? 'revise' : children.length ? 'integrate' : task.status === 'running' ? 'continue' : 'claim';
        return [{ taskId: task.taskId, action, candidateId: task.candidate?.id ?? null }];
      }
      if (task.reviewerId === actor && task.status === 'review') return [{ taskId: task.taskId, action: 'review', candidateId: task.candidate.id }];
      return [];
    });
  }
  events({ after = 0, limit = 100, taskId, actor, types } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new TypeError('Invalid event page limit.');
    const stream = this.db.prepare('SELECT stream FROM workflow_meta WHERE id=1').get().stream;
    const filter = contentDigest({taskId:taskId??null,actor:actor??null,types:types?[...types].sort():null});
    let position=0;
    if(after!==0){
      let cursor; try { if(typeof after!=='string'||!after.startsWith('wf1:'))throw new Error(); cursor=JSON.parse(Buffer.from(after.slice(4),'base64url').toString()); } catch { throw new TypeError('Use the opaque cursor returned for this workflow stream.'); }
      if(cursor.stream!==stream||cursor.filter!==filter||!Number.isSafeInteger(cursor.position)||cursor.position<0)throw new Error('Event cursor belongs to another stream, actor or filter.');
      position=cursor.position;
    }
    const through = this.db.prepare('SELECT COALESCE(max(seq),0) AS n FROM workflow_events').get().n;
    if(position>through)throw new Error('Event cursor is ahead of the durable stream.');
    const rows = this.db.prepare('SELECT * FROM workflow_events WHERE seq>? AND seq<=? ORDER BY seq LIMIT ?').all(position, through, limit);
    const sequence=rows.at(-1)?.seq??through;
    return { events: rows.filter(row => (!taskId || row.task === taskId) && (!actor || row.actor === actor) && (!types || types.includes(row.type))).map(row => ({ ...row, body: JSON.parse(row.body) })),
      cursor:'wf1:'+Buffer.from(JSON.stringify({stream,filter,position:sequence})).toString('base64url'), sequence, through, hasMore: Boolean(rows.length && rows.at(-1).seq < through) };
  }
  async *subscribe(options = {}) {
    let after = options.after ?? 0;
    while (!options.signal?.aborted) {
      const page = this.events({ ...options, after }); after = page.cursor;
      yield page;
      if (!page.hasMore) await new Promise(resolve => {
        const done = () => { clearTimeout(timer); options.signal?.removeEventListener('abort', done); resolve(); };
        const timer = setTimeout(done, options.intervalMs ?? 1000); options.signal?.addEventListener('abort', done, { once: true });
      });
    }
  }
  curateKnowledge({ id: knowledgeId, expectedVersion = 0, title, content, applicability, candidateId, sources }, actor) {
    id(knowledgeId); this.actor(actor, ['verifier','coordinator']); required(title, 'title'); required(content, 'content'); required(applicability, 'applicability');
    if (!list(sources).length || sources.some(source => !source.ref || !source.location)) throw new TypeError('Knowledge requires provenance with source locations.');
    return this.control.transaction(() => {
      const candidate = this.candidate(candidateId), task = this.getTask(candidate.taskId);
      if (task.candidate?.id !== candidateId || !['accepted','delivered'].includes(task.status)) throw new Error('Knowledge must originate from an accepted candidate.');
      for (const source of sources) { this.artifacts.get(source.ref); if (!candidate.artifacts.some(artifact => artifact.ref === source.ref)) throw new Error('Knowledge source is not part of the accepted candidate.'); }
      const version = this.db.prepare('SELECT COALESCE(max(version),0) AS n FROM workflow_knowledge WHERE id=?').get(knowledgeId).n;
      if (version !== expectedVersion) throw new Error('Knowledge version conflict.');
      const body = { id: knowledgeId, version: version + 1, title, content, applicability, candidateId, sources, curator: actor, verifiedAt: this.clock() };
      this.db.prepare('INSERT INTO workflow_knowledge VALUES(?,?,?)').run(knowledgeId, body.version, JSON.stringify(body));
      this.event('knowledge_curated', task.taskId, null, { id: knowledgeId, version: body.version }); return body;
    });
  }
  searchKnowledge(query, { limit = 8 } = {}) {
    required(query, 'query'); if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) throw new TypeError('Knowledge retrieval limit is 1–20.');
    const words = query.toLowerCase().split(/\s+/).filter(Boolean);
    return this.db.prepare('SELECT k.body FROM workflow_knowledge k JOIN (SELECT id,max(version) AS version FROM workflow_knowledge GROUP BY id) latest USING(id,version)').all().map(parse)
      .map(value => ({ value, score: words.filter(word => `${value.title} ${value.content} ${value.applicability}`.toLowerCase().includes(word)).length }))
      .filter(row => row.score).sort((a,b) => b.score - a.score || a.value.id.localeCompare(b.value.id)).slice(0,limit).map(row => row.value);
  }
}
