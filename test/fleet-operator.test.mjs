import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { validateCloudLitePlan, secret, hash } from '../src/cloud-lite/protocol.mjs';
import { FactoryCloudLiteFleet, RUNTIME_SETTINGS_COMMAND } from '../src/cloud-lite/fleet.mjs';
import { createFleetOperator, requestFleetOperator, readFleetOperatorStatus, runOperatorCli, validateOperatorRequest } from '../src/fleet-operator/index.mjs';
import { teamsOf } from '../src/issue-intake/index.mjs';
import { tempDir } from './support/temp-dir.mjs';

const fresh = () => tempDir('factory-fleet-operator-');
const provider = () => ({ id: 'selfhosted', name: 'Self-hosted model', envKey: 'SELF_HOSTED_MODEL_KEY', model: 'served-model',
  baseUrls: ['https://model-a.example.test/v1'], contextWindow: 262144, autoCompactTokenLimit: 80000, efforts: ['low', 'high', 'xhigh'] });
const plan = (extra = {}) => validateCloudLitePlan({ runId: 'operator-test', app: 'factory-operator-test', repository: 'example/project',
  goal: 'Work on operator jobs', machines: 3, agentsPerMachine: 3, model: 'served-model', subagentModel: 'served-model', modelProvider: provider(), reasoningEffort: 'high', ...extra });
const fixtureDeployKey = () => ['-----BEGIN', 'OPENSSH PRIVATE KEY-----\nfixture-only\n-----END', 'OPENSSH PRIVATE KEY-----\n'].join(' ');
const image = 'ghcr.io/example/worker@sha256:' + 'a'.repeat(64);
const effortOf = value => JSON.parse(Buffer.from(value, 'base64').toString()).plan.reasoningEffort;

/**
 * Fly as the operator meets it: machines keep their state, settings and the secret version they booted with; an update
 * of a started machine replaces it for a moment; `machine start`/`stop` change the state; `crash(i)` stops machine i
 * on its own with an exit code, as a runtime that dies does (the restart policy is `no`).
 */
function fakeFly() {
  const state = { machines: [], versions: [], calls: [], updates: [], starts: [], stops: [], failUpdate: null, onExec: null };
  const value = (args, name) => args[args.indexOf(name) + 1];
  const run = async (args, options = {}) => {
    state.calls.push(args);
    const [noun, verb] = args;
    if (noun === 'secrets' && verb === 'import') { state.versions.push(options.input.trim().split('=').slice(1).join('=')); return ''; }
    if (noun === 'machine' && verb === 'exec' && args[3] === RUNTIME_SETTINGS_COMMAND) {
      const machine = state.machines.find(item => item.id === args[2]);
      await state.onExec?.(machine);
      const seen = machine.state !== 'started' ? { runtime: 'starting' } : { runtime: 'running', settingsSha256: hash(machine.secret), reasoningEffort: effortOf(machine.secret) };
      return `FACTORY_RUNTIME_SETTINGS ${JSON.stringify(seen)}\n`;
    }
    if (noun === 'volumes') return JSON.stringify({ id: `vol_${state.calls.filter(call => call[0] === 'volumes').length}` });
    if (noun === 'machine' && verb === 'list') {
      const listed = JSON.stringify(state.machines.map(({ settling, secret: _, ...machine }) => machine));
      for (const machine of state.machines) if (machine.state === 'replacing' && --machine.settling <= 0) machine.state = 'started';
      return listed;
    }
    if (noun === 'machine' && verb === 'update') {
      const machine = state.machines.find(item => item.id === args[2]);
      state.updates.push(machine.id);
      if (state.failUpdate?.(machine)) throw new Error('The provider refused this update.');
      machine.config = JSON.parse(readFileSync(value(args, '--machine-config'), 'utf8'));
      machine.secret = state.versions.at(-1);
      if (!args.includes('--skip-start')) { machine.state = 'replacing'; machine.settling = 1; } else machine.state = 'created';
      return '';
    }
    if (noun === 'machine' && verb === 'start') { const machine = state.machines.find(item => item.id === args[2]); state.starts.push(machine.id); machine.state = 'started'; return ''; }
    if (noun === 'machine' && verb === 'stop') { const machine = state.machines.find(item => item.id === args[2]); state.stops.push(machine.id); machine.state = 'stopped'; return ''; }
    return '';
  };
  state.crash = (index, code = 1) => {
    const machine = state.machines[index];
    machine.state = 'stopped';
    machine.events = [{ type: 'exit', status: 'stopped', timestamp: Date.now(), request: { exit_event: { exit_code: code, oom_killed: false } } }];
  };
  const infrastructure = { run, buildMachineConfig: () => ({ init: { cmd: ['upstream-runtime'] }, services: [] }),
    createMachine: async ({ name, config }) => { const { files, ...kept } = config; state.machines.push({ id: `machine${state.machines.length}`, name, state: 'started', config: structuredClone(kept), secret: state.versions.at(-1) }); } };
  return { state, infrastructure };
}

/** A deployed fleet of 3 machines × 3 agents on the fake Fly, whose board answers with its agents. */
async function deployed({ machines = 3 } = {}) {
  const fly = fakeFly(), directory = fresh(), providerKey = secret(), deployKey = fixtureDeployKey();
  const bundlePath = join(directory, 'sdk.tgz'); writeFileSync(bundlePath, 'sdk-bytes');
  const fleet = new FactoryCloudLiteFleet({ directory: join(directory, 'fleet'), infrastructure: fly.infrastructure });
  await fleet.deploy(plan({ machines }), { image, bundlePath, providerKey, deployKey });
  const board = { reads: 0 };
  // The coordinator on m0: reachable only while m0 runs, as through the private proxy.
  fleet.request = async path => {
    if (path !== '/operator/status') throw new Error(`Unexpected ${path}`);
    if (fly.state.machines[0].state !== 'started') throw new Error('Original coordinator Machine is not started.');
    board.reads++;
    const live = fleet.state.plan;
    return { traceSequence: 0, plan: live, agents: Array.from({ length: live.machines * live.agentsPerMachine }, (_, index) => {
      const m = Math.floor(index / live.agentsPerMachine);
      return { id: `m${m}-a${index % live.agentsPerMachine}`, machine: `m${m}`, role: 'builder', nativeRuntime: { threadStatus: 'idle', turnStatus: index === 1 ? 'inProgress' : 'completed' } };
    }) };
  };
  return { fly, fleet, board, directory, keys: { providerKey, deployKey }, bundlePath };
}
/** An intake that records each round and what the operator let it see. */
function fakeIntake() {
  const intake = { rounds: [], records: {}, teamsOf,
    async tick({ observation }) { intake.rounds.push({ observation: Boolean(observation), teams: observation ? intake.teamsOf(observation).map(team => team.id) : null }); return { queue: [{ key: '7' }], events: [] }; } };
  return intake;
}
const operatorFor = (setup, extra = {}) => createFleetOperator({ fleet: setup.fleet, keys: () => setup.keys, bundlePath: setup.bundlePath, intervalMs: 1000, pollMs: 1, ...extra });

test('a machine that stops on its own is started again; one that keeps stopping is reported and left stopped until cleared', async () => {
  const setup = await deployed(), { fly, fleet } = setup;
  let clock = Date.parse('2026-12-13T10:00:00Z');
  const intake = fakeIntake();
  const operator = operatorFor(setup, { intake, now: () => clock, maxRestarts: 2, restartWindowMinutes: 60 });
  operator.acquire();
  // A second operator on the same fleet is refused: one process owns a fleet.
  assert.throws(() => operatorFor(setup).acquire(), /Another fleet operator runs this fleet/);
  let status = await operator.tick();
  assert.deepEqual(status.machines.map(machine => [machine.name, machine.state, machine.bundle]), [['m0', 'started', 'current'], ['m1', 'started', 'current'], ['m2', 'started', 'current']]);
  assert.deepEqual(status.agents, { total: 9, observedAt: status.at, working: 1, broken: 0, starting: 0 });
  assert.equal(status.intake.queue, 1); assert.deepEqual(intake.rounds.at(-1), { observation: true, teams: [0, 1, 2] });
  assert.equal(fly.state.starts.length, 0);

  fly.state.crash(2, 137);
  status = await operator.tick();
  assert.deepEqual(fly.state.starts, [fly.state.machines[2].id]);
  assert.equal(status.machines[2].restarts, 1);
  assert.equal(fly.state.machines[2].state, 'started');
  clock += 60000; fly.state.crash(2, 137); await operator.tick();
  assert.equal(fly.state.starts.length, 2);
  // The third stop within the hour: reported, not started again.
  clock += 60000; fly.state.crash(2, 137);
  status = await operator.tick();
  assert.equal(fly.state.starts.length, 2);
  assert.match(status.machines[2].failing.reason, /stopped 3 times within 60 minutes; last exit code 137/);
  assert.equal((await operator.tick()).machines[2].state, 'stopped');
  const feed = readFileSync(join(fleet.directory, 'operator', 'feed.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  assert.deepEqual(feed.filter(line => line.type.startsWith('operator.machine_')).map(line => line.type), ['operator.machine_restarted', 'operator.machine_restarted', 'operator.machine_failing']);
  assert.match(feed.find(line => line.type === 'operator.machine_failing').text, /m2 keeps stopping .* clear it/);
  // m0 down: the board cannot be read, the intake still runs its GitHub side without an observation.
  fly.state.crash(0);
  status = await operator.tick();
  assert.equal(fly.state.machines[0].state, 'started', 'm0 is started again');
  // Cleared by a person: looked after again.
  const { id: _, ...cleared } = await operator.clear('m2');
  assert.deepEqual(cleared, { kind: 'clear', status: 'done' });
  status = await operator.tick();
  assert.equal(status.machines[2].failing, null);
  assert.equal(fly.state.machines[2].state, 'started');
  // A fleet stopped on purpose is not started again.
  await fleet.stop();
  await operator.tick();
  assert.ok(fly.state.machines.every(machine => machine.state === 'stopped'));
  operator.release();
  assert.equal(existsSync(join(fleet.directory, 'operator', 'lock')), false);
});

test('one call rolls a new reasoning effort and bundle through every machine, m0 last, and intake waits only while m0 is away', async () => {
  const setup = await deployed(), { fly, fleet, directory } = setup;
  const intake = fakeIntake(), planFile = join(directory, 'fleet-plan.json');
  const operator = operatorFor(setup, { intake, planFile });
  operator.acquire();
  await operator.tick();
  const [m0, m1, m2] = fly.state.machines.map(machine => machine.id);
  // While the rollout runs, a round of the operator goes on beside it: during m1's check the intake runs, during m0's it waits.
  const during = {};
  fly.state.onExec = async machine => {
    if (during[machine.id]) return;
    const rounds = intake.rounds.length;
    const status = await operator.tick();
    during[machine.id] = { intakeRan: intake.rounds.length > rounds, paused: status.intake.paused, inFlight: status.job?.inFlight };
  };
  const bundlePath = join(directory, 'sdk-2.tgz'); writeFileSync(bundlePath, 'sdk-bytes-2');
  const job = await operator.rollout({ bundlePath, reasoningEffort: 'xhigh' });
  assert.equal(job.status, 'done', job.lastError);
  assert.deepEqual([job.result.updated, job.result.confirmed, job.result.reasoningEffort], [3, 3, 'xhigh']);
  assert.deepEqual(fly.state.updates, [m1, m2, m0], 'workers first, m0 last');
  assert.deepEqual(fly.state.machines.map(machine => effortOf(machine.secret)), ['xhigh', 'xhigh', 'xhigh']);
  assert.ok(fly.state.machines.every(machine => machine.config.metadata['factory.bundle'] === hash('sdk-bytes-2')));
  assert.deepEqual(during[m1], { intakeRan: true, paused: false, inFlight: m1 });
  assert.deepEqual(during[m0], { intakeRan: false, paused: 'm0 restarts', inFlight: m0 });
  // Machines the job holds are its own: the health check did not start or stop any of them.
  assert.deepEqual(fly.state.starts, []);
  // The app's plan copy follows, so deploy() with it still matches the fleet.
  const written = JSON.parse(readFileSync(planFile, 'utf8'));
  assert.equal(written.reasoningEffort, 'xhigh');
  assert.deepEqual(validateCloudLitePlan(written), fleet.state.plan);
  const status = await operator.tick();
  assert.equal(status.fleet.reasoningEffort, 'xhigh'); assert.equal(status.fleet.bundlePath, bundlePath);
  assert.deepEqual(status.machines.map(machine => machine.bundle), ['current', 'current', 'current']);
  assert.equal(status.intake.paused, false); assert.equal(status.history[0].id, job.id);
  // A bundle-only rollout keeps the effort and loads the new bundle everywhere.
  const third = join(directory, 'sdk-3.tgz'); writeFileSync(third, 'sdk-bytes-3');
  fly.state.onExec = null;
  const bundleOnly = await operator.rollout({ bundlePath: third });
  assert.equal(bundleOnly.status, 'done', bundleOnly.lastError);
  assert.ok(fly.state.machines.every(machine => machine.config.metadata['factory.bundle'] === hash('sdk-bytes-3') && effortOf(machine.secret) === 'xhigh'));
  // The keys never reach the operator's files.
  for (const name of readdirSync(join(fleet.directory, 'operator')).filter(name => name.endsWith('.json') || name.endsWith('.jsonl'))) {
    const text = readFileSync(join(fleet.directory, 'operator', name), 'utf8');
    assert.equal(text.includes(setup.keys.providerKey), false, name); assert.equal(text.includes('fixture-only'), false, name);
  }
  operator.release();
});

test('a rollout that stops part way is finished by the next operator, from where it stopped', async () => {
  const setup = await deployed(), { fly, fleet } = setup;
  let clock = Date.parse('2026-12-13T10:00:00Z');
  const [m0, m1, m2] = fly.state.machines.map(machine => machine.id);
  // The provider refuses m0's update: the job stops and waits to be tried again.
  fly.state.failUpdate = machine => machine.id === m0;
  const first = operatorFor(setup, { now: () => clock, retryMinutes: 5 });
  first.acquire();
  // Filed from another process (a conductor, the CLI): the running operator takes it in its next round.
  const id = requestFleetOperator(fleet.directory, { kind: 'rollout', changes: { reasoningEffort: 'xhigh' } });
  await first.tick();
  await first.settle(); // the job runs to its stop
  let status = first.writeStatus();
  const waiting = status.jobs.find(job => job.id === id);
  assert.equal(waiting.status, 'retry'); assert.match(waiting.lastError, /refused this update/);
  assert.deepEqual(fly.state.updates, [m1, m2, m0]);
  // The process ends; a new operator takes over the same fleet and finishes once the retry is due.
  first.release();
  fly.state.failUpdate = null;
  const second = operatorFor(setup, { now: () => clock });
  second.acquire();
  await second.tick();
  assert.deepEqual(fly.state.updates, [m1, m2, m0], 'not before the retry is due');
  clock += 5 * 60000;
  await second.tick(); await second.settle();
  status = second.writeStatus();
  assert.equal(status.history[0].id, id); assert.equal(status.history[0].status, 'done');
  assert.equal(status.history[0].attempts, 2);
  // Only m0 was left: m1 and m2 were already proved and are not restarted again.
  assert.deepEqual(fly.state.updates, [m1, m2, m0, m0]);
  assert.deepEqual(fly.state.machines.map(machine => effortOf(machine.secret)), ['xhigh', 'xhigh', 'xhigh']);
  second.release();
});

test('resize grows the fleet, parks its highest machines once their team is done, and starts parked ones before growing again', async () => {
  const setup = await deployed({ machines: 2 }), { fly, fleet } = setup;
  let clock = Date.parse('2026-12-13T10:00:00Z');
  const intake = fakeIntake();
  const operator = operatorFor(setup, { intake, now: () => clock, drainMinutes: 120 });
  operator.acquire();
  const grown = await operator.resize({ machines: 4 });
  assert.equal(grown.status, 'done', grown.lastError);
  assert.deepEqual([grown.result.grow.added, grown.result.grow.machines], [2, 4]);
  assert.equal(fleet.state.plan.machines, 4); assert.equal(fly.state.machines.length, 4);
  let status = await operator.tick();
  assert.deepEqual(intake.rounds.at(-1).teams, [0, 1, 2, 3]);
  // Fewer: m3 takes no new work at once and stops once its team has nothing open.
  intake.records = { a: { team: 3, status: 'working' }, b: { team: 1, status: 'working' } };
  const smaller = await operator.resize({ machines: 3 });
  assert.deepEqual(smaller.result.parked, ['m3']);
  status = await operator.tick();
  assert.deepEqual(intake.rounds.at(-1).teams, [0, 1, 2]);
  assert.equal(status.machines[3].state, 'started'); assert.equal(status.machines[3].parked.draining, true);
  intake.records.a.status = 'merged';
  status = await operator.tick();
  assert.deepEqual(fly.state.stops, [fly.state.machines[3].id]);
  // A parked machine that is stopped is not started by the health check.
  status = await operator.tick();
  assert.equal(status.machines[3].state, 'stopped'); assert.equal(status.machines[3].parked.draining, false);
  assert.equal(fly.state.starts.length, 0);
  // A team that never finishes is stopped after drainMinutes.
  intake.records.c = { team: 2, status: 'working' };
  await operator.resize({ machines: 2 });
  await operator.tick();
  assert.equal(fly.state.machines[2].state, 'started');
  clock += 121 * 60000; await operator.tick();
  assert.equal(fly.state.machines[2].state, 'stopped');
  // Back to 4: the parked machines start again; no new machine is created.
  const calls = fly.state.calls.filter(call => call[0] === 'volumes').length;
  const back = await operator.resize({ machines: 4 });
  assert.deepEqual(back.result.started, ['m2', 'm3']); assert.equal(back.result.grow, undefined);
  assert.equal(fly.state.calls.filter(call => call[0] === 'volumes').length, calls);
  status = await operator.tick();
  assert.ok(status.machines.every(machine => machine.state === 'started' && !machine.parked));
  assert.deepEqual(intake.rounds.at(-1).teams, [0, 1, 2, 3]);
  operator.release();
});

test('requests are checked before they are filed, and the CLI files them and shows the status', async () => {
  const setup = await deployed(), { fleet, directory } = setup;
  assert.throws(() => validateOperatorRequest({ kind: 'rollout', changes: { machines: 4 } }), /machines needs a new run \(machines: use resize\)/);
  assert.throws(() => validateOperatorRequest({ kind: 'rollout' }), /Name what to roll out/);
  assert.throws(() => validateOperatorRequest({ kind: 'rollout', bundlePath: 'relative.tgz' }), /absolute path/);
  assert.throws(() => validateOperatorRequest({ kind: 'resize', machines: 0 }), /at least 1/);
  assert.throws(() => validateOperatorRequest({ kind: 'reboot' }), /one of: rollout, resize/);
  const out = [], err = [];
  const io = { out: { write: text => out.push(text) }, err: { write: text => err.push(text) } };
  assert.equal(await runOperatorCli(['status', fleet.directory], io), 1);
  assert.equal(await runOperatorCli(['rollout', fleet.directory, '--effort', 'xhigh', '--endpoint', 'https://model-b.example.test/v1'], io), 0);
  assert.equal(await runOperatorCli(['resize', fleet.directory, '--machines', '0'], io), 1);
  assert.match(err.at(-1), /at least 1/);
  assert.equal(await runOperatorCli(['rollout', directory], io), 1);
  const [file] = readdirSync(join(fleet.directory, 'operator', 'requests'));
  const filed = JSON.parse(readFileSync(join(fleet.directory, 'operator', 'requests', file), 'utf8'));
  assert.equal(filed.changes.reasoningEffort, 'xhigh');
  assert.deepEqual(filed.changes.modelProvider.baseUrls, ['https://model-b.example.test/v1']);
  assert.equal(filed.changes.modelProvider.model, 'served-model');
  // The running operator takes the filed request in its next round and rolls it out.
  const operator = operatorFor(setup);
  operator.acquire();
  await operator.tick();
  await operator.settle();
  assert.equal(operator.writeStatus().history[0].status, 'done');
  assert.deepEqual(fleet.state.plan.modelProvider.baseUrls, ['https://model-b.example.test/v1']);
  await operator.tick();
  assert.equal(await runOperatorCli(['status', fleet.directory], io), 0);
  assert.match(out.at(-1), /Fleet factory-operator-test \(run operator-test\): 3 machines × 3 agents, served-model, reasoning effort xhigh/);
  assert.match(out.at(-1), /m2 {3}started/);
  assert.equal(readFleetOperatorStatus(fleet.directory).fleet.endpoints[0], 'https://model-b.example.test/v1');
  operator.release();
});
