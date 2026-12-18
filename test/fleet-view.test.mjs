import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readFleetView, createFleetPresentationServer, runOperatorCli } from '../src/fleet-operator/index.mjs';
import { tempDir } from './support/temp-dir.mjs';

const TOKEN = 'fleetview0123456789abcdefABCDEF_-fleetview';
const NOW = Date.parse('2026-12-14T07:30:00.000Z');

const agent = (id, machine, role, native) => ({ id, machine, role, session: `s-${id}`, status: `notes of ${id}`, updated: NOW - 60_000, nativeRuntime: native });
const task = (taskId, status, assignee, reviewerId, extra = {}) => ({ taskId, problem: `Fix ${taskId}\nmore detail`, assignee, reviewerId, status, ...extra });
const messageLine = (seq, source, recipient, text, extra = {}) => JSON.stringify({ seq, source, kind: 'item/completed', observed: NOW - 1000 * (100 - seq),
  body: { item: { type: 'mcpToolCall', tool: 'factory_message', status: 'completed', arguments: { recipient, messageId: `msg-${seq}`, message: { text } }, ...extra } } }) + '\n';

/** A fleet folder as a cloud-lite fleet and its operator leave it: journal, last board observation, trace, status, feed. */
function fleetFolder({ runId = 'velita-swarm-3', machines = ['started', 'stopped'], statusAt = NOW - 30_000, feed = true } = {}) {
  const directory = tempDir('factory-fleet-view-');
  writeFileSync(join(directory, 'fleet.json'), JSON.stringify({ status: 'provisioned', plan: { runId, app: 'gs-velita-swarm', machines: 2, agentsPerMachine: 3,
    model: 'qwen4', reasoningEffort: 'xhigh', goal: 'Fix the Velita issues', modelProvider: { baseUrls: ['https://secret-endpoint.example/v1'], envKey: 'KEY' } },
  machines: machines.map((_, index) => ({ id: `id${index}`, name: `factory-${runId}-m${index}` })) }));
  writeFileSync(join(directory, 'observation.json'), JSON.stringify({ runId, observation: {
    plan: {}, claims: [],
    agents: [
      agent('m0-a0', 'm0', 'orchestrator', { turnStatus: 'inProgress', updated: NOW - 5000 }),
      agent('m0-a1', 'm0', 'subagent', { turnStatus: 'completed', updated: NOW - 5000 }),
      agent('m0-a2', 'm0', 'subagent', { turnStatus: 'completed', broken: { reason: 'The model refused this thread.' } }),
      agent('m1-a0', 'm1', 'orchestrator', { turnStatus: 'inProgress' }),
      agent('m1-a1', 'm1', 'subagent', null),
    ],
    workflows: [
      task('velita-1', 'running', 'm0-a1', 'm0-a2', { lease: { owner: 'm0-a1' }, checklist: { summary: '2 of 5 done', done: 2, total: 5, updatedAt: NOW - 9000 } }),
      task('velita-2', 'review', 'm0-a0', 'm0-a2', { candidate: { round: 2, submittedAt: NOW - 8000 } }),
      task('velita-3', 'paused', 'm1-a1', 'm0-a2'),
      task('velita-4', 'accepted', 'm1-a1', 'm0-a2', { checklist: { summary: '3 of 3 done', done: 3, total: 3, updatedAt: NOW - 7000 } }),
      task('velita-5', 'accepted', 'm1-a1', 'm0-a2', { checklist: { summary: '1 of 1 done', done: 1, total: 1, updatedAt: NOW - 1000 } }),
    ],
  } }));
  mkdirSync(join(directory, 'operator'));
  writeFileSync(join(directory, 'operator', 'status.json'), JSON.stringify({ at: new Date(statusAt).toISOString(), operator: { intervalMs: 60_000, running: true },
    machines: machines.map((state, index) => ({ name: `m${index}`, id: `id${index}`, state, bundle: 'current', restarts: index, agents: 3, failing: null, parked: null })),
    agents: { observedAt: new Date(NOW - 60_000).toISOString() }, intake: { paused: false, queue: 2, active: 1, byStatus: { merged: 4 } }, problems: [] }));
  if (feed) writeFileSync(join(directory, 'operator', 'feed.jsonl'), [{ at: '2026-12-14T07:00:00.000Z', type: 'machine.restarted', text: 'Started m1 again.' }]
    .map(line => JSON.stringify(line)).join('\n') + '\n');
  writeFileSync(join(directory, 'traces.jsonl'), 'cut line from before the tail\n'
    + JSON.stringify({ seq: 1, source: 'm0-a1', kind: 'item/completed', body: { item: { type: 'reasoning' } } }) + '\n'
    + messageLine(2, 'm0-a1', 'm0-a0', 'velita-1: tests pass, handing in')
    + messageLine(3, 'm0-a2', 'm0-a1', 'refused', { status: 'failed', error: { message: 'scope' } })
    + messageLine(4, 'm0-a0', 'm0-a2', 'please review velita-2'));
  return directory;
}

test('a fleet folder becomes a team view: members, four columns, messages and the operator feed', () => {
  const directory = fleetFolder();
  const view = readFleetView(directory, { fleetId: 'velita-a', now: NOW });
  assert.equal(view.state, 'working');
  assert.equal(view.fleet.app, 'gs-velita-swarm');
  assert.equal(JSON.stringify(view).includes('secret-endpoint'), false, 'model endpoints and keys stay out');
  assert.deepEqual(view.board.counts, { todo: 1, doing: 1, review: 1, done: 2 });
  assert.deepEqual(view.board.tasks.map(item => item.taskId), ['velita-1', 'velita-2', 'velita-3', 'velita-5', 'velita-4'], 'open tasks, then the latest accepted');
  assert.equal(view.board.tasks[0].title, 'Fix velita-1');
  assert.equal(view.board.tasks[0].checklist, '2 of 5 done');
  assert.equal(view.board.tasks[1].round, 2);
  const members = Object.fromEntries(view.members.map(member => [member.name, member]));
  assert.deepEqual([members['m0-a0'].role, members['m0-a1'].role, members['m0-a2'].role], ['lead', 'builder', 'reviewer']);
  assert.equal(members['m0-a0'].state, 'working');
  assert.equal(members['m0-a1'].state, 'waiting');
  assert.equal(members['m0-a1'].task, 'velita-1');
  assert.equal(members['m0-a2'].state, 'broken');
  assert.equal(members['m0-a2'].task, 'velita-2', 'a reviewer works on what waits for its review');
  assert.equal(members['m1-a0'].state, 'asleep', 'a stopped machine sleeps, whatever the board said last');
  assert.equal(view.working, 1);
  assert.deepEqual(view.messages.map(message => [message.from, message.to, message.text]),
    [['m0-a1', 'm0-a0', 'velita-1: tests pass, handing in'], ['m0-a0', 'm0-a2', 'please review velita-2']], 'only messages that were delivered');
  assert.deepEqual(view.feed.map(line => line.text), ['Started m1 again.']);
  assert.deepEqual(view.intake, { queue: 2, active: 1, paused: false, byStatus: { merged: 4 } });
  assert.equal(view.machines[1].restarts, 1);
});

test('a fleet at rest says so, and one whose operator stopped reporting says that', () => {
  const resting = readFleetView(fleetFolder({ machines: ['stopped', 'stopped'] }), { fleetId: 'velita-a', now: NOW });
  assert.equal(resting.state, 'resting');
  assert.ok(resting.members.every(member => member.state === 'asleep'));
  assert.equal(resting.board.total, 5, 'the board is shown as it was last seen');
  assert.equal(resting.boardSeenAt, new Date(NOW - 60_000).toISOString());
  const silent = readFleetView(fleetFolder({ statusAt: NOW - 30 * 60_000 }), { fleetId: 'velita-a', now: NOW });
  assert.equal(silent.state, 'not-reporting');
  assert.equal(silent.operator.reporting, false);
  // An observation of an earlier run of the same app is not this fleet's board.
  const other = fleetFolder({ runId: 'velita-swarm-4' });
  writeFileSync(join(other, 'observation.json'), JSON.stringify({ runId: 'velita-swarm-3', observation: { agents: [agent('m0-a0', 'm0', 'orchestrator', null)], workflows: [] } }));
  assert.equal(readFleetView(other, { fleetId: 'b', now: NOW }).members.length, 0);
  assert.throws(() => readFleetView(tempDir('factory-fleet-view-empty-'), { fleetId: 'x' }), /fleet journal/);
});

test('new messages are read from what the trace gained since the last look', () => {
  const directory = fleetFolder();
  assert.equal(readFleetView(directory, { fleetId: 'a', now: NOW }).messages.length, 2);
  appendFileSync(join(directory, 'traces.jsonl'), messageLine(5, 'm1-a0', 'm0-a0', 'm1 is idle'));
  // A line still being written is not read until it ends.
  appendFileSync(join(directory, 'traces.jsonl'), messageLine(6, 'm1-a1', 'm1-a0', 'half').slice(0, 40));
  assert.deepEqual(readFleetView(directory, { fleetId: 'a', now: NOW }).messages.map(message => message.text),
    ['velita-1: tests pass, handing in', 'please review velita-2', 'm1 is idle']);
  appendFileSync(join(directory, 'traces.jsonl'), messageLine(6, 'm1-a1', 'm1-a0', 'half').slice(40));
  assert.equal(readFleetView(directory, { fleetId: 'a', now: NOW }).messages.at(-1).text, 'half');
  // Only the tail of a big trace is read.
  const small = readFleetView(fleetFolder(), { fleetId: 'a', now: NOW, traceTailBytes: 300 });
  assert.deepEqual(small.messages.map(message => message.text), ['please review velita-2']);
});

test('the fleet view server: several fleets, bearer only, read-only, a broken fleet listed as unavailable', async t => {
  const a = fleetFolder(), b = fleetFolder({ machines: ['stopped', 'stopped'], feed: false });
  const broken = tempDir('factory-fleet-view-broken-');
  const server = createFleetPresentationServer({ token: TOKEN, clock: () => NOW,
    fleets: [{ id: 'velita-a', directory: a }, { id: 'velita-b', directory: b }, { id: 'gone', directory: broken }] });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (path, token = TOKEN, init = {}) => fetch(base + path, { ...init, headers: token ? { Authorization: `Bearer ${token}` } : {} });
  assert.equal((await get('/v1/fleets', null)).status, 401);
  assert.equal((await get('/v1/fleets', 'x'.repeat(40))).status, 401);
  assert.equal((await get('/v1/fleets', TOKEN, { method: 'POST' })).status, 405);
  assert.equal((await get('/v1/fleets?x=1')).status, 400);
  assert.equal((await get('/v1/fleets/nope')).status, 404);
  const all = await (await get('/v1/fleets')).json();
  assert.equal(all.scope, 'cloud-lite-fleets');
  assert.deepEqual(all.capabilities, { fleets: true, commands: false });
  assert.deepEqual(all.fleets.map(fleet => [fleet.fleetId, fleet.state]), [['velita-a', 'working'], ['velita-b', 'resting'], ['gone', 'unavailable']]);
  assert.equal(JSON.stringify(all).includes(TOKEN), false);
  const one = await (await get('/v1/fleets/velita-b')).json();
  assert.equal(one.fleet.fleetId, 'velita-b');
  assert.deepEqual(one.fleet.feed, []);
  assert.throws(() => createFleetPresentationServer({ token: TOKEN, fleets: [{ id: 'a', directory: a }, { id: 'a', directory: b }] }), /unique/);
  assert.throws(() => createFleetPresentationServer({ token: 'short', fleets: [{ id: 'a', directory: a }] }));
});

test('factory operator view prints the view; present refuses a folder without a fleet', async () => {
  const directory = fleetFolder();
  let out = '', err = '';
  const io = { out: { write: text => { out += text; } }, err: { write: text => { err += text; } } };
  assert.equal(await runOperatorCli(['view', directory, '--id', 'velita-a'], io), 0);
  assert.equal(JSON.parse(out).fleetId, 'velita-a');
  assert.equal(await runOperatorCli(['present', '--fleet', `a=${tempDir('factory-fleet-view-none-')}`], io), 1);
  assert.match(err, /No fleet\.json/);
  const controller = new AbortController();
  out = '';
  process.env.FACTORY_VIEWER_TOKEN = TOKEN;
  const running = runOperatorCli(['present', '--fleet', `velita-a=${directory}`, '--port', '0'], { ...io, signal: controller.signal });
  for (let i = 0; i < 50 && !out; i++) await new Promise(resolve => setTimeout(resolve, 20));
  controller.abort();
  assert.equal(await running, 0);
  assert.deepEqual(JSON.parse(out).fleets, ['velita-a']);
});

test('a paused fleet shows as paused with its reason; controls say what can change now and why not (#159, #160)', () => {
  const directory = fleetFolder({ machines: ['stopped', 'stopped'] });
  const file = join(directory, 'operator', 'status.json');
  const base = JSON.parse(readFileSync(file, 'utf8'));
  const write = extra => writeFileSync(file, JSON.stringify({ ...base, ...extra }));
  write({ paused: { since: '2026-12-14T07:02:00.000Z', why: 'RunPod credit is used up', by: 'money guard', stopped: true, resuming: false },
    intake: { ...base.intake, label: 'swarm', pieces: [{ taskId: 'velita-1', issue: 41, status: 'working', team: 0 }, { taskId: 'velita-3', issue: 43, status: 'handed-back', team: 1 }] },
    priority: [43] });
  let view = readFleetView(directory, { fleetId: 'velita-a', now: NOW });
  assert.equal(view.state, 'paused');
  assert.deepEqual(view.paused, { since: '2026-12-14T07:02:00.000Z', why: 'RunPod credit is used up', by: 'money guard', stopped: true, resuming: false });
  assert.equal(view.controls.resume.available, true);
  assert.match(view.controls.pause.why, /Already paused .* RunPod credit/);
  assert.match(view.controls.resize.why, /paused: resume it first/);
  assert.deepEqual(view.controls['cancel-task'].taskIds, ['velita-1']);
  assert.deepEqual(view.controls['retry-task'].taskIds, ['velita-1', 'velita-3']);
  assert.deepEqual(view.controls['set-priority'].issues, [43]);
  assert.equal(view.controls.addWork.label, 'swarm');
  assert.deepEqual([view.board.tasks[0].issue, view.board.tasks[0].piece], [41, 'working']);
  assert.equal(view.controls.clear.available, false);
  // An operator that stopped writing is "not reporting", paused or not.
  write({ at: new Date(NOW - 30 * 60_000).toISOString(), paused: { since: 'x', why: 'y', stopped: true } });
  view = readFleetView(directory, { fleetId: 'velita-a', now: NOW });
  assert.equal(view.state, 'not-reporting');
  assert.match(view.controls.resume.why ?? '', /not reporting/);
  // Running: a job in progress holds back the next rollout or resize, with the reason.
  write({ job: { kind: 'rollout', status: 'running' }, machines: [{ name: 'm0', state: 'started' }, { name: 'm1', state: 'stopped', failing: { reason: 'x' } }] });
  view = readFleetView(directory, { fleetId: 'velita-a', now: NOW });
  assert.equal(view.state, 'working');
  assert.deepEqual([view.controls.rollout.available, view.controls.rollout.why], [false, 'A rollout is running; a change filed now runs after it.']);
  assert.deepEqual(view.controls.clear, { available: true, machines: ['m1'] });
  assert.equal(view.controls.resume.available, false);
  assert.equal(view.controls['pause-intake'].available, true);
});

test('the place in a long trace is counted in bytes: after text with umlauts the newest messages are still the last ones', () => {
  const directory = fleetFolder(), file = join(directory, 'traces.jsonl');
  const line = number => messageLine(number, 'm0-a1', 'm0-a0', 'Nr. ' + number + ' ' + '\u00f6'.repeat(200));
  writeFileSync(file, Array.from({ length: 1500 }, (_, index) => line(index + 1)).join(''));
  const last = () => readFleetView(directory, { fleetId: 'a', now: NOW }).messages.slice(-2).map(message => message.text.split(' ')[1]);
  assert.deepEqual(last(), ['1499', '1500']);
  appendFileSync(file, line(1501));
  assert.deepEqual(last(), ['1500', '1501']);
});
