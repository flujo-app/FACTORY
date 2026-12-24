import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { herdrPane, workerJob } from './herdr.mjs';
import { openAgentPane, paneReporter } from './herdr-panes.mjs';
import { LocalWorkers, workerActivity } from './local-workers.mjs';
import { currentOwners } from './workflows/limits.mjs';
import { NOT_WAITED_FOR, latestChanges, withCurrentText } from './workflows/changes.mjs';

/** The program a herdr pane runs to follow one agent: `factory-herdr`. */
export const FOLLOW_PROGRAM = fileURLToPath(new URL('../bin/factory-herdr.mjs', import.meta.url));
const text = value => String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim();
const clip = (value, size = 80) => { const flat = text(value); return flat.length > size ? flat.slice(0, size - 1) + '…' : flat; };
const time = at => new Date(at ?? Date.now()).toTimeString().slice(0, 8);
const sleep = (ms, signal) => new Promise(done => { const timer = setTimeout(done, ms); signal?.addEventListener('abort', () => { clearTimeout(timer); done(); }, { once: true }); });
/** A pane starts clean: the command typed to start the follower would otherwise stay at its top. */
const clearScreen = out => { if (out?.isTTY) out.write('\x1b[2J\x1b[3J\x1b[H'); };

/** How much of a growing file is read at once: a trace record is at most about 2 MB, a fleet's traces can pass any size. */
const CHUNK_BYTES = 8 * 1024 * 1024;
/**
 * Reads the whole lines a file gained since `cursor.offset`, at most `chunkBytes` at a time (`more` says the file holds
 * more). The cursor stays at the start of a half-written last line, which is read again once it ends. A line longer
 * than a whole chunk is skipped.
 */
function grow(file, cursor, chunkBytes = CHUNK_BYTES) {
  if (!file || !existsSync(file)) return { lines: [], cursor: { offset: 0 }, more: false };
  const size = statSync(file).size;
  if (size < cursor.offset) cursor = { offset: 0 }; // started over
  const length = Math.min(size - cursor.offset, chunkBytes);
  if (length <= 0) return { lines: [], cursor, more: false };
  const buffer = Buffer.alloc(length), fd = openSync(file, 'r');
  try { readSync(fd, buffer, 0, length, cursor.offset); } finally { closeSync(fd); }
  const end = buffer.lastIndexOf(10) + 1;
  if (!end) return length < chunkBytes ? { lines: [], cursor, more: false } : { lines: [], cursor: { offset: cursor.offset + length, skip: true }, more: true };
  const lines = buffer.subarray(0, end).toString('utf8').split(/\r?\n/);
  if (cursor.skip) lines.shift(); // the end of a line too long to show
  const offset = cursor.offset + end;
  return { lines: lines.filter(Boolean), cursor: { offset }, more: length === chunkBytes && offset < size };
}

/**
 * The board's tasks as `workerJob` reads them, through a read-only connection: a follower never writes to the board
 * the workers use. Null when the board cannot be read just now.
 */
function readTasks(database) {
  let db;
  try {
    db = new DatabaseSync(database, { readOnly: true });
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=2000; BEGIN;');
    const core = new Map(db.prepare('SELECT id,status FROM tasks').all().map(row => [row.id, row.status]));
    const rows = db.prepare('SELECT w.id, w.body, w.paused, (SELECT body FROM workflow_reviews WHERE candidate=w.current) AS review FROM workflow_tasks w ORDER BY w.id').all();
    const owners = currentOwners(db), changes = latestChanges(db);
    db.exec('COMMIT');
    // The same statuses FactoryWorkflow.getTask gives.
    return rows.map(row => {
      const spec = JSON.parse(row.body), status = core.get(row.id), accepted = row.review ? JSON.parse(row.review).accepted : false;
      const waiting = (spec.dependencies ?? []).some(dependency => !NOT_WAITED_FOR.includes(core.get(dependency)));
      const shown = status === 'cancelled' ? status : row.paused ? 'paused' : waiting ? 'waiting_dependency'
        : ({ ready: 'ready', running: 'running', review: accepted ? 'verification' : 'review', verified: 'accepted', rejected: 'revision_required', delivered: 'delivered' })[status] ?? status;
      const owner = owners.get(row.id);
      return { ...withCurrentText(spec, changes.get(row.id)), ...(owner ? { assignee: owner.assignee, reviewerId: owner.reviewerId } : {}), status: shown, paused: Boolean(row.paused) };
    });
  } catch { return null; }
  finally { try { db?.close(); } catch {} }
}

/**
 * How herdr should show a worker your agent started in the background: its state (a turn running is working,
 * waiting for the board is idle, a failed, crashed or lost run needs you) and its name, job and pane title.
 */
export function workerView(worker, tasks, agentId = worker?.agentId) {
  const job = workerJob(tasks, agentId);
  const look = { name: `FACTORY · ${agentId}`, title: job?.title ?? null, working: job?.phrase ?? 'working', idle: job ? `waiting · ${job.phrase}` : 'waiting for work',
    agentToken: agentId, jobToken: job?.phrase ?? null };
  switch (worker?.state) {
    case 'starting': return { state: 'working', look: { ...look, working: 'starting' } };
    case 'running': return { state: 'working', look };
    case 'waiting': return { state: 'idle', look };
    case 'exited': {
      const why = worker.reason ?? 'its run ended';
      if (worker.stoppedAt) return { state: 'idle', look: { ...look, idle: 'stopped' } };
      // Its program ended with an error, or its turns ran out while work is still open: someone has to look.
      const code = Number.isSafeInteger(worker.exitCode) && worker.exitCode !== 0 ? worker.exitCode : null;
      if (code !== null || /ended with an error|reached its limit/.test(why)) {
        return { state: 'blocked', message: clip(`${why}${code !== null ? ` (exit code ${code})` : ''}`, 200), look: { ...look, title: look.title ?? 'ended', idle: clip(`ended · ${why}`) } };
      }
      return { state: 'idle', look: { ...look, title: look.title ?? 'finished', idle: clip(`finished · ${why}`) } };
    }
    case 'stopped': return { state: 'idle', look: { ...look, idle: 'stopped' } };
    case 'failed': return { state: 'blocked', message: clip(worker.error ?? 'its run failed', 200), look: { ...look, idle: 'failed' } };
    case 'lost': return { state: 'blocked', message: 'its run ended without a report', look: { ...look, idle: 'ended without a report' } };
    default: return { state: 'idle', look: { ...look, idle: 'not started yet' } };
  }
}
const describe = worker => ({
  starting: 'starting', running: 'working (a turn is running)', waiting: 'waiting for something new on the board',
  exited: `finished: ${worker?.reason ?? 'its run ended'}`, stopped: 'stopped', failed: `failed: ${worker?.error ?? ''}`, lost: 'ended without a report',
})[worker?.state] ?? 'not started yet';

/**
 * Runs in a herdr pane: shows what one background worker does, step by step, and keeps herdr's sidebar up to date.
 * Keeps following when the worker is started again; ends when `signal` aborts (the pane closes). `once` makes one pass.
 * The board's tasks (for the job shown) are read when the worker's state or log changed, else every `tasksEveryMs`.
 */
export async function followWorker({ database, agentId, env = process.env, out = process.stdout, intervalMs = 1000, tasksEveryMs = 5000, signal, once = false, clock = Date.now, ...options } = {}) {
  database = resolve(database);
  const workers = new LocalWorkers(database);
  const pane = herdrPane(env);
  const reporter = pane ? paneReporter({ env, paneId: pane.paneId, clock, ...options }) : null;
  clearScreen(out);
  out.write(`FACTORY · ${agentId}: following this worker of ${database}\n`);
  let cursor = { offset: 0 }, said, run = null, tasks = [], tasksAt = -Infinity;
  for (;;) {
    const worker = workers.get(agentId);
    // Started again: a new run empties the log and writes it from the start, so it is read from the start.
    if (worker?.requestedAt !== undefined && worker.requestedAt !== run) { if (run !== null) cursor = { offset: 0 }; run = worker.requestedAt; }
    let changed = false;
    for (let more = true; more;) {
      const grown = grow(worker?.log, cursor); cursor = grown.cursor; more = grown.more;
      for (const step of workerActivity(grown.lines)) out.write(`${time(clock())}  ${step}\n`);
      changed ||= grown.lines.length > 0;
    }
    const status = describe(worker);
    if (status !== said) { out.write(`${time(clock())}  ── ${status}\n`); said = status; changed = true; }
    if (changed || clock() - tasksAt >= tasksEveryMs) { tasks = readTasks(database) ?? tasks; tasksAt = clock(); }
    const view = workerView(worker, tasks, agentId);
    if (reporter) { await reporter.state(view); await reporter.look(view.look); }
    if (once || signal?.aborted) break;
    await sleep(intervalMs, signal);
    if (signal?.aborted) break;
  }
  if (reporter && !once) await reporter.release();
}

/**
 * Opens a herdr pane for a worker your agent started, in a "FACTORY team" tab of the herdr workspace the starting
 * process runs in, and starts the follower there. Does nothing outside herdr. Returns the pane id or null.
 * The pane list lives in `<board>.workers/herdr/layout.json`, apart from the worker records.
 */
export function showWorkerInHerdr({ database, agentId, cwd, env = process.env, layoutFile, ...options }) {
  if (!herdrPane(env) || !agentId) return Promise.resolve(null);
  database = resolve(database);
  if (!layoutFile) {
    layoutFile = join(`${database}.workers`, 'herdr', 'layout.json');
    // Release 0.15.0 kept the list among the worker records, as herdr.json: move it, so its panes are kept.
    const old = `${database}.workers/herdr.json`;
    if (!existsSync(layoutFile) && existsSync(old)) try { mkdirSync(join(`${database}.workers`, 'herdr'), { recursive: true, mode: 0o700 }); renameSync(old, layoutFile); } catch {}
  }
  // A worker's start waits at most 20 seconds behind another process opening panes; `factory-herdr team` opens it later.
  return openAgentPane({ env, layoutFile, group: 'team', groupLabel: 'FACTORY team', agentId, cwd, lockWaitMs: 20_000,
    argv: [process.execPath, FOLLOW_PROGRAM, 'worker', database, agentId], ...options }).catch(() => null);
}

/** How herdr should show one agent of a Docker or cloud fleet, from the fleet's latest status report. */
export function fleetAgentView(agent, snapshot) {
  let job = workerJob(snapshot?.workflows ?? [], agent.id);
  if (!job) {
    const claim = (snapshot?.claims ?? []).find(item => item.owner === agent.id && !['merged', 'closed'].includes(item.status));
    if (claim) { const what = String(claim.resource).replace(/^task:/, ''); job = { phrase: clip(`${claim.status === 'claimed' ? 'took' : claim.status} ${what}`), title: clip(`${what} (${claim.status})`) }; }
  }
  const look = { name: `FACTORY · ${agent.id}`, title: job?.title ?? `${agent.machine} · ${agent.role}`, working: job?.phrase ?? 'working', idle: job ? `idle · ${job.phrase}` : 'idle',
    agentToken: agent.id, jobToken: job?.phrase ?? null };
  const runtime = agent.nativeRuntime;
  if (!runtime) return { state: 'idle', look: { ...look, idle: 'starting' } };
  if (runtime.turnStatus === 'inProgress') return { state: 'working', look };
  // Stopped on purpose (the operator, a quiesce or a shutdown): not a failure. The board keeps an agent's latest stop
  // receipt ever, so it only counts for the turn it stopped, not for a later turn on the same session.
  const receipt = runtime.operatorStopReceipt;
  if (receipt && (!runtime.turnId || !receipt.turnId || receipt.turnId === runtime.turnId)) return { state: 'idle', look: { ...look, idle: 'stopped' } };
  // The board keeps a failure as { category, errorCode }.
  const category = runtime.failure?.category ?? (runtime.turnStatus === 'failed' ? 'turn_failed' : runtime.turnStatus === 'interrupted' ? 'turn_interrupted' : null);
  if (category && category !== 'turn_interrupted') {
    const code = Number.isSafeInteger(runtime.failure?.errorCode) ? ` (error ${runtime.failure.errorCode})` : '';
    return { state: 'blocked', message: `its last turn failed${code}`, look: { ...look, idle: 'failed' } };
  }
  // Cut off by a restart: the runtime does not go on with it by itself.
  if (category === 'turn_interrupted') return { state: 'blocked', message: 'its turn was cut off; send it a message to go on', look: { ...look, idle: 'interrupted' } };
  return { state: 'idle', look };
}

/** Events that only say the runtime is alive, or repeat another event: not shown in the agent's pane. */
const QUIET = new Set(['thread/tokenUsage/updated', 'thread/status/changed', 'thread/started', 'item/started', 'turn/started', 'turn/completed',
  'account/rateLimits/updated', 'session/configured', 'machine.health', 'trace.delivery_pending', 'auth.refresh_pending', 'monitor.pending']);

/** One line for a fleet agent's activity event (from the fleet's traces.jsonl), or null for one not worth showing. */
export function fleetActivity(event) {
  const body = event?.body ?? {}, kind = String(event?.kind ?? '');
  const known = {
    'native.turn.started': 'started a turn',
    'native.turn.completed': `finished its turn${body.turn?.status && body.turn.status !== 'completed' ? ` (${body.turn.status})` : ''}`,
    'native.thread.started': 'started its session', 'native.thread.resumed': 'resumed its session',
    'agent.enrolled': `joined the fleet on ${body.machine ?? 'its machine'}`, 'machine.ready': 'its machine is ready',
    'workflow.wake.pending': body.status === 'unknown' ? 'wake outcome is unresolved; needs reconciliation or a message'
      : body.status === 'rejected' ? 'wake was rejected; retrying when idle' : 'waiting to wake up for new work',
    'supervisor.command': 'got a message from the supervisor',
    'agent.session_unavailable': body.cause === 'image_input' ? 'the model refused its session for holding an image; it starts a fresh one'
      : body.cause === 'context_too_long' ? 'the model refused its session for being too long; it starts a fresh one' : 'its session is not available',
    'agent.session_replacement_waiting': 'its session was refused again; a fresh one follows in a few minutes',
    'agent.session_replacement_pending': 'could not get a fresh session yet; it tries again later', 'agent.start_pending': 'could not start yet; it tries again later', 'continuation.failed': 'could not continue',
  }[kind];
  if (known) return known;
  if (QUIET.has(kind) || /delta$/i.test(kind)) return null;
  if (kind === 'item/completed') {
    const item = body.item ?? {}, args = item.arguments ?? {};
    const how = typeof args.action === 'string' ? ' ' + args.action : typeof args.command === 'string' ? ': ' + clip(args.command, 120) : '';
    switch (item.type) {
      case 'agentMessage': return typeof item.text === 'string' && item.text.trim() ? `said: ${clip(item.text, 160)}` : null;
      case 'toolCall': case 'mcpToolCall': return `used ${item.tool ?? 'a tool'}${how}`;
      case 'commandExecution': return `ran: ${clip(item.command ?? '', 120)}`;
      case 'fileChange': return 'changed files';
      case 'toolResult': return item.isError ? 'a tool call failed' : null;
      default: return null;
    }
  }
  if (kind === 'model/retry') return `the model is busy, trying again${Number.isSafeInteger(body.attempt) ? ` (attempt ${body.attempt})` : ''}`;
  const detail = [body.text, body.message, body.error?.message, body.status].find(value => typeof value === 'string' && value.trim());
  return clip(`${kind.replace(/^native./, '')}${detail ? ': ' + detail : ''}`, 160);
}

const fleetJournal = directory => { try { return JSON.parse(readFileSync(join(directory, 'fleet.json'), 'utf8')); } catch { return null; } };
/** The fleet's latest status report, and when it was written. */
const fleetSnapshot = directory => {
  const file = join(directory, 'observation.json');
  try { const at = statSync(file).mtimeMs; const snapshot = JSON.parse(readFileSync(file, 'utf8')).observation ?? null; return snapshot && { snapshot, at }; } catch { return null; }
};

/**
 * What `factory-herdr fleet --observe` calls: `make()` builds the fleet object, and it is built again while its journal
 * (fleet.json) was missing or named no machine yet, so a follower started during the deploy catches up once it is done.
 * `disconnect()` closes the fleet's connection.
 */
export function fleetObserver(make, { maxPages = 5 } = {}) {
  let fleet = null;
  const observe = async () => {
    if (!fleet?.state?.machines?.length) { await fleet?.disconnect?.().catch(() => {}); fleet = null; fleet = await make(); }
    return fleet.observe({ maxPages });
  };
  observe.disconnect = async () => { await fleet?.disconnect?.().catch(() => {}); };
  return observe;
}

/**
 * Runs in a herdr pane: shows every agent of a Docker or cloud fleet in herdr, one pane each, in one tab per machine.
 * It reads the fleet's private folder: `observation.json` (the latest status report) and `traces.jsonl` (what the agents
 * did), which `fleet.observe()` and `fleet.supervise()` keep up to date. Pass `observe` (a function returning a promise)
 * to have this follower call the fleet itself, when nothing else watches it. Each agent's pane shows its activity.
 * A fleet that is stopped or retired, or whose status report is older than `staleMs`, shows its agents as idle, with why.
 */
export async function followFleet({ directory, env = process.env, out = process.stdout, intervalMs = 5000, staleMs = 120_000, chunkBytes, signal, once = false, observe, clock = Date.now, ...options } = {}) {
  directory = resolve(directory);
  if (!herdrPane(env)) throw new Error('Run this inside a herdr pane: it opens one pane per fleet agent.');
  let plan = fleetJournal(directory)?.plan ?? {};
  const logs = join(directory, 'herdr');
  mkdirSync(logs, { recursive: true, mode: 0o700 });
  const nameOf = () => plan.app ?? plan.runId ?? 'fleet';
  out.write(`FACTORY fleet ${nameOf()}: one herdr pane per agent, one tab per machine. Stop with Ctrl+C or q.\n`);
  // Where the agents' activity was read up to, and each agent's last job shown, so a restarted follower writes nothing twice.
  const cursorFile = join(logs, 'cursor.json');
  const saved = (() => { try { return JSON.parse(readFileSync(cursorFile, 'utf8')); } catch { return {}; } })();
  const reporters = new Map(), jobs = new Map(Object.entries(saved.jobs ?? {}));
  let traceCursor = { offset: Number.isSafeInteger(saved.offset) ? saved.offset : 0 }, warned = false, changed = false, lastError = null;
  // The fleet operator's feed (operator/feed.jsonl, FLEET_OPERATOR.md): restarts, rollouts, parked machines, in this pane.
  let operatorCursor = { offset: Number.isSafeInteger(saved.operatorOffset) ? saved.operatorOffset : 0 };
  const log = (agentId, line, at) => appendFileSync(join(logs, `${agentId}.log`), `${time(at)}  ${line}\n`, { mode: 0o600 });
  for (;;) {
    const journal = fleetJournal(directory);
    // A follower started during the deploy finds the fleet's name once its journal has it.
    if (!plan.app && !plan.runId && journal?.plan) { plan = journal.plan; out.write(`FACTORY fleet ${nameOf()}\n`); }
    const ended = ['stopped', 'retired'].includes(journal?.status) ? `fleet ${journal.status}` : null;
    if (observe && !ended) {
      try { await observe(); lastError = null; }
      catch (error) { if (error.message !== lastError) out.write(`${time(clock())}  could not reach the fleet: ${clip(error.message, 160)}\n`); lastError = error.message; }
    }
    const report = fleetSnapshot(directory), snapshot = report?.snapshot ?? null;
    if (!snapshot && !warned) { out.write('Waiting for the fleet\'s first status report (observation.json): something has to observe the fleet.\n'); warned = true; }
    // Nothing more can come from a stopped fleet, and an old report says nothing about now: its agents are shown idle.
    const quiet = ended ?? (report && clock() - report.at > staleMs ? `no news since ${time(report.at).slice(0, 5)}` : null);
    const known = new Set();
    for (const agent of snapshot?.agents ?? []) {
      known.add(agent.id);
      const file = join(logs, `${agent.id}.log`);
      if (!existsSync(file)) log(agent.id, `FACTORY · ${agent.id} (${agent.role} on ${agent.machine}) in fleet ${nameOf()}`, clock());
      let view = fleetAgentView(agent, snapshot);
      if (quiet) view = { state: 'idle', look: { ...view.look, idle: quiet } };
      if ((jobs.get(agent.id) ?? null) !== view.look.jobToken) { if (view.look.jobToken) log(agent.id, `job: ${view.look.jobToken}`, clock()); jobs.set(agent.id, view.look.jobToken); changed = true; }
      if (!reporters.has(agent.id)) {
        const paneId = await openAgentPane({ env, layoutFile: join(logs, 'layout.json'), group: agent.machine, groupLabel: `${nameOf()} · ${agent.machine}`, agentId: agent.id,
          argv: [process.execPath, FOLLOW_PROGRAM, 'tail', file], clock, ...options });
        if (!paneId) continue;
        reporters.set(agent.id, paneReporter({ env, paneId, clock, ...options }));
        out.write(`${time(clock())}  ${agent.id} → pane ${paneId}\n`);
      }
      const reporter = reporters.get(agent.id);
      await reporter.state(view); await reporter.look(view.look);
    }
    // Every agent's activity goes to its file, pane or not: a pane prints its whole file once it opens.
    // Before the first status report the agents are not known yet, so the activity waits for it.
    let read = false;
    for (let more = Boolean(snapshot); more;) {
      const grown = grow(join(directory, 'traces.jsonl'), traceCursor, chunkBytes); traceCursor = grown.cursor; more = grown.more;
      for (const line of grown.lines) {
        let event; try { event = JSON.parse(line); } catch { continue; }
        const shown = known.has(event?.source) ? fleetActivity(event) : null;
        if (shown) log(event.source, shown, event.observed ?? clock());
      }
      read ||= grown.lines.length > 0;
    }
    for (let more = true; more;) {
      const grown = grow(join(directory, 'operator', 'feed.jsonl'), operatorCursor, chunkBytes); operatorCursor = grown.cursor; more = grown.more;
      for (const line of grown.lines) {
        let note; try { note = JSON.parse(line); } catch { continue; }
        if (note?.text) out.write(`${time(note.at ?? clock())}  operator: ${clip(note.text, 300)}\n`);
      }
      read ||= grown.lines.length > 0;
    }
    if (read || changed) writeFileSync(cursorFile, JSON.stringify({ offset: traceCursor.offset, operatorOffset: operatorCursor.offset, jobs: Object.fromEntries(jobs) }), { mode: 0o600 });
    changed = false;
    if (once || signal?.aborted) break;
    await sleep(intervalMs, signal);
    if (signal?.aborted) break;
  }
  if (!once) for (const reporter of reporters.values()) await reporter.release();
}

/** Runs in a fleet agent's pane: prints the agent's activity file as it grows. */
export async function tailFile({ file, out = process.stdout, intervalMs = 500, chunkBytes, signal, once = false } = {}) {
  clearScreen(out);
  let cursor = { offset: 0 };
  for (;;) {
    for (let more = true; more;) {
      const grown = grow(file, cursor, chunkBytes); cursor = grown.cursor; more = grown.more;
      for (const line of grown.lines) out.write(line + '\n');
    }
    if (once || signal?.aborted) break;
    await sleep(intervalMs, signal);
    if (signal?.aborted) break;
  }
}
