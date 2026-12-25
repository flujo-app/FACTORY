import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync, mkdirSync, statSync, fsync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { request } from 'node:http';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { CloudLiteBoard } from '../src/cloud-lite/board.mjs';
import { validateCloudLitePlan, agentInventory, machineConfig, redact, secret, hash } from '../src/cloud-lite/protocol.mjs';
import { FactoryCloudLiteFleet } from '../src/cloud-lite/fleet.mjs';
import { startCloudLiteCoordinator } from '../src/cloud-lite/server.mjs';
import { CloudLiteTrace } from '../src/cloud-lite/trace.mjs';
import { NativeOperatorStop } from '../src/cloud-lite/operator-stop.mjs';
import { cloudLiteBootstrap } from '../src/cloud-lite/bootstrap.mjs';
import { collectCloudLiteSnapshot } from '../src/cloud-lite/collect.mjs';
import { finalizeNativeStopCommand, isCurrentNativeTurn, nativeStopTurn, resumedNativeTurn, resumeRetainedThread, THREAD_RESUME_TIMEOUT_MS } from '../src/cloud-lite/runtime.mjs';
import { CodexRpc, REQUEST_TIMEOUT_MS, isRequestTimeout } from '../src/cloud-lite/rpc.mjs';
import { DatabaseSync } from 'node:sqlite';
import { tempDir } from './support/temp-dir.mjs';

const plan = () => validateCloudLitePlan({ runId: 'lite-test', app: 'factory-lite-test', repository: 'mario-andreschak/FLUJO', goal: 'Analyze and merge existing PRs', machines: 10, agentsPerMachine: 10 });
const fresh = () => tempDir('factory-cloud-lite-');
test('requested 10 by 10 topology and Fly resource selection retain exact values', () => {
  const input = plan(); const agents = agentInventory(input);
  assert.equal(agents.length, 100); assert.equal(agents.filter(x => x.role === 'orchestrator').length, 10);
  const config = machineConfig(input, { image: 'example@sha256:123', volumeId: 'vol_one', index: 4, environment: {} });
  assert.deepEqual(config.guest, { cpu_kind: 'shared', cpus: 2, memory_mb: 4096 }); assert.equal(config.mounts[0].volume, 'vol_one');
  assert.equal(config.services.length, 0);
  assert.throws(() => validateCloudLitePlan({ ...input, agentsPerMachine: -1 }));
});
test('board rejects cross-machine subagent messages while allowing orchestrator and local peer messages', () => {
  const p = plan(); const credentials = Object.fromEntries(agentInventory(p).map(x => [x.id, secret()]));
  const board = new CloudLiteBoard(join(fresh(), 'board.sqlite'), { plan: p, credentials });
  try {
    const a = id => board.authenticate(credentials[id]);
    assert.throws(() => board.call(a('m0-a1'), 'factory_message', { recipient: 'm1-a1', messageId: 'forbidden', message: {} }), /communication policy/);
    assert.throws(() => board.call(a('m0-a1'), 'factory_message', { recipient: 'm1-a0', messageId: 'also-forbidden', message: {} }), /communication policy/);
    assert.deepEqual(board.call(a('m0-a0'), 'factory_message', { recipient: 'm1-a0', messageId: 'leaders', message: { work: 'pr:1' } }), { duplicate: false });
    board.call(a('m0-a1'), 'factory_message', { recipient: 'm0-a2', messageId: 'local', message: { review: true } });
    assert.equal(board.call(a('m0-a2'), 'factory_inbox').messages.length, 1);
  } finally { board.close(); }
});
test('board reads everyday status words, gives released work back and names the valid statuses', () => {
  const p = plan(); const credentials = Object.fromEntries(agentInventory(p).map(x => [x.id, secret()]));
  const board = new CloudLiteBoard(join(fresh(), 'board.sqlite'), { plan: p, credentials });
  try {
    const a = id => board.authenticate(credentials[id]);
    const claim = resource => board.call(a('m0-a0'), 'factory_status').claims.find(x => x.resource === resource);
    board.call(a('m0-a1'), 'factory_claim', { resource: 'task:strings' });
    for (const [word, status] of [['in_progress', 'running'], ['In Review', 'review'], ['done', 'closed'], ['completed', 'closed'], ['blocked', 'held'], ['claimed', 'claimed']]) {
      assert.deepEqual(board.call(a('m0-a1'), 'factory_task_update', { resource: 'task:strings', status: word }), { recorded: true, status, provenance: 'agent-reported' });
      assert.equal(claim('task:strings').status, status, word);
    }
    assert.throws(() => board.call(a('m0-a1'), 'factory_task_update', { resource: 'task:strings', status: 'waiting-assignment' }),
      /Invalid task status "waiting-assignment"\. Use one of: claimed, running, review, ready, merged, closed, failed, held, released\./);
    assert.throws(() => board.call(a('m0-a1'), 'factory_task_update', { resource: 'strings', status: 'done' }), /stable task:, pr:, issue:, or review: resource/);
    // Reporting on work nobody claimed claims it for the reporter; nobody else can then change it.
    board.call(a('m0-a2'), 'factory_task_update', { resource: 'task:arrays', status: 'working', details: 'started on chunk()' });
    assert.equal(claim('task:arrays').owner, 'm0-a2'); assert.equal(claim('task:arrays').status, 'running');
    assert.deepEqual(claim('task:arrays').details, { note: 'started on chunk()' });
    assert.throws(() => board.call(a('m1-a0'), 'factory_task_update', { resource: 'task:arrays', status: 'done' }), /Only the assigned owner .*belongs to m0-a2/);
    assert.throws(() => board.call(a('m0-a3'), 'factory_task_update', { resource: 'task:arrays', status: 'done' }), /Only the assigned owner/);
    assert.equal(board.call(a('m0-a0'), 'factory_task_update', { resource: 'task:arrays', status: 'review' }).status, 'review', 'the orchestrator may update its team');
    // Released work goes back to the pool and can be claimed again, even by another team.
    board.call(a('m0-a2'), 'factory_task_update', { resource: 'task:arrays', status: 'released' });
    assert.equal(claim('task:arrays'), undefined);
    assert.equal(board.call(a('m1-a0'), 'factory_claim', { resource: 'task:arrays' }).claimed, true);
  } finally { board.close(); }
});
test('board messages accept the shapes open models send', () => {
  const p = plan(); const credentials = Object.fromEntries(agentInventory(p).map(x => [x.id, secret()]));
  const board = new CloudLiteBoard(join(fresh(), 'board.sqlite'), { plan: p, credentials });
  try {
    const a = id => board.authenticate(credentials[id]);
    // The recipient and id inside the message.
    assert.deepEqual(board.call(a('m0-a8'), 'factory_message', { message: { recipient: 'm0-a0', messageId: 'm0-a8-ready', text: 'ready' } }), { duplicate: false });
    // Plain text, no id, the lead named by its role: a retry of the same message is still recognised.
    const sent = board.call(a('m0-a3'), 'factory_message', { recipient: 'orchestrator', message: 'Which module is mine?' });
    assert.equal(sent.duplicate, false); assert.match(sent.messageId, /^msg-[0-9a-f]{24}$/);
    assert.deepEqual(board.call(a('m0-a3'), 'factory_message', { recipient: 'orchestrator', message: 'Which module is mine?' }), { duplicate: true, messageId: sent.messageId });
    // agent:<id>, and an id with characters ids cannot hold.
    assert.deepEqual(board.call(a('m0-a4'), 'factory_message', { recipient: 'agent:m0-a0', messageId: 'task:arrays ready', message: { text: 'arrays done' } }),
      { duplicate: false, messageId: 'task-arrays-ready' });
    // An id reused for a different message gets an id of its own instead of an error.
    const again = board.call(a('m0-a8'), 'factory_message', { recipient: 'm0-a0', messageId: 'm0-a8-ready', message: { text: 'still waiting' } });
    assert.equal(again.duplicate, false); assert.match(again.messageId, /^m0-a8-ready\.[0-9a-f]{16}$/);
    assert.deepEqual(board.call(a('m0-a0'), 'factory_inbox').messages.map(m => m.payload.text).sort(), ['Which module is mine?', 'arrays done', 'ready', 'still waiting']);
    // Unknown names are answered with the team; the machine policy still holds, and a machine name means its lead.
    assert.throws(() => board.call(a('m0-a3'), 'factory_message', { recipient: 'everyone', message: 'hi' }), /Unknown recipient "everyone"\. Name an agent id; your team is m0-a0, m0-a1, /);
    assert.throws(() => board.call(a('m0-a3'), 'factory_message', { message: { text: 'no recipient' } }), /Unknown recipient\. Name an agent id/);
    assert.throws(() => board.call(a('m0-a3'), 'factory_message', { recipient: 'm1', message: 'hi' }), /communication policy/);
    assert.equal(board.call(a('m0-a0'), 'factory_message', { recipient: 'm1', message: 'leads may talk' }).duplicate, false);
    assert.equal(board.call(a('m1-a0'), 'factory_inbox').messages[0].payload.text, 'leads may talk');
  } finally { board.close(); }
});
test('separate controller connections cannot assign the same resource to two machines', () => {
  const p = plan(); const credentials = Object.fromEntries(agentInventory(p).map(x => [x.id, secret()])); const db = join(fresh(), 'board.sqlite');
  const first = new CloudLiteBoard(db, { plan: p, credentials }); const second = new CloudLiteBoard(db, { plan: p, credentials });
  try {
    assert.equal(first.call(first.authenticate(credentials['m0-a0']), 'factory_claim', { resource: 'pr:1140' }).claimed, true);
    const refused = second.call(second.authenticate(credentials['m1-a0']), 'factory_claim', { resource: 'pr:1140' });
    assert.equal(refused.claimed, false); assert.equal(refused.claim.owner, 'm0-a0');
  } finally { first.close(); second.close(); }
});
test('trace replay commits once and rejects altered bytes after a lost ACK', () => {
  const p = plan(); const credentials = Object.fromEntries(agentInventory(p).map(x => [x.id, secret()])); const board = new CloudLiteBoard(join(fresh(), 'board.sqlite'), { plan: p, credentials });
  try {
    const actor = board.authenticate(credentials['m0-a0']); const events = [{ seq: 1, kind: 'tool', body: { command: 'npm run lint' } }];
    board.trace(actor, events); board.trace(actor, events); assert.equal(board.events().length, 1);
    assert.throws(() => board.trace(actor, [{ ...events[0], body: { changed: true } }]), /different bytes/);
  } finally { board.close(); }
});

test('trace pages enforce both the event budget and the captured through watermark', () => {
  const p = plan(); const credentials = Object.fromEntries(agentInventory(p).map(x => [x.id, secret()]));
  const board = new CloudLiteBoard(join(fresh(), 'board.sqlite'), { plan: p, credentials });
  try {
    const actor = board.authenticate(credentials['m0-a0']);
    board.trace(actor, Array.from({ length: 100 }, (_, index) => ({ seq: index + 1, kind: 'fixture', body: { index } })));
    const watermark = board.snapshot().traceSequence;
    board.trace(actor, Array.from({ length: 2 }, (_, index) => ({ seq: index + 101, kind: 'late', body: { index } })));
    const first = board.events(0, watermark);
    assert.equal(first.length, 100);
    assert.equal(first.at(-1).seq, watermark);
    assert.equal(board.events(watermark, watermark).length, 0);
    assert.deepEqual(board.events(watermark, watermark + 2).map(event => event.seq), [watermark + 1, watermark + 2]);
    board.trace(actor, [{ seq: 103, kind: 'large', body: 'x'.repeat(600 * 1024) }]);
    const oversized = board.events(watermark + 2, watermark + 3);
    assert.equal(oversized.length, 1);
    assert.equal(oversized[0].body.length, 600 * 1024);
  } finally { board.close(); }
});

test('credentials cannot appear in diagnostic trace projection', () => {
  const credential = secret(); assert.equal(redact({ stderr: `failed with ${credential}` }, [credential]).stderr, 'failed with [REDACTED]');
  assert.equal(redact({ jwt: 'eyJabcdefgh.abcdefghijkl.abcdefghijk' }).jwt, '[REDACTED]');
});

test('a message of any length reaches a member on another machine, in parts it can read', async t => {
  const p = validateCloudLitePlan({ ...plan(), machines: 1, agentsPerMachine: 2 }), credentials = { 'm0-a0': secret(), 'm0-a1': secret() };
  const coordinator = await startCloudLiteCoordinator({ database: join(fresh(), 'board.sqlite'), plan: p, credentials, operatorToken: secret(), auth: {}, host: '127.0.0.1', port: 0 });
  t.after(() => coordinator.close());
  const url = `http://127.0.0.1:${coordinator.server.address().port}/tool`, text = 'All of it. '.repeat(500000);
  const call = async (agent, name, args) => (await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${credentials[agent]}` }, body: JSON.stringify({ name, arguments: args }) })).json();
  assert.equal((await call('m0-a0', 'factory_message', { recipient: 'm0-a1', messageId: 'long', message: { text } })).duplicate, false);
  let { messages: [{ payload: part }] } = await call('m0-a1', 'factory_inbox', {}), whole = part.text;
  assert.deepEqual([part.text.length, part.size], [20000, text.length]);
  while (!part.done) { ({ messages: [{ payload: part }] } = await call('m0-a1', 'factory_inbox', { messageId: 'long', from: 'm0-a0', offset: part.nextOffset, length: 1000000 })); whole += part.text; }
  assert.equal(whole === text, true);
});

test('slow trace durability keeps coordinator health available and sends only the durable batch', async () => {
  const p = validateCloudLitePlan({ ...plan(), machines: 1, agentsPerMachine: 1 });
  const credentials = { 'm0-a0': secret() }; const operatorToken = secret();
  const coordinator = await startCloudLiteCoordinator({ database: join(fresh(), 'board.sqlite'), plan: p, credentials, operatorToken,
    auth: { accessToken: secret(), chatgptAccountId: 'account' }, githubToken: secret(), host: '127.0.0.1', port: 0 });
  const url = `http://127.0.0.1:${coordinator.server.address().port}`;
  let release; let entered;
  const delayedDisk = new Promise(resolve => { release = resolve; });
  const diskStarted = new Promise(resolve => { entered = resolve; });
  const file = join(fresh(), 'trace.jsonl');
  const trace = new CloudLiteTrace({ file, url, token: credentials['m0-a0'], sync: async fd => {
    entered(); await delayedDisk; await promisify(fsync)(fd);
  } });
  let pending;
  try {
    trace.record('turn/completed', { threadId: 'native-thread' });
    pending = trace.flush(); await diskStarted;
    const health = await fetch(url + '/health', { signal: AbortSignal.timeout(2000) });
    assert.equal(health.status, 200); assert.equal((await health.json()).runId, p.runId);
    assert.equal(coordinator.board.events().length, 0);
    trace.record('supervisor.command', { id: 'stop-once', action: 'stop' });
    let followupFinished = false;
    const followup = trace.flush().then(() => { followupFinished = true; });
    await Promise.resolve(); assert.equal(followupFinished, false);
    release(); await Promise.all([pending, followup]);
    assert.deepEqual(coordinator.board.events().map(event => event.source_seq), [1, 2]);
    assert.equal(readFileSync(trace.ackFile, 'utf8'), '2'); assert.equal(trace.queue.length, 0);
  } finally { release(); await pending?.catch(() => {}); await coordinator.close(); }
});

test('a concurrent observer retains controller receipts and resumes its separate trace cursor', async () => {
  const directory = fresh();
  const controller = new FactoryCloudLiteFleet({ directory });
  controller.state = { plan: plan(), machines: [{ id: 'owned-machine' }], operations: {} }; controller.save();
  const observer = new FactoryCloudLiteFleet({ directory });
  observer.request = async path => {
    if (path === '/operator/status') {
      controller.state.operations.upgrade = { state: 'succeeded', result: { machineId: 'owned-machine' } }; controller.save();
      return { agents: [], traceSequence: 19, refreshRequested: false };
    }
    assert.equal(path, '/operator/events?after=0&through=19');
    return { events: [{ seq: 19, kind: 'turn/started' }] };
  };
  await observer.observe();
  assert.equal(JSON.parse(readFileSync(controller.journalPath, 'utf8')).operations.upgrade.state, 'succeeded');
  const resumed = new FactoryCloudLiteFleet({ directory });
  resumed.request = async path => {
    if (path === '/operator/status') return { agents: [], traceSequence: 19, refreshRequested: false };
    assert.equal(path, '/operator/events?after=19&through=19'); return { events: [] };
  };
  await resumed.observe();
  assert.equal(readFileSync(join(directory, 'traces.jsonl'), 'utf8').trim().split('\n').length, 1);
  assert.equal(JSON.parse(readFileSync(controller.journalPath, 'utf8')).operations.upgrade.state, 'succeeded');
});

test('observer drains only a bounded fixed watermark and resumes from its durable cursor', async () => {
  const directory = fresh();
  const fleet = new FactoryCloudLiteFleet({ directory }); fleet.state = { plan: plan(), machines: [], operations: {} }; fleet.save();
  let pass = 0;
  const requests = [];
  fleet.request = async path => {
    if (path === '/operator/status') return { traceSequence: pass++ === 0 ? 205 : 210, agents: [], refreshRequested: false };
    requests.push(path);
    const url = new URL(path, 'http://localhost');
    const after = Number(url.searchParams.get('after'));
    const through = Number(url.searchParams.get('through'));
    const end = Math.min(through, after + 100);
    return { events: Array.from({ length: Math.max(0, end - after) }, (_, index) => ({ seq: after + index + 1, kind: 'fixture' })) };
  };

  const first = await fleet.observe({ maxPages: 2 });
  assert.equal(first.traceCollection.traceCursor, 200); assert.equal(first.traceCollection.traceWatermark, 205);
  assert.equal(first.traceCollection.complete, false); assert.equal(first.traceCollection.remainingLag, 5);
  assert.equal(first.traceCollection.observedLag, 5); assert.equal(first.traceCollection.pages, 2);
  assert.equal(first.traceCollection.eventsCollected, 200); assert.equal(first.traceCollection.lastPageEvents, 100);
  assert.deepEqual(requests, ['/operator/events?after=0&through=205', '/operator/events?after=100&through=205']);
  assert.equal(readFileSync(join(directory, 'traces.jsonl'), 'utf8').trim().split('\n').length, 200);
  const retained = JSON.parse(readFileSync(join(directory, 'observation.json'), 'utf8'));
  assert.equal(retained.traceCursor, 200); assert.equal(retained.traceWatermark, 205);

  const secondFleet = new FactoryCloudLiteFleet({ directory });
  secondFleet.request = fleet.request;
  const second = await secondFleet.observe({ maxPages: 2 });
  assert.equal(second.traceCollection.traceCursor, 205); assert.equal(second.traceCollection.traceWatermark, 205);
  assert.equal(second.traceCollection.complete, true); assert.equal(second.traceCollection.remainingLag, 0);
  assert.equal(second.traceCollection.observedLag, 5); assert.equal(second.traceCollection.pages, 1);
  assert.equal(second.traceCollection.eventsCollected, 5); assert.equal(second.traceCollection.lastPageEvents, 5);
  assert.equal(requests.at(-1), '/operator/events?after=200&through=205');
  const thirdFleet = new FactoryCloudLiteFleet({ directory });
  thirdFleet.request = fleet.request;
  const third = await thirdFleet.observe({ maxPages: 2 });
  assert.equal(third.traceCollection.traceCursor, 210); assert.equal(third.traceCollection.traceWatermark, 210);
  assert.equal(third.traceCollection.complete, true); assert.equal(third.traceCollection.remainingLag, 0);
  assert.equal(third.traceCollection.observedLag, 0); assert.equal(third.traceCollection.pages, 1);
  const events = readFileSync(join(directory, 'traces.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(events.length, 210);
  assert.deepEqual(events.map(event => event.seq), Array.from({ length: 210 }, (_, index) => index + 1));
  assert.equal(requests.at(-1), '/operator/events?after=205&through=210');
});

test('observer lag measures source sequence distance, not missing SQL row count', async () => {
  const directory = fresh();
  let fleet = new FactoryCloudLiteFleet({ directory }); fleet.state = { plan: plan(), machines: [], operations: {} }; fleet.save();
  const archive = [
    ...Array.from({ length: 100 }, (_, index) => ({ seq: index + 1, kind: 'fixture' })),
    { seq: 1000, kind: 'after-sequence-gap' },
  ];
  fleet.request = async path => {
    if (path === '/operator/status') return { traceSequence: 1000, agents: [], refreshRequested: false };
    const query = new URL(path, 'http://localhost').searchParams;
    const after = Number(query.get('after')); const through = Number(query.get('through'));
    return { events: archive.filter(event => event.seq > after && event.seq <= through).slice(0, 100) };
  };
  const first = await fleet.observe({ maxPages: 1 });
  assert.equal(first.traceCollection.traceCursor, 100);
  assert.equal(first.traceCollection.eventsCollected, 100);
  assert.equal(first.traceCollection.remainingLag, 900);
  fleet = new FactoryCloudLiteFleet({ directory });
  fleet.request = async path => {
    if (path === '/operator/status') return { traceSequence: 1000, agents: [], refreshRequested: false };
    return { events: [{ seq: 1000, kind: 'after-sequence-gap' }] };
  };
  const resumed = await fleet.observe({ maxPages: 1 });
  assert.equal(resumed.traceCollection.traceCursor, 1000);
  assert.equal(resumed.traceCollection.eventsCollected, 1);
  assert.equal(resumed.traceCollection.complete, true);
  assert.equal(readFileSync(join(directory, 'traces.jsonl'), 'utf8').trim().split('\n').length, 101);
});

test('observer reconciles a durable page append after a cursor-write interruption without duplicates', async () => {
  const directory = fresh();
  const fleet = new FactoryCloudLiteFleet({ directory }); fleet.state = { plan: plan(), machines: [], operations: {} }; fleet.save();
  writeFileSync(join(directory, 'traces.jsonl'), JSON.stringify({ seq: 1, kind: 'fixture' }) + '\n');
  writeFileSync(join(directory, 'observation.json'), JSON.stringify({ runId: 'lite-test', traceCursor: 0, traceWatermark: 2 }));
  fleet.request = async path => {
    if (path === '/operator/status') return { traceSequence: 2, agents: [], refreshRequested: false };
    assert.equal(path, '/operator/events?after=1&through=2'); return { events: [{ seq: 2, kind: 'fixture' }] };
  };
  await fleet.observe();
  const events = readFileSync(join(directory, 'traces.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(events.map(event => event.seq), [1, 2]);
  assert.equal(JSON.parse(readFileSync(join(directory, 'observation.json'), 'utf8')).traceCursor, 2);
});

test('observer scans large durable tail records and preserves large torn fragments during recovery', async () => {
  const directory = fresh();
  const fleet = new FactoryCloudLiteFleet({ directory }); fleet.state = { plan: plan(), machines: [], operations: {} }; fleet.save();
  const traceFile = join(directory, 'traces.jsonl');
  const first = JSON.stringify({ seq: 1, kind: 'fixture', body: 'x'.repeat(300 * 1024) }) + '\n';
  const fragment = Buffer.from('t'.repeat(300 * 1024));
  writeFileSync(traceFile, first + fragment);
  fleet.request = async path => {
    if (path === '/operator/status') return { traceSequence: 2, agents: [], refreshRequested: false };
    assert.equal(path, '/operator/events?after=1&through=2'); return { events: [{ seq: 2, kind: 'fixture' }] };
  };
  await fleet.observe();
  const events = readFileSync(traceFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(events.map(event => event.seq), [1, 2]);
  const preserved = `${traceFile}.preserved-tail-${hash(fragment)}.raw`;
  assert.equal(readFileSync(preserved).equals(fragment), true);
});

test('observer rejects out-of-watermark and oversized pages before writing any trace bytes', async () => {
  for (const events of [
    [{ seq: 1, kind: 'fixture' }, { seq: 3, kind: 'beyond-watermark' }],
    [{ seq: 1, kind: 'large', body: 'x'.repeat(300 * 1024) }, { seq: 2, kind: 'large', body: 'y'.repeat(300 * 1024) }],
  ]) {
    const directory = fresh();
    const fleet = new FactoryCloudLiteFleet({ directory }); fleet.state = { plan: plan(), machines: [], operations: {} }; fleet.save();
    fleet.request = async path => path === '/operator/status'
      ? { traceSequence: 2, agents: [], refreshRequested: false }
      : { events };
    await assert.rejects(fleet.observe(), /watermark|byte limit/);
    assert.equal(existsSync(join(directory, 'traces.jsonl')), false);
    assert.equal(existsSync(join(directory, 'observation.json')), false);
  }
});

test('observer makes progress on one legacy oversized trace record across restart', async () => {
  const directory = fresh();
  const fleet = new FactoryCloudLiteFleet({ directory }); fleet.state = { plan: plan(), machines: [], operations: {} }; fleet.save();
  let archiveRequests = 0;
  fleet.request = async path => {
    if (path === '/operator/status') return { traceSequence: 1, agents: [], refreshRequested: false };
    archiveRequests++;
    assert.equal(path, '/operator/events?after=0&through=1');
    return { events: [{ seq: 1, kind: 'large', body: 'x'.repeat(600 * 1024) }] };
  };
  const first = await fleet.observe();
  assert.equal(first.traceCollection.complete, true); assert.equal(first.traceCollection.traceCursor, 1);
  const resumed = new FactoryCloudLiteFleet({ directory });
  resumed.request = async path => {
    assert.equal(path, '/operator/status'); return { traceSequence: 1, agents: [], refreshRequested: false };
  };
  await resumed.observe();
  assert.equal(archiveRequests, 1);
  assert.equal(JSON.parse(readFileSync(join(directory, 'traces.jsonl'), 'utf8').trim()).seq, 1);
});

test('local synthetic hourly arrivals and a separate burst show bounded collection progress and lag', async () => {
  // Local synthetic fixture only: measured input was 56,621 retained rows in
  // one hour (15.728056 rows/s), about 235.920833 rows per 15s poll. The
  // separate 133,183-row backlog and 880-row/15s burst are distinct evidence.
  // Virtual passes model these rates; this is not live capacity qualification.
  const initialBacklog = 133183;
  const measuredRowsPerSecond = 15.728056;
  const meanRowsPerPass = 235.920833;
  const fixtureRowsPerPass = 236;
  const virtualPassSeconds = 15;
  const pageBudget = 5;
  const rowsPerPage = 100;
  const passCapacity = pageBudget * rowsPerPage;
  let highestSequence = initialBacklog;
  const directory = fresh();
  let fleet = new FactoryCloudLiteFleet({ directory }); fleet.state = { plan: plan(), machines: [], operations: {} }; fleet.save();
  let pass = 0;
  fleet.request = async path => {
    if (path === '/operator/status') {
      const watermark = highestSequence;
      // Arrivals occur after snapshot capture and therefore belong to a later watermark.
      highestSequence += fixtureRowsPerPass;
      pass++;
      return { traceSequence: watermark, agents: [], refreshRequested: false };
    }
    const query = new URL(path, 'http://localhost').searchParams;
    const after = Number(query.get('after')); const through = Number(query.get('through'));
    const end = Math.min(through, after + rowsPerPage);
    return { events: Array.from({ length: Math.max(0, end - after) }, (_, index) => ({ seq: after + index + 1, kind: 'fixture' })) };
  };
  const first = await fleet.observe({ maxPages: pageBudget });
  assert.equal(first.traceCollection.eventsCollected, passCapacity);
  assert.equal(first.traceCollection.remainingLag, initialBacklog - passCapacity);
  assert.equal(first.traceCollection.traceWatermark, initialBacklog);
  assert.equal(first.traceCollection.observedWatermark, initialBacklog);
  assert.ok(Math.abs(meanRowsPerPass / virtualPassSeconds - measuredRowsPerSecond) < 0.000001);
  assert.ok(passCapacity > meanRowsPerPass);

  // Restart between passes to exercise persisted cursor and fixed target. Each
  // pass drains 500 and receives 236; total outstanding backlog falls by 264.
  const outstanding = [highestSequence - first.traceCollection.traceCursor];
  for (let index = 0; index < 4; index++) {
    fleet = new FactoryCloudLiteFleet({ directory });
    fleet.request = async path => {
      if (path === '/operator/status') {
        const watermark = highestSequence;
        highestSequence += fixtureRowsPerPass;
        pass++;
        return { traceSequence: watermark, agents: [], refreshRequested: false };
      }
      const query = new URL(path, 'http://localhost').searchParams;
      const after = Number(query.get('after')); const through = Number(query.get('through'));
      const end = Math.min(through, after + rowsPerPage);
      return { events: Array.from({ length: Math.max(0, end - after) }, (_, row) => ({ seq: after + row + 1, kind: 'fixture' })) };
    };
    const result = await fleet.observe({ maxPages: pageBudget });
    assert.equal(result.traceCollection.traceWatermark, initialBacklog);
    assert.equal(result.traceCollection.complete, false);
    assert.equal(result.traceCollection.eventsCollected, passCapacity);
    outstanding.push(highestSequence - result.traceCollection.traceCursor);
  }
  assert.deepEqual(outstanding, [132919, 132655, 132391, 132127, 131863]);
  assert.equal(pass, 5);
  assert.equal(readFileSync(join(directory, 'traces.jsonl'), 'utf8').trim().split('\n').length, 2500);

  // One 880-row burst exceeds the 500-row pass budget; following normal passes
  // finish its captured watermark, then resume bounded collection at a new one.
  const overloadDir = fresh();
  let overloaded = new FactoryCloudLiteFleet({ directory: overloadDir });
  overloaded.state = { plan: plan(), machines: [], operations: {} }; overloaded.save();
  let overloadWatermark = 1000;
  let overloadArrivals = 0;
  const overloadedRequest = async path => {
    if (path === '/operator/status') {
      const watermark = overloadWatermark;
      const arrivals = overloadArrivals === 0 ? 880 : 236;
      overloadWatermark += arrivals; overloadArrivals++;
      return { traceSequence: watermark, agents: [], refreshRequested: false };
    }
    const query = new URL(path, 'http://localhost').searchParams;
    const after = Number(query.get('after')); const through = Number(query.get('through'));
    const end = Math.min(through, after + rowsPerPage);
    return { events: Array.from({ length: Math.max(0, end - after) }, (_, index) => ({ seq: after + index + 1, kind: 'burst-arrival' })) };
  };
  overloaded.request = overloadedRequest;
  let overload = await overloaded.observe({ maxPages: pageBudget });
  assert.equal(overload.traceCollection.complete, false);
  assert.equal(overload.traceCollection.traceWatermark, 1000);
  assert.equal(overload.traceCollection.eventsCollected, passCapacity);
  assert.equal(overload.traceCollection.observedLag, 500);
  overloaded = new FactoryCloudLiteFleet({ directory: overloadDir }); overloaded.request = overloadedRequest;
  overload = await overloaded.observe({ maxPages: pageBudget });
  assert.equal(overload.traceCollection.complete, true);
  assert.equal(overload.traceCollection.traceWatermark, 1000);
  assert.equal(overload.traceCollection.observedLag, 880);
  overloaded = new FactoryCloudLiteFleet({ directory: overloadDir }); overloaded.request = overloadedRequest;
  overload = await overloaded.observe({ maxPages: pageBudget });
  assert.equal(overload.traceCollection.complete, false);
  assert.equal(overload.traceCollection.traceWatermark, 2116);
  assert.equal(overload.traceCollection.eventsCollected, passCapacity);
  assert.equal(overload.traceCollection.observedLag, 616);

  // Combine the 880-row burst with the observed maximum event body. Four such
  // rows fit below the 512 KiB page cap; the fifth must wait for another page.
  const byteDir = fresh();
  let byteFleet = new FactoryCloudLiteFleet({ directory: byteDir });
  byteFleet.state = { plan: plan(), machines: [], operations: {} }; byteFleet.save();
  const maxBody = 'x'.repeat(129258);
  byteFleet.request = async path => {
    if (path === '/operator/status') return { traceSequence: 880, agents: [], refreshRequested: false };
    const query = new URL(path, 'http://localhost').searchParams;
    const after = Number(query.get('after')); const through = Number(query.get('through'));
    const page = []; let bytes = 0;
    for (let seq = after + 1; seq <= Math.min(through, after + rowsPerPage); seq++) {
      const event = { seq, kind: 'burst-max-body', body: maxBody };
      const size = Buffer.byteLength(JSON.stringify(event));
      if (bytes + size > 512 * 1024) break;
      page.push(event); bytes += size;
    }
    return { events: page };
  };
  const byteBounded = await byteFleet.observe({ maxPages: pageBudget });
  assert.equal(byteBounded.traceCollection.pages, pageBudget);
  assert.equal(byteBounded.traceCollection.eventsCollected, 20);
  assert.equal(byteBounded.traceCollection.complete, false);
  assert.equal(byteBounded.traceCollection.remainingLag, 860);
});

test('observer handles requested auth refresh before malformed archive metadata', async () => {
  const directory = fresh();
  const fleet = new FactoryCloudLiteFleet({ directory }); fleet.state = { plan: plan(), machines: [], operations: {} }; fleet.save();
  writeFileSync(join(directory, 'observation.json'), '{broken');
  const order = [];
  fleet.auth = { refresh: async () => { order.push('refresh'); return { accessToken: 'safe-test-token' }; } };
  fleet.request = async path => {
    order.push(path);
    if (path === '/operator/status') return { traceSequence: 0, agents: [], refreshRequested: true };
    if (path === '/operator/auth') return { updated: true };
    throw new Error('Archive should not be requested.');
  };
  await assert.rejects(fleet.observe(), SyntaxError);
  assert.deepEqual(order, ['/operator/status', 'refresh', '/operator/auth']);
});

test('agent progress cannot overwrite the SDK-registered native session identity', () => {
  const p = plan(); const credentials = Object.fromEntries(agentInventory(p).map(x => [x.id,secret()]));
  const board = new CloudLiteBoard(join(fresh(),'board.sqlite'),{plan:p,credentials});
  try {
    const session = '01a1390d-1da9-76a1-0a6e-af0c060ec3a4';
    board.registerSession('m0-a1',session);
    board.call(board.authenticate(credentials['m0-a1']),'factory_checkpoint',{status:'reviewing',session:'m0-a1'});
    assert.equal(board.inventory().find(agent=>agent.id==='m0-a1').session,session);
    assert.throws(()=>board.registerSession('m0-a1','made-up'),/real native/);
  } finally { board.close(); }
});

test('native lifecycle status is separate from agent checkpoint and strips failure text', () => {
  const p = plan(); const credentials = Object.fromEntries(agentInventory(p).map(x => [x.id, secret()]));
  const board = new CloudLiteBoard(join(fresh(), 'board.sqlite'), { plan: p, credentials });
  try {
    const actor = board.authenticate(credentials['m0-a1']);
    const threadId = '01a1390d-1da9-76a1-0a6e-af0c060ec3a4';
    const turnId = '01a1390e-1da9-76a1-0a6e-af0c060ec3a4';
    board.registerSession(actor.id, threadId);
    board.call(actor, 'factory_checkpoint', { status: 'reviewing' });
    board.trace(actor, [{ seq: 1, kind: 'thread/started', body: { thread: { id: threadId, status: { type: 'active' } } } }]);
    board.trace(actor, [{ seq: 2, kind: 'turn/started', body: { threadId, turn: { id: turnId, status: 'inProgress' } } }]);
    board.trace(actor, [{ seq: 3, kind: 'turn/completed', body: { threadId, turn: { id: turnId, status: 'failed', error: {
      code: -32000, message: 'never persist this private provider error',
    } } } }]);
    board.trace(actor, [{ seq: 4, kind: 'thread/status/changed', body: { threadId, status: { type: 'idle' } } }]);
    board.trace(actor, [{ seq: 2, kind: 'turn/started', body: { threadId, turn: { id: turnId, status: 'inProgress' } } }]);
    const agent = board.snapshot().agents.find(value => value.id === actor.id);
    assert.equal(agent.status, 'reviewing');
    assert.equal(agent.session, threadId);
    assert.deepEqual(agent.nativeRuntime, { threadId, eventSequence: 4, threadLifecycle: 'started', threadStatus: 'idle', turnId,
      turnStatus: 'failed', failure: { category: 'turn_failed', errorCode: -32000 }, updated: agent.nativeRuntime.updated });
    assert.doesNotMatch(JSON.stringify(agent.nativeRuntime), /private provider error/);
    board.trace(actor, [{ seq: 5, kind: 'turn/started', body: { threadId: '01a1390d-1da9-76a1-0a6e-af0c060ec3a5', turn: { id: turnId } } }]);
    assert.equal(board.snapshot().agents.find(value => value.id === actor.id).nativeRuntime.eventSequence, 4);
    board.registerSession(actor.id, '01a1390f-1da9-76a1-0a6e-af0c060ec3a4');
    assert.equal(board.snapshot().agents.find(value => value.id === actor.id).nativeRuntime, null);
  } finally { board.close(); }
});

test('native turn projection keeps the active turn across a late prior completion and records terminal-only identity', () => {
  const p = plan(); const credentials = Object.fromEntries(agentInventory(p).map(x => [x.id, secret()]));
  const board = new CloudLiteBoard(join(fresh(), 'board.sqlite'), { plan: p, credentials });
  try {
    const actor = board.authenticate(credentials['m0-a2']);
    const threadId = '01a13911-1da9-76a1-0a6e-af0c060ec3a4';
    const turnA = '01a13912-1da9-76a1-0a6e-af0c060ec3a4';
    const turnB = '01a13913-1da9-76a1-0a6e-af0c060ec3a4';
    board.registerSession(actor.id, threadId);
    board.trace(actor, [{ seq: 1, kind: 'native.turn.started', body: { threadId, turn: { id: turnA } } }]);
    board.trace(actor, [{ seq: 2, kind: 'native.turn.started', body: { threadId, turn: { id: turnB } } }]);
    board.trace(actor, [{ seq: 3, kind: 'native.turn.completed', body: { threadId, turn: { id: turnA, status: 'failed', error: { code: -32000 } } } }]);
    let native = board.snapshot().agents.find(value => value.id === actor.id).nativeRuntime;
    assert.equal(native.eventSequence, 2); assert.equal(native.turnId, turnB); assert.equal(native.turnStatus, 'inProgress');
    assert.equal(native.failure, undefined);
    assert.equal(board.db.prepare('SELECT count(*) AS n FROM cloud_lite_traces WHERE source=? AND source_seq=3').get(actor.id).n, 1);
    board.trace(actor, [{ seq: 4, kind: 'native.turn.completed', body: { threadId, turn: { id: turnB, status: 'completed' } } }]);
    native = board.snapshot().agents.find(value => value.id === actor.id).nativeRuntime;
    assert.equal(native.eventSequence, 4); assert.equal(native.turnId, turnB); assert.equal(native.turnStatus, 'completed');

    const terminalActor = board.authenticate(credentials['m0-a3']);
    const terminalThread = '01a13914-1da9-76a1-0a6e-af0c060ec3a4';
    const terminalTurn = '01a13915-1da9-76a1-0a6e-af0c060ec3a4';
    board.registerSession(terminalActor.id, terminalThread);
    board.trace(terminalActor, [{ seq: 1, kind: 'native.turn.completed', body: { threadId: terminalThread,
      turn: { id: terminalTurn, status: 'failed', error: { code: -32000 } } } }]);
    const terminal = board.snapshot().agents.find(value => value.id === terminalActor.id).nativeRuntime;
    assert.equal(terminal.turnId, terminalTurn); assert.equal(terminal.turnStatus, 'failed');
    assert.deepEqual(terminal.failure, { category: 'turn_failed', errorCode: -32000 });
  } finally { board.close(); }
});

// Found in a real run on local Docker (flujo-app/FACTORY#40): after a stop and a start, an agent that had finished a turn
// could not be stopped. The board still showed that turn, the restarted runtime had forgotten it, so the stop command
// named a turn the runtime did not know and was refused; quiesce and collect then timed out.
test('a restarted runtime knows the last turn the board shows, so the agent can be stopped', async () => {
  const threadId = '01a13916-1da9-76a1-0a6e-af0c060ec3a4', turnId = '01a13917-1da9-76a1-0a6e-af0c060ec3a4';
  const stopWith = (turns, terminalTurns) => new NativeOperatorStop({ threadId,
    rpc: { request: async () => ({ thread: { id: threadId, status: { type: 'idle' } } }) },
    getTurn: () => nativeStopTurn(turns, terminalTurns, threadId), trace: () => {}, flush: async () => {} })
    .stop('stop-after-restart', { expectedThreadId: threadId, expectedTurnId: turnId });
  await assert.rejects(stopWith(new Map(), new Map()), /Current native turn differs from the stop command target/);
  const known = resumedNativeTurn({ threadId, turnId, turnStatus: 'completed' }, threadId, 'idle');
  assert.deepEqual(known, { id: turnId, status: 'completed', closed: false });
  const receipt = await stopWith(new Map([[threadId, known.id]]), new Map([[threadId, { id: known.id, status: known.status }]]));
  assert.deepEqual(receipt.turn, { id: turnId, status: 'completed' });
  // A turn that was running when the old process ended is over: it is closed as interrupted, once, for the board.
  assert.deepEqual(resumedNativeTurn({ threadId, turnId, turnStatus: 'inProgress' }, threadId, 'idle'), { id: turnId, status: 'interrupted', closed: true });
  assert.deepEqual(resumedNativeTurn({ threadId, turnId, turnStatus: 'failed' }, threadId, 'idle'), { id: turnId, status: 'failed', closed: false });
  // Nothing is assumed for a thread that is working, has no recorded turn, or is a new session.
  assert.equal(resumedNativeTurn({ threadId, turnId, turnStatus: 'inProgress' }, threadId, 'active'), null);
  assert.equal(resumedNativeTurn({ threadId }, threadId, 'idle'), null);
  assert.equal(resumedNativeTurn({ threadId: '01a13919-1da9-76a1-0a6e-af0c060ec3a4', turnId, turnStatus: 'completed' }, threadId, 'idle'), null);
  assert.equal(resumedNativeTurn(undefined, threadId, 'idle'), null);
});

test('runtime stop targeting recovers terminal-only turn identity and ignores a late prior completion', async () => {
  const threadId = '01a13916-1da9-76a1-0a6e-af0c060ec3a4';
  const turnA = '01a13917-1da9-76a1-0a6e-af0c060ec3a4';
  const turnB = '01a13918-1da9-76a1-0a6e-af0c060ec3a4';
  const turns = new Map(); const terminalTurns = new Map();
  terminalTurns.set(threadId, { id: turnA, status: 'completed' });
  assert.deepEqual(nativeStopTurn(turns, terminalTurns, threadId), { id: turnA, status: 'completed' });
  const events = [];
  const controller = new NativeOperatorStop({ threadId,
    rpc: { request: async method => { assert.equal(method, 'thread/read'); return { thread: { id: threadId, status: { type: 'idle' } } }; } },
    getTurn: () => nativeStopTurn(turns, terminalTurns, threadId),
    trace: (kind, body) => events.push({ kind, body }), flush: async () => {},
  });
  const receipt = await controller.stop('recovered-terminal-stop', { expectedThreadId: threadId, expectedTurnId: turnA });
  assert.equal(receipt.turn.id, turnA); assert.equal(receipt.turn.status, 'completed');
  assert.deepEqual(events.map(event => event.kind), ['thread/status/changed', 'native.operator.stop.completed']);
  turns.set(threadId, turnB);
  terminalTurns.delete(threadId);
  assert.equal(isCurrentNativeTurn(turns, threadId, turnA), false);
  assert.deepEqual(nativeStopTurn(turns, terminalTurns, threadId), { id: turnB, status: 'inProgress' });
  assert.equal(isCurrentNativeTurn(turns, threadId, turnB), true);
});

test('runtime stop finalization refuses a message-revoked task at every async boundary', async t => {
  for (const boundary of ['proof', 'flush', 'acknowledgement']) await t.test(boundary, async () => {
    let release; let entered;
    const gate = new Promise(resolve => { release = resolve; });
    const waiting = new Promise(resolve => { entered = resolve; });
    let revoked = false; let published = 0; let acknowledgements = 0; let stopped = 0; let proofTraceAcked = false;
    const finalization = finalizeNativeStopCommand({
      prove: async () => {
        if (boundary === 'proof') { entered(); await gate; proofTraceAcked = true; }
      },
      publish: () => { published++; },
      flush: async () => { if (boundary === 'flush') { entered(); await gate; } },
      acknowledge: async () => { acknowledgements++; if (boundary === 'acknowledgement') { entered(); await gate; } return { acknowledged: true }; },
      isRevoked: () => revoked,
      markStopped: () => { stopped++; },
    });
    await waiting;
    revoked = true; // A newer operator message revokes this pending stop.
    release();
    assert.equal(await finalization, false);
    assert.equal(stopped, 0);
    if (boundary === 'proof') {
      assert.equal(proofTraceAcked, true);
      assert.equal(published, 0); assert.equal(acknowledgements, 0);
    } else if (boundary === 'flush') {
      assert.equal(published, 1); assert.equal(acknowledgements, 0);
    } else {
      assert.equal(published, 1); assert.equal(acknowledgements, 1);
    }
  });

  const order = [];
  assert.equal(await finalizeNativeStopCommand({
    prove: async () => order.push('proof'), publish: () => order.push('publish'),
    flush: async () => order.push('flush'), acknowledge: async () => { order.push('ack'); return { acknowledged: true }; },
    isRevoked: () => false, markStopped: () => order.push('stopped'),
  }), true);
  assert.deepEqual(order, ['proof', 'publish', 'flush', 'ack', 'stopped']);
});

test('native operator stop emits a receipt only after matching interrupt and inactive readback', async t => {
  const threadId = '01a13920-1da9-76a1-0a6e-af0c060ec3a4';
  const turnId = '01a13921-1da9-76a1-0a6e-af0c060ec3a4';
  const otherTurnId = '01a13922-1da9-76a1-0a6e-af0c060ec3a4';
  const make = ({ initialStatus = 'active', interruptError, terminalStatus = 'interrupted', notify = true, newerTurn = false, mismatchFirst = false, interruptDelayMs = 0 } = {}) => {
    let threadStatus = initialStatus;
    let turn = initialStatus === 'active' ? { id: turnId, status: 'inProgress' } : { id: turnId, status: terminalStatus };
    let controller; let interrupts = 0; let flushes = 0; const events = [];
    const rpc = { request: async (method, params) => {
      if (method === 'thread/read') return { thread: { id: params.threadId, status: { type: threadStatus } } };
      if (method === 'turn/interrupt') {
        interrupts++;
        if (interruptDelayMs) await new Promise(resolve => setTimeout(resolve, interruptDelayMs));
        if (interruptError) throw interruptError;
        if (notify) queueMicrotask(() => {
          if (mismatchFirst) controller.observeTerminal({ threadId, turnId: otherTurnId, status: 'interrupted' });
          controller.observeTerminal({ threadId, turnId, status: terminalStatus });
          threadStatus = 'idle';
          if (newerTurn) turn = { id: otherTurnId, status: 'inProgress' };
          else turn = { id: turnId, status: terminalStatus };
        });
        return {};
      }
      throw new Error(`unexpected RPC ${method}`);
    } };
    controller = new NativeOperatorStop({ rpc, threadId, getTurn: () => turn,
      trace: (kind, body) => events.push({ kind, body }), flush: async () => { flushes++; }, timeoutMs: 20 });
    return { controller, events, setTurn(value) { turn = value; }, get interrupts() { return interrupts; }, get flushes() { return flushes; } };
  };

  await t.test('active turn completes interruption, receipt is flushed before success and stable retry is idempotent', async () => {
    const h = make({ mismatchFirst: true });
    const receipt = await h.controller.stop('quiesce-run-attempt-m0-a0', { expectedThreadId: threadId, expectedTurnId: turnId });
    assert.equal(receipt.turn.id, turnId); assert.equal(receipt.turn.status, 'interrupted');
    assert.deepEqual(h.events.map(event => event.kind), ['thread/status/changed','native.operator.stop.completed']);
    assert.equal(h.flushes, 1); assert.equal(h.interrupts, 1);
    assert.equal(await h.controller.stop('quiesce-run-attempt-m0-a0', { expectedThreadId: threadId, expectedTurnId: turnId }), receipt);
    assert.equal(h.interrupts, 1);
  });
  await t.test('a command bound to a different turn is rejected before interrupt', async () => {
    const h = make();
    await assert.rejects(h.controller.stop('quiesce-run-stale-target-m0-a0', { expectedThreadId: threadId, expectedTurnId: otherTurnId }), /differs from the stop command target/);
    assert.equal(h.interrupts, 0); assert.equal(h.events.length, 0);
  });
  await t.test('a later turn invalidates cached stop proof for the stable command', async () => {
    const h = make();
    await h.controller.stop('quiesce-run-cache-m0-a0', { expectedThreadId: threadId, expectedTurnId: turnId });
    h.controller.observeTurnStarted({ threadId, turnId: otherTurnId });
    h.setTurn({ id: otherTurnId, status: 'inProgress' });
    await assert.rejects(h.controller.stop('quiesce-run-cache-m0-a0', { expectedThreadId: threadId, expectedTurnId: turnId }), /differs from the stop command target/);
    assert.equal(h.events.length, 2); assert.equal(h.interrupts, 1);
  });
  await t.test('idle thread can be confirmed without an interrupt', async () => {
    const h = make({ initialStatus: 'idle', terminalStatus: 'completed' });
    const receipt = await h.controller.stop('quiesce-run-idle-m0-a0', { expectedThreadId: threadId, expectedTurnId: turnId });
    assert.equal(receipt.threadStatus, 'idle'); assert.equal(h.interrupts, 0); assert.equal(h.flushes, 1);
  });
  await t.test('an already failed idle turn remains represented in the stop receipt', async () => {
    const h = make({ initialStatus: 'idle', terminalStatus: 'failed' });
    const receipt = await h.controller.stop('quiesce-run-failed-m0-a0', { expectedThreadId: threadId, expectedTurnId: turnId });
    assert.equal(receipt.turn.status, 'failed'); assert.equal(h.interrupts, 0); assert.equal(h.flushes, 1);
  });
  await t.test('an interrupt that outlasts the stop timeout fails only that stop, and the next try proves it', async () => {
    // The wait for the turn's end ran out while the interrupt was still unanswered: nobody waited on that error, and Node
    // ended the whole machine runtime (every agent on it, and on m0 the board).
    const unhandled = [], note = reason => unhandled.push(reason);
    process.on('unhandledRejection', note);
    try {
      for (const [index, options] of [{ interruptDelayMs: 50 }, { interruptDelayMs: 50, interruptError: new Error('late refusal') }, { interruptDelayMs: 30 }].entries()) {
        const h = make(options), command = `slow-interrupt-${index}-m0-a0`;
        await assert.rejects(h.controller.stop(command, { expectedThreadId: threadId, expectedTurnId: turnId }), /did not answer before stop timeout/);
        assert.equal(h.events.length, 0); assert.equal(h.flushes, 0);
        // The late answer arrives, and the turn ends, after the stop gave up.
        await new Promise(resolve => setTimeout(resolve, 80));
        if (options.interruptError) continue;
        const receipt = await h.controller.stop(command, { expectedThreadId: threadId, expectedTurnId: turnId });
        assert.equal(receipt.threadStatus, 'idle'); assert.equal(receipt.turn.status, 'interrupted'); assert.equal(h.interrupts, 1);
      }
      await new Promise(resolve => setTimeout(resolve, 50));
      assert.deepEqual(unhandled, []);
    } finally { process.off('unhandledRejection', note); }
  });
  await t.test('interrupt failure, missing terminal, failed turn and newer turn never yield a receipt', async () => {
    for (const options of [
      { interruptError: new Error('interrupt rejected') },
      { notify: false },
      { terminalStatus: 'failed' },
      { newerTurn: true },
    ]) {
      const h = make(options);
      await assert.rejects(h.controller.stop(`quiesce-run-${h.events.length}-${options.terminalStatus ?? 'case'}-m0-a0`, { expectedThreadId: threadId, expectedTurnId: turnId }));
      assert.equal(h.events.length, 0); assert.equal(h.flushes, 0);
    }
  });
});

test('native stop receipt is bound to an issued command, registered idle turn, and authored status', async () => {
  const p = plan(); const credentials = Object.fromEntries(agentInventory(p).map(x => [x.id, secret()]));
  const operatorToken = secret();
  const coordinator = await startCloudLiteCoordinator({ database: join(fresh(), 'board.sqlite'), plan: p, credentials,
    operatorToken, auth: { accessToken: secret(), chatgptAccountId: 'account' }, githubToken: secret(), host: '127.0.0.1', port: 0 });
  const board = coordinator.board;
  try {
    const actor = board.authenticate(credentials['m0-a2']);
    const threadId = '01a13923-1da9-76a1-0a6e-af0c060ec3a4';
    const turnId = '01a13924-1da9-76a1-0a6e-af0c060ec3a4';
    const commandId = 'quiesce-run-a-m0-a2';
    const post = (path, body, token = operatorToken) => fetch(`http://127.0.0.1:${coordinator.server.address().port}${path}`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    board.registerSession(actor.id, threadId);
    const issued = await post('/operator/command', { id: commandId, recipient: actor.id, action: 'stop', expectedThreadId: threadId, expectedTurnId: turnId });
    assert.equal(issued.status, 200);
    const captured = await post('/trace', { events: [
      { seq: 1, kind: 'native.thread.started', body: { threadId, threadStatus: 'active' } },
      { seq: 2, kind: 'native.turn.started', body: { threadId, turn: { id: turnId } } },
      { seq: 3, kind: 'native.turn.completed', body: { threadId, turn: { id: turnId, status: 'interrupted' } } },
      { seq: 4, kind: 'thread/status/changed', body: { threadId, status: { type: 'idle' } } },
      { seq: 5, kind: 'native.operator.stop.completed', body: { commandId, expectedThreadId: threadId, expectedTurnId: turnId,
        threadId, threadStatus: 'idle', turn: { id: turnId, status: 'interrupted' } } },
    ] }, credentials[actor.id]);
    assert.equal(captured.status, 200);
    const agent = board.snapshot().agents.find(value => value.id === actor.id);
    assert.equal(agent.status, 'pending');
    assert.deepEqual(agent.nativeRuntime.operatorStopReceipt,
      { commandId, threadId, turnId, threadStatus: 'idle', turnStatus: 'interrupted', eventSequence: 5, updated: agent.nativeRuntime.operatorStopReceipt.updated });
    const resumedThread = await post('/trace', { events: [{ seq: 6, kind: 'thread/resumed', body: { threadId, threadStatus: 'idle' } }] }, credentials[actor.id]);
    assert.equal(resumedThread.status, 200);
    assert.equal(board.snapshot().agents.find(value => value.id === actor.id).nativeRuntime.operatorStopReceipt, undefined);
    const nextStopId = 'quiesce-run-b-m0-a2';
    const nextStop = await post('/operator/command', { id: nextStopId, recipient: actor.id, action: 'stop', expectedThreadId: threadId, expectedTurnId: turnId });
    assert.equal(nextStop.status, 200);
    assert.equal(board.snapshot().agents.find(value => value.id === actor.id).nativeRuntime.operatorStopReceipt, undefined);
    const nextReceipt = await post('/trace', { events: [{ seq: 7, kind: 'native.operator.stop.completed', body: {
      commandId: nextStopId, expectedThreadId: threadId, expectedTurnId: turnId, threadId, threadStatus: 'idle', turn: { id: turnId, status: 'interrupted' },
    } }] }, credentials[actor.id]);
    assert.equal(nextReceipt.status, 200);
    assert.equal(board.snapshot().agents.find(value => value.id === actor.id).nativeRuntime.operatorStopReceipt.commandId, nextStopId);
    // Simulate a client dropping an already committed response; drain it for cleanup.
    const lostAckResponse = await post('/commands', { acknowledge: nextStopId }, credentials[actor.id]);
    assert.equal(lostAckResponse.status, 200);
    await lostAckResponse.arrayBuffer();
    const acknowledgedAt = board.db.prepare('SELECT acknowledged FROM cloud_lite_commands WHERE id=?').get(nextStopId).acknowledged;
    assert.equal(typeof acknowledgedAt, 'number');
    const retriedAck = await post('/commands', { acknowledge: nextStopId }, credentials[actor.id]);
    assert.deepEqual(await retriedAck.json(), { acknowledged: true, cancelled: false, receiptAccepted: true });
    assert.equal(board.db.prepare('SELECT acknowledged FROM cloud_lite_commands WHERE id=?').get(nextStopId).acknowledged, acknowledgedAt);
    const message = await post('/operator/command', { id: 'message-only', recipient: actor.id, action: 'message', message: 'continue' });
    assert.equal(message.status, 200);
    const cancelledAck = await post('/commands', { acknowledge: nextStopId }, credentials[actor.id]);
    assert.deepEqual(await cancelledAck.json(), { acknowledged: false, cancelled: true });
    assert.equal(board.snapshot().agents.find(value => value.id === actor.id).nativeRuntime.operatorStopReceipt, undefined);
    assert.equal(board.db.prepare('SELECT superseded_by FROM cloud_lite_command_cancellations WHERE command_id=?').get(nextStopId).superseded_by, 'message-only');
    const cancelledReceipt = await post('/trace', { events: [{ seq: 8, kind: 'native.operator.stop.completed', body: {
      commandId, expectedThreadId: threadId, expectedTurnId: turnId, threadId, threadStatus: 'idle', turn: { id: turnId, status: 'interrupted' },
    } }] }, credentials[actor.id]);
    assert.equal(cancelledReceipt.status, 200);
    assert.equal(board.db.prepare('SELECT count(*) AS n FROM cloud_lite_traces WHERE source=? AND source_seq=8').get(actor.id).n, 1);
    assert.equal(board.db.prepare('SELECT count(*) AS n FROM cloud_lite_native_stop_receipt_rejections WHERE source=? AND source_seq=8').get(actor.id).n, 1);
    const duplicateRejectedReceipt = await post('/trace', { events: [{ seq: 8, kind: 'native.operator.stop.completed', body: {
      commandId, expectedThreadId: threadId, expectedTurnId: turnId, threadId, threadStatus: 'idle', turn: { id: turnId, status: 'interrupted' },
    } }] }, credentials[actor.id]);
    assert.equal(duplicateRejectedReceipt.status, 200);
    const alteredReceiptReplay = await post('/trace', { events: [{ seq: 8, kind: 'native.operator.stop.completed', body: {
      commandId: nextStopId, expectedThreadId: threadId, expectedTurnId: turnId, threadId, threadStatus: 'idle', turn: { id: turnId, status: 'interrupted' },
    } }] }, credentials[actor.id]);
    assert.equal(alteredReceiptReplay.status, 400);
    const staleNextReceipt = await post('/trace', { events: [{ seq: 9, kind: 'native.operator.stop.completed', body: {
      commandId: nextStopId, expectedThreadId: threadId, expectedTurnId: turnId, threadId, threadStatus: 'idle', turn: { id: turnId, status: 'interrupted' },
    } }] }, credentials[actor.id]);
    assert.equal(staleNextReceipt.status, 200);
    const forged = await post('/trace', { events: [{ seq: 10, kind: 'native.operator.stop.completed', body: {
      commandId: 'message-only', expectedThreadId: threadId, expectedTurnId: turnId, threadId, threadStatus: 'idle', turn: { id: turnId, status: 'interrupted' },
    } }] }, credentials[actor.id]);
    assert.equal(forged.status, 200);
    const unrelated = await post('/trace', { events: [{ seq: 11, kind: 'native.operator.stop.completed', body: {
      commandId: 'never-issued', expectedThreadId: threadId, expectedTurnId: turnId, threadId, threadStatus: 'idle', turn: { id: turnId, status: 'interrupted' },
    } }] }, credentials[actor.id]);
    assert.equal(unrelated.status, 200);
    const otherTurnId = '01a1392b-1da9-76a1-0a6e-af0c060ec3a4';
    const wrongTarget = await post('/operator/command', { id: 'wrong-target', recipient: actor.id, action: 'stop', expectedThreadId: threadId, expectedTurnId: otherTurnId });
    assert.equal(wrongTarget.status, 200);
    const mismatchedTurn = await post('/trace', { events: [{ seq: 12, kind: 'native.operator.stop.completed', body: {
      commandId: 'wrong-target', expectedThreadId: threadId, expectedTurnId: otherTurnId, threadId, threadStatus: 'idle', turn: { id: turnId, status: 'interrupted' },
    } }] }, credentials[actor.id]);
    assert.equal(mismatchedTurn.status, 200);
    const newTurn = '01a1392a-1da9-76a1-0a6e-af0c060ec3a4';
    const resumed = await post('/trace', { events: [{ seq: 13, kind: 'native.turn.started', body: { threadId, turn: { id: newTurn } } }] }, credentials[actor.id]);
    assert.equal(resumed.status, 200);
    assert.equal(board.snapshot().agents.find(value => value.id === actor.id).nativeRuntime.operatorStopReceipt, undefined);
    const stale = await post('/trace', { events: [{ seq: 14, kind: 'native.operator.stop.completed', body: {
      commandId, expectedThreadId: threadId, expectedTurnId: turnId, threadId, threadStatus: 'idle', turn: { id: turnId, status: 'interrupted' },
    } }] }, credentials[actor.id]);
    assert.equal(stale.status, 200);
    assert.equal(board.db.prepare('SELECT count(*) AS n FROM cloud_lite_traces WHERE source=? AND source_seq=8').get(actor.id).n, 1);
    assert.equal(board.db.prepare('SELECT count(*) AS n FROM cloud_lite_traces WHERE source=? AND source_seq=14').get(actor.id).n, 1);
    assert.equal(board.db.prepare('SELECT count(*) AS n FROM cloud_lite_native_stop_receipt_rejections WHERE source=? AND source_seq=14').get(actor.id).n, 1);
    assert.equal(board.snapshot().agents.find(value => value.id === actor.id).nativeRuntime.turnId, newTurn);
    const mismatchedProofId = 'mismatched-proof-stop';
    const mismatchedProofCommand = await post('/operator/command', { id: mismatchedProofId, recipient: actor.id, action: 'stop',
      expectedThreadId: threadId, expectedTurnId: newTurn });
    assert.equal(mismatchedProofCommand.status, 200);
    board.db.prepare('INSERT INTO cloud_lite_native_stop_receipts VALUES(?,?,?,?,?,?,?,?)')
      .run(actor.id, mismatchedProofId, threadId, turnId, 'idle', 'interrupted', 15, Date.now());
    const mismatchedAck = await post('/commands', { acknowledge: mismatchedProofId }, credentials[actor.id]);
    assert.deepEqual(await mismatchedAck.json(), { acknowledged: false, cancelled: false, receiptAccepted: false });
  } finally { await coordinator.close(); }
});

test('fleet quiescence requires a current receipt for every stable stop command, independent of checkpoint text', async t => {
  const p = validateCloudLitePlan({ ...plan(), machines: 1, agentsPerMachine: 1 });
  const directory = fresh(); const fleet = new FactoryCloudLiteFleet({ directory });
  fleet.state = { plan: p, operations: {} };
  const threadId = '01a13926-1da9-76a1-0a6e-af0c060ec3a4';
  const turnId = '01a13927-1da9-76a1-0a6e-af0c060ec3a4';
  const commandId = 'quiesce-lite-test-proof-m0-a0';
  const observedReceipt = { commandId, threadId, turnId, threadStatus: 'idle', turnStatus: 'interrupted' };
  const status = threadStatus => ({ agents: [{ id: 'm0-a0', status: 'reviewing', nativeRuntime: {
    threadId, threadStatus, turnId, turnStatus: threadStatus === 'active' ? 'inProgress' : 'interrupted',
    ...(threadStatus === 'active' ? {} : { operatorStopReceipt: observedReceipt }),
  } }] });
  fleet.command = async (_agent, command) => { assert.equal(command.id, commandId); };
  let reads = 0;
  fleet.request = async path => { assert.equal(path, '/operator/status'); return reads++ === 0 ? status('active') : status('idle'); };
  const result = await fleet.quiesce({ attempt: 'proof' });
  assert.equal(result.agents, 1); assert.ok(fleet.state.quiescedAt);
  await t.test('stale receipt from another stop id is refused', async () => {
    const stale = new FactoryCloudLiteFleet({ directory: fresh() }); stale.state = { plan: p, operations: {} };
    stale.command = async () => {};
    let statusReads = 0;
    stale.request = async () => statusReads++ === 0 ? status('active') : ({ agents: [{ id: 'm0-a0', status: 'stopped', nativeRuntime: {
      threadId, threadStatus: 'idle', turnId, turnStatus: 'interrupted',
      operatorStopReceipt: { ...observedReceipt, commandId: 'quiesce-lite-test-old-m0-a0' },
    } }] });
    await assert.rejects(stale.quiesce({ attempt: 'proof', timeoutMs: 0 }), /not all acknowledged stop/);
    assert.equal(stale.state.quiescedAt, undefined);
  });
  await t.test('legacy public stop command leaves first target binding to the coordinator', async () => {
    const legacy = new FactoryCloudLiteFleet({ directory: fresh() }); legacy.state = { plan: p, operations: {} };
    const calls = [];
    legacy.request = async (path, body) => {
      calls.push({ path, body });
      return { recorded: true };
    };
    await legacy.command('m0-a0', { id: 'legacy-stop', action: 'stop' });
    assert.deepEqual(calls, [{ path: '/operator/command', body: {
      id: 'legacy-stop', recipient: 'm0-a0', action: 'stop', message: undefined,
      expectedThreadId: undefined, expectedTurnId: undefined,
    } }]);
  });
});

test('SDK lifecycle and operator-stop paths never author the agent checkpoint', () => {
  const runtime = readFileSync(new URL('../src/cloud-lite/runtime.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(runtime, /factory_checkpoint/);
});

test('durable trace retry reconciles failed native turns in order after coordinator outage', async () => {
  const p = validateCloudLitePlan({ ...plan(), machines: 1, agentsPerMachine: 1 });
  const credentials = { 'm0-a0': secret() };
  const coordinator = await startCloudLiteCoordinator({ database: join(fresh(), 'board.sqlite'), plan: p, credentials,
    operatorToken: secret(), auth: { accessToken: secret(), chatgptAccountId: 'account' }, githubToken: secret(), host: '127.0.0.1', port: 0 });
  const threadId = '01a1390d-1da9-76a1-0a6e-af0c060ec3a4';
  const turnId = '01a1390e-1da9-76a1-0a6e-af0c060ec3a4';
  const actor = coordinator.board.authenticate(credentials['m0-a0']);
  coordinator.board.registerSession(actor.id, threadId);
  const trace = new CloudLiteTrace({ file: join(fresh(), 'native.jsonl'), url: `http://127.0.0.1:${coordinator.server.address().port}`,
    token: credentials['m0-a0'] });
  const traceIngest = coordinator.board.trace.bind(coordinator.board);
  try {
    trace.record('turn/started', { threadId, turn: { id: turnId } });
    trace.record('turn/completed', { threadId, turn: { id: turnId, status: 'failed', error: { code: -32000, message: 'private failure' } } });
    coordinator.board.trace = () => { throw new Error('coordinator temporarily unavailable'); };
    await assert.rejects(trace.flush(), /refused/);
    assert.equal(trace.queue.length, 2);
    coordinator.board.trace = traceIngest;
    await trace.flush();
    let native = coordinator.board.inventory()[0].nativeRuntime;
    assert.equal(native.eventSequence, 2); assert.equal(native.turnStatus, 'failed');
    assert.deepEqual(native.failure, { category: 'turn_failed', errorCode: -32000 });
    trace.record('turn/started', { threadId, turn: { id: '01a13910-1da9-76a1-0a6e-af0c060ec3a4' } });
    await trace.flush();
    native = coordinator.board.inventory()[0].nativeRuntime;
    assert.equal(native.eventSequence, 3); assert.equal(native.turnStatus, 'inProgress');
    assert.equal(native.failure, undefined);
    assert.equal(coordinator.board.events(0, 3).length, 3);
    assert.doesNotMatch(JSON.stringify(native), /private failure/);
  } finally { coordinator.board.trace = traceIngest; await coordinator.close(); }
});

test('torn trace recovery preserves damaged bytes and never reuses a receiver-confirmed sequence', () => {
  const file = join(fresh(), 'trace.jsonl');
  const bytes = JSON.stringify({ seq: 1, kind: 'shell', body: { exit: 0 } }) + '\n' + '\0'.repeat(4096);
  writeFileSync(file, bytes); writeFileSync(file + '.ack', '\0');
  const trace = new CloudLiteTrace({ file, url: 'http://localhost', token: secret(), remoteSequence: 12 });
  assert.equal(trace.queue[0].kind, 'trace.recovery'); assert.equal(trace.queue[0].seq, 13);
  const evidence = trace.queue[0].body.preservedEvidence;
  assert.equal(existsSync(evidence), true); assert.equal(readFileSync(evidence, 'utf8'), bytes);
  assert.equal(trace.record('restarted', {}).seq, 14);
});
test('provider uncertainty stays held across controller restart without a second creation', async () => {
  const directory = fresh(); let calls = 0;
  const execute = async () => { calls++; throw new Error('Lost original provider response.'); };
  const options = { image: 'registry.example/image', githubToken: secret() };
  const auth = { read: () => ({ accessToken: secret(), chatgptAccountId: 'account' }) };
  const fleet = new FactoryCloudLiteFleet({ directory, execute, auth });
  await assert.rejects(fleet.deploy(plan(), options));
  const reopened = new FactoryCloudLiteFleet({ directory, execute, auth });
  await assert.rejects(reopened.deploy(plan(), options), /inspect the existing provider identity/);
  assert.equal(calls, 1); assert.equal(JSON.parse(readFileSync(join(directory, 'fleet.json'))).operations['app.create'].state, 'unknown');
});

test('fleet delegates immutable images to upstream Machines API and exposes no public worker service', async () => {
  const p = { ...plan(), machines: 2 }; const machines = []; const calls = [];
  const infrastructure = {
    run: async (args) => {
      calls.push(args);
      if (args[0] === 'volumes') return JSON.stringify({ id: `vol_${machines.length}` });
      if (args[0] === 'machine') {
        assert.deepEqual(args.slice(0, 2), ['machine', 'list']);
        return JSON.stringify(machines);
      }
      return '';
    },
    buildMachineConfig: () => ({ init: { cmd: ['upstream-runtime'] }, services: [] }),
    createMachine: async ({ name, config }) => {
      assert.equal(config.image, 'ghcr.io/example/worker@sha256:' + 'a'.repeat(64));
      assert.deepEqual(config.services, []);
      const machine = { id: `machine-${machines.length}`, name, config }; machines.push(machine); return machine;
    },
  };
  const fleet = new FactoryCloudLiteFleet({ directory: fresh(), infrastructure,
    auth: { read: () => ({ accessToken: secret(), chatgptAccountId: 'account' }) } });
  const result = await fleet.deploy(p, { image: 'ghcr.io/example/worker@sha256:' + 'a'.repeat(64), githubToken: secret() });
  assert.equal(result.machines.length, 2);
  assert.equal(machines[1].config.env.FACTORY_BOARD_MACHINE_ID, machines[0].id);
  assert.equal(calls.some(args => ['deploy','ips','auth'].includes(args[0]) || args[0] === 'machine' && args[1] === 'run'), false);
});
test('authenticated HTTP board binds sender independently of client input', async () => {
  const p = plan(); const credentials = Object.fromEntries(agentInventory(p).map(x => [x.id, secret()]));
  const coordinator = await startCloudLiteCoordinator({ database: join(fresh(), 'board.sqlite'), plan: p, credentials, operatorToken: secret(),
    auth: { accessToken: secret(), chatgptAccountId: 'account' }, githubToken: secret(), host: '127.0.0.1', port: 0 });
  try {
    const url = `http://127.0.0.1:${coordinator.server.address().port}`;
    assert.equal((await fetch(url + '/operator/status')).status, 401);
    const response = await fetch(url + '/tool', { method: 'POST', headers: { Authorization: `Bearer ${credentials['m0-a1']}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'factory_message', arguments: { sender: 'm0-a0', recipient: 'm1-a1', messageId: 'fake-role', message: {} } }) });
    assert.equal(response.status, 400);
  } finally { await coordinator.close(); }
});

test('evidence collection includes independent evidence roots and consistent WAL database content', async () => {
  const root = fresh(); const evidence = join(root, 'm8-evidence'); mkdirSync(evidence);
  writeFileSync(join(evidence, 'result.json'), '{"tests":54}');
  writeFileSync(join(evidence, 'duplicate-a'), 'identical-owned-evidence'); writeFileSync(join(evidence, 'duplicate-b'), 'identical-owned-evidence');
  writeFileSync(join(evidence, 'trace.jsonl'), '{"seq":1}\n{"seq":');
  mkdirSync(join(root, 'node_modules')); writeFileSync(join(root, 'node_modules', 'cache'), 'disposable');
  mkdirSync(join(root, 'repository', '.git', 'objects'), { recursive: true });
  writeFileSync(join(root, 'repository', '.git', 'HEAD'), 'public-source-revision'); writeFileSync(join(root, 'repository', '.git', 'objects', 'upstream-object'), 'cloned-history');
  writeFileSync(join(root, 'auth.json'), 'private-credential');
  const database = new DatabaseSync(join(root, 'board.sqlite'));
  database.exec('PRAGMA journal_mode=WAL; CREATE TABLE evidence(result TEXT); INSERT INTO evidence VALUES(\'passed\');');
  try {
    const destination = join(root, '.factory-export-test');
    const receipt = await collectCloudLiteSnapshot({ root, runId: 'lite-test', destination, includeGitObjects: false });
    assert.equal(receipt.sqliteBackups, 1); assert.equal(existsSync(receipt.archive), true);
    assert.ok(receipt.hardLinkedFiles > 0);
    assert.equal(statSync(join(destination, 'snapshot', 'm8-evidence', 'duplicate-a')).ino, statSync(join(destination, 'snapshot', 'm8-evidence', 'duplicate-b')).ino);
    assert.equal(readFileSync(join(destination, 'snapshot', 'm8-evidence', 'trace.jsonl'), 'utf8'), '{"seq":1}\n');
    const manifest = JSON.parse(readFileSync(join(destination, 'manifest.json')));
    const fragment = manifest.files.find(file => file.preservedFrom === join('m8-evidence', 'trace.jsonl'));
    assert.equal(readFileSync(join(destination, 'snapshot', fragment.path), 'utf8'), '{"seq":');
    const retained = new DatabaseSync(join(destination, 'snapshot', 'board.sqlite'), { readOnly: true });
    try { assert.equal(retained.prepare('SELECT result FROM evidence').get().result, 'passed'); } finally { retained.close(); }
    assert.equal(existsSync(join(destination, 'snapshot', 'node_modules')), false);
    assert.equal(existsSync(join(destination, 'snapshot', 'auth.json')), false);
    assert.equal(existsSync(join(destination, 'snapshot', 'repository', '.git', 'objects')), false);
    assert.equal(readFileSync(join(destination, 'snapshot', 'repository', '.git', 'HEAD'), 'utf8'), 'public-source-revision');
    assert.equal(readFileSync(join(destination, 'snapshot', 'm8-evidence', 'result.json'), 'utf8'), '{"tests":54}');
    const firstArchive = readFileSync(receipt.archive);
    const second = await collectCloudLiteSnapshot({ root, runId: 'lite-test', includeGitObjects: false });
    assert.notEqual(second.archive, receipt.archive);
    assert.deepEqual(readFileSync(receipt.archive), firstArchive);
  } finally { database.close(); }
});

test('a new stop supersedes older work but replaying that stop preserves a later explicit message', async () => {
  const p = plan(); const credentials = Object.fromEntries(agentInventory(p).map(x => [x.id, secret()])); const operatorToken = secret();
  const coordinator = await startCloudLiteCoordinator({ database: join(fresh(), 'board.sqlite'), plan: p, credentials, operatorToken,
    auth: { accessToken: secret(), chatgptAccountId: 'account' }, githubToken: secret(), host: '127.0.0.1', port: 0 });
  const url = `http://127.0.0.1:${coordinator.server.address().port}`;
  const request = async (path, body, token = operatorToken) => {
    const response = await fetch(url + path, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(response.status, 200); return response.json();
  };
  try {
    await request('/operator/command', { id: 'old-work', recipient: 'm0-a0', action: 'message', message: 'Review PR' });
    await request('/operator/command', { id: 'old-work-2', recipient: 'm0-a0', action: 'message', message: 'Check linked issue' });
    const stop = { id: 'stop-work', recipient: 'm0-a0', action: 'stop',
      expectedThreadId: '01a13928-1da9-76a1-0a6e-af0c060ec3a4', expectedTurnId: '01a13929-1da9-76a1-0a6e-af0c060ec3a4' };
    await request('/operator/command', stop);
    let inbox = await request('/commands', {}, credentials['m0-a0']); assert.deepEqual(inbox.commands.map(command => command.id), ['stop-work']);
    assert.equal(inbox.commands[0].expectedThreadId, stop.expectedThreadId); assert.equal(inbox.commands[0].expectedTurnId, stop.expectedTurnId);
    assert.equal(coordinator.board.db.prepare('SELECT superseded_by FROM cloud_lite_command_cancellations WHERE command_id=?').get('old-work').superseded_by, 'stop-work');
    assert.equal(coordinator.board.db.prepare('SELECT superseded_by FROM cloud_lite_command_cancellations WHERE command_id=?').get('old-work-2').superseded_by, 'stop-work');
    const unprovenAck = await request('/commands', { acknowledge: 'stop-work' }, credentials['m0-a0']);
    assert.deepEqual(unprovenAck, { acknowledged: false, cancelled: false, receiptAccepted: false });
    await request('/operator/command', { id: 'new-work', recipient: 'm0-a0', action: 'message', message: 'Resume review' });
    await request('/operator/command', { id: 'new-work-2', recipient: 'm0-a0', action: 'message', message: 'Inspect latest comment' });
    await request('/operator/command', stop);
    inbox = await request('/commands', {}, credentials['m0-a0']); assert.deepEqual(inbox.commands.map(command => command.id), ['new-work', 'new-work-2']);
    assert.equal(coordinator.board.db.prepare('SELECT superseded_by FROM cloud_lite_command_cancellations WHERE command_id=?').get('stop-work').superseded_by, 'new-work');
  } finally { await coordinator.close(); }
});

test('legacy stop replay preserves its original target and recipient, and rejects changed identity', async () => {
  const p = plan(); const credentials = Object.fromEntries(agentInventory(p).map(x => [x.id, secret()])); const operatorToken = secret();
  const coordinator = await startCloudLiteCoordinator({ database: join(fresh(), 'board.sqlite'), plan: p, credentials, operatorToken,
    auth: { accessToken: secret(), chatgptAccountId: 'account' }, githubToken: secret(), host: '127.0.0.1', port: 0 });
  const url = `http://127.0.0.1:${coordinator.server.address().port}`;
  const rawRequest = (path, body, token = operatorToken) => fetch(url + path, { method: 'POST', headers: {
    Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const request = async (path, body, token) => { const response = await rawRequest(path, body, token); assert.equal(response.status, 200); return response.json(); };
  try {
    const agent = 'm0-a0'; const oldThread = '01a13930-1da9-76a1-0a6e-af0c060ec3a4';
    const oldTurn = '01a13931-1da9-76a1-0a6e-af0c060ec3a4'; const newTurn = '01a13932-1da9-76a1-0a6e-af0c060ec3a4';
    const laterTurn = '01a13933-1da9-76a1-0a6e-af0c060ec3a4'; const resumedThread = '01a13934-1da9-76a1-0a6e-af0c060ec3a4';
    const resumedTurn = '01a13935-1da9-76a1-0a6e-af0c060ec3a4';
    coordinator.board.registerSession(agent, oldThread);
    const observed = await request('/trace', { events: [
      { seq: 1, kind: 'native.thread.started', body: { threadId: oldThread, threadStatus: 'active' } },
      { seq: 2, kind: 'native.turn.started', body: { threadId: oldThread, turn: { id: oldTurn } } },
    ] }, credentials[agent]);
    assert.equal(observed.acknowledged, 2);
    const stable = { id: 'legacy-stable-stop', recipient: agent, action: 'stop' };
    const fleet = new FactoryCloudLiteFleet({ directory: fresh() }); fleet.state = { plan: p, operations: {} };
    fleet.request = async (path, body) => {
      const response = await rawRequest(path, body);
      if (!response.ok) throw new Error(`Fleet coordinator ${path} returned ${response.status}.`);
      return response.json();
    };
    assert.deepEqual(await fleet.command(agent, stable), { recorded: true });
    const originalRow = coordinator.board.db.prepare('SELECT recipient,body FROM cloud_lite_commands WHERE id=?').get(stable.id);
    assert.equal(originalRow.recipient, agent);
    assert.deepEqual(JSON.parse(originalRow.body), { action: 'stop', expectedThreadId: oldThread, expectedTurnId: oldTurn });
    await request('/trace', { events: [{ seq: 3, kind: 'native.turn.started', body: { threadId: oldThread, turn: { id: newTurn } } }] }, credentials[agent]);
    const partial = { id: 'legacy-partial-stop', recipient: agent, action: 'stop', expectedThreadId: oldThread };
    assert.deepEqual(await fleet.command(agent, partial), { recorded: true });
    const partialOriginal = coordinator.board.db.prepare('SELECT recipient,body FROM cloud_lite_commands WHERE id=?').get(partial.id);
    assert.deepEqual(JSON.parse(partialOriginal.body), { action: 'stop', expectedThreadId: oldThread, expectedTurnId: newTurn });
    await request('/trace', { events: [{ seq: 4, kind: 'native.turn.started', body: { threadId: oldThread, turn: { id: laterTurn } } }] }, credentials[agent]);
    coordinator.board.registerSession(agent, resumedThread);
    await request('/trace', { events: [
      { seq: 5, kind: 'native.thread.started', body: { threadId: resumedThread, threadStatus: 'active' } },
      { seq: 6, kind: 'native.turn.started', body: { threadId: resumedThread, turn: { id: resumedTurn } } },
    ] }, credentials[agent]);
    assert.deepEqual(await fleet.command(agent, partial), { recorded: true });
    assert.deepEqual(coordinator.board.db.prepare('SELECT recipient,body FROM cloud_lite_commands WHERE id=?').get(partial.id), partialOriginal);
    const changedPartial = await rawRequest('/operator/command', { ...partial, expectedTurnId: laterTurn });
    assert.equal(changedPartial.status, 400); await changedPartial.arrayBuffer();
    await fleet.command(agent, { id: 'later-message', action: 'message', message: 'keep this queued' });
    assert.deepEqual(await fleet.command(agent, stable), { recorded: true });
    assert.deepEqual(coordinator.board.db.prepare('SELECT recipient,body FROM cloud_lite_commands WHERE id=?').get(stable.id), originalRow);
    assert.equal(coordinator.board.db.prepare('SELECT count(*) AS count FROM cloud_lite_command_cancellations WHERE command_id=?').get(stable.id).count, 1);
    assert.equal(coordinator.board.db.prepare('SELECT superseded_by FROM cloud_lite_command_cancellations WHERE command_id=?').get(stable.id).superseded_by, partial.id);
    assert.equal(coordinator.board.db.prepare('SELECT superseded_by FROM cloud_lite_command_cancellations WHERE command_id=?').get(partial.id).superseded_by, 'later-message');
    const inbox = await request('/commands', {}, credentials[agent]);
    assert.deepEqual(inbox.commands.map(command => command.id), ['later-message']);
    const messageIdentity = { id: 'stable-message-id', recipient: agent, action: 'message', message: 'same message body' };
    assert.deepEqual(await fleet.command(agent, messageIdentity), { recorded: true });
    const changedMessageRecipient = await rawRequest('/operator/command', { ...messageIdentity, recipient: 'm0-a1' });
    assert.equal(changedMessageRecipient.status, 400); await changedMessageRecipient.arrayBuffer();

    const changedTarget = await rawRequest('/operator/command', { ...stable, expectedThreadId: oldThread, expectedTurnId: newTurn });
    assert.equal(changedTarget.status, 400); await changedTarget.arrayBuffer();
    const changedRecipient = await rawRequest('/operator/command', { ...stable, recipient: 'm0-a1' });
    assert.equal(changedRecipient.status, 400); await changedRecipient.arrayBuffer();
    assert.deepEqual(coordinator.board.db.prepare('SELECT recipient,body FROM cloud_lite_commands WHERE id=?').get(stable.id), originalRow);
  } finally { await coordinator.close(); }
});

test('retirement refuses an app containing a Machine absent from the original fleet journal', async () => {
  let destroyed = false; const original = { id: 'original', name: 'owned', volumeId: 'volume-one' };
  const fleet = new FactoryCloudLiteFleet({ directory: fresh(), execute: async (_command, args) => {
    if (args[0] === 'machine') return JSON.stringify([{ id: 'original', name: 'owned', config: { metadata: { 'factory.run': 'lite-test' }, mounts: [{ volume: 'volume-one' }] } }, { id: 'other' }]);
    if (args[0] === 'volumes') return JSON.stringify([{ id: 'volume-one' }]);
    destroyed = true; return '';
  } });
  fleet.state = { plan: plan(), machines: [original], operations: {} }; fleet.save();
  await assert.rejects(fleet.retire(), /exact original Machine and volume inventory/); assert.equal(destroyed, false);
});

test('an incomplete download is retained while a new destination receives verified archive bytes', async () => {
  const directory = fresh(); mkdirSync(join(directory, 'artifacts'));
  const partial = join(directory, 'artifacts', 'original-default.tgz'); writeFileSync(partial, 'partial');
  const originalBytes = readFileSync(partial); const archive = Buffer.from('complete-private-evidence');
  const receipt = { state: 'completed', archive: '/data/evidence.tgz', bytes: archive.length, sha256: hash(archive) };
  const fleet = new FactoryCloudLiteFleet({ directory, execute: async (_command, args) => {
    if (args[0] === 'machine') {
      assert.ok(Buffer.byteLength(args[3]) < 8192, 'collector dispatch must stay below the provider exec payload ceiling');
      return JSON.stringify(receipt);
    }
    assert.deepEqual(args.slice(0, 3), ['ssh', 'sftp', 'get']); writeFileSync(args[4], archive); return '';
  } });
  fleet.state = { plan: { ...plan(), machines: 1 }, machines: [{ id: 'original' }], operations: {} }; fleet.save();
  fleet.quiesce = async () => ({ agents: 10 });
  await fleet.collect({ concurrency: 1 });
  assert.deepEqual(readFileSync(partial), originalBytes);
  assert.notEqual(fleet.state.artifacts[0].file, partial);
  assert.deepEqual(readFileSync(fleet.state.artifacts[0].file), archive);
  assert.equal(fleet.state.partialDownloads[0].file, partial);
});

test('selective collection retains verified peers and distinguishes partial from full collection', async () => {
  const directory = fresh(); const archive = Buffer.from('one-machine-evidence');
  const providerReceipt = { state: 'completed', archive: '/data/evidence.tgz', bytes: archive.length, sha256: hash(archive) };
  const fleet = new FactoryCloudLiteFleet({ directory, execute: async (_command, args) => {
    if (args[0] === 'machine') return JSON.stringify(providerReceipt);
    writeFileSync(args[4], archive); return '';
  } });
  fleet.state = { plan: { ...plan(), machines: 2 }, machines: [{ id: 'first' }, { id: 'second' }], operations: {} }; fleet.save();
  fleet.quiesce = async () => ({ agents: 20 });
  const partial = await fleet.collect({ machineIds: ['first'], concurrency: 1 });
  assert.equal(partial.complete, false); assert.equal(partial.collected, 1); assert.equal(fleet.state.artifactsCollectedAt, undefined);
  const first = fleet.state.artifacts[0];
  const full = await fleet.collect({ machineIds: ['second'], concurrency: 1 });
  assert.equal(full.complete, true); assert.equal(full.collected, 2); assert.ok(fleet.state.artifacts.some(receipt => receipt.file === first.file));
  assert.deepEqual(readFileSync(first.file), archive);
});

// A stand-in for `codex app-server` on the same line protocol. A thread whose id starts with "slow" answers its
// resume only after the caller gave up, then says so; "gone" has no rollout; "broken" fails in another way.
const FAKE_CODEX_APP_SERVER = `import { createInterface } from 'node:readline';
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
let started = 0;
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === 'initialize') return send({ id, result: {} });
  if (method === 'thread/start') return send({ id, result: { thread: { id: 'fresh-' + ++started } } });
  if (method !== 'thread/resume') return send({ id, error: { code: -32601, message: 'unknown method' } });
  const threadId = params.threadId;
  if (threadId.startsWith('slow')) return setTimeout(() => {
    send({ id, result: { thread: { id: threadId } } });
    send({ method: 'test/lateAnswerSent', params: { threadId } });
  }, Number(process.env.FAKE_RESUME_DELAY_MS));
  if (threadId.startsWith('gone')) return send({ id, error: { code: -32600, message: 'no rollout found for thread id ' + threadId } });
  if (threadId.startsWith('broken')) return send({ id, error: { code: -32603, message: 'failed to load rollout' } });
  send({ id, result: { thread: { id: threadId } } });
});
`;
async function fakeCodex(root, { resumeDelayMs = 300 } = {}) {
  const server = join(root, 'fake-codex-app-server.mjs'); writeFileSync(server, FAKE_CODEX_APP_SERVER);
  const rpc = new CodexRpc({ command: process.execPath, args: [server], env: { ...process.env, FAKE_RESUME_DELAY_MS: String(resumeDelayMs) } });
  await rpc.initialize();
  return rpc;
}
/** What runCloudLiteMachine does for each agent with a retained session: resume, or start fresh when it cannot. */
async function enrol(rpc, root, sessions, timeoutMs) {
  const recorded = [], bound = {};
  for (const [agentId, threadId] of Object.entries(sessions)) {
    const sessionFile = join(root, `${agentId}.session.json`);
    writeFileSync(sessionFile, JSON.stringify({ threadId, agentId }));
    let { result, unavailable } = await resumeRetainedThread({ rpc, sessionFile, timeoutMs, params: { threadId, cwd: root, approvalPolicy: 'never' },
      record: (kind, body) => recorded.push({ agentId, kind, body }) });
    if (unavailable) result = await rpc.request('thread/start', { cwd: root, approvalPolicy: 'never' });
    bound[agentId] = result.thread.id;
  }
  return { recorded, bound };
}

test('a resume that times out gives only that agent a fresh thread; the others resume and a late answer binds nothing', async () => {
  const root = fresh(); const rpc = await fakeCodex(root); const lateNotice = once(rpc, 'notification');
  try {
    const { recorded, bound } = await enrol(rpc, root, { 'm2-a0': 'kept-0', 'm2-a1': 'slow-1', 'm2-a2': 'kept-2', 'm2-a3': 'kept-3' }, 100);
    assert.deepEqual(bound, { 'm2-a0': 'kept-0', 'm2-a1': 'fresh-1', 'm2-a2': 'kept-2', 'm2-a3': 'kept-3' });
    assert.equal(recorded.length, 1);
    const [{ agentId, kind, body }] = recorded;
    assert.equal(agentId, 'm2-a1'); assert.equal(kind, 'agent.session_unavailable');
    assert.equal(body.previousThreadId, 'slow-1'); assert.equal(body.cause, 'resume_timeout');
    assert.match(body.reason, /did not finish resuming the prepared thread within 0\.1 seconds/);
    // The old session file is kept aside, byte for byte, as for a missing rollout.
    const original = readFileSync(join(root, 'm2-a1.session.json'));
    assert.equal(body.preserved, join(root, `m2-a1.session.json.${hash(original)}.unavailable`));
    assert.deepEqual(readFileSync(body.preserved), original);
    // Codex finishes the old resume after all. Its answer arrives before this notice and finds nothing pending.
    const [notice] = await lateNotice;
    assert.deepEqual(notice, { method: 'test/lateAnswerSent', params: { threadId: 'slow-1' } });
    assert.equal(rpc.pending.size, 0);
    assert.equal(bound['m2-a1'], 'fresh-1');
    // The connection still works for everything that follows.
    assert.deepEqual(await rpc.request('thread/resume', { threadId: 'kept-0' }), { thread: { id: 'kept-0' } });
  } finally { rpc.close(); }
});

test('a missing rollout still falls back, and any other resume error still stops the machine', async () => {
  const root = fresh(); const rpc = await fakeCodex(root);
  try {
    const { recorded, bound } = await enrol(rpc, root, { 'm0-a0': 'kept-0', 'm0-a1': 'gone-1' }, 1000);
    assert.deepEqual(bound, { 'm0-a0': 'kept-0', 'm0-a1': 'fresh-1' });
    assert.equal(recorded.length, 1); assert.equal(recorded[0].body.cause, 'no_rollout');
    assert.match(recorded[0].body.reason, /has no persisted history/);
    const sessionFile = join(root, 'm0-a2.session.json'); writeFileSync(sessionFile, JSON.stringify({ threadId: 'broken-2', agentId: 'm0-a2' }));
    const record = (kind, body) => recorded.push({ kind, body });
    await assert.rejects(resumeRetainedThread({ rpc, sessionFile, params: { threadId: 'broken-2' }, record }),
      error => error.code === -32603 && error.message === 'failed to load rollout' && !isRequestTimeout(error));
    assert.equal(recorded.length, 1);
    assert.deepEqual(readdirSync(root).filter(name => name.startsWith('m0-a2') && name.endsWith('.unavailable')), []);
  } finally { rpc.close(); }
});

test('thread/resume has its own longer limit and the runtime resumes every agent through the fallback', async () => {
  assert.equal(THREAD_RESUME_TIMEOUT_MS, 120000); assert.ok(THREAD_RESUME_TIMEOUT_MS > REQUEST_TIMEOUT_MS);
  const limits = [];
  const rpc = { request: async (method, params, timeoutMs) => { limits.push({ method, timeoutMs }); return { thread: { id: params.threadId } }; } };
  const { result } = await resumeRetainedThread({ rpc, sessionFile: join(fresh(), 'unused.session.json'), params: { threadId: 'kept-0' }, record: () => assert.fail('nothing to record') });
  assert.deepEqual(result, { thread: { id: 'kept-0' } });
  assert.deepEqual(limits, [{ method: 'thread/resume', timeoutMs: THREAD_RESUME_TIMEOUT_MS }]);
  // An ordinary request that gets no answer is marked as timed out.
  const root = fresh(); const codex = await fakeCodex(root, { resumeDelayMs: 200 });
  const lateNotice = once(codex, 'notification');
  try {
    await assert.rejects(codex.request('thread/resume', { threadId: 'slow-9' }, 20), error => isRequestTimeout(error) && /timed out; original outcome is unknown/.test(error.message));
    await lateNotice;
  } finally { codex.close(); }
  const runtime = readFileSync(new URL('../src/cloud-lite/runtime.mjs', import.meta.url), 'utf8');
  assert.equal(runtime.split("'thread/resume'").length - 1, 1, 'thread/resume is requested only inside resumeRetainedThread');
  assert.match(runtime, /await resumeRetainedThread\(\{ rpc, sessionFile,/);
});

test('a stop for the same session and turn joins the one that is pending or proven, and only an exact match does', async () => {
  // At the plan's deadline the host and each machine ask for the same stop. The later one cancelled the earlier one, and
  // whoever waited for the earlier id waited forever.
  const p = validateCloudLitePlan({ ...plan(), machines: 1, agentsPerMachine: 1 }), credentials = { 'm0-a0': secret() }, operatorToken = secret(), agent = 'm0-a0';
  const coordinator = await startCloudLiteCoordinator({ database: join(fresh(), 'board.sqlite'), plan: p, credentials, operatorToken,
    auth: { accessToken: secret(), chatgptAccountId: 'account' }, githubToken: secret(), host: '127.0.0.1', port: 0 });
  const post = async (path, body, token = operatorToken) => {
    const response = await fetch(`http://127.0.0.1:${coordinator.server.address().port}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const answer = await response.json(); assert.equal(response.status, 200, answer.error); return answer;
  };
  const pending = async () => (await post('/commands', {}, credentials[agent])).commands.map(command => command.id);
  try {
    const threadId = '01a13940-1da9-76a1-0a6e-af0c060ec3a4', turnId = '01a13941-1da9-76a1-0a6e-af0c060ec3a4', target = { recipient: agent, action: 'stop', expectedThreadId: threadId, expectedTurnId: turnId };
    coordinator.board.registerSession(agent, threadId);
    let seq = 0; const trace = (kind, body) => post('/trace', { events: [{ seq: ++seq, kind, body: { threadId, ...body } }] }, credentials[agent]);
    await trace('native.thread.started', { threadStatus: 'active' }); await trace('native.turn.started', { turn: { id: turnId } });
    // The machine asks with the session only, as its runtime does; the board fills in the turn.
    assert.deepEqual(await post('/operator/command', { id: 'deadline', recipient: agent, action: 'stop', expectedThreadId: threadId }), { recorded: true });
    const fleet = new FactoryCloudLiteFleet({ directory: fresh() }); fleet.state = { plan: p, operations: {} };
    fleet.request = (path, body) => body === undefined ? Promise.resolve(coordinator.board.snapshot()) : post(path, body);
    const quiesced = fleet.quiesce({ attempt: 'host', timeoutMs: 5000 });
    while (!coordinator.board.db.prepare("SELECT 1 FROM cloud_lite_commands WHERE id LIKE 'quiesce-%'").get()) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(await pending(), ['deadline']);
    await trace('native.turn.completed', { turn: { id: turnId, status: 'interrupted' } }); await trace('thread/status/changed', { status: { type: 'idle' } });
    const proof = { expectedThreadId: threadId, expectedTurnId: turnId, threadStatus: 'idle', turn: { id: turnId, status: 'interrupted' } };
    await trace('native.operator.stop.completed', { commandId: 'deadline', ...proof });
    assert.equal((await post('/commands', { acknowledge: 'deadline' }, credentials[agent])).acknowledged, true);
    assert.equal((await quiesced).agents, 1);
    // Proven and acknowledged: still the same stop, also when the request is repeated, and nothing is left to do for the machine.
    assert.deepEqual(await post('/operator/command', { id: 'again', ...target }), { recorded: true, stopId: 'deadline' });
    assert.deepEqual(await post('/operator/command', { id: 'again', ...target }), { recorded: true, stopId: 'deadline' });
    assert.deepEqual(await pending(), []);
    assert.equal(coordinator.board.snapshot().agents[0].nativeRuntime.operatorStopReceipt.commandId, 'deadline');
    // Another turn is another stop, and it replaces the old one as before.
    assert.deepEqual(await post('/operator/command', { id: 'other-turn', ...target, expectedTurnId: null }), { recorded: true });
    assert.deepEqual(await pending(), ['other-turn']);
    // A message ends every standing stop; the same target then needs a new one.
    await post('/operator/command', { id: 'go-on', recipient: agent, action: 'message', message: 'Go on' });
    assert.deepEqual(await post('/operator/command', { id: 'again', ...target }), { recorded: true });
    assert.deepEqual(await post('/operator/command', { id: 'new-stop', ...target }), { recorded: true });
    assert.deepEqual(await pending(), ['new-stop']);
  } finally { await coordinator.close(); }
});

test('the final shutdown stops only agents without a proof and accepts the machine\'s own stop, never one of another session', async () => {
  const p = { ...validateCloudLitePlan({ ...plan(), machines: 1, agentsPerMachine: 2 }), collection: { url: 'https://archive.invalid' } };
  const id = (agent, kind) => `01a1394${agent}-1da9-76a1-0a6e-${kind}f0c060ec3a4`;
  const stopped = (agent, native = {}, receipt = {}) => { const base = { threadId: id(agent, 'a'), threadStatus: 'idle', turnId: id(agent, 'b'), turnStatus: 'interrupted' };
    return { id: `m0-a${agent}`, nativeRuntime: { ...base, ...native, operatorStopReceipt: { ...base, commandId: `deadline-lite-test-m0-a${agent}`, ...receipt } } }; };
  const running = agent => ({ id: `m0-a${agent}`, nativeRuntime: { threadId: id(agent, 'a'), threadStatus: 'active', turnId: id(agent, 'b'), turnStatus: 'inProgress' } });
  const shutdown = async after => {
    const fleet = new FactoryCloudLiteFleet({ directory: fresh(), execute: async () => '[]' }); fleet.state = { plan: p, machines: [], operations: {}, status: 'provisioned' };
    const sent = []; let reads = 0;
    fleet.command = async agent => { sent.push(agent); return { recorded: true }; };
    fleet.request = async path => { if (path === '/operator/evidence-seal') throw new Error('all proven'); return { agents: [stopped(0), reads++ < 2 ? running(1) : after] }; };
    await fleet.verifiedShutdown({ timeoutMs: 0 }).catch(error => { fleet.outcome = error.message; });
    return { sent, outcome: fleet.outcome };
  };
  assert.deepEqual(await shutdown(stopped(1)), { sent: ['m0-a1'], outcome: 'all proven' });
  for (const wrong of [stopped(1, {}, { threadId: id(2, 'a') }), stopped(1, {}, { turnId: id(2, 'b') }), stopped(1, { threadId: id(2, 'a') }, { threadId: id(2, 'a') }), stopped(1, { turnStatus: 'inProgress' })]) {
    assert.match((await shutdown(wrong)).outcome, /not all acknowledged stop/);
  }
});

test('text that is split in the middle of a character between two chunks arrives unchanged', async () => {
  const p = plan(), credentials = Object.fromEntries(agentInventory(p).map(agent => [agent.id, secret()]));
  const coordinator = await startCloudLiteCoordinator({ database: join(fresh(), 'board.sqlite'), plan: p, credentials, operatorToken: secret(), auth: { accessToken: secret(), chatgptAccountId: 'account' }, githubToken: secret(), host: '127.0.0.1', port: 0 });
  try {
    const text = 'Größe 🚀 日本', body = Buffer.from(JSON.stringify({ events: [{ seq: 1, kind: 'note', body: { text } }] }));
    const send = (chunks, end = true) => new Promise((resolve, reject) => {
      const sending = request({ host: '127.0.0.1', port: coordinator.server.address().port, path: '/trace', method: 'POST', headers: { Authorization: `Bearer ${credentials['m0-a0']}`, 'Content-Type': 'application/json' } }, response => { response.resume(); response.on('end', () => resolve(response.statusCode)); });
      sending.setNoDelay(true); sending.on('error', reject);
      void (async () => { for (const chunk of chunks) { sending.write(chunk); await new Promise(next => setTimeout(next, 20)); } if (end) sending.end(); })();
    });
    const cut = body.indexOf(Buffer.from('🚀')) + 2;
    assert.equal(await send([body.subarray(0, cut), body.subarray(cut)]), 200);
    assert.equal(coordinator.board.events(0, 1)[0].body.text, text);
    assert.equal(await send([Buffer.alloc(2 * 1024 * 1024, 'x'), Buffer.from('x')]), 400, 'the size limit counts bytes');
  } finally { coordinator.server.closeAllConnections(); await coordinator.close(); }
});

test('a capture goes on past a link whose target is gone, and never holds a repository key', async () => {
  const root = fresh(); mkdirSync(join(root, 'work')); mkdirSync(join(root, 'factory'));
  writeFileSync(join(root, 'work', 'result.txt'), 'kept'); writeFileSync(join(root, 'factory', 'deploy_key'), 'PRIVATE KEY');
  // A junction needs no rights on Windows; elsewhere the type is ignored.
  mkdirSync(join(root, 'gone')); symlinkSync(join(root, 'gone'), join(root, 'work', 'dangling'), 'junction'); rmSync(join(root, 'gone'), { recursive: true });
  const destination = join(root, '.factory-export-links');
  await collectCloudLiteSnapshot({ root, runId: 'lite-test', destination });
  const manifest = JSON.parse(readFileSync(join(destination, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.files.map(file => file.path), [join('work', 'result.txt')]);
  assert.deepEqual(manifest.omitted.filter(name => !name.startsWith('.factory-export-')).sort(), [join('factory', 'deploy_key'), join('work', 'dangling')]);
});

test('writing to a Codex that just ended is no crash of the runtime', async () => {
  const rpc = new CodexRpc({ command: process.execPath, args: ['-e', ''] });
  const pending = assert.rejects(rpc.request('thread/read'), /Codex exited/);
  // What Linux reports for a write after the program ended; nobody listened, which ended the whole process.
  rpc.child.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  await pending;
});

test('a prepared machine that restarts keeps its workspaces and does not clone again', () => {
  const data = fresh().replaceAll('\\', '/'), revision = 'a'.repeat(40);
  const script = /<<'FACTORY_PIN_SOURCE'\r?\n([\s\S]*?)\r?\nFACTORY_PIN_SOURCE/.exec(cloudLiteBootstrap('b'.repeat(64)))[1].replaceAll("'/data/", `'${data}/`);
  const run = settings => spawnSync(process.execPath, ['--input-type=module', '-'], { input: script, encoding: 'utf8', env: { SystemRoot: process.env.SystemRoot, PATH: '',
    FACTORY_CLOUD_BOOTSTRAP_B64: Buffer.from(JSON.stringify({ plan: { repository: 'owner/repo', repositoryRevision: revision, ...settings } })).toString('base64') } });
  mkdirSync(join(data, 'factory')); mkdirSync(join(data, 'repository')); writeFileSync(join(data, 'repository', 'kept.txt'), 'prepared');
  // There is no git here, so a set-up that would clone or check the repository fails.
  assert.notEqual(run({ prepare: { argv: ['prepare'] } }).status, 0, 'not prepared yet');
  writeFileSync(join(data, 'factory', 'prepare-result.json'), '{}');
  const prepared = run({ prepare: { argv: ['prepare'] } });
  assert.equal(prepared.status, 0, prepared.stderr);
  assert.notEqual(run({}).status, 0, 'without a prepare hook the source is still pinned');
});
