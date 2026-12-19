// Pool backend: Fly Machines, through the Machines REST API (no flyctl). Scale to zero by stopping
// (or suspending) machines; scale up by starting stopped ones first, then creating new ones.
// Only machines whose metadata carries `factory_pool: <pool>` are ever started, stopped or removed.
// The app name must match the pattern the caller gives (no default), so a pool can never be pointed
// at an app it was not meant for.

import { checkPoolName, summarize } from '../pool.mjs';

export const FLY_MACHINES_API = 'https://api.machines.dev/v1';
const IMAGE = /^[A-Za-z0-9][A-Za-z0-9._/:-]{0,255}@sha256:[0-9a-f]{64}$/;
const APP = /^[a-z][a-z0-9-]{2,62}$/;
const REGION = /^[a-z]{3}$/;
const STATE = { started: 'ready', created: 'starting', starting: 'starting', stopping: 'stopped', stopped: 'stopped', suspending: 'stopped', suspended: 'stopped', replacing: 'starting', failed: 'failed' };
const GONE = new Set(['destroyed', 'destroying']);

export class FlyMachinesError extends Error {
  constructor(message, { status, body } = {}) { super(message); this.name = 'FlyMachinesError'; this.status = status; this.body = body; }
}

/**
 * options: { pool, app, appPattern (RegExp, required), image (pinned by digest), region,
 *            guest: { cpu_kind, cpus, memory_mb }, env, services, init, files,
 *            idle: 'stop' | 'suspend', keepStopped = 2, token, fetch, api, org (to create the app) }
 */
export function flyMachinesBackend(options) {
  const pool = checkPoolName(options.pool);
  const { app, appPattern, image, region = 'iad', guest = { cpu_kind: 'shared', cpus: 1, memory_mb: 256 } } = options;
  if (!(appPattern instanceof RegExp)) throw new TypeError('appPattern is required: the apps this pool may use.');
  if (!APP.test(app ?? '') || !appPattern.test(app)) throw new TypeError(`App ${app} is not allowed by appPattern.`);
  if (!IMAGE.test(image ?? '')) throw new TypeError('image must be pinned by digest (name@sha256:...).');
  if (!REGION.test(region)) throw new TypeError('region must be a three-letter Fly region.');
  if (!options.token) throw new TypeError('token is required (a Fly API token for this app or org).');
  const idle = options.idle ?? 'stop';
  if (!['stop', 'suspend'].includes(idle)) throw new TypeError("idle must be 'stop' or 'suspend'.");
  const keepStopped = options.keepStopped ?? 2;
  const fetchFn = options.fetch ?? globalThis.fetch;
  const api = (options.api ?? FLY_MACHINES_API).replace(/\/$/, '');
  const sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));

  async function call(method, path, body, { okStatuses = [200, 201, 202] } = {}) {
    const response = await fetchFn(`${api}${path}`, {
      method,
      headers: { Authorization: `Bearer ${options.token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
    if (!okStatuses.includes(response.status)) {
      throw new FlyMachinesError(`Fly ${method} ${path.replace(/\?.*$/, '')} answered ${response.status}`, { status: response.status, body: typeof parsed === 'string' ? parsed.slice(0, 500) : parsed });
    }
    return parsed;
  }

  const mine = machine => machine?.config?.metadata?.factory_pool === pool && !GONE.has(machine.state);
  const replicaOf = machine => ({ id: machine.id, state: STATE[machine.state] ?? 'starting', where: machine.region, flyState: machine.state, createdAt: machine.created_at });

  async function list() {
    const machines = await call('GET', `/apps/${app}/machines?metadata.factory_pool=${encodeURIComponent(pool)}`);
    return (Array.isArray(machines) ? machines : []).filter(mine);
  }

  async function waitFor(id, state, timeoutS = 60) {
    // The wait endpoint returns when the machine reaches the state (or times out with 408).
    await call('GET', `/apps/${app}/machines/${id}/wait?state=${state}&timeout=${timeoutS}`, undefined, { okStatuses: [200, 408] });
  }

  function config() {
    const value = {
      image, guest, metadata: { factory_pool: pool }, restart: { policy: 'no' }, auto_destroy: false,
      env: options.env ?? {},
    };
    if (options.services) value.services = options.services;
    if (options.init) value.init = options.init;
    if (options.files) value.files = options.files;
    return value;
  }

  return {
    kind: 'fly-machines',
    describe: () => ({ kind: 'fly-machines', pool, app, region, image, guest, idle }),

    async ensureApp() {
      const existing = await call('GET', `/apps/${app}`, undefined, { okStatuses: [200, 404] });
      if (existing && existing.name === app) return { created: false };
      if (!options.org) throw new TypeError('The app does not exist and no org was given to create it in.');
      await call('POST', '/apps', { app_name: app, org_slug: options.org });
      return { created: true };
    },

    async observe() { return summarize((await list()).map(replicaOf)); },

    async scaleTo(n) {
      if (!Number.isSafeInteger(n) || n < 0) throw new TypeError('scaleTo needs a whole number of at least 0.');
      const machines = await list();
      const running = machines.filter(m => ['started', 'starting', 'created', 'replacing'].includes(m.state));
      const resting = machines.filter(m => ['stopped', 'suspended'].includes(m.state));
      const started = [], stopped = [], created = [], removed = [];
      if (running.length < n) {
        for (const machine of resting) {
          if (running.length + started.length >= n) break;
          // A parked machine is tied to its host, and a full host refuses the start: try the next one, else make a new one.
          try { await call('POST', `/apps/${app}/machines/${machine.id}/start`); }
          catch (error) { if (error instanceof FlyMachinesError) continue; throw error; }
          started.push(machine.id);
        }
        for (let i = running.length + started.length; i < n; i++) {
          const machine = await call('POST', `/apps/${app}/machines`, { region, config: config(), name: `${pool}-${Date.now().toString(36)}-${i}` });
          created.push(machine.id);
        }
        for (const id of [...started, ...created]) await waitFor(id, 'started');
      } else if (running.length > n) {
        // Newest first: the oldest replicas have the warmest caches.
        const extra = [...running].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at))).slice(0, running.length - n);
        for (const machine of extra) {
          await call('POST', `/apps/${app}/machines/${machine.id}/${idle}`);
          stopped.push(machine.id);
        }
        for (const id of stopped) await waitFor(id, idle === 'suspend' ? 'suspended' : 'stopped');
      }
      // Keep a few stopped machines for fast restarts; remove the rest (their disks cost money).
      const after = await list();
      const restingNow = after.filter(m => ['stopped', 'suspended'].includes(m.state));
      for (const machine of restingNow.slice(keepStopped)) {
        await call('DELETE', `/apps/${app}/machines/${machine.id}?force=true`);
        removed.push(machine.id);
      }
      const seen = summarize((await list()).map(replicaOf));
      return { ...seen, started: [...started, ...created], created, stopped, removed };
    },

    async retire({ deleteApp = false } = {}) {
      const removed = [];
      for (const machine of await list()) {
        await call('DELETE', `/apps/${app}/machines/${machine.id}?force=true`);
        removed.push(machine.id);
      }
      let left = await list();
      for (let i = 0; i < 30 && left.length; i++) { await sleep(2000); left = await list(); }
      if (left.length) throw new FlyMachinesError(`${left.length} machine(s) of pool ${pool} are still there a minute after they were deleted.`);
      if (deleteApp) await call('DELETE', `/apps/${app}`, undefined, { okStatuses: [200, 202, 204, 404] });
      return { removed, appDeleted: deleteApp };
    },
  };
}
