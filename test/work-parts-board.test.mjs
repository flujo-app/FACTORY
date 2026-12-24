// factory_plan_parts (flujo-app/FACTORY#31): a lead splits a large task into small parts on the team board. Each part is
// one point with its acceptance and its test, given to a builder once what it builds on is accepted, tried again alone
// when it fails, checked again when what it read changes, checked together at the end, and paid from one budget.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Factory, FactoryWorkflow } from '../src/public-sdk.mjs';
import { captureWorkspace } from '../src/workflows/index.mjs';
import { callWorkflowTool, workflowTools } from '../src/workflows/tools.mjs';
import { listItems } from '../src/workflows/parts.mjs';
import { CloudLiteBoard, cloudBoardTools } from '../src/cloud-lite/board.mjs';
import { validateCloudLitePlan, agentInventory } from '../src/cloud-lite/protocol.mjs';
import { memberBoard } from '../src/member-board.mjs';
import { tempDir } from './support/temp-dir.mjs';

const MINUTE = 60000;
const policy = { mode: 'review-only', reason: 'The reviewer reads it.' };
const AGENTS = [{ id: 'lead', role: 'coordinator' }, { id: 'b1', parentId: 'lead' }, { id: 'b2', parentId: 'lead' }, { id: 'b3', parentId: 'lead' }, { id: 'rev', role: 'verifier', parentId: 'lead' },
  { id: 'lead2', role: 'coordinator' }, { id: 'w1', parentId: 'lead2' }, { id: 'rev2', role: 'verifier', parentId: 'lead2' }];
const RULES = 'Work on current main. Hand in SWARM.patch and SWARM_VERIFY.md.';
const part = (id, dependsOn = [], extra = {}) => ({ id, title: `The ${id} section`, problem: `Write the ${id} section of the guide.`, acceptance: `The ${id} section explains ${id}.`,
  test: `test/${id}.test.mjs checks the ${id} section`, ...(dependsOn.length ? { dependsOn } : {}), ...extra });
const GUIDE = [part('intro'), part('setup', ['intro']), part('faq', ['intro']), part('usage', ['setup'])];

/** One team (lead with b1, b2, b3 and rev) and another (lead2 with w1 and rev2), on a board whose clock the test moves. */
function board(prefix) {
  const dir = tempDir(prefix), database = join(dir, 'team.sqlite');
  new Factory(database).createSwarm({ mission: 'Write a guide', agents: AGENTS });
  let now = Date.now();
  const workflow = new FactoryWorkflow(database, { clock: () => now });
  let hands = 0;
  /** The owner of a task claims it and hands in one file; the same text gives the same files. */
  const handIn = (taskId, text = `${taskId}\n`, resolvedFindings) => {
    const owner = workflow.getTask(taskId).assignee, work = join(dir, `work-${++hands}`);
    mkdirSync(work);
    writeFileSync(join(work, 'page.md'), text);
    const frozen = captureWorkspace(workflow.artifacts, work, { paths: ['page.md'] });
    if (workflow.getTask(taskId).status === 'revision_required') workflow.revise(taskId, owner);
    workflow.claim(taskId, owner);
    return workflow.submit(taskId, owner, { submissionId: `${taskId}-h${hands}`, source: frozen.source, artifacts: frozen.artifacts, summary: `${taskId} as written.`, resolvedFindings });
  };
  const accept = (taskId, text) => { const candidate = handIn(taskId, text); return workflow.review(candidate.id, workflow.getTask(taskId).reviewerId, { accepted: true, rationale: 'Good.' }); };
  const reject = (taskId, text) => { const candidate = handIn(taskId, text, workflow.getTask(taskId).candidate ? workflow.getTask(taskId).review?.findings?.map(f => f.id) : undefined);
    return workflow.review(candidate.id, workflow.getTask(taskId).reviewerId, { accepted: false, rationale: 'Not yet.', findings: [{ id: `f${hands}`, requirement: 'acceptance', description: 'Missing.' }] }); };
  workflow.createTask({ taskId: 'guide', assignee: 'lead', reviewerId: 'rev', problem: 'Write the whole guide.', acceptance: 'Every section is written.', verificationPolicy: policy, partInstructions: RULES });
  workflow.claim('guide', 'lead');
  const plan = (input, actor = 'lead') => callWorkflowTool(workflow, actor, 'factory_plan_parts', { parentTask: 'guide', parts: GUIDE, ...input }, { supervisor: actor === 'root' });
  const parts = () => Object.fromEntries(workflow.partPlan('guide').parts.map(item => [item.id, [item.status, item.assignee ?? null, item.attempt]]));
  const events = (types, filter = {}) => workflow.events({ limit: 500, ...filter }).events.filter(event => types.includes(event.type));
  return { dir, workflow, handIn, accept, reject, plan, parts, events, later: minutes => { now += minutes * MINUTE; return now; } };
}

test('a lead splits a large task: parts start once what they build on is accepted, each with one point and its test, and the lead integrates when all are done', t => {
  const f = board('factory-parts-flow-'), w = f.workflow;
  t.after(() => w.close());
  assert.ok(workflowTools.some(tool => tool.name === 'factory_plan_parts') && cloudBoardTools.some(tool => tool.name === 'factory_plan_parts'));
  const planned = f.plan();
  assert.equal(planned.status, 'working');
  assert.deepEqual(planned.parts.map(item => [item.id, item.wave]), [['intro', 1], ['setup', 2], ['faq', 2], ['usage', 3], ['together', 4]]);
  assert.deepEqual(f.parts(), { intro: ['running', 'b1', 1], setup: ['planned', null, 0], faq: ['planned', null, 0], usage: ['planned', null, 0], together: ['planned', null, 0] },
    'only the part that builds on nothing starts');
  assert.deepEqual(f.plan(), planned, 'the same plan again returns it as it stands');

  const intro = w.getTask('guide.intro');
  assert.equal(intro.parentTask, 'guide');
  assert.equal(intro.reviewerId, 'rev');
  assert.deepEqual(intro.part, { parentTask: 'guide', id: 'intro', attempt: 1, current: true });
  assert.match(intro.problem, /^Part "intro" of guide: The intro section\n\nWrite the intro section of the guide\.\n\nDone when: The intro section explains intro\.\nTest that proves it: test\/intro\.test\.mjs checks the intro section/);
  assert.match(intro.problem, /How to work \(every part of this job\):\nWork on current main\. Hand in SWARM\.patch and SWARM_VERIFY\.md\.$/, "the parent's partInstructions reach every part");
  assert.deepEqual(intro.checklist.items.map(item => item.content), ['Read the part and the work it builds on', 'Built this part only', 'Test written and passing: test/intro.test.mjs checks the intro section', 'Handed in']);
  assert.deepEqual(w.nextActions('lead'), [], 'the lead waits for its parts');
  assert.deepEqual(w.nextActions('b1').map(action => [action.taskId, action.action]), [['guide.intro', 'claim']]);

  f.accept('guide.intro');
  assert.deepEqual(f.parts(), { intro: ['done', 'b1', 1], setup: ['running', 'b1', 1], faq: ['running', 'b2', 1], usage: ['planned', null, 0], together: ['planned', null, 0] });
  assert.match(w.getTask('guide.setup').problem, /This part builds on accepted parts; read their files with factory_candidate_files:\n- intro \(The intro section\): candidate guide\.intro-h1 \(task guide\.intro\)/);
  assert.equal(f.events(['dependency_ready'], { actor: 'lead' }).length, 0, 'the lead is not woken part by part');
  f.accept('guide.setup');
  f.accept('guide.faq');
  f.accept('guide.usage');
  assert.deepEqual(f.parts().together, ['running', 'b1', 1]);
  const together = w.getTask('guide.together');
  for (const id of ['intro', 'setup', 'faq', 'usage']) assert.match(together.problem, new RegExp(`- ${id} \\(The ${id} section\\): done when The ${id} section explains ${id}\\. Test: test/${id}\\.test\\.mjs checks the ${id} section Accepted work: candidate guide\\.${id}-h\\d \\(task guide\\.${id}\\)\\.`));
  assert.deepEqual(w.nextActions('lead'), []);
  assert.throws(() => f.handIn('guide'), /Integrate once every part is finished\. Still open: together \(being worked on\)\./);
  f.accept('guide.together');

  const done = w.partPlan('guide');
  assert.equal(done.status, 'done');
  assert.deepEqual(done.counts, { planned: 0, running: 0, done: 5, 'needs-check': 0, failed: 0, dropped: 0 });
  const woken = f.events(['dependency_ready'], { actor: 'lead' });
  assert.equal(woken.length, 1);
  assert.equal(woken[0].body.parts, 'done');
  assert.deepEqual(w.nextActions('lead').map(action => [action.taskId, action.action]), [['guide', 'integrate']]);
  const whole = f.handIn('guide');
  assert.deepEqual(whole.contributions.map(item => item.taskId).sort(), ['guide.faq', 'guide.intro', 'guide.setup', 'guide.together', 'guide.usage']);
  const packet = w.reviewPacket(whole.id);
  assert.deepEqual(packet.parts.map(item => [item.id, item.test]), GUIDE.map(item => [item.id, item.test]));
  assert.match(packet.instructions, /This job was built in 4 parts: check each part's acceptance and run each part's test on this integrated result\./);
  assert.deepEqual(f.events(['part_started']).map(event => event.body.taskId), ['guide.intro', 'guide.setup', 'guide.faq', 'guide.usage', 'guide.together']);
});

test('a part that fails is tried again alone by a builder who has not tried it; with no tries left the plan waits and the lead is told; redo gives it fresh tries', t => {
  const f = board('factory-parts-retry-'), w = f.workflow;
  t.after(() => w.close());
  f.plan({ partMinutes: 60, maxAttempts: 2, finalCheck: false });
  assert.equal(w.getTask('guide.intro').maxTaskMinutes, 60);
  w.claim('guide.intro', 'b1');
  f.later(60);
  const first = w.enforceLimits().released;
  assert.deepEqual(first.map(release => [release.taskId, release.rule, release.from, release.to]), [['guide.intro', 'time-limit', 'b1', 'next-attempt']]);
  assert.throws(() => f.handIn('guide.intro'), /guide\.intro was taken from b1: no accepted hand-in 1 hour after it was given to b1\. Another builder tries this part now\./);
  assert.deepEqual(f.parts(), { intro: ['running', 'b2', 2], setup: ['planned', null, 0], faq: ['planned', null, 0], usage: ['planned', null, 0] }, 'only the failed part is tried again');
  const second = w.getTask('guide.intro.a2');
  assert.match(second.problem, /Attempt 2\. Why this part is done again: no accepted hand-in 1 hour after it was given to b1\. Start from this text; do not wait for whoever had it before\./);
  assert.deepEqual(w.getTask('guide.intro').part, { parentTask: 'guide', id: 'intro', attempt: 1, current: false });
  assert.deepEqual([memberBoard(w, 'b1').open, memberBoard(w, 'b1').actions], [1, []], 'the replaced attempt is not open work; only its lead\'s job still keeps b1 around');
  assert.deepEqual(f.events(['part_retry']).map(event => [event.body.part, event.body.attempt]), [['intro', 1]]);

  f.later(60);
  assert.deepEqual(w.enforceLimits().released.map(release => [release.taskId, release.to]), [['guide.intro.a2', 'supervisor']]);
  const blocked = w.partPlan('guide');
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.reason, 'part intro did not finish after 2 tries: no accepted hand-in 1 hour after it was given to b2');
  assert.deepEqual(f.events(['parts_blocked'], { actor: 'lead' }).map(event => event.body.reason), [blocked.reason]);
  assert.deepEqual(w.nextActions('lead').map(action => [action.taskId, action.action, action.reason]), [['guide', 'parts_blocked', blocked.reason]],
    'a stuck plan is the lead\'s next action, so its own limits count again');

  assert.throws(() => callWorkflowTool(w, 'b1', 'factory_plan_parts', { action: 'redo', parentTask: 'guide', part: 'intro', reason: 'try again' }), /Only lead, who owns guide, or the supervisor has a part done again\./);
  callWorkflowTool(w, 'lead', 'factory_plan_parts', { action: 'redo', parentTask: 'guide', part: 'intro', reason: 'the section is short; a fresh builder can do it' });
  assert.deepEqual(f.parts().intro, ['running', 'b3', 3], 'a fresh set of tries, with the builder who has not tried it');
  assert.equal(w.partPlan('guide').status, 'working');
  assert.match(w.getTask('guide.intro.a3').problem, /Why this part is done again: lead asked for it: the section is short; a fresh builder can do it\./);
  for (const id of ['guide.intro.a3', 'guide.setup', 'guide.faq', 'guide.usage']) f.accept(id);
  assert.equal(w.partPlan('guide').status, 'done');
  const whole = f.handIn('guide');
  assert.deepEqual(whole.contributions.map(item => item.taskId).sort(), ['guide.faq', 'guide.intro.a3', 'guide.setup', 'guide.usage'], 'the replaced attempts do not count');
});

test('an attempt sent back too often goes to another builder; a builder that answers every nudge but never hands in loses its part', t => {
  const f = board('factory-parts-rejected-'), w = f.workflow;
  t.after(() => w.close());
  f.plan({ maxRejections: 2, maxIdleTurns: 3, finalCheck: false });
  f.reject('guide.intro');
  assert.deepEqual(f.parts().intro, ['running', 'b1', 1], 'one rejection is a normal revision');
  f.reject('guide.intro');
  assert.deepEqual(f.parts().intro, ['running', 'b2', 2]);
  assert.deepEqual(w.getTask('guide.intro').releases.map(release => [release.rule, release.reason, release.to]), [['rejected', 'its reviewer sent it back 2 times', 'next-attempt']]);

  // the 13 Dec case: turn after turn, no hand-in and no checklist item done
  for (let turn = 1; turn <= 3; turn++) w.recordTurn('b2', { turnId: `b2-${turn}` });
  assert.deepEqual(f.parts().intro, ['running', 'b3', 3]);
  assert.equal(w.getTask('guide.intro.a2').releases[0].rule, 'no-progress');
  // ticking checklist items off is progress: a working builder keeps its part
  for (let turn = 1; turn <= 6; turn++) {
    w.reportProgress('guide.intro.a3', 'b3', w.getTask('guide.intro.a3').checklist.items.map((item, i) => ({ content: item.content, status: i < Math.ceil(turn / 2) ? 'done' : 'pending' })));
    w.recordTurn('b3', { turnId: `b3-${turn}` });
  }
  assert.deepEqual(f.parts().intro, ['running', 'b3', 3]);
});

test('re-checks are incremental: a part done again with a different result sends what built on it to a new check; the same result changes nothing', t => {
  const f = board('factory-parts-recheck-'), w = f.workflow;
  t.after(() => w.close());
  f.plan();
  for (const id of ['intro', 'setup', 'faq', 'usage', 'together']) f.accept(`guide.${id}`, `${id} v1\n`);
  assert.equal(w.partPlan('guide').status, 'done');

  // the same result: nothing needs a new check (early cutoff)
  callWorkflowTool(w, 'lead', 'factory_plan_parts', { action: 'redo', parentTask: 'guide', part: 'intro', reason: 'check the wording' });
  assert.deepEqual(w.nextActions('lead'), [], 'the lead waits again');
  f.accept('guide.intro.a2', 'intro v1\n');
  assert.equal(w.partPlan('guide').status, 'done');
  assert.equal(f.events(['dependency_ready'], { actor: 'lead' }).length, 2, 'woken again once all is done');

  // a different result: setup, faq and the check of all parts together need a new check; usage did not read intro
  callWorkflowTool(w, 'lead', 'factory_plan_parts', { action: 'redo', parentTask: 'guide', part: 'intro', reason: 'the review of the whole found the intro wrong' });
  f.accept('guide.intro.a3', 'intro v2\n');
  assert.deepEqual(f.parts(), { intro: ['done', 'b3', 3], setup: ['running', 'b2', 2], faq: ['running', 'b1', 2], usage: ['done', 'b1', 1], together: ['needs-check', 'b1', 1] },
    'each new check goes to a builder who has not built that part');
  const check = w.getTask('guide.setup.a2');
  assert.match(check.problem, /A new check: intro changed after this part was accepted\. Its last accepted work is candidate guide\.setup-h\d+ \(task guide\.setup\): start from it/);
  assert.deepEqual(w.partPlan('guide').parts.find(item => item.id === 'together').staleBecause, ['intro']);
  // setup comes out the same, so usage, which read setup, needs no new check
  f.accept('guide.setup.a2', 'setup v1\n');
  assert.equal(w.partPlan('guide').parts.find(item => item.id === 'usage').status, 'done');
  f.accept('guide.faq.a2', 'faq v2\n');
  assert.deepEqual(f.parts().together, ['running', 'b2', 2], 'all parts are checked together again last');
  f.accept('guide.together.a2', 'together v2\n');
  assert.equal(w.partPlan('guide').status, 'done');
  const whole = f.handIn('guide');
  assert.deepEqual(whole.contributions.map(item => item.taskId).sort(), ['guide.faq.a2', 'guide.intro.a3', 'guide.setup.a2', 'guide.together.a2', 'guide.usage']);
});

test('one budget for all parts: each attempt gets a fair share of the minutes left as its time limit, and attempts in all are counted', t => {
  const f = board('factory-parts-budget-'), w = f.workflow;
  t.after(() => w.close());
  const parts = [part('a'), part('b'), part('c', ['a'])];
  f.plan({ parts, budget: { minutes: 120 }, minPartMinutes: 25, maxParallel: 2 });
  // four parts to do (a, b, c and the check together): a gets 120 / 4, b gets the rest after what a holds / 3
  assert.equal(w.getTask('guide.a').maxTaskMinutes, 30);
  assert.equal(w.getTask('guide.b').maxTaskMinutes, 30);
  assert.deepEqual(w.partPlan('guide').budget, { minutes: { limit: 120, spent: 0, reserved: 60, left: 60 } });
  f.later(10);
  f.accept('guide.a');
  // 10 spent, 30 held by b: 80 left for c and the check together
  assert.equal(w.getTask('guide.c').maxTaskMinutes, 40);
  f.later(20);
  assert.deepEqual(w.enforceLimits().released.map(release => release.taskId), ['guide.b']);
  // b may try again, but 120 - 40 spent - 40 held by c leaves 40 for two parts: 20 each, less than 25, so it waits for c
  assert.deepEqual(f.parts().b, ['planned', 'b2', 1]);
  assert.equal(w.partPlan('guide').status, 'working', 'while c works, the plan waits rather than giving up');
  f.later(20);
  assert.deepEqual(w.enforceLimits().released.map(release => release.taskId), ['guide.c']);
  const blocked = w.partPlan('guide');
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.reason, 'no part can start: its budget has 40 of 120 minutes left, and a part needs at least 25');
  assert.deepEqual(blocked.spent, { minutes: 80, attempts: 3 });

  assert.throws(() => callWorkflowTool(w, 'lead', 'factory_plan_parts', { action: 'budget', parentTask: 'guide', budget: { minutes: 300 } }), /Only the supervisor changes the budget of a plan\./);
  callWorkflowTool(w, 'root', 'factory_plan_parts', { action: 'budget', parentTask: 'guide', budget: { minutes: 300, attempts: 5 } }, { supervisor: true });
  assert.deepEqual(Object.fromEntries(Object.entries(f.parts()).map(([id, [status, , attempt]]) => [id, [status, attempt]])), { a: ['done', 1], b: ['running', 2], c: ['running', 2], together: ['planned', 0] });
  assert.equal(w.getTask('guide.b.a2').maxTaskMinutes, 73, '(300 - 80) / 3, rounded down');
  f.accept('guide.b.a2');
  f.accept('guide.c.a2');
  assert.equal(w.partPlan('guide').status, 'blocked', 'a sixth attempt would go past the budget');
  assert.equal(w.partPlan('guide').reason, 'no part can start: all 5 attempts of its budget are used');
});

test('a plan is refused in plain words until each part is one concrete point with its acceptance and its test', t => {
  const f = board('factory-parts-refused-'), w = f.workflow;
  t.after(() => w.close());
  const refused = (input, actor) => { try { f.plan(input, actor); } catch (error) { return error.message; } assert.fail('the plan was accepted'); };
  assert.match(refused({ parts: [part('one')] }), /A plan has 2 to 50 parts; give one small job to a builder directly with factory_assign\./);
  const bullets = Array.from({ length: 8 }, (_, i) => `- point ${i + 1}`).join('\n');
  assert.equal(listItems(bullets), 8);
  const message = refused({ parts: [part('whole', [], { problem: `Build all of it:\n${bullets}`, test: '' }), part('more', ['missing']), part('loop', ['loop']), part('together')] });
  assert.match(message, /^The plan needs changes: /);
  assert.match(message, /Part whole lists 8 points\. One part is one concrete point; make a part of each\./);
  assert.match(message, /Part whole needs a test: the test that proves it is done/);
  assert.match(message, /"together" is the name of the last check of all parts together/);
  assert.match(refused({ parts: [part('long', [], { problem: 'x'.repeat(1600) }), part('b')] }), /Part long is too long \(1600 characters, at most 1500\)\. One part is one concrete point; split it further\./);
  assert.match(refused({ parts: [part('a', ['b']), part('b', ['a'])] }), /Parts a, b build on each other in a circle; make them one part, or say which comes first\./);
  assert.match(refused({ parts: [part('a', ['nope']), part('b')] }), /Part a builds on nope, which is not a part of this plan\./);
  assert.match(refused({}, 'b1'), /Only lead, who owns guide, or the supervisor splits it into parts\./);
  assert.match(refused({ builders: ['w1'] }), /builders may name only your own team; w1 is not in it\./);
  assert.equal(w.listTasks().length, 1, 'nothing was given out');

  f.plan({ finalCheck: false });
  assert.match(refused({ finalCheck: false, parts: GUIDE.slice(0, 3) }), /guide already has another plan\. Read it with factory_plan_parts \{action:"get", parentTask:"guide"\}/);
  assert.throws(() => callWorkflowTool(w, 'b1', 'factory_plan_parts', { parentTask: 'guide.intro', parts: GUIDE }), /guide\.intro is already one part of guide: build it as it is/);
  // the supervisor may plan any task and name any builders
  w.createTask({ taskId: 'other', assignee: 'lead2', reviewerId: 'rev2', problem: 'Another guide.', acceptance: 'Written.', verificationPolicy: policy });
  callWorkflowTool(w, 'root', 'factory_plan_parts', { parentTask: 'other', parts: [part('x'), part('y')], builders: ['w1', 'b3'], maxParallel: 2 }, { supervisor: true });
  assert.deepEqual(w.partPlan('other').parts.map(item => [item.id, item.assignee]), [['x', 'w1'], ['y', 'b3'], ['together', undefined]]);
  assert.equal(w.getTask('other.y').reviewerId, 'rev', "each builder's own team reviews its part");
});

test('the parts of a paused task stop with it and go on when it is resumed', t => {
  const f = board('factory-parts-paused-'), w = f.workflow;
  t.after(() => w.close());
  f.plan({ partMinutes: 60 });
  w.claim('guide.intro', 'b1');
  w.pauseTask('guide', true);
  assert.equal(w.getTask('guide.intro').status, 'paused');
  f.later(500);
  assert.deepEqual(w.enforceLimits().released, [], 'a held part is not released');
  w.pauseTask('guide', false);
  assert.equal(w.getTask('guide.intro').paused, false);
  assert.equal(w.getTask('guide.intro').limitState.since, f.later(0), 'its time starts afresh');
  f.accept('guide.intro');
  assert.deepEqual(f.parts().setup.slice(0, 1), ['running']);
});

test('cloud board: the supervisor sets the rules and limits of the parts, the lead only lists them with its own machine\'s builders, and a builder\'s idle turns hand its part to the other builder', t => {
  const plan = validateCloudLitePlan({ runId: 'parts-test', app: 'parts-test', goal: 'Build a big milestone', machines: 2, agentsPerMachine: 4, workflow: 'verified-v1' });
  const credentials = Object.fromEntries(agentInventory(plan).map(agent => [agent.id, `private-token-${agent.id}`]));
  const board = new CloudLiteBoard(join(tempDir('factory-parts-cloud-'), 'board.sqlite'), { plan, credentials, operatorToken: 'private-operator-token' });
  t.after(() => board.close());
  const operator = board.authenticate('private-operator-token'), lead = board.authenticate(credentials['m0-a0']), builder = board.authenticate(credentials['m0-a1']);
  const milestoneTask = { taskId: 'velita-12', assignee: 'm0-a0', problem: 'The first minute: spark, touch, awakening, greeting.', acceptance: 'Every point of the issue is met.',
    verificationPolicy: policy, partInstructions: RULES, maxTaskMinutes: 600 };
  assert.throws(() => board.call(operator, 'factory_assign', { ...milestoneTask, partDefaults: { maxIdleTurns: 0, colour: 'red' } }),
    /^TypeError: partDefaults needs changes: colour is not a plan option \(.*\)\. maxIdleTurns is a whole number from 1 to 10000\.$/);
  board.call(operator, 'factory_assign', { ...milestoneTask, partDefaults: { maxIdleTurns: 2, partMinutes: 240, budget: { minutes: 600 } } });
  assert.throws(() => board.call(lead, 'factory_plan_parts', { parentTask: 'velita-12', parts: [part('spark'), part('touch')], builders: ['m0-a1', 'm1-a1'] }), /builders may name only your own team; m1-a1 is not in it/);
  // the lead only lists the parts; a looser limit of its own does not override the supervisor's
  board.call(lead, 'factory_plan_parts', { parentTask: 'velita-12', parts: [part('spark'), part('touch'), part('greeting', ['spark'])], maxIdleTurns: 50, finalCheck: false });
  const options = board.call(lead, 'factory_plan_parts', { action: 'get', parentTask: 'velita-12' }).options;
  assert.deepEqual([options.maxIdleTurns, options.partMinutes], [2, 240]);
  assert.equal(board.workflow.getTask('velita-12.spark').maxIdleTurns, 2);
  assert.equal(board.workflow.getTask('velita-12.spark').maxTaskMinutes, 200, 'a fair share of the 600 minutes for three parts');
  assert.match(board.workflow.getTask('velita-12.spark').problem, /How to work \(every part of this job\):\nWork on current main\./);
  const parts = () => Object.fromEntries(board.snapshot().workflows.find(item => item.taskId === 'velita-12').parts.parts.map(item => [item.id, [item.status, item.assignee ?? null]]));
  assert.deepEqual(parts(), { spark: ['running', 'm0-a1'], touch: ['running', 'm0-a2'], greeting: ['planned', null] });
  assert.equal(board.workflow.getTask('velita-12.spark').reviewerId, 'm0-a3');

  const threadId = '01a1390d-1da9-76a1-0a6e-af0c060ec3a4', turn = n => `01a1390e-1da9-76a1-0a6e-af0c060ec3a${n}`;
  board.registerSession('m0-a1', threadId);
  board.trace(builder, [1, 2].flatMap(n => [{ seq: n * 2 - 1, kind: 'turn/started', body: { threadId, turn: { id: turn(n) } } }, { seq: n * 2, kind: 'turn/completed', body: { threadId, turn: { id: turn(n), status: 'completed' } } }]));
  assert.deepEqual(parts(), { spark: ['running', 'm0-a2'], touch: ['running', 'm0-a2'], greeting: ['planned', null] }, 'the other builder tries the part that did not move');
  const milestone = board.workflow.getTask('velita-12');
  assert.deepEqual([milestone.assignee, milestone.paused, milestone.releases], ['m0-a0', false, undefined], 'the milestone itself waits for its parts and keeps its owner');
});
