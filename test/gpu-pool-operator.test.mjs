import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  autoscalePolicy,
  createGpuPoolOperator,
  readGpuPoolStatus,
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
  t.after(() => rmSync(dir, { recursive: true, force: true }));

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
  t.after(() => pool.stop());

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
