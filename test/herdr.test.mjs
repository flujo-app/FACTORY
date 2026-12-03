import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Factory, liteWorkerCommand, startLiteWorker } from '../src/public-sdk.mjs';
import { HERDR_SOURCE, herdrClearArguments, herdrLabelArguments, herdrPane, herdrReporter, herdrServerEnvironment, workerJob } from '../src/herdr.mjs';

const mcp = fileURLToPath(new URL('../bin/factory-mcp.mjs', import.meta.url));
const inside = { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p2', HERDR_BIN_PATH: '/opt/herdr/bin/herdr', HERDR_SOCKET_PATH: '/run/herdr.sock' };

/** A stand-in for spawn: records each herdr call and ends it as told. */
function fakeSpawn({ end = 'exit' } = {}) {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    const child = new EventEmitter();
    child.killed = false;
    child.kill = () => { child.killed = true; child.emit('exit', null, 'SIGTERM'); };
    calls.push({ command, args, options, child });
    if (end === 'exit') setImmediate(() => child.emit('exit', 0));
    if (end === 'error') setImmediate(() => child.emit('error', new Error('herdr is gone')));
    if (end === 'throw') throw new Error('cannot start herdr');
    return child;
  };
  return { calls, spawnImpl };
}
const option = (args, name) => args[args.indexOf(name) + 1];

test('herdr: nothing happens outside a herdr pane', () => {
  assert.equal(herdrPane({}), null);
  assert.equal(herdrPane({ ...inside, HERDR_ENV: '0' }), null);
  for (const name of Object.keys(inside)) assert.equal(herdrPane({ ...inside, [name]: '' }), null, name);
  assert.deepEqual(herdrPane({ ...inside, PATH: '/bin' }), { paneId: 'w1:p2', bin: '/opt/herdr/bin/herdr', environment: inside });
  assert.equal(herdrServerEnvironment({ PATH: '/bin' }, 'claude'), undefined);
  assert.equal(herdrServerEnvironment(inside, 'flujo'), undefined);
  assert.equal(herdrReporter({ env: {}, program: 'claude' }), null);
  assert.equal(herdrReporter({ env: inside, program: 'flujo' }), null);
  assert.equal(herdrReporter({ env: inside }), null);
});

test('herdr: a worker in a herdr pane hands its board server herdr\'s settings and nothing else', () => {
  const env = { ...inside, PATH: '/bin', SECRET_KEY: 'do-not-pass' };
  assert.deepEqual(herdrServerEnvironment(env, 'codex'), { ...inside, FACTORY_HERDR_AGENT: 'codex' });
  const claude = liteWorkerCommand({ provider: 'claude', database: 'board.sqlite', agentId: 'builder', env });
  const board = JSON.parse(option(claude.args, '--mcp-config')).mcpServers.factory;
  assert.deepEqual(board.env, { ...inside, FACTORY_HERDR_AGENT: 'claude' });
  assert.deepEqual(board.args.slice(-2), ['--actor', 'builder']);
  const codex = liteWorkerCommand({ provider: 'codex', database: 'board.sqlite', agentId: 'builder', env });
  const config = codex.args[codex.args.indexOf('--config') + 1];
  assert.match(config, /,env=\{HERDR_ENV="1",HERDR_PANE_ID="w1:p2",HERDR_BIN_PATH="\/opt\/herdr\/bin\/herdr",HERDR_SOCKET_PATH="\/run\/herdr.sock",FACTORY_HERDR_AGENT="codex"\}\}\}$/);
  assert.doesNotMatch(config, /SECRET_KEY/);
  // A worker with no terminal never labels the pane it was started from.
  const headless = liteWorkerCommand({ provider: 'claude', database: 'board.sqlite', agentId: 'builder', prompt: 'Work', headless: true, env });
  assert.equal(JSON.parse(option(headless.args, '--mcp-config')).mcpServers.factory.env, undefined);
  const headlessCodex = liteWorkerCommand({ provider: 'codex', database: 'board.sqlite', agentId: 'builder', prompt: 'Work', headless: true, env });
  assert.doesNotMatch(headlessCodex.args.join(' '), /HERDR/);
  // Outside herdr the commands stay as they were.
  const plain = liteWorkerCommand({ provider: 'claude', database: 'board.sqlite', agentId: 'builder', env: { PATH: '/bin' } });
  assert.equal(JSON.parse(option(plain.args, '--mcp-config')).mcpServers.factory.env, undefined);
  const plainCodex = liteWorkerCommand({ provider: 'codex', database: 'board.sqlite', agentId: 'builder', env: { PATH: '/bin' } });
  assert.doesNotMatch(plainCodex.args.join(' '), /env=/);
});

test('herdr: the job an agent shows is what it builds, fixes or reviews, else what comes next', () => {
  const tasks = [
    { taskId: 'later', assignee: 'builder', reviewerId: 'reviewer', status: 'ready', problem: 'Later work' },
    { taskId: 'stopped', assignee: 'builder', reviewerId: 'reviewer', status: 'running', paused: true },
    { taskId: 'page', assignee: 'builder', reviewerId: 'reviewer', status: 'running', problem: '\n  Write the page\nwith care' },
    { taskId: 'menu', assignee: 'other', reviewerId: 'builder', status: 'review' },
  ];
  assert.deepEqual(workerJob(tasks, 'builder'), { taskId: 'page', status: 'running', phrase: 'building page', title: 'page: Write the page' });
  assert.equal(workerJob(tasks.filter(task => task.taskId !== 'page'), 'builder').phrase, 'reviewing menu');
  // Work it handed in and that waits for review is shown as such, not as "waiting for work".
  assert.equal(workerJob([{ taskId: 'page', assignee: 'builder', reviewerId: 'reviewer', status: 'review' }], 'builder').phrase, 'handed in page');
  assert.equal(workerJob([{ taskId: 'page', assignee: 'builder', reviewerId: 'reviewer', status: 'verification' }], 'builder').phrase, 'handed in page');
  assert.equal(workerJob([{ taskId: 'page', assignee: 'builder', reviewerId: 'reviewer', status: 'review' }], 'reviewer').phrase, 'reviewing page');
  assert.equal(workerJob([{ ...tasks[2], status: 'revision_required' }], 'builder').phrase, 'fixing page');
  assert.equal(workerJob([tasks[0]], 'builder').phrase, 'next: later');
  assert.equal(workerJob(tasks, 'reviewer'), null);
  assert.equal(workerJob(undefined, 'builder'), null);
  const long = workerJob([{ ...tasks[2], problem: `Line\u0007with a bell ${'x'.repeat(200)}` }], 'builder');
  assert.equal(long.title.length, 80);
  assert.doesNotMatch(long.title, /\u0007/);
});

test('herdr: labels name the agent and its job, and are only for the program herdr detected', () => {
  const job = workerJob([{ taskId: 'page', assignee: 'builder', status: 'running', problem: 'Write the page' }], 'builder');
  const shown = herdrLabelArguments('claude', { agentId: 'builder', job });
  assert.equal(option(shown, '--agent'), 'claude');
  assert.equal(option(shown, '--display-agent'), 'FACTORY · builder');
  assert.equal(option(shown, '--title'), 'page: Write the page');
  assert.deepEqual(shown.filter((_, index) => shown[index - 1] === '--state-label'), ['working=building page', 'idle=idle · building page']);
  assert.deepEqual(shown.filter((_, index) => shown[index - 1] === '--token'), ['factory_agent=builder', 'factory_job=building page']);
  assert.equal(option(shown, '--ttl-ms'), '86400000');
  const idle = herdrLabelArguments('codex', { agentId: 'builder', job: null });
  assert.equal(option(idle, '--agent'), 'codex');
  for (const flag of ['--clear-title', '--clear-state-labels']) assert.ok(idle.includes(flag), flag);
  assert.equal(option(idle, '--clear-token'), 'factory_job');
  assert.deepEqual(herdrClearArguments(), ['--clear-display-agent', '--clear-title', '--clear-state-labels', '--clear-token', 'factory_agent', '--clear-token', 'factory_job']);
});

test('herdr: reports go to herdr\'s command in the background, newest first, in rising order', async () => {
  const { calls, spawnImpl } = fakeSpawn();
  let now = 1_000;
  const herdr = herdrReporter({ env: { ...inside, PATH: '/bin' }, program: 'claude', spawnImpl, clock: () => now });
  herdr.show({ agentId: 'builder' });
  herdr.show({ agentId: 'builder', job: { taskId: 'a', phrase: 'next: a', title: 'a' } });
  herdr.show({ agentId: 'builder', job: { taskId: 'b', phrase: 'building b', title: 'b' } });
  await herdr.settled();
  // The first was already on its way; of the two that waited behind it only the newest is sent.
  assert.equal(calls.length, 2);
  for (const { command, args, options } of calls) {
    assert.equal(command, '/opt/herdr/bin/herdr');
    assert.deepEqual(args.slice(0, 5), ['pane', 'report-metadata', 'w1:p2', '--source', HERDR_SOURCE]);
    assert.equal(options.stdio, 'ignore');
    assert.equal(options.env.HERDR_SOCKET_PATH, '/run/herdr.sock');
  }
  assert.equal(option(calls[1].args, '--title'), 'b');
  // The clock stands still here, and the numbers still rise.
  const numbers = calls.map(call => Number(option(call.args, '--seq')));
  assert.equal(numbers[0], 1_000_000);
  assert.ok(numbers[1] > numbers[0]);
  now = 5_000;
  await herdr.clear();
  assert.equal(Number(option(calls[2].args, '--seq')), 5_000_000);
  assert.ok(calls[2].args.includes('--clear-display-agent'));
});

test('herdr: a missing, failing or stuck herdr never holds a worker up', async () => {
  for (const end of ['throw', 'error']) {
    const { calls, spawnImpl } = fakeSpawn({ end });
    const herdr = herdrReporter({ env: inside, program: 'codex', spawnImpl });
    await herdr.show({ agentId: 'builder' });
    await herdr.clear();
    assert.equal(calls.length, 2, end);
  }
  const { calls, spawnImpl } = fakeSpawn({ end: 'never' });
  const herdr = herdrReporter({ env: inside, program: 'claude', spawnImpl, timeoutMs: 50 });
  const started = Date.now();
  // A real stuck herdr is a running process that keeps Node awake; this stand-in is not, so keep Node awake here.
  const awake = setInterval(() => {}, 1000);
  await herdr.show({ agentId: 'builder' });
  clearInterval(awake);
  assert.ok(Date.now() - started < 2000);
  assert.equal(calls[0].child.killed, true);
});

test('herdr: a worker\'s label goes when its session ends', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'factory-herdr-lite-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const database = join(dir, 'board.sqlite');
  new Factory(database).createSwarm({ mission: 'Write a page', agents: [{ id: 'builder' }, { id: 'reviewer', role: 'verifier' }] });
  const session = new EventEmitter();
  const herdr = fakeSpawn();
  const child = startLiteWorker({ provider: 'claude', database, agentId: 'builder', env: { ...inside, PATH: '/bin' }, spawnImpl: () => session, herdrSpawn: herdr.spawnImpl });
  assert.equal(child, session);
  assert.equal(herdr.calls.length, 0);
  session.emit('exit', 0);
  await sleep(50);
  assert.equal(herdr.calls.length, 1);
  assert.ok(herdr.calls[0].args.includes('--clear-display-agent'));
  // Outside herdr nothing is sent.
  const quiet = fakeSpawn();
  const other = new EventEmitter();
  startLiteWorker({ provider: 'codex', database, agentId: 'builder', env: { PATH: '/bin' }, spawnImpl: () => other, herdrSpawn: quiet.spawnImpl });
  other.emit('exit', 0);
  await sleep(50);
  assert.equal(quiet.calls.length, 0);
});

/**
 * A real board server with a stand-in herdr: Node itself is the "herdr" program, and the folder the server runs in
 * holds a `pane` package, so `node pane report-metadata …` runs it and it writes down what it was told.
 */
async function standInHerdr(dir) {
  const log = join(dir, 'herdr.log');
  await mkdir(join(dir, 'pane'));
  await writeFile(join(dir, 'pane', 'package.json'), JSON.stringify({ main: 'record.cjs' }));
  await writeFile(join(dir, 'pane', 'record.cjs'), "require('node:fs').appendFileSync(process.env.STAND_IN_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');\n");
  return {
    log,
    env: extra => ({ ...process.env, ...inside, HERDR_BIN_PATH: process.execPath, STAND_IN_LOG: log, ...extra }),
    reports: async () => existsSync(log) ? (await readFile(log, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [],
  };
}
async function until(check, what) {
  for (let tries = 0; tries < 150; tries += 1) { const value = await check(); if (value) return value; await sleep(100); }
  assert.fail(`timed out waiting for ${what}`);
}

test('herdr: a worker\'s board server labels its pane with the agent and follows its job', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'factory-herdr-mcp-'));
  const database = join(dir, 'board.sqlite');
  new Factory(database).createSwarm({ mission: 'Write a page', agents: [{ id: 'builder' }, { id: 'reviewer', role: 'verifier' }] });
  const herdr = await standInHerdr(dir);
  const supervisor = new Client({ name: 'herdr-test-root', version: '1.0.0' });
  const worker = new Client({ name: 'herdr-test-worker', version: '1.0.0' });
  const background = new Client({ name: 'herdr-test-background', version: '1.0.0' });
  // Close the servers before removing their folder: Windows will not remove files that are still open.
  t.after(async () => { await supervisor.close(); await worker.close(); await background.close(); await rm(dir, { recursive: true, force: true, maxRetries: 10 }); });
  // Root never labels anything, and neither does a worker that factory-lite did not start in a pane.
  await supervisor.connect(new StdioClientTransport({ command: process.execPath, args: [mcp, database], cwd: dir, env: herdr.env({ FACTORY_HERDR_AGENT: 'claude' }) }));
  await background.connect(new StdioClientTransport({ command: process.execPath, args: [mcp, database, '--actor', 'reviewer'], cwd: dir, env: herdr.env() }));
  await worker.connect(new StdioClientTransport({ command: process.execPath, args: [mcp, database, '--actor', 'builder'], cwd: dir, env: herdr.env({ FACTORY_HERDR_AGENT: 'claude' }) }));
  const first = await until(async () => (await herdr.reports())[0], 'the first label');
  // Node runs the stand-in as its script, so the recorded words start after herdr's first one, pane.
  assert.deepEqual(first.slice(0, 4), ['report-metadata', 'w1:p2', '--source', 'factory:worker']);
  assert.equal(option(first, '--display-agent'), 'FACTORY · builder');
  assert.equal(option(first, '--agent'), 'claude');
  assert.ok(first.includes('--clear-title'));
  const assigned = await supervisor.callTool({ name: 'factory_assign', arguments: { taskId: 'page', assignee: 'builder', problem: 'Write the page', acceptance: 'It reads well',
    verificationPolicy: { mode: 'review-only', reason: 'Judgment.' } } });
  assert.equal(assigned.isError, undefined);
  await worker.callTool({ name: 'factory_workflow', arguments: { action: 'next' } });
  const next = await until(async () => (await herdr.reports()).find(report => report.includes('factory_job=next: page')), 'the next job');
  assert.equal(option(next, '--title'), 'page: Write the page');
  const claimed = await worker.callTool({ name: 'factory_workflow', arguments: { action: 'claim', taskId: 'page' } });
  assert.equal(claimed.isError, undefined, claimed.content?.[0]?.text);
  await until(async () => (await herdr.reports()).some(report => report.includes('working=building page')), 'the claimed job');
  await background.callTool({ name: 'factory_workflow', arguments: { action: 'next' } });
  await sleep(500);
  const reports = await herdr.reports();
  assert.ok(reports.every(report => option(report, '--display-agent') !== 'FACTORY · reviewer' && !report.includes('factory_agent=reviewer')), 'only the worker in the pane labels it');
  const numbers = reports.map(report => Number(option(report, '--seq')));
  assert.deepEqual([...numbers].sort((a, b) => a - b), numbers);
  // A look at an unchanged board sends nothing new.
  const count = reports.length;
  await worker.callTool({ name: 'factory_workflow', arguments: { action: 'next' } });
  await sleep(500);
  assert.equal((await herdr.reports()).length, count);
});
