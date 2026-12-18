import { isAbsolute, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { FactoryControl, FactoryError, digest } from './control.mjs';
import { FactorySwarmEngine, completedEffect, conversationEffectKey, requireOutputFolder } from './swarm-engine.mjs';
import { observeLocalCellRetirement, observeProvisionedCellRetirement,
  observeManagedRetirementReconciliation, consumeManagedRetirementReconciliation } from './provider-retirement.mjs';
import { SpendingLedger } from './spending.mjs';

const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const APP = /^[a-z][a-z0-9-]{2,62}$/;
const CONVERSATION = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MANAGED_FLEET = Symbol('managed-fleet');

/** Stable paid-ledger identity for one managed worker in one FACTORY database. */
export function managedFleetReservationId(database, app) {
  if (typeof database !== 'string' || !isAbsolute(database)
    || typeof app !== 'string' || !APP.test(app))
    throw new TypeError('An absolute FACTORY database and managed app are required');
  return `managed-${digest({ database: resolve(database), app }).slice(0, 48)}`;
}

function validatePlan(plan) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)
    || typeof plan.mission !== 'string' || !plan.mission.trim()
    || !Number.isSafeInteger(plan.budgetCents) || plan.budgetCents < 0
    || !Array.isArray(plan.workers) || plan.workers.length < 1
    || typeof plan.projectId !== 'string' || !ID.test(plan.projectId)
    || typeof plan.baseline !== 'string' || !plan.baseline.trim()) {
    throw new TypeError('A mission, budget, project, baseline and worker plan are required');
  }
  const workers = new Map(), apps = new Set(), conversations = new Set(),
    conversationBindings = new Set(), outputPaths = new Set();
  for (const worker of plan.workers) {
    if (!worker || !ID.test(worker.id ?? '') || !APP.test(worker.app ?? '')
      || workers.has(worker.id) || apps.has(worker.app)
      || !Number.isSafeInteger(worker.budgetCents) || worker.budgetCents < 0
      || typeof worker.purpose !== 'string' || !worker.purpose.trim()
      || !worker.provisionInput || typeof worker.provisionInput !== 'object'
      || worker.provisionInput.app !== worker.app || !Array.isArray(worker.conversations)) {
      throw new TypeError('Worker identities, allocations and provision inputs must be exact');
    }
    workers.set(worker.id, worker); apps.add(worker.app);
    for (const job of worker.conversations) {
      const outputIdentity = typeof job?.outputPath === 'string' && isAbsolute(job.outputPath)
        ? (process.platform === 'win32' ? resolve(job.outputPath).toLowerCase() : resolve(job.outputPath)) : null;
      if (!job || !ID.test(job.id ?? '') || conversations.has(job.id)
        || !job.input || typeof job.input !== 'object' || !CONVERSATION.test(job.input.conversationId ?? '')
        || !outputIdentity || outputPaths.has(outputIdentity)
        || conversationBindings.has(`${worker.app}\0${job.input?.conversationId}`)) {
        throw new TypeError('Conversation jobs need distinct IDs, worker bindings and private output paths');
      }
      conversations.add(job.id); outputPaths.add(outputIdentity);
      conversationBindings.add(`${worker.app}\0${job.input.conversationId}`);
    }
  }
  const depth = new Map(), visiting = new Set();
  const visit = worker => {
    if (depth.has(worker.id)) return depth.get(worker.id);
    if (visiting.has(worker.id)) throw new TypeError('Worker plan contains a cycle');
    visiting.add(worker.id);
    const parentId = worker.parentId ?? 'root';
    const parent = parentId === 'root' ? null : workers.get(parentId);
    if (parentId !== 'root' && !parent) throw new TypeError('Worker parent is absent');
    const level = parent ? visit(parent) + 1 : 1;
    visiting.delete(worker.id); depth.set(worker.id, level);
    return level;
  };
  for (const worker of plan.workers) visit(worker);
  for (const [parentId, allocation] of [['root', plan.budgetCents],
    ...plan.workers.map(worker => [worker.id, worker.budgetCents])]) {
    const total = plan.workers.filter(worker => (worker.parentId ?? 'root') === parentId)
      .reduce((sum, worker) => sum + BigInt(worker.budgetCents), 0n);
    if (total > BigInt(allocation)) throw new TypeError('Child allocations exceed parent budget');
  }
  return { workers, depth };
}

/** The exact identity of a task as it is now, for closing it. */
function closureOf(control, taskId) {
  const task = control.task(taskId);
  return { closureId: `complete-${taskId}`, expectedAttempt: task.epoch, expectedOwner: task.owner, expectedStatus: task.status,
    expectedTaskControlEpoch: task.control_epoch, expectedFactoryEpoch: control.control().epoch };
}

/**
 * Whether the attempt a task is on now already succeeded at `effect`, but its run was cut off (a pause, a crash) before it
 * closed the task. Such a task is closed on that success. Claiming it again would start a new attempt, which can neither
 * repeat the outside work nor close on an earlier attempt's. While another run still holds the task, that run closes it.
 */
function cutOff(control, taskId, effect) {
  const task = control.task(taskId);
  return effect !== null && task.status === 'running' && effect.owner_epoch === task.epoch
    && !(task.control_epoch === control.control().epoch && task.expires > control.clock());
}

async function boundedMap(values, concurrency, operation) {
  const results = new Array(values.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(values.length, concurrency) }, async () => {
    while (next < values.length) {
      const index = next++;
      results[index] = await operation(values[index]);
    }
  }));
  return results;
}

/** FACTORY fleet planning over one controller, without a second worker registry. */
export class FactoryLocalFleet {
  constructor(database, adapter, { leaseTtlMs = 600000, renewEveryMs = 60000,
    [MANAGED_FLEET]: managedFleet = false } = {}) {
    if (adapter?.capabilities?.adapter !== (managedFleet ? 'managed-cloud' : 'flujo-workspace')) {
      throw new TypeError(managedFleet
        ? 'FactoryManagedFleet requires the managed FLUJO-CLOUD adapter'
        : 'FactoryLocalFleet requires the local FLUJO workspace adapter');
    }
    if (!Number.isSafeInteger(leaseTtlMs) || leaseTtlMs < 2
      || !Number.isSafeInteger(renewEveryMs) || renewEveryMs < 1 || renewEveryMs >= leaseTtlMs / 2) {
      throw new TypeError('Lease renewal interval must be positive and less than half the lease TTL');
    }
    this.database = resolve(database);
    this.engine = new FactorySwarmEngine(this.database, adapter);
    this.activeConversations = new Map();
    this.activeLaunches = new Map();
    this.scheduledConversations = new Set();
    this.activeRuns = 0;
    this.retiring = false;
    this.workerSlots = { limit: 0, active: 0, waiters: [] };
    this.conversationSlots = { limit: 0, active: 0, waiters: [] };
    this.leaseTtlMs = leaseTtlMs;
    this.renewEveryMs = renewEveryMs;
  }

  #control(operation) {
    const control = new FactoryControl(this.database);
    try { return operation(control); } finally { control.close(); }
  }

  #acquire(slot) {
    const release = () => {
      const next = slot.waiters.shift();
      if (next) next(release);
      else slot.active--;
    };
    if (slot.active < slot.limit) {
      slot.active++;
      return Promise.resolve(release);
    }
    return new Promise(resolve => slot.waiters.push(resolve));
  }

  #launchShared(worker) {
    const existing = this.activeLaunches.get(worker.id);
    if (existing) return existing;
    const promise = (async () => {
      const release = await this.#acquire(this.workerSlots);
      try { return await this.#launch(worker); } finally { release(); }
    })();
    this.activeLaunches.set(worker.id, promise);
    void promise.finally(() => {
      if (this.activeLaunches.get(worker.id) === promise) this.activeLaunches.delete(worker.id);
    });
    return promise;
  }

  async #runConversationShared(worker, job) {
    if (this.scheduledConversations.has(job.id))
      return { conversationId: job.input.conversationId, status: 'running', shared: true };
    this.scheduledConversations.add(job.id);
    try {
      const release = await this.#acquire(this.conversationSlots);
      try { return await this.#runConversation(worker, job); } finally { release(); }
    } finally { this.scheduledConversations.delete(job.id); }
  }

  async #withLeaseRenewal(lease, operation) {
    let renewalError = null;
    const timer = setInterval(() => {
      try { Object.assign(lease, this.#control(control => control.renew(lease, this.leaseTtlMs))); }
      catch (error) { renewalError = error; clearInterval(timer); }
    }, this.renewEveryMs);
    timer.unref?.();
    try {
      const result = await operation(() => { if (renewalError) throw renewalError; });
      if (renewalError) throw renewalError;
      return result;
    } finally { clearInterval(timer); }
  }

  prepare(plan) {
    validatePlan(plan);
    return this.#control(control => {
      control.initialize({ mission: plan.mission, budgetCents: plan.budgetCents, growthMode: 'budget-only' });
      for (const worker of plan.workers) {
        control.createTask({ taskId: `launch-${worker.id}`, projectId: plan.projectId,
          branch: `codex/launch-${worker.id}`, specification: { taskType: 'operation',
            problem: `Provision ${worker.id}`, baseline: plan.baseline,
            acceptance: { scope: 'recorded-controller-operation-receipts-only' },
            operation: { kind: 'provision', cellId: worker.id, app: worker.app },
            parentId: worker.parentId ?? 'root', allocationCents: worker.budgetCents,
            purpose: worker.purpose,
            ...(worker.paidCeilingCents === undefined ? {} : { paidCeilingCents: worker.paidCeilingCents }),
            provisionInputDigest: digest(worker.provisionInput) } });
        for (const job of worker.conversations) {
          control.createTask({ taskId: `run-${job.id}`, projectId: plan.projectId,
            branch: `codex/run-${job.id}`, specification: { taskType: 'conversation',
              problem: `Run ${job.id}`, baseline: plan.baseline,
              acceptance: { scope: 'recorded-controller-conversation-receipt-only' },
              operation: { kind: 'flow_call', cellId: worker.id, app: worker.app,
                conversationId: job.input.conversationId, provisionKey: `provision-${worker.id}`,
                inputDigest: digest(job.input), outputPath: job.outputPath } } });
        }
      }
      return { workers: plan.workers.length,
        conversations: plan.workers.reduce((sum, worker) => sum + worker.conversations.length, 0),
        growthMode: control.control().policy.growthMode };
    });
  }

  async #launch(worker) {
    const taskId = `launch-${worker.id}`;
    let lease;
    try {
      lease = this.#control(control => control.transaction(() => {
        if (control.task(taskId).status === 'completed') {
          const owned = control.ownedWorker(worker.app);
          const cell = control.db.prepare('SELECT parent_id,status,allocation,purpose FROM cells WHERE id=?').get(worker.id);
          if (owned.provisionKey !== `provision-${worker.id}` || !cell || cell.status !== 'ready'
            || cell.parent_id !== (worker.parentId ?? 'root') || cell.allocation !== worker.budgetCents
            || cell.purpose !== worker.purpose) throw new FactoryError('WORKER', 'Worker binding changed');
          return null;
        }
        const done = completedEffect(control, { scopeId: taskId }, `provision-${worker.id}`, 'provision',
          { cellId: worker.id, app: worker.app, inputDigest: digest(worker.provisionInput) });
        if (cutOff(control, taskId, done)) {
          control.ownedWorker(worker.app);
          control.enrollCell(worker.id);
          control.completeOperationalTask(taskId, { ...closureOf(control, taskId), completionEffectKeys: [done.key] });
          return null;
        }
        return control.claimTask(taskId, worker.parentId ?? 'root', this.leaseTtlMs);
      }));
      if (lease === null) return { workerId: worker.id, status: 'ready', replayed: true };
      return await this.#withLeaseRenewal(lease, async checkRenewal => {
        const result = await this.engine.provisionWorker({ lease, cellId: worker.id, app: worker.app,
          parentId: worker.parentId ?? 'root', role: 'developer', budgetCents: worker.budgetCents,
          purpose: worker.purpose, input: worker.provisionInput });
        if (result.effect.state !== 'succeeded') return { workerId: worker.id, status: 'held' };
        checkRenewal();
        const closed = this.#control(control => control.completeOperationalTask(taskId,
          { ...closureOf(control, taskId), completionEffectKeys: [result.effect.key] }));
        return { workerId: worker.id, status: closed.status, replayed: !result.dispatched };
      });
    } catch (error) {
      return { workerId: worker.id, status: 'held', code: error.code ?? 'UNCONFIRMED' };
    }
  }

  async #runConversation(worker, job) {
    const taskId = `run-${job.id}`;
    try {
      const key = conversationEffectKey(worker.app, job.input.conversationId);
      const lease = this.#control(control => control.transaction(() => {
        if (control.task(taskId).status === 'completed') {
          const effect = control.effect(key);
          let sha256;
          try { sha256 = createHash('sha256').update(readFileSync(job.outputPath)).digest('hex'); }
          catch { throw new FactoryError('OUTPUT', 'Recorded conversation output is unavailable.'); }
          if (effect.state !== 'succeeded' || effect.receipt?.outputPath !== job.outputPath
            || effect.receipt?.outputSha256 !== sha256) throw new FactoryError('OUTPUT', 'Recorded conversation output changed.');
          return null;
        }
        const done = completedEffect(control, { scopeId: taskId }, key, 'flow_call', { worker: worker.app, cellId: worker.id,
          conversationId: job.input.conversationId, provisionKey: `provision-${worker.id}`, inputDigest: digest(job.input) });
        if (cutOff(control, taskId, done)) {
          control.completeConversationTask(taskId, { ...closureOf(control, taskId), completionEffectKey: key });
          return null;
        }
        // Before the claim: a job refused here is free to run as soon as its folder is there.
        if (!done) requireOutputFolder(job.outputPath);
        return control.claimTask(taskId, worker.id, this.leaseTtlMs);
      }));
      if (lease === null) return { conversationId: job.input.conversationId, status: 'completed', replayed: true };
      if (this.activeConversations.has(job.id)) throw new FactoryError('BUSY', 'Conversation is already active in this fleet');
      this.activeConversations.set(job.id, { lease, worker: worker.app, conversationId: job.input.conversationId });
      return await this.#withLeaseRenewal(lease, async checkRenewal => {
        const result = await this.engine.callWorker({ lease, worker: worker.app, input: job.input,
          outputPath: job.outputPath });
        if (result.effect.state === 'cancelled') return { conversationId: job.input.conversationId, status: 'cancelled' };
        if (result.effect.state !== 'succeeded') return { conversationId: job.input.conversationId, status: 'held' };
        checkRenewal();
        const closed = this.engine.completeConversation({ taskId, worker: worker.app,
          conversationId: job.input.conversationId });
        return { conversationId: job.input.conversationId, status: closed.status, replayed: !result.dispatched, effectKey: key };
      });
    } catch (error) {
      try {
        const status = this.#control(control => control.task(taskId).status);
        if (status === 'cancelled')
          return { conversationId: job.input.conversationId, status: 'cancelled' };
        if (status === 'completed') {
          await this.engine.reconcileCompletedConversation({ taskId, worker: worker.app,
            conversationId: job.input.conversationId, outputPath: job.outputPath });
          return { conversationId: job.input.conversationId, status: 'completed', replayed: true };
        }
      } catch {}
      return { conversationId: job.input.conversationId, status: 'held', code: error.code ?? 'UNCONFIRMED' };
    } finally {
      this.activeConversations.delete(job.id);
    }
  }

  /** Send to a conversation currently running in this local fleet instance. */
  async message({ jobId, messageId, content }) {
    const active = this.activeConversations.get(jobId);
    if (!active) throw new FactoryError('NOT_RUNNING', 'Conversation is not active in this fleet instance');
    return this.engine.messageWorker({ ...active, messageId, content });
  }

  /** Request cancellation of a running FLUJO conversation without claiming task closure. */
  async cancel({ jobId }) {
    const active = this.activeConversations.get(jobId);
    if (!active) throw new FactoryError('NOT_RUNNING', 'Conversation is not active in this fleet instance');
    return this.engine.cancelWorkerConversation(active);
  }

  /** Reopen retained state and close only a FLUJO run with terminal cancellation evidence. */
  async reconcileCancelled(plan, { jobId }) {
    validatePlan(plan);
    const binding = plan.workers.flatMap(worker => worker.conversations.map(job => ({worker,job})))
      .find(item => item.job.id === jobId);
    if (!binding) throw new TypeError('The job is absent from this fleet plan');
    return this.engine.reconcileCancelledConversation({ taskId: `run-${jobId}`,
      worker: binding.worker.app, conversationId: binding.job.input.conversationId });
  }

  /** Recover a completed FLUJO run from its original conversation, without new inference. */
  async reconcileCompleted(plan, { jobId }) {
    validatePlan(plan);
    const binding = plan.workers.flatMap(worker => worker.conversations.map(job => ({worker,job})))
      .find(item => item.job.id === jobId);
    if (!binding) throw new TypeError('The job is absent from this fleet plan');
    return this.engine.reconcileCompletedConversation({ taskId: `run-${jobId}`,
      worker: binding.worker.app, conversationId: binding.job.input.conversationId,
      outputPath: binding.job.outputPath });
  }

  async run(plan, { workerConcurrency = 4, conversationConcurrency = 30 } = {}) {
    const { depth } = validatePlan(plan);
    if (this.retiring) throw new FactoryError('BUSY', 'Fleet retirement is in progress');
    if (![workerConcurrency,conversationConcurrency].every(value => Number.isSafeInteger(value) && value >= 1 && value <= 100)) {
      throw new TypeError('Fleet concurrency must be from 1 to 100');
    }
    if (this.activeRuns && (workerConcurrency !== this.workerSlots.limit
      || conversationConcurrency !== this.conversationSlots.limit)) {
      throw new TypeError('Overlapping fleet runs must use the same concurrency limits');
    }
    if (!this.activeRuns) {
      this.workerSlots.limit = workerConcurrency;
      this.conversationSlots.limit = conversationConcurrency;
    }
    this.activeRuns++;
    try {
      this.prepare(plan);
      const launches = [];
      for (const level of [...new Set(depth.values())].sort((a,b) => a-b)) {
        const group = plan.workers.filter(worker => depth.get(worker.id) === level);
        launches.push(...await boundedMap(group,workerConcurrency,worker => this.#launchShared(worker)));
      }
      const ready = new Set(launches.filter(result => ['ready','completed'].includes(result.status)).map(result => result.workerId));
      const work = plan.workers.flatMap(worker => worker.conversations.map(job => ({ worker, job })))
        .filter(item => ready.has(item.worker.id));
      const conversations = await boundedMap(work,conversationConcurrency,
        item => this.#runConversationShared(item.worker,item.job));
      return { launches, conversations,
        skippedConversations: plan.workers.reduce((sum, worker) => sum + (ready.has(worker.id) ? 0 : worker.conversations.length), 0) };
    } finally {
      this.activeRuns--;
      if (!this.activeRuns && (this.workerSlots.active || this.conversationSlots.active
        || this.workerSlots.waiters.length || this.conversationSlots.waiters.length))
        throw new FactoryError('SCHEDULER', 'Fleet slots remained active after all runs finished');
    }
  }

  /** Admit an expanded append-only plan while earlier jobs continue in this instance. */
  async scale(plan, options) { return this.run(plan, options); }

  /** Retire completed local workers, children first, using their recorded identities. */
  async retire(plan, { workerConcurrency = 4 } = {}) {
    const { depth } = validatePlan(plan);
    if (!Number.isSafeInteger(workerConcurrency) || workerConcurrency < 1 || workerConcurrency > 100)
      throw new TypeError('Fleet concurrency must be from 1 to 100');
    if (this.activeRuns || this.retiring)
      throw new FactoryError('BUSY', 'Wait for active fleet work or retirement to finish');
    this.retiring = true;
    try {
      this.#control(control => {
        for (const worker of plan.workers) {
          if (control.task(`launch-${worker.id}`).status !== 'completed')
            throw new FactoryError('WORKER', 'Worker launch must be completed before retirement');
          for (const job of worker.conversations) {
            if (!['completed','cancelled'].includes(control.task(`run-${job.id}`).status))
              throw new FactoryError('WORKER', 'Conversation must be terminal before worker retirement');
          }
        }
      });
      const retired = new Set(), results = [];
      for (const level of [...new Set(depth.values())].sort((a,b) => b-a)) {
        const group = plan.workers.filter(worker => depth.get(worker.id) === level);
        results.push(...await boundedMap(group, workerConcurrency, async worker => {
          if (plan.workers.some(child => child.parentId === worker.id && !retired.has(child.id)))
            return { workerId: worker.id, status: 'held', code: 'CHILD_HELD' };
          try {
            const result = await this.engine.retireWorker({ app: worker.app });
            if (result.effect.state === 'succeeded') retired.add(worker.id);
            return { workerId: worker.id, status: result.effect.state === 'succeeded' ? 'retired' : 'held',
              replayed: !result.dispatched };
          } catch (error) {
            return { workerId: worker.id, status: 'held', code: error.code ?? 'UNCONFIRMED' };
          }
        }));
      }
      return { workers: results };
    } finally { this.retiring = false; }
  }

  /** Settle a held retirement only from the adapter's read-only absence evidence. */
  async reconcileRetired(plan, { workerId }) {
    validatePlan(plan);
    const worker = plan.workers.find(item => item.id === workerId);
    if (!worker) throw new TypeError('The worker is absent from this fleet plan');
    if (this.activeRuns || this.retiring) throw new FactoryError('BUSY', 'Fleet work is active');
    return this.engine.reconcileRetiredWorker({ app: worker.app });
  }

  /** Reclaim one retired worker's logical cell from fresh trusted local absence evidence. */
  async closeRetired(plan, { workerId }) {
    validatePlan(plan);
    const worker = plan.workers.find(item => item.id === workerId);
    if (!worker) throw new TypeError('The worker is absent from this fleet plan');
    if (this.activeRuns || this.retiring) throw new FactoryError('BUSY', 'Fleet work is active');
    this.retiring = true;
    let control;
    try {
      control = new FactoryControl(this.database);
      this.prepare(plan);
      if (control.task(`launch-${worker.id}`).status !== 'completed'
        || worker.conversations.some(job => !['completed', 'cancelled'].includes(control.task(`run-${job.id}`).status))) {
        throw new FactoryError('WORKER', 'Worker tasks must be terminal before cell closure');
      }
      const cell = control.db.prepare('SELECT * FROM cells WHERE id=?').get(worker.id);
      if (!cell || cell.parent_id !== (worker.parentId ?? 'root')
        || cell.allocation !== worker.budgetCents || cell.purpose !== worker.purpose) {
        throw new FactoryError('WORKER', 'Worker cell binding changed');
      }
      const closureId = `close-local-${worker.id}`;
      const previous = cell.status === 'retired'
        ? control.db.prepare("SELECT details FROM events WHERE type='cell_retired' AND subject=?").get(worker.id)
        : null;
      const previousDetails = previous ? JSON.parse(previous.details) : null;
      const request = {
        closureId, expectedParent: cell.parent_id, expectedStatus: 'ready',
        expectedAllocation: cell.allocation, expectedSpent: cell.spent,
        expectedFactoryEpoch: previousDetails?.expectedFactoryEpoch ?? control.control().epoch,
        provisionKey: `provision-${worker.id}`, retirementKey: `retire-${worker.app}`,
      };
      if (previousDetails) {
        if (previousDetails.closureId !== closureId
          || previousDetails.result?.resourceEvidence?.resourceScope
            !== 'local-flujo-workspace-absent-after-continuous-observation') {
          throw new FactoryError('WORKER', 'Cell was closed under another authority');
        }
        return { workerId, status: 'retired', replayed: true,
          cell: control.retireProvisionedCell(worker.id, request) };
      }
      const retirement = control.effect(request.retirementKey);
      if (retirement.state !== 'succeeded' || retirement.scope_id !== worker.app) {
        throw new FactoryError('WORKER', 'Exact worker retirement must be confirmed before cell closure');
      }
      const proof = await observeLocalCellRetirement(control, worker.id, request, this.engine.adapter);
      return { workerId, status: 'retired', replayed: false,
        cell: control.retireProvisionedCell(worker.id, request, proof) };
    } finally { try { control?.close(); } finally { this.retiring = false; } }
  }
}

/** Managed FLUJO-CLOUD scheduling with the same FACTORY tasks and durable effects. */
export class FactoryManagedFleet extends FactoryLocalFleet {
  constructor(database, adapter, { paidAdmission, provider, ...options } = {}) {
    if (!(paidAdmission instanceof SpendingLedger) || typeof provider !== 'string'
      || !/^[a-z][a-z0-9-]{0,31}$/.test(provider)) {
      throw new TypeError('Managed fleets require an initialized shared SpendingLedger and provider');
    }
    paidAdmission.policy();
    const ceilings = new Map();
    const reservationId = app => managedFleetReservationId(database, app);
    const guarded = Object.freeze({
      source: adapter?.source, capabilities: adapter?.capabilities,
      async provision(input) {
        const ceilingCents = ceilings.get(input?.app);
        if (!Number.isSafeInteger(ceilingCents) || ceilingCents < 1)
          throw new TypeError('Managed worker has no paid ceiling');
        paidAdmission.reserve({ reservationId: reservationId(input.app), provider, ceilingCents });
        paidAdmission.start(reservationId(input.app));
        return adapter.provision(input);
      },
      async call(app, input) {
        paidAdmission.start(reservationId(app));
        return adapter.call(app, input);
      },
      async retire(app) {
        const row = paidAdmission.row(reservationId(app));
        if (row.provider !== provider || row.ceiling_cents !== ceilings.get(app))
          throw new TypeError('Managed paid reservation does not match this worker');
        const receipt = await adapter.retire(app);
        if (receipt?.worker !== app || receipt?.app !== undefined && receipt.app !== app
          || !['destroyed', 'retired'].includes(receipt?.state))
          throw new TypeError('Managed retirement receipt is not confirmed');
        paidAdmission.retire(reservationId(app), { evidenceDigest: digest(receipt) });
        return receipt;
      },
    });
    super(database, guarded, { ...options, [MANAGED_FLEET]: true });
    this.paidAdmission = paidAdmission;
    this.paidCeilings = ceilings;
    this.paidProvider = provider;
  }

  paidReservationId(app) { return managedFleetReservationId(this.database, app); }

  #bindPaidPlan(plan) {
    validatePlan(plan);
    for (const worker of plan.workers) {
      if (!Number.isSafeInteger(worker.paidCeilingCents) || worker.paidCeilingCents < 1)
        throw new TypeError('Each managed worker needs a positive paidCeilingCents');
      const previous = this.paidCeilings.get(worker.app);
      if (previous !== undefined && previous !== worker.paidCeilingCents)
        throw new TypeError('Managed worker paid ceiling changed');
    }
    this.prepare(plan);
    for (const worker of plan.workers) this.paidCeilings.set(worker.app, worker.paidCeilingCents);
  }

  async run(plan, options) {
    this.#bindPaidPlan(plan);
    return super.run(plan, options);
  }

  async retire(plan, options) {
    this.#bindPaidPlan(plan);
    return super.retire(plan, options);
  }

  async message() {
    throw new TypeError('ManagedCloud does not support live conversation messages');
  }

  async cancel() {
    throw new TypeError('ManagedCloud does not support live conversation cancellation');
  }

  async reconcileCompleted() {
    throw new TypeError('ManagedCloud cannot read a completed conversation for reconciliation');
  }

  async reconcileCancelled() {
    throw new TypeError('ManagedCloud cannot verify conversation cancellation');
  }

  async reconcileRetired(plan, { workerId, flyPath, managedDirectory, org, workspace } = {}) {
    validatePlan(plan);
    const worker = plan.workers.find(item => item.id === workerId);
    if (!worker) throw new TypeError('The worker is absent from this fleet plan');
    if (this.activeRuns || this.retiring) throw new FactoryError('BUSY', 'Fleet work is active');
    this.retiring = true;
    let control;
    try {
      this.#bindPaidPlan(plan);
      control = new FactoryControl(this.database);
      if (control.task(`launch-${worker.id}`).status !== 'completed'
        || worker.conversations.some(job => !['completed', 'cancelled'].includes(control.task(`run-${job.id}`).status))) {
        throw new FactoryError('WORKER', 'Worker tasks must be terminal before retirement reconciliation');
      }
      const cell = control.db.prepare('SELECT * FROM cells WHERE id=?').get(worker.id);
      if (!cell || cell.status !== 'ready' || cell.parent_id !== (worker.parentId ?? 'root')
        || cell.allocation !== worker.budgetCents || cell.purpose !== worker.purpose) {
        throw new FactoryError('WORKER', 'Worker cell binding changed');
      }
      const key = `retire-${worker.app}`, effect = control.effect(key);
      if (effect.kind !== 'retire' || effect.scope !== 'cleanup' || effect.scope_id !== worker.app)
        throw new FactoryError('WORKER', 'Retirement effect binding changed');
      const paid = this.paidAdmission.row(this.paidReservationId(worker.app));
      if (paid.provider !== this.paidProvider || paid.ceiling_cents !== worker.paidCeilingCents
        || !['started','retired-meter-pending','settled'].includes(paid.state)) {
        throw new FactoryError('WORKER', 'Managed paid reservation binding changed');
      }
      if (effect.state === 'succeeded') {
        if (paid.state === 'started') throw new FactoryError('WORKER', 'Paid retirement remains unreconciled');
        return { workerId, reconciled: false, effect };
      }
      if (effect.state !== 'unknown')
        throw new FactoryError('WORKER', 'An uncertain retirement effect is required');
      const request = { closureId: `reconcile-managed-${worker.id}`,
        expectedParent: cell.parent_id, expectedStatus: 'ready',
        expectedAllocation: cell.allocation, expectedSpent: cell.spent,
        expectedFactoryEpoch: control.control().epoch,
        provisionKey: `provision-${worker.id}`, retirementKey: key };
      const options = { flyPath, managedDirectory, org, workspace };
      const proof = await observeManagedRetirementReconciliation(control, worker.id, request, options);
      const receipt = consumeManagedRetirementReconciliation(proof, control, worker.id, request);
      if (paid.state === 'started') this.paidAdmission.retire(this.paidReservationId(worker.app),
        { evidenceDigest: receipt.evidenceDigest });
      return { workerId, reconciled: true, effect: control.settleEffect(key, 'succeeded',
        { app: worker.app, worker: worker.app, state: 'destroyed', reconciled: true }) };
    } finally { try { control?.close(); } finally { this.retiring = false; } }
  }

  async closeRetired(plan, { workerId, flyPath, managedDirectory, org, workspace } = {}) {
    validatePlan(plan);
    const worker = plan.workers.find(item => item.id === workerId);
    if (!worker) throw new TypeError('The worker is absent from this fleet plan');
    if (this.activeRuns || this.retiring) throw new FactoryError('BUSY', 'Fleet work is active');
    this.retiring = true;
    let control;
    try {
      this.#bindPaidPlan(plan);
      control = new FactoryControl(this.database);
      if (control.task(`launch-${worker.id}`).status !== 'completed'
        || worker.conversations.some(job => !['completed', 'cancelled'].includes(control.task(`run-${job.id}`).status))) {
        throw new FactoryError('WORKER', 'Worker tasks must be terminal before cell closure');
      }
      const cell = control.db.prepare('SELECT * FROM cells WHERE id=?').get(worker.id);
      if (!cell || cell.parent_id !== (worker.parentId ?? 'root')
        || cell.allocation !== worker.budgetCents || cell.purpose !== worker.purpose) {
        throw new FactoryError('WORKER', 'Worker cell binding changed');
      }
      const closureId = `close-managed-${worker.id}`;
      const previous = cell.status === 'retired'
        ? control.db.prepare("SELECT details FROM events WHERE type='cell_retired' AND subject=?").get(worker.id)
        : null;
      const previousDetails = previous ? JSON.parse(previous.details) : null;
      const request = {
        closureId, expectedParent: cell.parent_id, expectedStatus: 'ready',
        expectedAllocation: cell.allocation, expectedSpent: cell.spent,
        expectedFactoryEpoch: previousDetails?.expectedFactoryEpoch ?? control.control().epoch,
        provisionKey: `provision-${worker.id}`, retirementKey: `retire-${worker.app}`,
      };
      if (previousDetails) {
        if (previousDetails.closureId !== closureId
          || previousDetails.result?.resourceEvidence?.resourceScope
            !== 'owned-fly-teardown-recorded-and-app-not-returned-by-configured-inventory') {
          throw new FactoryError('WORKER', 'Cell was closed under another authority');
        }
        return { workerId, status: 'retired', replayed: true,
          cell: control.retireProvisionedCell(worker.id, request) };
      }
      const retirement = control.effect(request.retirementKey);
      const paid = this.paidAdmission.row(this.paidReservationId(worker.app));
      if (retirement.state !== 'succeeded' || retirement.scope_id !== worker.app
        || paid.provider !== this.paidProvider || paid.ceiling_cents !== worker.paidCeilingCents
        || !/^[a-f0-9]{64}$/.test(paid.retirement_digest ?? '')
        || !['retired-meter-pending', 'settled'].includes(paid.state)) {
        throw new FactoryError('WORKER', 'Exact managed retirement and paid hold must be confirmed before cell closure');
      }
      const proof = await observeProvisionedCellRetirement(control, worker.id, request,
        { flyPath, managedDirectory, org, workspace });
      return { workerId, status: 'retired', replayed: false,
        cell: control.retireProvisionedCell(worker.id, request, proof) };
    } finally { try { control?.close(); } finally { this.retiring = false; } }
  }
}
