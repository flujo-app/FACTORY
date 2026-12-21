// Found in a real Greenswarm run (Nov 12, flujo-app/FACTORY#36): a caller's status read that arrived while the fleet was being
// stopped opened a new private proxy, and nothing closed it after retire; the `fly proxy` process then kept the caller alive.
// A fleet being stopped or retired opens no new connection, and stop and retire close the one that is open.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FactoryCloudLiteFleet } from '../src/cloud-lite/fleet.mjs';
import { validateCloudLitePlan } from '../src/cloud-lite/protocol.mjs';
import { tempDir } from './support/temp-dir.mjs';

const plan = () => validateCloudLitePlan({ runId: 'lite-conn', app: 'factory-lite-conn', repository: 'mario-andreschak/FLUJO', goal: 'Close what you open', machines: 1, agentsPerMachine: 1 });

/** A fleet with one started coordinator Machine, a stand-in for fly and for the private proxy that counts what it opens. */
function fleetWithProxy({ onMachineStop = async () => {}, slowProxy = null } = {}) {
  const fleet = new FactoryCloudLiteFleet({ directory: tempDir('factory-cloud-lite-conn-') });
  fleet.state = { plan: plan(), status: 'provisioned', machines: [{ id: 'm-1', name: 'factory-lite-conn-m0', volumeId: 'v-1' }], operations: {} };
  fleet.save();
  const proxies = { opened: 0, stopped: 0 };
  fleet.execute = async (_bin, args) => {
    if (args[0] === 'machine' && args[1] === 'list') return JSON.stringify([{ id: 'm-1', name: 'factory-lite-conn-m0', state: 'started', config: { metadata: { 'factory.run': 'lite-conn', 'factory.machine': 'm0' } } }]);
    if (args[0] === 'machine' && args[1] === 'stop') { await onMachineStop(); return ''; }
    return '';
  };
  fleet.infrastructure = {
    unusedLoopbackPort: async () => 1,
    proxy: async () => {
      if (slowProxy) await slowProxy();
      proxies.opened++;
      return { origin: 'http://127.0.0.1:1', check() {}, stop: async () => { proxies.stopped++; } };
    },
  };
  return { fleet, proxies };
}

test('a status read that arrives while the fleet is being stopped opens no proxy', async () => {
  let late = null;
  const { fleet, proxies } = fleetWithProxy({ onMachineStop: async () => { late = fleet.request('/operator/status'); } });
  await fleet.stop();
  await assert.rejects(late, /being stopped/);
  assert.equal(proxies.opened, 0);
  assert.ok(!fleet.connection);
});

test('stop closes the connection that is open, and retire leaves none behind', async () => {
  const { fleet, proxies } = fleetWithProxy();
  fleet.connection = { origin: 'http://127.0.0.1:1', check() {}, stop: async () => { proxies.stopped++; } };
  await fleet.stop();
  assert.equal(proxies.stopped, 1);
  assert.ok(!fleet.connection);
  // a retire whose app removal was already done (journal) still ends without a connection, and after it nothing reconnects
  fleet.state.operations['app.retire'] = { state: 'succeeded', result: { app: 'factory-lite-conn', retired: true } };
  fleet.save();
  fleet.connection = { origin: 'http://127.0.0.1:1', check() {}, stop: async () => { proxies.stopped++; } };
  await fleet.retire();
  assert.equal(fleet.state.status, 'retired');
  assert.ok(!fleet.connection);
  await assert.rejects(fleet.request('/operator/status'), /retired/);
  assert.equal(proxies.opened, 0);
});

test('a proxy that was being opened when the stop began is closed again at once', async () => {
  let release;
  const { fleet, proxies } = fleetWithProxy({ slowProxy: () => new Promise((r) => { release = r; }) });
  const opening = fleet.request('/operator/status');
  while (!release) await new Promise((r) => setImmediate(r));
  const stopping = fleet.stop();
  release();
  await assert.rejects(opening, /stopped while its connection was being opened/);
  await stopping;
  assert.equal(proxies.opened, 1);
  assert.equal(proxies.stopped, 1);
  assert.ok(!fleet.connection);
});

test('a fleet started again after a stop connects as before', async () => {
  const { fleet } = fleetWithProxy();
  await fleet.stop();
  fleet.state.operations = {};
  fleet.save();
  await fleet.start({ attempt: 'again-1' }).catch(() => {});
  assert.equal(fleet.closed(), false);
});

// Found while running a fleet on local Docker (flujo-app/FACTORY#40): a fleet that was stopped, started and stopped again kept
// running, because the second stop found the first stop's journal entry and sent nothing, while the journal said "stopped".
test('a fleet that was started again can be stopped again', async () => {
  let stops = 0;
  const { fleet } = fleetWithProxy({ onMachineStop: async () => { stops++; } });
  await fleet.stop();
  await fleet.stop();
  assert.equal(stops, 1);
  assert.equal(fleet.state.status, 'stopped');
  await fleet.start({ attempt: 'again-1' });
  assert.equal(fleet.state.status, 'provisioned');
  await fleet.stop();
  assert.equal(stops, 2);
  assert.equal(fleet.state.status, 'stopped');
  // the same start repeated is the same start: no new stop follows from it
  await fleet.start({ attempt: 'again-1' });
  await fleet.stop();
  assert.equal(stops, 2);
  await fleet.start({ attempt: 'again-2' });
  await fleet.stop();
  assert.equal(stops, 3);
  // a sealed fleet stays stopped in the journal even when its machines are started for inspection
  fleet.state.shutdownIntent = { createdAt: new Date().toISOString(), evidence: [] }; fleet.save();
  await fleet.start({ attempt: 'again-3' });
  assert.equal(fleet.state.status, 'stopped');
});

/** A fleet whose proxy leads to a coordinator that answers what `answer` says, so requests really travel. */
async function fleetWithCoordinator(t, answer) {
  const server = createServer((request, response) => {
    const { status = 200, body, drop } = request.url === '/health' ? { body: { runtime: 'factory-cloud-lite', runId: 'lite-conn' } } : answer(request);
    if (drop) return request.socket.destroy();
    response.writeHead(status, { 'Content-Type': 'application/json' }); response.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const { fleet, proxies } = fleetWithProxy();
  writeFileSync(join(fleet.directory, 'credentials.json'), JSON.stringify({ operatorToken: 'operator' }));
  fleet.infrastructure.proxy = async () => { proxies.opened++; return { origin: `http://127.0.0.1:${server.address().port}`, check() {}, stop: async () => { proxies.stopped++; } }; };
  return { fleet, proxies };
}

test('calls at the same time share one connection, and none is left behind', async t => {
  // Each opened its own proxy; the first one was forgotten and kept running.
  const { fleet, proxies } = await fleetWithCoordinator(t, () => ({ body: { ok: true } }));
  assert.deepEqual(await Promise.all([1, 2, 3].map(() => fleet.request('/operator/status'))), [{ ok: true }, { ok: true }, { ok: true }]);
  assert.deepEqual(proxies, { opened: 1, stopped: 0 });
  await fleet.disconnect();
  assert.deepEqual(proxies, { opened: 1, stopped: 1 });
});

test('an error the coordinator answers carries its status and words and keeps the connection; a broken connection is dropped', async t => {
  const { fleet, proxies } = await fleetWithCoordinator(t, request => request.url === '/operator/command' ? { status: 400, body: { error: 'This run is sealed.' } }
    : request.url === '/html' ? { status: 502, body: '<html>bad gateway</html>' } : request.url === '/drop' ? { drop: true } : { body: {} });
  await assert.rejects(fleet.request('/operator/command', {}), error => error.status === 400 && error.message === 'Fleet coordinator /operator/command returned 400: This run is sealed.');
  await assert.rejects(fleet.request('/html'), error => error.status === 502 && error.message === 'Fleet coordinator /html returned 502.');
  assert.deepEqual(proxies, { opened: 1, stopped: 0 });
  await assert.rejects(fleet.request('/drop'), error => error.status === undefined);
  assert.deepEqual(proxies, { opened: 1, stopped: 1 });
  await fleet.request('/operator/status');
  assert.equal(proxies.opened, 2);
  await fleet.disconnect();
});

/** Three machines at a provider where a stop can fail and a machine can be gone. */
function threeMachines(overrides = {}) {
  const fleet = new FactoryCloudLiteFleet({ directory: tempDir('factory-cloud-lite-stop-') });
  const names = ['id0', 'id1', 'id2'], states = new Map(names.map(id => [id, 'started'])), refuse = new Map(), sent = [], others = [];
  fleet.state = { plan: { ...plan(), machines: 3, ...overrides }, status: 'provisioned', machines: names.map((id, index) => ({ id, name: `factory-lite-conn-m${index}`, volumeId: `v${index}` })), operations: {} };
  fleet.save();
  fleet.infrastructure = {};
  fleet.execute = async (_bin, args) => {
    if (args[1] === 'list') return JSON.stringify([...[...states].map(([id, state]) => ({ id, state, name: `factory-lite-conn-m${id.at(-1)}`, config: { metadata: { 'factory.run': 'lite-conn' }, mounts: [{ volume: `v${id.at(-1)}` }] } })), ...others]);
    if (args[1] === 'stop') {
      sent.push(args[2]);
      if (refuse.get(args[2]) > 0) { refuse.set(args[2], refuse.get(args[2]) - 1); throw new Error('net/http: TLS handshake timeout'); }
      if (!states.has(args[2])) throw new Error('machine not found');
      states.set(args[2], 'stopped');
    }
    if (args[1] === 'start') states.set(args[2], 'started');
    return '';
  };
  return { fleet, states, refuse, sent, others };
}

test('stop tries every machine, names the ones it could not stop, and a later stop tries those again', async () => {
  // The first failed stop ended the call, and its unknown journal entry refused every later one: the machines kept running.
  const { fleet, states, refuse, sent } = threeMachines();
  refuse.set('id2', 2);
  for (let round = 0; round < 2; round++) {
    await assert.rejects(fleet.stop(), error => /Could not stop factory-lite-conn-m2 \(net\/http: TLS handshake timeout\)/.test(error.message) && error.machineIds.join() === 'id2');
    assert.deepEqual([...states.values()], ['stopped', 'stopped', 'started']);
    assert.equal(fleet.state.status, 'provisioned');
  }
  assert.deepEqual(sent, ['id2', 'id1', 'id0', 'id2'], 'm0 last, and a machine that stopped is not asked again');
  // Also from a new process, which has only the journal.
  const reopened = new FactoryCloudLiteFleet({ directory: fleet.directory, infrastructure: {}, execute: fleet.execute });
  await reopened.stop();
  assert.equal(states.get('id2'), 'stopped'); assert.equal(reopened.state.status, 'stopped');
  await reopened.stop();
  assert.equal(sent.length, 5);
});

test('a machine that is gone or already stopped counts as stopped', async () => {
  const { fleet, states, refuse } = threeMachines();
  states.delete('id1'); states.set('id2', 'stopped'); refuse.set('id2', 1);
  await fleet.stop();
  assert.equal(fleet.state.status, 'stopped'); assert.equal(states.get('id0'), 'stopped');
});

test('a fleet whose stop failed part way can be started again', async () => {
  const { fleet, states, refuse } = threeMachines();
  refuse.set('id2', 1);
  await assert.rejects(fleet.stop({ cycle: 'pause-1' }), /Could not stop/);
  assert.equal(fleet.closed(), true);
  await fleet.start({ attempt: 'resume-1' });
  assert.equal(fleet.closed(), false); assert.deepEqual([...states.values()], ['started', 'started', 'started']);
  await fleet.stop({ cycle: 'pause-2' });
  assert.deepEqual([...states.values()], ['stopped', 'stopped', 'stopped']);
});

test('in an app shared with others, the final shutdown looks only at this run\'s machines', async () => {
  // Any other machine in the app counted as a change of ownership, so the fleet was never stopped.
  const other = { id: 'theirs', name: 'theirs', state: 'started', config: { metadata: { 'factory.run': 'another-run' } } };
  const shared = threeMachines({ existingApp: true }); shared.others.push(other);
  shared.fleet.state.shutdownIntent = { createdAt: 'now', evidence: [] }; shared.fleet.save();
  await shared.fleet.stopVerifiedResources({ timeoutMs: 5000 });
  assert.deepEqual([...shared.states.values()], ['stopped', 'stopped', 'stopped']); assert.equal(shared.sent.includes('theirs'), false);
  // A second call (as after a lost answer) checks the stop again, also only for this run's machines.
  shared.fleet.state.plan.collection = {}; shared.fleet.recheckEvidence = async () => {};
  assert.equal((await shared.fleet.verifiedShutdown()).status, 'stopped');
  // In the fleet's own app, and for an unknown machine under this run's label, it still refuses.
  const own = threeMachines(); own.others.push(other); own.fleet.state.shutdownIntent = {};
  await assert.rejects(own.fleet.stopVerifiedResources(), /ownership changed/);
  const extra = threeMachines({ existingApp: true }); extra.others.push({ ...other, config: { metadata: { 'factory.run': 'lite-conn' } } }); extra.fleet.state.shutdownIntent = {};
  await assert.rejects(extra.fleet.stopVerifiedResources(), /ownership changed/);
  assert.deepEqual([...own.sent, ...extra.sent], []);
});

test('in an app shared with others, a volume whose creation had an unknown outcome keeps the run from being called retired', async () => {
  const { fleet } = threeMachines({ existingApp: true }); const destroyed = [];
  let volumes = [{ id: 'vol_1', name: 'factory_m0' }, { id: 'vol_theirs', name: 'factory_m0', attached_machine_id: 'theirs' }, { id: 'vol_other', name: 'data' }];
  fleet.state.machines = []; fleet.state.operations['m0.volume'] = { state: 'unknown', error: 'timeout' }; fleet.save();
  fleet.execute = async (_bin, args) => { if (args[1] === 'destroy') destroyed.push(args[2]); return args[0] === 'volumes' && args[1] === 'list' ? JSON.stringify(volumes) : args[1] === 'list' ? '[]' : ''; };
  await assert.rejects(fleet.retire(), /vol_1 \(factory_m0\) may be this run's/);
  assert.notEqual(fleet.state.status, 'retired'); assert.deepEqual(destroyed, []);
  volumes = volumes.slice(1);
  await fleet.retire();
  assert.equal(fleet.state.status, 'retired'); assert.deepEqual(destroyed, []);
});

/* ---------------- shutdown, supervise and retire paths that must end with stopped machines (FACTORY#165) ---------------- */
const uuid = (n, kind) => `01a1394${n}-1da9-76a1-0a6e-${kind}f0c060ec3a4`;
/** An agent of machine m<index> that is idle; with `proven`, its stop receipt is on the board. */
function agentOn(index, { proven = false } = {}) {
  const base = { threadId: uuid(index, 'a'), threadStatus: 'idle', turnId: uuid(index, 'b'), turnStatus: 'completed' };
  return { id: `m${index}-a0`, nativeRuntime: { ...base, ...(proven ? { operatorStopReceipt: { ...base, commandId: `stop-m${index}` } } : {}) } };
}
/** Three machines with evidence collection (and a deadline, when given), whose coordinator answers with `agents()`. */
function collecting({ deadlineUtc, agents = () => [0, 1, 2].map(index => agentOn(index)) } = {}) {
  const setup = threeMachines({ collection: { url: 'https://archive.invalid' }, ...(deadlineUtc ? { shutdown: { deadlineUtc } } : {}) });
  const commands = [], events = [];
  setup.fleet.onEvent = event => events.push(event);
  setup.fleet.command = async agent => { commands.push(agent); return { recorded: true }; };
  setup.fleet.request = async path => { if (path === '/operator/status') return { traceSequence: 0, agents: agents() }; throw new Error(`unexpected ${path}`); };
  return { ...setup, commands, events };
}

test('supervise checks the deadline before it reads, goes on through failed reads, and a passed deadline stops every machine (#165)', async () => {
  // A deadline in the past and a coordinator read that fails: supervise() ended with the read error, and nothing stopped.
  const reset = async () => { throw Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }); };
  const past = collecting({ deadlineUtc: new Date(Date.now() - 60000).toISOString() });
  past.fleet.request = reset;
  await assert.rejects(past.fleet.supervise({ intervalMs: 1000 }), error => error.code === 'SHUTDOWN_UNVERIFIED' && /read ECONNRESET/.test(error.message) && /Every machine is stopped/.test(error.message));
  assert.deepEqual([...past.states.values()], ['stopped', 'stopped', 'stopped']);
  assert.equal(past.fleet.state.shutdownVerifiedAt, undefined);
  // A deadline still ahead: failed reads pass, round after round, until it comes.
  const soon = collecting({ deadlineUtc: new Date(Date.now() + 1500).toISOString() });
  soon.fleet.request = reset;
  await assert.rejects(soon.fleet.supervise({ intervalMs: 1000 }), error => error.code === 'SHUTDOWN_UNVERIFIED');
  assert.ok(soon.events.filter(event => event.type === 'observe.failed').length >= 1);
  assert.deepEqual([...soon.states.values()], ['stopped', 'stopped', 'stopped']);
});

test('without a deadline, a coordinator that does not answer is waited for a few rounds, not ended on at once (#165)', async t => {
  let reads = 0;
  const { fleet } = await fleetWithCoordinator(t, () => { reads++; return { status: 503, body: { error: 'restarting' } }; });
  fleet.state.plan.collection = { url: 'https://archive.invalid' }; fleet.save();
  const events = []; fleet.onEvent = event => events.push(event);
  await assert.rejects(fleet.supervise({ intervalMs: 1000, readRounds: 1, shouldStop: () => false }), error => error.status === 503);
  assert.equal(reads, 2, 'one failed read passed, the next one in a row ended it');
  assert.equal(events.filter(event => event.type === 'observe.failed').length, 1);
  await fleet.disconnect();
});

test('a shutdown skips the agents of machines that do not run, and stops the running machines without their proof (#165)', async () => {
  // It waited for receipts from m2's agents, which never come, and threw: m0 and m1 kept running.
  const parked = collecting({ agents: () => [agentOn(0, { proven: true }), agentOn(1, { proven: true }), agentOn(2)] });
  parked.states.set('id2', 'stopped');
  await assert.rejects(parked.fleet.verifiedShutdown({ timeoutMs: 0 }), error => error.code === 'SHUTDOWN_UNVERIFIED' && /m2 does not run/.test(error.message));
  assert.deepEqual(parked.commands, [], 'no stop for an agent that cannot answer');
  assert.deepEqual([...parked.states.values()], ['stopped', 'stopped', 'stopped']);
  assert.equal(parked.fleet.state.shutdownIntent, undefined);
  // Every machine runs, but receipts never come: the machines stop all the same.
  const silent = collecting();
  await assert.rejects(silent.fleet.verifiedShutdown({ timeoutMs: 0 }), error => error.code === 'SHUTDOWN_UNVERIFIED' && /not all acknowledged stop/.test(error.message));
  assert.deepEqual(silent.commands, ['m0-a0', 'm1-a0', 'm2-a0']);
  assert.deepEqual([...silent.states.values()], ['stopped', 'stopped', 'stopped']);
  assert.equal(silent.fleet.state.shutdownVerifiedAt, undefined);
});

test('a fleet stopped by stop() or a pause is not called shut down without proof, and machines that run again are stopped (#165)', async () => {
  // verifiedShutdown() skipped the stop proof, the seal and the evidence for a stopped fleet and still returned shutdownVerifiedAt.
  const { fleet, states } = collecting();
  await fleet.stop();
  states.set('id1', 'started'); // a resume that started some machines and failed on the others
  await assert.rejects(fleet.verifiedShutdown(), error => error.code === 'SHUTDOWN_UNVERIFIED' && /without a stop proof/.test(error.message));
  assert.deepEqual([...states.values()], ['stopped', 'stopped', 'stopped']);
  assert.equal(fleet.state.shutdownVerifiedAt, undefined);
  await assert.rejects(fleet.retire(), /Verify final archive receipts/);
});

test('a start tries every machine: one in failed or suspended state starts, one the provider refuses is named (#165)', async () => {
  const { fleet, states } = threeMachines();
  await fleet.stop();
  states.set('id0', 'failed'); states.set('id1', 'suspended');
  const run = fleet.execute;
  let refuseStart = true;
  fleet.execute = async (bin, args, options) => { if (args[1] === 'start' && args[2] === 'id1' && refuseStart) throw new Error('HTTP 503'); return run(bin, args, options); };
  await assert.rejects(fleet.start({ attempt: 'resume-1' }), error => /Could not start factory-lite-conn-m1 \(HTTP 503\)/.test(error.message) && error.machineIds.join() === 'id1');
  assert.deepEqual([...states.values()], ['started', 'suspended', 'started'], 'm2 started although m1 did not');
  refuseStart = false;
  await fleet.start({ attempt: 'resume-1' });
  assert.deepEqual([...states.values()], ['started', 'started', 'started']);
  assert.equal(fleet.state.status, 'provisioned');
});

/** A provider for retire(): machines, volumes and apps that a delete removes, where a delete can fail or lose its answer. */
function retiring(overrides = {}) {
  const { fleet } = threeMachines(overrides);
  const world = {
    apps: new Set([fleet.state.plan.app]),
    machines: new Map(['id0', 'id1', 'id2'].map((id, index) => [id, { id, name: `factory-lite-conn-m${index}`, state: 'stopped', config: { metadata: { 'factory.run': 'lite-conn' }, mounts: [{ volume: `v${index}` }] } }])),
    volumes: new Map(['v0', 'v1', 'v2'].map((id, index) => [id, { id, name: `factory_m${index}` }])),
    refuse: new Map(), lose: new Set(), sent: [],
  };
  for (const index of [0, 1, 2]) fleet.state.operations[`m${index}.volume`] = { state: 'succeeded', result: { id: `v${index}` } };
  fleet.save();
  fleet.execute = async (_bin, args) => {
    const [noun, verb, id] = args, key = `${noun} ${verb} ${id}`;
    if (noun === 'apps' && verb === 'list') return JSON.stringify([...world.apps].map(Name => ({ Name })));
    if (noun === 'machine' && verb === 'list') { if (!world.apps.has(fleet.state.plan.app)) throw new Error('Could not find App'); return JSON.stringify([...world.machines.values()]); }
    if (noun === 'volumes' && verb === 'list') return JSON.stringify([...world.volumes.values()]);
    if (verb === 'destroy') {
      world.sent.push(key);
      if (world.refuse.get(key) > 0) { world.refuse.set(key, world.refuse.get(key) - 1); throw new Error('HTTP 502'); }
      if (noun === 'apps') { if (!world.apps.delete(id)) throw new Error('Could not find App'); }
      else if (!(noun === 'machine' ? world.machines : world.volumes).delete(id)) throw new Error('not found');
      if (world.lose.delete(key)) throw new Error('net/http: timeout awaiting response headers');
    }
    return '';
  };
  return { fleet, world };
}

test('deletes in retire() can be retried: a refused one is named and sent again, a lost answer counts once the provider shows it gone (#165)', async () => {
  // One failed delete left its journal entry unknown, and every later retire() refused before it reached the volumes.
  const shared = retiring({ existingApp: true });
  shared.world.refuse.set('machine destroy id1', 1); shared.world.refuse.set('volumes destroy v1', 1); shared.world.lose.add('volumes destroy v0');
  await assert.rejects(shared.fleet.retire(), /Could not delete machine factory-lite-conn-m1 \(HTTP 502\), volume v1 \(factory_m1\)/);
  assert.notEqual(shared.fleet.state.status, 'retired');
  assert.deepEqual([...shared.world.machines.keys()], ['id1']); assert.deepEqual([...shared.world.volumes.keys()], ['v1']);
  await shared.fleet.retire();
  assert.equal(shared.fleet.state.status, 'retired');
  assert.deepEqual([shared.world.machines.size, shared.world.volumes.size], [0, 0]);
  assert.equal(shared.fleet.state.operations['id1.destroy.retry-2'].state, 'succeeded');
  assert.equal(shared.world.sent.filter(call => call === 'volumes destroy v0').length, 1, 'a delete whose answer was lost and that is gone is not sent again');
  // The fleet's own app: a refused delete is sent again by the next retire(), and one whose answer was lost counts once
  // the app is no longer listed.
  const own = retiring(), app = own.fleet.state.plan.app;
  own.world.refuse.set(`apps destroy ${app}`, 1); own.world.lose.add(`apps destroy ${app}`);
  await assert.rejects(own.fleet.retire(), /HTTP 502/);
  assert.equal(own.world.apps.size, 1);
  await own.fleet.retire();
  assert.deepEqual([own.fleet.state.status, own.world.apps.size], ['retired', 0]);
  // A process that died while the app was being deleted: its entry stays open and the app is gone, so the inventory
  // can no longer be read. The next retire() asks whether the app is still listed instead of refusing for good.
  const died = retiring();
  died.fleet.state.operations['app.retire'] = { state: 'running', startedAt: new Date().toISOString() }; died.fleet.save();
  died.world.apps.clear();
  const reopened = new FactoryCloudLiteFleet({ directory: died.fleet.directory, infrastructure: {}, execute: died.fleet.execute });
  await reopened.retire();
  assert.equal(reopened.state.status, 'retired');
  assert.equal(reopened.state.operations['app.retire.retry-2'].state, 'succeeded');
  // While the app is still listed, an inventory that cannot be read still refuses.
  const listed = retiring();
  listed.fleet.state.operations['app.retire'] = { state: 'unknown' }; listed.fleet.save();
  const read = listed.fleet.execute;
  listed.fleet.execute = async (bin, args, options) => { if (args[0] === 'machine' && args[1] === 'list') throw new Error('HTTP 500'); return read(bin, args, options); };
  await assert.rejects(listed.fleet.retire(), /HTTP 500/);
  assert.equal(listed.world.apps.size, 1);
});
