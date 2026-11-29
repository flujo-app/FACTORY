import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { herdrPane, workerJob } from './herdr.mjs';
import { openAgentPane, paneReporter } from './herdr-panes.mjs';
import { LocalWorkers, workerActivity } from './local-workers.mjs';
import { FactoryWorkflow } from './workflows/engine.mjs';

/** The program a herdr pane runs to follow one agent: `factory-herdr`. */
export const FOLLOW_PROGRAM = fileURLToPath(new URL('../bin/factory-herdr.mjs', import.meta.url));
const text = value => String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim();
const clip = (value, size = 80) => { const flat = text(value); return flat.length > size ? flat.slice(0, size - 1) + '…' : flat; };
const time = at => new Date(at ?? Date.now()).toTimeString().slice(0, 8);
const sleep = (ms, signal) => new Promise(done => { const timer = setTimeout(done, ms); signal?.addEventListener('abort', () => { clearTimeout(timer); done(); }, { once: true }); });

/** Reads what a file gained since `offset`, as whole lines; `rest` keeps a half-written last line. */
function grow(file, cursor) {
  if (!file || !existsSync(file)) return { lines: [], cursor: { offset: 0, rest: '' } };
  const size = statSync(file).size;
  if (size < cursor.offset) cursor = { offset: 0, rest: '' }; // started over
  if (size === cursor.offset) return { lines: [], cursor };
  const buffer = Buffer.alloc(size - cursor.offset), fd = openSync(file, 'r');
  try { readSync(fd, buffer, 0, buffer.length, cursor.offset); } finally { closeSync(fd); }
  const parts = (cursor.rest + buffer.toString('utf8')).split(/\r?\n/);
  return { lines: parts.slice(0, -1).filter(Boolean), cursor: { offset: size, rest: parts.at(-1) } };
}
const readTasks = database => { try { const workflow = new FactoryWorkflow(database); try { return workflow.listTasks(); } finally { workflow.close(); } } catch { return []; } };

/**
 * How herdr should show a worker your agent started in the background: its state (a turn running is working,
 * waiting for the board is idle, a failed or lost run needs you) and its name, job and pane title.
 */
export function workerView(worker, tasks, agentId = worker?.agentId) {
  const job = workerJob(tasks, agentId);
  const look = { name: `FACTORY · ${agentId}`, title: job?.title ?? null, working: job?.phrase ?? 'working', idle: job ? `waiting · ${job.phrase}` : 'waiting for work',
    agentToken: agentId, jobToken: job?.phrase ?? null };
  switch (worker?.state) {
    case 'starting': return { state: 'working', look: { ...look, working: 'starting' } };
    case 'running': return { state: 'working', look };
    case 'waiting': return { state: 'idle', look };
    case 'exited': return { state: 'idle', look: { ...look, title: look.title ?? 'finished', idle: clip(`finished · ${worker.reason ?? 'its run ended'}`) } };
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
 */
export async function followWorker({ database, agentId, env = process.env, out = process.stdout, intervalMs = 1000, signal, once = false, clock = Date.now, ...options } = {}) {
  database = resolve(database);
  const workers = new LocalWorkers(database);
  const pane = herdrPane(env);
  const reporter = pane ? paneReporter({ env, paneId: pane.paneId, clock, ...options }) : null;
  out.write(`FACTORY · ${agentId}: following this worker of ${database}\n`);
  let cursor = { offset: 0, rest: '' }, said;
  for (;;) {
    const worker = workers.get(agentId);
    const grown = grow(worker?.log, cursor); cursor = grown.cursor;
    for (const step of workerActivity(grown.lines)) out.write(`${time(clock())}  ${step}\n`);
    const status = describe(worker);
    if (status !== said) { out.write(`${time(clock())}  ── ${status}\n`); said = status; }
    const view = workerView(worker, readTasks(database), agentId);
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
 */
export function showWorkerInHerdr({ database, agentId, cwd, env = process.env, layoutFile, ...options }) {
  if (!herdrPane(env)) return Promise.resolve(null);
  database = resolve(database);
  return openAgentPane({ env, layoutFile: layoutFile ?? `${database}.workers/herdr.json`, group: 'team', groupLabel: 'FACTORY team', agentId, cwd,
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
  if (runtime?.failure) return { state: 'blocked', message: clip(runtime.failure.message ?? 'its last turn failed', 200), look };
  if (runtime?.turnStatus === 'inProgress') return { state: 'working', look };
  if (runtime?.turnStatus === 'failed') return { state: 'blocked', message: 'its last turn failed', look };
  if (!runtime) return { state: 'idle', look: { ...look, idle: 'starting' } };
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
    'workflow.wake.pending': 'woken up: the board has something new for it', 'supervisor.command': 'got a message from the supervisor',
    'agent.session_unavailable': 'its session is not available', 'continuation.failed': 'could not continue',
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

const fleetPlan = directory => { try { return JSON.parse(readFileSync(join(directory, 'fleet.json'), 'utf8')).plan ?? {}; } catch { return {}; } };
const fleetSnapshot = directory => { try { return JSON.parse(readFileSync(join(directory, 'observation.json'), 'utf8')).observation ?? null; } catch { return null; } };

/**
 * Runs in a herdr pane: shows every agent of a Docker or cloud fleet in herdr, one pane each, in one tab per machine.
 * It reads the fleet's private folder: `observation.json` (the latest status report) and `traces.jsonl` (what the agents
 * did), which `fleet.observe()` and `fleet.supervise()` keep up to date. Pass `observe` (a function returning a promise)
 * to have this follower call the fleet itself, when nothing else watches it. Each agent's pane shows its activity.
 */
export async function followFleet({ directory, env = process.env, out = process.stdout, intervalMs = 5000, signal, once = false, observe, clock = Date.now, ...options } = {}) {
  directory = resolve(directory);
  if (!herdrPane(env)) throw new Error('Run this inside a herdr pane: it opens one pane per fleet agent.');
  const plan = fleetPlan(directory);
  const logs = join(directory, 'herdr');
  mkdirSync(logs, { recursive: true, mode: 0o700 });
  const name = plan.app ?? plan.runId ?? 'fleet';
  out.write(`FACTORY fleet ${name}: one herdr pane per agent, one tab per machine. Stop with Ctrl+C or q.\n`);
  // Where the agents' activity was read up to, and each agent's last job shown, so a restarted follower writes nothing twice.
  const cursorFile = join(logs, 'cursor.json');
  const saved = (() => { try { return JSON.parse(readFileSync(cursorFile, 'utf8')); } catch { return {}; } })();
  const reporters = new Map(), jobs = new Map(Object.entries(saved.jobs ?? {}));
  let traceCursor = { offset: Number.isSafeInteger(saved.offset) ? saved.offset : 0, rest: '' }, warned = false, changed = false;
  const log = (agentId, line, at) => appendFileSync(join(logs, `${agentId}.log`), `${time(at)}  ${line}\n`, { mode: 0o600 });
  for (;;) {
    if (observe) { try { await observe(); } catch (error) { out.write(`${time(clock())}  could not reach the fleet: ${clip(error.message, 160)}\n`); } }
    const snapshot = fleetSnapshot(directory);
    if (!snapshot && !warned) { out.write('Waiting for the fleet\'s first status report (observation.json): something has to observe the fleet.\n'); warned = true; }
    for (const agent of snapshot?.agents ?? []) {
      if (!reporters.has(agent.id)) {
        const file = join(logs, `${agent.id}.log`);
        if (!existsSync(file)) log(agent.id, `FACTORY · ${agent.id} (${agent.role} on ${agent.machine}) in fleet ${name}`, clock());
        const paneId = await openAgentPane({ env, layoutFile: join(logs, 'layout.json'), group: agent.machine, groupLabel: `${name} · ${agent.machine}`, agentId: agent.id,
          argv: [process.execPath, FOLLOW_PROGRAM, 'tail', file], ...options });
        if (!paneId) continue;
        reporters.set(agent.id, paneReporter({ env, paneId, clock, ...options }));
        out.write(`${time(clock())}  ${agent.id} → pane ${paneId}\n`);
      }
      const view = fleetAgentView(agent, snapshot);
      if ((jobs.get(agent.id) ?? null) !== view.look.jobToken) { if (view.look.jobToken) log(agent.id, `job: ${view.look.jobToken}`, clock()); jobs.set(agent.id, view.look.jobToken); changed = true; }
      const reporter = reporters.get(agent.id);
      await reporter.state(view); await reporter.look(view.look);
    }
    const grown = grow(join(directory, 'traces.jsonl'), traceCursor); traceCursor = grown.cursor;
    for (const line of grown.lines) {
      let event; try { event = JSON.parse(line); } catch { continue; }
      const shown = event?.source && reporters.has(event.source) ? fleetActivity(event) : null;
      if (shown) log(event.source, shown, event.observed ?? clock());
    }
    if (grown.lines.length || changed) writeFileSync(cursorFile, JSON.stringify({ offset: traceCursor.offset - Buffer.byteLength(traceCursor.rest), jobs: Object.fromEntries(jobs) }), { mode: 0o600 });
    changed = false;
    if (once || signal?.aborted) break;
    await sleep(intervalMs, signal);
    if (signal?.aborted) break;
  }
  if (!once) for (const reporter of reporters.values()) await reporter.release();
}

/** Runs in a fleet agent's pane: prints the agent's activity file as it grows. */
export async function tailFile({ file, out = process.stdout, intervalMs = 500, signal, once = false } = {}) {
  let cursor = { offset: 0, rest: '' };
  for (;;) {
    const grown = grow(file, cursor); cursor = grown.cursor;
    for (const line of grown.lines) out.write(line + '\n');
    if (once || signal?.aborted) break;
    await sleep(intervalMs, signal);
    if (signal?.aborted) break;
  }
}
