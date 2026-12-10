// A fake model server for the router tests, plus a small HTTP client and the four long-turn cases
// shared by test/model-router.test.mjs (scaled down) and test/model-router-long.test.mjs (real 200 s).
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { createPinRegistry, startModelRouter } from '../../src/model-router.mjs';

const MODEL = 'fake-model';
const CREATED = 1_700_000_000;

/**
 * Starts the fake on 127.0.0.1, port 0. `options` stays mutable after start:
 *   delayMs   time until the answer (streaming: until the last event)            default 0
 *   tickMs    when set, one delta every tickMs until delayMs                      default 0
 *   cutMs     non-streaming answers slower than this get a 303 at cutMs           default 150 000
 *   status    any other status is answered at once with an error body            default 200
 *   silentMs  wait this long before any header                                   default 0
 *   reply     'text' or 'tool'                                                   default 'text'
 *   breakAfter  destroy the connection after this many stream events            default null
 *   crlf      end stream frames with \r\n\r\n                                     default false
 *   key       when set, requests must carry it (Bearer or x-api-key)
 *   dropReused  drop a kept-alive connection when a second request arrives on it
 * Returns { url (ending in /v1), options, requests, close() }; each request keeps the exact bytes sent.
 */
export async function startFakeUpstream(initial = {}) {
  const options = { delayMs: 0, tickMs: 0, cutMs: 150_000, status: 200, silentMs: 0, reply: 'text', breakAfter: null, crlf: false, key: null, dropReused: false, ...initial };
  const requests = [], timers = new Set(), served = new WeakSet();
  const later = (ms, action) => { const timer = setTimeout(() => { timers.delete(timer); action(); }, ms); timers.add(timer); return timer; };
  const server = createServer(async (request, response) => {
    if (options.dropReused && served.has(request.socket)) return request.socket.destroy();
    served.add(request.socket);
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    let body = null;
    try { body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null; } catch { body = null; }
    const entry = { method: request.method, url: request.url, headers: request.headers, body, sent: [], startedAt: Date.now() };
    requests.push(entry);
    const mine = new Set();
    const at = (ms, action) => mine.add(later(ms, action));
    response.on('close', () => { for (const timer of mine) { clearTimeout(timer); timers.delete(timer); } });
    const send = (status, value, headers = {}) => {
      const bytes = Buffer.from(JSON.stringify(value));
      entry.sent.push(bytes);
      response.writeHead(status, { 'content-type': 'application/json', 'content-length': bytes.length, ...headers });
      response.end(bytes);
    };
    at(options.silentMs, () => {
      const bearer = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1];
      if (options.key && bearer !== options.key && request.headers['x-api-key'] !== options.key) return send(401, { error: { type: 'authentication_error', message: 'Wrong key for the fake.' } });
      if (options.status !== 200) return send(options.status, { error: { type: 'fake_error', message: `The fake answers ${options.status}.` } }, options.status >= 300 && options.status < 400 ? { location: '/v1/fake-results/1' } : {});
      const api = { '/v1/chat/completions': 'chat', '/v1/responses': 'responses', '/v1/messages': 'anthropic', '/v1/models': 'models' }[request.url.split('?')[0]];
      if (!api) return send(404, { error: { type: 'not_found', message: 'The fake has no such route.' } });
      if (api === 'models') return send(200, { object: 'list', data: [{ id: MODEL, object: 'model', created: CREATED, owned_by: 'fake' }] });
      if (body?.stream !== true) {
        if (options.delayMs > options.cutMs) return at(options.cutMs, () => send(303, { error: { type: 'cut', message: 'Cut like a long web request.' } }, { location: '/v1/fake-results/1' }));
        return at(options.delayMs, () => send(200, plainAnswer(api)));
      }
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      response.flushHeaders();
      const deltas = options.tickMs ? Math.max(1, Math.round(options.delayMs / options.tickMs)) : 3;
      const { start, middle, end } = streamFrames(api, options.reply, deltas, body.stream_options?.include_usage === true);
      const ending = options.crlf ? '\r\n\r\n' : '\n\n';
      let written = 0, broken = false;
      const write = frames => {
        for (const frame of frames) {
          if (broken || response.destroyed) return;
          const bytes = Buffer.from(frame + ending);
          entry.sent.push(bytes);
          // A break drops the connection once the bytes so far have left, without the closing chunk.
          if (options.breakAfter !== null && ++written >= options.breakAfter) { broken = true; return response.write(bytes, () => response.socket?.destroy()); }
          response.write(bytes);
        }
      };
      const finish = () => { if (!broken) response.end(); };
      if (!options.tickMs) return at(options.delayMs, () => { write([...start, ...middle, ...end]); finish(); });
      write(start);
      middle.forEach((frame, index) => at(Math.min((index + 1) * options.tickMs, options.delayMs), () => {
        write([frame]);
        if (index === middle.length - 1) { write(end); finish(); }
      }));
    });
  });
  server.timeout = 0;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return {
    url: `http://127.0.0.1:${server.address().port}/v1`,
    options,
    requests,
    close: () => new Promise(resolve => {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}

// Text with characters of two, three and four bytes, so UTF-8 splits across chunks are covered.
const piece = index => `part ${index} grüße → 🙂 `;
export const fakeText = deltas => Array.from({ length: deltas }, (_, index) => piece(index)).join('');
export const FAKE_TOOL_INPUT = { command: 'ls -la', note: 'grüße → 🙂' };
const split = (text, parts) => Array.from({ length: parts }, (_, index) => text.slice(Math.floor(index * text.length / parts), Math.floor((index + 1) * text.length / parts)));

function plainAnswer(api) {
  const text = fakeText(3);
  if (api === 'chat') return { id: 'chatcmpl-fake', object: 'chat.completion', created: CREATED, model: MODEL, choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } };
  if (api === 'responses') return { id: 'resp_fake', object: 'response', created_at: CREATED, status: 'completed', model: MODEL, output: [{ id: 'msg_fake', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] }], usage: { input_tokens: 12, output_tokens: 3, total_tokens: 15 } };
  return { id: 'msg_fake', type: 'message', role: 'assistant', model: MODEL, content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 12, output_tokens: 3 } };
}

// Realistic event sequences: { start, middle (one frame per delta), end }, each frame without its blank line.
function streamFrames(api, reply, deltas, includeUsage) {
  const tool = reply === 'tool';
  const pieces = tool ? split(JSON.stringify(FAKE_TOOL_INPUT), deltas) : Array.from({ length: deltas }, (_, index) => piece(index));
  if (api === 'chat') {
    const data = value => `data: ${JSON.stringify(value)}`;
    const chunk = (delta, finish = null) => data({ id: 'chatcmpl-fake', object: 'chat.completion.chunk', created: CREATED, model: MODEL, choices: [{ index: 0, delta, logprobs: null, finish_reason: finish }] });
    const start = [chunk({ role: 'assistant', content: '' }), chunk({ reasoning_content: 'Thinking about it.' })];
    if (tool) start.push(chunk({ tool_calls: [{ index: 0, id: 'call_fake', type: 'function', function: { name: 'run', arguments: '' } }] }));
    const middle = pieces.map(text => chunk(tool ? { tool_calls: [{ index: 0, function: { arguments: text } }] } : { content: text }));
    const end = [chunk({}, tool ? 'tool_calls' : 'stop')];
    if (includeUsage) end.push(data({ id: 'chatcmpl-fake', object: 'chat.completion.chunk', created: CREATED, model: MODEL, choices: [], usage: { prompt_tokens: 12, completion_tokens: deltas, total_tokens: 12 + deltas, prompt_tokens_details: { cached_tokens: 4 } } }));
    end.push('data: [DONE]');
    return { start, middle, end };
  }
  let sequence = 0;
  const event = (type, value) => `event: ${type}\ndata: ${JSON.stringify({ type, ...(api === 'responses' ? { sequence_number: sequence++ } : {}), ...value })}`;
  if (api === 'responses') {
    const text = pieces.join('');
    const item = status => ({ id: 'msg_fake', type: 'message', status, role: 'assistant', content: status === 'completed' ? [{ type: 'output_text', text, annotations: [] }] : [] });
    const response = (status, output, usage = null) => ({ id: 'resp_fake', object: 'response', created_at: CREATED, status, model: MODEL, output, usage });
    const where = { item_id: 'msg_fake', output_index: 0, content_index: 0 };
    return {
      start: [event('response.created', { response: response('in_progress', []) }), event('response.in_progress', { response: response('in_progress', []) }),
        event('response.output_item.added', { output_index: 0, item: item('in_progress') }), event('response.content_part.added', { ...where, part: { type: 'output_text', text: '', annotations: [] } })],
      middle: pieces.map(delta => event('response.output_text.delta', { ...where, delta })),
      end: [event('response.output_text.done', { ...where, text }), event('response.content_part.done', { ...where, part: { type: 'output_text', text, annotations: [] } }),
        event('response.output_item.done', { output_index: 0, item: item('completed') }),
        event('response.completed', { response: response('completed', [item('completed')], { input_tokens: 12, input_tokens_details: { cached_tokens: 4 }, output_tokens: deltas, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 12 + deltas }) })],
    };
  }
  const start = [event('message_start', { message: { id: 'msg_fake', type: 'message', role: 'assistant', model: MODEL, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 8, cache_creation_input_tokens: 0, cache_read_input_tokens: 4, output_tokens: 1 } } }), event('ping', {})];
  let index = 0;
  if (tool) {
    start.push(event('content_block_start', { index, content_block: { type: 'thinking', thinking: '', signature: '' } }),
      event('content_block_delta', { index, delta: { type: 'thinking_delta', thinking: 'Look at the files first.' } }),
      event('content_block_delta', { index, delta: { type: 'signature_delta', signature: 'c2lnbmF0dXJl' } }),
      event('content_block_stop', { index }));
    index++;
    start.push(event('content_block_start', { index, content_block: { type: 'text', text: '' } }), event('content_block_delta', { index, delta: { type: 'text_delta', text: 'I will list the files.' } }), event('content_block_stop', { index }));
    index++;
    start.push(event('content_block_start', { index, content_block: { type: 'tool_use', id: 'toolu_fake', name: 'run', input: {} } }));
  } else start.push(event('content_block_start', { index, content_block: { type: 'text', text: '' } }));
  return {
    start,
    middle: pieces.map(text => event('content_block_delta', { index, delta: tool ? { type: 'input_json_delta', partial_json: text } : { type: 'text_delta', text } })),
    end: [event('content_block_stop', { index }), event('message_delta', { delta: { stop_reason: tool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: deltas } }), event('message_stop', {})],
  };
}

/** One HTTP call with node:http (no fetch time limits). Resolves with status, headers, bytes, chunk times, or the error. */
export function call(url, { method = 'POST', headers = {}, body } = {}) {
  const startedAt = performance.now(), elapsed = () => Math.round(performance.now() - startedAt);
  return new Promise(resolve => {
    const data = body === undefined ? null : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const outgoing = httpRequest(url, { method, agent: false, headers: { ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}), ...headers } }, response => {
      const chunks = [], times = [];
      const done = complete => {
        const bytes = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(bytes.toString('utf8')); } catch { json = null; }
        resolve({ status: response.statusCode, headers: response.headers, bytes, json, times, complete, ms: elapsed() });
      };
      response.on('data', chunk => { chunks.push(chunk); times.push(elapsed()); });
      response.on('end', () => done(true));
      response.on('error', () => {});
      response.on('close', () => { if (!response.complete) done(false); });
    });
    outgoing.on('error', error => resolve({ error, ms: elapsed() }));
    outgoing.end(data ?? undefined);
  });
}

/** A URL on 127.0.0.1 where nothing listens (connection refused). */
export async function refusedUrl() {
  const server = createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return `http://127.0.0.1:${port}/v1`;
}

export const CLIENT_KEY = 'router-test-client-key-0123456789abcdef';
export const GPU_KEY = 'gpu-test-key-0123456789';

/**
 * The four long-turn cases, run in parallel through real routers with the given turn and cut:
 * chat with a non-streaming client and silence until the answer; Responses with a streaming client and
 * one delta every tickMs, passed through byte for byte; Anthropic with a non-streaming client and a
 * tool_use block at the end; and the control, a non-streaming call straight to the fake that gets 303 at cutMs.
 */
export async function runFourTurnCases({ turnMs, cutMs, tickMs, timeouts = {} }) {
  const fakes = await Promise.all([1, 2, 3].map(() => startFakeUpstream({ delayMs: turnMs, cutMs, key: GPU_KEY })));
  fakes[1].options.tickMs = tickMs;
  fakes[2].options.reply = 'tool';
  const routers = [];
  try {
    for (const [index, fake] of fakes.entries()) {
      const gpus = [{ id: `gpu${index}`, url: fake.url, key: GPU_KEY }];
      const registry = createPinRegistry({ gpus });
      registry.pin('long-task');
      routers.push(await startModelRouter({ gpus, registry: registry.reader(), clientKeys: [CLIENT_KEY], timeouts }));
    }
    const auth = { authorization: `Bearer ${CLIENT_KEY}` };
    const [chat, responses, anthropic, control] = await Promise.all([
      call(`${routers[0].url}/t/long-task/v1/chat/completions`, { headers: auth, body: { model: MODEL, messages: [{ role: 'user', content: 'hi' }] } }),
      call(`${routers[1].url}/t/long-task/v1/responses`, { headers: auth, body: { model: MODEL, input: 'hi', stream: true } }),
      call(`${routers[2].url}/t/long-task/v1/messages`, { headers: { 'x-api-key': CLIENT_KEY, 'anthropic-version': '2023-06-01' }, body: { model: MODEL, max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] } }),
      call(`${fakes[0].url}/chat/completions`, { headers: { authorization: `Bearer ${GPU_KEY}` }, body: { model: MODEL, messages: [{ role: 'user', content: 'hi' }] } }),
    ]);

    assert.equal(chat.error, undefined, chat.error?.message);
    assert.equal(chat.status, 200, chat.bytes?.toString());
    assert.equal(chat.json.object, 'chat.completion');
    assert.equal(chat.json.choices[0].message.content, fakeText(3));
    assert.equal(chat.json.choices[0].finish_reason, 'stop');
    assert.ok(chat.ms >= turnMs, `chat answered after ${chat.ms} ms`);

    assert.equal(responses.status, 200);
    assert.equal(responses.complete, true);
    assert.match(responses.headers['content-type'], /^text\/event-stream/);
    const fakeSent = Buffer.concat(fakes[1].requests.at(-1).sent);
    assert.ok(responses.bytes.equals(fakeSent), 'the Responses stream passes through byte for byte');
    assert.ok(responses.times[0] < turnMs / 2, `first bytes after ${responses.times[0]} ms, not held back`);
    assert.ok(responses.times.at(-1) >= turnMs, `last bytes after ${responses.times.at(-1)} ms`);

    assert.equal(anthropic.status, 200, anthropic.bytes?.toString());
    assert.equal(anthropic.json.type, 'message');
    assert.equal(anthropic.json.stop_reason, 'tool_use');
    const toolUse = anthropic.json.content.find(block => block.type === 'tool_use');
    assert.deepEqual(toolUse.input, FAKE_TOOL_INPUT);
    assert.ok(anthropic.ms >= turnMs, `anthropic answered after ${anthropic.ms} ms`);

    assert.equal(control.status, 303);
    assert.ok(control.ms >= cutMs && control.ms < turnMs, `the control was cut after ${control.ms} ms`);

    return { chatMs: chat.ms, responsesMs: responses.ms, anthropicMs: anthropic.ms, controlMs: control.ms };
  } finally {
    await Promise.all([...routers, ...fakes].map(item => item.close()));
  }
}
