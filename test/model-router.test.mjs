import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { collectStream, createPinRegistry, rendezvousRank, startModelRouter } from '../src/model-router.mjs';
import { createSlowLane } from '../src/pools/slow-lane.mjs';
import { CLIENT_KEY, FAKE_TOOL_INPUT, GPU_KEY, call, fakeText, refusedUrl, runFourTurnCases, startFakeUpstream } from './support/fake-upstream.mjs';

const sha = text => createHash('sha256').update(text).digest('hex');
const auth = { authorization: `Bearer ${CLIENT_KEY}` };
const chatBody = (extra = {}) => ({ model: 'fake-model', messages: [{ role: 'user', content: 'hi' }], ...extra });
// A task id whose rendezvous ranking starts with the given GPU.
const taskFor = (ids, gpuId, skip = 0) => {
  for (let index = 0; ; index++) if (rendezvousRank(`task-${index}`, ids)[0] === gpuId && skip-- === 0) return `task-${index}`;
};

// Fakes (or 'refused' for a closed port), a registry over them and one router; all closed after the test.
async function setup(t, { fakes: plans = [{}], reader, timeouts } = {}) {
  const fakes = [];
  for (const plan of plans) {
    const fake = plan === 'refused' ? { url: await refusedUrl(), requests: [], options: {}, close: async () => {} } : await startFakeUpstream({ key: GPU_KEY, ...plan });
    t.after(() => fake.close());
    fakes.push(fake);
  }
  const gpus = fakes.map((fake, index) => ({ id: `gpu${index}`, url: fake.url, key: GPU_KEY }));
  const registry = createPinRegistry({ gpus });
  const usage = [];
  const router = await startModelRouter({ gpus, registry: reader ?? registry.reader(), clientKeys: [CLIENT_KEY], timeouts, onUsage: record => usage.push(record) });
  t.after(() => router.close());
  return { fakes, ids: gpus.map(gpu => gpu.id), registry, router, usage, base: task => `${router.url}/t/${task}/v1` };
}

test('rendezvousRank orders GPUs by sha256(task, NUL, GPU), highest first', () => {
  const ids = ['gpu-a', 'gpu-b', 'gpu-c', 'gpu-d'];
  const expected = [...ids].sort((a, b) => sha(`t1\0${b}`).localeCompare(sha(`t1\0${a}`)));
  assert.deepEqual(rendezvousRank('t1', ids), expected);
  assert.deepEqual(rendezvousRank('t1', [...ids].reverse()), expected, 'input order never matters');
  assert.deepEqual(rendezvousRank('t1', ids.filter(id => id !== expected[0])), expected.slice(1), 'losing a GPU keeps the order of the rest');
  const first = new Set(Array.from({ length: 200 }, (_, index) => rendezvousRank(`spread-${index}`, ids)[0]));
  assert.equal(first.size, 4, 'tasks spread over every GPU');
  assert.throws(() => rendezvousRank(1, ids), TypeError);
  assert.throws(() => rendezvousRank('t1', 'gpu-a'), TypeError);
  assert.throws(() => rendezvousRank('t1', [1]), TypeError);
});

test('the pin registry pins once, moves tasks once when a GPU goes down and never moves them back', () => {
  const ids = ['g0', 'g1', 'g2'];
  const registry = createPinRegistry({ gpus: ids.map(id => ({ id })) });
  const reader = registry.reader();
  const task = taskFor(ids, 'g0'), next = rendezvousRank(task, ids)[1];
  const stays = taskFor(ids, 'g1');
  assert.equal(reader.get(task), null);
  assert.equal(registry.pin(task), 'g0');
  assert.equal(registry.pin(task), 'g0');
  assert.equal(registry.pin(stays), 'g1');
  assert.deepEqual(registry.markDown('g0'), [task]);
  assert.equal(reader.get(task), next);
  assert.equal(reader.get(stays), 'g1');
  assert.deepEqual(registry.markDown('g0'), [], 'a second report moves nothing');
  registry.markUp('g0');
  assert.equal(reader.get(task), next, 'markUp moves nothing back');
  assert.equal(registry.pin(taskFor(ids, 'g0', 1)), 'g0', 'a GPU that is up again takes new pins');
  reader.report('g1', false);
  assert.notEqual(reader.get(stays), 'g1');
  reader.report('g1', true);
  assert.deepEqual(registry.snapshot().gpus, [{ id: 'g0', up: true }, { id: 'g1', up: true }, { id: 'g2', up: true }]);
  for (const id of ids) registry.markDown(id);
  assert.throws(() => registry.pin('fresh-task'), { code: 'ROUTER_NO_UPSTREAM' });
  assert.equal(Object.keys(registry.snapshot().pins).length, 3, 'tasks with nowhere to go keep their pin');
  assert.throws(() => createPinRegistry({ gpus: [] }), TypeError);
  assert.throws(() => createPinRegistry({ gpus: [{ id: 'g0' }, { id: 'g0' }] }), TypeError);
  assert.throws(() => createPinRegistry({ gpus: [{ id: 'bad id' }] }), TypeError);
  assert.throws(() => registry.pin('bad task!'), TypeError);
  assert.throws(() => registry.markDown('unknown'), TypeError);
});

test('collectStream joins chat content, reasoning and tool calls by index', () => {
  const chunk = (delta, finish = null) => ({ event: 'message', data: JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 5, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }] }) });
  const events = [
    chunk({ role: 'assistant', content: '' }), chunk({ reasoning_content: 'think ' }), chunk({ reasoning_content: 'more' }), chunk({ content: 'Hel' }), chunk({ content: 'lo' }),
    chunk({ tool_calls: [{ index: 1, id: 'call_b', type: 'function', function: { name: 'second', arguments: '' } }] }),
    chunk({ tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'first', arguments: '{"a":' } }] }),
    chunk({ tool_calls: [{ index: 1, function: { arguments: '{}' } }] }),
    chunk({ tool_calls: [{ index: 0, function: { arguments: '1}' } }] }),
    chunk({}, 'tool_calls'),
    { event: 'message', data: { id: 'c1', object: 'chat.completion.chunk', created: 5, model: 'm', choices: [], usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 } } },
    { event: 'message', data: '[DONE]' },
  ];
  assert.deepEqual(collectStream('chat', events), {
    id: 'c1', object: 'chat.completion', created: 5, model: 'm',
    choices: [{ index: 0, finish_reason: 'tool_calls', logprobs: null, message: { role: 'assistant', content: 'Hello', reasoning_content: 'think more', tool_calls: [
      { id: 'call_a', type: 'function', function: { name: 'first', arguments: '{"a":1}' } },
      { id: 'call_b', type: 'function', function: { name: 'second', arguments: '{}' } }] } }],
    usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
  });
  assert.equal(collectStream('chat', [chunk({ tool_calls: [{ index: 0, id: 'x', function: { name: 'f', arguments: '{}' } }] })]).choices[0].message.content, null);
  assert.throws(() => collectStream('chat', [{ event: 'message', data: '[DONE]' }]), { code: 'ROUTER_UPSTREAM_BROKE' });
  assert.throws(() => collectStream('chat', [{ event: 'message', data: '{"error":{"message":"overloaded"}}' }]), { code: 'ROUTER_UPSTREAM_BROKE', message: /overloaded/ });
  assert.throws(() => collectStream('chat', [{ event: 'message', data: '{"id":' }]), { code: 'ROUTER_UPSTREAM_BROKE' });
  assert.throws(() => collectStream('embeddings', []), TypeError);
  assert.throws(() => collectStream('chat', 'data: x'), TypeError);
});

test('collectStream returns the final Responses object, or fails without one', () => {
  const event = (type, value = {}) => ({ event: type, data: JSON.stringify({ type, ...value }) });
  const created = event('response.created', { response: { id: 'r1', status: 'in_progress' } });
  for (const [type, status] of [['response.completed', 'completed'], ['response.incomplete', 'incomplete'], ['response.failed', 'failed']]) {
    const final = { id: 'r1', object: 'response', status, output: [], usage: { input_tokens: 1, output_tokens: 2 } };
    assert.deepEqual(collectStream('responses', [created, event('response.output_text.delta', { delta: 'x' }), event(type, { response: final })]), final);
  }
  assert.throws(() => collectStream('responses', [created]), { code: 'ROUTER_UPSTREAM_BROKE' });
  assert.throws(() => collectStream('responses', [created, event('error', { message: 'model crashed' })]), { code: 'ROUTER_UPSTREAM_BROKE', message: /model crashed/ });
});

test('collectStream builds an Anthropic message with thinking, text and tool input', () => {
  const event = (type, value = {}) => ({ event: type, data: JSON.stringify({ type, ...value }) });
  const events = [
    event('message_start', { message: { id: 'm1', type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 1 } } }),
    event('ping'),
    event('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }),
    event('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: 'Hmm ' } }),
    event('content_block_delta', { index: 0, delta: { type: 'thinking_delta', thinking: 'yes.' } }),
    event('content_block_delta', { index: 0, delta: { type: 'signature_delta', signature: 'sig' } }),
    event('content_block_stop', { index: 0 }),
    event('content_block_start', { index: 1, content_block: { type: 'text', text: '' } }),
    event('content_block_delta', { index: 1, delta: { type: 'text_delta', text: 'Run ' } }),
    event('content_block_delta', { index: 1, delta: { type: 'text_delta', text: 'it.' } }),
    event('content_block_stop', { index: 1 }),
    event('content_block_start', { index: 2, content_block: { type: 'tool_use', id: 'tu1', name: 'run', input: {} } }),
    event('content_block_delta', { index: 2, delta: { type: 'input_json_delta', partial_json: '{"cmd":' } }),
    event('content_block_delta', { index: 2, delta: { type: 'input_json_delta', partial_json: '"ls"}' } }),
    event('content_block_stop', { index: 2 }),
    event('content_block_start', { index: 3, content_block: { type: 'tool_use', id: 'tu2', name: 'noop', input: {} } }),
    event('content_block_stop', { index: 3 }),
    event('message_delta', { delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 9 } }),
    event('message_stop'),
  ];
  assert.deepEqual(collectStream('anthropic', events), {
    id: 'm1', type: 'message', role: 'assistant', model: 'm', stop_reason: 'tool_use', stop_sequence: null, usage: { input_tokens: 5, output_tokens: 9 },
    content: [
      { type: 'thinking', thinking: 'Hmm yes.', signature: 'sig' },
      { type: 'text', text: 'Run it.' },
      { type: 'tool_use', id: 'tu1', name: 'run', input: { cmd: 'ls' } },
      { type: 'tool_use', id: 'tu2', name: 'noop', input: {} },
    ],
  });
  assert.throws(() => collectStream('anthropic', events.slice(1)), { code: 'ROUTER_UPSTREAM_BROKE' });
  assert.throws(() => collectStream('anthropic', [events[0], events[11], event('content_block_delta', { index: 2, delta: { type: 'input_json_delta', partial_json: '{"cmd' } })]), { code: 'ROUTER_UPSTREAM_BROKE' });
  assert.throws(() => collectStream('anthropic', [events[0], event('error', { error: { type: 'overloaded_error', message: 'Overloaded' } })]), { code: 'ROUTER_UPSTREAM_BROKE', message: /Overloaded/ });
});

test('the router asks for a client key and knows its routes', async t => {
  const { base, router, fakes, usage } = await setup(t);
  const url = `${base('task-a')}/chat/completions`;
  for (const headers of [{}, { authorization: 'Bearer wrong-key-wrong-key-wrong-key-wrong' }, { 'x-api-key': CLIENT_KEY + 'x' }, { authorization: CLIENT_KEY }]) {
    const answer = await call(url, { headers, body: chatBody() });
    assert.equal(answer.status, 401);
    assert.deepEqual(answer.json, { error: { type: 'router_error', code: 'ROUTER_AUTH', message: answer.json.error.message } });
  }
  assert.equal((await call(url, { headers: auth, body: chatBody() })).status, 200);
  assert.equal((await call(`${base('task-a')}/messages`, { headers: { 'x-api-key': CLIENT_KEY }, body: chatBody() })).status, 200);
  for (const [path, method] of [['/t/bad%20task/v1/chat/completions', 'POST'], ['/t/task-a/v1/embeddings', 'POST'], ['/t/task-a/v1/chat/completions', 'GET'],
    ['/t/task-a/v1/models', 'POST'], ['/v1/chat/completions', 'POST'], ['/t/task-a/chat/completions', 'POST'], [`/t/${'x'.repeat(129)}/v1/models`, 'GET']]) {
    const answer = await call(router.url + path, { method, headers: auth, body: method === 'POST' ? chatBody() : undefined });
    assert.equal(answer.status, 404, path);
    assert.equal(answer.json.error.code, 'ROUTER_NO_TASK');
  }
  for (const body of ['{"model":', '[1,2]', 'null']) {
    const answer = await call(url, { headers: auth, body });
    assert.equal(answer.status, 400);
    assert.equal(answer.json.error.code, 'ROUTER_BAD_REQUEST');
  }
  assert.equal(fakes[0].requests.length, 2, 'refused requests never reach a GPU');
  assert.deepEqual(usage.map(record => [record.status, record.error ?? null]), [[200, null], [200, null], [400, 'ROUTER_BAD_REQUEST'], [400, 'ROUTER_BAD_REQUEST'], [400, 'ROUTER_BAD_REQUEST']], 'usage is recorded once a task is named');
  const reader = { get: () => null, report: () => {} }, gpus = [{ id: 'g', url: fakes[0].url }];
  await assert.rejects(startModelRouter({ gpus, reader, clientKeys: [CLIENT_KEY] }), TypeError);
  await assert.rejects(startModelRouter({ gpus, registry: reader, clientKeys: ['short'] }), TypeError);
  await assert.rejects(startModelRouter({ gpus: [{ id: 'g', url: 'http://127.0.0.1:1/api' }], registry: reader, clientKeys: [CLIENT_KEY] }), TypeError);
  await assert.rejects(startModelRouter({ gpus: [{ id: 'g', url: 'ftp://127.0.0.1/v1' }], registry: reader, clientKeys: [CLIENT_KEY] }), TypeError);
  await assert.rejects(startModelRouter({ gpus: [...gpus, ...gpus], registry: reader, clientKeys: [CLIENT_KEY] }), TypeError);
  await assert.rejects(startModelRouter({ gpus, registry: reader, clientKeys: [CLIENT_KEY], timeouts: { totalMs: 5 } }), TypeError);
  await assert.rejects(startModelRouter({ gpus, registry: reader, clientKeys: [CLIENT_KEY], timeouts: { idleMs: 0 } }), TypeError);
  // Node timers wrap anything above 2^31 - 1 ms to 1 ms, which would cut every turn at once.
  for (const name of ['connectMs', 'firstByteMs', 'idleMs', 'downMs']) {
    const started = await startModelRouter({ gpus, registry: reader, clientKeys: [CLIENT_KEY], timeouts: { [name]: 2 ** 31 } }).catch(error => error);
    if (typeof started?.close === 'function') await started.close();   // a wrong start must fail, not hang the test
    assert.ok(started instanceof TypeError, `${name} above 2^31 - 1 ms is refused`);
  }
});

test('a usage callback that throws or rejects never breaks a request or the router', async t => {
  const fake = await startFakeUpstream({ key: GPU_KEY });
  t.after(() => fake.close());
  const gpus = [{ id: 'gpu0', url: fake.url, key: GPU_KEY }];
  const registry = createPinRegistry({ gpus });
  const seen = [];
  for (const onUsage of [async () => { throw new Error('ledger down'); }, () => { throw new Error('ledger down'); }]) {
    const router = await startModelRouter({ gpus, registry: registry.reader(), clientKeys: [CLIENT_KEY], onUsage: record => { seen.push(record.status); return onUsage(); } });
    t.after(() => router.close());
    for (const stream of [false, true]) assert.equal((await call(`${router.url}/t/task-l/v1/chat/completions`, { headers: auth, body: chatBody({ stream }) })).status, 200);
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(seen, [200, 200, 200, 200]);
});

test('upstream calls always stream, carry the GPU key instead of the client key and report usage', async t => {
  const { base, fakes, usage, registry } = await setup(t);
  registry.pin('task-u');
  const answer = await call(`${base('task-u')}/chat/completions`, { headers: { ...auth, 'x-trace': 'kept' }, body: chatBody({ temperature: 0.2, stream_options: { other: 1 } }) });
  assert.equal(answer.status, 200);
  assert.equal(answer.json.choices[0].message.content, fakeText(3));
  assert.equal(answer.json.choices[0].message.reasoning_content, 'Thinking about it.');
  const sent = fakes[0].requests[0];
  assert.deepEqual(sent.body, chatBody({ temperature: 0.2, stream: true, stream_options: { other: 1, include_usage: true } }));
  assert.equal(sent.headers.authorization, `Bearer ${GPU_KEY}`);
  assert.equal(sent.headers['x-api-key'], GPU_KEY);
  assert.equal(sent.headers['x-trace'], 'kept');
  assert.ok(!JSON.stringify(sent.headers).includes(CLIENT_KEY), 'the client key never reaches the GPU');
  assert.deepEqual({ ...usage[0], at: undefined, firstByteMs: undefined, totalMs: undefined }, {
    schema: 'factory.router.usage/1', at: undefined, taskId: 'task-u', gpuId: 'gpu0', api: 'chat', model: 'fake-model', clientStream: false, status: 200,
    inputTokens: 12, outputTokens: 3, cachedInputTokens: 4, firstByteMs: undefined, totalMs: undefined, tries: 1, pinned: true,
  });
  assert.ok(Number.isInteger(usage[0].firstByteMs) && usage[0].totalMs >= usage[0].firstByteMs);

  const anthropic = await call(`${base('task-u')}/messages?beta=true`, { headers: { 'x-api-key': CLIENT_KEY, 'anthropic-version': '2023-06-01' }, body: { model: 'fake-model', max_tokens: 9, messages: [] } });
  assert.equal(anthropic.status, 200);
  assert.equal(anthropic.json.content[0].text, fakeText(3));
  assert.equal(fakes[0].requests[1].url, '/v1/messages?beta=true');
  assert.equal(fakes[0].requests[1].headers['anthropic-version'], '2023-06-01');
  assert.deepEqual(fakes[0].requests[1].body, { model: 'fake-model', max_tokens: 9, messages: [], stream: true });
  assert.deepEqual([usage[1].api, usage[1].inputTokens, usage[1].outputTokens, usage[1].cachedInputTokens], ['anthropic', 12, 3, 4]);

  const streamed = await call(`${base('task-u')}/chat/completions`, { headers: auth, body: chatBody({ stream: true }) });
  assert.equal(streamed.status, 200);
  assert.ok(streamed.bytes.equals(Buffer.concat(fakes[0].requests[2].sent)), 'a streaming client gets the bytes unchanged');
  assert.match(streamed.bytes.toString(), /data: \[DONE\]\n\n$/);
  assert.deepEqual([usage[2].clientStream, usage[2].inputTokens, usage[2].outputTokens], [true, 12, 3]);

  fakes[0].options.crlf = true;
  const responses = await call(`${base('task-u')}/responses`, { headers: auth, body: { model: 'fake-model', input: 'hi' } });
  assert.equal(responses.status, 200);
  assert.equal(responses.json.status, 'completed');
  assert.equal(responses.json.output[0].content[0].text, fakeText(3));
  assert.deepEqual([usage[3].api, usage[3].inputTokens, usage[3].outputTokens, usage[3].cachedInputTokens], ['responses', 12, 3, 4]);

  const models = await call(`${base('task-u')}/models`, { method: 'GET', headers: auth });
  assert.equal(models.status, 200);
  assert.equal(models.json.data[0].id, 'fake-model');
  assert.equal(fakes[0].requests[4].method, 'GET');
  assert.equal(usage[4].api, 'models');
});

test('two routers sharing one registry send every call of a task to its pinned GPU', async t => {
  const { fakes, ids, registry, router, usage } = await setup(t, { fakes: [{}, {}, {}] });
  const second = await startModelRouter({ gpus: ids.map((id, index) => ({ id, url: fakes[index].url, key: GPU_KEY })), registry: registry.reader(), clientKeys: [CLIENT_KEY], onUsage: record => usage.push(record) });
  t.after(() => second.close());
  const pinned = registry.pin('shared-task');
  const answers = await Promise.all(Array.from({ length: 20 }, (_, index) => call(`${[router, second][index % 2].url}/t/shared-task/v1/chat/completions`, { headers: auth, body: chatBody({ stream: index % 4 === 0 }) })));
  assert.ok(answers.every(answer => answer.status === 200));
  assert.deepEqual(fakes.map(fake => fake.requests.length), ids.map(id => (id === pinned ? 20 : 0)));
  assert.equal(usage.length, 20);
  assert.ok(usage.every(record => record.gpuId === pinned && record.pinned && record.tries === 1));
});

test('failover before the first byte moves the task once and never back', async t => {
  for (const kind of ['refused', 503, 303, 'first-byte timeout']) {
    await t.test(String(kind), async t => {
      const plan = kind === 'refused' ? 'refused' : kind === 'first-byte timeout' ? { silentMs: 3000 } : { status: kind };
      const { base, fakes, ids, registry, usage } = await setup(t, { fakes: [plan, {}, {}], timeouts: { firstByteMs: 300 } });
      const task = taskFor(ids, 'gpu0'), next = rendezvousRank(task, ids)[1];
      assert.equal(registry.pin(task), 'gpu0');
      const first = await call(`${base(task)}/chat/completions`, { headers: auth, body: chatBody() });
      assert.equal(first.status, 200);
      assert.equal(first.json.choices[0].message.content, fakeText(3));
      assert.deepEqual([usage[0].gpuId, usage[0].tries, usage[0].pinned], [next, 2, true]);
      assert.equal(registry.reader().get(task), next);
      assert.equal(registry.snapshot().gpus[0].up, false, 'the failed GPU is reported down');
      registry.markUp('gpu0');
      fakes[0].options.status = 200;
      fakes[0].options.silentMs = 0;
      const again = await call(`${base(task)}/chat/completions`, { headers: auth, body: chatBody({ stream: true }) });
      assert.equal(again.status, 200);
      assert.deepEqual([usage[1].gpuId, usage[1].tries], [next, 1], 'no move back after markUp');
      assert.equal(fakes[0].requests.length, kind === 'refused' ? 0 : 1);
    });
  }
});

test('a kept-alive connection the GPU dropped is sent again, not counted as a down GPU', async t => {
  const { base, fakes, ids, registry, usage } = await setup(t, { fakes: [{ dropReused: true }, {}] });
  const task = taskFor(ids, 'gpu0');
  registry.pin(task);
  for (let index = 0; index < 3; index++) assert.equal((await call(`${base(task)}/chat/completions`, { headers: auth, body: chatBody() })).status, 200);
  assert.deepEqual(usage.map(record => [record.gpuId, record.tries]), [['gpu0', 1], ['gpu0', 1], ['gpu0', 1]]);
  assert.equal(registry.snapshot().gpus[0].up, true);
  assert.equal(fakes[1].requests.length, 0);
});

test('failover tries at most one other GPU, then reports the failure', async t => {
  const { base, fakes, ids, registry, usage } = await setup(t, { fakes: [{ status: 503 }, { status: 500 }, { status: 502 }] });
  registry.pin('task-f');
  const answer = await call(`${base('task-f')}/chat/completions`, { headers: auth, body: chatBody() });
  assert.equal(answer.status, 502);
  assert.equal(answer.json.error.code, 'ROUTER_UPSTREAM_FAILED');
  assert.ok(!answer.json.error.message.includes('127.0.0.1'), 'GPU addresses stay hidden');
  assert.equal(fakes.reduce((sum, fake) => sum + fake.requests.length, 0), 2);
  assert.deepEqual([usage[0].status, usage[0].tries, usage[0].error], [502, 2, 'ROUTER_UPSTREAM_FAILED']);
  assert.equal(ids.length, 3);
});

test('an unknown task is hashed, and no GPU left gives 503', async t => {
  const { base, ids, fakes, registry, usage } = await setup(t, { fakes: [{}, {}] });
  const expected = rendezvousRank('never-pinned', ids)[0];
  const answer = await call(`${base('never-pinned')}/chat/completions`, { headers: auth, body: chatBody() });
  assert.equal(answer.status, 200);
  assert.deepEqual([usage[0].gpuId, usage[0].pinned], [expected, false]);
  assert.deepEqual(registry.snapshot().pins, {}, 'routers never pin');
  assert.equal(fakes[ids.indexOf(expected)].requests.length, 1);

  const lonely = await setup(t, { fakes: ['refused'] });
  const failed = await call(`${lonely.base('t1')}/chat/completions`, { headers: auth, body: chatBody() });
  assert.deepEqual([failed.status, failed.json.error.code], [502, 'ROUTER_UPSTREAM_FAILED']);
  const none = await call(`${lonely.base('t1')}/chat/completions`, { headers: auth, body: chatBody() });
  assert.deepEqual([none.status, none.json.error.code], [503, 'ROUTER_NO_UPSTREAM']);
  assert.deepEqual([lonely.usage[1].tries, lonely.usage[1].gpuId], [0, null]);
});

test('when the registry is down the router hashes over GPUs it has not seen fail', async t => {
  const down = { get: () => { throw new Error('registry down'); }, report: () => { throw new Error('registry down'); } };
  const { base, fakes, ids, usage } = await setup(t, { fakes: [{}, {}, {}], reader: down });
  const [first, second] = rendezvousRank('task-r', ids);
  const url = `${base('task-r')}/chat/completions`;
  assert.equal((await call(url, { headers: auth, body: chatBody() })).status, 200);
  assert.deepEqual([usage[0].gpuId, usage[0].pinned], [first, false]);
  fakes[ids.indexOf(first)].options.status = 503;
  assert.equal((await call(url, { headers: auth, body: chatBody() })).status, 200);
  assert.deepEqual([usage[1].gpuId, usage[1].tries], [second, 2]);
  fakes[ids.indexOf(first)].options.status = 200;
  assert.equal((await call(url, { headers: auth, body: chatBody() })).status, 200);
  assert.deepEqual([usage[2].gpuId, usage[2].tries], [second, 1], 'the local down list keeps the failed GPU out');
});

test('4xx answers pass through unchanged and never fail over', async t => {
  const { base, fakes, ids, registry, usage } = await setup(t, { fakes: [{ status: 400 }, {}] });
  const task = taskFor(ids, 'gpu0');
  registry.pin(task);
  for (const stream of [false, true]) {
    const answer = await call(`${base(task)}/chat/completions`, { headers: auth, body: chatBody({ stream }) });
    assert.equal(answer.status, 400);
    assert.ok(answer.bytes.equals(Buffer.concat(fakes[0].requests.at(-1).sent)));
    assert.match(answer.headers['content-type'], /application\/json/);
  }
  assert.equal(fakes[1].requests.length, 0);
  assert.equal(registry.reader().get(task), 'gpu0');
  assert.deepEqual(usage.map(record => [record.status, record.tries]), [[400, 1], [400, 1]]);
});

test('a stream that breaks after the first byte is never moved to another GPU', async t => {
  const { base, fakes, ids, registry, usage } = await setup(t, { fakes: [{ breakAfter: 3 }, {}] });
  const task = taskFor(ids, 'gpu0');
  registry.pin(task);
  const collected = await call(`${base(task)}/chat/completions`, { headers: auth, body: chatBody() });
  assert.equal(collected.status, 502);
  assert.equal(collected.json.error.code, 'ROUTER_UPSTREAM_BROKE');
  const streamed = await call(`${base(task)}/chat/completions`, { headers: auth, body: chatBody({ stream: true }) });
  assert.equal(streamed.status, 200);
  assert.equal(streamed.complete, false, 'the client sees the stream break');
  const sent = Buffer.concat(fakes[0].requests[1].sent);
  assert.ok(sent.subarray(0, streamed.bytes.length).equals(streamed.bytes), 'what arrived is a prefix of what the GPU sent');
  assert.doesNotMatch(streamed.bytes.toString(), /\[DONE\]/);
  assert.equal(fakes[1].requests.length, 0);
  assert.equal(registry.reader().get(task), 'gpu0');
  assert.deepEqual(usage.map(record => record.error), ['ROUTER_UPSTREAM_BROKE', 'ROUTER_UPSTREAM_BROKE']);
});

test('an idle limit shorter than the upstream silence gives 504', async t => {
  const { base, fakes, registry, usage } = await setup(t, { fakes: [{ delayMs: 2000 }], timeouts: { idleMs: 1000 } });
  registry.pin('task-i');
  const answer = await call(`${base('task-i')}/chat/completions`, { headers: auth, body: chatBody() });
  assert.equal(answer.status, 504);
  assert.equal(answer.json.error.code, 'ROUTER_IDLE_TIMEOUT');
  assert.ok(answer.ms >= 1000 && answer.ms < 2000, `504 after ${answer.ms} ms`);
  const streamed = await call(`${base('task-i')}/chat/completions`, { headers: auth, body: chatBody({ stream: true }) });
  assert.deepEqual([streamed.status, streamed.complete], [200, false]);
  assert.ok(streamed.ms >= 1000 && streamed.ms < 2000, `stream ended after ${streamed.ms} ms`);
  assert.equal(fakes[0].requests.length, 2);
  assert.deepEqual(usage.map(record => [record.status, record.error]), [[504, 'ROUTER_IDLE_TIMEOUT'], [200, 'ROUTER_IDLE_TIMEOUT']]);
});

test('scaled twin of the long turn: 2 s turns pass the router while a 1.5 s cut stops the direct call', async t => {
  const timings = await runFourTurnCases({ turnMs: 2000, cutMs: 1500, tickMs: 200 });
  t.diagnostic(`timings ms: ${JSON.stringify(timings)}`);
});

test('tool turns from chat and Anthropic arrive whole after collecting', async t => {
  const { base, registry } = await setup(t, { fakes: [{ reply: 'tool', tickMs: 20, delayMs: 100 }] });
  registry.pin('task-t');
  const chat = await call(`${base('task-t')}/chat/completions`, { headers: auth, body: chatBody() });
  assert.deepEqual(JSON.parse(chat.json.choices[0].message.tool_calls[0].function.arguments), FAKE_TOOL_INPUT);
  assert.equal(chat.json.choices[0].finish_reason, 'tool_calls');
  const anthropic = await call(`${base('task-t')}/messages`, { headers: auth, body: { model: 'fake-model', max_tokens: 9, messages: [] } });
  assert.deepEqual(anthropic.json.content.map(block => block.type), ['thinking', 'text', 'tool_use']);
  assert.deepEqual(anthropic.json.content[2].input, FAKE_TOOL_INPUT);
  assert.equal(anthropic.json.content[0].signature, 'c2lnbmF0dXJl');
});

// A time service may set the wall clock back while a long turn runs (seen on a CI host). Durations must not care.
test('a wall-clock jump during a call changes neither the measured time nor the usage record', async t => {
  const { base, usage } = await setup(t, { fakes: [{ delayMs: 600 }] });
  const realNow = Date.now;
  const jump = setTimeout(() => { Date.now = () => realNow() - 3_600_000; }, 100);
  t.after(() => { clearTimeout(jump); Date.now = realNow; });
  const answer = await call(`${base('clock-task')}/chat/completions`, { headers: auth, body: chatBody() });
  for (let tries = 0; tries < 100 && usage.length === 0; tries++) await new Promise(resolve => setTimeout(resolve, 20));
  Date.now = realNow;
  assert.equal(answer.status, 200);
  assert.ok(answer.ms >= 600 && answer.ms < 60_000, `answered after ${answer.ms} ms`);
  const record = usage.at(-1);
  assert.ok(record.totalMs >= 600 && record.totalMs < 60_000, `totalMs ${record.totalMs}`);
  assert.ok(record.firstByteMs >= 0 && record.firstByteMs <= record.totalMs, `firstByteMs ${record.firstByteMs}`);
});

// Fakes and one router with both hooks; the usage records and exchange events arrive in call order.
async function setupExchange(t, plan = {}) {
  const fake = await startFakeUpstream({ key: GPU_KEY, ...plan });
  t.after(() => fake.close());
  const gpus = [{ id: 'gpu0', url: fake.url, key: GPU_KEY }];
  const registry = createPinRegistry({ gpus });
  const order = [], usage = [], exchanges = [];
  const router = await startModelRouter({ gpus, registry: registry.reader(), clientKeys: [CLIENT_KEY],
    onUsage: record => { order.push('usage'); usage.push(record); }, onExchange: event => { order.push('exchange'); exchanges.push(event); } });
  t.after(() => router.close());
  const settle = async count => { for (let tries = 0; tries < 200 && exchanges.length < count; tries++) await new Promise(resolve => setTimeout(resolve, 10)); };
  return { fake, router, order, usage, exchanges, settle, base: task => `${router.url}/t/${task}/v1` };
}
// The answer a streaming client would get, collected from the exact bytes the fake sent.
const collectSent = (api, sent) => {
  const events = [];
  for (const frame of Buffer.concat(sent).toString('utf8').split(/\r?\n\r?\n/)) {
    const lines = frame.split(/\r?\n/), data = lines.filter(line => line.startsWith('data: ')).map(line => line.slice(6));
    if (data.length) events.push({ event: lines.find(line => line.startsWith('event: '))?.slice(7) ?? 'message', data: data.join('\n') });
  }
  return collectStream(api, events);
};

test('onExchange gets the request and the collected answer for every API, streaming or not', async t => {
  const { fake, base, order, usage, exchanges, settle } = await setupExchange(t, { reply: 'tool', tickMs: 5, delayMs: 20 });
  const calls = [
    ['chat', 'chat/completions', chatBody({ temperature: 0.1 })],
    ['responses', 'responses', { model: 'fake-model', input: [{ role: 'user', content: 'hi' }] }],
    ['anthropic', 'messages', { model: 'fake-model', max_tokens: 9, system: 'Be brief.', messages: [{ role: 'user', content: 'hi' }] }],
  ];
  let count = 0;
  for (const [api, path, body] of calls) {
    for (const stream of [false, true]) {
      const request = stream ? { ...body, stream: true } : body;
      const answer = await call(`${base('task-x')}/${path}`, { headers: auth, body: request });
      assert.equal(answer.status, 200, `${api} ${stream}`);
      await settle(++count);
      const event = exchanges.at(-1), record = usage.at(-1);
      assert.deepEqual(Object.keys(event).sort(), ['api', 'clientStream', 'error', 'firstByteMs', 'gpuId', 'request', 'response', 'startedAt', 'status', 'taskId', 'totalMs']);
      assert.deepEqual([event.taskId, event.gpuId, event.api, event.clientStream, event.status, event.error], ['task-x', 'gpu0', api, stream, 200, null]);
      assert.deepEqual([event.startedAt, event.firstByteMs, event.totalMs], [record.at, record.firstByteMs, record.totalMs]);
      assert.equal(new Date(event.startedAt).toISOString(), event.startedAt);
      assert.deepEqual(event.request, request, 'the parsed client body, not the upstream one');
      if (stream) assert.deepEqual(event.response, collectSent(api, fake.requests.at(-1).sent), 'a streamed answer is collected too');
      else assert.deepEqual(event.response, answer.json, 'the same answer the client got');
    }
  }
  assert.deepEqual(exchanges[0].response.choices[0].message.tool_calls[0].function.name, 'run');
  assert.deepEqual(exchanges[1].response.choices[0].message.reasoning_content, 'Thinking about it.');
  assert.equal(exchanges[3].response.status, 'completed');
  assert.deepEqual(exchanges[5].response.content.map(block => block.type), ['thinking', 'text', 'tool_use']);
  assert.deepEqual(exchanges[5].response.content[2].input, FAKE_TOOL_INPUT);
  assert.deepEqual(order, Array.from({ length: 6 }, () => ['usage', 'exchange']).flat(), 'onUsage first, then onExchange, once each');

  const models = await call(`${base('task-x')}/models`, { method: 'GET', headers: auth });
  assert.equal(models.status, 200);
  await settle(7);
  assert.deepEqual([exchanges[6].api, exchanges[6].request, exchanges[6].response, exchanges[6].error], ['models', null, null, null]);
});

test('onExchange reports refused, failed and broken requests once, with what arrived', async t => {
  const { fake, base, router, exchanges, settle } = await setupExchange(t);
  assert.equal((await call(`${router.url}/t/task-e/v1/chat/completions`, { body: chatBody() })).status, 401);
  assert.equal((await call(`${router.url}/v1/chat/completions`, { headers: auth, body: chatBody() })).status, 404);
  assert.equal((await call(`${base('task-e')}/chat/completions`, { headers: auth, body: '{"model":' })).status, 400);
  assert.equal((await call(`${base('task-e')}/chat/completions`, { headers: auth, body: '[1]' })).status, 400);
  await settle(2);
  assert.equal(exchanges.length, 2, 'requests that name no task are not reported');
  assert.deepEqual(exchanges.map(event => [event.status, event.error, event.request, event.response, event.gpuId]), [[400, 'ROUTER_BAD_REQUEST', null, null, null], [400, 'ROUTER_BAD_REQUEST', null, null, null]]);

  fake.options.status = 400;
  assert.equal((await call(`${base('task-e')}/chat/completions`, { headers: auth, body: chatBody({ stream: true }) })).status, 400);
  await settle(3);
  assert.deepEqual([exchanges[2].status, exchanges[2].error, exchanges[2].response], [400, null, null], 'an error answer from the GPU is not an answer');
  assert.deepEqual(exchanges[2].request, chatBody({ stream: true }));

  fake.options.status = 200;
  fake.options.breakAfter = 4;
  for (const stream of [false, true]) await call(`${base('task-e')}/chat/completions`, { headers: auth, body: chatBody({ stream }) });
  await settle(5);
  for (const event of exchanges.slice(3, 5)) {
    assert.equal(event.error, 'ROUTER_UPSTREAM_BROKE');
    assert.equal(event.response.choices[0].finish_reason, null, 'the part that arrived, without an end');
    assert.equal(event.response.choices[0].message.content, fakeText(2), 'two of three deltas came before the break');
  }

  fake.options.breakAfter = null;
  fake.options.status = 503;
  assert.equal((await call(`${base('task-e')}/chat/completions`, { headers: auth, body: chatBody() })).status, 502);
  await settle(6);
  assert.deepEqual([exchanges[5].status, exchanges[5].error, exchanges[5].response, exchanges[5].firstByteMs], [502, 'ROUTER_UPSTREAM_FAILED', null, null]);
  assert.equal(exchanges.length, 6);
});

test('an exchange callback that throws or rejects never breaks a request, and a wrong one is refused', async t => {
  const fake = await startFakeUpstream({ key: GPU_KEY });
  t.after(() => fake.close());
  const gpus = [{ id: 'gpu0', url: fake.url, key: GPU_KEY }];
  const registry = createPinRegistry({ gpus });
  const seen = [];
  for (const onExchange of [async () => { throw new Error('log down'); }, () => { throw new Error('log down'); }]) {
    const router = await startModelRouter({ gpus, registry: registry.reader(), clientKeys: [CLIENT_KEY], onExchange: event => { seen.push(event.status); return onExchange(); } });
    t.after(() => router.close());
    for (const stream of [false, true]) assert.equal((await call(`${router.url}/t/task-l/v1/chat/completions`, { headers: auth, body: chatBody({ stream }) })).status, 200);
  }
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(seen, [200, 200, 200, 200]);
  for (const onExchange of [null, 'log', {}]) await assert.rejects(startModelRouter({ gpus, registry: registry.reader(), clientKeys: [CLIENT_KEY], onExchange }), TypeError);
});

test('pin registry supports dynamic setGpus and autoPin without moving staying tasks', () => {
  const registry = createPinRegistry({ gpus: [], allowEmpty: true });
  const reader = registry.reader({ autoPin: true });
  assert.equal(reader.get('t1'), null, 'empty registry returns null');
  assert.deepEqual(registry.setGpus([{ id: 'r1' }]), { added: ['r1'], removed: [], moved: [] });
  assert.equal(reader.get('t1'), 'r1', 'autoPin pins first healthy GPU');
  assert.deepEqual(registry.setGpus([{ id: 'r1' }, { id: 'r2' }]), { added: ['r2'], removed: [], moved: [] });
  assert.equal(reader.get('t1'), 'r1', 'staying task keeps its warm KV-cache GPU');
  const moved = registry.setGpus([{ id: 'r2' }]);
  assert.deepEqual(moved, { added: [], removed: ['r1'], moved: ['t1'] });
  assert.equal(reader.get('t1'), 'r2', 'removed GPU re-pins cleanly onto the replacement');
  assert.doesNotThrow(() => reader.report('r1', false), 'stale GPU failure report after scale-down is ignored');
  assert.deepEqual(registry.setGpus([]), { added: [], removed: ['r2'], moved: ['t1'] });
  assert.equal(reader.get('t1'), null);
});

test('model router queues on a cold slowLane, wakes when setGpus + capacity arrive, charges tokens and supports plain routes', async t => {
  const fakeA = await startFakeUpstream({ key: GPU_KEY, delayMs: 25, tickMs: 5 });
  const fakeB = await startFakeUpstream({ key: GPU_KEY, delayMs: 25, tickMs: 5 });
  t.after(() => fakeA.close());
  t.after(() => fakeB.close());

  const lane = createSlowLane({ capacity: 0, tiers: { worker: { rank: 1, heavyAt: 50 } }, reserveForNormal: 0 });
  t.after(() => lane.close());
  const registry = createPinRegistry({ gpus: [], allowEmpty: true });
  const demandEvents = [];
  const router = await startModelRouter({
    gpus: [],
    allowEmpty: true,
    registry: registry.reader({ autoPin: true }),
    clientKeys: [CLIENT_KEY],
    slowLane: lane,
    allowPlainRoutes: true,
    onDemand: demand => demandEvents.push(demand),
  });
  t.after(() => router.close());

  // 1. Cold start: two requests arrive while 0 GPUs exist; both queue instead of returning 503.
  const first = call(`${router.url}/t/task-cold/v1/chat/completions`, { headers: { ...auth, 'x-factory-user': 'u1' }, body: chatBody() });
  const second = call(`${router.url}/v1/chat/completions`, { headers: { ...auth, 'x-factory-user': 'u2' }, body: chatBody() });
  // Wait for both to enter the queue.
  for (let i = 0; i < 50 && lane.demand().queued < 2; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(lane.demand().queued, 2);
  assert.ok(demandEvents.length >= 2, 'onDemand notified on queued requests');

  // 2. Cold client disconnect cancels its queued ticket cleanly without starving remaining waiters.
  const abortController = new AbortController();
  const aborted = fetch(`${router.url}/t/task-abort/v1/chat/completions`, {
    method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify(chatBody()), signal: abortController.signal,
  }).catch(() => null);
  for (let i = 0; i < 50 && lane.demand().queued < 3; i++) await new Promise(resolve => setTimeout(resolve, 10));
  abortController.abort();
  await aborted;
  for (let i = 0; i < 50 && lane.demand().queued > 2; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(lane.demand().queued, 2, 'disconnected client was evicted from the slow lane');

  // 3. Scale up to two GPUs: update registry + router BEFORE opening slow-lane capacity.
  const targets = [{ id: 'gpu-a', baseUrl: fakeA.url, key: GPU_KEY }, { id: 'gpu-b', baseUrl: fakeB.url, key: GPU_KEY }];
  registry.setGpus(targets);
  router.setGpus(targets);
  lane.setCapacity(4);

  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.ok(lane.usage('u1', 'worker').score > 0, 'token usage charged to slow lane');
  assert.ok(lane.usage('u2', 'worker').score > 0, 'plain-route request also charged');

  // 4. Plain routes without task headers spread across both GPUs.
  await Promise.all(Array.from({ length: 4 }, () => call(`${router.url}/v1/chat/completions`, { headers: auth, body: chatBody() })));
  assert.ok(fakeA.requests.length > 0 && fakeB.requests.length > 0, 'anonymous plain routes balance across GPUs');
});

test('a registry with downMs tries a failed GPU again, one new task at a time until it answers', () => {
  const ids = ['g0', 'g1'];
  let now = 0;
  const registry = createPinRegistry({ gpus: ids.map(id => ({ id })), downMs: 1000, now: () => now });
  const reader = registry.reader({ autoPin: true });
  const task = taskFor(ids, 'g0');
  assert.equal(registry.pin(task), 'g0');
  reader.report('g0', false);
  assert.equal(reader.get(task), 'g1');
  assert.equal(reader.get(taskFor(ids, 'g0', 1)), 'g1', 'out for now');
  now = 1000;
  assert.equal(reader.get(taskFor(ids, 'g0', 2)), 'g0', 'tried again with a new task');
  assert.equal(reader.get(taskFor(ids, 'g0', 3)), 'g1', 'only one until it has answered');
  assert.equal(reader.get(task), 'g1', 'a task that moved does not move back');
  reader.report('g0', true);
  assert.equal(reader.get(taskFor(ids, 'g0', 4)), 'g0');
  assert.deepEqual(registry.snapshot().gpus, [{ id: 'g0', up: true }, { id: 'g1', up: true }]);
  assert.throws(() => createPinRegistry({ gpus: [{ id: 'g0' }], downMs: 0 }), TypeError);
});
