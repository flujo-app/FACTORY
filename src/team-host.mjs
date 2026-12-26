import { mkdirSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { Factory } from './factory.mjs';
import { FactoryControl } from './control.mjs';
import { LocalWorkers, localWorkerPrompt } from './local-workers.mjs';
import { localBoard, localBoardInstructions } from './local-board.mjs';
import { openFor, readBoard, readMemberBoard } from './member-board.mjs';
import { FactoryWorkflow } from './workflows/engine.mjs';
import { recordFailedTest } from './workflows/verifier.mjs';
import { TeamFeed, locked } from './team-feed.mjs';

const ID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

/**
 * A local team board hosted inside an app's own process (for example FLUJO, which runs its agents itself): no
 * factory-mcp process per member. Members get handles that offer exactly the tools `factory-mcp <board> --actor <id>`
 * offers, with the same names, descriptions and checks, so the app can offer them as its own tools. Changes come as a
 * feed. Outside workers started with factory_start_worker can use the same board file at the same time.
 *
 * `cwd` is the folder under which each member gets a work folder of its own (default: `<board>.work` next to it).
 * `keepOpen` keeps the board open between two looks, until `close()`; it is kept open anyway while anyone subscribes.
 */
export class FactoryTeam {
  #feed = null; #env; #allowedScopes; #workers; #keepOpen; #kept = null; #board = null;

  constructor(database, { cwd, env = process.env, allowedScopes = ['development'], keepOpen = false } = {}) {
    if (typeof database !== 'string' || !database.trim()) throw new TypeError('database path is required');
    this.database = resolve(database);
    this.cwd = cwd === undefined ? join(dirname(this.database), basename(this.database) + '.work') : cwd;
    if (!isAbsolute(this.cwd)) throw new TypeError('cwd must be an absolute path');
    this.#env = env; this.#allowedScopes = allowedScopes; this.#keepOpen = keepOpen;
    this.#workers = new LocalWorkers(this.database, { env });
  }

  /** Outside workers on this computer (Claude Code or Codex), as factory_start_worker starts them. */
  get workers() { return this.#workers; }

  /** Creates the team: its mission and its agents, with the same checks as factory_create. */
  create(input) { const result = new Factory(this.database).createSwarm(input); this.notify(); return result; }

  /** Adds one agent, with the same checks as factory_add_agent. */
  addMember(input) { const result = new Factory(this.database).addAgent(input); this.notify(); return result; }

  /** The team's agents (root, the supervisor, is left out). */
  members() {
    const control = new FactoryControl(this.database);
    try {
      return control.db.prepare("SELECT id,parent_id,role,status,purpose FROM cells WHERE id<>'root' ORDER BY rowid").all()
        .map(cell => ({ id: cell.id, parentId: cell.parent_id, role: cell.role, status: cell.status, purpose: cell.purpose }));
    } finally { control.close(); }
  }

  /** A handle for one agent of the team. */
  member(agentId, options = {}) { return new FactoryTeamMember(this, agentId, { env: this.#env, allowedScopes: this.#allowedScopes, ...options }); }

  /** A handle for root, the supervisor: every tool, as plain `factory-mcp <board>` offers them. */
  supervisor(options = {}) { return this.member('root', options); }

  /** Runs `read` on the board that is open already, or on one opened just for this. */
  #reading(read) {
    const kept = this.#feed?.workflow ?? (this.#keepOpen ? this.#kept ??= new FactoryWorkflow(this.database) : null);
    const workflow = kept ?? new FactoryWorkflow(this.database);
    try { return read(workflow); } finally { if (!kept) workflow.close(); }
  }

  /** One moment of the board for `look`. While nothing on it changed, everybody gets what was read before. */
  #look(look) {
    return this.#reading(workflow => workflow.control.snapshot(() => {
      const { data_version: version } = workflow.db.prepare('PRAGMA data_version').get();
      if (this.#board?.workflow !== workflow || this.#board.version !== version) this.#board = { workflow, version, ...readBoard(workflow) };
      return look(workflow, this.#board);
    }));
  }

  /**
   * The whole team in one look: `tasks` as factory_workflow {action:"list"} gives them, `workers` as factory_workers does,
   * and for each agent how many messages are `unread`, how many tasks still `open` for it, and `done` once there are none.
   */
  overview() {
    const workers = this.#workers.list({ lines: 1 });
    return this.#look((workflow, board) => ({
      tasks: structuredClone(board.tasks), workers,
      agents: [...board.cells.values()].filter(cell => cell.id !== 'root').map(({ id, role, status }) => {
        const open = openFor(board, id);
        return { id, role, status, unread: board.mail.get(id)?.unread ?? 0, open, done: open === 0 };
      }),
    }));
  }

  /** What is waiting for one agent (`FactoryTeamMember.pending`). */
  pendingFor(agentId) {
    const board = this.#look((workflow, seen) => readMemberBoard(workflow, agentId, seen));
    return { ...board, done: board.open === 0 };
  }

  /**
   * Events that are there already, at once: the newest `last` ones, or the next page after a batch's cursor
   * (`after`, 0: from the beginning; `more` says whether another page is there).
   */
  events({ after = 0, last } = {}) {
    return this.#reading(workflow => {
      const feed = new TeamFeed(this.database, { after, workflow });
      return last === undefined ? feed.pull() : feed.newest(last);
    });
  }

  /** The board as factory_status shows it. */
  status() { return this.supervisor().call('factory_status'); }

  #feedNow() { this.#feed ??= new TeamFeed(this.database); return this.#feed; }

  /**
   * Calls `listener({events, cursor})` whenever the board changes: task, review, message and worker events, from this
   * process and from outside workers. Returns a function that stops it.
   */
  subscribe(listener) { return this.#feedNow().subscribe(listener); }

  /**
   * The same changes as an async iterator of batches. `after` continues from a batch's cursor (0: every event so far):
   * what is there already comes at once, page after page, then what happens next. Ends when `signal` aborts.
   */
  async *changes({ after, signal } = {}) {
    const feed = after === undefined ? this.#feedNow() : new TeamFeed(this.database, { after });
    const queue = []; let wake = null, stop = () => {};
    const onAbort = () => wake?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      for (let more = after !== undefined; more && !signal?.aborted;) {
        const page = feed.pull();
        more = page.more;
        if (page.events.length) yield page;
      }
      stop = feed.subscribe(batch => { queue.push(batch); wake?.(); });
      while (!signal?.aborted) {
        if (!queue.length) await new Promise(done => { wake = done; });
        wake = null;
        while (queue.length && !signal?.aborted) yield queue.shift();
      }
    } finally {
      stop(); signal?.removeEventListener('abort', onAbort);
      if (feed !== this.#feed) feed.close();
    }
  }

  /**
   * Releases the tasks whose time limit (maxTaskMinutes) passed. Members waiting with waitForWork do this on their own
   * every 30 seconds; call it yourself when nobody waits. `now` is for a clock of your own.
   */
  enforceLimits(options) {
    const workflow = new FactoryWorkflow(this.database);
    let result;
    try { result = workflow.enforceLimits(options); } finally { workflow.close(); }
    if (result.released.length) this.notify();
    return result;
  }

  /**
   * One run of a test (factory_verification {action:"start"}): the process that runs it and when it was started. A
   * number from before the computer or the host restarted may belong to another program by now.
   */
  testRun(runId) {
    return this.#reading(workflow => {
      const row = workflow.db.prepare('SELECT body FROM workflow_runs WHERE id=?').get(runId);
      if (!row) return null;
      const { pid = null, startedAt } = JSON.parse(row.body);
      return { runId, pid, startedAt };
    });
  }

  /**
   * Sends a hand-in back because one of its tests cannot run at all. `gate` is the test as the task has it, `reason`
   * what its owner reads. Returns the result the board keeps.
   */
  recordFailedTest(input) {
    const workflow = new FactoryWorkflow(this.database);
    try { return recordFailedTest(workflow, input); } finally { workflow.close(); this.notify(); }
  }

  /** Tell the feed that this process changed the board (member handles do this after every tool call). */
  notify() { this.#feed?.poke(); }

  close() {
    this.#feed?.close(); this.#feed = null;
    this.#kept?.close(); this.#kept = null;
    this.#board = null;
  }
}

/** One agent's handle: its tools, its instructions, and calls under its own name only. */
export class FactoryTeamMember {
  #team; #board; #seen; #nudges = 0;

  constructor(team, agentId, { cwd, env, allowedScopes } = {}) {
    if (!ID.test(agentId ?? '')) throw new TypeError('Give the agent id of one member of the team.');
    this.#team = team;
    this.agentId = agentId;
    const control = new FactoryControl(team.database);
    let cell;
    try { cell = control.db.prepare('SELECT id,role,status FROM cells WHERE id=?').get(agentId); } finally { control.close(); }
    if (!cell) throw new Error(`The team has no agent "${agentId}". Add it first.`);
    if (cell.status !== 'ready') throw new Error(`Agent "${agentId}" is ${cell.status}, not ready.`);
    this.role = cell.role;
    this.cwd = cwd ?? (agentId === 'root' ? team.cwd : join(team.cwd, agentId));
    mkdirSync(this.cwd, { recursive: true, mode: 0o700 });
    this.#board = localBoard(team.database, { actor: agentId, allowedScopes, cwd: this.cwd, env, workers: team.workers });
  }

  /** The tools this agent may use, exactly as `factory-mcp <board> --actor <agentId>` lists them. */
  get tools() { return structuredClone(this.#board.tools); }

  /** The short text factory-mcp gives this agent's connection. */
  get instructions() { return this.#board.instructions; }

  /**
   * The full built-in instructions of a worker: the job-board part (always kept), its role, and your own text.
   * `rolePrompt` replaces only the role part.
   */
  prompt({ instructions, rolePrompt } = {}) {
    if (this.agentId === 'root') return localBoardInstructions(this.#team.database, 'root') + (instructions ? `\n\n${instructions}` : '');
    return localWorkerPrompt({ agentId: this.agentId, role: this.role, instructions, rolePrompt });
  }

  /** Runs one tool as this agent. Throws an Error (with a `code` where the board gives one) when the board refuses. */
  async call(name, args = {}) {
    try { return await this.#board.call(name, args); }
    finally { this.#team.notify(); }
  }

  /**
   * What is waiting for this agent now: `actions` (claim, review, integrate, revise, read_messages ...), `unread`
   * messages, how much is still `open` for it, and `done` once nothing assigned to it or its lead is left open.
   */
  pending() { return this.#team.pendingFor(this.agentId); }

  /**
   * Tells the board that one turn of this agent ended (done, failed or stopped), for the no-progress limit of its
   * tasks (maxIdleTurns). Call it after every turn you run; `turnId` makes a retried report count once.
   */
  recordTurn({ turnId } = {}) {
    const workflow = new FactoryWorkflow(this.#team.database);
    let result;
    try { result = workflow.recordTurn(this.agentId, { turnId }); } finally { workflow.close(); }
    if (result.released.length) this.#team.notify();
    return result;
  }

  /**
   * Waits, without using any AI, until this agent has something new to do (reason "work"), work it left undone is
   * offered again (reason "nudge", after `nudgeMs`, each time twice as late), or its team is finished (reason
   * "done"). Resolves at once when something new is already waiting. `signal` ends the wait (reason "aborted").
   * While it waits, tasks past their time limit are released every `limitCheckMs`. A board another process holds for a
   * moment never ends the wait: it looks again, and an aborted wait then reports what it saw last.
   */
  waitForWork({ signal, nudgeMs = 60000, limitCheckMs = 30000 } = {}) {
    const enforce = () => { try { this.#team.enforceLimits(); } catch { /* a passing lock: the next check tries again */ } };
    enforce();
    let last;
    const look = () => last = this.pending();
    const check = () => {
      const now = look();
      // With nothing left to do, whatever comes next is new, even if it looks like something offered before.
      if (!now.actions.length) this.#seen = undefined;
      if (now.done) return { reason: 'done', ...now };
      if (now.actions.length && now.fingerprint !== this.#seen) { this.#seen = now.fingerprint; this.#nudges = 0; return { reason: 'work', ...now }; }
      return null;
    };
    const ready = check();
    if (ready) return Promise.resolve(ready);
    const waiting = last.actions.length > 0;
    return new Promise((resolveWait, rejectWait) => {
      let timer = null, settled = false;
      const limits = setInterval(enforce, limitCheckMs);
      limits.unref?.();
      const finish = (value, settle = resolveWait) => {
        if (settled) return; settled = true;
        stop(); clearTimeout(timer); clearInterval(limits); signal?.removeEventListener('abort', onAbort); settle(value);
      };
      const onAbort = () => { try { look(); } catch { /* The board cannot be read now: what was seen last has to do. */ } finish({ reason: 'aborted', ...last }); };
      const nudge = () => {
        try { look(); }
        catch (error) {
          if (!locked(error)) { finish(error, rejectWait); return; }
          timer = setTimeout(nudge, Math.min(nudgeMs, 1000)); timer.unref?.();
          return;
        }
        this.#nudges++; this.#seen = last.fingerprint; finish({ reason: 'nudge', ...last });
      };
      const stop = this.#team.subscribe(() => { try { const value = check(); if (value) finish(value); } catch { /* A passing lock: the next change looks again. */ } });
      if (waiting) {
        timer = setTimeout(nudge, Math.min(1800000, nudgeMs * 2 ** this.#nudges));
        timer.unref?.();
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  }
}

export { MESSAGE_KINDS } from './team-messages.mjs';
export { CHECKLIST_STATUSES } from './workflows/checklist.mjs';
export { BesideMember, BesideTeam } from './team-beside.mjs';
