import { resolve, dirname } from 'node:path';
import { FactoryControl } from '../control.mjs';
import { FactoryArtifactStore, contentDigest } from './artifacts.mjs';
import { getWorkflowTemplate } from './templates.mjs';
import { interpretVerification } from './verifier.mjs';
import { randomUUID } from 'node:crypto';
import { verifyWorkspaceArtifacts, workspacePath } from './workspace.mjs';
import { assignedChecklist, checklistSummary, updatedChecklist } from './checklist.mjs';
import { hasLimits, minutesInWords, taskLimits } from './limits.mjs';

const parse = row => row ? JSON.parse(row.body) : null;
const required = (value, name) => { if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${name} is required.`); return value; };
const id = value => { if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value ?? '')) throw new TypeError('Invalid workflow identifier.'); return value; };
const list = value => { if (!Array.isArray(value)) throw new TypeError('Expected an array.'); return value; };

/** Durable workflow authority, backed by the same tasks, leases and delivery fences as FactoryControl. */
export class FactoryWorkflow {
  constructor(database, { control, artifactDirectory, clock = Date.now } = {}) {
    this.ownedControl = !control; this.control = control ?? new FactoryControl(database, { clock }); this.db = this.control.db;
    this.artifacts = new FactoryArtifactStore(artifactDirectory ?? resolve(dirname(database), 'workflow-artifacts'));
    this.clock = this.control.clock;
    this.db.exec(`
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
    `);
    this.db.prepare('INSERT OR IGNORE INTO workflow_meta VALUES(1,?)').run(randomUUID());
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
    list(gates).forEach(gate => {
      id(gate.id); required(gate.command, 'gate command'); list(gate.args).forEach(arg => { if (typeof arg !== 'string') throw new TypeError('Command arguments must be strings.'); });
      if (!['exit-code','node-tap','json-summary'].includes(gate.adapter)) throw new TypeError('Gate adapter must be exit-code, node-tap or json-summary. Use exit-code for assertion scripts; $node selects the runner Node binary.');
      if (!['development','publication','release','live'].includes(gate.scope)) throw new TypeError('Gate scope must be development, publication, release or live; choose the scope authorized by the task.');
      if (gate.timeoutMs !== undefined && (!Number.isSafeInteger(gate.timeoutMs) || gate.timeoutMs < 1)) throw new TypeError('Invalid optional verifier timeout.');
      if (gate.minimumTests !== undefined && (!Number.isSafeInteger(gate.minimumTests) || gate.minimumTests < 1)) throw new TypeError('minimumTests must be positive.');
      if(gate.writablePaths!==undefined)list(gate.writablePaths).forEach(path=>workspacePath(this.artifacts.directory,path));
    });
    if (new Set(gates.map(g => g.id)).size !== gates.length) throw new TypeError('Gate identifiers must be unique.');
    for (const member of Array.isArray(limits.releaseTo) ? limits.releaseTo : [])
      if (member === 'root' || !this.db.prepare("SELECT 1 FROM cells WHERE id=? AND status='ready' AND role IN ('developer','coordinator')").get(member)) throw new Error(`releaseTo names ${member}, who is not a ready builder or lead on this board.`);
    // A task without a checklist or limits keeps exactly the body (and so the identity) it always had.
    const body = JSON.parse(JSON.stringify({ taskId, projectId, branch, problem, acceptance, baseline, assignee, reviewerId, parentTask, dependencies, gates, template, context:taskContext, verificationPolicy, ...(checklist ? { checklist } : {}), ...limits }));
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
  candidate(candidateId) {
    const value = parse(this.db.prepare('SELECT body FROM workflow_candidates WHERE id=?').get(candidateId));
    if (!value) throw new Error('Candidate not found.');
    this.artifacts.get(value.manifestRef); for (const artifact of value.artifacts) this.artifacts.get(artifact.ref);
    if(value.source.kind==='workspace')verifyWorkspaceArtifacts(this.artifacts,value.source.snapshot);
    return value;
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
    return { ...spec, ...(owner ? { assignee: owner.assignee, reviewerId: owner.reviewerId, releases: owner.releases } : {}), ...(progress ? { checklist: progress } : {}),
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
    const contributions=this.listTasks().filter(child=>child.parentTask===taskId).map(child=>({taskId:child.taskId,candidateRef:child.candidate?.manifestRef??null}));
    const manifest = { schemaVersion: 1, taskId, submissionId, source, artifacts, summary, resolvedFindings: list(resolvedFindings).map(id), ...(contributions.length?{contributions}:{}) };
    const manifestRef = this.artifacts.putJSON(manifest).ref;
    return this.control.transaction(() => {
      const task = this.active(taskId); if (actor !== task.assignee) throw new Error(this.#notOwner(task, actor, 'Only the assigned implementer may submit.'));
      const old = parse(this.db.prepare('SELECT body FROM workflow_candidates WHERE id=?').get(submissionId));
      if (old) { if (old.manifestRef !== manifestRef || old.taskId !== taskId) throw new Error('Submission identity conflicts.'); return old; }
      const children=this.listTasks().filter(child=>child.parentTask===taskId);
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
    if(accepted && task.parentTask){const parent=this.getTask(task.parentTask);this.event('dependency_ready',parent.taskId,parent.assignee,{child:taskId,candidateRef:task.candidate.manifestRef});}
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
      }
      return this.getTask(taskId);
    });
  }
  reviewPacket(candidateId) {
    const candidate = this.candidate(candidateId), task = this.getTask(candidate.taskId);
    const open = candidate.checklist?.open ?? [];
    return { problem: task.problem, acceptance: task.acceptance, baseline: task.baseline, gates: task.gates, candidate,
      contributions:candidate.contributions??[], ...(task.checklist ? { checklist: task.checklist } : {}),
      instructions: 'Inspect frozen bytes against the original requirements. Return findings; do not silently repair the candidate.'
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
    const target = this.#releaseTarget(task, tried);
    const release = { at, rule, reason, from, to: target?.assignee ?? 'supervisor' };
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
    return { taskId: task.taskId, ...release };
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
        const children = tasks.filter(child => child.parentTask === task.taskId);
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
