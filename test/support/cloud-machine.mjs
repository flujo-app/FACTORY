// Runs the real machine runtime (src/cloud-lite/runtime.mjs) inside a test: its fixed /data folder becomes a temporary one,
// Codex becomes an in-process stand-in, and the coordinator board runs on a free local port. Nothing else is replaced.
import { registerHooks } from 'node:module';
import { createServer } from 'node:net';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { agentInventory, secret, validateCloudLitePlan } from '../../src/cloud-lite/protocol.mjs';

/** The same source with /data in `data`. Also used by the evidence process, which gets it from its environment. */
export const withDataFolder = (source, data) => source.replace(/(['"`]|-i |File=)\/data(?=[/'"`])/g, (_match, before) => before + data.replaceAll('\\', '/'));
const machines = globalThis.factoryTestMachines ??= new Map();
const replaceOnce = (source, from, to) => {
  if (source.split(from).length !== 2) throw new Error(`The runtime no longer holds exactly one: ${from}`);
  return source.replace(from, () => to);
};
registerHooks({ load(url, context, next) {
  const loaded = next(url, context), worker = process.env.FACTORY_TEST_DATA && url.endsWith('/evidence-worker.mjs');
  if (worker) return { ...loaded, source: withDataFolder(String(loaded.source), process.env.FACTORY_TEST_DATA) };
  const id = new URL(url).searchParams.get('machine-test');
  if (!id) return loaded;
  let source = withDataFolder(String(loaded.source), machines.get(id).data);
  source = replaceOnce(source, 'new CodexRpc({', `globalThis.factoryTestMachines.get('${id}').worker({`);
  source = replaceOnce(source, 'coordinator = await start', `coordinator = globalThis.factoryTestMachines.get('${id}').coordinator = await start`);
  source = replaceOnce(source, `run('codex', ['--version'])`, `'stand-in'`);
  source = replaceOnce(source, `(await run('df', ['-B1', '${machines.get(id).data.replaceAll('\\', '/')}'])).trim()`, `''`);
  source = replaceOnce(source, `(await run('ps', ['-eo', 'pid,ppid,rss,pcpu,comm'])).trim()`, `''`);
  source = replaceOnce(source, 'TRANSIENT_RETRY_BASE_MS = 15000', 'TRANSIENT_RETRY_BASE_MS = 300');
  return { ...loaded, source };
} });

/** A stand-in for `codex app-server`. Threads live in \`threads\`, so a second one can go on where the first ended. */
export class StandInCodex extends EventEmitter {
  constructor({ threads = new Map(), refuse = {}, refuseCode = -32603, fail = {} } = {}) { super(); this.threads = threads; this.refuse = refuse; this.refuseCode = refuseCode; this.fail = fail; this.log = []; }
  async initialize() {}
  close() {}
  note(method, params) { this.emit('notification', { method, params }); }
  thread(agent) { return [...this.threads.values()].find(thread => thread.agent === agent); }
  /** The turns started for an agent, in order. */
  starts(agent) { return this.log.filter(entry => entry.agent === agent && entry.event === 'start'); }
  end(agent, status = 'completed', error) {
    const thread = this.thread(agent), turn = thread.active; if (!turn) return;
    thread.active = null; thread.turns.at(-1).status = status;
    this.note('turn/completed', { threadId: thread.id, turn: { id: turn, status, ...(error ? { error } : {}) } });
    this.note('thread/status/changed', { threadId: thread.id, status: { type: 'idle' } });
  }
  async request(method, params = {}) {
    // `fail` names requests that fail as often as it says, as a worker program in trouble.
    if (this.fail[method] > 0) { this.fail[method]--; this.log.push({ event: 'failed', method, at: Date.now() }); throw Object.assign(new Error(`${method} failed in the stand-in`), { code: -32603 }); }
    if (method === 'thread/start') {
      const thread = { id: randomUUID(), agent: params.serviceName.split('.').at(-1), active: null, turns: [] };
      this.threads.set(thread.id, thread); this.note('thread/started', { thread: { id: thread.id } });
      return { thread: { id: thread.id, status: { type: 'idle' } } };
    }
    const thread = this.threads.get(params.threadId);
    const fail = (message, code = -32600) => { throw Object.assign(new Error(message), { code }); };
    if (!thread) fail(`no rollout found for thread id ${params.threadId}`);
    const status = { type: thread.active ? 'active' : 'idle' };
    if (method === 'thread/resume') return { thread: { id: thread.id, status } };
    if (method === 'thread/read') return { thread: { id: thread.id, status, ...(params.includeTurns ? { turns: thread.turns.map(turn => ({ ...turn })) } : {}) } };
    if (method === 'turn/start') {
      this.log.push({ agent: thread.agent, event: this.refuse[thread.agent] > 0 ? 'refused' : 'start', text: params.input[0].text, at: Date.now() });
      if (this.refuse[thread.agent] > 0) { this.refuse[thread.agent]--; fail('Refused by the stand-in.', this.refuseCode); }
      if (thread.active) fail('This thread already has a running turn.');
      const id = randomUUID(); thread.active = id; thread.turns.push({ id, status: 'inProgress' });
      this.note('thread/status/changed', { threadId: thread.id, status: { type: 'active' } });
      this.note('turn/started', { threadId: thread.id, turn: { id, status: 'inProgress' } });
      return { turn: { id, status: 'inProgress' } };
    }
    if (method === 'turn/steer') { if (!thread.active) fail('no active turn to steer'); this.log.push({ agent: thread.agent, event: 'steer', text: params.input[0].text }); return { turnId: thread.active }; }
    if (method === 'turn/interrupt') { this.log.push({ agent: thread.agent, event: 'interrupt' }); queueMicrotask(() => this.end(thread.agent, 'interrupted')); return {}; }
    return fail(`unexpected ${method}`);
  }
}

async function freePort() {
  const server = createServer(); await new Promise(resolve => server.listen(0, '::', resolve));
  const { port } = server.address(); await new Promise(resolve => server.close(resolve)); return port;
}

/** A one-machine run whose data folder, credentials and threads survive a restart: call `start()` again after `stop()`. */
export function cloudMachine(data, overrides = {}, config = {}) {
  const plan = { ...validateCloudLitePlan({ runId: 'machine-test', app: 'factory-machine-test', goal: 'The goal', machines: 1, agentsPerMachine: 2,
    modelProvider: { id: 'standin', envKey: 'STANDIN_KEY', baseUrls: ['https://model.invalid/v1'], model: 'm' }, ...overrides }), monitorIntervalMs: 60 };
  const credentials = Object.fromEntries(agentInventory(plan).map(agent => [agent.id, secret()])), operatorToken = secret();
  const threads = new Map();
  return {
    plan, credentials, operatorToken, threads,
    async start({ refuse, refuseCode, fail } = {}) {
      const id = randomUUID(), codex = new StandInCodex({ threads, refuse, refuseCode, fail });
      const entry = { data, worker: () => codex }; machines.set(id, entry);
      const port = await freePort();
      const runtime = await import(`../../src/cloud-lite/runtime.mjs?machine-test=${id}`);
      const post = async (path, body, token) => {
        const response = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        const answer = await response.json(); if (!response.ok) throw new Error(answer.error); return answer;
      };
      const previous = process.env.FACTORY_BOARD_PORT; process.env.FACTORY_BOARD_PORT = String(port);
      let machine;
      try { machine = await runtime.runCloudLiteMachine({ plan, index: 0, credentials, operatorToken, providerKey: 'stand-in-provider-key', ...config }); }
      finally { if (previous === undefined) delete process.env.FACTORY_BOARD_PORT; else process.env.FACTORY_BOARD_PORT = previous; }
      const board = entry.coordinator.board;
      return { codex, board, stop: async () => { await machine.stop(); machines.delete(id); },
        command: body => post('/operator/command', body, operatorToken),
        tool: (agent, name, args = {}) => post('/tool', { name, arguments: args }, credentials[agent]),
        native: agent => board.inventory().find(value => value.id === agent).nativeRuntime };
    },
  };
}
/** Waits until `check` gives a truthy value, and fails with `what` when it does not in time. */
export async function until(check, what, ms = 10000) {
  for (const deadline = Date.now() + ms;;) {
    const value = await check(); if (value) return value;
    if (Date.now() > deadline) throw new Error(`Not in time: ${what}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}
/** Some rounds of the monitor loop, to show that nothing happens in them. */
export const rounds = (count = 8) => new Promise(resolve => setTimeout(resolve, count * 60));
