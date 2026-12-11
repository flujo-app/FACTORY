// `factory router` as a child process in front of the fake model server.
// Stopping: on Linux and macOS the tests send SIGTERM or SIGINT. On Windows a parent cannot send a signal that a
// Node process can catch (child.kill() ends it at once), so there the tests stop the router with the IPC message
// {"schema":"factory.router.stop/1"}, which works on every platform when the router has an IPC channel.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir } from './support/temp-dir.mjs';
import { CLIENT_KEY, call, startFakeUpstream } from './support/fake-upstream.mjs';
import { collectStream } from '../src/model-router.mjs';
import { createPrefixLog, splitRequest } from '../src/router-cli.mjs';

const cliPath = fileURLToPath(new URL('../bin/factory-public.mjs', import.meta.url));
const GPU_KEY_LONG = 'cli-test-gpu-key-0123456789abcdefghijklmnop';
const windows = process.platform === 'win32';
const root = tempDir('factory-router-cli-');
let count = 0;
const folder = () => join(root, String(++count));
const auth = { authorization: `Bearer ${CLIENT_KEY}` };
// The child sees the parent's environment without any key-like variable of its own, plus the keys given.
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(P1_|ROUTER_TEST_)/i.test(name)));
const keyEnv = { ROUTER_TEST_CLIENT_KEY: CLIENT_KEY, ROUTER_TEST_GPU_KEY: GPU_KEY_LONG };

function configFor(fake, dir, extra = {}) {
  return {
    schema: 'factory.router.config/1', host: '127.0.0.1', port: 0,
    gpus: [{ id: 'b300-1', url: fake.url, keyEnv: 'ROUTER_TEST_GPU_KEY' }], clientKeyEnv: 'ROUTER_TEST_CLIENT_KEY',
    timeouts: { connectMs: 2000, firstByteMs: 20_000, idleMs: 20_000 },
    usageLog: join(dir, 'logs', 'usage.jsonl'), requestLog: join(dir, 'logs', 'requests.jsonl'), responseLog: join(dir, 'logs', 'responses.jsonl'),
    ...extra,
  };
}
const writeConfig = (dir, config) => { const path = join(root, `config-${++count}.json`); writeFileSync(path, JSON.stringify(config)); return path; };
const readLines = path => readFileSync(path, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));

const parseLine = line => { try { return JSON.parse(line); } catch { return { text: line }; } };

/** Starts the CLI; resolves once it is listening (or has ended). */
function startCli(args, { env = keyEnv, input = null, ipc = windows } = {}) {
  const child = spawn(process.execPath, [cliPath, 'router', ...args], { env: { ...baseEnv, ...env }, stdio: ['pipe', 'pipe', 'pipe', ...(ipc ? ['ipc'] : [])], windowsHide: true });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.stdin.end(input ?? undefined);
  const exited = new Promise(resolve => child.on('close', code => resolve({ code, stdout, stderr, lines: stdout.split('\n').filter(Boolean).map(parseLine) })));
  const started = new Promise((resolve, reject) => {
    const look = () => { if (stdout.includes('\n')) { child.stdout.off('data', look); resolve(parseLine(stdout.slice(0, stdout.indexOf('\n')))); } };
    child.stdout.on('data', look);
    exited.then(result => reject(Object.assign(new Error(`The router ended before it started: ${result.stderr}`), { result })));
  });
  started.catch(() => {});
  const stop = (signal = 'SIGTERM') => {
    if (child.connected) child.send({ schema: 'factory.router.stop/1' });
    else child.kill(signal);
    return exited;
  };
  return { child, started, exited, stop };
}
// Runs the CLI to its end (for start-up errors).
const runCli = (args, options) => startCli(args, { ipc: false, ...options }).exited;

// The answer a streaming client got, collected from the exact bytes the fake sent.
function collectSent(api, sent) {
  const events = [];
  for (const frame of Buffer.concat(sent).toString('utf8').split(/\r?\n\r?\n/)) {
    const lines = frame.split(/\r?\n/), data = lines.filter(line => line.startsWith('data: ')).map(line => line.slice(6));
    if (data.length) events.push({ event: lines.find(line => line.startsWith('event: '))?.slice(7) ?? 'message', data: data.join('\n') });
  }
  return collectStream(api, events);
}

function assertNoKeys(...texts) {
  for (const text of texts) for (const key of [CLIENT_KEY, GPU_KEY_LONG]) assert.ok(!text.includes(key), 'no key is ever written');
}

test('splitRequest and the prefix log keep only new messages when the last list is an exact prefix', () => {
  assert.deepEqual(splitRequest('chat', { model: 'm', messages: [1], stream: true }), { list: [1], params: { model: 'm', stream: true } });
  assert.deepEqual(splitRequest('anthropic', { system: 's', messages: [] }), { list: [], params: { system: 's' } });
  assert.deepEqual(splitRequest('responses', { input: 'hi', tools: [] }), { list: [{ role: 'user', content: 'hi' }], params: { tools: [] } });
  assert.deepEqual(splitRequest('chat', { messages: 'not a list' }), { list: null, params: { messages: 'not a list' } });
  assert.deepEqual(splitRequest('chat', null), { list: null, params: null });
  assert.deepEqual(splitRequest('models', null), { list: null, params: null });
  const log = createPrefixLog();
  const a = { role: 'user', content: 'a' }, b = { role: 'assistant', content: 'b' }, c = { role: 'user', content: 'c' };
  assert.deepEqual(log.entry(1, 't', 'chat', { messages: [a] }), { base: null, messages: [a], params: {} });
  assert.deepEqual(log.entry(2, 't', 'chat', { messages: [a, b, c] }), { base: 1, messages: [b, c], params: {} });
  assert.deepEqual(log.entry(3, 't', 'chat', { messages: [a, b, c] }), { base: 2, messages: [], params: {} }, 'a retry adds nothing');
  assert.deepEqual(log.entry(4, 't', 'chat', { messages: [a, b] }), { base: null, messages: [a, b], params: {} }, 'a shorter list is sent whole');
  assert.deepEqual(log.entry(5, 't', 'chat', { messages: [a, { ...b, content: 'B' }, c] }), { base: null, messages: [a, { ...b, content: 'B' }, c], params: {} }, 'a changed message breaks the prefix');
  assert.deepEqual(log.entry(6, 'u', 'chat', { messages: [a, b, c] }), { base: null, messages: [a, b, c], params: {} }, 'another task starts afresh');
  assert.deepEqual(log.entry(7, 't', 'anthropic', { messages: [a, { ...b, content: 'B' }, c] }), { base: null, messages: [a, { ...b, content: 'B' }, c], params: {} }, 'another API starts afresh');
  assert.deepEqual(log.entry(8, 't', 'chat', { messages: 'x' }), { base: null, messages: [], params: { messages: 'x' } });
  assert.deepEqual(log.entry(9, 't', 'chat', { messages: [a] }), { base: null, messages: [a], params: {} }, 'a request without a list resets the chain');
  assert.deepEqual(log.entry(10, 't', 'chat', { messages: [{ content: 'a', role: 'user' }] }).base, null, 'exact means the same JSON, key order included');
});

test('factory router serves chat, Responses and Anthropic, writes three logs and stops cleanly', async t => {
  const fake = await startFakeUpstream({ key: GPU_KEY_LONG });
  t.after(() => fake.close());
  const dir = folder(), config = configFor(fake, dir);
  const cli = startCli(['--config', writeConfig(dir, config)]);
  t.after(() => cli.child.kill());
  const started = await cli.started;
  assert.equal(started.schema, 'factory.router.started/1');
  assert.deepEqual(started.gpus, ['b300-1']);
  assert.match(started.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const url = (task, path) => `${started.url}/t/${task}/v1/${path}`;

  const system = { role: 'system', content: 'You fix code.' }, user1 = { role: 'user', content: 'Fix the bug.' };
  const assistant1 = { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'run', arguments: '{"cmd":"ls"}' } }] };
  const tool1 = { role: 'tool', tool_call_id: 'c1', content: 'a.txt' };
  const plan = [
    // [taskId, api, path, body, expected base, expected new messages]
    ['demo.a1', 'chat', 'chat/completions', { model: 'fake-model', messages: [system, user1], temperature: 0.6 }, null, [system, user1]],
    ['demo.a1', 'chat', 'chat/completions', { model: 'fake-model', messages: [system, user1, assistant1, tool1], temperature: 0.6, stream: true }, 1, [assistant1, tool1]],
    ['demo.a2', 'chat', 'chat/completions', { model: 'fake-model', messages: [system, user1] }, null, [system, user1]],
    ['demo.a1', 'chat', 'chat/completions', { model: 'fake-model', messages: [system, { role: 'user', content: 'Start over.' }] }, null, [system, { role: 'user', content: 'Start over.' }]],
    ['demo.r1', 'responses', 'responses', { model: 'fake-model', input: 'Fix the bug.' }, null, [{ role: 'user', content: 'Fix the bug.' }]],
    ['demo.r1', 'responses', 'responses', { model: 'fake-model', input: [{ role: 'user', content: 'Fix the bug.' }, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] }], stream: true }, 5, [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] }]],
    ['demo.m1', 'anthropic', 'messages', { model: 'fake-model', max_tokens: 64, system: 'You fix code.', messages: [{ role: 'user', content: 'Fix it.' }] }, null, [{ role: 'user', content: 'Fix it.' }]],
    ['demo.m1', 'anthropic', 'messages', { model: 'fake-model', max_tokens: 64, system: 'You fix code.', messages: [{ role: 'user', content: 'Fix it.' }, { role: 'assistant', content: 'Ok.' }, { role: 'user', content: 'Go on.' }], stream: true }, 7, [{ role: 'assistant', content: 'Ok.' }, { role: 'user', content: 'Go on.' }]],
  ];
  const answers = [];
  for (const [taskId, , path, body] of plan) {
    const answer = await call(url(taskId, path), { headers: path === 'messages' ? { 'x-api-key': CLIENT_KEY } : auth, body });
    assert.equal(answer.status, 200, `${taskId} ${path}: ${answer.bytes}`);
    answers.push(answer);
  }
  assert.equal((await call(url('demo.a1', 'chat/completions'), { headers: { authorization: 'Bearer wrong-key-wrong-key-wrong-key-wrong' }, body: plan[0][3] })).status, 401);
  // A key that a client put into a message never reaches a log.
  const leaky = { model: 'fake-model', messages: [{ role: 'user', content: `the keys are ${CLIENT_KEY} and ${GPU_KEY_LONG}` }] };
  assert.equal((await call(url('demo.k1', 'chat/completions'), { headers: auth, body: leaky })).status, 200);
  const models = await call(url('demo.a1', 'models'), { method: 'GET', headers: auth });
  assert.equal(models.status, 200);
  assert.ok(fake.requests.every(request => request.headers.authorization === `Bearer ${GPU_KEY_LONG}`), 'the GPU key goes upstream');

  const result = await cli.stop('SIGTERM');
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(result.lines.at(-1), { schema: 'factory.router.stopped/1', requests: plan.length + 2 });
  assert.equal(result.lines.length, 2);

  const usage = readLines(config.usageLog), requests = readLines(config.requestLog), responses = readLines(config.responseLog);
  const total = plan.length + 2;
  assert.equal(usage.length, total);
  assert.ok(usage.every(record => record.schema === 'factory.router.usage/1' && record.gpuId === 'b300-1' && record.pinned === true));
  assert.deepEqual(requests.map(entry => entry.seq), Array.from({ length: total }, (_, index) => index + 1));
  assert.deepEqual(responses.map(entry => entry.seq), requests.map(entry => entry.seq));
  for (const [index, [taskId, api, , body, base, messages]] of plan.entries()) {
    const entry = requests[index], reply = responses[index];
    const { messages: _m, input: _i, ...params } = body;
    assert.deepEqual(entry, { schema: 'factory.router.request/1', seq: index + 1, at: usage[index].at, taskId, api, base, messages, params }, `request ${index + 1}`);
    assert.deepEqual(Object.keys(reply), ['schema', 'seq', 'at', 'taskId', 'gpuId', 'api', 'status', 'clientStream', 'firstByteMs', 'totalMs', 'usage', 'response', 'error']);
    assert.deepEqual([reply.schema, reply.taskId, reply.gpuId, reply.api, reply.status, reply.clientStream, reply.error], ['factory.router.response/1', taskId, 'b300-1', api, 200, body.stream === true, null]);
    assert.deepEqual([reply.firstByteMs, reply.totalMs], [usage[index].firstByteMs, usage[index].totalMs]);
    assert.ok(Date.parse(reply.at) >= Date.parse(entry.at));
    assert.deepEqual(reply.usage, { inputTokens: usage[index].inputTokens, outputTokens: usage[index].outputTokens, cachedInputTokens: usage[index].cachedInputTokens });
    assert.ok(reply.usage.outputTokens > 0, 'usage is filled in');
    if (body.stream) assert.deepEqual(reply.response, collectSent(api, fake.requests[index].sent), `streamed answer ${index + 1}`);
    else assert.deepEqual(reply.response, answers[index].json, `answer ${index + 1}`);
  }
  assert.equal(requests[6].params.system, 'You fix code.', 'Anthropic keeps system in params');
  assert.equal(responses[1].response.choices[0].message.reasoning_content, 'Thinking about it.');
  assert.equal(responses[5].response.status, 'completed');
  assert.equal(responses[7].response.type, 'message');
  assert.equal(requests[plan.length].messages[0].content, 'the keys are [redacted] and [redacted]');
  assert.deepEqual([requests.at(-1).api, requests.at(-1).base, requests.at(-1).messages, requests.at(-1).params], ['models', null, [], null]);
  assert.deepEqual([responses.at(-1).api, responses.at(-1).response, responses.at(-1).status], ['models', null, 200]);
  assertNoKeys(result.stdout, result.stderr, ...[config.usageLog, config.requestLog, config.responseLog].map(path => readFileSync(path, 'utf8')));

  // A second run appends to the same logs and counts from 1 again.
  const again = startCli(['--config', `@${writeConfig(dir, config)}`]);
  t.after(() => again.child.kill());
  const second = await again.started;
  assert.equal((await call(`${second.url}/t/demo.a1/v1/chat/completions`, { headers: auth, body: plan[0][3] })).status, 200);
  const ended = await again.stop('SIGINT');
  assert.equal(ended.code, 0, ended.stderr);
  assert.deepEqual(ended.lines.at(-1), { schema: 'factory.router.stopped/1', requests: 1 });
  const appended = readLines(config.requestLog);
  assert.equal(appended.length, total + 1);
  assert.deepEqual([appended.at(-1).seq, appended.at(-1).base], [1, null]);
});

test('the config can come from standard input; a stop during a long turn still logs that turn', async t => {
  const fake = await startFakeUpstream({ key: GPU_KEY_LONG, delayMs: 30_000, tickMs: 100 });
  t.after(() => fake.close());
  const dir = folder(), config = configFor(fake, dir);
  const cli = startCli(['--config', '-'], { input: JSON.stringify(config) });
  t.after(() => cli.child.kill());
  const started = await cli.started;
  const pending = call(`${started.url}/t/slow.a1/v1/chat/completions`, { headers: auth, body: { model: 'fake-model', messages: [{ role: 'user', content: 'hi' }], stream: true } });
  for (let tries = 0; tries < 200 && !(fake.requests[0]?.sent.length >= 4); tries++) await new Promise(resolve => setTimeout(resolve, 10));
  const stopAt = performance.now();
  const result = await cli.stop('SIGTERM');
  assert.ok(performance.now() - stopAt < 10_000, 'the stop does not wait for the turn to end');
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.lines.at(-1), { schema: 'factory.router.stopped/1', requests: 1 });
  const answer = await pending;
  assert.equal(answer.complete, false, 'the client sees the stream cut');
  const [reply] = readLines(config.responseLog);
  assert.ok(['ROUTER_CLIENT_CLOSED', 'ROUTER_UPSTREAM_BROKE'].includes(reply.error), reply.error);
  assert.equal(reply.clientStream, true);
  assert.ok(reply.response.choices[0].message.content.length > 0, 'what arrived before the stop is kept');
  assert.equal(readLines(config.usageLog).length, 1);
  assert.equal(readLines(config.requestLog).length, 1);
});

test('the IPC stop message works on every platform', async t => {
  const fake = await startFakeUpstream({ key: GPU_KEY_LONG });
  t.after(() => fake.close());
  const dir = folder(), config = configFor(fake, dir, { usageLog: undefined, responseLog: null });
  const cli = startCli(['--config', writeConfig(dir, config)], { ipc: true });
  t.after(() => cli.child.kill());
  const started = await cli.started;
  assert.equal((await call(`${started.url}/t/ipc.a1/v1/responses`, { headers: auth, body: { model: 'fake-model', input: 'hi' } })).status, 200);
  const result = await cli.stop();
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(result.lines.at(-1), { schema: 'factory.router.stopped/1', requests: 1 });
  assert.equal(readLines(config.requestLog).length, 1, 'a log left out of the config is simply not written');
});

test('missing, short or malformed keys stop the start with ROUTER_KEY and never show the key', async t => {
  const fake = await startFakeUpstream({ key: GPU_KEY_LONG });
  t.after(() => fake.close());
  const dir = folder(), path = writeConfig(dir, configFor(fake, dir));
  const shortKey = 'short-secret-value-123';
  const cases = [
    [{ ROUTER_TEST_GPU_KEY: GPU_KEY_LONG }, 'ROUTER_TEST_CLIENT_KEY'],
    [{ ROUTER_TEST_CLIENT_KEY: shortKey, ROUTER_TEST_GPU_KEY: GPU_KEY_LONG }, 'ROUTER_TEST_CLIENT_KEY'],
    [{ ROUTER_TEST_CLIENT_KEY: CLIENT_KEY }, 'ROUTER_TEST_GPU_KEY'],
    [{ ROUTER_TEST_CLIENT_KEY: CLIENT_KEY, ROUTER_TEST_GPU_KEY: shortKey }, 'ROUTER_TEST_GPU_KEY'],
    [{ ROUTER_TEST_CLIENT_KEY: CLIENT_KEY, ROUTER_TEST_GPU_KEY: `${GPU_KEY_LONG} x` }, 'ROUTER_TEST_GPU_KEY'],
  ];
  for (const [env, name] of cases) {
    const result = await runCli(['--config', path], { env });
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
    const error = JSON.parse(result.stderr);
    assert.deepEqual(Object.keys(error), ['code', 'message']);
    assert.equal(error.code, 'ROUTER_KEY');
    assert.match(error.message, new RegExp(name));
    assertNoKeys(result.stderr);
    assert.ok(!result.stderr.includes(shortKey));
  }
  assert.equal(fake.requests.length, 0);
});

test('bad arguments, configs and ports stop the start with a coded error', async t => {
  const fake = await startFakeUpstream({ key: GPU_KEY_LONG });
  t.after(() => fake.close());
  const dir = folder(), good = configFor(fake, dir);
  const blocker = createServer();
  await new Promise(resolve => blocker.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => blocker.close(resolve)));
  const cases = [
    [[], 'ROUTER_USAGE'],
    [['--config'], 'ROUTER_USAGE'],
    [['--config', '@'], 'ROUTER_USAGE'],
    [['--config', join(dir, 'missing.json')], 'ROUTER_CONFIG'],
    [['--config', writeConfig(dir, { ...good, schema: 'factory.router.config/2' })], 'ROUTER_CONFIG'],
    [['--config', writeConfig(dir, { ...good, extra: 1 })], 'ROUTER_CONFIG'],
    [['--config', writeConfig(dir, { ...good, gpus: [{ ...good.gpus[0], key: GPU_KEY_LONG }] })], 'ROUTER_CONFIG'],
    [['--config', writeConfig(dir, { ...good, gpus: [] })], 'ROUTER_CONFIG'],
    [['--config', writeConfig(dir, { ...good, gpus: [{ ...good.gpus[0], url: 'http://127.0.0.1:1/api' }] })], 'ROUTER_CONFIG'],
    [['--config', writeConfig(dir, { ...good, gpus: [good.gpus[0], good.gpus[0]] })], 'ROUTER_CONFIG'],
    [['--config', writeConfig(dir, { ...good, clientKeyEnv: 'NOT A NAME' })], 'ROUTER_CONFIG'],
    [['--config', writeConfig(dir, { ...good, usageLog: 'relative/usage.jsonl' })], 'ROUTER_CONFIG'],
    [['--config', writeConfig(dir, { ...good, responseLog: good.requestLog })], 'ROUTER_CONFIG'],
    [['--config', writeConfig(dir, { ...good, timeouts: { idleMs: 0 } })], 'ROUTER_CONFIG'],
    [['--config', writeConfig(dir, { ...good, port: 70000 })], 'ROUTER_CONFIG'],
    [['--config', writeConfig(dir, { ...good, port: blocker.address().port })], 'ROUTER_LISTEN'],
  ];
  for (const [args, code] of cases) {
    const result = await runCli(args);
    assert.equal(result.code, 1, `${args.join(' ')}: ${result.stdout}`);
    assert.equal(JSON.parse(result.stderr).code, code, `${args.join(' ')}: ${result.stderr}`);
    assertNoKeys(result.stdout, result.stderr);
  }
  const notJson = join(dir, 'not.json');
  writeFileSync(notJson, '{"schema":');
  assert.equal(JSON.parse((await runCli(['--config', notJson])).stderr).code, 'ROUTER_CONFIG');
  assert.equal(JSON.parse((await runCli(['--config', '-'], { input: '[]' })).stderr).code, 'ROUTER_CONFIG');

  const help = await runCli(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /^Usage: factory router --config/);
  const top = await new Promise(resolve => {
    const child = spawn(process.execPath, [cliPath, '--help'], { windowsHide: true });
    let text = '';
    child.stdout.on('data', chunk => { text += chunk; });
    child.on('close', () => resolve(text));
  });
  assert.match(top, /factory router --config <file \| @file \| ->/);
  assert.match(top, /factory swarm </, 'the swarm line stays');
});
