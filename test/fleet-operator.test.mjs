import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { validateCloudLitePlan, secret, hash } from '../src/cloud-lite/protocol.mjs';
import { FactoryCloudLiteFleet, RUNTIME_SETTINGS_COMMAND } from '../src/cloud-lite/fleet.mjs';
import { createFleetOperator, requestFleetOperator, readFleetOperatorStatus, readFleetOperatorRequest, runOperatorCli, validateOperatorRequest, readFleetView, createFleetPresentationServer, OPERATOR_REQUESTS } from '../src/fleet-operator/index.mjs';
import { createIssueIntake, teamsOf } from '../src/issue-intake/index.mjs';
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

/* ---------------- controls (FACTORY#160) ---------------- */
const feedOf = fleet => readFileSync(join(fleet.directory, 'operator', 'feed.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
/** Messages sent to agents through the board (fleet.command), recorded. */
function recordCommands(fleet) {
  const sent = [], read = fleet.request;
  fleet.request = async (path, body) => {
    if (path === '/operator/command') { sent.push(body); return { ok: true }; }
    return read(path, body);
  };
  return sent;
}

test('pause stops the machines after the running job, keeps light rounds that report paused, and resume starts them again (#159)', async () => {
  const setup = await deployed(), { fly, fleet } = setup;
  let clock = Date.parse('2026-12-14T13:00:00Z');
  const intake = fakeIntake();
  const operator = operatorFor(setup, { intake, now: () => clock });
  operator.acquire();
  await operator.tick();
  const rounds = intake.rounds.length;
  // A money stop from the app, filed like any request.
  const pauseId = requestFleetOperator(fleet.directory, { kind: 'pause', why: 'GPU credit is used up', by: 'money guard' });
  let status = await operator.tick();
  assert.equal(status.state, 'paused');
  assert.deepEqual([status.paused.why, status.paused.by, status.paused.stopped], ['GPU credit is used up', 'money guard', true]);
  assert.ok(fly.state.machines.every(machine => machine.state === 'stopped'), 'every machine is stopped');
  assert.equal(status.intake.paused, 'fleet paused');
  assert.equal(intake.rounds.length, rounds, 'no intake round while paused');
  // Light rounds go on: the status keeps its time, machines stay stopped (not restarted), requests are still taken.
  clock += 60_000;
  const rollout = requestFleetOperator(fleet.directory, { kind: 'rollout', changes: { reasoningEffort: 'xhigh' }, by: 'mario' });
  status = await operator.tick();
  assert.equal(status.at, new Date(clock).toISOString());
  assert.equal(status.state, 'paused');
  assert.deepEqual(fly.state.starts, [], 'the health check leaves a paused fleet alone');
  assert.equal(status.jobs.find(job => job.id === rollout).status, 'pending', 'jobs wait for the resume');
  assert.equal(operator.settle(), null);
  assert.match(status.requests.find(entry => entry.id === rollout).text, /runs once the fleet is resumed/);
  assert.equal(status.requests.find(entry => entry.id === pauseId).status, 'done');
  // The screen shows Paused with the reason, not "Not reporting".
  const view = readFleetView(fleet.directory, { fleetId: 'velita-a', now: clock });
  assert.equal(view.state, 'paused');
  assert.deepEqual([view.paused.why, view.paused.by, view.paused.stopped], ['GPU credit is used up', 'money guard', true]);
  assert.equal(view.controls.pause.available, false); assert.equal(view.controls.resume.available, true);
  assert.equal(view.controls.rollout.available, false); assert.match(view.controls.rollout.why, /paused/);
  // Resume: the machines start, the waiting rollout runs, the intake goes on.
  const { id: resumeId, ...resumed } = await operator.resume({ by: 'mario' });
  assert.equal(resumed.status, 'running');
  status = await operator.tick();
  await operator.settle();
  assert.equal(status.state, 'running'); assert.equal(status.paused, null);
  assert.ok(fly.state.machines.every(machine => machine.state === 'started'));
  assert.equal(readFleetOperatorRequest(fleet.directory, resumeId).status, 'done');
  status = operator.writeStatus();
  assert.equal(status.history[0].id, rollout); assert.equal(status.history[0].status, 'done', status.history[0].lastError);
  assert.equal(readFleetOperatorRequest(fleet.directory, rollout).status, 'done');
  await operator.tick();
  assert.ok(intake.rounds.length > rounds, 'the intake runs again');
  const types = feedOf(fleet).map(line => line.type);
  for (const type of ['operator.paused', 'operator.machines_stopped', 'operator.resume_requested', 'operator.resumed']) assert.ok(types.includes(type), type);
  assert.equal(feedOf(fleet).find(line => line.type === 'operator.paused').by, 'money guard');
  // A second pause after a resume stops the machines again (its own stop cycle).
  await operator.pause({ why: 'night', by: 'mario' });
  await operator.tick();
  assert.ok(fly.state.machines.every(machine => machine.state === 'stopped'));
  // Resume without a pause changes nothing.
  await operator.resume();
  await operator.tick();
  const plain = await operator.resume();
  assert.equal(plain.status, 'done'); assert.equal(readFleetOperatorRequest(fleet.directory, plain.id).text, 'The fleet was not paused.');
  operator.release();
});

test('a pause filed while a rollout runs waits for it; parked machines stop again after the resume', async () => {
  const setup = await deployed(), { fly, fleet } = setup;
  const intake = fakeIntake();
  const operator = operatorFor(setup, { intake });
  operator.acquire();
  await operator.resize({ machines: 2 });
  await operator.tick(); await operator.tick();
  assert.equal(fly.state.machines[2].state, 'stopped', 'm2 is parked');
  // During the rollout's first machine check, a pause is filed and a round runs: the machines are not stopped under it.
  let checked = false;
  fly.state.onExec = async () => {
    if (checked) return; checked = true;
    requestFleetOperator(fleet.directory, { kind: 'pause', why: 'maintenance' });
    const status = await operator.tick();
    assert.equal(status.paused.stopped, false);
  };
  const job = await operator.rollout({ reasoningEffort: 'xhigh' });
  assert.equal(job.status, 'done', job.lastError);
  fly.state.onExec = null;
  let status = await operator.tick();
  assert.equal(status.paused.stopped, true);
  assert.ok(fly.state.machines.every(machine => machine.state === 'stopped'));
  await operator.resume();
  await operator.tick();
  // fleet.start() started every machine, the parked one too: it drains and stops again.
  status = await operator.tick();
  assert.equal(fly.state.machines[2].state, 'stopped');
  assert.ok(status.machines[2].parked);
  assert.deepEqual([fly.state.machines[0].state, fly.state.machines[1].state], ['started', 'started']);
  operator.release();
});

test('set-goal tells every lead once; set-priority puts its issues first in the intake queue', async () => {
  const setup = await deployed(), { fleet } = setup;
  const sent = recordCommands(fleet);
  const intake = fakeIntake();
  intake.order = queue => [...queue].sort((a, b) => a.issue - b.issue);
  intake.tick = async ({ observation }) => { intake.rounds.push({ observation: Boolean(observation) }); return { queue: intake.order([{ issue: 5 }, { issue: 9 }, { issue: 2 }, { issue: 7 }]), events: [] }; };
  intake.cfg = { label: 'swarm' };
  const operator = operatorFor(setup, { intake });
  operator.acquire();
  const goal = await operator.setGoal({ text: 'Make the first minute say wow', by: 'mario' });
  assert.equal(goal.status, 'done');
  let status = await operator.tick();
  assert.deepEqual(sent.map(body => body.recipient), ['m0-a0', 'm1-a0', 'm2-a0']);
  assert.ok(sent.every(body => body.action === 'message' && body.message.includes('Make the first minute say wow') && body.message.includes('mario')));
  assert.deepEqual([status.goal.text, status.goal.by, status.goal.told], ['Make the first minute say wow', 'mario', 3]);
  await operator.tick();
  assert.equal(sent.length, 3, 'told once');
  assert.equal(readFleetView(fleet.directory, { fleetId: 'a' }).fleet.goal, 'Make the first minute say wow');
  assert.equal(fleet.state.plan.goal, 'Work on operator jobs', 'the run keeps its plan (its identity)');
  // Priority: 9 then 7 first, the rest in the app's own order.
  assert.deepEqual(intake.order([{ issue: 5 }, { issue: 9 }, { issue: 2 }, { issue: 7 }]).map(piece => piece.issue), [2, 5, 7, 9]);
  await operator.setPriority({ issues: [9, 7], by: 'mario' });
  assert.deepEqual(intake.order([{ issue: 5 }, { issue: 9 }, { issue: 2 }, { issue: 7 }]).map(piece => piece.issue), [9, 7, 2, 5]);
  status = await operator.tick();
  assert.deepEqual(status.priority, [9, 7]);
  const view = readFleetView(fleet.directory, { fleetId: 'a' });
  assert.deepEqual(view.intake.priority, [9, 7]);
  assert.deepEqual(view.controls.addWork.label, 'swarm');
  // Saved in the fleet folder: a new operator keeps it.
  operator.release();
  const next = operatorFor(setup, { intake });
  assert.deepEqual(next.state.priority, [9, 7]);
  next.acquire();
  await next.setPriority({ issues: [] });
  assert.deepEqual(next.state.priority, []);
  next.release();
  assert.throws(() => validateOperatorRequest({ kind: 'set-priority', issues: [3, 3] }), /different issue numbers/);
  assert.throws(() => validateOperatorRequest({ kind: 'set-priority', issues: ['3'] }), /issue numbers/);
  assert.throws(() => validateOperatorRequest({ kind: 'set-goal', text: '  ' }), /goal is text/);
});

test('cancel-task and retry-task are carried out by the intake; without an intake they are refused', async () => {
  const setup = await deployed(), { fleet } = setup;
  const intake = fakeIntake(), done = [];
  intake.cancelTask = async (taskId, { by }) => { if (taskId === 'velita-404') throw new Error('velita-404 is not a piece this intake handed out.'); done.push(['cancel', taskId, by]); return `${taskId} is cancelled.`; };
  intake.retryTask = async (taskId, { freshTeam, by }) => { done.push(['retry', taskId, freshTeam, by]); return `${taskId} goes round again.`; };
  const operator = operatorFor(setup, { intake });
  operator.acquire();
  const cancel = requestFleetOperator(fleet.directory, { kind: 'cancel-task', taskId: 'velita-12', by: 'mario' });
  const retry = requestFleetOperator(fleet.directory, { kind: 'retry-task', taskId: 'velita-13-a2', freshTeam: true, by: 'mario' });
  const missing = requestFleetOperator(fleet.directory, { kind: 'cancel-task', taskId: 'velita-404' });
  await operator.tick();
  assert.deepEqual(done, [['cancel', 'velita-12', 'mario'], ['retry', 'velita-13-a2', true, 'mario']]);
  assert.deepEqual([cancel, retry, missing].map(id => readFleetOperatorRequest(fleet.directory, id).status), ['done', 'done', 'refused']);
  assert.match(readFleetOperatorRequest(fleet.directory, missing).text, /not a piece/);
  const feed = feedOf(fleet);
  assert.equal(feed.find(line => line.type === 'operator.task_cancelled').by, 'mario');
  assert.equal(feed.find(line => line.type === 'operator.task_retried').taskId, 'velita-13-a2');
  // Busy intake: the action waits for the next round.
  intake.busy = true;
  const later = requestFleetOperator(fleet.directory, { kind: 'retry-task', taskId: 'velita-14' });
  await operator.tick();
  assert.equal(readFleetOperatorRequest(fleet.directory, later).status, 'queued');
  intake.busy = false;
  await operator.tick();
  assert.equal(readFleetOperatorRequest(fleet.directory, later).status, 'done');
  operator.release();
  // No intake: refused with the reason.
  const bare = operatorFor(setup);
  bare.acquire();
  const refused = await bare.tick().then(() => requestFleetOperator(fleet.directory, { kind: 'cancel-task', taskId: 'velita-12' }));
  await bare.tick();
  assert.equal(readFleetOperatorRequest(fleet.directory, refused).status, 'refused');
  assert.match(readFleetOperatorRequest(fleet.directory, refused).text, /no issue intake/);
  assert.throws(() => validateOperatorRequest({ kind: 'cancel-task', taskId: 12 }), /Name the board task/);
  assert.throws(() => validateOperatorRequest({ kind: 'retry-task', taskId: 'velita-1', freshTeam: 'yes' }), /true or false/);
  assert.throws(() => validateOperatorRequest({ kind: 'pause' }), /says why/);
  assert.throws(() => validateOperatorRequest({ kind: 'resume', by: 'a\nb' }), /one line/);
  bare.release();
});

test('the control door: own token, only the listed kinds, every field checked, progress per request, by in the feed', async t => {
  const setup = await deployed(), { fleet } = setup;
  const VIEWER = 'fleetview0123456789abcdefABCDEF_-fleetview', CONTROL = 'control0123456789abcdefABCDEF_-control-door';
  assert.throws(() => createFleetPresentationServer({ token: VIEWER, controlToken: VIEWER, fleets: [{ id: 'a', directory: fleet.directory }] }), /own token/);
  const server = createFleetPresentationServer({ token: VIEWER, controlToken: CONTROL, fleets: [{ id: 'velita-a', directory: fleet.directory }] });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body, token = CONTROL, headers = { 'Content-Type': 'application/json' }) => fetch(`${base}/v1/fleets/velita-a/requests`,
    { method: 'POST', headers: { Authorization: `Bearer ${token}`, ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  const get = (path, token = VIEWER) => fetch(base + path, { headers: { Authorization: `Bearer ${token}` } });
  const codeOf = async response => [response.status, (await response.json()).error?.code];

  assert.deepEqual((await (await get('/v1/fleets')).json()).capabilities.commands, true);
  assert.deepEqual(await codeOf(await post({ kind: 'resume', by: 'mario' }, VIEWER)), [403, 'CONTROL_TOKEN_REQUIRED']);
  assert.deepEqual(await codeOf(await post({ kind: 'resume', by: 'mario' }, 'x'.repeat(40))), [401, 'UNAUTHORIZED']);
  assert.deepEqual(await codeOf(await post({ kind: 'reboot', by: 'mario' })), [400, 'UNKNOWN_KIND']);
  assert.deepEqual(await codeOf(await post({ kind: 'resume' })), [400, 'MISSING_FIELD']);
  assert.deepEqual(await codeOf(await post({ kind: 'resume', by: 'mario', machines: 3 })), [400, 'UNKNOWN_FIELD']);
  assert.deepEqual(await codeOf(await post({ kind: 'pause', by: 'mario' })), [400, 'MISSING_FIELD']);
  assert.deepEqual(await codeOf(await post({ kind: 'resize', by: 'mario', machines: '4' })), [400, 'INVALID_FIELD']);
  assert.deepEqual(await codeOf(await post({ kind: 'rollout', by: 'mario', bundlePath: '/tmp/x.tgz' })), [400, 'UNKNOWN_FIELD'], 'no bundle over the door');
  assert.deepEqual(await codeOf(await post({ kind: 'rollout', by: 'mario', reasoningEffort: 'medium' })), [400, 'INVALID_FIELD'], 'not an effort this model lists');
  assert.deepEqual(await codeOf(await post({ kind: 'rollout', by: 'mario', endpoints: ['http://plain.example/v1'] })), [400, 'INVALID_FIELD']);
  assert.deepEqual(await codeOf(await post({ kind: 'rollout', by: 'mario' })), [400, 'MISSING_FIELD']);
  assert.deepEqual(await codeOf(await post({ kind: 'clear', by: 'mario', machine: { m: 3 } })), [400, 'INVALID_FIELD']);
  assert.deepEqual(await codeOf(await post({ kind: 'set-priority', by: 'mario', issues: 'all' })), [400, 'INVALID_FIELD']);
  assert.deepEqual(await codeOf(await post({ kind: 'cancel-task', by: 'mario', taskId: '../x' })), [400, 'INVALID_FIELD']);
  assert.deepEqual(await codeOf(await post('{not json')), [400, 'INVALID_JSON']);
  assert.deepEqual(await codeOf(await post([1, 2])), [400, 'INVALID_REQUEST']);
  assert.deepEqual(await codeOf(await post({ kind: 'resume', by: 'mario' }, CONTROL, { 'Content-Type': 'text/plain' })), [415, 'JSON_REQUIRED']);
  assert.deepEqual(await codeOf(await post({ kind: 'set-goal', by: 'mario', text: 'x'.repeat(20_000) })), [413, 'BODY_TOO_LARGE']);
  assert.deepEqual(await codeOf(await fetch(`${base}/v1/fleets/velita-a`, { method: 'POST', headers: { Authorization: `Bearer ${CONTROL}` } })), [405, 'METHOD_NOT_ALLOWED']);
  assert.deepEqual(await codeOf(await fetch(`${base}/v1/fleets/velita-a/requests`, { method: 'DELETE', headers: { Authorization: `Bearer ${CONTROL}` } })), [405, 'METHOD_NOT_ALLOWED']);
  assert.equal(existsSync(join(fleet.directory, 'operator', 'requests')) ? readdirSync(join(fleet.directory, 'operator', 'requests')).length : 0, 0, 'nothing refused was filed');

  // Every kind the door takes, filed and carried out by the running operator.
  const intake = fakeIntake();
  intake.cancelTask = async taskId => `${taskId} is cancelled.`; intake.retryTask = async taskId => `${taskId} goes round again.`;
  intake.order = queue => queue; intake.cfg = { label: 'swarm' };
  recordCommands(fleet);
  const operator = operatorFor(setup, { intake });
  operator.acquire();
  await operator.tick();
  const bodies = [
    { kind: 'pause-intake' }, { kind: 'resume-intake' }, { kind: 'set-goal', text: 'Ship the voice first' }, { kind: 'set-priority', issues: [12, 7] },
    { kind: 'cancel-task', taskId: 'velita-12' }, { kind: 'retry-task', taskId: 'velita-7', freshTeam: true }, { kind: 'clear', machine: 'm2' },
    { kind: 'rollout', reasoningEffort: 'xhigh', endpoints: ['https://model-b.example.test/v1'] }, { kind: 'resize', machines: 3 },
    { kind: 'pause', why: 'checking the bill' }, { kind: 'resume' },
  ];
  const ids = [];
  for (const body of bodies) {
    const response = await post({ ...body, by: 'mario' });
    const answer = await response.json();
    assert.equal(response.status, 202, `${body.kind}: ${JSON.stringify(answer)}`);
    assert.deepEqual([answer.request.kind, answer.request.status, answer.request.by], [body.kind, 'waiting', 'mario']);
    ids.push(answer.request.id);
    // Rounds in between: a pause filed with the others would be undone at once by the resume after it.
    await operator.tick(); await operator.settle(); await operator.tick();
  }
  for (const [index, id] of ids.entries()) {
    const answer = await (await get(`/v1/fleets/velita-a/requests/${id}`)).json();
    assert.equal(answer.request.status, 'done', `${bodies[index].kind}: ${answer.request.text}`);
  }
  assert.deepEqual(fleet.state.plan.modelProvider.baseUrls, ['https://model-b.example.test/v1']);
  assert.equal(fleet.state.plan.reasoningEffort, 'xhigh');
  // Every request is in the feed with who sent it.
  const feed = feedOf(fleet).filter(line => line.request && ids.includes(line.request));
  for (const id of ids) assert.ok(feed.some(line => line.request === id && line.by === 'mario'), `feed line for ${bodies[ids.indexOf(id)].kind}`);
  const view = (await (await get('/v1/fleets/velita-a')).json()).fleet;
  assert.ok(view.feed.some(line => line.by === 'mario'));
  assert.equal(view.fleet.goal, 'Ship the voice first');
  // Sent twice with one requestId: the first one stands.
  const first = await post({ kind: 'set-goal', text: 'Once', by: 'mario', requestId: 'flujo-goal-1' });
  assert.equal(first.status, 202);
  const again = await post({ kind: 'set-goal', text: 'Twice', by: 'mario', requestId: 'flujo-goal-1' });
  assert.equal(again.status, 200);
  assert.equal(readdirSync(join(fleet.directory, 'operator', 'requests')).length, 1);
  await operator.tick();
  assert.equal(operator.state.goal.text, 'Once');
  assert.deepEqual(await codeOf(await get('/v1/fleets/velita-a/requests/nothing-here')), [404, 'REQUEST_NOT_FOUND']);
  assert.deepEqual(await codeOf(await get('/v1/fleets/velita-a/requests/NOPE')), [404, 'REQUEST_NOT_FOUND']);
  operator.release();
});

test('the CLI files the new requests', async () => {
  const setup = await deployed(), { fleet } = setup;
  const out = [], err = [];
  const io = { out: { write: text => out.push(text) }, err: { write: text => err.push(text) } };
  assert.equal(await runOperatorCli(['pause', fleet.directory, '--why', 'night', '--by', 'mario'], io), 0, err.join(''));
  assert.equal(await runOperatorCli(['pause', fleet.directory], io), 1);
  assert.match(err.at(-1), /says why/);
  assert.equal(await runOperatorCli(['resume', fleet.directory], io), 0);
  assert.equal(await runOperatorCli(['set-goal', fleet.directory, '--text', 'Voice first'], io), 0);
  assert.equal(await runOperatorCli(['set-priority', fleet.directory, '--issues', '#12,7'], io), 0);
  assert.equal(await runOperatorCli(['set-priority', fleet.directory, '--issues', 'none'], io), 0);
  assert.equal(await runOperatorCli(['cancel-task', fleet.directory, '--task', 'velita-12'], io), 0);
  assert.equal(await runOperatorCli(['retry-task', fleet.directory, '--task', 'velita-12', '--fresh-team'], io), 0);
  const filed = readdirSync(join(fleet.directory, 'operator', 'requests')).map(name => JSON.parse(readFileSync(join(fleet.directory, 'operator', 'requests', name), 'utf8')));
  const byKind = kind => filed.filter(request => request.kind === kind);
  assert.deepEqual([byKind('pause')[0].why, byKind('pause')[0].by], ['night', 'mario']);
  assert.deepEqual(byKind('set-priority').map(request => request.issues).sort((a, b) => a.length - b.length), [[], [12, 7]]);
  assert.equal(byKind('retry-task')[0].freshTeam, true);
  assert.equal(byKind('set-goal')[0].text, 'Voice first');
});

test('resize after an interrupted grow finishes the partial grow AND grows to a higher target; resume skips parked machines', async () => {
  const setup = await deployed({ machines: 2 }), { fly, fleet } = setup;
  const intake = fakeIntake();
  const operator = operatorFor(setup, { intake });
  operator.acquire();
  // Simulate an interrupted grow to 3 machines (m2 not created yet) while user requests resize to 4!
  fleet.state.grow = { from: 2, machines: 3, done: {} };
  const grown = await operator.resize({ machines: 4 });
  assert.equal(grown.status, 'done', grown.lastError);
  assert.equal(fleet.state.plan.machines, 4);
  assert.equal(fly.state.machines.length, 4);

  // Park m2 and m3, then pause and resume the fleet: resume must NOT start parked machines m2 or m3!
  await operator.resize({ machines: 2 });
  await operator.tick(); await operator.tick();
  assert.equal(fly.state.machines[2].state, 'stopped');
  assert.equal(fly.state.machines[3].state, 'stopped');
  await operator.pause({ why: 'maintenance', by: 'tester' });
  await operator.tick();
  assert.ok(fly.state.machines.every(m => m.state === 'stopped'));
  fly.state.starts.length = 0;
  await operator.resume({ by: 'tester' });
  await operator.tick();
  assert.deepEqual(fly.state.starts.sort(), [fly.state.machines[0].id, fly.state.machines[1].id].sort(), 'parked machines m2 and m3 were never started on resume');
  assert.equal(fly.state.machines[2].state, 'stopped');
  assert.equal(fly.state.machines[3].state, 'stopped');

  // Direct fleet.stop() + fleet.start() also skips parked machines (#155).
  await fleet.stop({ cycle: 'direct-stop-155' });
  fly.state.starts.length = 0;
  await fleet.start({ attempt: 'direct-start-155' });
  assert.deepEqual(fly.state.starts.sort(), [fly.state.machines[0].id, fly.state.machines[1].id].sort(), 'direct fleet.start skips parked machines');
  assert.equal(fly.state.machines[2].state, 'stopped');
  assert.equal(fly.state.machines[3].state, 'stopped');

  // A parked machine started by hand is noticed and stopped again by the operator, with a feed note (#155).
  fly.state.machines[2].state = 'started';
  await operator.tick();
  assert.equal(fly.state.machines[2].state, 'stopped', 'manually started parked machine was stopped again');
  assert.ok(feedOf(fleet).some(line => line.type === 'operator.machine_parked_running' && line.machine === 'm2'));
  operator.release();
});

test('autoscale grows and parks machines with queue demand, auto-pauses when idle, auto-resumes on new issues, and exposes gpuPool status', async () => {
  const setup = await deployed({ machines: 1 }), { fly, fleet } = setup;
  let now = Date.UTC(2026, 11, 15, 12, 0, 0);
  let queuedItems = [{ issue: 1 }, { issue: 2 }, { issue: 3 }, { issue: 4 }];
  const intake = fakeIntake();
  intake.tick = async ({ observation }) => {
    intake.rounds.push({ observation: Boolean(observation) });
    return { queue: queuedItems, events: [] };
  };
  let poolTicks = 0;
  const fakeGpuPool = {
    runningLoop: false,
    async tick() { poolTicks += 1; },
    status() {
      return {
        at: new Date(now).toISOString(),
        observed: { burst: { ready: 1, starting: 0, stopped: 0, failed: 0 } },
        endpoints: [{ id: 'r1', gpu: 'H200' }],
        lane: { capacity: 4, inFlight: 1, queued: 0, slowQueued: 0 },
        decision: { burst: 1, reason: 'demand' },
        problems: [],
      };
    },
  };
  const operator = operatorFor(setup, {
    intake,
    now: () => now,
    autoscale: { minMachines: 1, maxMachines: 3, tasksPerMachine: 2, scaleDownAfterS: 60, idlePauseAfterS: 120 },
    gpuPool: fakeGpuPool,
  });
  operator.acquire();

  // 1. 4 queued items with tasksPerMachine=2 -> autoscale grows from 1 to 2 machines automatically.
  let status = await operator.tick();
  await operator.settle();
  assert.equal(poolTicks, 1, 'operator ticked attached gpuPool');
  assert.equal(fleet.state.plan.machines, 2, 'autoscale grew to 2 machines');
  assert.equal(status.gpuPool.endpoints[0].id, 'r1');
  const view = readFleetView(fleet.directory, { fleetId: 'auto', now });
  assert.equal(view.gpuPool.ready, 1);
  assert.equal(view.gpuPool.endpoints, 1);
  assert.equal(view.gpuPool.capacity, 4);

  // 2. Queue clears -> waits scaleDownAfterS -> parks m1.
  queuedItems = [];
  await operator.tick();
  assert.equal(fleet.state.machines.filter(m => !operator.state.machines[m.name.split('-').at(-1)]?.parked).length, 2, 'does not scale down immediately');
  now += 61_000;
  await operator.tick();
  await operator.settle();
  await operator.tick(); // drain & stop parked m1
  assert.equal(fly.state.machines[1].state, 'stopped', 'm1 parked after scaleDownAfterS');

  // 3. Stays completely idle for idlePauseAfterS -> auto-pauses fleet (by: autoscale) and stops m0.
  await operator.tick(); // starts idle timer
  now += 121_000;
  status = await operator.tick();
  assert.equal(status.paused.by, 'autoscale');
  assert.equal(status.paused.stopped, true);
  assert.equal(fly.state.machines[0].state, 'stopped');

  // 4. New issue lands on GitHub while auto-paused -> GitHub-only intake peek wakes and auto-resumes m0 (skipping parked m1)!
  queuedItems = [{ issue: 99 }];
  fly.state.starts.length = 0;
  now += 10_000;
  status = await operator.tick();
  assert.equal(status.paused, null, 'fleet auto-resumed when queued work arrived');
  assert.deepEqual(fly.state.starts, [fly.state.machines[0].id], 'only m0 started; m1 stayed parked');

  // 5. A human pause is NEVER overridden by autoscale even when queued work exists.
  await operator.pause({ why: 'manual stop', by: 'moe' });
  await operator.tick();
  now += 10_000;
  status = await operator.tick();
  assert.equal(status.paused.by, 'moe', 'human pause stayed paused');
  assert.equal(fly.state.machines[0].state, 'stopped');
  operator.release();
});

/* ---------------- rounds over time, with a provider, a board and people that do not always play along ---------------- */
const MINUTE = 60_000;
/** An operator with its own clock on a fake fleet whose board holds the tasks in "world.workflows". One tick is a minute. */
async function rigged({ machines = 3, workflows = [], ...extra } = {}) {
  const setup = await deployed({ machines }), world = { now: Date.UTC(2026, 11, 15, 12), workflows };
  const read = setup.fleet.request;
  setup.fleet.request = async (path, body) => path === '/operator/command' ? { ok: true } : { ...await read(path, body), workflows: world.workflows };
  const operator = operatorFor(setup, { now: () => world.now, ...extra });
  operator.acquire();
  const tick = async (ms = MINUTE) => { world.now += ms; const status = await operator.tick(); await operator.settle(); return status; };
  const ticks = async n => { let status; for (let i = 0; i < n; i++) status = await tick(); return status; };
  return { ...setup, operator, world, tick, ticks, up: () => setup.fly.state.machines.map(machine => machine.state === 'started') };
}
/** An intake whose queue is "intake.queue", with no pieces of its own. */
const queueIntake = (queue = []) => { const intake = fakeIntake(); Object.assign(intake, { queue, tick: async () => ({ queue: intake.queue, events: [] }) }); return intake; };
/** Provider calls "fly machine <verb>" fail while "when()" says so. */
function refuse(fleet, verb, when) {
  const run = fleet.infrastructure.run;
  fleet.infrastructure.run = async (args, options) => { if (args[0] === 'machine' && args[1] === verb && when(args[2])) throw new Error('HTTP 503'); return run(args, options); };
}

test('a resume after a pause that stopped only some machines starts them again and opens the fleet', async () => {
  for (const changedWhy of [false, true]) {
    const { fly, fleet, operator, tick, ticks, up } = await rigged({ intake: fakeIntake() });
    await tick();
    let bad = true; const m1 = fly.state.machines[1].id;
    refuse(fleet, 'stop', id => bad && id === m1);
    await operator.pause({ why: 'night' });
    const status = await tick();
    assert.equal(status.paused.stopped, false);
    assert.ok(up().includes(false), 'some machines are down');
    bad = false;
    if (changedWhy) operator.pause({ why: 'night, and the bill' });
    await operator.resume({ by: 'mario' });
    const after = await ticks(5);
    assert.equal(after.state, 'running');
    assert.deepEqual(up(), [true, true, true]);
    assert.equal(fleet.closed(), false);
    assert.equal(after.machines.some(machine => machine.failing), false);
    operator.release();
  }
});

test('a pause finishes although one machine is gone at the provider', async () => {
  const { fly, fleet, operator, tick, ticks, up } = await rigged({ intake: fakeIntake() });
  await tick();
  const [gone] = fly.state.machines.splice(2, 1), run = fleet.infrastructure.run;
  fleet.infrastructure.run = async (args, options) => { if (args[1] === 'stop' && args[2] === gone.id) throw new Error('machine not found'); return run(args, options); };
  await operator.pause({ why: 'GPU credit is used up', by: 'money guard' });
  const status = await ticks(5);
  assert.deepEqual(up(), [false, false]);
  assert.equal(status.paused.stopped, true);
  operator.release();
});

test('paused and cancelled board tasks are no work: the idle fleet gets smaller and pauses', async () => {
  const workflows = [...['a', 'b', 'c', 'd'].map(taskId => ({ taskId, status: 'paused', paused: true })), { taskId: 'e', status: 'cancelled' },
    { taskId: 'a-child', parentTask: 'a', status: 'ready', assignee: 'm2-a1' }];
  const { operator, ticks, up } = await rigged({ workflows, intake: queueIntake(), autoscale: { maxMachines: 3, tasksPerMachine: 2, scaleDownAfterS: 600, idlePauseAfterS: 1800 } });
  const status = await ticks(60);
  assert.deepEqual(up(), [false, false, false]);
  assert.equal(status.paused.by, 'autoscale');
  operator.release();
});

test('a parked machine whose team works on board tasks is not stopped under it', async () => {
  const workflows = ['a1', 'a2'].map(id => ({ taskId: 'task-' + id, status: 'running', assignee: 'm2-' + id, lease: { owner: 'm2-' + id } }));
  // Autoscale: two tasks fill one machine, but they are m2's. Nobody could take them over, so m2 stays until they are done.
  const scaled = await rigged({ workflows, autoscale: { maxMachines: 3, tasksPerMachine: 2, scaleDownAfterS: 600 } });
  let status = await scaled.ticks(240);
  assert.deepEqual(scaled.up(), [true, false, true]);
  assert.equal(status.machines[2].parked.draining, true);
  scaled.world.workflows = workflows.map(task => ({ ...task, status: 'accepted' }));
  await scaled.ticks(2);
  assert.deepEqual(scaled.up(), [true, false, false]);
  scaled.operator.release();
  // A person's resize waits for the team too, at most drainMinutes, and then says what is left lying.
  const asked = await rigged({ workflows, drainMinutes: 30 });
  await asked.operator.resize({ machines: 2 });
  await asked.ticks(29); // the first of these rounds has not read the board yet
  assert.deepEqual(asked.up(), [true, true, true]);
  status = await asked.ticks(4);
  assert.deepEqual(asked.up(), [true, true, false]);
  assert.match(status.problems.join('\n'), /m2 is parked with open tasks on the board \(task-a1, task-a2\)/);
  asked.operator.release();
});

test('pieces a parked team left open after drainMinutes go to the other teams', async () => {
  const state = { issues: [1, 2, 3].map(number => ({ number, title: 'T', body: 'x' })), tasks: new Map(), paused: [] };
  const github = { listIssues: async () => state.issues, viewIssue: async () => ({ state: 'OPEN', labels: ['swarm'] }), listOpenPrs: async () => [], comment: async () => {}, labels: async () => {} };
  const board = { assign: async task => { state.tasks.set(task.taskId, { ...task, status: 'running' }); }, rejections: async () => 0, message: async () => {},
    pause: async taskId => { state.paused.push(taskId); Object.assign(state.tasks.get(taskId), { status: 'paused', paused: true }); } };
  let clock = () => 0;
  const intake = createIssueIntake({ github, board, workspace: {}, label: 'swarm', taskPrefix: 'v-', now: () => clock() });
  const { operator, world, tick, up, fleet } = await rigged({ intake, drainMinutes: 120 });
  clock = () => world.now;
  const round = async ms => { world.workflows = [...state.tasks.values()]; return tick(ms); };
  await round(); await round();
  const orphan = Object.values(intake.records).find(task => task.team === 2);
  await operator.resize({ machines: 2 });
  await round();
  assert.deepEqual(up(), [true, true, true]);
  await round(121 * MINUTE);
  assert.deepEqual(up(), [true, true, false]);
  // A round that cannot read the board changes nothing: the piece may just have been accepted.
  const observe = fleet.observe; fleet.observe = async () => { throw new Error('no board'); };
  await round(); await round();
  assert.equal(intake.records[orphan.key].status, 'working');
  fleet.observe = observe;
  await round(); await round();
  const again = intake.records[orphan.key];
  assert.deepEqual([again.taskId, again.status, again.roundTeams], [orphan.taskId + '.a2', 'assigned', []]);
  assert.notEqual(again.team, 2);
  assert.ok(state.paused.includes(orphan.taskId));
  assert.ok(feedOf(fleet).some(line => line.type === 'operator.pieces_released' && line.machine === 'm2'));
  operator.release();
});

test('a lock left by a gone operator with this process\'s id is taken over; one written since this process started is not', async () => {
  const setup = await deployed(), operator = operatorFor(setup), lock = join(setup.fleet.directory, 'operator', 'lock');
  const left = JSON.stringify({ pid: process.pid, host: hostname(), startedAt: '2026-12-01T00:00:00.000Z' });
  writeFileSync(lock, left);
  assert.throws(() => operator.acquire(), /Another fleet operator runs this fleet/, 'it may be held by a thread of this process');
  const before = new Date(Date.now() - process.uptime() * 1000 - MINUTE);
  utimesSync(lock, before, before);
  operator.acquire();
  // Held now: a second operator in this process is refused, also when the clock of the file looks old.
  utimesSync(lock, before, before);
  assert.throws(() => operatorFor(setup).acquire(), /Another fleet operator runs this fleet/);
  operator.release();
  const next = operatorFor(setup); next.acquire(); next.release();
});

test('a provider that refuses to start a machine is asked again, less and less often, and the machine is not called failing', async () => {
  const { fly, fleet, operator, tick, ticks, up } = await rigged({ intake: fakeIntake() });
  await tick();
  let bad = true, asked = 0;
  refuse(fleet, 'start', () => { if (bad) asked++; return bad; });
  fly.state.crash(0);
  const status = await ticks(60);
  assert.equal(status.machines[0].failing, null);
  assert.equal(status.machines[0].restarts, 0);
  assert.ok(asked >= 10 && asked <= 16, 'after 1, 2, 4 and then every 5 minutes: ' + asked);
  assert.match(status.problems.join('\n'), /m0 could not be started \(try \d+\); tried again after/);
  bad = false;
  await ticks(5);
  assert.deepEqual(up(), [true, true, true]);
  operator.release();
});

test('"idle since" starts over after a pause, a resume and a restart of the operator', async () => {
  const setup = await rigged({ machines: 1, intake: queueIntake(), autoscale: { maxMachines: 2, idlePauseAfterS: 1800 } });
  const { operator, world, tick, ticks, up } = setup;
  await ticks(2);
  await operator.pause({ why: 'maintenance', by: 'mario' });
  await tick(); await tick(120 * MINUTE);
  await operator.resume({ by: 'mario' });
  assert.equal((await tick()).state, 'running');
  assert.equal((await ticks(28)).state, 'running');
  operator.release();
  // The next operator comes hours later: nobody watched the fleet in between.
  world.now += 5 * 60 * MINUTE;
  const next = operatorFor(setup, { now: () => world.now, intake: queueIntake(), autoscale: { maxMachines: 2, idlePauseAfterS: 1800 } });
  next.acquire();
  assert.equal((await next.tick()).state, 'running');
  assert.deepEqual(up(), [true]);
  world.now += 31 * MINUTE;
  assert.equal((await next.tick()).paused?.by, 'autoscale');
  next.release();
});

test('a grow the provider keeps refusing neither blocks getting smaller nor is asked for again and again', async () => {
  const intake = queueIntake([1, 2, 3, 4, 5, 6].map(issue => ({ issue })));
  const { fleet, operator, ticks, up } = await rigged({ machines: 2, intake, autoscale: { maxMachines: 4, scaleDownAfterS: 3600 } });
  fleet.infrastructure.createMachine = async () => { throw new Error('machine quota reached'); };
  let status = await ticks(50);
  const jobs = () => operator.state.history.filter(job => job.by === 'autoscale');
  assert.deepEqual(jobs().map(job => job.status), ['failed'], 'one job with its tries, then it waits');
  assert.match(status.problems.join('\n'), /Autoscale wants 3 machines, but its last resize to that size failed/);
  await ticks(60);
  assert.equal(jobs().length, 2, 'asked once more after scaleDownAfterS');
  intake.queue = [];
  status = await ticks(90);
  assert.deepEqual(up(), [true, false]);
  assert.deepEqual([jobs()[0].machines, jobs()[0].status], [1, 'done']);
  operator.release();
});

test('a person\'s resize stands until scaleDownAfterS passed or the work changes', async () => {
  const autoscale = { maxMachines: 5, tasksPerMachine: 2, scaleDownAfterS: 3600 };
  const more = await rigged({ machines: 1, intake: queueIntake(), autoscale });
  await more.ticks(2);
  await more.operator.resize({ machines: 3 });
  await more.ticks(50);
  assert.deepEqual(more.up(), [true, true, true]);
  await more.ticks(15);
  assert.deepEqual(more.up(), [true, false, false], 'after the hour autoscale decides again');
  more.operator.release();
  const intake = queueIntake([1, 2, 3, 4].map(issue => ({ issue })));
  const fewer = await rigged({ machines: 2, intake, autoscale });
  await fewer.ticks(2);
  await fewer.operator.resize({ machines: 1 });
  await fewer.ticks(50);
  assert.deepEqual(fewer.up(), [true, false]);
  intake.queue = [1, 2, 3, 4, 5, 6].map(issue => ({ issue }));
  await fewer.ticks(1);
  assert.deepEqual(fewer.up(), [true, true, true], 'more work than when the person decided');
  fewer.operator.release();
});

test('requests are taken in the order they were filed, whatever their ids are', async () => {
  const { fleet, operator, tick } = await rigged({ intake: fakeIntake() });
  await tick();
  const folder = join(fleet.directory, 'operator', 'requests');
  const file = (id, second, request) => writeFileSync(join(folder, id + '.json'), JSON.stringify({ ...request, id, requestedAt: new Date(Date.UTC(2026, 11, 15, 11, 0, second)).toISOString() }));
  file('waves-9f3c', 1, { kind: 'pause', why: 'quick check' });
  file('waves-1a7e', 2, { kind: 'resume' });
  file('waves-c', 3, { kind: 'set-goal', text: 'old goal' });
  file('waves-b', 4, { kind: 'set-goal', text: 'new goal' });
  const status = await tick();
  assert.deepEqual([status.state, status.goal.text], ['running', 'new goal']);
  operator.release();
});

test('requests filed within the same millisecond keep their order', async t => {
  const { fleet, operator, tick } = await rigged({ intake: fakeIntake() });
  await tick();
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  // Their names sort the other way round, as random ones can.
  for (const [id, text] of [['waves-c', 'first'], ['waves-b', 'second'], ['waves-a', 'last']]) requestFleetOperator(fleet.directory, { kind: 'set-goal', id, text });
  t.mock.timers.reset();
  assert.equal((await tick()).goal.text, 'last');
  operator.release();
});

test('while the queue is unknown the fleet neither gets smaller nor pauses, and the status says why', async () => {
  const unknown = { queueKnown: false, queue: [], events: [], problems: ['Could not list the issues: HTTP 403'] };
  for (const round of [async () => unknown, async () => { throw new Error('HTTP 403'); }]) {
    const intake = fakeIntake(); intake.tick = async () => ({ queueKnown: true, queue: [{ issue: 1 }, { issue: 2 }, { issue: 3 }], events: [], problems: [] });
    const { operator, tick, ticks, up } = await rigged({ machines: 2, intake, autoscale: { maxMachines: 3, tasksPerMachine: 2, scaleDownAfterS: 600, idlePauseAfterS: 1800 } });
    await tick();
    intake.tick = round;
    const status = await ticks(120);
    assert.deepEqual([status.state, ...up()], ['running', true, true]);
    assert.match(status.problems.join('\n'), /HTTP 403/);
    intake.tick = async () => ({ queueKnown: true, queue: [], events: [], problems: [] });
    assert.equal((await ticks(60)).paused.by, 'autoscale', 'an empty queue that is known still pauses it');
    operator.release();
  }
  const intake = fakeIntake(); intake.tick = async () => unknown;
  const { operator, tick } = await rigged({ machines: 1, intake });
  assert.equal((await tick()).intake.queue, null);
  operator.release();
});

test('a task action the intake cannot finish yet stays queued with the reason, without holding up the others', async () => {
  const intake = fakeIntake(), calls = []; let open = true;
  intake.cancelTask = async taskId => { calls.push('cancel ' + taskId); if (open && taskId === 'velita-1') throw Object.assign(new Error('Could not close PR #7: HTTP 502'), { busy: true }); return 'cancelled.'; };
  intake.retryTask = async taskId => { calls.push('retry ' + taskId); return 'again.'; };
  const { fleet, operator, tick } = await rigged({ intake });
  const ids = [{ kind: 'cancel-task', taskId: 'velita-1' }, { kind: 'retry-task', taskId: 'velita-1' }, { kind: 'cancel-task', taskId: 'velita-2' }]
    .map((request, index) => requestFleetOperator(fleet.directory, { ...request, id: 'action-' + index }));
  await tick();
  const statuses = () => ids.map(id => readFleetOperatorRequest(fleet.directory, id).status);
  assert.deepEqual(statuses(), ['queued', 'queued', 'done']);
  assert.match(readFleetOperatorRequest(fleet.directory, ids[0]).text, /Could not close PR #7/);
  open = false; await tick();
  assert.deepEqual(statuses(), ['done', 'done', 'done']);
  assert.deepEqual(calls, ['cancel velita-1', 'cancel velita-2', 'cancel velita-1', 'retry velita-1'], 'in their order for one task');
  operator.release();
});

test('the CLI keeps a value whole when it contains "=", and --fresh-team may be written with a value', async () => {
  const { fleet } = await deployed(), err = [];
  const io = { out: { write() {} }, err: { write: text => err.push(text) } };
  const filed = () => readdirSync(join(fleet.directory, 'operator', 'requests')).map(name => JSON.parse(readFileSync(join(fleet.directory, 'operator', 'requests', name), 'utf8')));
  assert.equal(await runOperatorCli(['set-goal', fleet.directory, '--text=coverage=90 and\np95=200ms'], io), 0, err.join(''));
  assert.equal(filed()[0].text, 'coverage=90 and\np95=200ms');
  for (const [flag, expected] of [['--fresh-team=true', true], ['--fresh-team=false', false], ['--fresh-team', true]]) {
    assert.equal(await runOperatorCli(['retry-task', fleet.directory, '--task', 'velita-12', '--by=' + flag.length, flag], io), 0);
    assert.equal(filed().find(request => request.by === String(flag.length)).freshTeam, expected, flag);
  }
  assert.equal(await runOperatorCli(['retry-task', fleet.directory, '--task', 'velita-12', '--fresh-team=maybe'], io), 1);
});

test('every export of the operator, the intake and the parts ledger is declared for TypeScript, with the calls apps use', async () => {
  const typesOf = name => readFileSync(new URL('../src/' + name + '/index.d.mts', import.meta.url), 'utf8');
  for (const name of ['fleet-operator', 'issue-intake', 'work-parts']) {
    const types = typesOf(name), exported = Object.keys(await import('../src/' + name + '/index.mjs'));
    assert.deepEqual(exported.filter(value => !new RegExp('export (const|function|class) ' + value + '\\b').test(types)), [], name);
  }
  const operator = typesOf('fleet-operator');
  for (const part of ['pause(', 'resume(', 'setGoal(', 'setPriority(', 'controlToken?', "'paused'", 'controls:', 'gpuPool?:', ...OPERATOR_REQUESTS.map(kind => "'" + kind + "'")]) assert.ok(operator.includes(part), part);
  for (const call of ['cancelTask(', 'retryTask(', 'releaseTeam(', 'ciGraceSeconds?', 'minWaitMs?']) assert.ok(typesOf('issue-intake').includes(call), call);
});

/* ---------------- stops that must be true (FACTORY#165, FACTORY#166) ---------------- */
test('a pause after a resume that started only some machines asks the provider and stops the ones that run (#166)', async () => {
  // The new pause took over "stopped" from the earlier one, and the fleet's journal still said stopped: m0 and m1 ran on.
  const { fly, fleet, operator, tick, up } = await rigged({ intake: fakeIntake() });
  await tick();
  await operator.pause({ why: 'night' });
  assert.equal((await tick()).paused.stopped, true);
  let bad = true; const m2 = fly.state.machines[2].id;
  refuse(fleet, 'start', id => bad && id === m2);
  await operator.resume({ by: 'mario' });
  let status = await tick();
  assert.deepEqual(up(), [true, true, false], 'the provider refused m2; m0 and m1 run');
  assert.equal(fleet.state.status, 'stopped', 'the journal still says stopped');
  assert.match(status.problems.join('\n'), /could not be started again: Could not start factory-operator-test-m2/);
  // The money guard pauses the fleet now.
  const pauseId = requestFleetOperator(fleet.directory, { kind: 'pause', why: 'GPU credit is used up', by: 'money guard' });
  status = await tick();
  assert.deepEqual(up(), [false, false, false], 'every machine is stopped');
  assert.deepEqual([status.paused.stopped, status.paused.resuming], [true, false]);
  assert.equal(readFleetOperatorRequest(fleet.directory, pauseId).status, 'done');
  // A pause whose stop the provider does not confirm is not recorded as stopped.
  bad = false;
  await operator.resume({ by: 'mario' });
  assert.deepEqual(up(), [false, false, false]);
  await tick();
  assert.deepEqual(up(), [true, true, true]);
  const run = fleet.infrastructure.run;
  fleet.infrastructure.run = async (args, options) => args[0] === 'machine' && args[1] === 'stop' && args[2] === m2 ? '' : run(args, options);
  const again = requestFleetOperator(fleet.directory, { kind: 'pause', why: 'night' });
  status = await tick();
  assert.equal(status.paused.stopped, false);
  assert.match(status.problems.join('\n'), /m2 \(started\) still runs at the provider/);
  assert.equal(readFleetOperatorRequest(fleet.directory, again).status, 'running');
  fleet.infrastructure.run = run;
  status = await tick();
  assert.deepEqual([up(), status.paused.stopped], [[false, false, false], true]);
  operator.release();
});

test('a pause filed while a resume starts the machines stands, and stops them again (#166)', async () => {
  const { fleet, operator, tick, up } = await rigged({ intake: fakeIntake() });
  await tick();
  await operator.pause({ why: 'night' });
  await tick();
  const start = fleet.start.bind(fleet);
  let pauseId;
  fleet.start = async (...args) => {
    const started = await start(...args);
    pauseId = (await operator.pause({ why: 'GPU credit is used up', by: 'money guard' })).id;
    return started;
  };
  await operator.resume({ by: 'mario' });
  let status = await tick();
  assert.equal(status.state, 'paused', 'the resume did not undo the pause filed during it');
  assert.equal(status.paused.why, 'GPU credit is used up');
  status = await tick();
  assert.deepEqual(up(), [false, false, false]);
  assert.equal(status.paused.stopped, true);
  assert.equal(readFleetOperatorRequest(fleet.directory, pauseId).status, 'done');
  operator.release();
});

test('Ctrl+C tells a running rollout to stop and keeps the lock until it has; the next operator finishes it (#166)', async () => {
  const setup = await deployed(), { fly, fleet } = setup;
  let reached, open;
  const atFirstCheck = new Promise(resolve => { reached = resolve; }), gate = new Promise(resolve => { open = resolve; });
  fly.state.onExec = async () => { reached(); await gate; };
  const operator = operatorFor(setup, { intervalMs: 20 });
  const id = requestFleetOperator(fleet.directory, { kind: 'rollout', changes: { reasoningEffort: 'xhigh' } });
  const controller = new AbortController();
  const running = operator.run({ signal: controller.signal });
  await atFirstCheck;
  controller.abort();
  // The old operator gave the lock back after one second while the job went on changing the fleet.
  await new Promise(resolve => setTimeout(resolve, 1500));
  const lock = join(fleet.directory, 'operator', 'lock');
  assert.ok(existsSync(lock), 'the lock stays while the job runs');
  assert.throws(() => operatorFor(setup).acquire(), /Another fleet operator runs this fleet/);
  open();
  await running;
  assert.equal(existsSync(lock), false);
  const saved = JSON.parse(readFileSync(join(fleet.directory, 'operator', 'state.json'), 'utf8'));
  assert.deepEqual(saved.jobs.map(job => [job.id, job.status, job.attempts]), [[id, 'pending', 0]], 'stopped where it was, not a failed try');
  assert.equal(Object.keys(fleet.state.planUpdate.done).length, 1, 'it stopped before the next machine');
  assert.equal(fleet.state.planUpdate.completedAt, undefined);
  fly.state.onExec = null;
  const next = operatorFor(setup);
  next.acquire();
  await next.tick(); await next.settle();
  assert.equal(next.writeStatus().history[0].status, 'done');
  assert.ok(fly.state.machines.every(machine => effortOf(machine.secret) === 'xhigh'));
  next.release();
});

test('resize needs a number of machines and stays within an upper limit (#166)', async () => {
  const setup = await deployed(), { fleet } = setup;
  const err = [], io = { out: { write: () => {} }, err: { write: text => err.push(text) } };
  // "--machines" with no number became Number(true) === 1: the fleet was parked down to m0.
  for (const args of [['--machines'], ['--machines', '--by', 'mario'], ['--machines', 'two'], ['--machines=']]) {
    assert.equal(await runOperatorCli(['resize', fleet.directory, ...args], io), 1, args.join(' '));
    assert.match(err.at(-1), /--machines <n>/);
  }
  assert.equal(await runOperatorCli(['resize', fleet.directory, '--machines', '101'], io), 1);
  assert.match(err.at(-1), /at most 100/);
  assert.throws(() => validateOperatorRequest({ kind: 'resize', machines: 1e6 }), /at most 100/);
  assert.equal(existsSync(join(fleet.directory, 'operator', 'requests')) ? readdirSync(join(fleet.directory, 'operator', 'requests')).length : 0, 0);
  // An operator may set a lower limit; autoscale stays within it.
  assert.throws(() => operatorFor(setup, { maxMachines: 4, autoscale: { maxMachines: 6 } }), /autoscale.maxMachines must be at most maxMachines \(4\)/);
  assert.throws(() => operatorFor(setup, { maxMachines: 101 }), /maxMachines must be a whole number from 1 to 100/);
  const operator = operatorFor(setup, { maxMachines: 4 });
  operator.acquire();
  assert.equal((await operator.resize({ machines: 5 })).status, 'refused');
  assert.match(operator.writeStatus().requests[0].text, /at most 4 machines/);
  assert.equal(fleet.state.plan.machines, 3);
  operator.release();
});

/** A deploy whose machine m<index> is made by the provider, but the read right after it fails once (or, with `lost`, the creation itself fails first). */
async function deployLosing(index, { lost = false } = {}) {
  const fly = fakeFly(), directory = fresh(), keys = { providerKey: secret(), deployKey: fixtureDeployKey() };
  const bundlePath = join(directory, 'sdk.tgz'); writeFileSync(bundlePath, 'sdk-bytes');
  const fleet = new FactoryCloudLiteFleet({ directory: join(directory, 'fleet'), infrastructure: fly.infrastructure });
  const create = fly.infrastructure.createMachine, run = fly.infrastructure.run;
  let failRead = false, failCreate = lost;
  fly.infrastructure.createMachine = async input => {
    if (input.name.endsWith(`-m${index}`) && failCreate) { failCreate = false; throw new Error('net/http: request canceled'); }
    await create(input);
    if (input.name.endsWith(`-m${index}`) && !lost && !fly.created) { fly.created = true; failRead = true; }
  };
  fly.infrastructure.run = async (args, options) => {
    if (failRead && args[0] === 'machine' && args[1] === 'list') { failRead = false; throw new Error('read tcp: connection reset by peer'); }
    return run(args, options);
  };
  const deploy = () => fleet.deploy(plan(), { image, bundlePath, ...keys });
  await assert.rejects(deploy(), lost ? /request canceled/ : /connection reset by peer/);
  assert.equal(fleet.state.operations[`m${index}.machine-create`].state, 'unknown');
  return { fly, fleet, deploy, keys, bundlePath };
}

test('a machine whose creation got no answer is found by name: stop(), the operator\'s pause and the next deploy see it (#165)', async () => {
  // It was never recorded, so stop() and the operator left it running, and deploy refused its creation for good.
  const { fly, fleet, deploy } = await deployLosing(2);
  assert.equal(fleet.state.machines.length, 2);
  assert.deepEqual(fly.state.machines.map(machine => machine.state), ['started', 'started', 'started'], 'm2 runs at the provider');
  await fleet.stop();
  assert.deepEqual(fly.state.machines.map(machine => machine.state), ['stopped', 'stopped', 'stopped']);
  assert.deepEqual(fleet.state.machines.map(machine => machine.name), [0, 1, 2].map(i => `factory-operator-test-m${i}`));
  assert.equal(fleet.state.machines[2].reconciled.startsWith('Found by name'), true);
  // The next deploy finishes with that machine; it makes no second one.
  await deploy();
  assert.equal(fleet.state.status, 'provisioned'); assert.equal(fly.state.machines.length, 3);
  // The operator: a machine like that shows in its status, and its pause stops it.
  const other = await deployLosing(1);
  assert.equal(other.fleet.state.machines.length, 1);
  const operator = createFleetOperator({ fleet: other.fleet, keys: () => other.keys, bundlePath: other.bundlePath, intervalMs: 1000 });
  operator.acquire();
  const status = await operator.tick();
  assert.deepEqual(status.machines.map(machine => [machine.name, machine.state]), [['m0', 'started'], ['m1', 'started']]);
  await operator.pause({ why: 'night' });
  assert.equal((await operator.tick()).paused.stopped, true);
  assert.deepEqual(other.fly.state.machines.map(machine => machine.state), ['stopped', 'stopped']);
  operator.release();
});

test('a creation that got no answer and made no machine is sent again under an entry of its own (#165)', async () => {
  const { fly, fleet, deploy } = await deployLosing(1, { lost: true });
  assert.equal(fly.state.machines.length, 1);
  await deploy();
  assert.equal(fleet.state.status, 'provisioned');
  assert.deepEqual(fly.state.machines.map(machine => machine.name), [0, 1, 2].map(i => `factory-operator-test-m${i}`));
  assert.equal(fleet.state.operations['m1.machine-create.retry-2'].state, 'succeeded');
  // Two machines of this run under one name are not guessed at: the fleet says so and records neither.
  const twice = await deployLosing(2);
  twice.fly.state.machines.push({ ...structuredClone(twice.fly.state.machines[2]), id: 'machine-copy' });
  await assert.rejects(twice.deploy(), /2 machines are named factory-operator-test-m2/);
  await assert.rejects(twice.fleet.stop(), /Could not stop factory-operator-test-m2 \(2 machines are named/);
  assert.equal(twice.fleet.state.machines.length, 2);
});
