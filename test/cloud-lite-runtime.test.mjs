// The machine runtime as a whole, with a stand-in for Codex (test/support/cloud-machine.mjs): how it wakes, stops and
// recovers agents. Each of these failed in a hostile review of the runtime; the first line of a test says what went wrong.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { cloudMachine, rounds, until } from './support/cloud-machine.mjs';
import { adoptedNativeTurn } from '../src/cloud-lite/runtime.mjs';
import { ContinuousEvidenceCollector, createEvidenceClient, startEvidenceServer } from '../src/evidence.mjs';
import { secret } from '../src/cloud-lite/protocol.mjs';
import { tempDir } from './support/temp-dir.mjs';

const fresh = () => tempDir('factory-cloud-runtime-');
const lead = 'm0-a0', worker = 'm0-a1';
const mail = (machine, messageId) => machine.tool(lead, 'factory_message', { recipient: worker, messageId, message: { text: messageId } });
/** The board shows the agent's last turn as ended, so a stop can name it. */
const ended = (machine, agent) => until(() => ['completed', 'failed', 'interrupted'].includes(machine.native(agent)?.turnStatus), `${agent}'s turn to end on the board`);
const stopOf = (machine, agent, id) => { const native = machine.native(agent); return { id, recipient: agent, action: 'stop', expectedThreadId: native.threadId, expectedTurnId: native.turnId ?? null }; };

test('a turn the worker program refuses to start is tried again after a back-off', async () => {
  // It was forgotten: the runtime dropped the agent's state before the start and no later mail woke it.
  const machine = await cloudMachine(fresh()).start(), { codex } = machine;
  try {
    codex.end(worker);
    codex.refuse[worker] = 2;
    await mail(machine, 'one');
    await until(() => codex.starts(worker).length === 2, 'the start after two refusals');
    const tries = codex.log.filter(entry => entry.agent === worker).slice(1);
    assert.deepEqual(tries.map(entry => entry.event), ['refused', 'refused', 'start']);
    // Each refusal doubles the wait (300 ms here), so a server that keeps refusing is not asked in a tight loop.
    assert.ok(tries[1].at - tries[0].at >= 290, 'first back-off'); assert.ok(tries[2].at - tries[1].at >= 590, 'second back-off');
  } finally { await machine.stop(); }
});

test('an agent whose first turn or thread fails at boot is tried again, and the machine keeps running', async () => {
  // The error went up to the runtime's caller, which ended the machine: every agent on it and, on m0, the board.
  const run = cloudMachine(fresh());
  let machine = await run.start({ refuse: { [lead]: 1 }, fail: { 'thread/start': 1 } });
  try {
    const { codex } = machine;
    await until(() => codex.starts(lead).length === 1 && codex.starts(worker).length === 1, 'both first turns');
    assert.deepEqual(codex.log.filter(entry => entry.event !== 'start').map(entry => entry.event), ['failed', 'refused']);
    assert.match(codex.starts(lead)[0].text, /The goal$/);
  } finally { await machine.stop(); }
  // After a restart the resume of a retained thread fails once, and its readback once: the agents still go on.
  for (const thread of run.threads.values()) thread.active = null;
  machine = await run.start({ fail: { 'thread/resume': 1, 'thread/read': 1 } });
  try {
    const { codex } = machine;
    await until(() => codex.starts(lead).length === 1 && codex.starts(worker).length === 1, 'both turns after the restart');
    assert.equal(codex.log.filter(entry => entry.event === 'failed').length, 2);
  } finally { await machine.stop(); }
});

test('mail that arrives during a turn wakes the agent afterwards, unless it read it in that turn', async () => {
  // The whole inbox counted as read when a turn ended, so mail the agent never saw was lost.
  const machine = await cloudMachine(fresh()).start(), { codex } = machine;
  try {
    await mail(machine, 'unseen'); await rounds(3);
    codex.end(worker);
    await until(() => codex.starts(worker).length === 2, 'a turn for the unseen mail');
    await mail(machine, 'seen'); await rounds(3);
    assert.equal((await machine.tool(worker, 'factory_inbox')).messages.length, 2);
    codex.end(worker); await rounds();
    assert.equal(codex.starts(worker).length, 2, 'no turn for mail it already read');
    await mail(machine, 'later');
    await until(() => codex.starts(worker).length === 3, 'a turn for later mail');
  } finally { await machine.stop(); }
});

test('a verified-v1 agent whose machine restarts in its first turn starts working again', async () => {
  // The recovery repeated the trigger of the first wake, which was recorded as delivered, so no turn ever started.
  const run = cloudMachine(fresh(), { workflow: 'verified-v1', agentsPerMachine: 3 });
  for (const expected of [1, 1, 1]) {
    const machine = await run.start();
    try { assert.equal(machine.codex.starts(lead).length, expected); assert.equal(machine.codex.starts(worker).length, expected); }
    finally { await machine.stop(); }
    for (const thread of run.threads.values()) thread.active = null;
  }
});

test('a verified-v1 agent whose first start is refused still gets its goal', async () => {
  // The next wake only said that new work is available, so the agent never learned what it works for.
  const machine = await cloudMachine(fresh(), { workflow: 'verified-v1', agentsPerMachine: 3 }).start({ refuse: { [lead]: 1 }, refuseCode: -32600 }), { codex } = machine;
  try {
    await until(() => codex.starts(lead).length === 1, 'the start after the refusal');
    assert.match(codex.starts(lead)[0].text, /The goal$/);
    codex.end(lead); await rounds(3);
    await machine.command({ id: 'note-1', recipient: lead, action: 'message', message: 'Go on.' });
    await until(() => codex.starts(lead).length === 2, 'the turn for the message');
    assert.doesNotMatch(codex.starts(lead)[1].text, /The goal$/, 'the goal goes out once');
  } finally { await machine.stop(); }
});

test('a verified-v1 agent is woken after every failed turn, also when the failure count starts again', async () => {
  // Retries were named after the count of failures: after a success the same name came back and counted as delivered.
  const machine = await cloudMachine(fresh(), { workflow: 'verified-v1', agentsPerMachine: 3 }).start(), { codex } = machine;
  try {
    const broken = { message: '502 Bad Gateway', code: 502 };
    codex.end(worker, 'failed', broken);
    await until(() => codex.starts(worker).length === 2, 'the first retry');
    codex.end(worker); await rounds(3);
    await mail(machine, 'one'); await until(() => codex.starts(worker).length === 3, 'the turn for the mail');
    codex.end(worker, 'failed', broken); await until(() => codex.starts(worker).length === 4, 'the retry of that turn');
    codex.end(worker); await rounds(3);
    // Nothing on the board changed since: the count is 1 again.
    codex.request('turn/start', { threadId: codex.thread(worker).id, input: [{ type: 'text', text: 'by hand' }] });
    codex.end(worker, 'failed', broken);
    await until(() => codex.starts(worker).length === 6, 'the retry of the last turn');
  } finally { await machine.stop(); }
});

test('a stop whose proof did not reach the board is tried again, one at a time', async () => {
  // One lost delivery left the stop recorded as attempted: it was never tried again and the agent counted as running.
  const machine = await cloudMachine(fresh()).start(), { codex, board } = machine;
  try {
    codex.end(worker); await ended(machine, worker);
    const ingest = board.trace.bind(board); let lost = 0, running = 0, most = 0;
    board.trace = (actor, events) => { if (actor.id === worker && events.some(event => event.kind === 'native.operator.stop.completed') && lost++ < 1) throw new Error('lost once'); return ingest(actor, events); };
    const request = codex.request.bind(codex);
    codex.request = async (method, params) => {
      if (method !== 'thread/read' || params.threadId !== codex.thread(worker).id) return request(method, params);
      running++; most = Math.max(most, running);
      try { await new Promise(resolve => setTimeout(resolve, 150)); return await request(method, params); } finally { running--; }
    };
    await machine.command(stopOf(machine, worker, 'stop-worker'));
    await until(() => board.db.prepare('SELECT acknowledged FROM cloud_lite_commands WHERE id=?').get('stop-worker').acknowledged, 'the acknowledged stop');
    assert.ok(lost >= 2); assert.equal(machine.native(worker).operatorStopReceipt.commandId, 'stop-worker');
    assert.equal(most, 1, 'never two stops of one agent at the same time');
    await mail(machine, 'while-stopped'); await rounds();
    assert.equal(codex.starts(worker).length, 1, 'a stopped agent is not woken');
  } finally { await machine.stop(); }
});

test('a run that survived the restart is known again: it takes messages and can be stopped, and it holds up nobody else', async () => {
  // The runtime forgot the running turn. A message then tried to start a second one, and that error ended the round for every other agent.
  const run = cloudMachine(fresh(), { supervision: 'operator' });
  const first = await run.start();
  await first.command({ id: 'begin', recipient: lead, action: 'message', message: 'Begin' });
  await until(() => first.native(lead)?.turnStatus === 'inProgress', 'the running turn');
  const turnId = first.native(lead).turnId, interrupt = first.codex.request.bind(first.codex);
  first.codex.request = async (method, params) => method === 'turn/interrupt' ? {} : interrupt(method, params);
  await first.stop();
  const machine = await run.start(), { codex } = machine;
  try {
    await machine.command({ id: 'more', recipient: lead, action: 'message', message: 'More' });
    await until(() => codex.log.some(entry => entry.agent === lead && entry.event === 'steer'), 'the message in the running turn');
    assert.equal(codex.starts(lead).length, 0);
    await machine.command(stopOf(machine, lead, 'stop-lead'));
    await until(() => machine.native(lead).operatorStopReceipt?.commandId === 'stop-lead', 'the stop receipt');
    assert.deepEqual([machine.native(lead).turnId, machine.native(lead).turnStatus], [turnId, 'interrupted']);
    // One agent whose command keeps failing does not keep the next agent from its own.
    const request = codex.request.bind(codex);
    codex.request = async (method, params) => { if (method.startsWith('turn/') && params.threadId === codex.thread(lead).id) throw new Error('broken'); return request(method, params); };
    await machine.command({ id: 'lead-broken', recipient: lead, action: 'message', message: 'Again' });
    await machine.command({ id: 'worker-begins', recipient: worker, action: 'message', message: 'Begin' });
    await until(() => codex.starts(worker).length === 1, 'the other agent\'s turn');
    assert.equal(machine.board.db.prepare('SELECT acknowledged FROM cloud_lite_commands WHERE id=?').get('lead-broken').acknowledged, null, 'the failing command stays for a later try');
  } finally { await machine.stop(); }
});

test('a run that ended while the machine was down leaves no running turn behind', async () => {
  const run = cloudMachine(fresh(), { supervision: 'operator' });
  const first = await run.start();
  await first.command({ id: 'begin', recipient: lead, action: 'message', message: 'Begin' });
  await until(() => first.native(lead)?.turnStatus === 'inProgress', 'the running turn');
  const request = first.codex.request.bind(first.codex);
  first.codex.request = async (method, params) => method === 'turn/interrupt' ? {} : request(method, params);
  await first.stop();
  Object.assign(first.codex.thread(lead), { active: null }); first.codex.thread(lead).turns.at(-1).status = 'completed';
  const machine = await run.start();
  try {
    await ended(machine, lead);
    await machine.command({ id: 'more', recipient: lead, action: 'message', message: 'More' });
    await until(() => machine.codex.starts(lead).length === 1, 'a new turn for the message');
  } finally { await machine.stop(); }
  // What the thread says about its last turn decides; the board's view only fills in when there is none.
  const threadId = randomUUID(), turnId = randomUUID(), known = { threadId, turnId, turnStatus: 'inProgress' };
  assert.equal(adoptedNativeTurn(known, threadId, { status: { type: 'idle' } }), null);
  assert.deepEqual(adoptedNativeTurn(known, threadId, { status: { type: 'active' }, turns: [{ id: turnId, status: 'completed' }] }), { id: turnId, status: 'completed' });
  assert.deepEqual(adoptedNativeTurn(known, threadId, { status: { type: 'active' } }), { id: turnId, status: 'inProgress' });
  assert.equal(adoptedNativeTurn({ ...known, turnStatus: 'completed' }, threadId, { status: { type: 'active' } }), null);
  assert.equal(adoptedNativeTurn({ ...known, threadId: randomUUID() }, threadId, { status: { type: 'active' } }), null);
});

test('the repository key is kept outside the folder that evidence collects, and an old copy there is removed', async () => {
  const data = fresh(), key = '-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n-----END OPENSSH PRIVATE KEY-----';
  mkdirSync(join(data, 'factory')); writeFileSync(join(data, 'factory', 'deploy_key'), key);
  const machine = await cloudMachine(data, {}, { deployKey: key }).start();
  try {
    assert.equal(existsSync(join(data, 'factory', 'deploy_key')), false);
    const file = join(data, 'factory-private', 'deploy_key');
    assert.equal(readFileSync(file, 'utf8'), key + '\n');
    if (process.platform !== 'win32') { assert.equal(statSync(file).mode & 0o777, 0o600); assert.equal(statSync(join(data, 'factory-private')).mode & 0o777, 0o700); }
  } finally { await machine.stop(); }
});

test('continuous evidence leaves the repository key out, and a collection that began before that still resumes', async t => {
  // The key was uploaded with the runtime folder. The collector also refuses a changed list of exclusions on a restart.
  const data = fresh(), token = secret(), run = { runId: 'evidence-run', machineId: 'm0' };
  const archive = await startEvidenceServer({ directory: join(data, 'archive'), tokens: [{ token, ...run }] }); t.after(() => archive.close());
  const at = path => `${data.replaceAll('\\', '/')}/${path}`, directory = at('factory-evidence');
  for (const path of ['factory', 'worktrees', 'codex/sessions', 'results', 'factory-evidence/board']) mkdirSync(at(path), { recursive: true });
  writeFileSync(at('factory/m0-a0.jsonl'), '{}\n');
  // The collection as the previous version set it up.
  await new ContinuousEvidenceCollector({ directory, ...run, client: createEvidenceClient({ url: archive.url, token }), roots: [
    { name: 'workspaces', path: at('worktrees'), exclude: ['node_modules', '.git', '.next', '.cache', '.npm', '__pycache__'] }, { name: 'sessions', path: at('codex/sessions') }, { name: 'results', path: at('results') },
    { name: 'runtime', path: at('factory'), exclude: ['control.sqlite', 'control.sqlite-wal', 'control.sqlite-shm'] }, { name: 'board', path: resolve(directory, 'board') }] }).checkpoint();
  writeFileSync(at('factory/deploy_key'), 'PRIVATE KEY');
  const child = fork(new URL('../src/cloud-lite/evidence-worker.mjs', import.meta.url), [], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env: { ...process.env, FACTORY_TEST_DATA: data },
    execArgv: ['--import', new URL('./support/cloud-machine.mjs', import.meta.url).href] });
  const gone = once(child, 'exit');
  try {
    await new Promise((accept, reject) => {
      child.on('message', message => message.type === 'evidence.acknowledged' ? accept() : message.type === 'evidence.pending' && reject(new Error(message.error)));
      child.once('exit', code => reject(new Error(`The evidence process ended (${code}).`)));
      child.send({ action: 'start', ...run, url: archive.url, token, intervalMs: 60000, sessions: [] });
    });
  } finally { child.kill(); await gone; }
  const { receipt } = JSON.parse(readFileSync(join(directory, 'state.json'), 'utf8'));
  assert.equal(receipt.checkpoint.sequence, 2);
  const manifest = archive.stores.get(run.runId).getJSON(receipt.checkpoint.roots.find(root => root.name === 'runtime').ref);
  assert.deepEqual(manifest.files.map(file => file.path), ['m0-a0.jsonl']);
});
