// `factory router --config <path|@path|->`: runs the model router (src/model-router.mjs) as a process until it is stopped.
// Experimental. Keys come only from environment variables named in the config and never reach a log, a line or an error.
//
// Config factory.router.config/1 (unknown fields are refused; log paths must be absolute; a log left out is not written):
//   { "schema": "factory.router.config/1", "host": "127.0.0.1", "port": 8080,
//     "gpus": [ { "id": "gpu-1", "url": "https://<host>/v1", "keyEnv": "GPU_KEY" } ], "clientKeyEnv": "ROUTER_KEY",
//     "timeouts": { "connectMs": 10000, "firstByteMs": 1800000, "idleMs": 600000 },
//     "usageLog": "/abs/usage.jsonl", "requestLog": "/abs/requests.jsonl", "responseLog": "/abs/responses.jsonl" }
// Each key must hold at least 32 characters without spaces. The process pins each task to a GPU on its first request.
// stdout: {"schema":"factory.router.started/1","url":...,"gpus":[ids]} once listening, and
// {"schema":"factory.router.stopped/1","requests":N} after SIGINT, SIGTERM (SIGBREAK on Windows) or, when started with an
// IPC channel, the message {"schema":"factory.router.stop/1"}. Errors: one line {"code":"ROUTER_...","message":...} on stderr, exit 1.
// Logs are JSON lines, appended, each written at once:
//   usage     factory.router.usage/1 records of the router.
//   request   factory.router.request/1 {seq, at, taskId, api, base, messages, params}: seq counts from 1 per process.
//             messages holds only the messages new since request `base` of the same task and API, when that request's
//             whole list (chat, anthropic: messages; responses: input, a string being one user message) is an exact
//             prefix of this one; otherwise base is null and messages is the whole list. params is the rest of the body.
//   response  factory.router.response/1 {seq, at, taskId, gpuId, api, status, clientStream, firstByteMs, totalMs,
//             usage: {inputTokens, outputTokens, cachedInputTokens} | null, response, error}, same seq as the request.
// Any text equal to a key is replaced by [redacted] before it is written.
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { createHash } from 'node:crypto';
import { DEFAULT_DOWN_MS, createPinRegistry, startModelRouter } from './model-router.mjs';

export const ROUTER_CONFIG_SCHEMA = 'factory.router.config/1';
export const ROUTER_USAGE = 'Usage: factory router --config <file | @file | ->\n'
  + 'Experimental. Runs the model router until SIGINT or SIGTERM (or, with an IPC channel, the message {"schema":"factory.router.stop/1"}).\n'
  + 'The config format factory.router.config/1 and the three logs are described in WORKFLOWS.md, "Model router (experimental)".\n';
const CONFIG_LIMIT = 1024 * 1024;
const MIN_KEY = 32;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const CONFIG_FIELDS = new Set(['schema', 'host', 'port', 'gpus', 'clientKeyEnv', 'timeouts', 'usageLog', 'requestLog', 'responseLog']);
const GPU_FIELDS = new Set(['id', 'url', 'keyEnv']);
const LOGS = ['usageLog', 'requestLog', 'responseLog'];
// After close() the router still ends the requests it cut; their records arrive within a few event-loop turns.
const DRAIN_MS = 200;

const fail = (code, message) => Object.assign(new Error(message), { code });
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const digest = text => createHash('sha256').update(text).digest('hex');

/** Reads the config argument: a file path, `@path`, or `-` for standard input. */
async function readConfigText(source, stdin) {
  if (source === '-') {
    const chunks = [];
    let size = 0;
    for await (const chunk of stdin) {
      size += chunk.length;
      if (size > CONFIG_LIMIT) throw fail('ROUTER_CONFIG', 'The config on standard input is larger than 1 MiB.');
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  const path = source.startsWith('@') ? source.slice(1) : source;
  if (!path) throw fail('ROUTER_USAGE', 'A file name must follow "@".');
  let bytes;
  try { bytes = readFileSync(path); } catch (error) { throw fail('ROUTER_CONFIG', `Cannot read the config file ${JSON.stringify(path)}: ${error.code ?? 'read error'}.`); }
  if (bytes.length > CONFIG_LIMIT) throw fail('ROUTER_CONFIG', 'The config file is larger than 1 MiB.');
  return bytes.toString('utf8');
}

/** Checks a parsed factory.router.config/1 object. Returns the settings with defaults; reads no keys. */
export function checkRouterConfig(config) {
  const bad = message => fail('ROUTER_CONFIG', message);
  if (!isObject(config) || config.schema !== ROUTER_CONFIG_SCHEMA) throw bad(`The config must be a JSON object with "schema": "${ROUTER_CONFIG_SCHEMA}".`);
  for (const name of Object.keys(config)) if (!CONFIG_FIELDS.has(name)) throw bad(`Unknown config field ${JSON.stringify(name)}.`);
  const { host = '127.0.0.1', port = 8080, timeouts = {}, clientKeyEnv } = config;
  if (typeof host !== 'string' || !host || host.length > 255) throw bad('host must be a non-empty string.');
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw bad('port must be a whole number from 0 to 65535.');
  if (!isObject(timeouts)) throw bad('timeouts must be an object.');
  if (typeof clientKeyEnv !== 'string' || !ENV_NAME.test(clientKeyEnv)) throw bad('clientKeyEnv must name an environment variable (letters, digits and underscores).');
  if (!Array.isArray(config.gpus) || !config.gpus.length) throw bad('gpus must list at least one GPU.');
  const gpus = config.gpus.map(gpu => {
    if (!isObject(gpu)) throw bad('Each GPU must be an object with id, url and optionally keyEnv.');
    for (const name of Object.keys(gpu)) if (!GPU_FIELDS.has(name)) throw bad(`Unknown GPU field ${JSON.stringify(name)}.`);
    if (typeof gpu.id !== 'string' || typeof gpu.url !== 'string') throw bad('Each GPU needs an id and a url.');
    if (gpu.keyEnv !== undefined && (typeof gpu.keyEnv !== 'string' || !ENV_NAME.test(gpu.keyEnv))) throw bad('A GPU keyEnv must name an environment variable (letters, digits and underscores).');
    return { id: gpu.id, url: gpu.url, keyEnv: gpu.keyEnv ?? null };
  });
  const logs = {};
  for (const name of LOGS) {
    const path = config[name];
    if (path === undefined || path === null) { logs[name] = null; continue; }
    if (typeof path !== 'string' || !isAbsolute(path)) throw bad(`${name} must be an absolute file path.`);
    logs[name] = path;
  }
  const paths = Object.values(logs).filter(Boolean);
  if (new Set(paths).size !== paths.length) throw bad('Each log needs its own file.');
  return { host, port, timeouts, clientKeyEnv, gpus, logs };
}

/** Reads one key from the environment; the message names the variable, never the value. */
function readKey(env, name) {
  const value = env[name];
  if (typeof value !== 'string' || value.length < MIN_KEY) throw fail('ROUTER_KEY', `The environment variable ${name} must hold a key of at least ${MIN_KEY} characters.`);
  if (/[\s\0-\x1f\x7f]/.test(value)) throw fail('ROUTER_KEY', `The key in the environment variable ${name} must not hold spaces or control characters.`);
  return value;
}

/** Replaces every key in a serialized line, in plain and in JSON-escaped form. */
function redactor(keys) {
  const forms = [...new Set(keys.flatMap(key => [key, JSON.stringify(key).slice(1, -1)]))];
  return text => {
    for (const form of forms) if (text.includes(form)) text = text.split(form).join('[redacted]');
    return text;
  };
}

// An append-only JSON-lines file. Each line goes to the operating system at once; close() also syncs it to disk.
function openLog(path, redact, warn) {
  if (!path) return { write: () => {}, close: () => {} };
  let fd;
  try {
    mkdirSync(dirname(path), { recursive: true });
    fd = openSync(path, 'a', 0o600);
  } catch (error) { throw fail('ROUTER_LOG', `Cannot open the log ${JSON.stringify(path)}: ${error.code ?? 'open error'}.`); }
  let warned = false;
  return {
    write(value) {
      if (fd === null) return;
      try {
        const bytes = Buffer.from(redact(JSON.stringify(value)) + '\n', 'utf8');
        for (let at = 0; at < bytes.length;) at += writeSync(fd, bytes, at, bytes.length - at);
      } catch (error) {
        if (!warned) { warned = true; warn({ code: 'ROUTER_LOG', message: `Cannot write the log ${JSON.stringify(path)}: ${error.code ?? 'write error'}.` }); }
      }
    },
    close() {
      if (fd === null) return;
      try { fsyncSync(fd); } catch { /* the lines were written already */ }
      try { closeSync(fd); } catch { /* nothing left to do */ }
      fd = null;
    },
  };
}

/**
 * Splits a request into the list that grows from turn to turn and the other parameters.
 * chat and anthropic: `messages`; responses: `input` (a string counts as one user message). The list is null when
 * the body holds none or a value that is not a list (that value then stays in params); params is null without a body.
 */
export function splitRequest(api, request) {
  if (!isObject(request)) return { list: null, params: null };
  const field = api === 'responses' ? 'input' : api === 'chat' || api === 'anthropic' ? 'messages' : null;
  if (!field) return { list: null, params: { ...request } };
  const value = request[field];
  let list = null;
  if (Array.isArray(value)) list = value;
  else if (api === 'responses' && typeof value === 'string') list = [{ role: 'user', content: value }];
  if (!list) return { list: null, params: { ...request } };
  const { [field]: _omit, ...params } = request;
  return { list, params };
}

/**
 * The request log's prefix compression. For each task and API it remembers the last request's seq and the hashes of
 * its messages. A request whose list starts with exactly that whole list gets base = that seq and only the new messages.
 */
export function createPrefixLog() {
  const last = new Map();
  return {
    entry(seq, taskId, api, request) {
      const { list, params } = splitRequest(api, request);
      const key = `${taskId}\0${api}`;
      if (!list) { last.delete(key); return { base: null, messages: [], params }; }
      const hashes = list.map(message => digest(JSON.stringify(message) ?? 'undefined'));
      const before = last.get(key);
      last.set(key, { seq, hashes });
      if (before && before.hashes.length <= hashes.length && before.hashes.every((hash, index) => hash === hashes[index])) {
        return { base: before.seq, messages: list.slice(before.hashes.length), params };
      }
      return { base: null, messages: list, params };
    },
  };
}

/**
 * Runs `factory router`. Resolves with the exit code once the router has stopped (0) or could not start (1).
 * Every line on stdout and stderr is one JSON object.
 */
export async function runRouterCli(argv, { env = process.env, stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, proc = process } = {}) {
  let redact = text => text;
  const out = (stream, value) => { try { stream.write(redact(JSON.stringify(value)) + '\n'); } catch { /* a closed pipe */ } };
  if (argv.length === 1 && ['--help', '-h', 'help'].includes(argv[0])) { stdout.write(ROUTER_USAGE); return 0; }
  let logs = [], router = null;
  const closeLogs = () => { for (const log of logs) log.close(); };
  try {
    let source = null;
    if (argv.length === 2 && argv[0] === '--config') source = argv[1];
    else if (argv.length === 1 && argv[0].startsWith('--config=')) source = argv[0].slice('--config='.length);
    if (!source) throw fail('ROUTER_USAGE', ROUTER_USAGE.trim());
    let parsed;
    const text = await readConfigText(source, stdin);
    try { parsed = JSON.parse(text); } catch { throw fail('ROUTER_CONFIG', 'The config is not JSON.'); }
    const config = checkRouterConfig(parsed);

    const clientKey = readKey(env, config.clientKeyEnv);
    const gpus = config.gpus.map(gpu => ({ id: gpu.id, url: gpu.url, ...(gpu.keyEnv ? { key: readKey(env, gpu.keyEnv) } : {}) }));
    const keys = [clientKey, ...gpus.map(gpu => gpu.key).filter(Boolean)];
    redact = redactor(keys);
    const warn = value => out(stderr, { schema: 'factory.router.warning/1', ...value });
    const [usageLog, requestLog, responseLog] = LOGS.map(name => openLog(config.logs[name], redact, warn));
    logs = [usageLog, requestLog, responseLog];

    // This process is the single writer of pins: a task is pinned to its GPU on its first request.
    let registry;
    try { registry = createPinRegistry({ gpus, downMs: config.timeouts.downMs ?? DEFAULT_DOWN_MS }); } catch (error) { throw fail('ROUTER_CONFIG', error.message); }
    const reader = registry.reader();
    const pinning = { get: taskId => { try { return registry.pin(taskId); } catch { return reader.get(taskId); } }, report: reader.report };

    let seq = 0, lastUsage = null;
    const prefixes = createPrefixLog();
    const onUsage = record => { lastUsage = record; usageLog.write(record); };
    // The router calls onUsage and then onExchange for the same request, one right after the other.
    const onExchange = event => {
      const usage = lastUsage && lastUsage.taskId === event.taskId && lastUsage.at === event.startedAt ? lastUsage : null;
      lastUsage = null;
      const number = ++seq;
      const { base, messages, params } = prefixes.entry(number, event.taskId, event.api, event.request);
      requestLog.write({ schema: 'factory.router.request/1', seq: number, at: event.startedAt, taskId: event.taskId, api: event.api, base, messages, params });
      responseLog.write({
        schema: 'factory.router.response/1', seq: number, at: new Date().toISOString(), taskId: event.taskId, gpuId: event.gpuId, api: event.api,
        status: event.status, clientStream: event.clientStream, firstByteMs: event.firstByteMs, totalMs: event.totalMs,
        usage: usage ? { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cachedInputTokens: usage.cachedInputTokens } : null,
        response: event.response, error: event.error,
      });
    };

    try {
      router = await startModelRouter({ gpus, registry: pinning, clientKeys: [clientKey], host: config.host, port: config.port, timeouts: config.timeouts, onUsage, onExchange });
    } catch (error) {
      if (error instanceof TypeError) throw fail('ROUTER_CONFIG', error.message);
      throw fail('ROUTER_LISTEN', `The router cannot listen on ${config.host}:${config.port}: ${error.code ?? 'listen error'}.`);
    }

    // Stop on SIGINT, SIGTERM (SIGBREAK on Windows) or, when started with an IPC channel, a stop message.
    // On Windows a parent cannot send SIGTERM that a process can catch (it ends the process at once), so tests use the message.
    const signals = ['SIGINT', 'SIGTERM', ...(proc.platform === 'win32' ? ['SIGBREAK'] : [])];
    let onSignal, onMessage;
    const stopRequested = new Promise(resolve => {
      onSignal = () => resolve();
      onMessage = message => { if (isObject(message) && message.schema === 'factory.router.stop/1') resolve(); };
    });
    for (const signal of signals) proc.on(signal, onSignal);
    const ipc = typeof proc.send === 'function' && proc.channel;
    if (ipc) { proc.on('message', onMessage); proc.channel.unref?.(); }

    out(stdout, { schema: 'factory.router.started/1', url: router.url, gpus: gpus.map(gpu => gpu.id) });
    await stopRequested;

    await router.close().catch(() => {});
    router = null;
    await new Promise(resolve => setTimeout(resolve, DRAIN_MS));
    closeLogs();
    for (const signal of signals) proc.removeListener(signal, onSignal);
    out(stdout, { schema: 'factory.router.stopped/1', requests: seq });
    if (ipc) { proc.removeListener('message', onMessage); if (proc.connected) proc.disconnect(); }
    return 0;
  } catch (error) {
    if (router) await router.close().catch(() => {});
    closeLogs();
    out(stderr, { code: typeof error?.code === 'string' && error.code.startsWith('ROUTER_') ? error.code : 'ROUTER_ERROR', message: String(error?.message ?? error) });
    return 1;
  }
}
