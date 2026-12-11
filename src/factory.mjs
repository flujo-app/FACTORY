import { resolve } from 'node:path';
import { FactoryControl } from './control.mjs';
import { startLiteWorker } from './lite-worker.mjs';
import { LocalWorkers } from './local-workers.mjs';
import { FactoryTemplateCatalog } from './template-catalog.mjs';

/** A local, durable coordinator. No provider calls or worker processes are started. */
export class Factory {
  constructor(database) {
    if (typeof database !== 'string' || !database.trim()) throw new TypeError('database path is required');
    this.database = resolve(database);
  }

  #withControl(operation) {
    const control = new FactoryControl(this.database);
    try { return operation(control); } finally { control.close(); }
  }

  createSwarm({ mission, budgetCents = 0, agents = [], maxCells, maxDepth, growthMode } = {}) {
    if (!Array.isArray(agents)) throw new TypeError('agents must be an array');
    if (typeof mission !== 'string' || !mission.trim()) throw new TypeError('mission is required');
    if (!Number.isSafeInteger(budgetCents) || budgetCents < 0) throw new TypeError('budgetCents must be a nonnegative integer');
    if (growthMode !== undefined && growthMode !== 'budget-only') throw new TypeError('growthMode must be budget-only');
    if (growthMode === 'budget-only' && (maxCells !== undefined || maxDepth !== undefined)) {
      throw new TypeError('budget-only growth cannot include numeric cell or depth ceilings');
    }
    if (growthMode === undefined) {
      maxCells ??= Math.max(16, agents.length + 1);
      maxDepth ??= 2;
      if (!Number.isSafeInteger(maxCells) || maxCells < agents.length + 1) throw new TypeError('maxCells must include the root and every agent');
      if (!Number.isSafeInteger(maxDepth) || maxDepth < 1) throw new TypeError('maxDepth must be positive');
    }
    // An agent's parent is root or an agent listed before it (a lead with its own team). Each parent's
    // budget covers what its children are given.
    const budgets = new Map([['root', budgetCents]]), allocated = new Map();
    for (const agent of agents) {
      if (!agent || typeof agent !== 'object' || Array.isArray(agent)
        || typeof agent.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(agent.id)
        || agent.id === 'root' || budgets.has(agent.id)) throw new TypeError('agent ids must be unique and valid');
      const parentId = agent.parentId ?? 'root';
      if (!budgets.has(parentId)) throw new TypeError('an agent\'s parentId must be root or an agent listed before it');
      if (agent.role !== undefined && !['developer', 'verifier', 'watcher', 'coordinator'].includes(agent.role)) throw new TypeError('invalid agent role');
      if (agent.purpose !== undefined && (typeof agent.purpose !== 'string' || !agent.purpose.trim())) throw new TypeError('agent purpose must be nonempty');
      const allocation = agent.budgetCents ?? 0;
      if (!Number.isSafeInteger(allocation) || allocation < 0) throw new TypeError('agent budgetCents must be a nonnegative integer');
      const given = (allocated.get(parentId) ?? 0) + allocation;
      if (!Number.isSafeInteger(given) || given > budgets.get(parentId)) throw new TypeError(parentId === 'root' ? 'agent allocations exceed swarm budget' : `agent allocations exceed the budget of ${parentId}`);
      allocated.set(parentId, given);
      budgets.set(agent.id, allocation);
    }
    return this.#withControl(control => control.initializeSwarm(
      growthMode === 'budget-only' ? { mission, budgetCents, growthMode }
        : { mission, budgetCents, maxCells, maxDepth },
      agents.map(agent => ({ cellId: agent.id, parentId: agent.parentId ?? 'root', role: agent.role ?? 'developer',
        budgetCents: agent.budgetCents ?? 0, purpose: agent.purpose ?? mission }))));
  }

  addAgent({ id, parentId = 'root', role = 'developer', budgetCents = 0, purpose } = {}) {
    return this.#withControl(control => {
      const cell = control.reserveCell({ cellId: id, parentId, role, budgetCents, purpose: purpose ?? control.control().policy.mission });
      control.enrollCell(id);
      return { ...cell, status: 'ready' };
    });
  }

  addTask({ id, projectId, branch, problem, acceptance, baseline } = {}) {
    return this.#withControl(control => control.createTask({ taskId: id, projectId, branch,
      specification: { problem, acceptance, baseline } }));
  }

  /** A plain task. A task assigned through a workflow is claimed by its own worker, under its own name. */
  claimTask({ taskId, agentId, ttlMs = 60000 } = {}) {
    return this.#withControl(control => {
      if (control.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workflow_tasks'").get()
        && control.db.prepare('SELECT 1 FROM workflow_tasks WHERE id=?').get(taskId))
        throw Object.assign(new Error('This task was assigned through a workflow: only its assigned worker claims it, with factory_workflow.'), { code: 'WORKFLOW_TASK' });
      return control.claimTask(taskId, agentId, ttlMs);
    });
  }

  listTemplates() { return this.#withControl(control => new FactoryTemplateCatalog(control).list()); }
  getTemplate(name = 'generic') { return this.#withControl(control => new FactoryTemplateCatalog(control).get(name)); }
  createTemplate(input) { return this.#withControl(control => new FactoryTemplateCatalog(control).create(input)); }
  updateTemplate(name, input) { return this.#withControl(control => new FactoryTemplateCatalog(control).update(name, input)); }
  deleteTemplate(name, options) { return this.#withControl(control => new FactoryTemplateCatalog(control).delete(name, options)); }
  buildTemplate(name = 'generic', options = {}) {
    return this.#withControl(control => new FactoryTemplateCatalog(control).build(name, options));
  }

  status() { return this.#withControl(control => control.status()); }
  pause() { return this.#withControl(control => control.pause()); }
  resume() { return this.#withControl(control => control.resume()); }
  startLiteWorker(options = {}) { return startLiteWorker({ ...options, database: this.database }); }
  /** Workers started in the background on this computer, one per agent: `await factory.workers.start({ agentId })`. */
  get workers() { return new LocalWorkers(this.database); }
}
