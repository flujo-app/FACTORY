import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { FactoryWorkflow, captureWorkspace } from '../src/workflows/index.mjs';
import { memberBoard } from '../src/member-board.mjs';
import { callWorkflowTool } from '../src/workflows/tools.mjs';
import { Factory, FactoryControl, FactoryTeam, LocalWorkers, jobBoardGuide, localBoard, localWorkerPrompt } from '../src/public-sdk.mjs';
import { startPresentationServer } from '../src/presentation.mjs';
import { tempDir } from './support/temp-dir.mjs';

const mcp = process.env.FACTORY_TEST_MCP ?? fileURLToPath(new URL('../bin/factory-mcp.mjs', import.meta.url));
const mailAgent = fileURLToPath(new URL('./fixtures/mail-agent.mjs', import.meta.url));
const fake = fileURLToPath(new URL('./fixtures/fake-worker.mjs', import.meta.url));
const boardModule = pathToFileURL(fileURLToPath(new URL('../src/local-board.mjs', import.meta.url))).href;
const sleep = ms => new Promise(done => setTimeout(done, ms));
const policy = { mode: 'review-only', reason: 'The reviewer reads it.' };
const VIEWER = '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff';
async function until(check, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) { const value = await check(); if (value || Date.now() > end) return value; await sleep(50); }
}
/** A lead with two builders and a reviewer, and a second lead with one worker of its own. */
function teamBoard(prefix) {
  const dir = tempDir(prefix);
  const database = join(dir, 'team.sqlite');
  const team = new FactoryTeam(database);
  team.create({ mission: 'Write a small guide', agents: [{ id: 'lead', role: 'coordinator' }, { id: 'b1', parentId: 'lead' }, { id: 'b2', parentId: 'lead' },
    { id: 'rev', role: 'verifier', parentId: 'lead' }, { id: 'lead2', role: 'coordinator' }, { id: 'w1', parentId: 'lead2' }, { id: 'rev2', role: 'verifier', parentId: 'lead2' }] });
  return { dir, database, team };
}

test('team messages follow the team rules, arrive unread, are marked read and can be answered', async t => {
  const { team } = teamBoard('factory-team-messages-');
  t.after(() => team.close());
  const [b1, b2, rev, lead, w1, root] = ['b1', 'b2', 'rev', 'lead', 'w1', 'root'].map(id => team.member(id));
  const sent = await b1.call('factory_message', { recipient: 'b2', text: 'Which section is mine?', kind: 'question', messageId: 'q1' });
  assert.deepEqual(sent, { messageId: 'q1', audience: 'direct', delivered: ['b2'], duplicate: false, kind: 'question' });
  assert.equal((await b1.call('factory_message', { recipient: 'b2', text: 'Which section is mine?', kind: 'question', messageId: 'q1' })).duplicate, true, 'a retry is not delivered twice');
  assert.equal(b2.pending().unread, 1);
  assert.deepEqual(b2.pending().actions, [{ action: 'read_messages', unread: 1 }]);
  const inbox = await b2.call('factory_inbox', {});
  assert.equal(inbox.unread, 0);
  assert.equal(inbox.messages.length, 1);
  assert.deepEqual({ ...inbox.messages[0], sentAt: undefined }, { messageId: 'q1', from: 'b1', to: 'b2', text: 'Which section is mine?', kind: 'question', sentAt: undefined, read: true });
  assert.deepEqual((await b2.call('factory_inbox', {})).messages, [], 'read messages are not shown again');
  assert.equal((await b2.call('factory_inbox', { unreadOnly: false })).messages[0].read, true);

  // An answer without a recipient goes to whoever asked.
  const answer = await b2.call('factory_message', { replyTo: 'q1', text: 'You write the introduction.', kind: 'answer' });
  assert.deepEqual(answer.delivered, ['b1']);
  const [reply] = (await b1.call('factory_inbox', { markRead: false })).messages;
  assert.equal(reply.replyTo, 'q1');
  assert.equal(reply.read, false, 'markRead false leaves it unread');
  assert.equal((await b1.call('factory_inbox', { markRead: [reply.messageId] })).unread, 0);
  await assert.rejects(b1.call('factory_message', { replyTo: 'nope', text: 'hm' }), /no message nope/);

  // "team" reaches the lead and every team-mate; @b2 points it at b2, who sees it first.
  await rev.call('factory_message', { recipient: 'b2', text: 'An older message that does not mention b2.' });
  const everyone = await b1.call('factory_message', { recipient: 'team', text: 'Draft is up, @b2 please check the outline.', kind: 'progress' });
  assert.deepEqual(everyone.delivered.sort(), ['b2', 'lead', 'rev']);
  assert.deepEqual(everyone.mentions, ['b2']);
  await w1.call('factory_message', { recipient: 'lead2', text: 'unrelated' });
  const forB2 = await team.member('b2').call('factory_inbox', {});
  assert.equal(forB2.messages.length, 2);
  assert.equal(forB2.messages[0].mentioned, true, 'the message that mentions b2 comes first');
  assert.equal(forB2.messages[0].to, 'team');
  assert.equal(forB2.messages[1].from, 'rev');
  assert.equal((await lead.call('factory_inbox', {})).messages[0].mentioned, false);

  // A worker never reaches another team; leads reach other leads; anyone reaches root, and root reaches everyone.
  await assert.rejects(b1.call('factory_message', { recipient: 'w1', text: 'hi' }), error => error.code === 'MESSAGE_SCOPE' && /You may message: team, .*b2/.test(error.message));
  await assert.rejects(b1.call('factory_message', { recipient: 'nobody', text: 'hi' }), /Unknown recipient "nobody"/);
  await assert.rejects(b1.call('factory_message', { recipient: 'b2', text: 'hi', kind: 'gossip' }), /Use one of: question, answer, progress, blocker, handoff/);
  assert.deepEqual((await lead.call('factory_message', { recipient: 'lead2', text: 'Leads may talk.' })).delivered, ['lead2']);
  assert.deepEqual((await b1.call('factory_message', { recipient: 'root', text: 'I am blocked on the style guide.', kind: 'blocker' })).delivered, ['root']);
  assert.deepEqual((await b1.call('factory_message', { recipient: 'lead', text: 'Ask the lead.' })).delivered, ['lead']);
  const rootMail = await root.call('factory_inbox', {});
  assert.equal(rootMail.messages.find(message => message.kind === 'blocker').from, 'b1');
  const all = await root.call('factory_message', { recipient: 'team', text: 'Stand-up in five.' });
  assert.deepEqual(all.delivered.sort(), ['b1', 'b2', 'lead', 'lead2', 'rev', 'rev2', 'w1']);
  // Open models nest the text: it still arrives.
  assert.equal((await b2.call('factory_message', { recipient: 'b1', message: { text: 'nested text' } })).delivered[0], 'b1');
  // factory_status shows who has unread mail, and "next" says so.
  assert.ok((await root.call('factory_status')).unreadMessages.w1 >= 1);
  assert.equal((await w1.call('factory_workflow', { action: 'next' })).unreadMessages, 1);
});

test('a message of any length arrives whole: the inbox shows its start, how long it is and how to read on', async t => {
  const { team, database } = teamBoard('factory-long-message-');
  t.after(() => team.close());
  const [root, lead, b1, b2] = ['root', 'lead', 'b1', 'b2'].map(id => team.member(id));
  const five = `${'0123456789 \u{1F9C1} word\n'.repeat(5 * 1024 * 1024 / 20)}the end`;
  assert.ok(Buffer.byteLength(five) > 5 * 1024 * 1024);
  await root.call('factory_message', { recipient: 'b1', text: five, messageId: 'long' });
  await lead.call('factory_message', { recipient: 'team', text: five, messageId: 'all' });
  await assert.rejects(root.call('factory_message', { recipient: 'b1', text: `${five}.`, messageId: 'long' }), { code: 'CONFLICT' });
  assert.equal((await root.call('factory_message', { recipient: 'b1', text: five, messageId: 'long' })).duplicate, true);

  const { messages: [first] } = await b1.call('factory_inbox', { from: 'root' });
  assert.deepEqual([first.text.length, first.offset, first.size, first.done, first.nextOffset], [20001, 0, five.length, false, 20001], 'never half an emoji');
  assert.equal(first.readOn, `This message has ${five.length} characters, and these are 0 to 20001. Read on with factory_inbox {messageId:"long", from:"root", offset:20001}.`);
  let whole = first.text, part = first;
  while (!part.done) { ({ messages: [part] } = await b1.call('factory_inbox', { messageId: 'long', from: 'root', offset: part.nextOffset, length: 777777 })); whole += part.text; }
  assert.equal(whole === five, true, 'nothing is lost or doubled, also where a part ends inside an emoji');
  assert.equal((await b1.call('factory_inbox', { messageId: 'long', length: five.length })).messages[0].text === five, true, 'as much at once as the reader wants');
  for (const member of [b1, b2]) assert.deepEqual((await member.call('factory_inbox', { from: 'lead' })).messages.map(message => [message.size, message.text === five.slice(0, 20001)]), [[five.length, true]]);
  assert.deepEqual((await b1.call('factory_inbox', { from: 'root', unreadOnly: false, length: 5 })).messages.map(message => message.text), ['01234']);

  await root.call('factory_message', { recipient: 'b2', text: 'x'.repeat(20000) });
  assert.deepEqual(Object.keys((await b2.call('factory_inbox')).messages[0]).filter(key => ['offset', 'size', 'readOn'].includes(key)), [], 'one that fits is simply there');
  for (const [args, code] of [[{ messageId: 'other' }, 'MESSAGE_UNKNOWN'], [{ messageId: 'long', from: 'lead' }, 'MESSAGE_UNKNOWN'], [{ offset: 5 }, 'INVALID'], [{ messageId: 'long', offset: five.length + 1 }, 'INVALID'], [{ messageId: 'long', length: 0 }, 'INVALID']]) {
    await assert.rejects(b1.call('factory_inbox', args), { code });
  }
  await b1.call('factory_message', { replyTo: 'long', text: 'Read it all.' });
  assert.equal((await root.call('factory_inbox')).messages[0].text, 'Read it all.');
  assert.equal(new FactoryControl(database).inbox('b1')[0].payload.text === five, true);
});

test('a task text, its hand-in and its review have any length too', async t => {
  const { team } = teamBoard('factory-long-task-');
  t.after(() => team.close());
  const long = 'Every single detail. '.repeat(5 * 1024 * 1024 / 21), [root, b1, rev] = ['root', 'b1', 'rev'].map(id => team.member(id));
  const task = await root.call('factory_assign', { taskId: 'intro', assignee: 'b1', problem: long, acceptance: long, verificationPolicy: policy, partInstructions: long, checklist: Array.from({ length: 300 }, (_, item) => `${item} ${long.slice(0, 2000)}`) });
  assert.deepEqual([task.problem === long, task.acceptance === long, task.checklist.items.length], [true, true, 300]);
  await b1.call('factory_submit_workspace', { taskId: 'intro', submissionId: 'intro-1', summary: long, files: [{ path: 'long.txt', content: long.repeat(2) }] });
  const packet = await rev.call('factory_workflow', { action: 'packet', candidateId: 'intro-1' });
  assert.deepEqual([packet.problem === long, packet.candidate.summary === long], [true, true]);
  const reviewed = await rev.call('factory_review', { candidateId: 'intro-1', accepted: false, rationale: long, findings: [{ id: 'more', requirement: long, description: long }] });
  assert.equal(reviewed.review.rationale === long, true);
});

test('a board made by an older release gets read marks without losing its messages', () => {
  const database = join(tempDir('factory-team-migrate-'), 'old.sqlite');
  new Factory(database).createSwarm({ mission: 'Old board', agents: [{ id: 'a' }, { id: 'b' }] });
  const old = new FactoryControl(database);
  old.sendMessage({ sender: 'a', messageId: 'legacy', recipient: 'b', payload: { text: 'from 0.16' } });
  old.db.exec('DROP TABLE message_reads');
  old.close();
  const control = new FactoryControl(database);
  try {
    assert.equal(control.db.prepare('PRAGMA user_version').get().user_version, 1, 'the schema version is unchanged');
    assert.deepEqual(control.inbox('b').map(row => row.payload.text), ['from 0.16'], 'the full inbox is unchanged');
    assert.equal(control.inbox('b', { unreadOnly: true, markRead: true })[0].read, false);
    assert.deepEqual(control.inbox('b', { unreadOnly: true }), []);
    assert.equal(control.inbox('b').length, 1);
  } finally { control.close(); }
});

test('checklists: assigned items stay, progress shows in status, at hand-in, to the reviewer and in the observatory feed', async t => {
  const { dir, database, team } = teamBoard('factory-team-checklist-');
  t.after(() => team.close());
  const root = team.supervisor(), b1 = team.member('b1'), b2 = team.member('b2'), rev = team.member('rev');
  await root.call('factory_assign', { taskId: 'guide', assignee: 'lead', problem: 'Write the guide', acceptance: 'Two sections', verificationPolicy: policy });
  const task = await team.member('lead').call('factory_assign', { taskId: 'intro', assignee: 'b1', parentTask: 'guide', problem: 'Write the introduction',
    acceptance: 'Covers who, what and why', verificationPolicy: policy, checklist: ['Who it is for', 'What it does', 'Why it matters'] });
  assert.equal(task.checklist.summary, '0 of 3 done');
  await assert.rejects(b2.call('factory_task_progress', { taskId: 'intro', items: [{ content: 'Who it is for', status: 'done' }] }), /Only b1, who owns intro/);
  const progress = await b1.call('factory_task_progress', { taskId: 'intro', items: [{ content: 'Who it is for', status: 'done' }, { content: 'What it does', status: 'in progress' }, { content: 'A short example', status: 'pending' }] });
  assert.equal(progress.checklist.summary, '1 of 4 done');
  assert.deepEqual(progress.kept, ['Why it matters'], 'an assigned item left out is kept');
  await assert.rejects(b1.call('factory_task_progress', { taskId: 'intro', items: [{ content: 'Who it is for', status: 'maybe' }] }), /Use one of: pending, in_progress, done, cancelled/);
  const status = await root.call('factory_status');
  assert.equal(status.checklists.intro, '1 of 4 done');
  const waited = await root.call('factory_wait', { seconds: 1 });
  assert.equal(waited.tasks.find(item => item.taskId === 'intro').checklist, '1 of 4 done');
  await b1.call('factory_task_progress', { taskId: 'intro', items: [{ content: 'Who it is for', status: 'done' }, { content: 'What it does', status: 'done' }, { content: 'Why it matters', status: 'pending' }, { content: 'A short example', status: 'cancelled' }] });

  // A member with no folder of its own hands in its text directly; the open items travel with the hand-in.
  await b1.call('factory_workflow', { action: 'claim', taskId: 'intro' });
  const candidate = await b1.call('factory_submit_workspace', { taskId: 'intro', submissionId: 'intro-v1', summary: 'The introduction.', files: [{ path: 'intro.md', content: '# Introduction\n\nFor bakers.\n' }] });
  assert.deepEqual(candidate.checklist, { summary: '2 of 3 done, 1 cancelled', done: 2, total: 3, open: ['Why it matters'] });
  assert.equal((await b1.call('factory_submit_workspace', { taskId: 'intro', submissionId: 'intro-v1', summary: 'The introduction.', files: [{ path: 'intro.md', content: '# Introduction\n\nFor bakers.\n' }] })).id, 'intro-v1', 'a retry returns the same hand-in');
  const packet = await rev.call('factory_workflow', { action: 'packet', candidateId: 'intro-v1' });
  assert.match(packet.instructions, /Checklist at hand-in: 2 of 3 done, 1 cancelled\. Still open: Why it matters\./);
  assert.equal((await rev.call('factory_candidate_files', { candidateId: 'intro-v1', path: 'intro.md' })).text, '# Introduction\n\nFor bakers.\n');
  const events = (await root.call('factory_workflow_events', { limit: 100 })).events;
  assert.deepEqual(events.find(event => event.type === 'candidate_submitted').body.openItems, ['Why it matters']);

  const server = await startPresentationServer({ databasePath: database, factoryId: 'team', token: VIEWER, port: 0 });
  t.after(() => new Promise(done => { server.closeAllConnections(); server.close(done); }));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/v1/snapshot`, { headers: { Authorization: `Bearer ${VIEWER}` } });
  const snapshot = (await response.json()).snapshot;
  assert.deepEqual(snapshot.tasks.find(item => item.id === 'intro').checklist, { done: 2, total: 3 });
  assert.equal(snapshot.tasks.find(item => item.id === 'guide').checklist, undefined);
  assert.ok(dir);
});

test('an app hosting the team in its own process offers each member exactly the tools and text factory-mcp offers', async t => {
  const { database, team } = teamBoard('factory-team-parity-');
  t.after(() => team.close());
  for (const actor of ['root', 'b1', 'rev']) {
    const client = new Client({ name: 'parity-test', version: '1.0.0' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [mcp, database, ...(actor === 'root' ? [] : ['--actor', actor])] }));
    try {
      const listed = (await client.listTools()).tools.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, ...(annotations ? { annotations } : {}) }));
      const handle = actor === 'root' ? team.supervisor() : team.member(actor);
      assert.deepEqual(handle.tools.map(({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, ...(annotations ? { annotations } : {}) })), listed, actor);
      assert.equal(handle.instructions, client.getInstructions());
      if (actor !== 'root') {
        assert.equal(listed.some(tool => tool.name === 'factory_start_worker'), false);
        for (const name of ['factory_message', 'factory_inbox', 'factory_task_progress', 'factory_workflow']) assert.ok(listed.some(tool => tool.name === name), name);
        // The same check refuses the same call, in both.
        const refused = await client.callTool({ name: 'factory_create', arguments: { mission: 'x' } });
        assert.equal(refused.isError, true);
        await assert.rejects(handle.call('factory_create', { mission: 'x' }), new RegExp(refused.content[0].text));
      }
    } finally { await client.close(); }
  }
  assert.throws(() => team.member('stranger'), /no agent "stranger"/);
  assert.match(team.member('b1').prompt({ instructions: 'Write for bakers.' }), /^You are b1, one agent of a FACTORY team[\s\S]*factory_message[\s\S]*You build\.[\s\S]*Write for bakers\.$/);
});

test('the change feed reports changes from this process and from other processes, and wakes members waiting for work', async t => {
  const { dir, database, team } = teamBoard('factory-team-feed-');
  t.after(() => team.close());
  const seen = [];
  const stop = team.subscribe(batch => seen.push(...batch.events));
  t.after(stop);
  const root = team.supervisor(), lead = team.member('lead'), b1 = team.member('b1'), rev = team.member('rev');
  assert.equal(b1.pending().done, true, 'nothing is open for anyone yet');

  // b1 waits without using any AI; root's job for the lead keeps it on call, the lead's task wakes it.
  await root.call('factory_assign', { taskId: 'guide', assignee: 'lead', problem: 'Write the guide', acceptance: 'One section', verificationPolicy: policy });
  const waiting = b1.waitForWork();
  let woke = false; waiting.then(() => { woke = true; });
  await sleep(300);
  assert.equal(woke, false);
  await lead.call('factory_workflow', { action: 'claim', taskId: 'guide' });
  await lead.call('factory_assign', { taskId: 'part', assignee: 'b1', parentTask: 'guide', problem: 'Write the section', acceptance: 'A section', verificationPolicy: policy });
  const work = await waiting;
  assert.equal(work.reason, 'work');
  assert.deepEqual(work.actions, [{ taskId: 'part', action: 'claim', candidateId: null }]);
  assert.ok(await until(() => seen.some(event => event.topic === 'task' && event.type === 'assignment_available' && event.taskId === 'part')));

  // A message written by another process (an outside worker, or another app) reaches the feed and wakes b1.
  const mail = b1.waitForWork({ nudgeMs: 60000 });
  const writer = spawn(process.execPath, ['--input-type=module', '-e', `
    import { localBoard } from ${JSON.stringify(boardModule)};
    await localBoard(process.argv.at(-1), { actor: 'b2' }).call('factory_message', { recipient: 'b1', text: 'Use short sentences.', kind: 'progress' });`, database], { stdio: 'inherit' });
  await once(writer, 'exit');
  const woken = await mail;
  assert.equal(woken.reason, 'work');
  assert.deepEqual(woken.actions.at(-1), { action: 'read_messages', unread: 1 });
  assert.ok(await until(() => seen.find(event => event.topic === 'message' && event.from === 'b2' && event.text === 'Use short sentences.' && event.kind === 'progress')));
  await b1.call('factory_inbox', {});
  assert.ok(await until(() => seen.some(event => event.type === 'messages_read' && event.agentId === 'b1')), 'the read receipt shows in the feed');

  // Reading its mail was progress, so the claim still waiting is offered at once; then, left undone, again after a while.
  assert.equal((await b1.waitForWork()).reason, 'work');
  const nudged = await b1.waitForWork({ nudgeMs: 100 });
  assert.equal(nudged.reason, 'nudge');

  // Hand-in, review and acceptance; then the lead integrates and once its job is accepted, everyone is done.
  await b1.call('factory_workflow', { action: 'claim', taskId: 'part' });
  await b1.call('factory_submit_workspace', { taskId: 'part', submissionId: 'part-v1', summary: 'The section.', files: [{ path: 'part.md', content: '# Part\n' }] });
  const review = await rev.waitForWork();
  assert.deepEqual(review.actions, [{ taskId: 'part', action: 'review', candidateId: 'part-v1' }]);
  await rev.call('factory_review', { candidateId: 'part-v1', accepted: true, rationale: 'Fine.' });
  assert.ok(await until(() => seen.some(event => event.topic === 'review' && event.type === 'candidate_accepted' && event.taskId === 'part')));
  const integrate = await lead.waitForWork();
  assert.equal(integrate.actions[0].action, 'integrate');
  await lead.call('factory_submit_workspace', { taskId: 'guide', submissionId: 'guide-v1', summary: 'The guide.', files: [{ path: 'guide.md', content: '# Guide\n\n# Part\n' }] });
  const finished = b1.waitForWork();
  await rev.call('factory_review', { candidateId: 'guide-v1', accepted: true, rationale: 'Whole.' });
  assert.equal((await finished).reason, 'done');

  // A batch's cursor continues the feed after a restart.
  const replay = team.changes({ after: 0, signal: AbortSignal.timeout(2000) });
  const first = await replay.next();
  assert.ok(first.value.events.some(event => event.type === 'assignment_available' && event.taskId === 'guide'));
  await replay.return();
  assert.ok(dir);
});

test('a waiting local worker is woken by new mail and its answer reaches root; factory_wait returns on new mail', async t => {
  const dir = tempDir('factory-team-mail-worker-');
  const database = join(dir, 'team.sqlite');
  new Factory(database).createSwarm({ mission: 'Talk', agents: [{ id: 'builder' }, { id: 'reviewer', role: 'verifier' }] });
  const root = localBoard(database, { cwd: dir });
  await root.call('factory_assign', { taskId: 'page', assignee: 'builder', problem: 'Write the page', acceptance: 'It reads well', verificationPolicy: policy });
  const env = { ...process.env };
  delete env.CLAUDECODE;
  const workers = new LocalWorkers(database, { env, program: spec => ({ command: process.execPath, args: [mailAgent, ...spec.args] }) });
  t.after(() => workers.stop('builder').catch(() => {}));
  await workers.start({ agentId: 'builder', cwd: dir, pollMs: 100, herdr: false });
  assert.ok(await until(() => { const now = workers.get('builder'); return now.state === 'waiting' && now.turns === 1; }), JSON.stringify(workers.get('builder')));
  await sleep(400);
  assert.equal(workers.get('builder').turns, 1, 'no new turn while nothing changed');

  const waited = root.call('factory_wait', { seconds: 30 });
  await root.call('factory_message', { recipient: 'builder', text: 'ping', kind: 'question' });
  const reply = await until(async () => (await root.call('factory_inbox', { markRead: false })).messages.find(message => message.text === 'pong from builder'));
  assert.ok(reply, 'the worker was woken by the message and answered');
  assert.equal(reply.kind, 'answer');
  const changed = await waited;
  assert.equal(changed.changed, true);
  assert.ok(changed.messages.sent >= 1);
  const steps = workers.list({ lines: 50 })[0].lastSteps;
  assert.ok(steps.some(step => /woke up: .*1 unread message \(read with factory_inbox\)/.test(step)), JSON.stringify(steps));
  assert.match(readFileSync(join(dir, 'mail-seen.jsonl'), 'utf8'), /"text":"ping"/);
});

test('a worker\'s instructions always keep the job-board part, whatever text replaces the rest', async () => {
  const guide = jobBoardGuide({ agentId: 'builder' });
  assert.match(guide, /factory_message/);
  assert.match(guide, /factory_inbox/);
  assert.match(guide, /factory_task_progress/);
  const custom = localWorkerPrompt({ agentId: 'builder', role: 'developer', rolePrompt: 'You are the copywriter.' });
  assert.ok(custom.startsWith(guide));
  assert.doesNotMatch(custom, /You build\./);
  const dir = tempDir('factory-team-guide-');
  const database = join(dir, 'team.sqlite');
  new Factory(database).createSwarm({ mission: 'Write', agents: [{ id: 'builder' }] });
  const out = join(dir, 'started.json');
  const env = { ...process.env, FAKE_WORKER_OUT: out };
  delete env.CLAUDECODE;
  const workers = new LocalWorkers(database, { env, program: spec => ({ command: process.execPath, args: [fake, ...spec.args] }) });
  await workers.start({ agentId: 'builder', cwd: dir, prompt: 'Only my own words.', herdr: false });
  assert.ok(await until(() => workers.get('builder').state === 'exited'));
  const prompt = JSON.parse(readFileSync(out, 'utf8')).args[1];
  assert.ok(prompt.startsWith(guide));
  assert.ok(prompt.endsWith('Only my own words.'));
});

test('a member is woken by every new message, also when it looks just like one it already read', async t => {
  const { team } = teamBoard('factory-team-second-mail-');
  t.after(() => team.close());
  const root = team.supervisor(), b1 = team.member('b1');
  await root.call('factory_assign', { taskId: 'guide', assignee: 'lead', problem: 'Write the guide', acceptance: 'One section', verificationPolicy: policy });
  const tell = text => root.call('factory_message', { recipient: 'b1', text });
  await tell('first');
  assert.equal((await b1.waitForWork()).reason, 'work');
  await b1.call('factory_inbox', {});
  // While it waits with nothing to do.
  const waiting = b1.waitForWork({ signal: AbortSignal.timeout(5000) });
  await tell('second');
  assert.equal((await waiting).reason, 'work');
  // And when it came in before the wait, in the place of the one just read: at once, not after a nudge.
  await b1.call('factory_inbox', {});
  await tell('third');
  assert.equal((await b1.waitForWork({ signal: AbortSignal.timeout(5000) })).reason, 'work');
});

test('a board another process holds for a moment never takes the host app down', async t => {
  const { team } = teamBoard('factory-team-held-');
  t.after(() => team.close());
  const root = team.supervisor(), b1 = team.member('b1');
  await root.call('factory_assign', { taskId: 'guide', assignee: 'lead', problem: 'Write the guide', acceptance: 'One section', verificationPolicy: policy });
  await root.call('factory_message', { recipient: 'b1', text: 'hello' });
  assert.equal((await b1.waitForWork()).reason, 'work');
  const pending = b1.pending.bind(b1);
  let held = 0;
  const hold = () => { b1.pending = () => { held++; throw Object.assign(new Error('database is locked'), { errcode: 5 }); }; };

  const stop = new AbortController(), aborted = b1.waitForWork({ signal: stop.signal });
  hold(); stop.abort();
  const last = await aborted;
  assert.deepEqual([last.reason, last.unread], ['aborted', 1], 'it reports what it saw last');
  assert.equal(held, 1);

  b1.pending = pending;
  const nudged = b1.waitForWork({ nudgeMs: 20 });
  hold();
  await until(() => held >= 3);
  b1.pending = pending;
  assert.equal((await nudged).reason, 'nudge', 'the work is offered again once the board is free');

  const broken = b1.waitForWork({ nudgeMs: 20 });
  b1.pending = () => { throw new Error('the board is gone'); };
  await assert.rejects(broken, /the board is gone/, 'any other failure ends the wait, not the process');
});

test('two senders may use the same message id: both are read, and an answer goes to the right one', async t => {
  const { team } = teamBoard('factory-team-same-id-');
  t.after(() => team.close());
  const lead = team.member('lead'), b1 = team.member('b1'), b2 = team.member('b2');
  await b1.call('factory_message', { recipient: 'lead', text: 'from b1', messageId: 'q1' });
  await b2.call('factory_message', { recipient: 'lead', text: 'from b2', messageId: 'q1' });
  await assert.rejects(lead.call('factory_message', { replyTo: 'q1', text: 'Which?' }), /b1 and b2 each sent you a message q1: name the recipient/);
  await lead.call('factory_message', { recipient: 'b2', replyTo: 'q1', text: 'For b2' });
  assert.deepEqual((await b1.call('factory_inbox', {})).messages, []);
  assert.deepEqual((await b2.call('factory_inbox', {})).messages.map(message => [message.text, message.replyTo]), [['For b2', 'q1']]);
  // One page at a time marks exactly what it shows.
  const page = await lead.call('factory_inbox', { limit: 1 });
  assert.deepEqual([page.messages.length, page.unread], [1, 1]);
  const rest = await lead.call('factory_inbox', {});
  assert.deepEqual([rest.messages.length, rest.unread], [1, 0]);
  assert.notEqual(rest.messages[0].from, page.messages[0].from);
  // An id in a list stands for every message that has it.
  await b1.call('factory_message', { recipient: 'lead', text: 'more', messageId: 'q2' });
  await b2.call('factory_message', { recipient: 'lead', text: 'more', messageId: 'q2' });
  assert.equal((await lead.call('factory_inbox', { markRead: ['q2'] })).unread, 0);
});

test('looking at a board writes nothing and does not wait for its writers; a board that lacks something is still completed', () => {
  const database = join(tempDir('factory-team-look-'), 'team.sqlite');
  new Factory(database).createSwarm({ mission: 'Look', agents: [{ id: 'a' }] });
  const look = () => { const workflow = new FactoryWorkflow(database); try { return memberBoard(workflow, 'a'); } finally { workflow.close(); } };
  look();
  const writer = new DatabaseSync(database);
  try {
    writer.exec('PRAGMA user_version=1'); // opens its write-ahead log
    const before = statSync(database + '-wal').size;
    for (let n = 0; n < 3; n++) look();
    assert.equal(statSync(database + '-wal').size, before, 'nothing was written');
    writer.exec('BEGIN IMMEDIATE');
    assert.equal(look().open, 0, 'a writer at work does not hold up a look');
    writer.exec('COMMIT');
    // A board of an older release lacks the newer tables, whichever they are.
    const stream = writer.prepare('SELECT stream FROM workflow_meta').get().stream;
    writer.exec('DROP TABLE message_reads; DROP TABLE workflow_turns; DROP TABLE workflow_part_tasks; DROP INDEX active_branch;');
    look();
    const names = writer.prepare('SELECT name FROM sqlite_master').all().map(row => row.name);
    for (const name of ['message_reads', 'workflow_turns', 'workflow_part_tasks', 'active_branch']) assert.ok(names.includes(name), name);
    assert.equal(writer.prepare('SELECT stream FROM workflow_meta').get().stream, stream, 'it is still the same board');
  } finally { writer.close(); }
});

test('several processes opening a brand-new board at the same moment all get a whole one', async () => {
  const dir = tempDir('factory-team-new-board-'), engine = new URL('../src/workflows/engine.mjs', import.meta.url).href;
  const children = Array.from({ length: 6 }, () => spawn(process.execPath, ['--input-type=module', '-e', `
    const { FactoryWorkflow } = await import(${JSON.stringify(engine)});
    process.stdin.on('data', line => {
      const { database, at } = JSON.parse(line);
      while (Date.now() < at);
      try {
        const workflow = new FactoryWorkflow(database);
        console.log(workflow.db.prepare('SELECT stream FROM workflow_meta').get().stream, workflow.db.prepare('SELECT count(*) AS n FROM sqlite_master').get().n > 20);
        workflow.close();
      } catch (error) { console.log(error.message); }
    });
    console.log('ready');`], { stdio: ['pipe', 'pipe', 'inherit'] }));
  const said = child => once(child.stdout, 'data').then(([text]) => String(text).trim());
  try {
    await Promise.all(children.map(said));
    // One meeting may miss the moment, twenty do not.
    for (let round = 0; round < 20; round++) {
      const line = JSON.stringify({ database: join(dir, `board-${round}.sqlite`), at: Date.now() + 40 });
      const boards = await Promise.all(children.map(child => { const answer = said(child); child.stdin.write(line); return answer; }));
      assert.match(boards[0], /^[0-9a-f-]{36} true$/);
      assert.deepEqual(new Set(boards), new Set([boards[0]]), 'one whole board, the same for all');
    }
  } finally { await Promise.all(children.map(child => { const ended = once(child, 'close'); child.stdin.end(); return ended; })); }
});

test('a hand-in by another process halfway through a look at the board never breaks that look', async t => {
  const { dir, database, team } = teamBoard('factory-team-halfway-');
  writeFileSync(join(dir, 'part.md'), '# Part\n');
  t.after(() => team.close());
  const b1 = team.member('b1');
  await team.supervisor().call('factory_assign', { taskId: 'part', assignee: 'b1', problem: 'Write a section', acceptance: 'A section', verificationPolicy: policy });
  await b1.call('factory_workflow', { action: 'claim', taskId: 'part' });
  const reader = new FactoryWorkflow(database), writer = new FactoryWorkflow(database);
  try {
    const { reviewerId } = writer.getTask('part');
    // The look has read the task's own row; before it reads the rest, the builder hands in.
    const task = reader.control.task.bind(reader.control);
    let handedIn = false;
    reader.control.task = id => {
      if (!handedIn) {
        handedIn = true;
        const { source, artifacts } = captureWorkspace(writer.artifacts, dir, { paths: ['part.md'] });
        writer.submit('part', 'b1', { submissionId: 'part-v1', source, artifacts, summary: 'The section.' });
      }
      return task(id);
    };
    const during = memberBoard(reader, reviewerId);
    assert.deepEqual([handedIn, during.actions], [true, []], 'the look shows the board as it was when it began');
    assert.deepEqual(memberBoard(reader, reviewerId).actions, [{ taskId: 'part', action: 'review', candidateId: 'part-v1' }]);
  } finally { reader.close(); writer.close(); }
});

test('factory_workflow get, list and next show one moment of the board, also when a hand-in lands halfway', async t => {
  for (const action of ['get', 'list', 'next']) {
    const { dir, database, team } = teamBoard(`factory-team-moment-${action}-`);
    writeFileSync(join(dir, 'part.md'), '# Part\n');
    t.after(() => team.close());
    const b1 = team.member('b1');
    await team.supervisor().call('factory_assign', { taskId: 'part', assignee: 'b1', problem: 'Write a section', acceptance: 'A section', verificationPolicy: policy });
    await b1.call('factory_workflow', { action: 'claim', taskId: 'part' });
    const reader = new FactoryWorkflow(database), writer = new FactoryWorkflow(database);
    try {
      const { reviewerId } = writer.getTask('part'), task = reader.control.task.bind(reader.control);
      let handedIn = false;
      reader.control.task = id => {
        if (!handedIn) {
          handedIn = true;
          const { source, artifacts } = captureWorkspace(writer.artifacts, dir, { paths: ['part.md'] });
          writer.submit('part', 'b1', { submissionId: 'part-v1', source, artifacts, summary: 'The section.' });
        }
        return task(id);
      };
      const look = () => { const seen = callWorkflowTool(reader, reviewerId, 'factory_workflow', { action, taskId: 'part' }); return seen.actions ?? (seen.tasks ?? [seen]).map(shown => [shown.status, shown.candidate?.id ?? null]); };
      assert.deepEqual([look(), handedIn], [action === 'next' ? [] : [['running', null]], true], action);
      assert.deepEqual(look(), action === 'next' ? [{ taskId: 'part', action: 'review', candidateId: 'part-v1' }] : [['review', 'part-v1']], action);
    } finally { reader.close(); writer.close(); }
  }
});
