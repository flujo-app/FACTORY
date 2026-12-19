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
import { partPlanInput, partDefaultsInput, partProblem, partChecklist, boardLedgerStore, planSummary, candidateDigest, attemptTaskId } from './parts.mjs';

const parse = row => row ? JSON.parse(row.body) : null;
const required = (value, name) => { if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${name} is required.`); return value; };
const id = value => { if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value ?? '')) throw new TypeError('Invalid workflow identifier.'); return value; };
const list = value => { if (!Array.isArray(value)) throw new TypeError('Expected an array.'); return value; };
/** Minutes from start to end, to the hundredth: what an attempt at a planned part spent of its plan's budget. */
const minutesBetween = (start, end) => Math.max(0, Math.round(((end ?? start ?? 0) - (start ?? end ?? 0)) / 600) / 100);
/** A child task the parent integrates: an earlier attempt at a planned part that a later attempt replaced does not count. */
const integrates = (child, parentTask) => child.parentTask === parentTask && (!child.part || child.part.current);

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
    `;
    // Only a board that lacks something is written to: looking at one must not wait for its writers.
    if (!hasSchema(this.db, schema)) this.db.exec(schema);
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
  createTask(input) {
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
    if (partInstructions !== undefined && (typeof partInstructions !== 'string' || !partInstructions.trim() || partInstructions.length > 8000)) throw new TypeError('partInstructions is a text of at most 8000 characters.');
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
      this.control.createTask({ taskId, projectId, branch, specification: { problem, acceptance, baseline, workflow: body } });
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
  /** The task exactly as it was given out. `getTask` shows how it stands now: another owner, the checklist's progress. */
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
    const verifications = candidate ? this.db.prepare('SELECT body FROM workflow_verifications WHERE candidate=? ORDER BY gate').all(candidate.id).map(parse) : [];
    const waitingFor = spec.dependencies.filter(dependency => !['verified','delivered'].includes(this.control.task(dependency).status));
    let status = ({ ready: 'ready', running: 'running', review: review?.accepted ? 'verification' : 'review', verified: 'accepted', rejected: 'revision_required', delivered: 'delivered' })[core.status] ?? core.status;
    if (row.paused) status = 'paused'; else if (waitingFor.length) status = 'waiting_dependency';
    const progress = this.checklist(taskId, spec);
    // A task a limit took from its owner: who has it now, and each time it moved. Nothing changes for any other task.
    const owner = parse(this.db.prepare('SELECT body FROM workflow_owners WHERE task=?').get(taskId));
    const limit = hasLimits(spec) ? this.#limitState(taskId, false) : null;
    // A task that is one attempt at a planned part, and a task split into planned parts (factory_plan_parts).
    const part = this.#partTask(taskId), plan = this.#hasPlan(taskId) ? this.#summary(taskId) : null;
    return { ...spec, ...(owner ? { assignee: owner.assignee, reviewerId: owner.reviewerId, releases: owner.releases } : {}), ...(progress ? { checklist: progress } : {}),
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
      return { taskId, checklist: { ...summary, updatedAt: body.updatedAt }, ...(kept.length ? { kept, note: 'Items given out with the task that you left out were kept with their last status; mark one cancelled instead of leaving it out.' } : {}) };
    });
  }
  listTasks() { return this.db.prepare('SELECT id FROM workflow_tasks ORDER BY id').all().map(row => this.getTask(row.id)); }
  active(taskId) {
    this.control.active(); const task = this.getTask(taskId);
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
    return this.control.transaction(() => {
      const task = this.active(taskId); if (actor !== task.assignee) throw new Error(this.#notOwner(task, actor, 'Only the assigned implementer may submit.'));
      const old = parse(this.db.prepare('SELECT body FROM workflow_candidates WHERE id=?').get(submissionId));
      if (old) { if (old.manifestRef !== manifestRef || old.taskId !== taskId) throw new Error('Submission identity conflicts.'); return old; }
      const children=this.listTasks().filter(child=>integrates(child,taskId));
      if(task.parts&&task.parts.status!=='done')throw new Error(`Integrate once every part is finished. Still open: ${task.parts.parts.filter(p=>p.status!=='done').map(p=>`${p.id} (${p.words})`).join(', ')}.`);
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
      const candidate = { ...manifest, id: submissionId, manifestRef, round, supersedes: previous?.id ?? null, specDigest: this.control.task(taskId).spec_digest, submittedAt: this.clock(),
        ...(progress ? { checklist: { summary: progress.summary, done: progress.done, total: progress.total, open: progress.open } } : {}) };
      this.db.prepare('INSERT INTO workflow_candidates VALUES(?,?,?,?)').run(submissionId, taskId, round, JSON.stringify(candidate));
      this.db.prepare('UPDATE workflow_tasks SET current=? WHERE id=?').run(submissionId, taskId);
      this.control.submit(lease, { artifactPath: this.artifacts.path(manifestRef) });
      this.event('candidate_submitted', taskId, task.reviewerId, { candidateId: submissionId, round, ...(progress ? { checklist: progress.summary, openItems: progress.open } : {}) });
      this.#progressed(taskId);
      return candidate;
    });
  }
  review(candidateId, actor, { accepted, findings = [], rationale }) {
    if (typeof accepted !== 'boolean') throw new TypeError('Review verdict must be boolean.'); required(rationale, 'rationale');
    list(findings).forEach(finding => { id(finding.id); required(finding.description, 'finding description'); required(finding.requirement, 'finding requirement'); });
    if (new Set(findings.map(f => f.id)).size !== findings.length || accepted && findings.length) throw new Error('Accepted reviews cannot have unresolved findings.');
    return this.control.transaction(() => {
      const candidate = this.candidate(candidateId), task = this.active(candidate.taskId);
      this.actor(actor, ['verifier']); if (actor !== task.reviewerId || actor === task.assignee) throw new Error('Only the assigned independent reviewer may review.');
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
      const old = parse(this.db.prepare('SELECT body FROM workflow_verifications WHERE candidate=? AND gate=?').get(candidateId, gateId));
      const reconciling = old?.outcome === 'unknown' && result.outcome !== 'unknown' && old.runId === result.runId
        && contentDigest(old.environment) === contentDigest(result.environment);
      if (old && !reconciling && contentDigest(old) !== contentDigest(result)) throw new Error('Verifier result is immutable; submit another candidate for another attempt.');
      if (reconciling) {
        const previousRef = this.artifacts.putJSON(old).ref;
        this.db.prepare('UPDATE workflow_verifications SET body=? WHERE candidate=? AND gate=?').run(JSON.stringify(result),candidateId,gateId);
        this.event('verification_reconciled',task.taskId,task.assignee,{candidateId,gateId,runId:result.runId,previousRef,outcome:result.outcome});
      }
      if (!old) {
        this.db.prepare('INSERT INTO workflow_verifications VALUES(?,?,?)').run(candidateId, gateId, JSON.stringify(result));
        this.event('verification_recorded', task.taskId, task.assignee, { candidateId, gateId, outcome: result.outcome });
      }
      this.settle(task.taskId); return this.getTask(task.taskId);
    });
  }
  settle(taskId) {
    const task = this.getTask(taskId); if (task.coreStatus !== 'review') return;
    const failed = task.verifications.some(result => ['failed','cancelled','timed_out'].includes(result.outcome));
    const accepted = task.review?.accepted && task.gates.every(gate => task.verifications.some(result => result.gateDigest === contentDigest(gate) && result.outcome === 'passed'));
    if (!task.review || !accepted && task.review.accepted && !failed) return;
    if (failed && task.review.accepted) {
      // Machine failure is distinct from the semantic review. Keep both original records.
      const core = this.control.task(taskId);
      this.db.prepare("UPDATE tasks SET status='rejected' WHERE id=? AND status='review'").run(taskId);
      this.control.event('verification_rejected', taskId, { candidateDigest: core.candidate.sha256 });
    } else {
      const receipt = this.artifacts.putJSON({ taskId, candidate: task.candidate.id, review: task.review, verifications: task.verifications });
      this.control.reviewTask(taskId, task.reviewerId, { accepted: Boolean(accepted), evidencePath: this.artifacts.path(receipt.ref) });
    }
    this.event(accepted ? 'candidate_accepted' : 'revision_required', taskId, task.assignee, { candidateId: task.candidate.id });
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
    // A task built in parts: the reviewer of the whole checks every part's point and test on the integrated result.
    const ledger = task.parts ? this.#ledger(task.taskId) : null;
    const parts = ledger ? ledger.ids().map(part => ledger.planned(part)).filter(planned => !planned.together).map(planned => {
      const current = task.parts.parts.find(item => item.id === planned.id);
      return { id: planned.id, title: planned.title, acceptance: planned.acceptance, test: planned.test, taskId: current?.taskId ?? null, candidateId: current?.candidateId ?? null };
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
        if (!['ready', 'running', 'revision_required'].includes(task.status) || this.#since(limit) + task.maxTaskMinutes * 60000 > now) continue;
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
        const cell = this.db.prepare("SELECT role,parent_id FROM cells WHERE id=? AND status='ready'").get(builder);
        if (!cell || builder === 'root' || !['developer','coordinator'].includes(cell.role)) throw new Error(`${builder} is not a ready builder or lead on this board.`);
        // A lead gives parts to its own team, or to a lead directly below it, as with factory_assign.
        if (!supervisor && (cell.role === 'coordinator' ? builder : cell.parent_id) !== actor && !(cell.role === 'coordinator' && cell.parent_id === actor)) throw new Error(`builders may name only your own team; ${builder} is not in it.`);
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
    const latest = new Map();
    for (const row of this.db.prepare('SELECT p.task,p.part,p.attempt,w.body,w.current,o.body AS owner FROM workflow_part_tasks p JOIN workflow_tasks w ON w.id=p.task LEFT JOIN workflow_owners o ON o.task=p.task WHERE p.parent=? ORDER BY p.attempt').all(parentTask))
      latest.set(row.part, { taskId: row.task, attempt: row.attempt, assignee: JSON.parse(row.owner ?? row.body).assignee, candidateId: row.current ?? null });
    return latest;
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
  /** A ready builder who has not tried this part yet if there is one, and of those the one with the fewest open tasks. */
  #pickBuilder(parentTask, part, builders) {
    const ready = builders.filter(agent => this.db.prepare("SELECT 1 FROM cells WHERE id=? AND status='ready' AND role IN ('developer','coordinator')").get(agent));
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
      const builder = this.#pickBuilder(parentTask, next, plan.builders);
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
    const planned = ledger.planned(part), state = ledger.part(part), plan = ledger.plan, attempt = state.attempt + 1;
    const attempts = this.#attempts(parent.taskId);
    const builtOn = planned.dependsOn.map(dep => ({ id: dep, title: ledger.planned(dep).title, acceptance: ledger.planned(dep).acceptance, test: ledger.planned(dep).test, ...attempts.get(dep) }));
    const check = state.status === 'needs-check';
    const taskId = attemptTaskId(parent.taskId, part, attempt, contentDigest(parent.taskId));
    const problem = partProblem({ parent: parent.taskId, part: planned, plan, attempt, why: state.why, builtOn, together: builtOn,
      previous: check ? attempts.get(part) : null, staleBecause: check ? state.staleBecause : null });
    this.createTask({ taskId, projectId: parent.projectId, baseline: parent.baseline, assignee: builder, reviewerId: this.#reviewerFor(builder, parent.reviewerId),
      problem, acceptance: planned.acceptance, parentTask: parent.taskId, gates: planned.gates ?? [], verificationPolicy: planned.gates ? { mode: 'objective' } : plan.verificationPolicy,
      checklist: partChecklist(planned), context: { plan: parent.taskId, part, attempt },
      ...(minutes ? { maxTaskMinutes: minutes } : {}), ...(plan.maxIdleTurns ? { maxIdleTurns: plan.maxIdleTurns } : {}) });
    this.db.prepare('INSERT INTO workflow_part_tasks VALUES(?,?,?,?)').run(taskId, parent.taskId, part, attempt);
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
    const rejections = this.db.prepare("SELECT count(*) AS n FROM workflow_events WHERE task=? AND type='revision_required'").get(task.taskId).n;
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
      this.event('dependency_ready', parent.taskId, parent.assignee, { parts: 'done', candidates: Object.fromEntries([...this.#attempts(parent.taskId)].map(([part, attempt]) => [part, attempt.candidateId])) });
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
    const owner = this.getTask(taskId).assignee, state = this.#turnState(owner);
    if (!state.progressed) this.#saveTurnState(owner, { ...state, progressed: true });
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
