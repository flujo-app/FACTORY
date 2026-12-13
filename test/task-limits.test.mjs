import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Factory, FactoryTeam, FactoryWorkflow, LocalWorkers } from '../src/public-sdk.mjs';
import { captureWorkspace } from '../src/workflows/index.mjs';
import { taskLimits, minutesInWords } from '../src/workflows/limits.mjs';
import { CloudLiteBoard } from '../src/cloud-lite/board.mjs';
import { startCloudLiteCoordinator } from '../src/cloud-lite/server.mjs';
import { validateCloudLitePlan, agentInventory } from '../src/cloud-lite/protocol.mjs';
import { tempDir } from './support/temp-dir.mjs';

const MINUTE = 60000;
const policy = { mode: 'review-only', reason: 'The reviewer reads it.' };
const fake = fileURLToPath(new URL('./fixtures/fake-worker.mjs', import.meta.url));
const sleep = ms => new Promise(done => setTimeout(done, ms));
const AGENTS = [{ id: 'lead', role: 'coordinator' }, { id: 'b1', parentId: 'lead' }, { id: 'b2', parentId: 'lead' }, { id: 'rev', role: 'verifier', parentId: 'lead' },
  { id: 'lead2', role: 'coordinator' }, { id: 'w1', parentId: 'lead2' }, { id: 'rev2', role: 'verifier', parentId: 'lead2' }];

/** Two teams (lead with b1, b2 and rev; lead2 with w1 and rev2) on a board whose clock the test moves. */
function board(prefix) {
  const dir = tempDir(prefix), database = join(dir, 'team.sqlite');
  new Factory(database).createSwarm({ mission: 'Write a small guide', agents: AGENTS });
  let now = Date.now();
  const workflow = new FactoryWorkflow(database, { clock: () => now });
  const task = (taskId, assignee, extra = {}) => workflow.createTask({ taskId, assignee, reviewerId: assignee === 'w1' || assignee === 'lead2' ? 'rev2' : 'rev',
    problem: `Write ${taskId}`, acceptance: `${taskId} reads well`, verificationPolicy: policy, ...extra });
  let hands = 0;
  const handIn = (taskId, actor, submissionId, resolvedFindings) => {
    const work = join(dir, `work-${++hands}`);
    mkdirSync(work);
    writeFileSync(join(work, 'page.md'), `# ${submissionId}\n`);
    const frozen = captureWorkspace(workflow.artifacts, work, { paths: ['page.md'] });
    return workflow.submit(taskId, actor, { submissionId, source: frozen.source, artifacts: frozen.artifacts, summary: `${taskId} as written.`, resolvedFindings });
  };
  return { dir, database, workflow, task, handIn, now: () => now, later: minutes => { now += minutes * MINUTE; return now; } };
}
const moved = released => released.map(release => [release.taskId, release.rule, release.from, release.to]);

test('a task past its time limit goes to its lead, who can finish it; the old owner is told why; tasks without limits stay exactly as they were', t => {
  const f = board('factory-limits-time-'), w = f.workflow;
  t.after(() => w.close());
  f.task('plain', 'b2');
  const plain = w.getTask('plain');
  const input = { maxTaskMinutes: 180 };
  f.task('intro', 'b1', input);
  assert.deepEqual(w.getTask('intro').limitState, { since: f.now(), idleTurns: 0, dueAt: f.now() + 180 * MINUTE });
  w.claim('intro', 'b1');
  f.later(179);
  assert.deepEqual(w.enforceLimits(), { released: [] });
  f.later(1);
  const { released } = w.enforceLimits();
  assert.deepEqual(moved(released), [['intro', 'time-limit', 'b1', 'lead']]);
  assert.equal(released[0].reason, 'no accepted hand-in 3 hours after it was given to b1');
  const task = w.getTask('intro');
  assert.equal(task.assignee, 'lead');
  assert.equal(task.reviewerId, 'rev', "the lead's team reviews it");
  assert.deepEqual(task.releases.map(release => release.to), ['lead']);
  assert.deepEqual(w.nextActions('b1'), []);
  assert.deepEqual(w.nextActions('lead').map(action => [action.taskId, action.action]), [['intro', 'continue']]);
  assert.throws(() => f.handIn('intro', 'b1', 'intro-b1'), /^Error: intro was taken from you: no accepted hand-in 3 hours after it was given to b1\. It belongs to lead now\.$/);
  assert.throws(() => w.claim('intro', 'b1'), /intro was taken from you/);
  const events = w.events({ limit: 100, taskId: 'intro' }).events;
  assert.deepEqual(events.filter(event => event.type === 'task_released').map(event => [event.actor, event.body.rule, event.body.to]), [['b1', 'time-limit', 'lead']]);
  assert.ok(events.some(event => event.type === 'assignment_available' && event.actor === 'lead' && event.body.releasedFrom === 'b1'), 'the lead is woken');

  w.claim('intro', 'lead');
  f.handIn('intro', 'lead', 'intro-v1');
  w.review('intro-v1', 'rev', { accepted: true, rationale: 'Reads well.' });
  assert.equal(w.getTask('intro').status, 'accepted');
  f.later(10000);
  assert.deepEqual(w.enforceLimits().released, [], 'accepted work is never released');
  assert.equal(w.createTask({ taskId: 'intro', assignee: 'b1', reviewerId: 'rev', problem: 'Write intro', acceptance: 'intro reads well', verificationPolicy: policy, ...input }).taskId, 'intro',
    'retrying the original assignment finds the same task');
  assert.deepEqual(w.getTask('plain'), plain, 'a task without limits is untouched');
  assert.ok(!('limitState' in plain) && !('releases' in plain));
  assert.equal(minutesInWords(90), '90 minutes');
  assert.equal(minutesInWords(2880), '2 days');
});

test('the clock waits for dependencies and pauses, a hand-in under review is kept, and a rejection after the limit releases the task', t => {
  const f = board('factory-limits-clock-'), w = f.workflow;
  t.after(() => w.close());
  f.task('outline', 'b2');
  f.task('body', 'b1', { dependencies: ['outline'], maxTaskMinutes: 60 });
  f.later(120);
  assert.deepEqual(w.enforceLimits().released, [], 'waiting for a dependency does not count');
  w.claim('outline', 'b2');
  f.handIn('outline', 'b2', 'outline-v1');
  w.review('outline-v1', 'rev', { accepted: true, rationale: 'Clear.' });
  assert.equal(w.getTask('body').limitState.since, f.now(), 'the clock starts once the task can begin');
  f.later(59);
  assert.deepEqual(w.enforceLimits().released, []);
  w.pauseTask('body', true);
  f.later(500);
  assert.deepEqual(w.enforceLimits().released, [], 'a paused task is not released');
  w.pauseTask('body', false);
  assert.equal(w.getTask('body').limitState.since, f.now(), 'a resumed task gets its time afresh');
  w.claim('body', 'b1');
  f.handIn('body', 'b1', 'body-v1');
  f.later(61);
  assert.deepEqual(w.enforceLimits().released, [], 'a hand-in waiting for its review is never released');
  w.review('body-v1', 'rev', { accepted: false, rationale: 'Too short.', findings: [{ id: 'length', requirement: 'reads well', description: 'Too short.' }] });
  assert.equal(w.getTask('body').status, 'revision_required');
  assert.deepEqual(moved(w.enforceLimits().released), [['body', 'time-limit', 'b1', 'lead']]);
  assert.throws(() => w.revise('body', 'b1'), /body was taken from you/);
  w.revise('body', 'lead');
  w.claim('body', 'lead');
  f.handIn('body', 'lead', 'body-v2', ['length']);
  w.review('body-v2', 'rev', { accepted: true, rationale: 'Long enough now.' });
  assert.equal(w.getTask('body').status, 'accepted');
});

test('releaseTo hands the task to the agents it names in order, each reviewed by its own team, then to the supervisor', t => {
  const f = board('factory-limits-release-'), w = f.workflow;
  t.after(() => w.close());
  f.task('chapter', 'b1', { maxTaskMinutes: 30, releaseTo: ['w1', 'b2'] });
  f.later(30);
  assert.deepEqual(moved(w.enforceLimits().released), [['chapter', 'time-limit', 'b1', 'w1']]);
  assert.equal(w.getTask('chapter').reviewerId, 'rev2', "w1's team reviews w1's work");
  w.claim('chapter', 'w1');
  f.later(30);
  assert.deepEqual(moved(w.enforceLimits().released), [['chapter', 'time-limit', 'w1', 'b2']]);
  assert.equal(w.getTask('chapter').reviewerId, 'rev');
  f.later(30);
  assert.deepEqual(moved(w.enforceLimits().released), [['chapter', 'time-limit', 'b2', 'supervisor']]);
  const stopped = w.getTask('chapter');
  assert.equal(stopped.status, 'paused');
  assert.equal(stopped.assignee, 'b2', 'the supervisor decides; until then the last owner keeps it');
  assert.deepEqual(stopped.releases.map(release => release.to), ['w1', 'b2', 'supervisor']);
  f.later(1000);
  assert.deepEqual(w.enforceLimits().released, []);
  w.pauseTask('chapter', false);
  assert.equal(w.getTask('chapter').limitState.since, f.now());

  // A lead's own task goes to the supervisor: there is no lead above it.
  f.task('guide', 'lead', { maxTaskMinutes: 10 });
  f.later(10);
  assert.deepEqual(moved(w.enforceLimits().released), [['guide', 'time-limit', 'lead', 'supervisor']]);
  f.task('notes', 'b1', { maxTaskMinutes: 10, releaseTo: 'supervisor' });
  f.later(10);
  assert.deepEqual(moved(w.enforceLimits().released), [['notes', 'time-limit', 'b1', 'supervisor']]);

  assert.throws(() => f.task('x1', 'b1', { maxTaskMinutes: 5, releaseTo: ['nobody'] }), /releaseTo names nobody, who is not a ready builder or lead/);
  assert.throws(() => f.task('x2', 'b1', { maxTaskMinutes: 5, releaseTo: ['rev'] }), /releaseTo names rev/);
  assert.throws(() => f.task('x3', 'b1', { releaseTo: 'lead' }), /give maxTaskMinutes or maxIdleTurns too/);
  assert.throws(() => taskLimits({ maxTaskMinutes: 0 }), /maxTaskMinutes is a whole number of minutes from 1 to 43200/);
  assert.throws(() => taskLimits({ maxIdleTurns: 1.5 }), /maxIdleTurns is a whole number of turns/);
  assert.throws(() => taskLimits({ maxIdleTurns: 3, releaseTo: 'elsewhere' }), /releaseTo is 'lead', 'supervisor' or a list/);
  assert.throws(() => taskLimits({ maxIdleTurns: 3, releaseTo: ['w1', 'w1'] }), /different agent ids/);
  assert.deepEqual(taskLimits({ maxTaskMinutes: null, maxIdleTurns: undefined }), {}, 'nothing given, nothing stored');
});

test('the no-progress limit counts turns without a hand-in, a new child task or a further checklist item done', t => {
  const f = board('factory-limits-turns-'), w = f.workflow;
  t.after(() => w.close());
  assert.deepEqual(w.recordTurn('b1', { turnId: 't0' }), { agentId: 'b1', counted: [], released: [] });
  assert.equal(w.db.prepare('SELECT count(*) AS n FROM workflow_turns').get().n, 0, 'a board without limits records nothing');

  f.task('intro', 'b1', { maxIdleTurns: 3, checklist: ['Who', 'What', 'Why'] });
  f.task('side', 'b1');
  assert.deepEqual(w.recordTurn('b1', { turnId: 't1' }).counted, [{ taskId: 'intro', idleTurns: 1 }]);
  assert.equal(w.recordTurn('b1', { turnId: 't1' }).duplicate, true, 'a replayed turn counts once');
  assert.equal(w.getTask('intro').limitState.idleTurns, 1);
  const items = (who, what = 'pending') => [{ content: 'Who', status: who }, { content: 'What', status: what }, { content: 'Why', status: 'pending' }];
  w.reportProgress('intro', 'b1', items('done'));
  assert.equal(w.getTask('intro').limitState.idleTurns, 0, 'an item done starts the count again');
  assert.equal(w.recordTurn('b1', { turnId: 't2' }).progressed, true);
  w.reportProgress('intro', 'b1', items('pending'));
  w.reportProgress('intro', 'b1', items('done'));
  assert.deepEqual(w.recordTurn('b1', { turnId: 't3' }).counted, [{ taskId: 'intro', idleTurns: 1 }], 'ticking the same item off again is no progress');
  assert.deepEqual(w.recordTurn('b1', { turnId: 't4' }).counted, [{ taskId: 'intro', idleTurns: 2 }]);
  w.claim('side', 'b1');
  f.handIn('side', 'b1', 'side-v1');
  assert.equal(w.recordTurn('b1', { turnId: 't5' }).progressed, true, 'a turn spent handing in other work is not idle');
  assert.equal(w.getTask('intro').limitState.idleTurns, 2);
  const last = w.recordTurn('b1', { turnId: 't6' });
  assert.deepEqual(moved(last.released), [['intro', 'no-progress', 'b1', 'lead']]);
  assert.equal(last.released[0].reason, '3 turns of b1 in a row without a hand-in, a new child task or a further checklist item done');
  const intro = w.getTask('intro');
  assert.equal(intro.assignee, 'lead');
  assert.equal(intro.limitState.idleTurns, 0, 'the new owner starts with a clean count');
  assert.equal(intro.checklist.summary, '1 of 3 done', 'the checklist stays with the task');
  assert.deepEqual(w.recordTurn('b1', { turnId: 't7' }).counted, [], 'the old owner no longer counts for it');

  // While the whole factory is paused nobody can make progress: neither turns nor time count against a task.
  f.task('outro', 'b2', { maxIdleTurns: 1, maxTaskMinutes: 5 });
  w.control.pause();
  assert.deepEqual(w.recordTurn('b2', { turnId: 'p1' }).counted, []);
  f.later(10);
  assert.deepEqual(w.enforceLimits().released, []);
  w.control.resume();
  assert.equal(w.getTask('outro').limitState.dueAt, f.now() + 5 * MINUTE, 'the time limit counts from the resume');
  assert.deepEqual(w.enforceLimits().released, []);
  assert.deepEqual(moved(w.recordTurn('b2', { turnId: 'p2' }).released), [['outro', 'no-progress', 'b2', 'lead']]);
});

test('a lead whose job waits for its child tasks is not idle; once it can put them together, its turns count', t => {
  const f = board('factory-limits-parent-'), w = f.workflow;
  t.after(() => w.close());
  f.task('guide', 'lead', { maxIdleTurns: 2 });
  assert.equal(w.recordTurn('lead', { turnId: 'l1' }).counted.length, 1);
  f.task('part', 'b1', { parentTask: 'guide' });
  assert.equal(w.getTask('guide').limitState.idleTurns, 0, 'handing out a child task is progress');
  assert.equal(w.recordTurn('lead', { turnId: 'l2' }).progressed, true);
  for (let turn = 3; turn < 10; turn++) assert.deepEqual(w.recordTurn('lead', { turnId: `l${turn}` }).counted, [], 'waiting for the team is not idleness');
  w.claim('part', 'b1');
  f.handIn('part', 'b1', 'part-v1');
  w.review('part-v1', 'rev', { accepted: true, rationale: 'Good part.' });
  assert.deepEqual(w.nextActions('lead').map(action => action.action), ['integrate']);
  assert.deepEqual(w.recordTurn('lead', { turnId: 'l10' }).counted, [{ taskId: 'guide', idleTurns: 1 }]);
  assert.deepEqual(moved(w.recordTurn('lead', { turnId: 'l11' }).released), [['guide', 'no-progress', 'lead', 'supervisor']]);
  assert.equal(w.getTask('guide').status, 'paused');
});

test('cloud board: finished turns count, a stuck builder\'s task wakes its lead, and the coordinator releases tasks past their time limit by itself', async t => {
  const plan = validateCloudLitePlan({ runId: 'limits-test', app: 'limits-test', goal: 'Write a guide', machines: 2, agentsPerMachine: 4, workflow: 'verified-v1' });
  const credentials = Object.fromEntries(agentInventory(plan).map(agent => [agent.id, `private-token-${agent.id}`]));
  const dir = tempDir('factory-limits-cloud-');
  const board = new CloudLiteBoard(join(dir, 'board.sqlite'), { plan, credentials, operatorToken: 'private-operator-token' });
  t.after(() => board.close());
  const operator = board.authenticate('private-operator-token'), lead = board.authenticate(credentials['m0-a0']), builder = board.authenticate(credentials['m0-a1']);
  const task = { problem: 'Write the guide', acceptance: 'Two sections', verificationPolicy: policy };
  const assigned = board.call(operator, 'factory_assign', { taskId: 'piece', assignee: 'm0-a1', ...task, maxIdleTurns: 2, maxTaskMinutes: 180 });
  assert.equal(assigned.reviewerId, 'm0-a3');
  assert.throws(() => board.call(lead, 'factory_assign', { taskId: 'other', assignee: 'm0-a2', ...task, maxIdleTurns: 2, releaseTo: ['m1-a1'] }), /releaseTo may name only your own team; m1-a1 is not in it/);
  assert.throws(() => board.call(lead, 'factory_assign', { taskId: 'other', assignee: 'm0-a2', ...task, maxIdleTurns: 2, releaseTo: ['m1-a0'] }), /releaseTo may name only your own team/);

  const leadVersion = () => board.db.prepare('SELECT COALESCE(max(seq),0) AS n FROM workflow_events WHERE actor=?').get('m0-a0').n;
  const before = leadVersion();
  const threadId = '01a1390d-1da9-76a1-0a6e-af0c060ec3a4', turn = n => `01a1390e-1da9-76a1-0a6e-af0c060ec3a${n}`;
  board.registerSession('m0-a1', threadId);
  board.trace(builder, [{ seq: 1, kind: 'turn/started', body: { threadId, turn: { id: turn(1) } } }, { seq: 2, kind: 'turn/completed', body: { threadId, turn: { id: turn(1), status: 'completed' } } }]);
  board.trace(builder, [{ seq: 2, kind: 'turn/completed', body: { threadId, turn: { id: turn(1), status: 'completed' } } }]);
  assert.equal(board.workflow.getTask('piece').limitState.idleTurns, 1, 'a resent trace counts once');
  board.trace(builder, [{ seq: 3, kind: 'turn/started', body: { threadId, turn: { id: turn(2) } } }, { seq: 4, kind: 'turn/completed', body: { threadId, turn: { id: turn(2), status: 'interrupted' } } }]);
  const piece = board.snapshot().workflows.find(item => item.taskId === 'piece');
  assert.equal(piece.assignee, 'm0-a0');
  assert.deepEqual(piece.releases.map(release => [release.rule, release.from, release.to]), [['no-progress', 'm0-a1', 'm0-a0']]);
  assert.ok(leadVersion() > before, "the lead's workflow version moves, which wakes it");

  // The coordinator checks time limits on its own, with no call from anyone.
  const coordinator = await startCloudLiteCoordinator({ database: join(dir, 'served.sqlite'), plan, credentials, operatorToken: 'private-operator-token',
    auth: { accessToken: 'test', chatgptAccountId: 'test' }, githubToken: 'test', host: '127.0.0.1', port: 0, limitCheckMs: 20 });
  t.after(() => coordinator.close());
  const served = coordinator.board;
  served.call(served.authenticate('private-operator-token'), 'factory_assign', { taskId: 'slow', assignee: 'm1-a1', ...task, maxTaskMinutes: 180, releaseTo: 'supervisor' });
  await sleep(100);
  assert.equal(served.workflow.getTask('slow').status, 'ready', 'nothing is released before its time');
  served.workflow.clock = () => Date.now() + 181 * MINUTE;
  let slow;
  for (const end = Date.now() + 5000; Date.now() < end; await sleep(20)) if ((slow = served.workflow.getTask('slow')).status === 'paused') break;
  assert.equal(slow.status, 'paused');
  assert.deepEqual(slow.releases.map(release => [release.rule, release.to]), [['time-limit', 'supervisor']]);
});

test('a team in your own app: recordTurn, enforceLimits and a waiting lead woken by a released task', async t => {
  const dir = tempDir('factory-limits-team-'), database = join(dir, 'team.sqlite');
  const team = new FactoryTeam(database);
  t.after(() => team.close());
  team.create({ mission: 'Write a small guide', agents: AGENTS });
  const root = team.supervisor(), lead = team.member('lead'), b1 = team.member('b1');
  const schema = lead.tools.find(tool => tool.name === 'factory_assign').inputSchema.properties;
  assert.deepEqual([schema.maxTaskMinutes.type, schema.maxIdleTurns.type, schema.releaseTo.anyOf.length], ['integer', 'integer', 2]);
  await root.call('factory_assign', { taskId: 'guide', assignee: 'lead', problem: 'Write the guide', acceptance: 'Two sections', verificationPolicy: policy });
  await lead.call('factory_assign', { taskId: 'intro', assignee: 'b1', parentTask: 'guide', problem: 'Write the introduction', acceptance: 'Who and why', verificationPolicy: policy, maxIdleTurns: 1 });
  await assert.rejects(lead.call('factory_assign', { taskId: 'end', assignee: 'b2', parentTask: 'guide', problem: 'Write the end', acceptance: 'Short', verificationPolicy: policy, maxIdleTurns: 1, releaseTo: ['w1'] }),
    /releaseTo may name only your own team; w1 is not in it/);
  const waiting = lead.waitForWork({ nudgeMs: 60000 });
  assert.deepEqual(b1.recordTurn({ turnId: 'b1-1' }).released.map(release => [release.taskId, release.to]), [['intro', 'lead']]);
  const woken = await waiting;
  assert.equal(woken.reason, 'work');
  assert.deepEqual(woken.actions.map(action => [action.taskId, action.action]), [['intro', 'claim']]);

  await lead.call('factory_assign', { taskId: 'end', assignee: 'b2', parentTask: 'guide', problem: 'Write the end', acceptance: 'Short', verificationPolicy: policy, maxTaskMinutes: 5 });
  assert.deepEqual(team.enforceLimits().released, []);
  assert.deepEqual(team.enforceLimits({ now: Date.now() + 6 * MINUTE }).released.map(release => [release.taskId, release.rule, release.to]), [['end', 'time-limit', 'lead']]);
  const status = await root.call('factory_workflow', { action: 'get', taskId: 'end' });
  assert.equal(status.assignee, 'lead');
});

test('a local worker that does nothing loses its task to its lead after its idle turns', async t => {
  const dir = tempDir('factory-limits-worker-'), database = join(dir, 'team.sqlite');
  const team = new FactoryTeam(database);
  t.after(() => team.close());
  team.create({ mission: 'Write a small guide', agents: AGENTS });
  await team.supervisor().call('factory_assign', { taskId: 'guide', assignee: 'lead', problem: 'Write the guide', acceptance: 'Two sections', verificationPolicy: policy });
  await team.member('lead').call('factory_assign', { taskId: 'intro', assignee: 'b1', parentTask: 'guide', problem: 'Write the introduction', acceptance: 'Who and why',
    verificationPolicy: policy, maxIdleTurns: 2 });
  const env = { ...process.env, FAKE_WORKER_OUT: join(dir, 'fake-worker.json') };
  delete env.CLAUDECODE;
  const workers = new LocalWorkers(database, { env, program: spec => ({ command: process.execPath, args: [fake, ...spec.args] }) });
  t.after(() => workers.stop('b1').catch(() => {}));
  const cwd = join(dir, 'b1-work');
  mkdirSync(cwd);
  await workers.start({ agentId: 'b1', cwd, pollMs: 100, maxTurns: 10, nudgeMs: 200, herdr: false });
  let intro;
  for (const end = Date.now() + 60000; Date.now() < end; await sleep(100)) {
    intro = (await team.supervisor().call('factory_workflow', { action: 'get', taskId: 'intro' }));
    if (intro.assignee === 'lead') break;
  }
  assert.equal(intro.assignee, 'lead', JSON.stringify(workers.list({ agentId: 'b1', lines: 5 })));
  assert.deepEqual(intro.releases.map(release => [release.rule, release.from, release.to]), [['no-progress', 'b1', 'lead']]);
});
