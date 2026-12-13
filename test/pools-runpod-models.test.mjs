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
