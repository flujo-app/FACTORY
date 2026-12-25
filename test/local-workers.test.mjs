import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { FactoryWorkflow, captureWorkspace } from '../src/workflows/index.mjs';
import { writeFileSync } from 'node:fs';
import { Factory, LocalWorkers, claudeLoginEnvironment, liteWorkerCommand, localWorkerPrompt, startLiteWorker, workerActivity } from '../src/public-sdk.mjs';
import { tempDir } from './support/temp-dir.mjs';

const fake = fileURLToPath(new URL('./fixtures/fake-worker.mjs', import.meta.url));
const mcp = process.env.FACTORY_TEST_MCP ?? fileURLToPath(new URL('../bin/factory-mcp.mjs', import.meta.url));
const sleep = ms => new Promise(done => setTimeout(done, ms));
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };

function team(prefix) {
  const dir = tempDir(prefix);
  const database = join(dir, 'team.sqlite');
  new Factory(database).createSwarm({ mission: 'Write a page', agents: [{ id: 'builder' }, { id: 'reviewer', role: 'verifier' }] });
  return { dir, database };
}
async function until(check, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) { const value = check(); if (value || Date.now() > end) return value; await sleep(100); }
}

test('a worker with no terminal runs claude -p or codex exec, with the prompt before the options that take several values', () => {
  const claude = liteWorkerCommand({ provider: 'claude', database: 'board.sqlite', agentId: 'builder', prompt: 'Do the work', headless: true, model: 'opus', env: { PATH: '/bin' } });
  assert.deepEqual(claude.args.slice(0, 2), ['-p', 'Do the work']);
  assert.ok(claude.args.indexOf('Do the work') < claude.args.indexOf('--mcp-config'), '--mcp-config would read a later prompt as a file');
  for (const flag of ['--output-format', 'stream-json', '--verbose', '--dangerously-skip-permissions', '--strict-mcp-config']) assert.ok(claude.args.includes(flag), flag);
  assert.equal(claude.args[claude.args.indexOf('--model') + 1], 'opus');
  assert.deepEqual(JSON.parse(claude.args.at(-1)).mcpServers.factory.args.slice(-2), ['--actor', 'builder']);
  // The interactive session had the same mistake: its prompt came after --mcp-config.
  const interactive = liteWorkerCommand({ provider: 'claude', database: 'board.sqlite', agentId: 'builder', prompt: 'Do the work', env: { PATH: '/bin' } });
  assert.equal(interactive.args[0], 'Do the work');
  assert.equal(interactive.args.includes('-p'), false);

  const codex = liteWorkerCommand({ provider: 'codex', database: 'board.sqlite', agentId: 'builder', prompt: 'Do the work', headless: true, env: { PATH: '/bin' } });
  assert.deepEqual(codex.args.slice(0, 1), ['exec']);
  for (const flag of ['--json', '--skip-git-repo-check', '--ignore-user-config', 'approval_policy="never"', 'danger-full-access']) assert.ok(codex.args.includes(flag), flag);
  assert.equal(codex.args.at(-1), 'Do the work');
  assert.equal(codex.env.CODEX_HOME, undefined, 'no terminal to log in with: it keeps the normal Codex login');
  assert.throws(() => liteWorkerCommand({ provider: 'codex', database: 'board.sqlite', agentId: 'builder', headless: true }), /needs its prompt/);
  assert.throws(() => liteWorkerCommand({ provider: 'flujo', database: 'board.sqlite', agentId: 'builder', prompt: 'x', headless: true }), /startFlujoLiteWorker/);
  assert.throws(() => liteWorkerCommand({ provider: 'claude', database: 'board.sqlite', agentId: 'builder', prompt: 'x', model: 'opus; rm -rf' }), /model name/);
});

test('a Claude worker started from inside a Claude session keeps the person\'s login and drops the session\'s settings', () => {
  const session = { PATH: '/bin', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9/host', USE_STAGING_OAUTH: '1',
    CLAUDE_CODE_OAUTH_TOKEN: 'person-token', ANTHROPIC_API_KEY: 'person-key', CLAUDE_CONFIG_DIR: '/home/me/.claude' };
  const env = claudeLoginEnvironment(session);
  for (const name of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'ANTHROPIC_BASE_URL', 'USE_STAGING_OAUTH']) assert.equal(name in env, false, name);
  for (const name of ['PATH', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'CLAUDE_CONFIG_DIR']) assert.equal(env[name], session[name], name);
  assert.equal(claudeLoginEnvironment({ PATH: '/bin', ANTHROPIC_BASE_URL: 'https://gateway.example.test' }), undefined, 'outside a session nothing is removed');
  for (const headless of [false, true]) {
    const spec = liteWorkerCommand({ provider: 'claude', database: 'board.sqlite', agentId: 'builder', prompt: 'x', headless, env: session });
    assert.equal(spec.env.CLAUDECODE, undefined);
    assert.equal(spec.env.CLAUDE_CODE_OAUTH_TOKEN, 'person-token');
  }
});

test('the built-in worker instructions teach the board for the worker\'s role and add the supervisor\'s text', () => {
  const builder = localWorkerPrompt({ agentId: 'builder', role: 'developer', instructions: 'Use plain HTML.' });
  assert.match(builder, /You are builder/);
  assert.match(builder, /factory_submit_workspace/);
  assert.match(builder, /Instructions from the supervisor:\n\nUse plain HTML\./);
  assert.match(builder, /end your turn: do not wait or poll/);
  const reviewer = localWorkerPrompt({ agentId: 'reviewer', role: 'verifier' });
  assert.match(reviewer, /factory_review/);
  assert.match(reviewer, /Never accept your own work/);
  assert.doesNotMatch(reviewer, /supervisor:/);
  // A lead learns to tie child tasks to its own, to assign them all at once, and how to hand in the integrated result.
  const lead = localWorkerPrompt({ agentId: 'lead', role: 'coordinator' });
  assert.match(lead, /parentTask/);
  assert.match(lead, /assign all of them now/);
  assert.match(lead, /"integrate"/);
  assert.match(lead, /factory_submit_workspace/);
});

test('worker output becomes short readable steps, for Claude Code and for Codex', () => {
  const claude = workerActivity([
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Claiming the page task.' }, { type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } }),
    'not json',
    JSON.stringify({ type: 'result', is_error: false, result: 'Handed in.' }),
  ]);
  assert.deepEqual(claude, ['said: Claiming the page task.', 'used Bash: npm test', 'output: not json', 'finished: Handed in.']);
  const codex = workerActivity([
    JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'ls', exit_code: 0 } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'mcp_tool_call', tool: 'factory_workflow', arguments: { action: 'claim' } } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Done.' } }),
    JSON.stringify({ type: 'turn.completed' }),
  ]);
  assert.deepEqual(codex, ['ran: ls (exit 0)', 'used factory_workflow claim', 'said: Done.', 'finished its turn']);
});

test('the supervisor starts a worker in the background, bound to its agent, and sees what it did', async () => {
  const { dir, database } = team('factory-local-worker-');
  const out = join(dir, 'started.json');
  const env = { ...process.env, CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_CODE_OAUTH_TOKEN: 'person-token', FAKE_WORKER_OUT: out };
  const workers = new LocalWorkers(database, { env, program: spec => ({ command: process.execPath, args: [fake, ...spec.args] }) });
  await assert.rejects(workers.start({ agentId: 'root', cwd: dir }), /cannot be root/);
  await assert.rejects(workers.start({ agentId: 'stranger', cwd: dir }), /no agent "stranger"/);
  await assert.rejects(workers.start({ agentId: 'builder', cwd: 'relative' }), /absolute path/);
  const started = await workers.start({ agentId: 'builder', cwd: dir, instructions: 'Use plain HTML.' });
  assert.ok(['running', 'exited'].includes(started.state), started.state);
  const ended = await until(() => { const now = workers.get('builder'); return now.state === 'exited' && now; });
  assert.equal(ended.exitCode, 0);
  assert.equal(ended.reason, 'nothing assigned to it is left open');
  assert.equal(ended.turns, 1);
  assert.equal(ended.role, 'developer');
  const seen = JSON.parse(readFileSync(out, 'utf8'));
  assert.equal(seen.cwd, dir);
  assert.equal(seen.args[0], '-p');
  assert.match(seen.args[1], /You are builder[\s\S]*Use plain HTML\./);
  assert.deepEqual(JSON.parse(seen.args.at(-1)).mcpServers.factory.args.slice(-3), [database, '--actor', 'builder']);
  assert.equal(seen.env.CLAUDECODE, undefined, 'started from a Claude session, the worker is not nested in it');
  assert.equal(seen.env.CLAUDE_CODE_ENTRYPOINT, undefined);
  assert.equal(seen.env.CLAUDE_CODE_OAUTH_TOKEN, 'person-token');
  const [listed] = workers.list();
  assert.equal(listed.agentId, 'builder');
  assert.deepEqual(listed.lastSteps, ['said: Looking at the board.', 'used mcp__factory__factory_workflow next', 'finished: Handed in page-v1.']);
  assert.ok(existsSync(join(dir, 'team.sqlite.workers', 'builder.log')));
  // A worker that ended can be started again.
  const again = await workers.start({ agentId: 'builder', cwd: dir });
  assert.ok(['running', 'exited'].includes(again.state));
  await until(() => workers.get('builder').state === 'exited');
});

test('a waiting worker is woken when the board has something new for it, and ends when nothing of its own is open', async () => {
  const { dir, database } = team('factory-local-worker-wake-');
  const env = { ...process.env, FAKE_WORKER_OUT: join(dir, 'started.json') };
  delete env.CLAUDECODE;
  const workflow = new FactoryWorkflow(database);
  try {
    workflow.createTask({ taskId: 'note', assignee: 'builder', reviewerId: 'reviewer', problem: 'Write note.md', acceptance: 'A short note',
      verificationPolicy: { mode: 'review-only', reason: 'Judgment.' } });
    const workers = new LocalWorkers(database, { env, program: spec => ({ command: process.execPath, args: [fake, ...spec.args] }) });
    await workers.start({ agentId: 'reviewer', cwd: dir, pollMs: 100 });
    // Nothing to review yet: after its first turn the reviewer waits, spending no turns.
    const waiting = await until(() => { const now = workers.get('reviewer'); return now.state === 'waiting' && now; });
    assert.equal(waiting.turns, 1);
    await sleep(500);
    assert.equal(workers.get('reviewer').turns, 1, 'no new turn while nothing changed');
    workflow.claim('note', 'builder');
    writeFileSync(join(dir, 'note.md'), 'Hello, team.\n');
    const frozen = captureWorkspace(workflow.artifacts, dir, { paths: ['note.md'] });
    workflow.submit('note', 'builder', { submissionId: 'note-v1', source: frozen.source, artifacts: frozen.artifacts, summary: 'The note.' });
    const woken = await until(() => { const now = workers.get('reviewer'); return now.turns === 2 && now.state === 'waiting' && now; });
    assert.ok(woken, 'the handed-in work woke the reviewer for one more turn');
    assert.ok(workers.list()[0].lastSteps.includes('woke up: review note'));
    workflow.review('note-v1', 'reviewer', { accepted: true, rationale: 'It is a short note.' });
    const done = await until(() => { const now = workers.get('reviewer'); return now.state === 'exited' && now; });
    assert.equal(done.reason, 'nothing assigned to it is left open');
    assert.equal(done.turns, 2);
  } finally { workflow.close(); }
});

test('stopping a worker ends it and everything it started; a running agent is not started twice', async () => {
  const { dir, database } = team('factory-local-worker-stop-');
  const env = { ...process.env, FAKE_WORKER_OUT: join(dir, 'started.json'), FAKE_WORKER_WAIT: '1' };
  delete env.CLAUDECODE;
  const workers = new LocalWorkers(database, { env, program: spec => ({ command: process.execPath, args: [fake, ...spec.args] }) });
  const running = await workers.start({ agentId: 'reviewer', provider: 'codex', cwd: dir });
  assert.equal(running.state, 'running');
  assert.equal(running.role, 'verifier');
  assert.ok(await until(() => existsSync(join(dir, 'started.json'))), 'the program started');
  assert.equal(JSON.parse(readFileSync(join(dir, 'started.json'), 'utf8')).args[0], 'exec');
  await assert.rejects(workers.start({ agentId: 'reviewer', cwd: dir }), /already running/);
  const stopped = await workers.stop('reviewer');
  assert.equal(stopped.state, 'stopped');
  assert.equal(await until(() => !alive(running.pid) && !alive(running.runnerPid)), true, 'the program and its runner are gone');
  assert.equal((await workers.stop('reviewer')).state, 'stopped', 'stopping again changes nothing');
  await assert.rejects(workers.stop('builder'), /No worker was started for builder/);
  assert.throws(() => workers.get('../../outside'), /agentId/, 'an agent name never leaves the workers folder');
  assert.throws(() => workers.list({ agentId: '..' }), /agentId/);
});

test('a worker that was stopped says stopped, also when its runner saw its agent end first', async () => {
  const { dir, database } = team('factory-local-worker-stop-seen-');
  const env = { ...process.env, FAKE_WORKER_OUT: join(dir, 'started.json'), FAKE_WORKER_WAIT: '1' };
  delete env.CLAUDECODE;
  const agentFirst = () => { try { process.kill(workers.get('reviewer').pid, 'SIGKILL'); } catch { /* It is gone already. */ } };
  const workers = new LocalWorkers(database, { env, killImpl: agentFirst, program: spec => ({ command: process.execPath, args: [fake, ...spec.args] }) });
  await workers.start({ agentId: 'reviewer', provider: 'codex', cwd: dir });
  assert.equal((await workers.stop('reviewer')).state, 'stopped');
});

test('a program that cannot start is reported, not left as running', async () => {
  const { dir, database } = team('factory-local-worker-missing-');
  const workers = new LocalWorkers(database, { env: { ...process.env, CLAUDECODE: '' }, program: () => ({ command: join(dir, 'no-such-program') }) });
  const result = await workers.start({ agentId: 'builder', cwd: dir });
  const failed = result.state === 'failed' ? result : await until(() => { const now = workers.get('builder'); return now.state === 'failed' && now; });
  assert.match(failed.error, /Could not start/);
});

test('public MCP stdio: only the supervisor\'s connection can start workers; each connection explains its own job', async t => {
  const { database } = team('factory-local-worker-mcp-');
  const supervisor = new Client({ name: 'supervisor-test', version: '1.0.0' });
  const worker = new Client({ name: 'worker-test', version: '1.0.0' });
  t.after(async () => { await supervisor.close(); await worker.close(); });
  await supervisor.connect(new StdioClientTransport({ command: process.execPath, args: [mcp, database] }));
  await worker.connect(new StdioClientTransport({ command: process.execPath, args: [mcp, database, '--actor', 'builder'] }));
  const supervisorTools = (await supervisor.listTools()).tools.map(tool => tool.name);
  for (const name of ['factory_start_worker', 'factory_workers', 'factory_stop_worker', 'factory_wait', 'factory_assign']) assert.ok(supervisorTools.includes(name), name);
  assert.match(supervisor.getInstructions(), /You are the supervisor, root/);
  assert.match(supervisor.getInstructions(), /factory_start_worker/);
  const workerTools = (await worker.listTools()).tools.map(tool => tool.name);
  assert.equal(workerTools.includes('factory_start_worker'), false);
  assert.match(worker.getInstructions(), /You are builder/);
  const refused = await worker.callTool({ name: 'factory_start_worker', arguments: { agentId: 'reviewer' } });
  assert.equal(refused.isError, true);
  const none = await supervisor.callTool({ name: 'factory_workers', arguments: {} });
  assert.deepEqual(JSON.parse(none.content[0].text), { workers: [] });
  const root = await supervisor.callTool({ name: 'factory_start_worker', arguments: { agentId: 'root' } });
  assert.equal(root.isError, true);
  assert.match(root.content[0].text, /cannot be root/);
  const quiet = await supervisor.callTool({ name: 'factory_wait', arguments: { seconds: 1 } });
  assert.deepEqual(JSON.parse(quiet.content[0].text), { changed: false, tasks: [], workers: [] });
  const waiting = supervisor.callTool({ name: 'factory_wait', arguments: { seconds: 20 } });
  await sleep(300);
  await supervisor.callTool({ name: 'factory_assign', arguments: { taskId: 'page', assignee: 'builder', problem: 'Write the page', acceptance: 'It reads well',
    verificationPolicy: { mode: 'review-only', reason: 'Judgment.' } } });
  const changed = JSON.parse((await waiting).content[0].text);
  assert.equal(changed.changed, true);
  assert.deepEqual(changed.tasks, [{ taskId: 'page', assignee: 'builder', reviewerId: 'reviewer', status: 'ready', candidate: null }]);
  const missingKey = await supervisor.callTool({ name: 'factory_start_worker', arguments: { agentId: 'builder', endpointFile: join(import.meta.dirname, 'no-such-endpoint.json') } });
  assert.equal(missingKey.isError, true);
});

/** Starts a worker that keeps running, and returns it with what the tests below need to end it themselves. */
async function longWorker(t, prefix, options = {}) {
  const { dir, database } = team(prefix);
  const env = { ...process.env, FAKE_WORKER_OUT: join(dir, 'started.json'), FAKE_WORKER_WAIT: '1' };
  delete env.CLAUDECODE;
  const program = spec => ({ command: process.execPath, args: [fake, ...spec.args] });
  const workers = new LocalWorkers(database, { env, program, ...options });
  t.after(() => new LocalWorkers(database).stop('builder').catch(() => {}));
  const started = await workers.start({ agentId: 'builder', cwd: dir, herdr: false });
  assert.equal(started.state, 'running');
  return { dir, database, env, program, workers, started, folder: database + '.workers' };
}
/** An unrelated program that now has the number of a worker's runner, as after a restart of the computer. */
async function bystander(t) {
  const child = spawn(process.execPath, ['-e', 'console.log("up"); setInterval(() => {}, 1000)'], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => child.kill());
  await once(child.stdout, 'data');
  return child;
}

test('a worker whose process number now belongs to another program is lost: that program is never ended', async t => {
  const { dir, workers, started, folder } = await longWorker(t, 'factory-local-worker-reused-');
  // The computer stops: runner and program end without a last report.
  for (const pid of [started.runnerPid, started.pid]) process.kill(pid, 'SIGKILL');
  await until(() => !alive(started.runnerPid) && !alive(started.pid));
  const other = await bystander(t);
  for (const name of ['builder.json', 'builder.state.json']) {
    writeFileSync(join(folder, name), JSON.stringify({ ...JSON.parse(readFileSync(join(folder, name), 'utf8')), runnerPid: other.pid }));
  }
  assert.equal(workers.get('builder').state, 'lost');
  assert.equal((await workers.stop('builder')).state, 'lost');
  assert.equal(alive(other.pid), true, 'the other program still runs');
  const again = await workers.start({ agentId: 'builder', cwd: dir, herdr: false });
  assert.equal(again.state, 'running', 'the agent can be started again');
  assert.equal((await workers.stop('builder')).state, 'stopped');
  assert.equal(alive(other.pid), true);
});

test('looking at many running workers is quick: each is proved to run without starting a program or waiting', t => {
  const { dir, database } = team('factory-local-worker-many-'), folder = database + '.workers', locks = [];
  t.after(() => { for (const lock of locks) lock.close(); });
  mkdirSync(folder);
  for (let n = 0; n < 60; n++) {
    const id = `w${n}`;
    const lock = new DatabaseSync(join(folder, `${id}.lock`)); lock.exec('BEGIN EXCLUSIVE'); locks.push(lock);
    writeFileSync(join(folder, `${id}.json`), JSON.stringify({ agentId: id, cwd: dir, log: join(folder, `${id}.log`), requestedAt: Date.now(), runnerPid: process.pid, lock: true }));
    writeFileSync(join(folder, `${id}.state.json`), JSON.stringify({ state: 'running', runnerPid: process.pid }));
  }
  const workers = new LocalWorkers(database), began = performance.now();
  assert.deepEqual(new Set(workers.list().map(worker => worker.state)), new Set(['running']));
  // Waiting for SQLite on each lock takes 30 ms a worker on Windows, starting a program far more.
  assert.ok(performance.now() - began < 60 * 20, `${Math.round(performance.now() - began)} ms`);
  for (const lock of locks.splice(0)) lock.close();
  assert.deepEqual(new Set(workers.list().map(worker => worker.state)), new Set(['lost']));
});

test('a worker an older release started is not ended on a guess: stop and start say what to do', async t => {
  const { dir, database } = team('factory-local-worker-older-');
  const other = await bystander(t), folder = database + '.workers';
  mkdirSync(folder);
  // What 0.17 and before wrote: no lock.
  const record = { agentId: 'builder', role: 'developer', provider: 'claude', model: null, cwd: dir, log: join(folder, 'builder.log'), requestedAt: Date.now(), selfHosted: false, runnerPid: other.pid };
  writeFileSync(join(folder, 'builder.json'), JSON.stringify(record));
  writeFileSync(join(folder, 'builder.state.json'), JSON.stringify({ state: 'waiting', pid: null, runnerPid: other.pid, turns: 1 }));
  const workers = new LocalWorkers(database);
  assert.deepEqual([workers.get('builder').state, workers.get('builder').unproved], ['waiting', true]);
  await assert.rejects(workers.stop('builder'), /older FACTORY release[\s\S]*builder\.json/);
  await assert.rejects(workers.start({ agentId: 'builder', cwd: dir, herdr: false }), /older FACTORY release/);
  assert.equal(alive(other.pid), true, 'the program with that number still runs');
  other.kill(); await once(other, 'exit');
  assert.equal(workers.get('builder').state, 'lost', 'nothing has that number any more');
  assert.equal((await workers.stop('builder')).state, 'lost');
});

test('a worker counts as stopped only once it is gone', async t => {
  const { dir, workers, started, database, env, program } = await longWorker(t, 'factory-local-worker-kept-', { killImpl: () => {} });
  await assert.rejects(workers.stop('builder', { graceMs: 100 }), /Could not stop builder: its process \d+ is still running/);
  assert.equal(workers.get('builder').state, 'running', 'it is still shown as it is');
  await assert.rejects(workers.start({ agentId: 'builder', cwd: dir, herdr: false }), /already running/, 'and no second one is started beside it');
  assert.equal(alive(started.pid), true);
  // The real way to end it needs nothing on the PATH.
  const path = Object.keys(process.env).find(name => /^path$/i.test(name)), saved = process.env[path];
  process.env[path] = dir;
  try { assert.equal((await new LocalWorkers(database, { env, program }).stop('builder')).state, 'stopped'); } finally { process.env[path] = saved; }
  assert.equal(await until(() => !alive(started.pid) && !alive(started.runnerPid)), true);
});

test('a worker whose runner cannot be launched is reported as failed, and the process that asked goes on', async () => {
  const { dir, database } = team('factory-local-worker-unlaunched-');
  const workers = new LocalWorkers(database, { spawnImpl: (command, args, options) => spawn(join(dir, 'no-such-node'), args, options) });
  const failed = await workers.start({ agentId: 'builder', cwd: dir, herdr: false });
  assert.equal(failed.state, 'failed');
  assert.match(failed.error, /Could not start the worker in /);
  assert.equal(workers.list()[0].state, 'failed');
});

/** Stands in for the FLUJO driver: one conversation per start, and what was asked of it. */
function fakeDriver(asked, { broken = false } = {}) {
  return settings => ({ origin: 'http://127.0.0.1:1', async initialize() { asked.push(['initialize', settings.stateDirectory]); },
    async request(method, params) {
      asked.push([method, params.threadId]);
      if (broken) throw new Error('FLUJO answered nonsense.');
      return { thread: { id: params.threadId ?? `thread-${asked.length}` } };
    },
    thread: () => ({ workspace: 'w', turn: null, lastTurn: null }), close() { asked.push(['close']); }, on() {}, off() {} });
}
const flujo = { provider: 'flujo', agentId: 'builder', flujoModel: { id: 'm', name: 'm' } };

test('agents of the same name on two boards never share a FLUJO conversation; on one board it is kept', async t => {
  const home = tempDir('factory-local-flujo-home-'), saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  t.after(() => { for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value; });
  process.env.HOME = process.env.USERPROFILE = home;
  const a = team('factory-local-flujo-a-'), b = team('factory-local-flujo-b-'), asked = [];
  const open = async database => (await startLiteWorker({ ...flujo, database, cwd: home, origin: 'http://127.0.0.1:1', driverFactory: fakeDriver(asked) })).threadId;
  const first = await open(a.database), other = await open(b.database);
  assert.notEqual(other, first);
  assert.deepEqual(asked.filter(([method]) => method === 'thread/resume'), []);
  assert.equal(await open(a.database), first, 'the agent keeps its conversation across runs on its own board');
  assert.equal(await open(b.database), other);
});

test('a FLUJO worker that cannot get ready stops the FLUJO it started', async () => {
  const { dir, database } = team('factory-local-flujo-broken-');
  const asked = [];
  let stopped = 0;
  const programFactory = () => ({ child: { pid: 1 }, async stop() { stopped++; } });
  await assert.rejects(startLiteWorker({ ...flujo, database, cwd: dir, stateDirectory: join(dir, 'state'), programFactory, driverFactory: fakeDriver(asked, { broken: true }) }), /answered nonsense/);
  assert.equal(stopped, 1);
  assert.deepEqual(asked.at(-1), ['close']);
});
