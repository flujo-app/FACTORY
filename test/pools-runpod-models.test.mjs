import test from 'node:test';
import assert from 'node:assert/strict';
import { runpodModelsBackend, reconcile, autoscalePolicy } from '../src/pools/index.mjs';

// A stand-in for RunPodSelfHostedModel: the same phases and calls, no network.
function fakeModel(name, { failDeploy = 0 } = {}) {
  let phase = 'off', fails = failDeploy;
  const calls = [];
  return {
    calls, busy: false,
    status: () => ({ phase, gpu: phase === 'ready' ? 'H100-PCIE' : null }),
    async deploy(options) {
      calls.push(['deploy', options]);
      this.busy = true;
      await new Promise(resolve => setTimeout(resolve, 5));
      this.busy = false;
      if (fails > 0) { fails -= 1; phase = phase === 'stopped' ? 'stopped' : 'retired'; throw new Error('No H100-PCIE GPU is free on RunPod right now.'); }
      phase = 'ready';
    },
    async stop() { calls.push(['stop']); phase = 'stopped'; },
    async retire() { calls.push(['retire']); phase = 'retired'; },
    async refresh() { calls.push(['refresh']); },
    idle() { phase = 'stopped'; },
    uncertain() { phase = 'unknown'; },
    endpoint: () => ({ baseUrls: [`https://${name}-8000.proxy.runpod.net/v1`], gpu: 'H100-PCIE', usdPerHourPerReplica: 2.89 }),
    key: async () => `key-${name}`,
  };
}

test('starts replicas in order in the background and stops the rest', async () => {
  const models = ['pa', 'pb', 'pc', 'pd'].map(name => fakeModel(name));
  const pool = runpodModelsBackend({ models, deploy: { profile: 'qwen4abl', gpus: ['H100-PCIE', 'H100'], volumeGb: 160 } });
  const first = await pool.scaleTo(2);
  assert.deepEqual(first.started, ['r1', 'r2']);
  assert.equal((await pool.observe()).starting, 2);
  await pool.settle();
  const seen = await pool.observe();
  assert.equal(seen.ready, 2);
  assert.equal(seen.stopped, 2);
  assert.deepEqual(models[0].calls[0], ['deploy', { profile: 'qwen4abl', gpus: ['H100-PCIE', 'H100'], volumeGb: 160 }]);
  assert.deepEqual((await pool.endpoints()).map(e => [e.id, e.baseUrl, e.key]),
    [['r1', 'https://pa-8000.proxy.runpod.net/v1', 'key-pa'], ['r2', 'https://pb-8000.proxy.runpod.net/v1', 'key-pb']]);
  const down = await pool.scaleTo(1);
  assert.deepEqual(down.stopped, ['r2']);
  await pool.settle();
  assert.equal((await pool.observe()).ready, 1);
});

test('keeps one stopped replica for a fast restart and retires the others', async () => {
  const models = ['pa', 'pb', 'pc'].map(name => fakeModel(name));
  const pool = runpodModelsBackend({ models, keepStopped: 1 });
  await pool.scaleTo(3); await pool.settle();
  await pool.scaleTo(0); await pool.settle();
  await pool.tidy(); await pool.settle();
  assert.deepEqual(models.map(m => m.status().phase), ['stopped', 'retired', 'retired']);
  // An idle pod that stopped itself counts as stopped and starts again on demand.
  await pool.scaleTo(1); await pool.settle();
  models[0].idle();
  assert.equal((await pool.observe()).ready, 0);
  await pool.scaleTo(1); await pool.settle();
  assert.equal((await pool.observe()).ready, 1);
});

test('a failed start waits before the next try; an uncertain replica is retired before it is used again', async () => {
  let now = 0;
  const models = [fakeModel('pa', { failDeploy: 1 }), fakeModel('pb')];
  const events = [];
  const pool = runpodModelsBackend({ models, retryAfterMs: 60_000, clock: () => now, onEvent: e => events.push(e) });
  await pool.scaleTo(1); await pool.settle();
  assert.match((await pool.observe()).replicas[0].lastError, /No H100-PCIE GPU is free/);
  assert.deepEqual((await pool.scaleTo(1)).started, []);
  now = 61_000;
  assert.deepEqual((await pool.scaleTo(1)).started, ['r1']);
  await pool.settle();
  assert.equal((await pool.observe()).ready, 1);
  models[1].uncertain();
  await pool.scaleTo(2); await pool.settle();
  assert.deepEqual(models[1].calls.map(c => c[0]), ['retire', 'deploy']);
  assert.ok(events.some(e => e.kind === 'start' && !e.ok));
});

test('works under reconcile with the autoscaler: up at once, never zero while work waits', async () => {
  const models = ['pa', 'pb', 'pc', 'pd'].map(name => fakeModel(name));
  const burst = runpodModelsBackend({ models });
  const policy = autoscalePolicy({ seatsPerReplica: 40, burstMax: 4, targetFill: 1, scaleDownAfterS: 600 });
  const step = await reconcile({ burst, policy, demand: { demand: 0, queued: 90 }, now: 0 });
  assert.equal(step.decision.burst, 3);
  await burst.settle();
  assert.equal((await burst.observe()).ready, 3);
  const quiet = await reconcile({ burst, policy, demand: { demand: 1 }, state: step.state, now: 1000 });
  assert.equal(quiet.decision.change, 0); // waits before scaling down
  assert.throws(() => runpodModelsBackend({ models: [] }), /models/);
  await assert.rejects(burst.scaleTo(5), /n must be/);
});

test('deploy options asked at each start, and stopped replicas retired on request', async () => {
  const models = ['pa', 'pb'].map(name => fakeModel(name));
  let gpus = [{ gpu: 'RTX-PRO-6000', cloud: 'COMMUNITY' }, 'H100-PCIE'];
  const pool = runpodModelsBackend({ models, keepStopped: 2, deploy: () => ({ profile: 'qwen4abl', gpus }) });
  await pool.scaleTo(1); await pool.settle();
  gpus = ['H100-PCIE'];
  await pool.scaleTo(2); await pool.settle();
  assert.deepEqual(models.map(m => m.calls[0][1].gpus), [[{ gpu: 'RTX-PRO-6000', cloud: 'COMMUNITY' }, 'H100-PCIE'], ['H100-PCIE']]);
  await pool.scaleTo(0); await pool.settle();
  assert.deepEqual(models.map(m => m.status().phase), ['stopped', 'stopped']);
  assert.deepEqual(pool.retireStopped(status => status.phase === 'stopped'), ['r1', 'r2']);
  await pool.settle();
  assert.deepEqual(models.map(m => m.status().phase), ['retired', 'retired']);
  assert.deepEqual(pool.retireStopped(() => true), [], 'nothing stopped is left');
});

// A fake pod that knows the launch it was made with. `profile.version` is what a new deploy runs now; a stopped
// pod started again keeps its old launch, as a real RunPod pod does.
function launchedModel(name, profile, { failDeploy = 0 } = {}) {
  const model = fakeModel(name, { failDeploy });
  let launch = null;
  const deploy = model.deploy;
  Object.defineProperty(model, 'launch', { get: () => launch });
  Object.assign(model, {
    async deploy(options) {
      const restarting = model.status().phase === 'stopped';
      await deploy.call(model, options);
      if (!restarting) launch = profile.version;
    },
    async launchDrift() {
      model.calls.push(['check']);
      if (profile.broken) throw new Error('The model settings could not be read.');
      return launch && launch !== profile.version ? `image input is on now but off on this pod (${launch} → ${profile.version})` : null;
    },
    endpoint: () => ({ baseUrls: [`https://${name}-8000.proxy.runpod.net/v1`], gpu: 'H100-PCIE', usdPerHourPerReplica: 2.89,
      inputModalities: launch === 'v2' ? ['text', 'image'] : ['text'] }),
  });
  return model;
}

test('a profile change replaces two running pods one after the other; the ready count never drops', async () => {
  let now = 0;
  const profile = { version: 'v1' };
  const models = ['pa', 'pb', 'pc', 'pd'].map(name => launchedModel(name, profile));
  const events = [];
  const pool = runpodModelsBackend({ models, keepStopped: 1, drainMs: 30_000, clock: () => now, onEvent: e => events.push(e) });
  await pool.scaleTo(2); await pool.settle();
  assert.deepEqual(await pool.inputModalities(), ['text']);
  assert.equal((await pool.observe()).outdated, 0);

  profile.version = 'v2'; // image input turned on; the cached check sees it after checkEveryMs
  now += 600_000;
  const lowest = { ready: Infinity, endpoints: Infinity };
  const seen = [];
  for (let tick = 0; tick < 20; tick++) {
    const o = await pool.observe();
    await pool.settle();
    const doors = await pool.endpoints();
    lowest.ready = Math.min(lowest.ready, o.ready); lowest.endpoints = Math.min(lowest.endpoints, doors.length);
    seen.push(doors.map(d => d.id).join(','));
    now += 10_000;
  }
  assert.ok(lowest.ready >= 2 && lowest.endpoints >= 2, `never fewer than 2 ready (${JSON.stringify(lowest)})`);
  // r1 is replaced by r3 first; once r1 is gone its slot takes over from r2.
  assert.deepEqual(events.filter(e => e.kind === 'replaced').map(e => [e.replica, e.old]), [['r3', 'r1'], ['r1', 'r2']]);
  assert.deepEqual(models.map(m => m.status().phase), ['ready', 'retired', 'ready', 'off']);
  assert.deepEqual(models.map(m => m.launch), ['v2', 'v1', 'v2', null]);
  assert.ok(seen.includes('r2,r3'), 'the leaving pod is out of the front door while its requests finish');
  assert.deepEqual(await pool.inputModalities(), ['text', 'image']);
  const final = await pool.observe();
  assert.equal(final.outdated, 0); assert.equal(final.ready, 2);
  assert.ok(events.every(e => e.ok), JSON.stringify(events.filter(e => !e.ok)));
  assert.match(events.find(e => e.kind === 'replacing').message, /r1 runs an outdated launch \(image input is on now/);
  // Only one new pod at a time: the second replacement started after the first was done.
  const order = events.filter(e => ['replacing', 'replaced'].includes(e.kind)).map(e => e.kind);
  assert.deepEqual(order, ['replacing', 'replaced', 'replacing', 'replaced']);
  // A later scale step keeps the two current pods and starts nothing.
  const step = await pool.scaleTo(2);
  assert.deepEqual([step.started, step.stopped], [[], []]);
});

test('one pod serving: the new one comes up beside it before the old one goes', async () => {
  let now = 0;
  const profile = { version: 'v1' };
  const models = ['pa', 'pb'].map(name => launchedModel(name, profile));
  const pool = runpodModelsBackend({ models, drainMs: 0, clock: () => now });
  await pool.scaleTo(1); await pool.settle();
  profile.version = 'v2'; now += 600_000;
  const first = await pool.observe();
  assert.deepEqual([first.ready, first.starting], [1, 1]);
  assert.equal(first.replicas[1].replacing, 'r1'); assert.match(first.replicas[0].outdated, /image input/);
  assert.deepEqual((await pool.endpoints()).map(e => e.id), ['r1'], 'the old pod serves while the new one starts');
  await pool.settle(); await pool.observe(); await pool.settle();
  assert.deepEqual(models.map(m => m.status().phase), ['retired', 'ready']);
  assert.deepEqual((await pool.endpoints()).map(e => e.id), ['r2']);
});

test('a stopped outdated pod is retired, not restarted', async () => {
  let now = 0;
  const profile = { version: 'v1' };
  const models = ['pa', 'pb'].map(name => launchedModel(name, profile));
  const events = [];
  const pool = runpodModelsBackend({ models, keepStopped: 2, clock: () => now, onEvent: e => events.push(e) });
  await pool.scaleTo(2); await pool.settle();
  await pool.scaleTo(0); await pool.settle();
  assert.deepEqual(models.map(m => m.status().phase), ['stopped', 'stopped']);
  profile.version = 'v2'; now += 600_000;
  // Wanted again: r1 starts as a fresh pod (old pod and disk retired first); r2 is retired though keepStopped allows 2.
  assert.deepEqual((await pool.scaleTo(1)).started, ['r1']);
  await pool.settle();
  assert.deepEqual(models[0].calls.slice(-2).map(c => c[0]), ['retire', 'deploy']);
  assert.equal(models[0].launch, 'v2');
  assert.deepEqual(models.map(m => m.status().phase), ['ready', 'retired']);
  assert.ok(events.some(e => e.kind === 'outdated' && /r2 is stopped with an outdated launch .* retired instead of being started again/.test(e.message)));
  // Switched off: an outdated stopped pod is started again as it is.
  const off = ['pc'].map(name => launchedModel(name, profile));
  const plain = runpodModelsBackend({ models: off, replaceOutdated: false, clock: () => now });
  await plain.scaleTo(1); await plain.settle(); await plain.scaleTo(0); await plain.settle();
  profile.version = 'v3'; now += 600_000;
  await plain.scaleTo(1); await plain.settle();
  assert.equal(off[0].launch, 'v2'); assert.ok(!off[0].calls.some(c => c[0] === 'check' || c[0] === 'retire'));
});

test('a new pod that cannot start leaves the old one serving; the replacement is tried again later', async () => {
  let now = 0;
  const profile = { version: 'v1' };
  const models = [launchedModel('pa', profile), launchedModel('pb', profile, { failDeploy: 1 })];
  const events = [];
  const pool = runpodModelsBackend({ models, drainMs: 0, retryAfterMs: 60_000, clock: () => now, onEvent: e => events.push(e) });
  await pool.scaleTo(1); await pool.settle();
  profile.version = 'v2'; now += 600_000;
  await pool.observe(); await pool.settle();
  assert.deepEqual(models.map(m => m.status().phase), ['ready', 'retired']);
  assert.deepEqual((await pool.endpoints()).map(e => e.id), ['r1'], 'the old pod keeps serving');
  assert.ok(events.some(e => e.kind === 'start' && !e.ok && e.reason === 'outdated'));
  assert.match(events.find(e => e.kind === 'kept').message, /r1 keeps serving/);
  // Not again at once; after retryAfterMs it is.
  now += 10_000; await pool.observe(); await pool.settle();
  assert.equal(models[1].calls.filter(c => c[0] === 'deploy').length, 1);
  now += 60_000; await pool.observe(); await pool.settle(); await pool.observe(); await pool.settle();
  assert.deepEqual(models.map(m => m.status().phase), ['retired', 'ready']);
  assert.equal(models[1].launch, 'v2');
});

test('a launch that cannot be checked is not treated as outdated', async () => {
  let now = 0;
  const profile = { version: 'v1' };
  const models = ['pa', 'pb'].map(name => launchedModel(name, profile));
  const pool = runpodModelsBackend({ models, clock: () => now });
  await pool.scaleTo(1); await pool.settle();
  profile.broken = true; profile.version = 'v2'; now += 600_000;
  const seen = await pool.observe(); await pool.settle();
  assert.equal(seen.outdated, 0); assert.match(seen.replicas[0].checkError, /could not be read/);
  assert.deepEqual(models.map(m => m.status().phase), ['ready', 'off']);
  assert.throws(() => runpodModelsBackend({ models, drainMs: -1 }), /drainMs/);
});

test('stopping the pool in the middle of a replacement stops every pod', async () => {
  for (const drainMs of [0, 60_000]) {
    let now = 0;
    const profile = { version: 'v1' };
    const models = ['pa', 'pb', 'pc'].map(name => launchedModel(name, profile));
    const pool = runpodModelsBackend({ models, keepStopped: 3, drainMs, clock: () => now });
    await pool.scaleTo(1); await pool.settle();
    profile.version = 'v2'; now += 600_000;
    await pool.observe(); // r2 starts beside r1
    if (drainMs) { await pool.settle(); assert.ok((await pool.observe()).replicas[0].leaving, 'r1 is leaving'); }
    await pool.scaleTo(0); await pool.settle();
    await pool.scaleTo(0); await pool.settle();
    const seen = await pool.observe(); await pool.settle();
    assert.equal(seen.ready + seen.starting, 0, `drainMs ${drainMs}: ${JSON.stringify(models.map(m => m.status().phase))}`);
    assert.deepEqual(await pool.endpoints(), []);
  }
});

test('reconcile stops a mid-replacement booting pod once ready instead of stalling on draining', async () => {
  let now = 0;
  const profile = { version: 'v1' };
  const models = ['pa', 'pb', 'pc'].map(name => launchedModel(name, profile));
  const pool = runpodModelsBackend({ models, keepStopped: 3, drainMs: 0, clock: () => now });
  const policy = autoscalePolicy({ seatsPerReplica: 4, burstMin: 0, burstMax: 3, scaleDownAfterS: 60 });
  let state = {};
  ({ state } = await reconcile({ burst: pool, policy, demand: { demand: 1, queued: 0 }, state, now }));
  await pool.settle();
  profile.version = 'v2'; now += 600_000;
  await pool.observe(); // r2 starts booting beside r1
  ({ state } = await reconcile({ burst: pool, policy, demand: { demand: 0, queued: 0 }, state, now }));
  now += 61_000;
  // First scale-down stops r1 while r2 is still booting.
  ({ state } = await reconcile({ burst: pool, policy, demand: { demand: 0, queued: 0 }, state, now }));
  await pool.settle(); // r2 finishes booting and is now ready
  now += 5_000;
  // Next reconcile MUST call scaleTo(0) again and stop r2!
  const finalStep = await reconcile({ burst: pool, policy, demand: { demand: 0, queued: 0 }, state, now });
  await pool.settle();
  assert.equal(finalStep.decision.burst, 0);
  assert.ok(finalStep.decision.change < 0);
  const seen = await pool.observe();
  assert.equal(seen.ready + seen.starting, 0);
});

test('pods left in phase unknown are retired by scaleTo(0) and tidy()', async () => {
  const models = ['pa', 'pb'].map(name => fakeModel(name));
  const pool = runpodModelsBackend({ models, keepStopped: 2 });
  await pool.scaleTo(2); await pool.settle();
  models[0].uncertain();
  models[1].uncertain();
  await pool.scaleTo(0); await pool.settle();
  assert.deepEqual(models.map(m => m.status().phase), ['retired', 'retired']);

  // Also cleaned up by tidy() alone without a scaleTo() call.
  const models2 = ['pc'].map(name => fakeModel(name));
  const pool2 = runpodModelsBackend({ models: models2, keepStopped: 2 });
  await pool2.scaleTo(1); await pool2.settle();
  models2[0].uncertain();
  await pool2.tidy(); await pool2.settle();
  assert.equal(models2[0].status().phase, 'retired');
});

test('a slot-specific failure does not starve healthy free slots while account refusals back off the pool', async () => {
  let now = 0;
  const brokenSlot = fakeModel('pa');
  brokenSlot.deploy = async () => { throw new Error('local pod volume mount failed on slot r1'); };
  const healthySlot = fakeModel('pb');
  const pool = runpodModelsBackend({ models: [brokenSlot, healthySlot], retryAfterMs: 60_000, clock: () => now });
  await pool.scaleTo(1); await pool.settle();
  assert.equal(brokenSlot.status().phase, 'off');
  // r1 is in per-slot backoff, so scaleTo(1) MUST skip r1 and start healthy slot r2 immediately!
  const next = await pool.scaleTo(1);
  assert.deepEqual(next.started, ['r2']);
  await pool.settle();
  assert.equal(healthySlot.status().phase, 'ready');
});

test('a start, stop or delete that an earlier process left half done is cleaned up, not counted as a starting pod for ever', async () => {
  for (const left of ['prepared', 'deploying', 'retiring', 'unverified']) {
    const model = fakeModel('pa');
    let phase = left;
    const status = model.status, forget = () => { phase = null; };
    model.status = () => (phase ? { phase } : status());
    for (const name of ['deploy', 'stop', 'retire']) { const call = model[name]; model[name] = async options => { forget(); return call.call(model, options); }; }
    const pool = runpodModelsBackend({ models: [model] });
    assert.deepEqual((await pool.observe()).replicas.map(r => [r.state, r.phase]), [['failed', 'unknown']], left);
    // Wanted: the leftover is deleted first, then a fresh pod starts and serves.
    const step = await reconcile({ burst: pool, policy: autoscalePolicy({ seatsPerReplica: 4, burstMax: 1 }), demand: { demand: 0, queued: 2 }, now: 0 });
    assert.deepEqual(step.applied.started, ['r1'], left);
    await pool.settle();
    assert.deepEqual(model.calls.map(c => c[0]), ['retire', 'deploy'], left);
    assert.equal((await pool.observe()).ready, 1, left);
    // Not wanted: nothing paid is left running.
    phase = left; model.calls.length = 0;
    await pool.tidy(); await pool.settle();
    assert.deepEqual(model.calls.map(c => c[0]), [left === 'unverified' ? 'stop' : 'retire'], left);
  }
  // A model its owner is changing right now is left alone.
  const working = fakeModel('pb');
  working.busy = true; working.status = () => ({ phase: 'deploying' });
  const pool = runpodModelsBackend({ models: [working] });
  assert.equal((await pool.observe()).starting, 1);
  await pool.scaleTo(0); await pool.tidy();
  assert.deepEqual(working.calls, []);
});

test('retire() tries every replica, says which one is left, and nothing starts meanwhile', async () => {
  const models = ['pa', 'pb', 'pc'].map(name => fakeModel(name));
  const pool = runpodModelsBackend({ models });
  await pool.scaleTo(3); await pool.settle();
  const retire = models[0].retire;
  models[0].retire = async () => { assert.deepEqual((await pool.scaleTo(3)).started, []); throw new Error('uncertain outcome'); };
  await assert.rejects(pool.retire(), error => /1 replica\(s\) could not be deleted.*r1: uncertain outcome/.test(error.message) && error.removed.join() === 'r2,r3');
  assert.deepEqual(models.map(m => m.status().phase), ['ready', 'retired', 'retired']);
  models[0].retire = retire;
  assert.deepEqual(await pool.retire(), { removed: ['r1'] });
});

test('a pod that is being stopped is not capacity on its way', async () => {
  const models = ['pa', 'pb', 'pc'].map(name => fakeModel(name));
  const pool = runpodModelsBackend({ models });
  await pool.scaleTo(2); await pool.settle();
  let release;
  models[1].stop = async function stop() { this.busy = true; await new Promise(resolve => { release = resolve; }); this.busy = false; this.idle(); };
  await pool.scaleTo(1);
  const seen = await pool.observe();
  assert.deepEqual([seen.ready, seen.starting, seen.replicas[1].phase], [1, 0, 'stopping']);
  const step = await reconcile({ burst: pool, policy: autoscalePolicy({ seatsPerReplica: 1, targetFill: 1, burstMax: 3 }), demand: { demand: 2 }, now: 0 });
  assert.deepEqual(step.applied.started, ['r3'], 'a free slot starts at once instead of waiting for the stop');
  release(); await pool.settle();
});

test('scale-down takes the idlest pod, and a busy one finishes its requests first', async () => {
  const models = ['pa', 'pb'].map(name => fakeModel(name));
  const pool = runpodModelsBackend({ models, keepStopped: 2 });
  let load = { r1: 0, r2: 3 };
  pool.useLoad(() => load);
  await pool.scaleTo(2); await pool.settle();
  assert.deepEqual((await pool.scaleTo(1)).stopped, ['r1'], 'r2 answers requests, r1 does not');
  await pool.settle();
  // r2 is not wanted either, but it is still answering: out of the front door, not stopped.
  assert.deepEqual((await pool.scaleTo(0)).stopped, []);
  let seen = await pool.observe();
  assert.deepEqual([seen.ready, seen.replicas[1].leaving, seen.replicas[1].phase], [0, true, 'ready']);
  assert.deepEqual(await pool.endpoints(), []);
  // Wanted again before it was empty: it comes back with its warm cache, nothing new starts.
  assert.deepEqual((await pool.scaleTo(1)).started, []);
  assert.deepEqual((await pool.endpoints()).map(e => e.id), ['r2']);
  await pool.scaleTo(0);
  load = {};
  seen = await pool.observe(); await pool.settle();
  assert.equal(models[1].status().phase, 'stopped', 'stopped once its last request is done, without another scaleTo()');
  assert.throws(() => pool.useLoad('r1'), TypeError);
});
