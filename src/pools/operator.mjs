// GpuPoolOperator: one autonomous loop and front door that owns a GPU/model pool end-to-end.
//
// Wires together:
//   - Any pool backend (runpodModelsBackend, modalFunctionsBackend, flyMachinesBackend, sshDockerBackend)
//     plus an optional fixed baseline backend
//   - The autoscaling rule (autoscalePolicy + reconcile)
//   - The priority queue that never refuses work (createSlowLane)
//   - The dynamic task-pinning HTTP model router (createPinRegistry + startModelRouter)
//
// Workers and clients point once at operator.url (or operator.modelProvider()). While the pool is at
// zero or scaling/replacing pods, requests queue cleanly in priority order instead of failing 502/503,
// demand wakes immediate scale-up, dynamic endpoints are registered BEFORE seats open, and idle GPUs
// scale cleanly back down after scaleDownAfterS.

import { appendFileSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { replaceFile } from '../cloud-lite/replace-file.mjs';
import { redact } from '../cloud-lite/protocol.mjs';
import { validateModelProvider } from '../model-provider.mjs';
import { createPinRegistry, startModelRouter } from '../model-router.mjs';
import { autoscalePolicy } from './autoscale.mjs';
import { reconcile } from './pool.mjs';
import { createSlowLane } from './slow-lane.mjs';

export const GPU_POOL_OPERATOR_DEFAULTS = Object.freeze({
  intervalMs: 5000,
  startingIntervalMs: 2000,
  tidyEveryMs: 60_000,
  feedLines: 5000,
  host: '127.0.0.1',
  port: 0,
  allowPlainRoutes: true,
  autoPin: true,
  tiers: Object.freeze({ default: Object.freeze({ rank: 0, heavyAt: 2_000_000 }) }),
});

const iso = at => new Date(at).toISOString();
const errorText = (error, secrets = []) => redact(String(error?.message ?? error), secrets).slice(0, 600);

function writeJson(file, value) {
  const temporary = `${file}.${randomBytes(6).toString('hex')}.next`;
  const fd = openSync(temporary, 'wx', 0o600);
  try { writeFileSync(fd, JSON.stringify(value, null, 2)); fsyncSync(fd); } finally { closeSync(fd); }
  replaceFile(temporary, file);
}

const readJson = (file, fallback = null) => {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return fallback; }
};

/** The pool operator's folder inside a state directory: status.json, scores.json, feed.jsonl. */
export const gpuPoolDirectory = directory => join(directory, 'pool');

/** Latest status written by GpuPoolOperator, or null before its first round. */
export const readGpuPoolStatus = directory => readJson(join(gpuPoolDirectory(directory), 'status.json'));

function normalizeEndpoint(target, prefix = '') {
  if (!target || typeof target !== 'object') throw new TypeError('Each pool endpoint must be an object with id and url/baseUrl.');
  const url = target.url ?? target.baseUrl;
  const id = prefix ? `${prefix}${target.id}` : target.id;
  return {
    id,
    url,
    key: target.key ?? null,
    gpu: target.gpu ?? null,
    placement: target.placement ?? null,
    usdPerHour: target.usdPerHour ?? null,
    inputModalities: Array.isArray(target.inputModalities) ? [...target.inputModalities] : null,
  };
}

export function createGpuPoolOperator(options) {
  return new GpuPoolOperator(options);
}

export class GpuPoolOperator {
  #tickPromise = null;
  #wakeResolve = null;
  #wakePending = false;
  #lastTidyAt = 0;
  #lastTargetIds = null;
  #lastBurstTarget = null;
  #runningLoop = false;
  #stopped = false;
  #secrets = [];

  /**
   * @param options.burst required pool backend ({ observe, scaleTo, retire, endpoints?, tidy?, inputModalities?, servesOnDemand? })
   * @param options.baseline optional fixed baseline pool backend ({ observe, endpoints? })
   * @param options.policy autoscalePolicy (or raw input accepted by autoscalePolicy())
   * @param options.directory optional folder for atomic status.json, scores.json, feed.jsonl
   * @param options.router false to run headless (no HTTP model router); default true
   * @param options.staticEndpoints optional [{ id, url | baseUrl, key }] for backends without endpoints() (e.g. Modal)
   */
  constructor({
    burst,
    baseline = null,
    policy,
    directory = null,
    tiers = GPU_POOL_OPERATOR_DEFAULTS.tiers,
    halfLifeS,
    reserveForNormal,
    maxSlowWaitS,
    router = true,
    clientKeys = null,
    staticEndpoints = null,
    host = GPU_POOL_OPERATOR_DEFAULTS.host,
    port = GPU_POOL_OPERATOR_DEFAULTS.port,
    publicUrl = null,
    allowPlainRoutes = GPU_POOL_OPERATOR_DEFAULTS.allowPlainRoutes,
    autoPin = GPU_POOL_OPERATOR_DEFAULTS.autoPin,
    userOf = null,
    tierOf = null,
    timeouts = {},
    onUsage = () => {},
    onExchange,
    onDemand = null,
    intervalMs = GPU_POOL_OPERATOR_DEFAULTS.intervalMs,
    startingIntervalMs = GPU_POOL_OPERATOR_DEFAULTS.startingIntervalMs,
    tidyEveryMs = GPU_POOL_OPERATOR_DEFAULTS.tidyEveryMs,
    feedLines = GPU_POOL_OPERATOR_DEFAULTS.feedLines,
    log = () => {},
    now = null,
  } = {}) {
    if (!burst || typeof burst.observe !== 'function' || typeof burst.scaleTo !== 'function' || typeof burst.retire !== 'function') {
      throw new TypeError('GpuPoolOperator needs a burst pool backend with observe(), scaleTo() and retire().');
    }
    if (baseline !== null && (typeof baseline !== 'object' || typeof baseline.observe !== 'function')) {
      throw new TypeError('baseline must be null or a pool backend with observe().');
    }
    for (const [name, value] of [['intervalMs', intervalMs], ['startingIntervalMs', startingIntervalMs], ['tidyEveryMs', tidyEveryMs], ['feedLines', feedLines]]) {
      if (!Number.isFinite(value) || value < 0) throw new TypeError(`${name} must be a number of at least 0.`);
    }
    if (publicUrl !== null) {
      let parsed;
      try { parsed = new URL(publicUrl); } catch { throw new TypeError('publicUrl must be a valid http or https URL.'); }
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
        throw new TypeError('publicUrl must be a clean http or https origin/path without credentials, query or fragment.');
      }
    }
    this.burst = burst;
    this.baseline = baseline;
    this.policy = policy?.seatsPerReplica !== undefined && Object.isFrozen(policy) ? policy : autoscalePolicy(policy);
    this.clock = now ?? (() => Date.now());
    this.logger = log;
    this.routerEnabled = router !== false;
    this.staticEndpoints = Array.isArray(staticEndpoints) ? staticEndpoints.map(e => normalizeEndpoint(e)) : null;
    this.publicUrl = publicUrl ? publicUrl.replace(/\/+$/, '') : null;
    this.cfg = { intervalMs, startingIntervalMs, tidyEveryMs, feedLines, host, port, allowPlainRoutes, autoPin, userOf, tierOf, timeouts, onUsage, onExchange, onDemand };

    const keys = clientKeys === null
      ? [randomBytes(24).toString('hex')]
      : clientKeys;
    if (this.routerEnabled && (!Array.isArray(keys) || !keys.length || keys.some(k => typeof k !== 'string' || k.length < 32))) {
      throw new TypeError('clientKeys must list at least one key of 32 or more characters.');
    }
    this.clientKeys = keys;
    this.clientKey = keys[0] ?? null;
    this.#secrets = [...keys];
    if (this.staticEndpoints) {
      for (const ep of this.staticEndpoints) if (ep.key) this.#secrets.push(ep.key);
    }

    const halfLife = halfLifeS ?? 6 * 3600;
    this.halfLifeMs = halfLife * 1000;
    const laneOptions = { capacity: 0, tiers, halfLifeS: halfLife, reserveForNormal, maxSlowWaitS };
    if (now) laneOptions.now = now;
    this.lane = createSlowLane(laneOptions);
    this.registry = createPinRegistry({ gpus: [], allowEmpty: true });
    this.router = null;
    this.url = null;
    this.autoscaleState = {};
    this.targets = [];
    this.ticks = 0;
    this.problems = [];
    this.lastStatus = null;

    this.directory = directory ? gpuPoolDirectory(directory) : null;
    this.paths = this.directory ? {
      status: join(this.directory, 'status.json'),
      scores: join(this.directory, 'scores.json'),
      feed: join(this.directory, 'feed.jsonl'),
    } : null;

    if (this.directory) {
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      this.#restoreScores();
    }
  }

  get runningLoop() { return this.#runningLoop; }

  #restoreScores() {
    if (!this.paths) return;
    const saved = readJson(this.paths.scores);
    if (!saved?.scores || typeof saved.scores !== 'object') return;
    const elapsed = Number.isFinite(saved.savedAt) ? Math.max(0, this.clock() - saved.savedAt) : 0;
    const factor = elapsed > 0 ? Math.pow(0.5, elapsed / this.halfLifeMs) : 1;
    const decayed = {};
    for (const [user, value] of Object.entries(saved.scores)) {
      if (Number.isFinite(value) && value * factor > 1e-6) decayed[user] = value * factor;
    }
    this.lane.restore(decayed);
  }

  #saveScores() {
    if (!this.paths) return;
    this.lane.prune();
    writeJson(this.paths.scores, { schemaVersion: 1, savedAt: this.clock(), scores: this.lane.exportScores() });
  }

  note(type, text, body = {}) {
    const at = iso(this.clock());
    this.logger(`${at.slice(11, 19)}  ${text}`);
    if (!this.paths) return;
    appendFileSync(this.paths.feed, JSON.stringify({ at, type, text, ...body }) + '\n', { mode: 0o600 });
    if (this.cfg.feedLines && statSync(this.paths.feed).size > this.cfg.feedLines * 400) {
      const lines = readFileSync(this.paths.feed, 'utf8').split('\n').filter(Boolean);
      if (lines.length > this.cfg.feedLines) {
        writeFileSync(this.paths.feed, lines.slice(-Math.ceil(this.cfg.feedLines / 2)).join('\n') + '\n', { mode: 0o600 });
      }
    }
  }

  /** Wake the run() loop early (called automatically when a queued request arrives at the router). */
  wake() {
    this.#wakePending = true;
    const resolve = this.#wakeResolve;
    if (resolve) { this.#wakeResolve = null; resolve(); }
  }

  /** Starts the HTTP model router front door (when router !== false). Safe to call more than once. */
  async start() {
    this.#stopped = false;
    if (!this.routerEnabled || this.router) return { url: this.url, clientKey: this.clientKey };
    const routerOptions = {
      gpus: this.targets.map(({ id, url, key }) => ({ id, url, key })),
      allowEmpty: true,
      registry: this.registry.reader({ autoPin: this.cfg.autoPin }),
      clientKeys: this.clientKeys,
      host: this.cfg.host,
      port: this.cfg.port,
      timeouts: this.cfg.timeouts,
      slowLane: this.lane,
      userOf: this.cfg.userOf,
      tierOf: this.cfg.tierOf,
      allowPlainRoutes: this.cfg.allowPlainRoutes,
      onUsage: this.cfg.onUsage,
      onDemand: demand => {
        this.wake();
        if (this.cfg.onDemand) return this.cfg.onDemand(demand);
      },
    };
    if (this.cfg.onExchange !== undefined) routerOptions.onExchange = this.cfg.onExchange;
    this.router = await startModelRouter(routerOptions);
    this.url = this.router.url;
    this.note('pool.started', `GPU pool front door listening at ${this.url}.`);
    return { url: this.url, clientKey: this.clientKey };
  }

  async #resolveEndpoints() {
    const dynamicBurst = typeof this.burst.endpoints === 'function';
    const dynamicBase = typeof this.baseline?.endpoints === 'function';
    if (!dynamicBurst && !dynamicBase) {
      return { dynamic: false, endpoints: this.staticEndpoints ?? [] };
    }
    const list = [];
    if (dynamicBase) {
      for (const ep of (await this.baseline.endpoints()) ?? []) list.push(normalizeEndpoint(ep, 'base-'));
    }
    if (dynamicBurst) {
      for (const ep of (await this.burst.endpoints()) ?? []) list.push(normalizeEndpoint(ep));
    }
    const secrets = [...this.clientKeys];
    for (const ep of list) if (ep.key) secrets.push(ep.key);
    this.#secrets = secrets;
    return { dynamic: true, endpoints: list };
  }

  #applyTargetsAndCapacity(endpoints, seats) {
    const routerTargets = endpoints.map(({ id, url, key }) => ({ id, url, key }));
    const prevCapacity = this.lane.snapshot().capacity;
    // Invariant: when shrinking or emptying, close seats BEFORE dropping GPUs so waiting requests never hit an empty router;
    // when growing (or serving live endpoints), register GPUs BEFORE opening seats so admitted requests always find a ready GPU.
    if (seats === 0 || endpoints.length === 0 || seats < prevCapacity) {
      this.lane.setCapacity(endpoints.length === 0 && this.routerEnabled ? 0 : seats);
      this.registry.setGpus(routerTargets);
      this.router?.setGpus(routerTargets);
    } else {
      this.registry.setGpus(routerTargets);
      this.router?.setGpus(routerTargets);
      this.lane.setCapacity(seats);
    }
    this.targets = endpoints;
  }

  /** One serialized control step: observe, reconcile scaling, sync router endpoints, update slow-lane capacity, write status. */
  async tick() {
    if (this.#tickPromise) {
      this.#wakePending = true;
      return this.#tickPromise;
    }
    this.#tickPromise = this.#doTick().finally(() => { this.#tickPromise = null; });
    return this.#tickPromise;
  }

  async #doTick() {
    this.ticks += 1;
    this.#wakePending = false;
    const now = this.clock();
    const problems = [];
    this.lane.tick();
    const demand = this.lane.demand();

    let reconciled = null;
    try {
      reconciled = await reconcile({
        burst: this.burst,
        baseline: this.baseline,
        policy: this.policy,
        demand,
        state: this.autoscaleState,
        now,
      });
      this.autoscaleState = reconciled.state;
      if (this.#lastBurstTarget !== reconciled.decision.burst || reconciled.decision.change !== 0) {
        if (reconciled.decision.change !== 0) {
          this.note('pool.scaled', `GPU pool target ${reconciled.decision.burst} (${reconciled.decision.change > 0 ? '+' : ''}${reconciled.decision.change}, ${reconciled.decision.reason}).`,
            { burst: reconciled.decision.burst, change: reconciled.decision.change, reason: reconciled.decision.reason });
        }
        this.#lastBurstTarget = reconciled.decision.burst;
      }
    } catch (error) {
      const text = errorText(error, this.#secrets);
      problems.push(`Reconcile failed: ${text}`);
      this.note('pool.reconcile_failed', `GPU pool reconcile failed: ${text}`);
    }

    if (typeof this.burst.tidy === 'function' && now - this.#lastTidyAt >= this.cfg.tidyEveryMs) {
      this.#lastTidyAt = now;
      try { await this.burst.tidy(); }
      catch (error) { problems.push(`Tidy failed: ${errorText(error, this.#secrets)}`); }
    }

    let endpoints = this.targets;
    let dynamicEndpoints = typeof this.burst.endpoints === 'function' || typeof this.baseline?.endpoints === 'function';
    if (reconciled) {
      try {
        const resolved = await this.#resolveEndpoints();
        dynamicEndpoints = resolved.dynamic;
        endpoints = resolved.endpoints;
      } catch (error) {
        problems.push(`Endpoints read failed: ${errorText(error, this.#secrets)}`);
      }
    }

    if (reconciled) {
      const seatsPerReplica = this.policy.seatsPerReplica;
      let seats;
      if (dynamicEndpoints) {
        seats = endpoints.length * seatsPerReplica;
      } else {
        const baseReady = reconciled.observed.baseline?.ready ?? this.policy.baseline;
        const totalDemand = demand.demand + demand.queued + demand.slowDemand + demand.slowQueued;
        const burstEffective = this.burst.servesOnDemand
          ? Math.max(reconciled.observed.burst.ready, reconciled.decision.burst, totalDemand > 0 && this.policy.burstMax > 0 ? 1 : 0)
          : reconciled.observed.burst.ready;
        seats = (endpoints.length > 0 || !this.routerEnabled) ? (baseReady + burstEffective) * seatsPerReplica : 0;
      }
      this.#applyTargetsAndCapacity(endpoints, Math.max(0, Math.floor(seats)));

      const ids = endpoints.map(ep => ep.id).join(',');
      if (this.#lastTargetIds !== null && this.#lastTargetIds !== ids) {
        this.note('pool.endpoints_changed', endpoints.length ? `GPU pool serving on ${endpoints.length} endpoint(s): ${endpoints.map(ep => ep.id).join(', ')}.` : 'GPU pool has no active endpoints (scaled to zero).',
          { endpoints: endpoints.map(ep => ep.id) });
      }
      this.#lastTargetIds = ids;
    }

    let inputModalities = null;
    if (typeof this.burst.inputModalities === 'function') {
      try { inputModalities = await this.burst.inputModalities(); } catch { inputModalities = null; }
    } else if (endpoints.length && endpoints.every(ep => Array.isArray(ep.inputModalities))) {
      inputModalities = endpoints.map(ep => ep.inputModalities).reduce((common, list) => common.filter(kind => list.includes(kind)));
    }

    this.problems = problems;
    const laneSnap = this.lane.snapshot();
    const status = {
      schemaVersion: 1,
      at: iso(now),
      ticks: this.ticks,
      running: this.#runningLoop,
      router: this.routerEnabled ? { listening: Boolean(this.router), url: this.publicUrl ?? this.url } : null,
      decision: reconciled ? {
        burst: reconciled.decision.burst,
        change: reconciled.decision.change,
        reason: reconciled.decision.reason,
        floors: reconciled.decision.floors,
      } : this.lastStatus?.decision ?? null,
      applied: reconciled?.applied ? {
        started: reconciled.applied.started ?? [],
        stopped: reconciled.applied.stopped ?? [],
      } : null,
      observed: reconciled ? {
        burst: {
          ready: reconciled.observed.burst.ready,
          starting: reconciled.observed.burst.starting,
          stopped: reconciled.observed.burst.stopped,
          failed: reconciled.observed.burst.failed,
          replicas: reconciled.observed.burst.replicas,
        },
        baseline: reconciled.observed.baseline ? {
          ready: reconciled.observed.baseline.ready,
          starting: reconciled.observed.baseline.starting,
          stopped: reconciled.observed.baseline.stopped,
          failed: reconciled.observed.baseline.failed,
        } : null,
      } : this.lastStatus?.observed ?? null,
      // Never write endpoint URLs or keys to status.json; expose only non-secret capacity and placement metadata.
      endpoints: endpoints.map(({ id, gpu, placement, usdPerHour, inputModalities: modes }) => ({
        id,
        ...(gpu ? { gpu } : {}),
        ...(placement ? { placement } : {}),
        ...(usdPerHour !== null ? { usdPerHour } : {}),
        ...(modes ? { inputModalities: modes } : {}),
      })),
      inputModalities,
      lane: laneSnap,
      problems,
    };
    this.lastStatus = status;
    if (this.paths) {
      writeJson(this.paths.status, status);
      this.#saveScores();
    }
    return status;
  }

  #wait(ms, signal) {
    if (signal?.aborted || this.#stopped || this.#wakePending) return Promise.resolve();
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', finish);
        if (this.#wakeResolve === finish) this.#wakeResolve = null;
        resolve();
      };
      this.#wakeResolve = finish;
      const timer = setTimeout(finish, Math.max(0, ms));
      timer.unref?.();
      signal?.addEventListener('abort', finish, { once: true });
    });
  }

  /** Run the autonomous reconcile loop until signal aborts or stop() is called. */
  async run({ signal } = {}) {
    await this.start();
    this.#runningLoop = true;
    try {
      while (!signal?.aborted && !this.#stopped) {
        const started = this.clock();
        const status = await this.tick();
        if (this.#wakePending) continue;
        const booting = (status?.observed?.burst?.starting ?? 0) > 0
          || (status?.applied?.started?.length ?? 0) > 0
          || (status?.lane?.queued ?? 0) > 0
          || (status?.lane?.slowQueued ?? 0) > 0;
        const cadence = booting ? Math.min(this.cfg.intervalMs, this.cfg.startingIntervalMs) : this.cfg.intervalMs;
        await this.#wait(cadence - (this.clock() - started), signal);
      }
    } finally {
      this.#runningLoop = false;
      await this.stop();
    }
  }

  /** Stops the loop, clears slow-lane timers, closes the HTTP front door and saves final scores. */
  async stop() {
    this.#stopped = true;
    this.wake();
    this.lane.close();
    const router = this.router;
    this.router = null;
    if (router) {
      await router.close();
      this.note('pool.stopped', 'GPU pool front door stopped.');
    }
    if (this.paths) {
      try { this.#saveScores(); } catch { /* best effort */ }
    }
  }

  /** Stops the front door, drops capacity to zero, and deletes all burst pool resources. */
  async retire() {
    this.lane.setCapacity(0);
    await this.stop();
    const result = await this.burst.retire();
    this.targets = [];
    this.registry.setGpus([]);
    this.note('pool.retired', `GPU pool retired (${result?.removed?.length ?? 0} replica(s) removed).`, { removed: result?.removed ?? [] });
    return result;
  }

  /** Latest status snapshot (from memory, or from status.json if not yet ticked). */
  status() {
    return this.lastStatus ?? (this.paths ? readJson(this.paths.status) : null);
  }

  /**
   * Builds a validated modelProvider pointing workers at this operator's stable front door.
   * When `taskIds` or `slots > 1` is given, each worker index gets its own `/t/<id>/v1` URL
   * so every worker automatically stays pinned to its warm KV-cache GPU as the pool scales.
   */
  modelProvider({
    id = 'factory-pool',
    envKey = 'FACTORY_POOL_KEY',
    model,
    name,
    apis = ['responses', 'chat', 'anthropic'],
    slots = 1,
    taskIds = null,
    contextWindow,
    autoCompactTokenLimit,
    toolOutputTokenLimit,
    efforts,
    inputModalities,
    requestMaxRetries,
    streamMaxRetries,
    streamIdleTimeoutMs,
    requestTimeoutMs,
  } = {}) {
    const origin = (this.publicUrl ?? this.url)?.replace(/\/+$/, '');
    if (!origin) throw new Error('Start the GPU pool operator or pass publicUrl before calling modelProvider().');
    let baseUrls;
    if (Array.isArray(taskIds) && taskIds.length) {
      baseUrls = taskIds.map(taskId => `${origin}/t/${encodeURIComponent(taskId)}/v1`);
    } else if (Number.isSafeInteger(slots) && slots > 1) {
      baseUrls = Array.from({ length: slots }, (_, index) => `${origin}/t/slot-${index}/v1`);
    } else {
      baseUrls = [`${origin}/v1`];
    }
    const modes = inputModalities !== undefined ? inputModalities : (this.lastStatus?.inputModalities ?? undefined);
    const provider = {
      id,
      envKey,
      baseUrls,
      apis,
      ...(name !== undefined ? { name } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(autoCompactTokenLimit !== undefined ? { autoCompactTokenLimit } : {}),
      ...(toolOutputTokenLimit !== undefined ? { toolOutputTokenLimit } : {}),
      ...(efforts !== undefined ? { efforts } : {}),
      ...(modes !== undefined ? { inputModalities: modes } : {}),
      ...(requestMaxRetries !== undefined ? { requestMaxRetries } : {}),
      ...(streamMaxRetries !== undefined ? { streamMaxRetries } : {}),
      ...(streamIdleTimeoutMs !== undefined ? { streamIdleTimeoutMs } : {}),
      ...(requestTimeoutMs !== undefined ? { requestTimeoutMs } : {}),
    };
    return validateModelProvider(provider);
  }
}
