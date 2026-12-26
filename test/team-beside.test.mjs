import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import { BesideTeam, FactoryTeam } from '../src/team-host.mjs';
import { tempDir } from './support/temp-dir.mjs';

const policy = { mode: 'review-only', reason: 'The reviewer reads it.' };
const agents = [{ id: 'lead', role: 'coordinator' }, { id: 'b1', parentId: 'lead' }, { id: 'b2', parentId: 'lead' }, { id: 'rev', role: 'verifier', parentId: 'lead' }];
const database = () => join(tempDir('factory-team-beside-'), 'team.sqlite');
function newTeam(t, options) {
  const team = new FactoryTeam(database(), options);
  t.after(() => team.close());
  team.create({ mission: 'Write a small guide', agents });
  return team;
}
/** Messages as a program puts them on the board that keeps no count of the mail (every release before 0.20.0). */
function saysDirectly(file, count, options) {
  const db = new DatabaseSync(file);
  try { startSaying(db, count, options); db.exec('COMMIT'); } finally { db.close(); }
}
function startSaying(db, count, { from = 'b1', to = 'lead', firstId = 0 } = {}) {
  db.exec('BEGIN IMMEDIATE');
  const message = db.prepare('INSERT INTO messages VALUES(?,?,?,NULL,NULL,?,?,?)'), event = db.prepare("INSERT INTO events(type,subject,details,observed) VALUES('message_recorded',?,?,?)");
  for (let n = firstId; n < firstId + count; n++) {
    message.run(from, `m${n}`, to, JSON.stringify({ text: `Message ${n}`, audience: 'direct' }), 'd', 1000 + n);
    event.run(`m${n}`, JSON.stringify({ sender: from, recipient: to }), 1000 + n);
  }
}
const texts = events => events.filter(event => event.type === 'message_sent').map(event => event.text);
const unreadOf = (team, id) => team.overview().agents.find(agent => agent.id === id).unread;

test('everything that happened comes at once, page after page, and then what happens next', async t => {
  const team = newTeam(t);
  saysDirectly(team.database, 1200);
  const end = new AbortController(), said = [];
  let pages = 0;
  for await (const batch of team.changes({ after: 0, signal: end.signal })) {
    said.push(...texts(batch.events));
    if (batch.more) pages++;
    if (said.length === 1200) await team.member('b2').call('factory_message', { recipient: 'lead', text: 'One more' });
    if (said.length === 1201) end.abort();
  }
  assert.equal(pages, 2);
  assert.deepEqual(said, [...Array.from({ length: 1200 }, (_, n) => `Message ${n}`), 'One more']);
});

test('what another program writes is told once it shows, however long its disk takes', async t => {
  let tellChange = null;
  t.mock.method(fs, 'watch', (path, tell) => { tellChange = () => tell('change', 'team.sqlite-wal'); return { on() {}, close() {} }; });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const team = newTeam(t), slow = new DatabaseSync(team.database), heard = [];
  t.after(() => slow.close());
  const listen = () => team.subscribe(batch => heard.push(...texts(batch.events)));
  const until = async count => { for (const end = Date.now() + 5000; heard.length < count && Date.now() < end;) await sleep(5); };
  let stop = listen();

  startSaying(slow, 1);
  tellChange();
  await sleep(300);
  assert.deepEqual(heard, []);
  slow.exec('COMMIT');
  await until(1);
  assert.deepEqual(heard, ['Message 0']);

  saysDirectly(team.database, 1, { firstId: 1 });
  startSaying(slow, 1, { firstId: 2 });
  tellChange();
  await until(2);
  assert.deepEqual(heard, ['Message 0', 'Message 1'], 'what shows already does not wait for the rest');
  slow.exec('COMMIT');
  await until(3);
  assert.equal(heard.at(-1), 'Message 2');

  stop();
  startSaying(slow, 1, { firstId: 3 });
  stop = listen();
  await sleep(300);
  slow.exec('COMMIT');
  await until(4);
  assert.equal(heard.at(-1), 'Message 3', 'also what was being written before anybody listened');

  stop();
});

test('after what another program wrote was told, a board at rest is not asked again', async t => {
  const team = newTeam(t), heard = [];
  t.after(team.subscribe(batch => heard.push(...texts(batch.events))));
  saysDirectly(team.database, 1);
  while (!heard.length) await sleep(5);
  await sleep(500);
  const asked = [];
  for (const method of ['prepare', 'exec']) {
    const original = DatabaseSync.prototype[method];
    t.mock.method(DatabaseSync.prototype, method, function (sql) { asked.push(sql); return original.call(this, sql); });
  }
  await sleep(1000);
  assert.deepEqual(asked, []);
});

test('the newest events are the last ones, however many there are, and one goes on from them', async t => {
  const team = newTeam(t);
  saysDirectly(team.database, 20000);
  const newest = team.events({ last: 300 });
  assert.deepEqual(texts(newest.events), Array.from({ length: 300 }, (_, n) => `Message ${19700 + n}`));
  assert.deepEqual(team.events({ after: newest.cursor }), { events: [], cursor: newest.cursor, more: false });
  await team.member('b2').call('factory_message', { recipient: 'lead', text: 'One more' });
  assert.deepEqual(texts(team.events({ after: newest.cursor }).events), ['One more']);
  const first = team.events();
  assert.equal(first.more, true);
  assert.equal(texts(first.events)[0], 'Message 0');
});

test('one look opens the board once, and a second one without a change opens and reads nothing', async t => {
  const known = new WeakSet();
  let opened = 0, asked = [];
  const { prepare } = DatabaseSync.prototype;
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    if (!known.has(this)) { known.add(this); opened++; }
    asked.push(sql);
    return prepare.call(this, sql);
  });
  const team = newTeam(t);
  await team.supervisor().call('factory_assign', { taskId: 'guide', assignee: 'b1', reviewerId: 'rev', problem: 'Write', acceptance: 'Three sections', verificationPolicy: policy });
  await team.supervisor().call('factory_message', { recipient: 'b1', text: 'Go on' });
  opened = 0;
  const look = team.overview();
  assert.equal(opened, 1);
  assert.deepEqual(look.tasks, (await team.supervisor().call('factory_workflow', { action: 'list' })).tasks);
  assert.deepEqual(look.agents.map(({ id, unread, open, done }) => [id, unread, open, done]), [['lead', 0, 0, true], ['b1', 1, 1, false], ['b2', 0, 0, true], ['rev', 0, 1, false]]);

  const stop = team.subscribe(() => {});
  const member = team.member('b1');
  team.overview(); member.pending();
  opened = 0; asked = [];
  assert.deepEqual(team.overview(), look);
  member.pending();
  assert.equal(opened, 0);
  assert.deepEqual(asked.filter(sql => / FROM (?!cells WHERE id=)/.test(sql)), []);
  await member.call('factory_inbox', {});
  assert.equal(unreadOf(team, 'b1'), 0, 'a change is seen at once');
  stop();
});

test('unread messages are counted right without counting all of them again, also after a program that keeps no count', async t => {
  const team = newTeam(t);
  const [b1, lead] = [team.member('b1'), team.member('lead')];
  saysDirectly(team.database, 40);
  assert.equal(unreadOf(team, 'lead'), 40);
  await b1.call('factory_message', { recipient: 'team', text: 'All of you' });
  assert.deepEqual(team.overview().agents.map(({ id, unread }) => [id, unread]), [['lead', 41], ['b1', 0], ['b2', 1], ['rev', 1]]);
  const db = new DatabaseSync(team.database);
  t.after(() => db.close());
  const counted = () => JSON.parse(db.prepare('SELECT body FROM workflow_mail').get().body);
  assert.equal(counted().messages, db.prepare('SELECT max(rowid) AS n FROM messages').get().n);
  await lead.call('factory_inbox', { limit: 30 });
  assert.equal(unreadOf(team, 'lead'), 11);
  assert.equal(counted().reads, 30);
  await lead.call('factory_inbox', { markRead: ['m0'], unreadOnly: false });
  assert.equal(unreadOf(team, 'lead'), 11, 'a message read twice counts once');
  saysDirectly(team.database, 3, { firstId: 100 });
  db.prepare('INSERT INTO message_reads VALUES(?,?,?,1)').run('b1', 'm100', 'lead');
  assert.equal(unreadOf(team, 'lead'), 13);
  db.exec('DROP TABLE workflow_mail');
  assert.equal(unreadOf(team, 'lead'), 13, 'a board of an older release is counted once and keeps it');
  assert.equal(counted().reads, 31);
});

test('a team beside gives the same answers, refuses the same things and wakes its members', async t => {
  const beside = new BesideTeam(database());
  t.after(() => beside.close());
  await beside.create({ mission: 'Write a small guide', agents });
  await beside.addMember({ id: 'b3', parentId: 'lead' });
  await beside.supervisor().call('factory_assign', { taskId: 'guide', assignee: 'b1', reviewerId: 'rev', problem: 'Write', acceptance: 'Three sections', verificationPolicy: policy });
  const team = new FactoryTeam(beside.database);
  t.after(() => team.close());
  const [b1, here] = [beside.member('b1'), team.member('b1')];
  assert.deepEqual(await b1.about(), { role: here.role, cwd: here.cwd, tools: here.tools, instructions: here.instructions });
  assert.equal(await b1.prompt({ instructions: 'Short.' }), here.prompt({ instructions: 'Short.' }));
  assert.deepEqual(await b1.pending(), here.pending());
  assert.deepEqual(await beside.members(), team.members());
  assert.deepEqual(await beside.overview(), team.overview());
  assert.deepEqual(await beside.events({ last: 5 }), team.events({ last: 5 }));
  await assert.rejects(b1.call('factory_message', { recipient: 'nobody', text: 'Hm' }), error => error.code === 'MESSAGE_SCOPE' && /Unknown recipient/.test(error.message));
  await assert.rejects(beside.member('ghost').pending(), /The team has no agent "ghost"/);

  const { cursor } = await beside.events({ last: 1 });
  await beside.member('rev').call('factory_message', { recipient: 'lead', text: 'Before anybody listens' });
  const heard = [];
  const stop = beside.subscribe(batch => heard.push(...texts(batch.events)), { after: cursor });
  const b2 = beside.member('b2'), waiting = b2.waitForWork(), end = new AbortController();
  assert.equal((await waiting).reason, 'done');
  assert.equal((await b1.waitForWork()).reason, 'work');
  const next = b1.waitForWork({ signal: end.signal });
  await b2.call('factory_message', { recipient: 'b1', text: 'Shall I help?' });
  assert.deepEqual((await next).actions.at(-1), { action: 'read_messages', unread: 1 });
  const ended = b1.waitForWork({ signal: end.signal });
  end.abort();
  assert.equal((await ended).reason, 'aborted');
  for (const until = Date.now() + 5000; heard.length < 2 && Date.now() < until;) await sleep(5);
  assert.deepEqual(heard, ['Before anybody listens', 'Shall I help?']);
  stop();
});

test('a look at a busy team does not wait for everything its members write', async t => {
  const beside = new BesideTeam(database());
  t.after(() => beside.close());
  await beside.create({ mission: 'Write a small guide', agents });
  const b1 = beside.member('b1');
  let written = 0;
  const messages = Array.from({ length: 200 }, (_, n) => b1.call('factory_message', { recipient: 'lead', text: `Message ${n}` }).then(() => { written += 1; }));
  const [{ agents: seen }] = await Promise.all([beside.overview(), beside.events({ last: 5 })]);
  assert.ok(written < 100, `${written} of 200 messages were written first`);
  assert.ok(seen.find(agent => agent.id === 'lead').unread < 100);
  await Promise.all(messages);
  assert.deepEqual(texts((await beside.events({ last: 200 })).events), Array.from({ length: 200 }, (_, n) => `Message ${n}`));
});

test('while another program holds the board, a team beside waits for it and its host goes on', async t => {
  const beside = new BesideTeam(database());
  t.after(() => beside.close());
  await beside.create({ mission: 'Hold', agents });
  const holder = new DatabaseSync(beside.database);
  t.after(() => holder.close());
  holder.exec('BEGIN IMMEDIATE');
  const said = beside.member('b1').call('factory_message', { recipient: 'lead', text: 'Later' });
  let longest = 0, last = performance.now();
  const ticks = setInterval(() => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; }, 5);
  await new Promise(done => setTimeout(done, 1000));
  clearInterval(ticks);
  holder.exec('COMMIT');
  assert.deepEqual((await said).delivered, ['lead']);
  assert.ok(longest < 500, `the host stood still for ${longest} ms`);
});

test('a team beside tells which process runs a test, and sends a hand-in back whose test cannot run', async t => {
  const beside = new BesideTeam(database());
  t.after(() => beside.close());
  await beside.create({ mission: 'Write a small guide', agents });
  const [root, b1] = [beside.supervisor(), beside.member('b1')];
  const gate = { id: 'reads', command: '$node', args: ['-e', ''], adapter: 'exit-code', scope: 'development' };
  const task = async () => (await beside.overview()).tasks[0];
  await root.call('factory_assign', { taskId: 'guide', assignee: 'b1', reviewerId: 'rev', problem: 'Write', acceptance: 'It reads', gates: [gate] });
  const handIn = async candidateId => {
    await b1.call('factory_workflow', { action: 'claim', taskId: 'guide' });
    await b1.call('factory_submit_workspace', { taskId: 'guide', submissionId: candidateId, summary: 'The guide.', files: [{ path: 'guide.md', content: candidateId }] });
    await beside.member('rev').call('factory_review', { candidateId, accepted: true, rationale: 'Fine.' });
  };

  await handIn('one');
  const given = { candidateId: 'one', gate: (await task()).gates[0], runId: 'one-reads', reason: 'There is no such program here.' };
  const result = await beside.recordFailedTest(given);
  assert.deepEqual([result.outcome, result.runId, result.reason], ['failed', given.runId, given.reason]);
  assert.deepEqual((await task()).verifications, [result]);
  assert.equal((await task()).status, 'revision_required');
  assert.deepEqual(await beside.recordFailedTest(given), result, 'told twice, it counts once');
  await assert.rejects(beside.recordFailedTest({ ...given, gate: { ...gate, id: 'another' } }), /Unknown gate/);

  await b1.call('factory_workflow', { action: 'revise', taskId: 'guide' });
  await handIn('two');
  const before = Date.now();
  assert.equal(await beside.testRun('two-reads'), null);
  await root.call('factory_verification', { action: 'start', candidateId: 'two', gateId: 'reads', runId: 'two-reads' });
  const run = await beside.testRun('two-reads');
  assert.ok(run.pid > 0 && run.startedAt >= before && run.startedAt <= Date.now(), JSON.stringify(run));
  for (let state; state?.status !== 'completed';) { await sleep(50); state = await root.call('factory_verification', { action: 'reconcile', runId: 'two-reads' }); }
  assert.equal((await task()).status, 'accepted');
});

test('when the thread of the boards ends, waiting calls say so, the next one works, and who listened misses nothing', async () => {
  const program = `
    import workers, { Worker } from 'node:worker_threads'; import { syncBuiltinESMExports } from 'node:module';
    const started = []; workers.Worker = class extends Worker { constructor(...args) { super(...args); started.push(this); } }; syncBuiltinESMExports();
    const { BesideTeam } = await import(${JSON.stringify(new URL('../src/team-host.mjs', import.meta.url).href)});
    const team = new BesideTeam(process.argv[1]), heard = [];
    await team.create({ mission: 'End', agents: ${JSON.stringify(agents)} });
    team.subscribe(batch => heard.push(...batch.events.map(event => event.text).filter(Boolean)));
    const say = text => team.member('b1').call('factory_message', { recipient: 'lead', text });
    const until = async count => { while (heard.length < count) await new Promise(done => setTimeout(done, 20)); };
    await say('one'); await until(1);
    await team.supervisor().call('factory_assign', { taskId: 'guide', assignee: 'lead', problem: 'Write', acceptance: 'Written', verificationPolicy: ${JSON.stringify(policy)} });
    const waiting = team.member('b2').waitForWork().catch(error => error.message);
    await started[0].terminate();
    console.log(await waiting);
    await say('two'); await until(2);
    await team.close();
    console.log(started.length, heard.join(','));`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', program, database()], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  child.stdout.on('data', chunk => { out += chunk; });
  const [code] = await once(child, 'close');
  assert.equal(code, 0, 'the process ends by itself once the team is closed');
  assert.deepEqual(out.trim().split('\n').map(line => line.trim()), ['The thread of the team boards ended (1).', '2 one,two']);
});
