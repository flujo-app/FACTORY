import { resolve } from 'node:path';
import { SHARE_ENV, Worker } from 'node:worker_threads';

/**
 * Boards read and written beside the thread that answers everybody. A board is a file: on a slow disk each look at it
 * takes a while, and in the host's own thread all its other work would stand still meanwhile. All boards of a process
 * share one thread, which starts with the first of them.
 */
let thread = null, keys = 0;
const nextKey = () => (keys += 1);

function startThread() {
  const worker = new Worker(new URL('./team-thread.mjs', import.meta.url), { env: SHARE_ENV, execArgv: [] });
  const started = { worker, open: new Map() };
  // Only a call that is under way, or somebody who listens, keeps the process alive.
  worker.unref();
  worker.on('message', ({ id, value, error, batch }) => {
    const call = started.open.get(id);
    if (batch) { call?.tell(batch); return; }
    if (!call || call.tell && !error) return;
    settle(started, id);
    if (error) call.reject(Object.assign(new Error(error.message), error.code === undefined ? {} : { code: error.code }));
    else call.resolve(value);
  });
  // A thread that ended says so to everybody who waits for it. The next call starts a new one.
  const ended = error => {
    if (thread === started) thread = null;
    for (const [id, call] of [...started.open]) { settle(started, id); call.reject(error); }
  };
  worker.on('error', ended);
  worker.on('exit', code => ended(new Error(`The thread of the team boards ended (${code}).`)));
  return started;
}

function settle(started, id) {
  started.open.delete(id);
  if (!started.open.size) started.worker.unref();
}

function send(message, call) {
  thread ??= startThread();
  const started = thread, id = nextKey();
  started.open.set(id, call);
  started.worker.ref();
  try { started.worker.postMessage({ ...message, id }); } catch (error) { settle(started, id); throw error; }
  return { started, id };
}

const ask = message => new Promise((resolve, reject) => send(message, { resolve, reject }));

/** A FactoryTeam whose board is read and written beside this thread: the same methods, answered with a promise. */
export class BesideTeam {
  #board; #listeners = new Map();

  constructor(database, { cwd, allowedScopes } = {}) {
    if (typeof database !== 'string' || !database.trim()) throw new TypeError('database path is required');
    this.database = resolve(database);
    this.#board = { key: nextKey(), database: this.database, options: { ...(cwd === undefined ? {} : { cwd }), ...(allowedScopes ? { allowedScopes } : {}) } };
  }

  #ask(method, ...args) {
    const answer = ask({ board: this.#board, method, args });
    this.#listenAgain();
    return answer;
  }

  create(input) { return this.#ask('create', input); }
  addMember(input) { return this.#ask('addMember', input); }
  members() { return this.#ask('members'); }
  status() { return this.#ask('status'); }
  overview() { return this.#ask('overview'); }
  events(options) { return this.#ask('events', options); }
  enforceLimits(options) { return this.#ask('enforceLimits', options); }
  testRun(runId) { return this.#ask('testRun', runId); }
  recordFailedTest(input) { return this.#ask('recordFailedTest', input); }
  notify() { this.#ask('notify').catch(() => { /* The slow check of whoever listens finds the change. */ }); }

  /** A handle for one agent of the team. An agent the team does not have is refused by the first call. */
  member(agentId, options) { return new BesideMember((agent, method, args) => this.#askAs(agent, method, args), agentId, options); }
  supervisor(options) { return this.member('root', options); }

  #askAs(agent, method, { args, signal }) {
    const message = { board: this.#board, agent, method, args };
    this.#listenAgain();
    if (!signal) return ask(message);
    return new Promise((resolve, reject) => {
      const done = settled => value => { signal.removeEventListener('abort', stop); settled(value); };
      const { started, id } = send(message, { resolve: done(resolve), reject: done(reject) });
      function stop() { started.worker.postMessage({ stop: id }); }
      signal.addEventListener('abort', stop, { once: true });
      if (signal.aborted) stop();
    });
  }

  /** Calls `listener({events, cursor})` with every new batch, or with everything since the cursor `after`. Returns a function that stops it. */
  subscribe(listener, { after } = {}) {
    if (typeof listener !== 'function') throw new TypeError('listener must be a function');
    const following = { listener, cursor: after, started: null, id: null };
    this.#listeners.set(following, following);
    this.#follow(following);
    return () => {
      if (!this.#listeners.delete(following) || !following.started?.open.has(following.id)) return;
      settle(following.started, following.id);
      following.started.worker.postMessage({ stop: following.id });
    };
  }

  #follow(following) {
    const tell = batch => {
      following.cursor = batch.cursor;
      try { if (batch.events.length) following.listener(batch); } catch { /* One listener's failure must not keep the others from their changes. */ }
    };
    const call = { tell, reject: () => { following.started = null; } };
    Object.assign(following, send({ board: this.#board, method: 'follow', args: [following.cursor] }, call));
  }

  /** After the thread ended, whoever listened goes on where it was with the next call. */
  #listenAgain() { for (const following of this.#listeners.values()) if (!following.started) this.#follow(following); }

  async close() {
    for (const { started, id } of this.#listeners.values()) if (started) { settle(started, id); started.worker.postMessage({ stop: id }); }
    this.#listeners.clear();
    if (thread) await ask({ close: this.#board.key }).catch(() => { /* A thread that ended holds no board any more. */ });
  }
}

/** One agent's handle on a BesideTeam. */
export class BesideMember {
  #askAs; #agent; #waiter = nextKey();

  constructor(askAs, agentId, options = {}) {
    this.agentId = agentId;
    this.#askAs = askAs;
    this.#agent = { id: agentId, options };
  }

  /** What stays the same of this agent: its role, its folder, its tools and the short text about them. */
  about() { return this.#askAs(this.#agent, 'about', { args: [] }); }
  prompt(options) { return this.#askAs(this.#agent, 'prompt', { args: [options] }); }
  call(name, args) { return this.#askAs(this.#agent, 'call', { args: [name, args] }); }
  pending() { return this.#askAs(this.#agent, 'pending', { args: [] }); }
  recordTurn(options) { return this.#askAs(this.#agent, 'recordTurn', { args: [options] }); }
  waitForWork({ signal, ...options } = {}) { return this.#askAs({ ...this.#agent, waiter: this.#waiter }, 'waitForWork', { args: [options], signal }); }
}
