import test from 'node:test';
import assert from 'node:assert/strict';
import {
  autoscalePolicy, decide, warmFloor, adviseBaseline, ladderStep, commitCount, needFromSeats,
  createSlowLane, reconcile, flyMachinesBackend, sshDockerBackend, shellQuote, modalFunctionsBackend,
} from '../src/pools/index.mjs';

const DIGEST = `registry.example/app@sha256:${'b'.repeat(64)}`;
const T0 = Date.UTC(2026, 11, 12, 12, 0, 0);

// ---------- autoscale ----------

test('policy rejects unknown fields, bad fills and half a money ceiling', () => {
  assert.throws(() => autoscalePolicy({ seatsPerReplica: 4, burstMax: 3, typo: 1 }), /Unknown autoscale field/);
  assert.throws(() => autoscalePolicy({ seatsPerReplica: 4, burstMax: 3, targetFill: 0 }), /targetFill/);
  assert.throws(() => autoscalePolicy({ seatsPerReplica: 4, burstMax: 3, maxBurstUsdPerHour: 5 }), /money ceiling/);
  assert.throws(() => autoscalePolicy({ seatsPerReplica: 4, burstMax: 1, burstMin: 2 }), /burstMin/);
});

test('scales up at once and down only after the wait', () => {
  const policy = autoscalePolicy({ seatsPerReplica: 10, burstMax: 10, targetFill: 0.5, scaleDownAfterS: 300 });
  const up = decide(policy, { demand: 12 }, {}, T0);
  assert.equal(up.burst, 3); // 12 / 0.5 = 24 seats -> 3 replicas
  assert.equal(up.change, 3);
  const early = decide(policy, { demand: 0, burstReady: 3 }, up.state, T0 + 1000);
  assert.equal(early.change, 0);
  assert.equal(early.reason, 'waiting-to-scale-down');
  const later = decide(policy, { demand: 0, burstReady: 3 }, early.state, T0 + 301_000);
  assert.equal(later.burst, 0);
  assert.equal(later.change, -3);
  // Replicas that linger after the decision (Modal's idle window) are draining, not a new wait.
  const draining = decide(policy, { demand: 0, burstReady: 2 }, later.state, T0 + 303_000);
  assert.equal(draining.reason, 'draining');
  assert.equal(draining.change, 0);
  assert.equal(decide(policy, { demand: 12, burstReady: 2 }, draining.state, T0 + 304_000).burst, 3, 'new demand scales up at once');
});

test('keeps replicas that hold running work and respects the money ceiling', () => {
  const policy = autoscalePolicy({ seatsPerReplica: 4, burstMax: 10, burstUsdPerHour: 2, maxBurstUsdPerHour: 4 });
  const d = decide(policy, { demand: 0, queued: 40 }, {}, T0);
  assert.equal(d.burst, 2);
  assert.equal(d.reason, 'money-ceiling');
  const holding = decide(policy, { demand: 12, burstReady: 3 }, {}, T0);
  assert.equal(holding.burst, 3, 'running work keeps its seats even above the money ceiling');
});

test('slow-lane demand rides on existing capacity, but never waits on nothing', () => {
  const policy = autoscalePolicy({ seatsPerReplica: 4, burstMax: 5 });
  assert.equal(decide(policy, { demand: 0, slowQueued: 20, burstReady: 1 }, {}, T0).burst, 1);
  const cold = decide(policy, { demand: 0, slowQueued: 3 }, {}, T0);
  assert.equal(cold.burst, 1);
  assert.equal(cold.reason, 'never-block');
  const capped = autoscalePolicy({ seatsPerReplica: 4, burstMax: 5, burstUsdPerHour: 3, maxBurstUsdPerHour: 0 });
  assert.equal(decide(capped, { demand: 2 }, {}, T0).burst, 1, 'a zero money ceiling still never blocks');
  const withSlow = autoscalePolicy({ seatsPerReplica: 4, burstMax: 5, burstForSlowLane: true, targetFill: 1 });
  assert.equal(decide(withSlow, { demand: 0, slowQueued: 12 }, {}, T0).burst, 3);
});

test('warm windows keep a floor in their time zone', () => {
  const policy = autoscalePolicy({ seatsPerReplica: 4, burstMax: 5, warmWindows: [{ from: '12:00', to: '14:00', burstMin: 2, timeZone: 'Europe/Berlin' }] });
  assert.equal(warmFloor(policy, T0), 2); // 13:00 in Berlin
  assert.equal(warmFloor(policy, T0 + 3 * 3600_000), 0);
  assert.equal(decide(policy, { demand: 0 }, {}, T0).reason, 'warm-window');
});

// ---------- ladder ----------

test('the advisor buys fixed machines only for a steady floor', () => {
  const hours = 24 * 14;
  const steady = Array.from({ length: hours }, (_, h) => (h % 24 < 8 ? 1 : 3));
  const prices = { fixedMonthlyUsd: 200, burstHourlyUsd: 1 };
  const advice = adviseBaseline({ hourlyNeed: steady, prices });
  assert.equal(advice.enoughHistory, true);
  // Machine 1 is needed all 730 h ($730 burst vs $200 fixed): buy. Machines 2-3 run 2/3 of hours ($487 > $200): buy too.
  assert.equal(advice.best, 3);
  const spiky = Array.from({ length: hours }, (_, h) => (h % 24 === 20 ? 6 : 0));
  assert.equal(adviseBaseline({ hourlyNeed: spiky, prices }).best, 0);
  assert.equal(adviseBaseline({ hourlyNeed: [1, 2], prices }).enoughHistory, false);
});

test('ladder steps need patience both ways, and commitments follow the 90-day low', () => {
  assert.equal(ladderStep({ dailyBest: Array(14).fill(2), current: 1 }).move, 'add');
  assert.equal(ladderStep({ dailyBest: [...Array(13).fill(2), 1], current: 1 }).move, 'hold');
  assert.equal(ladderStep({ dailyBest: Array(30).fill(0), current: 2 }).move, 'release');
  assert.equal(ladderStep({ dailyBest: Array(29).fill(0), current: 2 }).move, 'hold');
  assert.equal(commitCount({ dailyBest: [...Array(89).fill(4), 2] }), 2);
  assert.equal(commitCount({ dailyBest: Array(30).fill(4) }), 0);
  assert.deepEqual(needFromSeats([7, 14], { seatsPerReplica: 10, targetFill: 0.7 }).map(n => Math.round(n)), [1, 2]);
});

// ---------- slow lane ----------

function clock() {
  let t = T0;
  return { now: () => t, advance: s => { t += s * 1000; } };
}

const TIERS = { free: { rank: 0, heavyAt: 100 }, plus: { rank: 1, heavyAt: 1000 } };

test('every request is admitted; heavy users wait behind normal users', async () => {
  const c = clock();
  const lane = createSlowLane({ capacity: 1, tiers: TIERS, now: c.now });
  lane.charge('heavy', 5000);
  assert.equal(lane.usage('heavy', 'plus').lane, 'slow');
  const order = [];
  const first = await lane.acquire({ user: 'a', tier: 'plus' });
  const heavy = lane.acquire({ user: 'heavy', tier: 'plus' }).then(t => { order.push('heavy'); return t; });
  const light = lane.acquire({ user: 'b', tier: 'free' }).then(t => { order.push('b'); return t; });
  assert.deepEqual(lane.demand(), { demand: 1, queued: 1, slowDemand: 0, slowQueued: 1 });
  first.release(10);
  const b = await light;
  assert.equal(b.lane, 'normal');
  b.release(10);
  const h = await heavy;
  assert.equal(h.lane, 'slow');
  h.release(10);
  assert.deepEqual(order, ['b', 'heavy']);
  assert.equal(lane.snapshot().totals.admitted, 3);
});

test('higher tiers go first in the normal lane, oldest first within a tier', async () => {
  const c = clock();
  const lane = createSlowLane({ capacity: 1, tiers: TIERS, now: c.now });
  const hold = await lane.acquire({ user: 'x', tier: 'free' });
  const order = [];
  const wait = (user, tier) => lane.acquire({ user, tier }).then(t => { order.push(user); t.release(); });
  const all = [wait('f1', 'free'), wait('p1', 'plus'), wait('f2', 'free'), wait('p2', 'plus')];
  hold.release();
  await Promise.all(all);
  assert.deepEqual(order, ['p1', 'p2', 'f1', 'f2']);
});

test('the heavy-use score fades: users return to the normal lane by themselves', () => {
  const c = clock();
  const lane = createSlowLane({ capacity: 1, tiers: TIERS, halfLifeS: 3600, now: c.now });
  lane.charge('u', 400);
  const before = lane.usage('u', 'free');
  assert.equal(before.lane, 'slow');
  assert.equal(before.backInNormalLaneS, 7200); // 400 -> 100 takes two half-lives
  c.advance(7201);
  assert.equal(lane.usage('u', 'free').lane, 'normal');
  assert.equal(lane.usage('u', 'plus').lane, 'normal', 'the same score is fine for a bigger plan');
});

test('slow work never starves: after maxSlowWaitS it is served even when the pool stays busy', async () => {
  const c = clock();
  const lane = createSlowLane({ capacity: 1, tiers: TIERS, maxSlowWaitS: 60, halfLifeS: 1e9, now: c.now });
  lane.charge('heavy', 1e6);
  let ticket = await lane.acquire({ user: 'n0', tier: 'free' });
  let served = false;
  const heavy = lane.acquire({ user: 'heavy', tier: 'free' }).then(t => { served = true; return t; });
  // A steady stream of normal users keeps the single slot busy.
  for (let i = 1; i <= 5; i++) {
    const next = lane.acquire({ user: `n${i}`, tier: 'free' });
    c.advance(20);
    ticket.release();
    await Promise.resolve();
    if (served) break;
    ticket = await Promise.race([next, heavy.then(() => null)]) ?? null;
    if (!ticket) break;
  }
  const h = await heavy;
  assert.equal(h.lane, 'aged');
  assert.ok(h.waitedMs >= 60_000);
});

test('slow work uses idle capacity but leaves the normal reserve free', async () => {
  const c = clock();
  const lane = createSlowLane({ capacity: 3, reserveForNormal: 1, tiers: TIERS, now: c.now });
  lane.charge('h', 1e6);
  const tickets = [];
  for (let i = 0; i < 3; i++) lane.acquire({ user: 'h', tier: 'free' }).then(t => tickets.push(t));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(tickets.length, 2, 'two of three slots go to slow work, one stays for normal users');
  const normal = await lane.acquire({ user: 'n', tier: 'free' });
  assert.equal(normal.lane, 'normal');
  const one = createSlowLane({ capacity: 1, reserveForNormal: 5, tiers: TIERS, now: c.now });
  one.charge('h', 1e6);
  assert.equal((await one.acquire({ user: 'h', tier: 'free' })).lane, 'slow', 'a reserve never takes the last slot');
});

test('only the caller can cancel; unknown tiers are a programming error', async () => {
  const c = clock();
  const lane = createSlowLane({ capacity: 0, tiers: TIERS, now: c.now });
  const controller = new AbortController();
  const pending = lane.acquire({ user: 'u', tier: 'free', signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.throws(() => lane.acquire({ user: 'u', tier: 'gold' }), /Unknown tier/);
  const queued = lane.acquire({ user: 'u', tier: 'free' });
  lane.setCapacity(1);
  assert.equal((await queued).lane, 'normal');
});

test('run() charges the returned cost and scores survive export and restore', async () => {
  const c = clock();
  const lane = createSlowLane({ capacity: 2, tiers: TIERS, now: c.now });
  await lane.run({ user: 'u', tier: 'free' }, async () => ({ cost: 150 }));
  assert.equal(lane.usage('u', 'free').lane, 'slow');
  const saved = lane.exportScores();
  const again = createSlowLane({ capacity: 2, tiers: TIERS, now: c.now });
  again.restore(saved);
  assert.equal(again.usage('u', 'free').score, 150);
  again.prune(1000);
  assert.equal(again.usage('u', 'free').score, 0);
});

// ---------- Fly Machines backend (fake API) ----------

function fakeFly() {
  const machines = new Map();
  let n = 0;
  const calls = [];
  const fetch = async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    const method = init.method;
    calls.push(`${method} ${pathname}`);
    const json = (status, body) => ({ status, text: async () => JSON.stringify(body) });
    let m;
    if (method === 'GET' && (m = pathname.match(/^\/v1\/apps\/[^/]+\/machines$/))) {
      const pool = searchParams.get('metadata.factory_pool');
      return json(200, [...machines.values()].filter(x => x.config.metadata.factory_pool === pool));
    }
    if (method === 'POST' && /\/machines$/.test(pathname)) {
      const body = JSON.parse(init.body);
      const id = `m${++n}`;
      machines.set(id, { id, state: 'started', region: body.region, config: body.config, created_at: `2026-12-12T12:00:0${n}Z` });
      return json(200, machines.get(id));
    }
    if (method === 'POST' && (m = pathname.match(/machines\/([^/]+)\/(start|stop|suspend)$/))) {
      machines.get(m[1]).state = { start: 'started', stop: 'stopped', suspend: 'suspended' }[m[2]];
      return json(200, { ok: true });
    }
    if (method === 'GET' && /\/wait$/.test(pathname)) return json(200, { ok: true });
    if (method === 'DELETE' && (m = pathname.match(/machines\/([^/]+)$/))) { machines.delete(m[1]); return json(200, { ok: true }); }
    return json(404, { error: 'not found' });
  };
  return { fetch, machines, calls };
}

test('Fly backend refuses unpinned images and apps outside its pattern', () => {
  const base = { pool: 'voice', app: 'gs-pool', appPattern: /^gs-/, image: DIGEST, token: 't' };
  assert.throws(() => flyMachinesBackend({ ...base, image: 'nginx:latest' }), /pinned/);
  assert.throws(() => flyMachinesBackend({ ...base, app: 'velita' }), /not allowed/);
  assert.throws(() => flyMachinesBackend({ ...base, appPattern: undefined }), /appPattern/);
});

test('Fly backend scales 0 -> 3 -> 1 -> 2, restarting stopped machines first', async () => {
  const fly = fakeFly();
  fly.machines.set('other', { id: 'other', state: 'started', config: { metadata: { factory_pool: 'someone-else' } } });
  const pool = flyMachinesBackend({ pool: 'voice', app: 'gs-pool', appPattern: /^gs-/, image: DIGEST, token: 't', fetch: fly.fetch, keepStopped: 1 });
  assert.equal((await pool.observe()).ready, 0);
  const up = await pool.scaleTo(3);
  assert.equal(up.ready, 3);
  assert.equal(up.created.length, 3);
  const down = await pool.scaleTo(1);
  assert.equal(down.ready, 1);
  assert.equal(down.stopped.length, 2);
  assert.equal(down.removed.length, 1, 'only keepStopped machines stay parked');
  const again = await pool.scaleTo(2);
  assert.equal(again.created.length, 0, 'a parked machine is started before any new one is made');
  assert.equal(again.ready, 2);
  await pool.retire();
  assert.deepEqual([...fly.machines.keys()], ['other'], 'machines of other pools are never touched');
});

test('reconcile wires the slow lane, the policy and a backend together', async () => {
  const fly = fakeFly();
  const burst = flyMachinesBackend({ pool: 'llm', app: 'gs-pool', appPattern: /^gs-/, image: DIGEST, token: 't', fetch: fly.fetch });
  const lane = createSlowLane({ capacity: 0, tiers: TIERS });
  for (let i = 0; i < 5; i++) lane.acquire({ user: `u${i}`, tier: 'free' });
  const policy = autoscalePolicy({ seatsPerReplica: 4, burstMax: 4, targetFill: 1 });
  const step = await reconcile({ burst, policy, demand: lane.demand(), now: T0 });
  assert.equal(step.decision.burst, 2);
  assert.equal(step.applied.ready, 2);
  lane.setCapacity(step.applied.ready * 4);
  assert.equal(lane.demand().demand, 5);
});

// ---------- SSH + Docker backend (fake runner) ----------

function fakeHosts() {
  const containers = []; // { host, id, state, label, createdAt }
  let n = 0;
  const log = [];
  const run = async (host, argv) => {
    log.push(`${host.name}: ${argv.join(' ')}`);
    const [, cmd, ...rest] = argv;
    if (cmd === 'ps') {
      const label = rest[rest.indexOf('--filter') + 1].replace('label=', '');
      const rows = containers.filter(c => c.host === host.name && c.label === label);
      return { code: 0, stdout: rows.map(c => `${c.id}\t${c.state}\tname\t${c.createdAt}`).join('\n'), stderr: '' };
    }
    if (cmd === 'run') {
      const label = rest[rest.indexOf('--label') + 1];
      const id = `c${String(++n).padStart(11, '0')}`;
      containers.push({ host: host.name, id, state: 'running', label, createdAt: `2026-12-12 12:00:${String(n).padStart(2, '0')}` });
      return { code: 0, stdout: `${id}${'0'.repeat(52)}\n`, stderr: '' };
    }
    if (cmd === 'rm') {
      const i = containers.findIndex(c => c.host === host.name && c.id === rest.at(-1));
      if (i >= 0) containers.splice(i, 1);
      return { code: 0, stdout: '', stderr: '' };
    }
    return { code: 1, stdout: '', stderr: 'unknown' };
  };
  return { run, containers, log };
}

test('SSH backend spreads replicas over host slots and never exceeds them', async () => {
  const hosts = fakeHosts();
  hosts.containers.push({ host: 'a', id: 'foreign', state: 'running', label: 'factory.pool=other', createdAt: '' });
  const pool = sshDockerBackend({ pool: 'sandbox', image: DIGEST, hosts: [{ host: 'a', slots: 2 }, { host: 'b', slots: 1 }], run: hosts.run });
  assert.equal(pool.capacity(), 3);
  const up = await pool.scaleTo(5);
  assert.equal(up.ready, 3);
  assert.equal(up.short, 2, 'the backend says how many it could not place; the ladder adds hosts');
  assert.deepEqual(hosts.containers.filter(c => c.label === 'factory.pool=sandbox').map(c => c.host).sort(), ['a', 'a', 'b']);
  const down = await pool.scaleTo(1);
  assert.equal(down.ready, 1);
  await pool.retire();
  assert.equal(hosts.containers.length, 1, 'containers of other pools stay');
});

test('SSH backend quotes arguments and refuses unchecked hosts', () => {
  assert.equal(shellQuote("it's"), `'it'\\''s'`);
  assert.equal(shellQuote('label=factory.pool=x'), 'label=factory.pool=x');
  assert.equal(shellQuote('$(rm -rf /)'), `'$(rm -rf /)'`);
  assert.throws(() => sshDockerBackend({ pool: 'sandbox', image: DIGEST, hosts: [{ host: 'a; rm' }], run: async () => ({}) }), /Bad host/);
  assert.throws(() => sshDockerBackend({ pool: 'sandbox', image: DIGEST, hosts: [{ host: 'a' }] }), /knownHostsFile/);
});

// ---------- Modal backend (fake helper) ----------

test('Modal backend sets the warm floor and the ceiling, and reads live counts', async () => {
  const calls = [];
  let floor = 0;
  const helper = async argv => {
    calls.push(argv.join(' '));
    if (argv[0] === 'observe') return { runners: floor, backlog: 2, runningInputs: 1, headroom: 0 };
    const min = argv.indexOf('--min');
    if (min >= 0) floor = Number(argv[min + 1]);
    return { settings: { min_containers: floor } };
  };
  assert.throws(() => modalFunctionsBackend({ pool: 'llm', app: 'velita', appPattern: /^gs-/, function: 'serve', helper }), /not allowed/);
  const pool = modalFunctionsBackend({ pool: 'llm', app: 'gs-pool', appPattern: /^gs-/, function: 'serve', helper, scaledownS: 30 });
  assert.equal(pool.servesOnDemand, true);
  const up = await pool.scaleTo(2);
  assert.equal(up.ready, 2);
  assert.equal(up.backlog, 2);
  assert.match(calls[0], /^scale --app gs-pool --function serve --min 2 --scaledown 30$/);
  await assert.rejects(pool.setCeiling(0), /zero would block/);
  await pool.setCeiling(4);
  assert.ok(calls.some(c => c.endsWith('--max 4')));
  await pool.retire();
  assert.equal((await pool.observe()).ready, 0);
});

test('reconcile on a non-servesOnDemand backend keeps scaling down after a booting replica finishes', async () => {
  let ready = 0, starting = 1;
  const scaleCalls = [];
  const burst = {
    servesOnDemand: false,
    async observe() { return { ready, starting, stopped: 0, failed: 0, replicas: [] }; },
    async scaleTo(n) {
      scaleCalls.push(n);
      if (n === 0 && ready > 0) ready = 0; // booting replica cannot stop yet until ready
      return { ready, started: [], stopped: [] };
    },
    async retire() { return { removed: [] }; },
  };
  const policy = autoscalePolicy({ seatsPerReplica: 4, burstMin: 0, burstMax: 2, scaleDownAfterS: 60 });
  let state = {};
  const step1 = await reconcile({ burst, policy, demand: { demand: 0, queued: 0 }, state, now: T0 });
  assert.equal(step1.decision.reason, 'waiting-to-scale-down');
  state = step1.state;
  const step2 = await reconcile({ burst, policy, demand: { demand: 0, queued: 0 }, state, now: T0 + 61_000 });
  assert.equal(step2.decision.burst, 0);
  assert.equal(step2.decision.change, -1);
  state = step2.state;
  // Booting replica finishes starting and becomes ready: next reconcile MUST call scaleTo(0) again instead of stalling on draining!
  starting = 0; ready = 1;
  const step3 = await reconcile({ burst, policy, demand: { demand: 0, queued: 0 }, state, now: T0 + 65_000 });
  assert.equal(step3.decision.burst, 0);
  assert.equal(step3.decision.change, -1);
  assert.deepEqual(scaleCalls, [0, 0]);
  assert.equal(ready, 0);
});

test('slow lane wakes a slow request behind reserveForNormal on the real clock without external arrivals', async t => {
  const lane = createSlowLane({
    capacity: 2,
    reserveForNormal: 2, // leaves 1 slot usable for slow when 0 running, holds 2nd slow behind reserve
    maxSlowWaitS: 0.06,
    halfLifeS: 60,
    tiers: { plus: { rank: 1, heavyAt: 100 } },
  });
  t.after(() => lane.close());
  lane.charge('heavy-a', 500);
  lane.charge('heavy-b', 500);
  const first = await lane.acquire({ user: 'heavy-a', tier: 'plus' });
  assert.equal(first.lane, 'slow');
  // 1 slot is free (inFlight=1 < capacity=2), but reserved for normal users -> heavy-b waits until maxSlowWaitS timer fires.
  const start = Date.now();
  const second = await lane.acquire({ user: 'heavy-b', tier: 'plus' });
  const waited = Date.now() - start;
  assert.equal(second.lane, 'aged');
  assert.ok(waited >= 40 && waited < 1000, `expected real-clock wakeup near 60ms, got ${waited}ms`);
  first.release(0);
  second.release(0);
});

test('a Modal warm floor is lowered again when its demand goes away during the cold start', async () => {
  let min = 3, runners = 0; // 3: what an earlier process left behind
  const scales = [];
  const helper = async argv => {
    if (argv[0] === 'scale') { min = Number(argv[argv.indexOf('--min') + 1]); scales.push(min); return { settings: { min_containers: min } }; }
    return { runners, backlog: 0, runningInputs: 0 };
  };
  const burst = modalFunctionsBackend({ pool: 'llm', app: 'gs-pool', appPattern: /^gs-/, function: 'serve', helper });
  const policy = autoscalePolicy({ seatsPerReplica: 1, targetFill: 1, burstMax: 3, scaleDownAfterS: 60 });
  let state = {}, now = T0;
  const step = async queued => {
    const result = await reconcile({ burst, policy, demand: { demand: 0, queued }, state, now });
    state = result.state; now += 30_000;
    return result.decision;
  };
  await step(0);
  assert.equal(min, 0, 'a floor nobody in this process has set is set once');
  await step(3);
  assert.equal(min, 3);
  assert.equal((await step(3)).change, 0, 'replicas still starting count: the same floor is not set again');
  assert.equal((await step(0)).reason, 'waiting-to-scale-down', 'the runners are not up yet and the requests are gone');
  for (let i = 0; i < 3; i++) await step(0);
  runners = min;
  assert.equal(min, 0);
  assert.deepEqual(scales, [0, 3, 0]);
});

test('Fly backend: a parked machine whose host is full does not block the pool, and retire checks that nothing is left', async () => {
  const fly = fakeFly();
  const full = async (url, init) => (/\/m1\/start$/.test(new URL(url).pathname)
    ? { status: 412, text: async () => JSON.stringify({ error: 'insufficient resources available to fulfill request' }) } : fly.fetch(url, init));
  const pool = flyMachinesBackend({ pool: 'voice', app: 'gs-pool', appPattern: /^gs-/, image: DIGEST, token: 't', fetch: full, sleep: async () => {} });
  await pool.scaleTo(2); await pool.scaleTo(0);
  const up = await pool.scaleTo(2);
  assert.equal(up.ready, 2);
  assert.deepEqual([up.started.slice(0, 1), up.created.length], [['m2'], 1], 'the other parked machine first, then a new one');
  const stuck = async (url, init) => (init.method === 'DELETE' ? { status: 200, text: async () => '{}' } : fly.fetch(url, init));
  const stubborn = flyMachinesBackend({ pool: 'voice', app: 'gs-pool', appPattern: /^gs-/, image: DIGEST, token: 't', fetch: stuck, sleep: async () => {} });
  await assert.rejects(stubborn.retire(), /3 machine\(s\) of pool voice are still there/);
});
