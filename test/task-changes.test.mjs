// factory_change_task: a task that is already given out gets a new text, other tests, another owner, or is taken back. What
// was there before stays readable, everyone it concerns is told, and a hand-in counts only for the text it was made for.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Factory, FactoryTeam, FactoryWorkflow } from '../src/public-sdk.mjs';
import { captureWorkspace, contentDigest } from '../src/workflows/index.mjs';
import { callWorkflowTool, workflowTools } from '../src/workflows/tools.mjs';
import { latestChanges, changeInput } from '../src/workflows/changes.mjs';
import { readTeamInbox } from '../src/team-messages.mjs';
import { memberBoard } from '../src/member-board.mjs';
import { CloudLiteBoard } from '../src/cloud-lite/board.mjs';
import { validateCloudLitePlan, agentInventory } from '../src/cloud-lite/protocol.mjs';
import { boardStuck } from '../src/issue-intake/rules.mjs';
import { tempDir } from './support/temp-dir.mjs';

const MINUTE = 60000;
const policy = { mode: 'review-only', reason: 'The reviewer reads it.' };
const AGENTS = [{ id: 'lead', role: 'coordinator' }, { id: 'b1', parentId: 'lead' }, { id: 'b2', parentId: 'lead' }, { id: 'rev', role: 'verifier', parentId: 'lead' },
  { id: 'lead2', role: 'coordinator' }, { id: 'w1', parentId: 'lead2' }, { id: 'rev2', role: 'verifier', parentId: 'lead2' }];

/** Two teams (lead with b1, b2 and rev; lead2 with w1 and rev2) on a board whose clock the test moves. The lead's job is `guide`. */
function board(prefix) {
  const dir = tempDir(prefix), database = join(dir, 'team.sqlite');
  new Factory(database).createSwarm({ mission: 'Write a small guide', agents: AGENTS });
  let now = Date.now(), hands = 0;
  const w = new FactoryWorkflow(database, { clock: () => now });
  const input = (taskId, assignee, extra = {}) => ({ taskId, assignee, reviewerId: ['w1', 'lead2'].includes(assignee) ? 'rev2' : 'rev',
    problem: `Write ${taskId}`, acceptance: `${taskId} reads well`, verificationPolicy: policy, ...extra });
  const task = (...args) => w.createTask(input(...args));
  const handIn = (taskId, actor, submissionId, resolvedFindings) => {
    const work = join(dir, `work-${++hands}`);
    mkdirSync(work);
    writeFileSync(join(work, 'page.md'), `# ${submissionId}\n`);
    const frozen = captureWorkspace(w.artifacts, work, { paths: ['page.md'] });
    return w.submit(taskId, actor, { submissionId, source: frozen.source, artifacts: frozen.artifacts, summary: `${taskId} as written.`, resolvedFindings });
  };
  const accept = (taskId, submissionId = `${taskId}-v1`) => {
    const { assignee, reviewerId } = w.getTask(taskId);
    w.claim(taskId, assignee); handIn(taskId, assignee, submissionId);
    return w.review(submissionId, reviewerId, { accepted: true, rationale: 'Good.' });
  };
  const change = (taskId, input, actor = 'root') => callWorkflowTool(w, actor, 'factory_change_task', { taskId, ...input }, { supervisor: actor === 'root' });
  const inbox = agent => readTeamInbox(w.control, agent).messages;
  const next = agent => w.nextActions(agent).map(action => `${action.action} ${action.taskId}`);
  return { dir, database, w, input, task, handIn, accept, change, inbox, next, now: () => now, later: minutes => { now += minutes * MINUTE; return now; } };
}

test('a new text ends the claim, reaches the member at once, and only a hand-in made for it counts; the earlier text stays readable', t => {
  const f = board('factory-change-text-'), { w } = f;
  t.after(() => w.close());
  f.task('guide', 'lead');
  f.task('intro', 'b1', { parentTask: 'guide' });
  w.claim('intro', 'b1');
  f.later(5);
  const changed = f.change('intro', { problem: 'Write the intro for bakers.', reason: 'the readers are bakers.' });
  assert.deepEqual([changed.problem, changed.acceptance, changed.status, changed.revision, changed.changedBy, changed.changedAt, changed.lease],
    ['Write the intro for bakers.', 'intro reads well', 'ready', 1, 'root', f.now(), null]);
  assert.equal(changed.context.requirement, 'Write the intro for bakers.', 'the context names the text it has now');
  assert.deepEqual(f.next('b1'), ['claim intro']);

  // It was just handing in what it made for the earlier text.
  const refused = /^Error: The text of intro changed while you worked on it, so this hand-in was not taken\. .*new submissionId\.\n\nThe task:\nWrite the intro for bakers\.\n\nDone when:\nintro reads well$/;
  assert.throws(() => f.handIn('intro', 'b1', 'intro-old'), refused, 'the answer brings the new text');
  assert.throws(() => f.handIn('intro', 'b1', 'intro-old'), refused, 'the same hand-in is not taken when it is sent once more');
  assert.equal(w.getTask('intro').candidate, null);
  assert.deepEqual(f.inbox('b1'), [], 'the answer counted as reading the message');
  w.claim('intro', 'b1');
  f.handIn('intro', 'b1', 'intro-new');
  assert.equal(w.reviewPacket('intro-new').problem, 'Write the intro for bakers.', 'the reviewer checks against the text it was made for');
  w.review('intro-new', 'rev', { accepted: true, rationale: 'For bakers.' });
  assert.equal(w.getTask('intro').status, 'accepted');

  assert.deepEqual(w.taskHistory('intro').changes.map(entry => [entry.revision, entry.by, entry.what, entry.problem, entry.reason]),
    [[0, null, ['given_out'], 'Write intro', undefined], [1, 'root', ['text'], 'Write the intro for bakers.', 'the readers are bakers.']]);
  assert.ok(w.taskHistory('intro').changes[0].at <= w.taskHistory('intro').changes[1].at - 5 * MINUTE);
  assert.equal(w.taskSpecification('intro').problem, 'Write intro');
  assert.equal(w.createTask(f.input('intro', 'b1', { parentTask: 'guide' })).problem, 'Write the intro for bakers.', 'retrying the original assignment finds the task');
  assert.match(f.inbox('lead')[0].text, /^The supervisor changed the text of intro, which b1 has\. Why: the readers are bakers\.\n\nThe task:\nWrite the intro for bakers\./);
});

test('a member that read the new text goes on without a refusal, and a hand-in that landed before the change is not reviewed any more', t => {
  const f = board('factory-change-review-'), { w } = f;
  t.after(() => w.close());
  f.task('intro', 'b1', { checklist: ['Outline', 'Text'] });
  w.claim('intro', 'b1');
  f.handIn('intro', 'b1', 'intro-1');
  w.review('intro-1', 'rev', { accepted: false, rationale: 'Too short.', findings: [{ id: 'short', requirement: 'length', description: 'Too short.' }] });
  w.revise('intro', 'b1'); w.claim('intro', 'b1');
  f.handIn('intro', 'b1', 'intro-2', ['short']);
  f.change('intro', { acceptance: 'One page, with a picture.' }, 'lead');
  assert.deepEqual([w.getTask('intro').status, w.getTask('intro').candidate, f.next('rev')], ['ready', null, []]);
  assert.throws(() => w.review('intro-2', 'rev', { accepted: true, rationale: 'Good.' }), /^Error: The text of intro changed after this hand-in, so there is nothing to review here\./);
  assert.match(f.inbox('rev')[0].text, /^lead changed the text of intro after it was handed in to you\. You need not review that hand-in; a new one follows\.$/);
  assert.throws(() => f.handIn('intro', 'b1', 'intro-2', ['short']), /The text of intro changed/, 'sending the earlier hand-in once more is not a new one');
  assert.match(w.reportProgress('intro', 'b1', [{ content: 'Outline', status: 'done' }]).changed, /read your messages/);
  const [message] = f.inbox('b1');
  assert.deepEqual([message.from, message.taskId, /and what was handed in for the earlier one is not looked at any more/.test(message.text), /One page, with a picture\./.test(message.text)], ['lead', 'intro', true, true]);
  assert.equal(w.reportProgress('intro', 'b1', [{ content: 'Outline', status: 'done' }]).changed, undefined);
  w.claim('intro', 'b1');
  assert.equal(f.handIn('intro', 'b1', 'intro-3').round, 3, 'nothing to dispose of from the earlier text');
  assert.equal(w.review('intro-3', 'rev', { accepted: true, rationale: 'One page.' }).status, 'accepted');
});

test('a hand-in the reviewer accepted and whose tests still wait: a new text ends that too, and the reviewer is left alone', t => {
  const f = board('factory-change-gates-'), { w } = f;
  t.after(() => w.close());
  f.task('intro', 'b1', { verificationPolicy: undefined, gates: [{ id: 'tests', command: '$node', args: ['--test'], adapter: 'node-tap', scope: 'development' }] });
  w.claim('intro', 'b1');
  f.handIn('intro', 'b1', 'intro-1');
  w.review('intro-1', 'rev', { accepted: true, rationale: 'Good.' });
  assert.equal(w.getTask('intro').status, 'verification');
  assert.equal(f.change('intro', { problem: 'Write a poem' }).status, 'ready');
  assert.deepEqual(f.inbox('rev'), []);
  assert.deepEqual(w.events({ taskId: 'intro', limit: 100 }).events.filter(event => event.type === 'task_changed').map(event => event.actor), ['b1']);
});

test('files frozen for the earlier text are not handed in for the new one, also after a crash between the two', async t => {
  const dir = tempDir('factory-change-frozen-'), team = new FactoryTeam(join(dir, 'team.sqlite'));
  t.after(() => team.close());
  team.create({ mission: 'Write a guide', agents: AGENTS });
  const root = team.supervisor(), b1 = team.member('b1');
  await root.call('factory_assign', { taskId: 'intro', assignee: 'b1', problem: 'Write intro', acceptance: 'It reads well', verificationPolicy: policy });
  const send = submissionId => b1.call('factory_submit_workspace', { taskId: 'intro', submissionId, files: [{ path: 'page.md', content: `# ${submissionId}` }], summary: 'As written.' });
  // The first try freezes the files and then cannot reach the board, as in a crash.
  const upload = FactoryWorkflow.prototype.claim;
  FactoryWorkflow.prototype.claim = () => { throw new Error('gone'); };
  try { await assert.rejects(send('intro-1'), /gone/); } finally { FactoryWorkflow.prototype.claim = upload; }
  await root.call('factory_change_task', { taskId: 'intro', problem: 'Write a poem' });
  assert.equal((await b1.call('factory_inbox')).messages.length, 1);
  await assert.rejects(send('intro-1'), /The text of intro changed after these files were frozen for intro-1\. .*new submissionId/);
  assert.equal((await send('intro-2')).textRevision, 1);
  const { tasks } = await root.call('factory_status');
  assert.deepEqual([tasks[0].specification.problem, tasks[0].specification.workflow.problem], ['Write a poem', 'Write a poem']);
  const { changes } = await b1.call('factory_workflow', { action: 'history', taskId: 'intro' });
  assert.deepEqual(changes.map(change => change.problem), ['Write intro', 'Write a poem']);
});

test('a task goes to another member, or to nobody; the one who had it is told, and a hand-in that waits for its review stays', t => {
  const f = board('factory-change-give-'), { w } = f;
  t.after(() => w.close());
  f.task('intro', 'b1');
  w.claim('intro', 'b1');
  assert.deepEqual([f.change('intro', { assignee: 'b2', reason: 'b1 is busy' }).assignee, w.getTask('intro').status], ['b2', 'ready']);
  assert.equal('releases' in w.getTask('intro'), false);
  assert.throws(() => f.handIn('intro', 'b1', 'intro-b1'), /^Error: intro was taken from you by the supervisor \(b1 is busy\)\. b2 has it now\.$/);
  assert.match(f.inbox('b1')[0].text, /^The supervisor gave intro to b2\. Why: b1 is busy\. Stop working on it\.$/);
  assert.match(f.inbox('b2')[0].text, /^The supervisor gave you intro, which b1 had\. Why: b1 is busy\.\n\nThe task:\nWrite intro/);
  assert.match(f.inbox('lead')[0].text, /gave intro from b1 to b2/);
  assert.ok(w.events({ taskId: 'intro', limit: 100 }).events.some(event => event.type === 'assignment_available' && event.actor === 'b2' && event.body.from === 'b1'));

  w.claim('intro', 'b2');
  f.handIn('intro', 'b2', 'intro-1');
  f.change('intro', { assignee: 'b1' });
  assert.deepEqual([w.getTask('intro').status, w.getTask('intro').candidate.id], ['review', 'intro-1'], 'the hand-in is still reviewed');
  assert.match(f.inbox('b2')[0].text, /What you handed in stays with the reviewer\.$/);
  assert.match(f.inbox('b1')[0].text, /What was handed in last is candidate intro-1: read its files with factory_candidate_files/);
  w.review('intro-1', 'rev', { accepted: false, rationale: 'Too short.', findings: [{ id: 'short', requirement: 'length', description: 'Too short.' }] });
  assert.deepEqual([f.next('b1'), f.next('b2')], [['revise intro'], []], 'what comes back goes to the one who has it now');

  assert.deepEqual([f.change('intro', { assignee: null }).assignee, w.getTask('intro').status], [null, 'revision_required']);
  assert.match(f.inbox('b1')[0].text, /took intro from you\. Stop working on it\.$/);
  assert.match(f.inbox('lead').at(-1).text, /nobody has it now\. Give it to someone with factory_change_task \{taskId:"intro", assignee\}, or take it back/);
  assert.throws(() => w.claim('intro', 'b1'), /Nobody has it now/);
  f.change('intro', { assignee: 'b2' }, 'lead');
  w.revise('intro', 'b2'); w.claim('intro', 'b2');
  f.handIn('intro', 'b2', 'intro-2', ['short']);
  f.change('intro', { assignee: null });
  f.inbox('lead');
  w.review('intro-2', 'rev', { accepted: false, rationale: 'No.', findings: [{ id: 'x', requirement: 'x', description: 'x' }] });
  assert.match(f.inbox('lead')[0].text, /^intro came back from its review with changes to make, and nobody has it\./);

  assert.equal(f.change('intro', { assignee: 'w1' }).reviewerId, 'rev2', "the new member's own team reviews it");
  assert.equal(w.getTask('intro').problem, 'Write intro', 'the text did not change');
});

test('someone who gets a task back after its text changed must have read the new one before a hand-in counts', t => {
  const f = board('factory-change-returns-'), { w } = f;
  t.after(() => w.close());
  f.task('intro', 'b1');
  w.claim('intro', 'b1');
  f.change('intro', { problem: 'Write a poem', assignee: 'b2' });
  w.claim('intro', 'b2');
  f.handIn('intro', 'b2', 'intro-b2');
  assert.equal(w.getTask('intro').status, 'review', 'b2 never had another text');
  f.change('intro', { assignee: 'b1' });
  w.review('intro-b2', 'rev', { accepted: false, rationale: 'No.' });
  w.revise('intro', 'b1'); w.claim('intro', 'b1');
  assert.throws(() => f.handIn('intro', 'b1', 'intro-b1'), /The text of intro changed.*Write a poem/s);
  f.handIn('intro', 'b1', 'intro-b1-2');
  assert.equal(w.getTask('intro').candidate.id, 'intro-b1-2');
});

test('a task taken back holds nobody up any more, and brought back it stands where it stood', t => {
  const f = board('factory-change-back-'), { w } = f;
  t.after(() => w.close());
  f.task('guide', 'lead'); w.claim('guide', 'lead');
  f.task('intro', 'b1', { parentTask: 'guide' }); f.task('faq', 'b2', { parentTask: 'guide' });
  f.task('index', 'b2', { parentTask: 'guide', dependencies: ['intro', 'faq'] });
  f.accept('faq');
  assert.deepEqual(w.getTask('index').waitingFor, ['intro']);
  w.claim('intro', 'b1');
  f.handIn('intro', 'b1', 'intro-1');

  const gone = f.change('intro', { takenBack: true, reason: 'not needed' });
  assert.equal(gone.status, 'cancelled');
  assert.deepEqual([f.next('b1'), f.next('rev'), f.next('b2')], [[], [], ['claim index']]);
  assert.throws(() => w.claim('intro', 'b1'), /^Error: intro was taken back: it is no longer to be done\.$/);
  assert.throws(() => w.review('intro-1', 'rev', { accepted: true, rationale: 'Good.' }), /intro was taken back/);
  assert.match(f.inbox('b1')[0].text, /^The supervisor took intro back: it is no longer to be done\. Why: not needed\. Stop working on it\.$/);
  assert.match(f.inbox('rev').at(-1).text, /took intro back after it was handed in to you\. You need not review that hand-in\.$/);
  assert.match(f.inbox('b2')[0].text, /so index no longer waits for it\. Do index without it\.$/);
  assert.match(f.inbox('lead')[0].text, /guide and index no longer wait for it\.$/);
  assert.equal(memberBoard(w, 'b1').actions.length, 0);

  assert.equal(f.change('intro', { takenBack: false }).status, 'review', 'the hand-in waits for its review again');
  assert.deepEqual([w.getTask('index').status, f.next('rev')], ['waiting_dependency', ['review intro']]);
  f.change('intro', { takenBack: true });
  f.accept('index');
  assert.deepEqual(f.next('lead'), ['integrate guide'], 'the lead puts together what is left');
  f.handIn('guide', 'lead', 'guide-1');
  assert.deepEqual(w.reviewPacket('guide-1').contributions.map(item => item.taskId), ['faq', 'index']);
  assert.throws(() => f.change('intro', { takenBack: false }), /^Error: guide was already handed in without intro, so it cannot be brought back now\.$/);
  w.review('guide-1', 'rev', { accepted: true, rationale: 'Whole.' });
  assert.deepEqual(['lead', 'b1', 'b2', 'rev'].map(agent => memberBoard(w, agent).open), [0, 0, 0, 0], 'the team is done');
});

test('a task taken back takes its open child tasks along, and brings exactly those back', t => {
  const f = board('factory-change-children-'), { w } = f;
  t.after(() => w.close());
  f.task('guide', 'lead'); w.claim('guide', 'lead');
  for (const [taskId, owner] of [['intro', 'b1'], ['faq', 'b2'], ['index', 'b2']]) f.task(taskId, owner, { parentTask: 'guide' });
  f.accept('faq');
  f.change('index', { takenBack: true });
  w.claim('intro', 'b1');
  f.change('guide', { takenBack: true });
  assert.deepEqual(w.listTasks().map(task => [task.taskId, task.status]), [['faq', 'accepted'], ['guide', 'cancelled'], ['index', 'cancelled'], ['intro', 'cancelled']]);
  assert.match(f.inbox('b1')[0].text, /Why: it belongs to guide\. Stop working on it\./);
  assert.throws(() => f.change('intro', { takenBack: false }), /^Error: intro belongs to guide, which was taken back too\. Bring guide back first\.$/);
  f.change('guide', { takenBack: false });
  assert.deepEqual(w.listTasks().map(task => [task.taskId, task.status]), [['faq', 'accepted'], ['guide', 'ready'], ['index', 'cancelled'], ['intro', 'ready']], 'index was taken back on its own before');
});

test('a task that is done keeps its accepted work: a new text makes a new task from it, once', t => {
  const f = board('factory-change-done-'), { w } = f;
  t.after(() => w.close());
  f.task('guide', 'lead');
  f.task('intro', 'b1', { parentTask: 'guide', maxTaskMinutes: 60 });
  f.accept('intro');
  const next = f.change('intro', { problem: 'Write the intro for bakers.' }, 'lead');
  assert.deepEqual([next.taskId, next.problem, next.acceptance, next.assignee, next.parentTask, next.maxTaskMinutes, next.status, next.context.madeFrom],
    ['intro-2', 'Write the intro for bakers.', 'intro reads well', 'b1', 'guide', 60, 'ready', { taskId: 'intro', candidateId: 'intro-v1' }]);
  assert.equal(next.context.requirement, 'Write the intro for bakers.');
  assert.deepEqual([w.getTask('intro').status, w.getTask('intro').problem], ['accepted', 'Write intro']);
  assert.equal(f.change('intro', { problem: 'Write the intro for bakers.' }).taskId, 'intro-2', 'the same change once more finds it');
  assert.match(f.inbox('b1')[0].text, /^intro was accepted, and lead wants it different now: intro-2 is the new task made from it\. Its accepted files are candidate intro-v1/);
  assert.throws(() => f.change('intro', { assignee: 'b2' }), /^Error: intro is done, and its accepted work stays\./);
  assert.throws(() => f.change('intro', { takenBack: true }), /intro is done/);
  assert.equal(f.change('intro', { problem: 'Write intro' }).taskId, 'intro', 'its own text changes nothing');
  f.accept('intro-2');
  assert.equal(f.change('intro-2', { problem: 'Shorter.', assignee: 'b2' }).taskId, 'intro-3');
  f.accept('intro-3'); f.accept('guide');
  assert.throws(() => f.change('intro-3', { problem: 'Longer.' }), /^Error: intro-3 is done, and guide, which it belongs to, was already handed in, so nothing more can go into it now\.$/);
});

test('a paused team or task can be changed: nothing starts before it goes on, and a task that waits for a decision goes on with its new owner', t => {
  const f = board('factory-change-paused-'), { w } = f;
  t.after(() => w.close());
  f.task('intro', 'b1'); f.task('faq', 'b1'); f.task('old', 'b1');
  f.accept('old');
  w.claim('intro', 'b1');
  w.control.pause();
  f.change('intro', { problem: 'Write a poem' });
  f.change('faq', { assignee: 'b2' });
  assert.equal(f.change('old', { problem: 'Newer.' }).taskId, 'old-2');
  f.change('old-2', { takenBack: true });
  assert.throws(() => w.claim('faq', 'b2'), /paused/i);
  w.control.resume();
  f.inbox('b1');
  assert.throws(() => f.handIn('intro', 'b1', 'intro-1'), /Lease is stale/, 'the claim from before does not count');
  w.claim('intro', 'b1'); w.claim('faq', 'b2');

  w.pauseTask('intro', true);
  assert.equal(f.change('intro', { problem: 'Write a song' }).status, 'paused', 'a task somebody paused stays paused');
  assert.equal(f.change('intro', { assignee: 'b2' }).status, 'ready', 'whoever gets it can start');
  f.task('late', 'lead', { maxTaskMinutes: 10 });
  f.later(10); w.enforceLimits();
  assert.equal(w.getTask('late').status, 'paused');
  assert.deepEqual([f.change('late', { assignee: 'lead' }).status, w.getTask('late').limitState.since], ['ready', f.now()], 'the one it was taken from can have it again, and its time starts afresh');
  assert.match(f.inbox('lead').at(-1).text, /^The supervisor gave you late again\./);
  f.change('late', { assignee: null });
  f.later(60);
  assert.deepEqual(w.enforceLimits().released, [], 'a task nobody has runs out of nothing');
});

test('who may change what: the supervisor everything, a lead what its team has, nobody their own job', t => {
  const f = board('factory-change-rights-'), { w } = f;
  t.after(() => w.close());
  f.task('guide', 'lead'); f.task('intro', 'b1', { parentTask: 'guide' }); f.task('loose', 'b1'); f.task('other', 'w1');
  const only = /^Error: Only the lead of the team that has \w+, or the supervisor, changes it\. Tell your lead what should be different/;
  for (const [taskId, actor] of [['intro', 'b1'], ['intro', 'b2'], ['intro', 'rev'], ['guide', 'lead'], ['other', 'lead'], ['intro', 'lead2']])
    assert.throws(() => f.change(taskId, { problem: 'Mine now' }, actor), only, `${actor} on ${taskId}`);
  assert.throws(() => f.change('intro', { assignee: 'w1' }, 'lead'), /^Error: Give it only to your own team; w1 is not in it\.$/);
  assert.throws(() => f.change('intro', { assignee: 'rev' }), /rev is not a ready builder or lead on this board/);
  assert.equal(f.change('loose', { assignee: 'lead' }, 'lead').assignee, 'lead');
  assert.throws(() => f.change('loose', { problem: 'Mine now' }, 'lead'), only, 'now it is its own job');
  for (const wrong of [{}, { problem: ' ' }, { assignee: 7 }, { takenBack: 'yes' }]) assert.throws(() => changeInput(wrong), TypeError);
  assert.deepEqual(w.taskHistory('other').changes.length, 1, 'a refused change leaves nothing behind');
  assert.deepEqual(f.change('intro', { problem: 'Write intro' }), w.getTask('intro'), 'the text it has already changes nothing');
  assert.deepEqual(workflowTools.find(tool => tool.name === 'factory_change_task').inputSchema.required, ['taskId']);
  assert.match(boardStuck({ status: 'cancelled' }), /taken back/, 'an issue whose task was taken back goes back to a person');
});

const GUIDE = ['intro', 'setup', 'usage'].map((id, at, all) => ({ id, title: `The ${id}`, problem: `Write the ${id} section.`, acceptance: `It explains ${id}.`, test: `test/${id}.mjs`, ...(at ? { dependsOn: [all[at - 1]] } : {}) }));

test('a planned part: later tries keep its new text, the others go on without a part taken back, and an ended one goes to whom it is given', t => {
  const f = board('factory-change-parts-'), { w } = f;
  t.after(() => w.close());
  f.task('guide', 'lead'); w.claim('guide', 'lead');
  const parts = () => Object.fromEntries(w.partPlan('guide').parts.map(part => [part.id, [part.status, part.taskId ?? null, part.assignee ?? null]]));
  w.planParts({ parentTask: 'guide', parts: GUIDE, partMinutes: 30, maxAttempts: 1, instructions: 'Work on main.' }, 'lead');
  assert.deepEqual(parts().intro, ['running', 'guide.intro', 'b1']);
  f.change('guide.intro', { problem: 'Write a very short intro.' }, 'lead');
  f.later(30); w.enforceLimits();
  assert.equal(w.partPlan('guide').status, 'blocked', 'no try is left');
  const again = f.change('guide.intro', { assignee: 'b1' });
  assert.deepEqual([again.taskId, again.assignee, again.status], ['guide.intro.a2', 'b1', 'ready'], 'the part is done again by the member it was given to');
  assert.match(again.problem, /^Write a very short intro\.\n\nAttempt 2\. Why this part is done again/, 'with the new text');
  assert.throws(() => f.change('guide.intro', { problem: 'x' }), /^Error: guide\.intro was an earlier try at this part\. guide\.intro\.a2 is the one that counts now: change that one\.$/);
  f.accept('guide.intro.a2');

  assert.equal(parts().setup[0], 'running');
  f.change('guide.setup', { takenBack: true }, 'lead');
  assert.deepEqual([parts().setup[0], parts().usage[0], w.partPlan('guide').counts.dropped], ['dropped', 'running', 1], 'the next part starts without it');
  assert.doesNotMatch(w.getTask('guide.usage').problem, /setup \(The setup\): candidate/);
  f.change('guide.setup', { takenBack: false }, 'lead');
  f.accept('guide.usage'); f.accept('guide.setup');
  assert.equal(parts().usage[0], 'running', 'usage was built without setup, so it is checked again');
  f.accept('guide.usage.a2');
  f.accept('guide.together');
  assert.deepEqual([w.partPlan('guide').status, f.next('lead')], ['done', ['integrate guide']]);
  w.claim('guide', 'lead');
  f.handIn('guide', 'lead', 'guide-1');
  assert.deepEqual(w.reviewPacket('guide-1').parts.map(part => [part.id, part.problem ?? null]), [['intro', 'Write a very short intro.'], ['setup', null], ['usage', null]]);
  w.review('guide-1', 'rev', { accepted: false, rationale: 'Setup is wrong.', findings: [{ id: 'f', requirement: 'setup', description: 'Wrong.' }] });
  assert.equal(f.change('guide.setup', { problem: 'Write setup for Windows.' }).taskId, 'guide.setup.a2', 'a finished part is done again with a new text');
});

test('with every part taken back there is nothing to put together, and the lead goes on alone', t => {
  const f = board('factory-change-no-parts-'), { w } = f;
  t.after(() => w.close());
  f.task('guide', 'lead'); w.claim('guide', 'lead');
  w.planParts({ parentTask: 'guide', parts: GUIDE.map(({ dependsOn, ...part }) => part) }, 'lead');
  const plan = () => w.partPlan('guide');
  while (plan().counts.running) f.change(plan().parts.find(part => part.status === 'running').taskId, { takenBack: true });
  assert.deepEqual([plan().status, plan().counts.dropped, w.listTasks().some(task => task.taskId === 'guide.together')], ['done', 4, false]);
  f.change('guide.usage', { takenBack: false });
  assert.deepEqual([plan().status, plan().counts.running, plan().counts.planned], ['working', 1, 1]);
});

/** Runs `source` in its own Node process, as another program that uses the board. */
function program(source, args) {
  const child = spawn(process.execPath, ['--input-type=module', '--no-warnings', '-e', source, ...args], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let output = ''; child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { output += chunk; });
  return new Promise(done => child.on('close', code => done({ code, output })));
}
const engineUrl = pathToFileURL(fileURLToPath(new URL('../src/workflows/engine.mjs', import.meta.url))).href;

test('a crash halfway through a change leaves the board as it was, and the same change then works', async t => {
  const f = board('factory-change-crash-'), { w } = f;
  t.after(() => w.close());
  f.task('guide', 'lead'); f.task('intro', 'b1', { parentTask: 'guide' });
  w.claim('intro', 'b1');
  const before = { tasks: w.listTasks(), history: w.taskHistory('intro') };
  // The program is gone after the task was changed and the first member was told, before the second one was.
  const crash = `import { FactoryWorkflow } from ${JSON.stringify(engineUrl)}; const w = new FactoryWorkflow(process.argv[1]); let told = 0;
    const send = w.control.sendMessage.bind(w.control); w.control.sendMessage = input => { if (told++) process.kill(process.pid, 'SIGKILL'); return send(input); };
    w.changeTask('intro', { problem: 'Write a poem', assignee: 'b2' }, 'root', { supervisor: true }); console.log('survived');`;
  const { output } = await program(crash, [f.database]);
  assert.doesNotMatch(output, /survived/);
  assert.deepEqual({ tasks: w.listTasks(), history: w.taskHistory('intro') }, before);
  assert.deepEqual([f.inbox('b1'), f.inbox('b2'), f.inbox('lead')], [[], [], []]);
  for (let time = 0; time < 2; time++) assert.deepEqual([f.change('intro', { problem: 'Write a poem', assignee: 'b2' }).assignee, w.getTask('intro').revision], ['b2', 1], 'doing it twice is doing it once');
  assert.deepEqual([f.inbox('b1').length, f.inbox('b2').length, f.inbox('lead').length], [1, 1, 1]);
});

test('two programs that change the same task at the same moment: every change counts, and the later text wins', async t => {
  const f = board('factory-change-both-'), { w } = f;
  t.after(() => w.close());
  f.task('intro', 'b1');
  const many = `import { FactoryWorkflow } from ${JSON.stringify(engineUrl)}; const [, database, name] = process.argv; const w = new FactoryWorkflow(database);
    for (let n = 1; n <= 20; n++) w.changeTask('intro', { [name]: name + ' ' + n }, 'root', { supervisor: true }); w.close();`;
  const ended = await Promise.all([program(many, [f.database, 'problem']), program(many, [f.database, 'acceptance'])]);
  assert.deepEqual(ended, [{ code: 0, output: '' }, { code: 0, output: '' }]);
  const { changes } = w.taskHistory('intro');
  assert.deepEqual(changes.map(change => change.revision), Array.from({ length: 41 }, (_, at) => at));
  assert.deepEqual([w.getTask('intro').problem, w.getTask('intro').acceptance], ['problem 20', 'acceptance 20'], 'neither undid the other');
});

test('a board from before this version: its tasks can be changed, and one that is only looked at stays as it is', t => {
  const f = board('factory-change-old-');
  f.task('intro', 'b1'); f.w.claim('intro', 'b1');
  f.w.db.exec('DROP TABLE workflow_task_changes');
  f.w.close();
  const readOnly = new DatabaseSync(f.database, { readOnly: true });
  assert.deepEqual([...latestChanges(readOnly)], []);
  readOnly.close();
  const w = new FactoryWorkflow(f.database);
  t.after(() => w.close());
  assert.equal(w.getTask('intro').revision, undefined);
  assert.equal(w.changeTask('intro', { problem: 'Write a poem' }, 'lead').problem, 'Write a poem');
  assert.deepEqual(w.taskHistory('intro').changes.map(change => change.problem), ['Write intro', 'Write a poem']);
});

test('a team in your own app: a waiting member is woken by the change, and its team is done once the last task is taken back', async t => {
  const dir = tempDir('factory-change-host-'), team = new FactoryTeam(join(dir, 'team.sqlite'));
  t.after(() => team.close());
  team.create({ mission: 'Write a guide', agents: AGENTS });
  const root = team.supervisor(), b2 = team.member('b2');
  await root.call('factory_assign', { taskId: 'intro', assignee: 'b1', problem: 'Write intro', acceptance: 'It reads well', verificationPolicy: policy });
  const events = []; t.after(team.subscribe(batch => events.push(...batch.events)));
  await root.call('factory_assign', { taskId: 'faq', assignee: 'b2', problem: 'Write faq', acceptance: 'It reads well', verificationPolicy: policy, dependencies: ['intro'] });
  const waiting = b2.waitForWork();
  await root.call('factory_change_task', { taskId: 'intro', assignee: 'b2' });
  assert.deepEqual((await waiting).actions.map(action => action.action), ['claim', 'read_messages']);
  await root.call('factory_change_task', { taskId: 'faq', takenBack: true });
  await b2.call('factory_workflow', { action: 'claim', taskId: 'intro' });
  await root.call('factory_change_task', { taskId: 'intro', takenBack: true });
  await b2.call('factory_inbox');
  assert.equal((await b2.waitForWork()).reason, 'done');
  await new Promise(done => setTimeout(done, 200));
  assert.deepEqual(events.filter(event => event.type === 'task_changed').map(event => [event.topic, event.taskId, event.agentId, event.details.what, event.details.ended ?? false]),
    [['task', 'intro', 'b1', ['assignee'], false], ['task', 'intro', 'b2', ['assignee'], false], ['task', 'faq', 'b2', ['taken_back'], false], ['task', 'intro', 'b2', ['taken_back'], true]], 'and only b2 was at work on something that ended');
});

test('cloud board: a lead changes the tasks of its own machine, and reading the inbox is enough to know the new text', t => {
  const dir = tempDir('factory-change-cloud-');
  const plan = validateCloudLitePlan({ runId: 'change-test', app: 'change-test', goal: 'Write a guide', machines: 2, agentsPerMachine: 4, workflow: 'verified-v1' });
  const credentials = Object.fromEntries(agentInventory(plan).map(agent => [agent.id, `private-token-${agent.id}`]));
  const cloud = new CloudLiteBoard(join(dir, 'board.sqlite'), { plan, credentials, operatorToken: 'private-operator-token' });
  t.after(() => cloud.close());
  const as = id => cloud.authenticate(credentials[id]);
  const assign = (actor, taskId, assignee) => cloud.call(actor, 'factory_assign', { taskId, assignee, problem: `Write ${taskId}`, acceptance: 'It reads well', verificationPolicy: policy });
  assign(as('m0-a0'), 'intro', 'm0-a1');
  assert.throws(() => cloud.call(as('m1-a0'), 'factory_change_task', { taskId: 'intro', problem: 'Mine' }), /Only the lead of the team/);
  cloud.call(as('m0-a1'), 'factory_workflow', { action: 'claim', taskId: 'intro' });
  cloud.call(as('m0-a0'), 'factory_change_task', { taskId: 'intro', problem: 'Write a poem' });
  assert.match(cloud.call(as('m0-a1'), 'factory_inbox').messages[0].payload.text, /Write a poem/);
  assert.equal(cloud.workflow.db.prepare("SELECT count(*) AS n FROM message_reads WHERE recipient='m0-a1'").get().n, 1);
  cloud.call(as('m0-a0'), 'factory_change_task', { taskId: 'intro', assignee: null });
  assert.equal(cloud.call(as('m0-a0'), 'factory_change_task', { taskId: 'intro', assignee: 'm0-a2' }).assignee, 'm0-a2');
});

const FIRST = { problem: 'Write intro', acceptance: 'intro reads well' };
const lastChange = (f, taskId) => f.w.events({ taskId, limit: 500 }).events.filter(event => event.type === 'task_changed').at(-1);

test('a text that comes back before the hand-in: what the member made for it is taken, also when it only read the change in between', t => {
  const f = board('factory-undo-before-'), { w } = f;
  t.after(() => w.close());
  f.task('intro', 'b1'); w.claim('intro', 'b1');
  f.change('intro', { problem: 'Write a poem' });
  assert.equal(f.change('intro', FIRST).textRevision, undefined, 'the task has the text it was given out with');
  w.claim('intro', 'b1');
  assert.equal(f.handIn('intro', 'b1', 'intro-1').textRevision, undefined, 'it was made for the text of now, though neither message was read');
  assert.equal(w.review('intro-1', 'rev', { accepted: true, rationale: 'Good.' }).status, 'accepted');

  f.task('faq', 'b1'); w.claim('faq', 'b1');
  f.change('faq', { problem: 'Write a song' });
  assert.throws(() => f.handIn('faq', 'b1', 'faq-1'), /The text of faq changed/);
  f.change('faq', { problem: 'Write faq' });
  w.claim('faq', 'b1');
  assert.equal(f.handIn('faq', 'b1', 'faq-1').id, 'faq-1', 'refused for the song, but made for the text that is back');

  f.task('index', 'b1'); w.claim('index', 'b1');
  f.change('index', { problem: 'Write a list' });
  f.inbox('b1');
  f.change('index', { problem: 'Write index' });
  w.claim('index', 'b1');
  assert.throws(() => f.handIn('index', 'b1', 'index-1'), /The text of index changed.*\n\nThe task:\nWrite index/s, 'it had read about the list and not yet that the first text is back');
  assert.equal(f.handIn('index', 'b1', 'index-2').id, 'index-2');
});

test('a text that comes back while the first hand-in was with the reviewer: the reviewer goes on with it, and nobody hands in again', t => {
  const f = board('factory-undo-review-'), { w } = f;
  t.after(() => w.close());
  f.task('guide', 'lead');
  f.task('intro', 'b1', { parentTask: 'guide' }); w.claim('intro', 'b1');
  f.handIn('intro', 'b1', 'intro-1');
  f.change('intro', { problem: 'Write a poem' });
  assert.deepEqual([f.next('rev'), w.getTask('intro').candidate], [[], null]);
  for (const agent of ['b1', 'rev', 'lead']) f.inbox(agent);
  const back = f.change('intro', { ...FIRST, reason: 'it was right the first time' });
  assert.deepEqual([back.status, back.candidate.id, back.coreStatus, f.next('b1').filter(action => action !== 'read_messages undefined')], ['review', 'intro-1', 'review', []]);
  assert.deepEqual(f.next('rev').filter(action => action.startsWith('review')), ['review intro']);
  assert.match(f.inbox('rev')[0].text, /^The supervisor gave intro a text back that it had before, so what was handed in for it counts again: review intro-1\.$/);
  assert.match(f.inbox('b1')[0].text, /Why: it was right the first time\. What was handed in for it, intro-1, counts again\. It is with the reviewer: there is nothing to do for you now\.\n\nThe task:\nWrite intro/);
  assert.match(f.inbox('lead')[0].text, /gave intro, which b1 has, a text back that it had before\..* What was handed in for it, intro-1, counts again\./);
  assert.equal(w.taskHistory('intro').changes.at(-1).countsAgain, 'intro-1');
  assert.equal(f.handIn('intro', 'b1', 'intro-1').id, 'intro-1', 'sending it once more changes nothing');
  assert.equal(w.review('intro-1', 'rev', { accepted: true, rationale: 'Good.' }).status, 'accepted');
});

test('a text that comes back after the review: the review counts again, with its findings if it asked for changes', t => {
  const f = board('factory-undo-reviewed-'), { w } = f;
  t.after(() => w.close());
  f.task('intro', 'b1'); w.claim('intro', 'b1');
  f.handIn('intro', 'b1', 'intro-1');
  w.review('intro-1', 'rev', { accepted: false, rationale: 'Too short.', findings: [{ id: 'short', requirement: 'length', description: 'Too short.' }] });
  f.change('intro', { problem: 'Write a poem' });
  const back = f.change('intro', FIRST);
  assert.deepEqual([back.status, back.candidate.id, back.review.findings.map(finding => finding.id)], ['revision_required', 'intro-1', ['short']]);
  assert.match(f.inbox('b1').at(-1).text, /It came back with changes to make: go on from there, and hand in with a new submissionId\./);
  w.revise('intro', 'b1'); w.claim('intro', 'b1');
  assert.throws(() => f.handIn('intro', 'b1', 'intro-2'), /Each previous finding needs an explicit disposition/);
  f.handIn('intro', 'b1', 'intro-2', ['short']);
  assert.equal(w.review('intro-2', 'rev', { accepted: true, rationale: 'Good.' }).status, 'accepted');

  // Accepted by the reviewer, and its test still to run.
  f.task('faq', 'b1', { verificationPolicy: undefined, gates: [gate('tests')] }); w.claim('faq', 'b1');
  f.handIn('faq', 'b1', 'faq-1');
  w.review('faq-1', 'rev', { accepted: true, rationale: 'Good.' });
  f.change('faq', { problem: 'Write a song' });
  assert.equal(f.change('faq', { problem: 'Write faq' }).status, 'verification', 'the reviewer is not asked twice');
  assert.equal(record(f, 'faq', 'tests', 'passed').status, 'accepted');
});

test('two changes and back to the first text: each hand-in belongs to its text, and the newest one of the text of now counts', t => {
  const f = board('factory-undo-two-'), { w } = f;
  t.after(() => w.close());
  f.task('intro', 'b1'); w.claim('intro', 'b1');
  f.handIn('intro', 'b1', 'intro-1');
  f.change('intro', { problem: 'Write a poem' }); f.inbox('b1'); w.claim('intro', 'b1');
  f.handIn('intro', 'b1', 'poem-1');
  f.change('intro', { problem: 'Write a song' });
  assert.equal(w.getTask('intro').candidate, null);
  assert.equal(f.change('intro', { problem: 'Write a poem' }).candidate.id, 'poem-1');
  f.inbox('rev');
  const back = f.change('intro', { problem: 'Write intro' });
  assert.deepEqual([back.candidate.id, back.revision, back.textRevision, back.status], ['intro-1', 4, undefined, 'review']);
  assert.deepEqual(f.inbox('rev').map(message => message.text), ['The supervisor gave intro a text back that it had before, so what was handed in for it counts again: review intro-1, not poem-1.']);
  assert.throws(() => w.review('poem-1', 'rev', { accepted: true, rationale: 'Good.' }), /nothing to review here/);
  assert.throws(() => f.handIn('intro', 'b1', 'poem-1'), /The text of intro changed/);
  assert.equal(w.review('intro-1', 'rev', { accepted: true, rationale: 'Good.' }).status, 'accepted');
});

test('a text comes back while the task is taken back, or together with another owner: the hand-in counts as soon as the task does', t => {
  const f = board('factory-undo-taken-'), { w } = f;
  t.after(() => w.close());
  f.task('intro', 'b1'); w.claim('intro', 'b1');
  f.handIn('intro', 'b1', 'intro-1');
  f.change('intro', { problem: 'Write a poem', takenBack: true });
  assert.equal(f.change('intro', { problem: 'Write intro' }).status, 'cancelled');
  assert.deepEqual([f.change('intro', { takenBack: false, assignee: 'b2' }).candidate.id, w.getTask('intro').status], ['intro-1', 'review']);
  assert.deepEqual(f.next('rev').filter(action => action.startsWith('review')), ['review intro']);
  assert.equal(w.review('intro-1', 'rev', { accepted: true, rationale: 'Good.' }).status, 'accepted');
});

test('a crash between the steps of an undo leaves the board as it was, and the same undo then works', async t => {
  const f = board('factory-undo-crash-'), { w } = f;
  t.after(() => w.close());
  f.task('intro', 'b1'); w.claim('intro', 'b1');
  f.handIn('intro', 'b1', 'intro-1');
  f.change('intro', { problem: 'Write a poem' });
  const before = { tasks: w.listTasks(), history: w.taskHistory('intro') };
  // The program is gone once the task has its earlier hand-in back, before anybody was told.
  const crash = `import { FactoryWorkflow } from ${JSON.stringify(engineUrl)}; const w = new FactoryWorkflow(process.argv[1]);
    w.control.sendMessage = () => { if (w.getTask('intro').candidate.id === 'intro-1') process.kill(process.pid, 'SIGKILL'); };
    w.changeTask('intro', { problem: 'Write intro' }, 'root', { supervisor: true }); console.log('survived');`;
  assert.doesNotMatch((await program(crash, [f.database])).output, /./);
  assert.deepEqual({ tasks: w.listTasks(), history: w.taskHistory('intro') }, before);
  for (let time = 0; time < 2; time++) assert.deepEqual([f.change('intro', { problem: 'Write intro' }).candidate.id, w.getTask('intro').revision], ['intro-1', 2]);
});

const gate = (id, args = ['--test']) => ({ id, command: '$node', args, adapter: 'node-tap', scope: 'development' });
/** What a trusted runner records for the hand-in that counts now. */
function record(f, taskId, gateId, outcome) {
  const { w } = f, { candidate, gates } = w.getTask(taskId), passed = Number(outcome === 'passed'), { snapshot } = candidate.source;
  const diagnosticsRef = w.artifacts.putJSON({ exitCode: 1 - passed, stdout: `# tests 1\n# pass ${passed}\n# fail ${1 - passed}\n# cancelled 0\n# skipped 0\n# todo 0\n`, stderr: '' }).ref;
  return w.recordVerification(candidate.id, gateId, { candidateRef: candidate.manifestRef, gateDigest: contentDigest(gates.find(entry => entry.id === gateId)), environment: { platform: 'test' },
    diagnosticsRef, runId: `${candidate.id}-${gateId}-${outcome}`, outcome, source: { kind: 'workspace', snapshot, dirty: false }, sourceRef: snapshot, provenance: 'executable-runner' });
}

test('the tests of a task change while someone works on it: the claim stays, everyone is told, and what was there before stays readable', t => {
  const f = board('factory-tests-running-'), { w } = f;
  t.after(() => w.close());
  f.task('guide', 'lead');
  f.task('intro', 'b1', { parentTask: 'guide', verificationPolicy: undefined, gates: [gate('tests')] });
  w.claim('intro', 'b1');
  const changed = f.change('intro', { gates: [gate('tests', ['--test', 'intro.test.mjs'])], reason: 'only its own test' }, 'lead');
  assert.deepEqual([changed.status, changed.gates[0].args, changed.testsRevision, changed.textRevision, Boolean(changed.lease)], ['running', ['--test', 'intro.test.mjs'], 1, undefined, true]);
  assert.equal(lastChange(f, 'intro').body.ended, undefined);
  assert.match(f.inbox('b1')[0].text, /^lead changed the tests of intro\. Why: only its own test\. The task itself is the same\.\n\nIts tests:\n- tests: \$node --test intro\.test\.mjs$/);
  assert.deepEqual(w.taskHistory('intro').changes.map(change => [change.by, change.what, change.gates[0].args.length]), [[null, ['given_out'], 1], ['lead', ['tests'], 2]]);
  f.handIn('intro', 'b1', 'intro-1');
  assert.deepEqual(w.reviewPacket('intro-1').gates, changed.gates);
  w.review('intro-1', 'rev', { accepted: true, rationale: 'Good.' });
  assert.equal(record(f, 'intro', 'tests', 'passed').status, 'accepted', 'the board accepts it by the tests it has now');
  assert.throws(() => f.change('intro', { gates: [gate('tests')] }), /intro is done, and its accepted work stays/);
  assert.throws(() => f.change('guide', { gates: [gate('tests')] }, 'lead'), /Only the lead of the team/);
});

test('new tests for a hand-in that is there already: it is checked with these, and its review stays', t => {
  const f = board('factory-tests-review-'), { w } = f;
  t.after(() => w.close());
  f.task('intro', 'b1', { verificationPolicy: undefined, gates: [gate('style'), gate('tests')] }); w.claim('intro', 'b1');
  f.handIn('intro', 'b1', 'intro-1');
  record(f, 'intro', 'style', 'passed');
  w.review('intro-1', 'rev', { accepted: true, rationale: 'Good.' });
  assert.equal(record(f, 'intro', 'tests', 'failed').status, 'revision_required');
  const changed = f.change('intro', { gates: [gate('style'), gate('tests', ['--test', 'other.mjs'])] });
  assert.deepEqual([changed.status, changed.candidate.id, changed.verifications.length], ['verification', 'intro-1', 1], 'the test that failed is not one of its tests any more');
  assert.match(f.inbox('b1').at(-1).text, /intro-1, which was handed in, is checked with these: there is nothing to do for you now\./);
  assert.equal(f.change('intro', { gates: [gate('style'), gate('tests')] }).status, 'revision_required', 'with the test it failed it stands where it stood');
  f.change('intro', { gates: [gate('style'), gate('tests', ['--test', 'other.mjs'])] });
  assert.equal(record(f, 'intro', 'tests', 'passed').status, 'accepted', 'one name, two tests: each has its own result');
});

test('without the test that cannot run, a reviewed hand-in is accepted at once, also in a paused team; only its reason is asked for', t => {
  const f = board('factory-tests-none-'), { w } = f;
  t.after(() => w.close());
  for (const taskId of ['intro', 'faq']) {
    f.task(taskId, 'b1', { verificationPolicy: undefined, gates: [gate('tests')] }); w.claim(taskId, 'b1');
    f.handIn(taskId, 'b1', `${taskId}-1`);
  }
  w.review('intro-1', 'rev', { accepted: true, rationale: 'Good.' });
  assert.throws(() => f.change('intro', { gates: [] }), /Say in reason why intro needs no test/);
  assert.throws(() => f.change('intro', { gates: [{ id: 'x' }] }));
  assert.equal(w.getTask('intro').revision, undefined);
  w.control.pause();
  const done = f.change('intro', { gates: [], reason: 'the program is not on this computer' });
  assert.deepEqual([done.status, done.verificationPolicy], ['accepted', { mode: 'review-only', reason: 'the program is not on this computer' }]);
  w.control.resume();
  const waits = f.change('faq', { gates: [], reason: 'the program is not on this computer' });
  assert.deepEqual([waits.status, f.next('rev').filter(action => action.startsWith('review'))], ['review', ['review faq']]);
  assert.equal(f.change('faq', { gates: [gate('tests')] }).verificationPolicy.mode, 'objective');
  // The test goes while the task has another text: with the first text everything is there.
  w.review('faq-1', 'rev', { accepted: true, rationale: 'Good.' });
  f.change('faq', { problem: 'Write a song', gates: [], reason: 'nothing to run' });
  assert.deepEqual([w.getTask('faq').status, f.change('faq', { problem: 'Write faq' }).status], ['ready', 'accepted']);
});

test('the text and the tests of a planned part: later tries keep the ones it had last', t => {
  const f = board('factory-tests-part-'), { w } = f;
  t.after(() => w.close());
  f.task('guide', 'lead'); w.claim('guide', 'lead');
  callWorkflowTool(w, 'lead', 'factory_plan_parts', { parentTask: 'guide', parts: [{ id: 'one', title: 'One', problem: 'Write one', acceptance: 'One reads well', test: 'Read it.', gates: [gate('tests')] },
    { id: 'two', title: 'Two', problem: 'Write two', acceptance: 'Two reads well', test: 'Read it.' }] });
  const part = () => w.listTasks().find(task => task.part?.id === 'one' && task.part.current);
  const first = part().taskId;
  f.change(first, { gates: [gate('tests', ['--test', 'one.mjs'])] }, 'lead');
  f.accept(first);
  record(f, first, 'tests', 'passed');
  w.redoPart('guide', 'one', 'lead', { reason: 'once more' });
  assert.notEqual(part().taskId, first);
  assert.deepEqual(part().gates[0].args, ['--test', 'one.mjs']);

  const second = part().taskId, given = part().problem;
  f.change(second, { problem: 'Write another one' }, 'lead');
  assert.equal(f.change(second, { problem: given }, 'lead').textRevision, undefined);
  f.accept(second); record(f, second, 'tests', 'passed');
  w.redoPart('guide', 'one', 'lead', { reason: 'and again' });
  assert.equal(part().problem.startsWith(given), true);
});
