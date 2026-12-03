import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { FactoryControl, LocalWorkers } from '../src/public-sdk.mjs';
import { tempDir } from './support/temp-dir.mjs';

const agent = fileURLToPath(new URL('./fixtures/lead-team-agent.mjs', import.meta.url));
const mcp = process.env.FACTORY_TEST_MCP ?? fileURLToPath(new URL('../bin/factory-mcp.mjs', import.meta.url));
const builders = Array.from({ length: 8 }, (_, index) => `b${index + 1}`);
const team = ['lead', ...builders, 'rev'];

test('a lead with eight builders and one reviewer, all started at once, finishes the whole job on its own', async t => {
  const dir = tempDir('factory-lead-team-');
  const database = join(dir, 'team.sqlite');
  const root = new Client({ name: 'lead-team-test', version: '1.0.0' });
  await root.connect(new StdioClientTransport({ command: process.execPath, args: [mcp, database] }));
  t.after(() => root.close());
  const tool = async (name, args = {}) => {
    const result = await root.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, `${name}: ${result.content?.[0]?.text}`);
    return JSON.parse(result.content[0].text);
  };

  // Root makes the whole team with one call: the lead under root, its eight builders and its reviewer under the lead.
  await tool('factory_create', { mission: 'Write a book', agents: [{ id: 'lead', role: 'coordinator' },
    ...builders.map(id => ({ id, parentId: 'lead' })), { id: 'rev', role: 'verifier', parentId: 'lead' }] });
  const book = await tool('factory_assign', { taskId: 'book', assignee: 'lead', problem: 'Write a book of eight chapters',
    acceptance: 'Eight chapters, each with a title, in one file', verificationPolicy: { mode: 'review-only', reason: 'The reviewer reads it.' } });
  assert.equal(book.reviewerId, 'rev', 'the lead\'s own reviewer reviews the whole job');

  // All ten start at once. Builder b5's first turn ends with an error, and every worker gets a small turn limit:
  // only turns that change nothing on the board count against it, so the one reviewer is not cut short.
  const env = { ...process.env, LEAD_TEAM_FLAKY: 'b5' };
  delete env.CLAUDECODE;
  const workers = new LocalWorkers(database, { env, program: spec => ({ command: process.execPath, args: [agent, ...spec.args] }) });
  t.after(async () => { for (const id of team) await workers.stop(id).catch(() => {}); });
  await Promise.all(team.map(id => {
    const cwd = join(dir, id);
    mkdirSync(cwd);
    return workers.start({ agentId: id, cwd, pollMs: 100, maxTurns: 3, herdr: false });
  }));

  // Root watches with factory_wait until the book is accepted and every worker has ended on its own.
  const deadline = Date.now() + 60000;
  let now;
  do {
    now = await tool('factory_wait', { seconds: 5 });
    const stuck = now.workers.find(worker => ['failed', 'lost'].includes(worker.state));
    assert.equal(stuck, undefined, `a worker stopped working: ${JSON.stringify(stuck)}`);
  } while (Date.now() < deadline && !(now.tasks.find(task => task.taskId === 'book')?.status === 'accepted'
    && now.workers.length === team.length && now.workers.every(worker => worker.state === 'exited')));
  const report = JSON.stringify(now);
  assert.deepEqual(now.tasks.map(task => [task.taskId, task.status]).sort(),
    [['book', 'accepted'], ...builders.map((_, index) => [`chapter${index + 1}`, 'accepted'])].sort(), report);
  for (const worker of now.workers) {
    assert.equal(worker.state, 'exited', report);
    assert.equal(worker.reason, 'nothing assigned to it is left open', report);
  }
  const turns = Object.fromEntries(now.workers.map(worker => [worker.agentId, worker.turns]));
  assert.equal(turns.lead, 2, 'the lead splits the job, then is woken once to integrate: ' + report);
  assert.ok(turns.b5 >= 2, 'b5 was tried again after its failed turn');

  // The lead integrated every accepted chapter, including the one sent back and handed in again.
  const finished = await tool('factory_workflow', { action: 'get', taskId: 'book' });
  assert.equal(finished.candidate.contributions.length, 8);
  assert.equal((await tool('factory_workflow', { action: 'get', taskId: 'chapter3' })).candidate.id, 'chapter3-v2');
  const text = readFileSync(join(dir, 'lead', 'book.md'), 'utf8');
  for (let n = 1; n <= 8; n++) assert.match(text, new RegExp(`# Chapter ${n}\\b`));
  // Root, the supervisor, reads the whole team's events, not only its own.
  const { events } = await tool('factory_workflow_events', { limit: 500 });
  assert.ok(events.some(event => event.actor === 'rev') && events.some(event => event.actor === 'lead'));
});

test('a lead whose whole job is sent back hands out one more chapter and is woken again; a reviewer whose turn did nothing is offered the work again', async t => {
  const dir = tempDir('factory-lead-team-redo-');
  const database = join(dir, 'team.sqlite');
  const root = new Client({ name: 'lead-team-redo-test', version: '1.0.0' });
  await root.connect(new StdioClientTransport({ command: process.execPath, args: [mcp, database] }));
  t.after(() => root.close());
  const tool = async (name, args = {}) => {
    const result = await root.callTool({ name, arguments: args });
    assert.notEqual(result.isError, true, `${name}: ${result.content?.[0]?.text}`);
    return JSON.parse(result.content[0].text);
  };
  await tool('factory_create', { mission: 'Write a book', agents: [{ id: 'lead', role: 'coordinator' },
    ...builders.map(id => ({ id, parentId: 'lead' })), { id: 'rev', role: 'verifier', parentId: 'lead' }] });
  await tool('factory_assign', { taskId: 'book', assignee: 'lead', problem: 'Write a book of eight chapters',
    acceptance: 'Eight chapters, each with a title, in one file', verificationPolicy: { mode: 'review-only', reason: 'The reviewer reads it.' } });
  // The reviewer sends the first whole book back (it needs a ninth chapter), and its own first turn with work waiting
  // ends without doing it.
  const env = { ...process.env, LEAD_TEAM_REDO: '1', LEAD_TEAM_IDLE: 'rev' };
  delete env.CLAUDECODE;
  const workers = new LocalWorkers(database, { env, program: spec => ({ command: process.execPath, args: [agent, ...spec.args] }) });
  t.after(async () => { for (const id of team) await workers.stop(id).catch(() => {}); });
  await Promise.all(team.map(id => {
    const cwd = join(dir, id);
    mkdirSync(cwd);
    return workers.start({ agentId: id, cwd, pollMs: 100, maxTurns: 5, nudgeMs: 500, herdr: false });
  }));
  const deadline = Date.now() + 90000;
  let now;
  do {
    now = await tool('factory_wait', { seconds: 5 });
  } while (Date.now() < deadline && !(now.tasks.find(task => task.taskId === 'book')?.status === 'accepted'
    && now.workers.length === team.length && now.workers.every(worker => worker.state === 'exited')));
  const report = JSON.stringify(now);
  assert.equal(now.tasks.find(task => task.taskId === 'book')?.status, 'accepted', report);
  assert.equal(now.tasks.find(task => task.taskId === 'chapter9')?.status, 'accepted', report);
  for (const worker of now.workers) assert.equal(worker.reason, 'nothing assigned to it is left open', report);
  const finished = await tool('factory_workflow', { action: 'get', taskId: 'book' });
  assert.equal(finished.candidate.id, 'book-v2');
  assert.equal(finished.candidate.contributions.length, 9);
  assert.match(readFileSync(join(dir, 'lead', 'book.md'), 'utf8'), /# Chapter 9\b/);
});

test('opening the board waits out another process\'s brief lock instead of failing with "database is locked"', async () => {
  const database = join(tempDir('factory-lead-team-lock-'), 'team.sqlite');
  new FactoryControl(database).close();
  // Another process holds the whole board for a moment, as a closing connection does while it tidies the board.
  const holder = spawn(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.argv.at(-1));
    db.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE;');
    process.stdout.write('locked\\n');
    setTimeout(() => { db.exec('COMMIT'); db.close(); }, 700);`, database], { stdio: ['ignore', 'pipe', 'inherit'] });
  const exited = once(holder, 'exit');
  await once(holder.stdout, 'data');
  const opened = new FactoryControl(database);
  assert.equal(opened.db.prepare('PRAGMA user_version').get().user_version, 1);
  opened.close();
  await exited;
});
