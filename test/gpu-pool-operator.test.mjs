import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  autoscalePolicy,
  createGpuPoolOperator,
  readGpuPoolStatus,
  rendezvousRank,
  runpodModelsBackend,
} from '../src/pools/index.mjs';
import { GPU_KEY, call, startFakeUpstream } from './support/fake-upstream.mjs';

const chatBody = (extra = {}) => ({ model: 'qwen4', messages: [{ role: 'user', content: 'hi' }], ...extra });

/**
 * A RunPod-shaped replica model backed by a real local HTTP upstream (startFakeUpstream),
 * so GpuPoolOperator drives real HTTP traffic through startModelRouter + slowLane + runpodModelsBackend.
 */
function httpReplicaModel(name, profile, startServer, { bootTicks = 0 } = {}) {
  let phase = 'off';
  let launch = null;
  let server = null;
  let busy = false;
  let releaseBoot = null;
  let readyGate = null;
  const calls = [];

  return {
    get busy() { return busy; },
    get launch() { return launch; },
    get server() { return server; },
    calls,
    releaseBoot() {
      const fn = releaseBoot;
      releaseBoot = null;
      fn?.();
    },
    status: () => ({
      phase,
      podId: ['off', 'retired'].includes(phase) ? null : name,
      gpu: 'H200',
      placement: 'SECURE',
    }),
    endpoint() {
      if (phase !== 'ready' || !server) throw new Error('not verified');
      return {
        baseUrls: [server.url],
        gpu: 'H200',
        usdPerHourPerReplica: 3.59,
        inputModalities: launch === 'v2' ? ['text', 'image'] : ['text'],
      };
    },
    async key() { return GPU_KEY; },
    async refresh() { return this.status(); },
    async deploy() {
      busy = true;
      calls.push(['deploy', profile.version]);
      try {
        if (bootTicks > 0) {
          readyGate = new Promise(resolve => { releaseBoot = resolve; });
          await readyGate;
        }
        if (!server) server = await startServer(name);
        launch = profile.version;
        phase = 'ready';
        return this.status();
      } finally { busy = false; }
    },
    async stop() {
      busy = true;
      calls.push(['stop']);
      try {
        phase = 'stopped';
        return this.status();
      } finally { busy = false; }
    },
    async retire() {
      busy = true;
      calls.push(['retire']);
      try {
        phase = 'retired';
        launch = null;
        if (server) { const s = server; server = null; await s.close(); }
        return this.status();
      } finally { busy = false; }
    },
    async launchDrift() {
      if (!launch || !['ready', 'stopped'].includes(phase)) return null;
      return launch === profile.version ? null : `runs ${launch}; new pods run ${profile.version}`;
    },
  };
}

test('GpuPoolOperator: cold start queues cleanly, wakes scale-up, enforces slow-lane order, rolls v1->v2 and scales back to zero', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-gpu-pool-'));

  const servers = [];
  const startServer = async id => {
    const fake = await startFakeUpstream({ key: GPU_KEY, delayMs: 25, tickMs: 5 });
    fake.id = id;
    servers.push(fake);
    return fake;
  };
  t.after(async () => { await Promise.all(servers.map(s => s.close().catch(() => {}))); });

  let now = 1_700_000_000_000;
  const profile = { version: 'v1' };
  const models = ['pod-a', 'pod-b', 'pod-c'].map(id => httpReplicaModel(id, profile, startServer, { bootTicks: 1 }));
  const burst = runpodModelsBackend({ models, keepStopped: 2, drainMs: 0, clock: () => now });

  const pool = createGpuPoolOperator({
    directory: dir,
    burst,
    policy: autoscalePolicy({ seatsPerReplica: 1, targetFill: 1, burstMin: 0, burstMax: 2, scaleDownAfterS: 60 }),
    tiers: { worker: { rank: 1, heavyAt: 100 } },
    reserveForNormal: 0,
    now: () => now,
  });
  await pool.start();
  // In this order: stopping writes the pool's state once more.
  t.after(async () => { await pool.stop(); rmSync(dir, { recursive: true, force: true }); });

  // 1. Pre-charge heavy user above heavyAt so priority ordering is testable on cold start.
  pool.lane.charge('heavy-user', 500);
  const auth = { authorization: `Bearer ${pool.clientKey}` };

  // Build validated modelProvider for workers: two sticky task slots pointing at the stable router URL.
  const provider = pool.modelProvider({ id: 'selfhosted', envKey: 'SELF_HOSTED_KEY', model: 'qwen4', slots: 2 });
  assert.equal(provider.baseUrls.length, 2);
  assert.ok(provider.baseUrls[0].startsWith(`${pool.url}/t/slot-0/v1`));

  // 2. Pool starts at 0 GPUs (capacity 0). Heavy arrives BEFORE normal while cold.
  await pool.tick();
  assert.equal(pool.status().lane.capacity, 0);
  assert.equal(pool.status().endpoints.length, 0);

  const completedOrder = [];
  const heavyReq = call(`${provider.baseUrls[0]}/chat/completions`, {
    headers: { ...auth, 'x-factory-user': 'heavy-user', 'x-factory-tier': 'worker' },
    body: chatBody(),
  }).then(res => { completedOrder.push('heavy'); return res; });

  for (let i = 0; i < 50 && pool.lane.demand().slowQueued < 1; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(pool.lane.demand().slowQueued, 1);

  const normalReq = call(`${provider.baseUrls[1]}/chat/completions`, {
    headers: { ...auth, 'x-factory-user': 'normal-user', 'x-factory-tier': 'worker' },
    body: chatBody(),
  }).then(res => { completedOrder.push('normal'); return res; });

  for (let i = 0; i < 50 && pool.lane.demand().queued < 1; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(pool.lane.demand().queued, 1);

  // 3. Reconcile sees queued work and starts pod-a in the background; neither request 503s while booting.
  let status = await pool.tick();
  assert.equal(status.decision.burst, 1);
  assert.deepEqual(status.applied.started, ['r1']);
  assert.equal(status.lane.capacity, 0, 'capacity stays 0 until a pod is actually ready');
  status = await pool.tick();
  assert.equal(status.observed.burst.starting, 1);
  assert.equal(status.lane.capacity, 0);

  // Release pod-a boot -> ready -> next tick registers endpoint BEFORE opening capacity!
  models[0].releaseBoot();
  await burst.settle();
  status = await pool.tick();
  assert.equal(status.endpoints.length, 1);
  assert.equal(status.endpoints[0].id, 'r1');
  assert.deepEqual(status.inputModalities, ['text']);
  assert.equal(status.lane.capacity, 1);

  const [heavyRes, normalRes] = await Promise.all([heavyReq, normalReq]);
  assert.equal(normalRes.status, 200);
  assert.equal(heavyRes.status, 200);
  assert.deepEqual(completedOrder, ['normal', 'heavy'], 'normal user ran ahead of heavy user on 1 seat');
  assert.ok(pool.lane.usage('normal-user', 'worker').score > 0, 'real tokens charged to slow lane');

  // Verify status.json on disk contains zero keys and zero upstream URLs.
  const diskStatus = readGpuPoolStatus(dir);
  const rawDiskStatus = readFileSync(join(dir, 'pool', 'status.json'), 'utf8');
  assert.equal(diskStatus.endpoints[0].id, 'r1');
  assert.equal(rawDiskStatus.includes(GPU_KEY), false, 'GPU key is never written to status.json');
  assert.equal(rawDiskStatus.includes(pool.clientKey), false, 'client key is never written to status.json');

  // 4. Rolling profile change (v1 -> v2): pod-b boots beside pod-a while requests keep succeeding at the SAME URL.
  profile.version = 'v2';
  now += 600_000;
  status = await pool.tick();
  assert.equal(status.observed.burst.ready, 1);
  assert.equal(status.observed.burst.starting, 1);
  // While pod-b boots, requests still route smoothly to pod-a.
  const duringRoll = await call(`${provider.baseUrls[1]}/chat/completions`, { headers: auth, body: chatBody() });
  assert.equal(duringRoll.status, 200);
  models[1].releaseBoot();
  await burst.settle();
  status = await pool.tick();
  await burst.settle();
  status = await pool.tick();
  assert.deepEqual(status.endpoints.map(e => e.id), ['r2'], 'front door switched seamlessly to v2 pod');
  assert.deepEqual(status.inputModalities, ['text', 'image']);
  const afterRoll = await call(`${provider.baseUrls[1]}/chat/completions`, { headers: auth, body: chatBody() });
  assert.equal(afterRoll.status, 200);

  // 5. Idle scale-down back to 0 GPUs (verifies non-autoDrain reconcile does NOT stall).
  now += 1_000;
  await pool.tick(); // starts scaleDownAfterS timer
  now += 61_000;
  status = await pool.tick();
  await burst.settle();
  status = await pool.tick();
  assert.equal(status.decision.burst, 0);
  assert.equal(status.observed.burst.ready + status.observed.burst.starting, 0);
  assert.equal(status.endpoints.length, 0);
  assert.equal(status.lane.capacity, 0);

  // 6. Restart operator after 6 hours (one half-life): persisted heavy-user scores load decayed by 50%.
  const scoreBefore = pool.lane.usage('heavy-user', 'worker').score;
  await pool.stop();
  now += 6 * 3600 * 1000;
  const restarted = createGpuPoolOperator({
    directory: dir,
    burst,
    policy: autoscalePolicy({ seatsPerReplica: 1, burstMin: 0, burstMax: 2, scaleDownAfterS: 60 }),
    tiers: { worker: { rank: 1, heavyAt: 100 } },
    router: false,
    now: () => now,
  });
  const scoreAfter = restarted.lane.usage('heavy-user', 'worker').score;
  assert.ok(Math.abs(scoreAfter - scoreBefore / 2) < 5, `expected ~${scoreBefore / 2}, got ${scoreAfter}`);
  await restarted.retire();
});

test('GpuPoolOperator: run() loop wakes immediately on incoming cold request without waiting intervalMs', async t => {
  const fake = await startFakeUpstream({ key: GPU_KEY, delayMs: 10, tickMs: 2 });
  t.after(() => fake.close());

  let replicas = 0;
  const burst = {
    servesOnDemand: false,
    async observe() {
      return {
        ready: replicas, starting: 0, stopped: 0, failed: 0,
        replicas: replicas ? [{ id: 'r1', state: 'ready', where: 'local' }] : [],
      };
    },
    async scaleTo(n) { replicas = n; return { ready: replicas, started: n ? ['r1'] : [], stopped: n ? [] : ['r1'] }; },
    async retire() { replicas = 0; return { removed: [] }; },
    async endpoints() { return replicas ? [{ id: 'r1', baseUrl: fake.url, key: GPU_KEY }] : []; },
  };

  const pool = createGpuPoolOperator({
    burst,
    policy: autoscalePolicy({ seatsPerReplica: 2, burstMin: 0, burstMax: 2, scaleDownAfterS: 60 }),
    intervalMs: 60_000, // huge interval — must wake immediately on demand!
    startingIntervalMs: 50,
  });
  await pool.start();
  const ac = new AbortController();
  const loop = pool.run({ signal: ac.signal });
  t.after(async () => { ac.abort(); await loop; });

  // Wait for first idle tick to settle.
  for (let i = 0; i < 50 && pool.ticks < 1; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(replicas, 0);

  const startedAt = Date.now();
  const res = await call(`${pool.url}/v1/chat/completions`, {
    headers: { authorization: `Bearer ${pool.clientKey}` },
    body: chatBody(),
  });
  const elapsed = Date.now() - startedAt;
  assert.equal(res.status, 200);
  assert.equal(replicas, 1);
  assert.ok(elapsed < 5000, `expected immediate demand wakeup, took ${elapsed}ms`);
});

test('GpuPoolOperator: servesOnDemand backend with staticEndpoints opens capacity cleanly', async t => {
  const fake = await startFakeUpstream({ key: GPU_KEY, delayMs: 10, tickMs: 2 });
  t.after(() => fake.close());

  let floor = 0;
  const burst = {
    servesOnDemand: true,
    async observe() { return { ready: floor, starting: 0, stopped: 0, failed: 0, replicas: [] }; },
    async scaleTo(n) { floor = n; return { ready: floor, started: [], stopped: [] }; },
    async retire() { floor = 0; return { removed: [] }; },
  };

  const pool = createGpuPoolOperator({
    burst,
    staticEndpoints: [{ id: 'modal', url: fake.url, key: GPU_KEY }],
    policy: autoscalePolicy({ seatsPerReplica: 2, burstMin: 0, burstMax: 3, scaleDownAfterS: 60 }),
  });
  await pool.start();
  t.after(() => pool.stop());

  // Cold Modal endpoint: request queues, tick triggers scaleTo(1) + opens capacity via servesOnDemand.
  const pending = call(`${pool.url}/v1/chat/completions`, {
    headers: { authorization: `Bearer ${pool.clientKey}` },
    body: chatBody(),
  });
  for (let i = 0; i < 50 && pool.lane.demand().queued < 1; i++) await new Promise(r => setTimeout(r, 10));
  await pool.tick();
  const res = await pending;
  assert.equal(res.status, 200);
  assert.equal(floor, 1);
});

// A backend that counts what is asked of it; `endpoints` gives it addresses of its own.
function countingBurst(extra = {}) {
  const burst = {
    n: 0, observed: 0, scales: [],
    async observe() { burst.observed += 1; return { ready: burst.n, starting: 0, stopped: 0, failed: 0, replicas: [] }; },
    async scaleTo(n) { burst.scales.push(n); burst.n = n; return { ready: n, started: [], stopped: [] }; },
    async retire() { burst.n = 0; return { removed: [] }; },
    ...extra,
  };
  return burst;
}
const upstream = async (t, options = {}) => { const fake = await startFakeUpstream({ key: GPU_KEY, delayMs: 1, tickMs: 1, ...options }); t.after(() => fake.close()); return fake; };
const ask = (pool, path = '/v1', extra = {}) => call(`${pool.url}${path}/chat/completions`, { headers: { authorization: `Bearer ${pool.clientKey}` }, body: chatBody(extra) });
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test('GpuPoolOperator: retire() waits for a control step under way, so no GPU is started behind it', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const burst = countingBurst();
  const observe = burst.observe;
  burst.observe = async () => { const seen = await observe(); await gate; return seen; };
  const pool = createGpuPoolOperator({ burst, policy: { seatsPerReplica: 1, burstMin: 1, burstMax: 2 }, router: false });
  const tick = pool.tick(), retired = pool.retire();
  const during = pool.tick();
  release();
  await Promise.all([tick, retired, during]);
  assert.equal(burst.n, 0);
  assert.deepEqual(burst.scales, [1]);
});

test('GpuPoolOperator: requests a warm pool serves at once do not each cost a control step', async t => {
  const fake = await upstream(t);
  const burst = countingBurst({ async endpoints() { return burst.n ? [{ id: 'r1', baseUrl: fake.url, key: GPU_KEY }] : []; } });
  const pool = createGpuPoolOperator({ burst, policy: { seatsPerReplica: 50, burstMin: 1, burstMax: 1 }, intervalMs: 60_000 });
  await pool.start();
  const ac = new AbortController(), loop = pool.run({ signal: ac.signal });
  t.after(async () => { ac.abort(); await loop; });
  for (let i = 0; i < 100 && pool.lane.snapshot().capacity === 0; i++) await pause(10);
  const before = burst.observed;
  for (let i = 0; i < 20; i++) assert.equal((await ask(pool)).status, 200);
  assert.ok(burst.observed - before <= 1, `${burst.observed - before} steps for 20 requests`);
});

test('GpuPoolOperator: a fixed machine serves from its static address while no burst pod is up yet', async t => {
  const fixed = await upstream(t), pod = await upstream(t);
  let up = false; // the burst pod is wanted from the start, but not serving yet
  const burst = countingBurst({ async endpoints() { return up ? [{ id: 'r1', baseUrl: pod.url, key: GPU_KEY, inputModalities: ['text', 'image'] }] : []; },
    async inputModalities() { return up ? ['text', 'image'] : null; } });
  const pool = createGpuPoolOperator({ burst, staticEndpoints: [{ id: 'own', url: fixed.url, key: GPU_KEY, inputModalities: ['text'] }],
    policy: { seatsPerReplica: 4, targetFill: 1, baseline: 1, burstMin: 1, burstMax: 2 } });
  await pool.start();
  t.after(() => pool.stop());
  let status = await pool.tick();
  assert.deepEqual([status.lane.capacity, status.endpoints.map(e => e.id)], [4, ['base-own']]);
  assert.equal((await ask(pool)).status, 200);
  assert.equal(fixed.requests.length, 1);
  up = true;
  status = await pool.tick();
  assert.deepEqual([status.lane.capacity, status.endpoints.map(e => e.id)], [8, ['base-own', 'r1']]);
  assert.deepEqual(status.inputModalities, ['text'], 'what every machine reads');
});

test('GpuPoolOperator: state files that cannot be written are a reported problem, not the end of the loop', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'factory-gpu-pool-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const burst = countingBurst(), lines = [];
  const pool = createGpuPoolOperator({ burst, directory: dir, router: false, policy: { seatsPerReplica: 1, burstMin: 1, burstMax: 1 }, log: line => lines.push(line) });
  await pool.tick();
  rmSync(join(dir, 'pool'), { recursive: true, force: true });
  await pool.tick();
  assert.equal(readGpuPoolStatus(dir).ticks, 2, 'a deleted folder is made again');
  rmSync(join(dir, 'pool'), { recursive: true, force: true });
  writeFileSync(join(dir, 'pool'), 'a file where the folder was');
  for (let i = 0; i < 2; i++) assert.match((await pool.tick()).problems.join(), /State files could not be written/);
  assert.equal(lines.filter(line => /could not be written/.test(line)).length, 1, 'said once');
  await pool.stop();
});

test('GpuPoolOperator: run() without a router keeps the process alive between steps', () => {
  const script = `import { createGpuPoolOperator } from ${JSON.stringify(new URL('../src/pools/index.mjs', import.meta.url).href)};
    const none = { ready: 0, starting: 0, stopped: 0, failed: 0, replicas: [] };
    const pool = createGpuPoolOperator({ router: false, intervalMs: 50, startingIntervalMs: 10, policy: { seatsPerReplica: 1, burstMax: 1 },
      burst: { async observe() { if (pool.ticks >= 3) pool.stop(); return none; }, async scaleTo() {}, async retire() {} } });
    await pool.run(); console.log('steps ' + pool.ticks);`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 30_000 });
  assert.equal(result.stdout.trim(), 'steps 3', result.stderr);
});

test('GpuPoolOperator: one failed answer takes a GPU out for a moment, not for good, and never refuses a pool with one GPU', async t => {
  const a = await upstream(t), b = await upstream(t);
  const burst = countingBurst({ async endpoints() { return [{ id: 'r1', baseUrl: a.url, key: GPU_KEY }, { id: 'r2', baseUrl: b.url, key: GPU_KEY }].slice(0, burst.n); } });
  burst.n = 2;
  const pool = createGpuPoolOperator({ burst, policy: { seatsPerReplica: 8, burstMin: 2, burstMax: 2 }, timeouts: { downMs: 40 } });
  await pool.start();
  t.after(() => pool.stop());
  await pool.tick();
  a.options.status = 500;
  for (let i = 0; i < 6; i++) assert.equal((await ask(pool, `/t/warm-${i}/v1`)).status, 200);
  a.options.status = 200;
  const before = a.requests.length;
  await pause(60);
  for (let i = 0; i < 30; i++) assert.equal((await ask(pool, `/t/new-${i}/v1`)).status, 200);
  assert.ok(a.requests.length - before > 3, `r1 got ${a.requests.length - before} of 30 new tasks after it recovered`);

  const lonely = createGpuPoolOperator({ burst: countingBurst({ n: 1, async endpoints() { return [{ id: 'r1', baseUrl: a.url, key: GPU_KEY }]; } }), policy: { seatsPerReplica: 8, burstMin: 1, burstMax: 1 } });
  await lonely.start();
  t.after(() => lonely.stop());
  await lonely.tick();
  a.options.status = 500;
  assert.equal((await ask(lonely)).status, 502);
  a.options.status = 200;
  assert.equal((await ask(lonely)).status, 200, 'the only GPU is tried again at once');
  assert.throws(() => lonely.modelProvider({ taskIds: ['has space'] }), /task id/);
});

test('GpuPoolOperator: scaling down never cuts an answer short', async t => {
  let now = 0;
  const models = ['pod-a', 'pod-b'].map(id => httpReplicaModel(id, { version: 'v1' }, () => upstream(t, { delayMs: 600, tickMs: 20 })));
  for (const model of models) { const stop = model.stop; model.stop = async () => { await model.server.close(); return stop.call(model); }; }
  const burst = runpodModelsBackend({ models, keepStopped: 2, clock: () => now });
  const pool = createGpuPoolOperator({ burst, policy: { seatsPerReplica: 4, targetFill: 1, burstMax: 2, scaleDownAfterS: 60 }, now: () => now });
  await pool.start();
  t.after(() => pool.stop());
  await burst.scaleTo(2); await burst.settle(); await pool.tick();
  const task = Array.from({ length: 50 }, (_, i) => `t${i}`).find(id => rendezvousRank(id, ['r1', 'r2'])[0] === 'r2');
  const answer = ask(pool, `/t/${task}/v1`);
  for (let i = 0; i < 100 && !models[1].server.requests.length; i++) await pause(5);
  await pool.tick(); now += 61_000;
  assert.deepEqual((await pool.tick()).applied.stopped, ['r1'], 'the pod without work goes');
  await burst.settle();
  assert.equal((await answer).status, 200);
  assert.equal(models[1].status().phase, 'ready');
});
