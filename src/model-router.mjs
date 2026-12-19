// Model router (internal, experimental). It sends every model call of one task to the same GPU,
// keeps long turns alive and moves a task to another GPU only before any answer byte has arrived.
// Not exported from the SDK; `factory router` (src/router-cli.mjs) runs it as a process. It does not replace src/model-provider.mjs.
import { createServer, request as httpRequest, Agent as HttpAgent } from 'node:http';
import { request as httpsRequest, Agent as HttpsAgent } from 'node:https';
import { timingSafeEqual } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { sha256 } from './workflows/artifacts.mjs';

// Durations and the down list use a clock that never jumps; the wall clock only stamps records.
const monotonic = () => performance.now();

const TASK_ID = /^[A-Za-z0-9._-]{1,128}$/;
const GPU_ID = /^[A-Za-z0-9._-]{1,64}$/;
const BODY_CAP = 32 * 1024 * 1024;
/** How long a GPU that failed stays out before new work tries it again. */
export const DEFAULT_DOWN_MS = 30_000;
const DEFAULT_TIMEOUTS = { connectMs: 10_000, firstByteMs: 1_800_000, idleMs: 600_000, downMs: DEFAULT_DOWN_MS };
const MAX_TIMER_MS = 2 ** 31 - 1;
const ROUTES = {
  'chat/completions': { method: 'POST', api: 'chat' },
  responses: { method: 'POST', api: 'responses' },
  messages: { method: 'POST', api: 'anthropic' },
  models: { method: 'GET', api: 'models' },
};
// Headers that belong to one connection, or that the router sets itself.
const HOP = ['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'te', 'trailer', 'upgrade', 'proxy-authenticate', 'proxy-authorization'];
const NOT_FORWARDED = new Set([...HOP, 'host', 'content-length', 'content-type', 'accept', 'accept-encoding', 'authorization', 'x-api-key', 'expect']);
const NOT_RETURNED = new Set(HOP);
const failure = (code, message) => Object.assign(new Error(message), { code });
const broke = message => failure('ROUTER_UPSTREAM_BROKE', message);
const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** GPU ids ordered by sha256(taskId + '\0' + gpuId), highest first (rendezvous hashing). */
export function rendezvousRank(taskId, gpuIds) {
  if (typeof taskId !== 'string' || !Array.isArray(gpuIds) || gpuIds.some(id => typeof id !== 'string')) throw new TypeError('Give a task id and a list of GPU ids.');
  const score = new Map(gpuIds.map(id => [id, sha256(taskId + '\0' + id)]));
  const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  return [...new Set(gpuIds)].sort((a, b) => order(score.get(b), score.get(a)) || order(a, b));
}

function checkTask(taskId) {
  if (typeof taskId !== 'string' || !TASK_ID.test(taskId)) throw new TypeError('A task id is 1 to 128 letters, digits, dots, dashes or underscores.');
}

function checkGpuIds(gpus, allowEmpty = false) {
  if (!Array.isArray(gpus) || (!allowEmpty && !gpus.length) || gpus.some(gpu => !plainObject(gpu) || typeof gpu.id !== 'string' || !GPU_ID.test(gpu.id))) {
    throw new TypeError('Give at least one GPU, each with an id of 1 to 64 letters, digits, dots, dashes or underscores.');
  }
  const ids = gpus.map(gpu => gpu.id);
  if (new Set(ids).size !== ids.length) throw new TypeError('GPU ids must be unique.');
  return ids;
}

/**
 * The single writer of task pins, in memory. Routers get only reader(). Supports dynamic GPU changes via setGpus().
 * Without downMs a GPU marked down stays down until markUp (something else checks its health). With downMs it is tried
 * again after that time, one new task per downMs, until an answer marks it up; else one failed answer loses it for good.
 */
export function createPinRegistry({ gpus, allowEmpty = false, downMs = null, now = monotonic } = {}) {
  if (downMs !== null && (!Number.isSafeInteger(downMs) || downMs < 1)) throw new TypeError('downMs must be a whole number of milliseconds of at least 1, or null.');
  let ids = checkGpuIds(gpus, allowEmpty);
  const down = new Map(), pins = new Map(); // down: GPU id -> when it failed or was last tried
  const known = gpuId => { if (!ids.includes(gpuId)) throw new TypeError('Unknown GPU id.'); };
  const isDown = id => down.has(id) && (downMs === null || now() - down.get(id) < downMs);
  const firstHealthy = taskId => rendezvousRank(taskId, ids).find(id => !isDown(id)) ?? null;
  const use = (taskId, gpuId) => { pins.set(taskId, gpuId); if (down.has(gpuId)) down.set(gpuId, now()); };
  const registry = {
    // At admission: the first healthy GPU in the task's own ranking. A pinned task keeps its GPU.
    pin(taskId) {
      checkTask(taskId);
      if (pins.has(taskId)) return pins.get(taskId);
      const gpuId = firstHealthy(taskId);
      if (!gpuId) throw failure('ROUTER_NO_UPSTREAM', 'No healthy GPU is left to pin the task to.');
      use(taskId, gpuId);
      return gpuId;
    },
    // Moves each task pinned to this GPU to the next healthy GPU in its own ranking. Returns the moved task ids.
    markDown(gpuId) {
      known(gpuId);
      down.set(gpuId, now());
      const moved = [];
      for (const [taskId, pinned] of pins) {
        if (pinned !== gpuId) continue;
        const next = firstHealthy(taskId);
        if (next) { use(taskId, next); moved.push(taskId); }
      }
      return moved.sort();
    },
    // The GPU takes new pins again; no task moves back.
    markUp(gpuId) { known(gpuId); down.delete(gpuId); },
    // Update the live GPU set as a pool scales or rolls replicas: pins on staying GPUs keep their cache;
    // pins on removed GPUs move to the next healthy GPU (or clear when the pool is at zero).
    setGpus(nextGpus) {
      const next = checkGpuIds(nextGpus, true);
      const nextSet = new Set(next), prevSet = new Set(ids);
      const added = next.filter(id => !prevSet.has(id));
      const removed = ids.filter(id => !nextSet.has(id));
      ids = next;
      for (const id of [...down.keys()]) if (!nextSet.has(id)) down.delete(id);
      const moved = [];
      for (const [taskId, pinned] of [...pins]) {
        if (nextSet.has(pinned)) continue;
        const replacement = firstHealthy(taskId);
        if (replacement) use(taskId, replacement);
        else pins.delete(taskId);
        moved.push(taskId);
      }
      return { added, removed, moved: moved.sort() };
    },
    snapshot() {
      return { gpus: ids.map(id => ({ id, up: !isDown(id) })), pins: Object.fromEntries([...pins].sort(([a], [b]) => (a < b ? -1 : 1))) };
    },
    reader({ autoPin = false } = {}) {
      return {
        get: taskId => {
          if (pins.has(taskId)) return pins.get(taskId);
          if (autoPin && TASK_ID.test(taskId) && firstHealthy(taskId)) return registry.pin(taskId);
          return null;
        },
        report: (gpuId, ok) => { if (!ids.includes(gpuId)) return; return ok ? registry.markUp(gpuId) : registry.markDown(gpuId); },
      };
    },
  };
  return registry;
}

/** Turns a list of parsed stream events [{event, data}] into the answer a non-streaming client expects. */
export function collectStream(api, events) {
  if (!['chat', 'responses', 'anthropic'].includes(api) || !Array.isArray(events)) throw new TypeError('Give an API name (chat, responses or anthropic) and a list of stream events.');
  const items = [];
  for (const item of events) {
    if (!plainObject(item)) throw new TypeError('Each stream event must be an object with event and data.');
    if (item.data === '[DONE]') continue;
    let data = item.data;
    if (typeof data === 'string') {
      try { data = JSON.parse(data); } catch { throw broke('The upstream stream held an event that is not JSON.'); }
    }
    if (!plainObject(data)) throw broke('The upstream stream held an event that is not a JSON object.');
    items.push({ type: data.type ?? item.event ?? null, data });
  }
  if (api === 'chat') return collectChat(items);
  if (api === 'responses') return collectResponses(items);
  return collectAnthropic(items);
}

function collectChat(items) {
  let head = null, usage = null;
  const choices = new Map();
  for (const { data } of items) {
    if (data.error) throw broke(`The upstream stream reported an error: ${data.error.message ?? 'no message'}`);
    head ??= data;
    if (data.usage) usage = data.usage;
    for (const choice of data.choices ?? []) {
      const index = choice.index ?? 0;
      if (!choices.has(index)) choices.set(index, { index, message: { role: 'assistant', content: null }, finish_reason: null, logprobs: null, calls: new Map() });
      const entry = choices.get(index), delta = choice.delta ?? {};
      if (delta.role) entry.message.role = delta.role;
      for (const field of ['content', 'reasoning_content', 'reasoning']) if (typeof delta[field] === 'string') entry.message[field] = (entry.message[field] ?? '') + delta[field];
      for (const call of delta.tool_calls ?? []) {
        const at = call.index ?? 0;
        if (!entry.calls.has(at)) entry.calls.set(at, { id: null, type: 'function', function: { name: '', arguments: '' } });
        const tool = entry.calls.get(at);
        if (call.id) tool.id = call.id;
        if (call.type) tool.type = call.type;
        if (call.function?.name) tool.function.name = call.function.name;
        if (typeof call.function?.arguments === 'string') tool.function.arguments += call.function.arguments;
      }
      if (choice.finish_reason) entry.finish_reason = choice.finish_reason;
    }
  }
  if (!head) throw broke('The upstream stream ended without any chunk.');
  const list = [...choices.values()].sort((a, b) => a.index - b.index).map(({ calls, ...choice }) => {
    if (calls.size) choice.message.tool_calls = [...calls].sort((a, b) => a[0] - b[0]).map(([, tool]) => tool);
    return choice;
  });
  const result = { id: head.id ?? null, object: 'chat.completion', created: head.created ?? null, model: head.model ?? null, choices: list };
  if (head.system_fingerprint) result.system_fingerprint = head.system_fingerprint;
  if (usage) result.usage = usage;
  return result;
}

function collectResponses(items) {
  let final = null;
  for (const { type, data } of items) {
    if (type === 'error') throw broke(`The upstream stream reported an error: ${data.message ?? data.error?.message ?? 'no message'}`);
    if (['response.completed', 'response.incomplete', 'response.failed'].includes(type)) final = data.response;
  }
  if (!plainObject(final)) throw broke('The upstream stream ended without a final response.');
  return final;
}

function collectAnthropic(items) {
  let message = null;
  const blocks = new Map(), inputs = new Map();
  for (const { type, data } of items) {
    if (type === 'error') throw broke(`The upstream stream reported an error: ${data.error?.message ?? 'no message'}`);
    if (type === 'message_start') message = { ...data.message, content: [], usage: { ...data.message?.usage } };
    else if (type === 'content_block_start') {
      blocks.set(data.index, { ...data.content_block });
      if (['tool_use', 'server_tool_use'].includes(data.content_block?.type)) inputs.set(data.index, '');
    } else if (type === 'content_block_delta') {
      const block = blocks.get(data.index), delta = data.delta ?? {};
      if (!block) throw broke('A content delta came before its block started.');
      if (delta.type === 'text_delta') block.text = (block.text ?? '') + delta.text;
      else if (delta.type === 'input_json_delta') inputs.set(data.index, (inputs.get(data.index) ?? '') + delta.partial_json);
      else if (delta.type === 'thinking_delta') block.thinking = (block.thinking ?? '') + delta.thinking;
      else if (delta.type === 'signature_delta') block.signature = (block.signature ?? '') + delta.signature;
    } else if (type === 'message_delta' && message) {
      Object.assign(message, data.delta);
      Object.assign(message.usage, data.usage);
    }
  }
  if (!message) throw broke('The upstream stream ended without message_start.');
  for (const [index, text] of inputs) {
    try { blocks.get(index).input = text === '' ? {} : JSON.parse(text); } catch { throw broke('A tool call held input that is not JSON.'); }
  }
  message.content = [...blocks].sort((a, b) => a[0] - b[0]).map(([, block]) => block);
  return message;
}

// Server-sent events: frames end with a blank line (\n\n or \r\n\r\n); only event: and data: fields matter.
function sseParser(onEvent) {
  const decoder = new StringDecoder('utf8'), eol = /\r\n|\r|\n/g;
  let buffer = '', event = '', data = [];
  const line = text => {
    if (text === '') {
      if (data.length) onEvent({ event: event || 'message', data: data.join('\n') });
      event = ''; data = [];
      return;
    }
    if (text.startsWith(':')) return;
    const colon = text.indexOf(':');
    const field = colon < 0 ? text : text.slice(0, colon);
    let value = colon < 0 ? '' : text.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
  };
  const feed = (text, last) => {
    buffer += text;
    let position = 0, match;
    eol.lastIndex = 0;
    while ((match = eol.exec(buffer))) {
      if (match[0] === '\r' && match.index === buffer.length - 1 && !last) break; // \r\n may be split across chunks
      line(buffer.slice(position, match.index));
      position = eol.lastIndex;
    }
    buffer = buffer.slice(position);
    if (last) { if (buffer) line(buffer); line(''); buffer = ''; }
  };
  return { push: chunk => feed(decoder.write(chunk), false), end: () => feed(decoder.end(), true) };
}

const int = value => (Number.isSafeInteger(value) ? value : null);
function tokens(api, usage) {
  if (!plainObject(usage)) return { inputTokens: null, outputTokens: null, cachedInputTokens: null };
  if (api === 'chat') return { inputTokens: int(usage.prompt_tokens), outputTokens: int(usage.completion_tokens), cachedInputTokens: int(usage.prompt_tokens_details?.cached_tokens) };
  if (api === 'responses') return { inputTokens: int(usage.input_tokens), outputTokens: int(usage.output_tokens), cachedInputTokens: int(usage.input_tokens_details?.cached_tokens) };
  // Anthropic counts cache reads and writes apart from input_tokens; inputTokens is the whole prompt, as with OpenAI.
  const input = int(usage.input_tokens);
  return {
    inputTokens: input === null ? null : input + (int(usage.cache_read_input_tokens) ?? 0) + (int(usage.cache_creation_input_tokens) ?? 0),
    outputTokens: int(usage.output_tokens),
    cachedInputTokens: int(usage.cache_read_input_tokens),
  };
}
// Follows usage in a stream that is passed through to a streaming client.
function usageWatcher(api) {
  let usage = null;
  return {
    see(event) {
      if (event.data === '[DONE]') return;
      let data;
      try { data = JSON.parse(event.data); } catch { return; }
      if (!plainObject(data)) return;
      if (api === 'chat' && plainObject(data.usage)) usage = data.usage;
      else if (api === 'responses' && plainObject(data.response?.usage)) usage = data.response.usage;
      else if (api === 'anthropic' && data.type === 'message_start') usage = { ...data.message?.usage };
      else if (api === 'anthropic' && data.type === 'message_delta' && plainObject(data.usage)) usage = { ...usage, ...data.usage };
    },
    tokens: () => tokens(api, usage),
  };
}

function upstreamBody(api, body) {
  if (api === 'chat') return { ...body, stream: true, stream_options: { ...(plainObject(body.stream_options) ? body.stream_options : {}), include_usage: true } };
  return { ...body, stream: true };
}

function checkGpus(gpus, { allowEmpty = false, reuse = null } = {}) {
  if (!Array.isArray(gpus) || (!allowEmpty && !gpus.length)) throw new TypeError('Give at least one GPU.');
  const list = gpus.map(gpu => {
    if (!plainObject(gpu) || typeof gpu.id !== 'string' || !GPU_ID.test(gpu.id)) throw new TypeError('Each GPU needs an id of 1 to 64 letters, digits, dots, dashes or underscores.');
    if (gpu.key !== undefined && gpu.key !== null && (typeof gpu.key !== 'string' || !gpu.key || /[\r\n]/.test(gpu.key))) throw new TypeError('A GPU key must be a non-empty single-line string.');
    const rawUrl = gpu.url ?? gpu.baseUrl;
    let url;
    try { url = new URL(rawUrl); } catch { throw new TypeError('Each GPU needs a base URL ending in /v1.'); }
    const base = url.href.replace(/\/+$/, '');
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || !base.endsWith('/v1')) throw new TypeError('Each GPU needs an http or https base URL ending in /v1, without user, query or fragment.');
    const key = gpu.key ?? null;
    const prev = reuse?.get(gpu.id);
    if (prev && prev.base === base && prev.key === key) return prev;
    const secure = url.protocol === 'https:';
    return { id: gpu.id, base, key, send: secure ? httpsRequest : httpRequest, agent: new (secure ? HttpsAgent : HttpAgent)({ keepAlive: true }) };
  });
  if (new Set(list.map(gpu => gpu.id)).size !== list.length) throw new TypeError('GPU ids must be unique.');
  return list;
}

function checkTimeouts(timeouts) {
  if (!plainObject(timeouts)) throw new TypeError('Timeouts must be an object.');
  const merged = { ...DEFAULT_TIMEOUTS, ...timeouts };
  for (const [name, value] of Object.entries(merged)) {
    if (!(name in DEFAULT_TIMEOUTS)) throw new TypeError(`Unknown timeout ${name}.`);
    // Node timers turn anything above 2^31 - 1 ms (about 24 days) into 1 ms, which would cut every turn at once.
    if (!Number.isSafeInteger(value) || value < 1 || value > MAX_TIMER_MS) throw new TypeError(`Timeout ${name} must be a whole number of milliseconds from 1 to ${MAX_TIMER_MS}.`);
  }
  return merged;
}

// Opens one upstream request. Resolves when response headers arrive (the first byte), rejects before that.
function openUpstream(gpu, { method, path, headers, payload, timeouts, track }) {
  return new Promise((resolve, reject) => {
    const outgoing = gpu.send(new URL(gpu.base + path), { method, headers, agent: gpu.agent });
    track(outgoing);
    const stop = (code, message) => outgoing.destroy(failure(code, message));
    const connect = setTimeout(() => stop('ROUTER_CONNECT_TIMEOUT', `GPU ${gpu.id} did not accept the connection within ${timeouts.connectMs} ms.`), timeouts.connectMs);
    const firstByte = setTimeout(() => stop('ROUTER_FIRST_BYTE_TIMEOUT', `GPU ${gpu.id} sent no answer within ${timeouts.firstByteMs} ms.`), timeouts.firstByteMs);
    const clear = () => { clearTimeout(connect); clearTimeout(firstByte); };
    outgoing.on('socket', socket => {
      if (socket.connecting) socket.once('connect', () => clearTimeout(connect));
      else clearTimeout(connect);
    });
    outgoing.on('response', answer => { clear(); answer.on('error', () => {}); resolve(answer); });
    outgoing.on('error', error => { clear(); reject(error); });
    outgoing.end(payload ?? undefined);
  });
}

// Reads an upstream body. Each chunk goes to write(); false from write() pauses until the client drains.
// Rejects with ROUTER_IDLE_TIMEOUT after idleMs without bytes, or ROUTER_UPSTREAM_BROKE when the body breaks.
function pump(source, write, sink, idleMs) {
  return new Promise((resolve, reject) => {
    let timer, problem = null;
    const arm = () => {
      clearTimeout(timer);
      timer = setTimeout(() => { problem = failure('ROUTER_IDLE_TIMEOUT', `The upstream sent nothing for ${idleMs} ms.`); source.destroy(); }, idleMs);
    };
    arm();
    source.on('data', chunk => {
      if (write(chunk) !== false) return arm();
      clearTimeout(timer);
      source.pause();
      sink.once('drain', () => { arm(); source.resume(); });
    });
    source.on('end', () => { clearTimeout(timer); resolve(); });
    source.on('close', () => { clearTimeout(timer); if (!source.complete) reject(problem ?? broke('The upstream stream broke after the first byte.')); });
  });
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', chunk => {
      size += chunk.length;
      if (size > BODY_CAP) { request.removeAllListeners('data'); request.resume(); reject(failure('ROUTER_BAD_REQUEST', 'The request body is larger than 32 MiB.')); }
      else chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
  });
}

function sendJson(response, status, value) {
  const bytes = Buffer.from(JSON.stringify(value));
  response.writeHead(status, { 'content-type': 'application/json', 'content-length': bytes.length });
  response.end(bytes);
}
const sendError = (response, status, code, message) => sendJson(response, status, { error: { type: 'router_error', code, message } });

/**
 * Starts the router. Clients use http://<router>/t/<taskId>/v1 (OpenAI style) or http://<router>/t/<taskId> (Anthropic style).
 * Upstream calls always stream; non-streaming clients get the collected answer. Returns { url, close() }.
 * onUsage(record), then onExchange(event), are called once per request that names a task, when it has ended.
 * The exchange event holds the parsed client request and the answer collected from the upstream events, for streaming
 * and non-streaming clients alike (null when there is none). Without onExchange no upstream events are kept.
 */
export async function startModelRouter({ gpus = [], allowEmpty = false, registry, clientKeys, host = '127.0.0.1', port = 0, timeouts = {},
  slowLane = null, userOf = null, tierOf = null, onDemand = null, allowPlainRoutes = false, onUsage = () => {}, onExchange } = {}) {
  if (slowLane !== null && slowLane !== undefined && (typeof slowLane.acquire !== 'function' || !plainObject(slowLane.tiers) || !Object.keys(slowLane.tiers).length)) {
    throw new TypeError('slowLane must be a slow lane from createSlowLane().');
  }
  const emptyOk = allowEmpty === true || Boolean(slowLane);
  let list = checkGpus(gpus, { allowEmpty: emptyOk });
  if (!plainObject(registry) || typeof registry.get !== 'function' || (registry.report !== undefined && typeof registry.report !== 'function')) throw new TypeError('Give a registry reader with get() and report().');
  if (!Array.isArray(clientKeys) || !clientKeys.length || clientKeys.some(key => typeof key !== 'string' || key.length < 32)) throw new TypeError('Give at least one client key of 32 or more characters.');
  if (typeof onUsage !== 'function') throw new TypeError('onUsage must be a function.');
  if (onExchange !== undefined && typeof onExchange !== 'function') throw new TypeError('onExchange must be a function.');
  const limits = checkTimeouts(timeouts);
  const byId = new Map(list.map(gpu => [gpu.id, gpu]));
  const retiredAgents = new Set();
  const inFlightByGpu = new Map();
  let rrCursor = 0;
  const keyHashes = clientKeys.map(key => Buffer.from(sha256(key), 'hex'));
  const down = new Map(); // this router's own down list: gpuId -> when it failed
  const active = new Set();

  const agentIdle = agent => Object.keys(agent.sockets ?? {}).length === 0 && Object.keys(agent.requests ?? {}).length === 0;
  const sweepRetiredAgents = () => {
    for (const agent of [...retiredAgents]) {
      if (agentIdle(agent)) { agent.destroy(); retiredAgents.delete(agent); }
    }
  };

  /** Update the live GPU targets without restarting the router or cutting in-flight streams. */
  function setGpus(nextGpus) {
    const next = checkGpus(nextGpus, { allowEmpty: true, reuse: byId });
    const nextMap = new Map(next.map(gpu => [gpu.id, gpu]));
    for (const [id, old] of byId) {
      if (nextMap.get(id) !== old) {
        old.agent.maxFreeSockets = 0;
        if (agentIdle(old.agent)) old.agent.destroy();
        else retiredAgents.add(old.agent);
      }
      if (!nextMap.has(id)) down.delete(id);
    }
    sweepRetiredAgents();
    list = next;
    byId.clear();
    for (const [id, gpu] of nextMap) byId.set(id, gpu);
    return { gpus: list.map(gpu => gpu.id) };
  }

  const authorized = headers => {
    const bearer = /^Bearer\s+(.+)$/i.exec(headers.authorization ?? '')?.[1];
    const offered = [bearer, headers['x-api-key']].filter(value => typeof value === 'string' && value);
    let ok = false;
    for (const value of offered) {
      const hash = Buffer.from(sha256(value), 'hex');
      for (const known of keyHashes) ok = timingSafeEqual(hash, known) || ok;
    }
    return ok;
  };
  const report = (gpuId, ok) => { try { const done = registry.report?.(gpuId, ok); if (done?.catch) done.catch(() => {}); } catch { /* The registry may be down. */ } };
  // The registry's pin first; when it is down or knows nothing, rendezvous hashing over GPUs not on the local down list.
  // Plain-route requests without an explicit task/session header balance across healthy GPUs by least in-flight.
  const choose = async (taskId, tried, explicit = true) => {
    if (explicit) {
      let pinned = null;
      try { pinned = await registry.get(taskId); } catch { pinned = null; }
      if (typeof pinned === 'string' && byId.has(pinned) && !tried.has(pinned)) return { gpu: byId.get(pinned), pinned: true };
    }
    const now = monotonic();
    const untried = list.map(gpu => gpu.id).filter(id => !tried.has(id));
    let open = untried.filter(id => !(now - (down.get(id) ?? -Infinity) < limits.downMs));
    // Behind a slow lane nothing is refused: when every GPU has just failed, the one that failed longest ago is tried.
    if (!open.length && slowLane) open = untried.sort((a, b) => down.get(a) - down.get(b)).slice(0, 1);
    if (!open.length) return null;
    if (!explicit) {
      let best = null, bestLoad = Infinity;
      const start = rrCursor++ % open.length;
      for (let i = 0; i < open.length; i++) {
        const id = open[(start + i) % open.length];
        const load = inFlightByGpu.get(id) ?? 0;
        if (load < bestLoad) { best = id; bestLoad = load; }
      }
      return best ? { gpu: byId.get(best), pinned: false } : null;
    }
    const id = rendezvousRank(taskId, open)[0];
    return id ? { gpu: byId.get(id), pinned: false } : null;
  };
  const outgoingHeaders = (inbound, gpu, method, payload) => {
    const headers = {};
    for (const [name, value] of Object.entries(inbound)) if (!NOT_FORWARDED.has(name)) headers[name] = value;
    headers['accept-encoding'] = 'identity';
    if (method === 'POST') Object.assign(headers, { 'content-type': 'application/json', accept: 'text/event-stream', 'content-length': payload.length });
    if (gpu.key) Object.assign(headers, { authorization: `Bearer ${gpu.key}`, 'x-api-key': gpu.key });
    return headers;
  };

  async function handle(request, response) {
    const startedAt = monotonic(), startedWall = Date.now();
    response.on('error', () => {});
    if (!authorized(request.headers)) return sendError(response, 401, 'ROUTER_AUTH', 'Send a valid router key as a Bearer token or in x-api-key.');
    const cut = request.url.indexOf('?');
    const path = cut < 0 ? request.url : request.url.slice(0, cut), query = cut < 0 ? '' : request.url.slice(cut);
    const taskMatch = /^\/t\/([^/]+)\/v1\/(chat\/completions|responses|messages|models)$/.exec(path);
    const plainMatch = !taskMatch && allowPlainRoutes ? /^\/v1\/(chat\/completions|responses|messages|models)$/.exec(path) : null;
    const routeName = taskMatch ? taskMatch[2] : plainMatch ? plainMatch[1] : null;
    const route = routeName && ROUTES[routeName];
    const explicitHeaderTask = typeof request.headers['x-factory-task'] === 'string' && TASK_ID.test(request.headers['x-factory-task'])
      ? request.headers['x-factory-task']
      : typeof request.headers['x-session-id'] === 'string' && TASK_ID.test(request.headers['x-session-id'])
        ? request.headers['x-session-id'] : null;
    const explicitTask = Boolean(taskMatch || explicitHeaderTask);
    const taskId = taskMatch ? taskMatch[1] : plainMatch ? (explicitHeaderTask ?? 'default') : null;
    if (!route || route.method !== request.method || !taskId || !TASK_ID.test(taskId)) return sendError(response, 404, 'ROUTER_NO_TASK', 'Use /t/<task>/v1/chat/completions, /responses, /messages or /models.');
    const { api, method } = route;
    let gone = false, current = null;
    response.on('close', () => { if (!response.writableFinished) { gone = true; current?.destroy(); } });
    const track = outgoing => { current = outgoing; active.add(outgoing); outgoing.on('close', () => active.delete(outgoing)); };
    const record = {
      schema: 'factory.router.usage/1', at: new Date(startedWall).toISOString(), taskId, gpuId: null, api, model: null, clientStream: false, status: 0,
      inputTokens: null, outputTokens: null, cachedInputTokens: null, firstByteMs: null, totalMs: 0, tries: 0, pinned: false,
    };
    // Kept only for onExchange: the client request, and the upstream events or the answer already collected from them.
    let exchangeBody = null, exchangeEvents = null, exchangeAnswer = null;
    const finish = (status, error) => {
      Object.assign(record, { status, totalMs: Math.round(monotonic() - startedAt) }, error ? { error } : {});
      // Usage is best effort: a throwing or rejecting callback (an async ledger writer) must not stop the router.
      try { const done = onUsage(record); if (typeof done?.catch === 'function') done.catch(() => {}); } catch { /* best effort */ }
      if (!onExchange) return;
      // A stream that broke still gives what arrived, when that can be collected; the error field says it broke.
      let answer = exchangeAnswer;
      if (!answer && exchangeEvents?.length) { try { answer = collectStream(api, exchangeEvents); } catch { answer = null; } }
      exchangeEvents = null;
      const event = {
        taskId, gpuId: record.gpuId, api, clientStream: record.clientStream, status, startedAt: record.at, firstByteMs: record.firstByteMs,
        totalMs: record.totalMs, request: exchangeBody, response: answer, error: error ?? null,
      };
      try { const done = onExchange(event); if (typeof done?.catch === 'function') done.catch(() => {}); } catch { /* best effort */ }
    };
    const fail = (status, code, message) => { sendError(response, status, code, message); finish(status, code); };

    let body = null, payload = null;
    if (method === 'POST') {
      try {
        body = JSON.parse((await readBody(request)).toString('utf8'));
      } catch (error) {
        response.setHeader('connection', 'close');
        return fail(400, 'ROUTER_BAD_REQUEST', error.code === 'ROUTER_BAD_REQUEST' ? error.message : 'The request body is not JSON.');
      }
      if (!plainObject(body)) return fail(400, 'ROUTER_BAD_REQUEST', 'The request body must be a JSON object.');
      if (onExchange) exchangeBody = body;
      payload = Buffer.from(JSON.stringify(upstreamBody(api, body)));
    }
    const clientStream = body?.stream === true;
    Object.assign(record, { model: typeof body?.model === 'string' ? body.model : null, clientStream });

    // When backed by a slow lane, acquire a seat before picking a GPU. While a cold pool is scaling
    // from zero (capacity = 0), requests wait cleanly in priority order instead of failing 503.
    if (gone) return finish(0, 'ROUTER_CLIENT_CLOSED');
    let ticket = null;
    if (slowLane) {
      const waitAbort = new AbortController();
      const cancelWait = () => { if (!response.writableFinished) waitAbort.abort(); };
      response.once('close', cancelWait);
      const defaultTier = Object.keys(slowLane.tiers)[0];
      const rawUser = userOf ? userOf(request, taskId) : (request.headers['x-factory-user'] || taskId);
      const user = typeof rawUser === 'string' && rawUser ? rawUser : taskId;
      const rawTier = tierOf ? tierOf(request, taskId, user) : request.headers['x-factory-tier'];
      const tier = typeof rawTier === 'string' && Object.hasOwn(slowLane.tiers, rawTier) ? rawTier : defaultTier;
      const acquiring = slowLane.acquire({ user, tier, signal: waitAbort.signal });
      if (onDemand) { try { const woken = onDemand(slowLane.demand()); if (typeof woken?.catch === 'function') woken.catch(() => {}); } catch { /* best effort */ } }
      try { ticket = await acquiring; }
      catch {
        response.removeListener('close', cancelWait);
        return finish(0, 'ROUTER_CLIENT_CLOSED');
      }
      response.removeListener('close', cancelWait);
      if (gone) { ticket.release(0); return finish(0, 'ROUTER_CLIENT_CLOSED'); }
    }

    let committedGpuId = null;
    try {
    // Fail over only before the first byte, with at most one extra try.
    const tried = new Set();
    let upstream = null, gpu = null, problem = null, staleRetry = true;
    while (!upstream && tried.size < 2 && !gone) {
      const choice = await choose(taskId, tried, explicitTask);
      if (!choice || gone) break;
      gpu = choice.gpu;
      tried.add(gpu.id);
      Object.assign(record, { gpuId: gpu.id, pinned: choice.pinned, tries: tried.size });
      inFlightByGpu.set(gpu.id, (inFlightByGpu.get(gpu.id) ?? 0) + 1);
      try {
        const answer = await openUpstream(gpu, { method, path: '/' + routeName + query, headers: outgoingHeaders(request.headers, gpu, method, payload), payload, timeouts: limits, track });
        const status = answer.statusCode;
        if ((status >= 300 && status < 400) || status >= 500) { answer.destroy(); throw failure('ROUTER_UPSTREAM_FAILED', `GPU ${gpu.id} answered ${status}.`); }
        upstream = answer;
        committedGpuId = gpu.id;
      } catch (error) {
        const nextCount = (inFlightByGpu.get(gpu.id) ?? 1) - 1;
        if (nextCount > 0) inFlightByGpu.set(gpu.id, nextCount);
        else inFlightByGpu.delete(gpu.id);
        if (gone) break;
        // A kept-alive connection the GPU had just closed is not a down GPU: send once more on a fresh connection.
        if (staleRetry && current?.reusedSocket && ['ECONNRESET', 'EPIPE'].includes(error.code)) { staleRetry = false; tried.delete(gpu.id); continue; }
        problem = error.code?.startsWith('ROUTER_') ? error.message : `GPU ${gpu.id} failed (${error.code ?? 'connection error'}).`;
        down.set(gpu.id, monotonic());
        report(gpu.id, false);
      }
    }
    if (gone) { current?.destroy(); return finish(0, 'ROUTER_CLIENT_CLOSED'); }
    if (!upstream) {
      if (!tried.size) return fail(503, 'ROUTER_NO_UPSTREAM', 'No GPU is available for this task.');
      return fail(502, 'ROUTER_UPSTREAM_FAILED', `No GPU gave an answer: ${problem}`);
    }

    // Committed: from here on the request stays on this GPU.
    down.delete(gpu.id);
    report(gpu.id, true);
    record.firstByteMs = Math.round(monotonic() - startedAt);
    const status = upstream.statusCode, ok = status >= 200 && status < 300;
    const sse = /^text\/event-stream/i.test(upstream.headers['content-type'] ?? '');

    if (!clientStream && ok && sse) {
      const events = [];
      if (onExchange) exchangeEvents = events;
      const parser = sseParser(event => events.push(event));
      try {
        await pump(upstream, chunk => parser.push(chunk), response, limits.idleMs);
        parser.end();
      } catch (error) {
        if (gone) return finish(0, 'ROUTER_CLIENT_CLOSED');
        if (error.code === 'ROUTER_IDLE_TIMEOUT') return fail(504, error.code, error.message);
        return fail(502, 'ROUTER_UPSTREAM_BROKE', error.message);
      }
      let result;
      try { result = collectStream(api, events); } catch (error) { return fail(502, 'ROUTER_UPSTREAM_BROKE', error.message); }
      Object.assign(record, tokens(api, result.usage));
      sendJson(response, 200, result);
      if (onExchange) exchangeAnswer = result;
      return finish(200);
    }

    // Everything else passes through byte for byte: streams to streaming clients, 4xx answers, plain JSON.
    const headers = Object.fromEntries(Object.entries(upstream.headers).filter(([name]) => !NOT_RETURNED.has(name)));
    response.writeHead(status, headers);
    response.flushHeaders();
    const watcher = ok && sse && api !== 'models' ? usageWatcher(api) : null;
    if (watcher && onExchange) exchangeEvents = [];
    const parser = watcher ? sseParser(event => { watcher.see(event); exchangeEvents?.push(event); }) : null;
    try {
      await pump(upstream, chunk => { parser?.push(chunk); return response.write(chunk); }, response, limits.idleMs);
      parser?.end();
    } catch (error) {
      // A break or idle timeout ends the client stream without a clean end, so the client sees it broke.
      response.destroy();
      if (watcher) Object.assign(record, watcher.tokens());
      return finish(status, gone ? 'ROUTER_CLIENT_CLOSED' : error.code);
    }
    response.end();
    if (watcher) Object.assign(record, watcher.tokens());
    return finish(status);
    } finally {
      if (committedGpuId) {
        const nextCount = (inFlightByGpu.get(committedGpuId) ?? 1) - 1;
        if (nextCount > 0) inFlightByGpu.set(committedGpuId, nextCount);
        else inFlightByGpu.delete(committedGpuId);
      }
      if (ticket) {
        const usedTokens = (record.inputTokens ?? 0) + (record.outputTokens ?? 0);
        const cost = api === 'models' ? 0 : (usedTokens > 0 ? usedTokens : (record.status >= 200 && record.status < 300 ? 1 : 0));
        ticket.release(cost);
      }
    }
  }

  // Timeouts set on purpose: headersTimeout and requestTimeout only cover receiving the request, and
  // server.timeout 0 puts no limit on a quiet connection, because one model turn may take many minutes.
  const server = createServer({ headersTimeout: 60_000, requestTimeout: 120_000 }, (request, response) => {
    handle(request, response).catch(() => {
      if (!response.headersSent) sendError(response, 502, 'ROUTER_UPSTREAM_FAILED', 'The router failed to handle the request.');
      else response.destroy();
    });
  });
  server.timeout = 0;
  server.keepAliveTimeout = 65_000;
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); });
  return {
    url: `http://${host.includes(':') ? '[' + host + ']' : host}:${server.address().port}`,
    setGpus,
    gpus: () => list.map(gpu => ({ id: gpu.id, url: gpu.base })),
    inFlight: () => Object.fromEntries(inFlightByGpu),
    close: () => new Promise((resolve, reject) => {
      server.close(error => {
        for (const gpu of list) gpu.agent.destroy();
        for (const agent of retiredAgents) agent.destroy();
        retiredAgents.clear();
        error ? reject(error) : resolve();
      });
      for (const outgoing of active) outgoing.destroy();
      server.closeAllConnections();
    }),
  };
}
