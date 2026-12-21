import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { replaceFile } from '../cloud-lite/replace-file.mjs';
import { redact } from '../cloud-lite/protocol.mjs';
import { createIssueIntake } from '../issue-intake/intake.mjs';
import { fleetBoard } from '../issue-intake/adapters.mjs';
import { ACTIVE, DONE, RELEASED } from '../issue-intake/rules.mjs';
import { autoscalePolicy, decide } from '../pools/autoscale.mjs';

/**
 * flujo-factory/fleet-operator (flujo-app/FACTORY#145): one long-running process that owns a cloud-lite fleet.
 * Each round it looks after the machines (a machine that stopped on its own is started again, one that keeps
 * stopping is reported instead), reads the board, runs the issue intake and writes one status and a feed. Changes
 * (a rollout of a new bundle or reasoning effort, more or fewer machines) are requests: one call, done by the
 * operator safely and finished after a stop. FLEET_OPERATOR.md explains it in full.
 */
export const OPERATOR_DEFAULTS = Object.freeze({
  intervalMs: 60000, maxRestarts: 3, restartWindowMinutes: 60, retryMinutes: 5, maxAttempts: 3, drainMinutes: 120,
  timeoutMs: 300000, pollMs: 5000, feedLines: 5000, staleLockMinutes: 10, maxMachines: 100,
});
/** The most machines a resize may ask for (an operator's `maxMachines` can only lower it). */
export const RESIZE_MAX_MACHINES = 100;
/** Fly states of a machine that is down and can be started again. */
const DOWN = new Set(['stopped', 'failed', 'suspended', 'created']);
/** States of a machine that does not run: what a pause waits for before it says the machines are stopped. */
const OFF = new Set([...DOWN, 'missing', 'destroyed']);
/** Board statuses of a task nobody works on any more. A paused one stays on the board for good. */
const OFF_BOARD = new Set(['accepted', 'delivered', 'paused', 'cancelled']);
/** The locks the operators of this process hold, also those of a second copy of this module. */
const HELD_LOCKS = globalThis[Symbol.for('flujo-factory.fleet-operator.locks')] ??= new Set();
/** The plan settings a rollout may change on a running fleet (the rest needs a new run). */
const ROLLOUT_CHANGES = ['reasoningEffort', 'modelProvider'];
/** Every kind of request the operator takes (FLEET_OPERATOR.md). */
export const OPERATOR_REQUESTS = Object.freeze(['rollout', 'resize', 'clear', 'pause-intake', 'resume-intake', 'pause', 'resume',
  'set-goal', 'set-priority', 'cancel-task', 'retry-task']);
const REQUESTS = OPERATOR_REQUESTS;
/** A board task id as the intake names them (velita-12, velita-12-gold.a2, velita-5-item.r2; before FACTORY#168 velita-12-gold-a2). */
export const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/;
const LIMITS = Object.freeze({ by: 80, why: 300, goal: 4000, priority: 500, requests: 200 });
const plainText = (value, max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max && !/[\u0000-\u0008\u000b-\u001f\u007f]/.test(value);
const iso = at => new Date(at).toISOString();
const errorText = (error, secrets = []) => redact(String(error?.message ?? error), secrets).slice(0, 600);
const sleep = (ms, signal) => new Promise(done => {
  if (signal?.aborted) return done();
  const finish = () => { clearTimeout(timer); signal?.removeEventListener('abort', finish); done(); };
  const timer = setTimeout(finish, Math.max(0, ms)); signal?.addEventListener('abort', finish, { once: true });
});

function writeJson(file, value) {
  const temporary = `${file}.${randomBytes(6).toString('hex')}.next`;
  const fd = openSync(temporary, 'wx', 0o600);
  try { writeFileSync(fd, JSON.stringify(value, null, 2)); fsyncSync(fd); } finally { closeSync(fd); }
  replaceFile(temporary, file);
}
const readJson = (file, fallback = null) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return fallback; } };

/** The tasks on the board that still hold a team: not done, not paused, and no child of a paused task. */
function openBoardTasks(observation) {
  const tasks = observation?.workflows ?? [], byId = new Map(tasks.map(task => [task.taskId, task]));
  const off = task => Boolean(task) && (task.paused === true || OFF_BOARD.has(task.status));
  return tasks.filter(task => {
    const seen = new Set();
    for (let at = task; at && !seen.has(at); at = byId.get(at.parentTask)) { if (off(at)) return false; seen.add(at); }
    return true;
  });
}

function validateAutoscale(input) {
  if (input === null || input === undefined || input === false) return null;
  if (typeof input !== 'object' || Array.isArray(input)) throw new TypeError('autoscale must be an object with { maxMachines, minMachines?, tasksPerMachine?, targetFill?, scaleDownAfterS?, idlePauseAfterS? }.');
  const minMachines = input.minMachines ?? 1;
  const maxMachines = input.maxMachines;
  const tasksPerMachine = input.tasksPerMachine ?? 2;
  const targetFill = input.targetFill ?? 1;
  const scaleDownAfterS = input.scaleDownAfterS ?? 600;
  const idlePauseAfterS = input.idlePauseAfterS ?? 0;
  if (!Number.isSafeInteger(minMachines) || minMachines < 1) throw new TypeError('autoscale.minMachines must be a whole number of at least 1.');
  if (!Number.isSafeInteger(maxMachines) || maxMachines < minMachines) throw new TypeError('autoscale.maxMachines must be a whole number of at least minMachines.');
  if (!Number.isSafeInteger(idlePauseAfterS) || idlePauseAfterS < 0) throw new TypeError('autoscale.idlePauseAfterS must be a whole number of at least 0.');
  const policy = autoscalePolicy({
    seatsPerReplica: tasksPerMachine,
    targetFill,
    baseline: 0,
    burstMin: minMachines,
    burstMax: maxMachines,
    scaleDownAfterS,
  });
  return Object.freeze({ minMachines, maxMachines, tasksPerMachine, targetFill, scaleDownAfterS, idlePauseAfterS, policy });
}

/** The operator's folder inside a fleet folder: its state, status, feed, lock and the requests waiting for it. */
export const operatorDirectory = fleetDirectory => join(fleetDirectory, 'operator');

/** Checks a request before it is filed, so a mistake is refused at once and not in the running operator. */
export function validateOperatorRequest(request) {
  if (!request || typeof request !== 'object' || !REQUESTS.includes(request.kind)) throw new TypeError(`A request is one of: ${REQUESTS.join(', ')}.`);
  if (request.kind === 'rollout') {
    const changes = request.changes ?? {};
    if (typeof changes !== 'object' || Array.isArray(changes)) throw new TypeError('A rollout\'s changes are plan settings: { reasoningEffort, modelProvider }.');
    const others = Object.keys(changes).filter(name => !ROLLOUT_CHANGES.includes(name));
    if (others.length) throw new TypeError(`A rollout changes only the bundle, ${ROLLOUT_CHANGES.join(' and ')}; ${others.join(', ')} needs a new run (machines: use resize).`);
    if (request.bundlePath !== undefined && (!isAbsolute(request.bundlePath) || !existsSync(request.bundlePath))) throw new TypeError('A rollout\'s bundlePath is the absolute path of an existing SDK tarball.');
    if (request.bundlePath === undefined && !Object.keys(changes).length) throw new TypeError('Name what to roll out: a new bundlePath, a reasoningEffort or a modelProvider.');
  }
  if (request.kind === 'resize' && (!Number.isSafeInteger(request.machines) || request.machines < 1 || request.machines > RESIZE_MAX_MACHINES)) throw new TypeError(`A resize names how many machines should work: a whole number of at least 1 (m0 always stays) and at most ${RESIZE_MAX_MACHINES}.`);
  if (request.kind === 'clear' && (typeof request.machine !== 'string' || !/^m\d+$/.test(request.machine))) throw new TypeError('Name the machine to clear, for example m3.');
  if (request.by !== undefined && request.by !== null && (!plainText(request.by, LIMITS.by) || /[\n\r\t]/.test(request.by))) throw new TypeError(`by names who sent the request: one line of 1 to ${LIMITS.by} characters.`);
  if (request.kind === 'pause' && !plainText(request.why, LIMITS.why)) throw new TypeError(`A pause says why, in 1 to ${LIMITS.why} characters (shown while the fleet is paused).`);
  if (request.kind === 'set-goal' && !plainText(request.text, LIMITS.goal)) throw new TypeError(`A goal is text of 1 to ${LIMITS.goal} characters.`);
  if (request.kind === 'set-priority') {
    const issues = request.issues;
    if (!Array.isArray(issues) || issues.length > LIMITS.priority || issues.some(n => !Number.isSafeInteger(n) || n < 1) || new Set(issues).size !== issues.length) {
      throw new TypeError(`A priority is a list of up to ${LIMITS.priority} different issue numbers, first first ([] clears it).`);
    }
  }
  if (['cancel-task', 'retry-task'].includes(request.kind) && (typeof request.taskId !== 'string' || !TASK_ID.test(request.taskId))) throw new TypeError('Name the board task, for example velita-412 or velita-412.a2.');
  if (request.kind === 'retry-task' && request.freshTeam !== undefined && typeof request.freshTeam !== 'boolean') throw new TypeError('freshTeam is true or false.');
  return request;
}

/** When this process filed its last request (see requestFleetOperator). */
let lastFiledMs = 0;
/**
 * File a request for the operator that runs a fleet, from any process on this computer (a conductor, the CLI, a
 * person). The running operator takes it in its next round. Returns the request's id.
 */
export function requestFleetOperator(fleetDirectory, request) {
  validateOperatorRequest(request);
  const directory = join(operatorDirectory(fleetDirectory), 'requests');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const id = request.id ?? `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
  if (!/^[a-z0-9-]{3,64}$/.test(id)) throw new TypeError('A request id is 3 to 64 lower-case letters, digits or dashes.');
  // The operator takes requests by this time, so two filed within one millisecond get two different ones.
  lastFiledMs = Math.max(Date.now(), lastFiledMs + 1);
  writeJson(join(directory, `${id}.json`), { ...request, id, requestedAt: new Date(lastFiledMs).toISOString() });
  return id;
}

/** The operator's latest status (status.json), or null before its first round. */
export const readFleetOperatorStatus = fleetDirectory => readJson(join(operatorDirectory(fleetDirectory), 'status.json'));

/**
 * Where one request stands: `waiting` (filed, not yet taken), `queued` / `running` / `retry` (a job or an action in
 * progress), `done`, `failed` or `refused`, with a plain `text`; null for an id the operator never saw (or forgot:
 * it keeps the last 200).
 */
export function readFleetOperatorRequest(fleetDirectory, id) {
  if (typeof id !== 'string' || !/^[a-z0-9-]{3,64}$/.test(id)) return null;
  const directory = operatorDirectory(fleetDirectory);
  const filed = readJson(join(directory, 'requests', `${id}.json`));
  if (filed) return { id, kind: filed.kind ?? null, by: filed.by ?? null, requestedAt: filed.requestedAt ?? null, status: 'waiting', text: 'Filed; the operator takes it in its next round.' };
  const record = readJson(join(directory, 'state.json'), {})?.requests?.find(entry => entry.id === id);
  return record ? { ...record } : null;
}

export function createFleetOperator(options) { return new FleetOperator(options); }

export class FleetOperator {
  /**
   * @param fleet a FactoryCloudLiteFleet (or a fleet with the same calls) whose machines this operator owns.
   * @param keys () => ({ providerKey, deployKey | githubToken, mcpSecrets, evidenceTokens }), read when a rollout or
   *   grow needs them; they are never written to the operator's files.
   * @param bundlePath the SDK bundle the fleet runs (absolute); a rollout with a new one makes that the fleet's bundle.
   * @param intake an IssueIntake, or its options without `board` (the operator gives it the fleet's board).
   * @param planFile optional: the app's copy of the plan, rewritten after a rollout or resize so deploy() still matches.
   */
  constructor({ fleet, keys = () => ({}), bundlePath, intake = null, planFile = null, autoscale = null, gpuPool = null, log = () => {}, now = () => Date.now(), ...settings } = {}) {
    if (!fleet?.directory || typeof fleet.machineStates !== 'function') throw new TypeError('A fleet operator needs a cloud-lite fleet (with its private folder).');
    if (bundlePath !== undefined && !isAbsolute(bundlePath)) throw new TypeError('bundlePath is the absolute path of the SDK tarball the fleet runs.');
    if (gpuPool !== null && (typeof gpuPool !== 'object' || typeof gpuPool.status !== 'function')) throw new TypeError('gpuPool must be a GpuPoolOperator (with status() and optional tick()).');
    this.autoscale = validateAutoscale(autoscale);
    this.gpuPool = gpuPool;
    this.cfg = { ...OPERATOR_DEFAULTS, ...settings };
    for (const name of ['intervalMs', 'maxRestarts', 'restartWindowMinutes', 'retryMinutes', 'maxAttempts', 'drainMinutes', 'timeoutMs', 'pollMs', 'feedLines', 'staleLockMinutes']) {
      if (!Number.isFinite(this.cfg[name]) || this.cfg[name] < 0) throw new TypeError(`${name} must be a number of at least 0.`);
    }
    if (!Number.isSafeInteger(this.cfg.maxMachines) || this.cfg.maxMachines < 1 || this.cfg.maxMachines > RESIZE_MAX_MACHINES) throw new TypeError(`maxMachines must be a whole number from 1 to ${RESIZE_MAX_MACHINES}.`);
    if (this.autoscale && this.autoscale.maxMachines > this.cfg.maxMachines) throw new TypeError(`autoscale.maxMachines must be at most maxMachines (${this.cfg.maxMachines}).`);
    Object.assign(this, { fleet, keys, planFile, logger: log, clock: now });
    this.directory = operatorDirectory(fleet.directory);
    mkdirSync(join(this.directory, 'requests'), { recursive: true, mode: 0o700 });
    this.paths = { state: join(this.directory, 'state.json'), status: join(this.directory, 'status.json'), feed: join(this.directory, 'feed.jsonl'), lock: join(this.directory, 'lock') };
    this.state = { schemaVersion: 1, bundlePath: bundlePath ?? null, machines: {}, jobs: [], history: [], intakePaused: false,
      paused: null, resume: null, goal: null, priority: [], requests: [], taskActions: [], autoscale: {}, autoscaleIdleSince: null, ...readJson(this.paths.state, {}) };
    if (bundlePath && !this.state.bundlePath) this.state.bundlePath = bundlePath;
    // A job that was running when the process ended is finished by calling the same fleet call again.
    for (const job of this.state.jobs) if (job.status === 'running') job.status = 'pending';
    this.#restartAutoscaleClocks(); // nobody watched the fleet while no operator ran
    this.secrets = [];
    this.inFlight = null; this.m0Away = false; this.running = null; this.ticks = 0; this.locked = false; this.problems = [];
    // Aborted when the operator stops: a running job ends at its next step (see run()).
    this.halting = new AbortController();
    this.intake = intake && typeof intake.tick !== 'function' ? createIssueIntake({ board: fleetBoard(fleet), ...intake }) : intake;
    // The intake hands work only to teams whose machines are not parked.
    if (this.intake) {
      const teams = this.intake.teamsOf;
      this.intake.teamsOf = observation => teams.call(this.intake, observation).filter(team => !this.#parked(`m${team.id}`));
      // The priority set through the operator (set-priority) goes first; the app's own order decides the rest.
      if (typeof this.intake.order === 'function') {
        const order = this.intake.order;
        this.intake.order = queue => this.#prioritise(order.call(this.intake, queue));
      }
    }
    const previous = fleet.onEvent ?? (() => {});
    fleet.onEvent = event => { previous(event); this.#fleetEvent(event); };
  }

  /* ---------------- files ---------------- */
  #save() { writeJson(this.paths.state, this.state); }
  /** One line in the feed (feed.jsonl) that herdr and apps follow: what happened, in plain words. */
  note(type, text, body = {}) {
    const at = iso(this.clock());
    appendFileSync(this.paths.feed, JSON.stringify({ at, type, text, ...body }) + '\n', { mode: 0o600 });
    this.logger(`${at.slice(11, 19)}  ${text}`);
    if (this.cfg.feedLines && statSync(this.paths.feed).size > this.cfg.feedLines * 400) {
      const lines = readFileSync(this.paths.feed, 'utf8').split('\n').filter(Boolean);
      if (lines.length > this.cfg.feedLines) writeFileSync(this.paths.feed, lines.slice(-Math.ceil(this.cfg.feedLines / 2)).join('\n') + '\n', { mode: 0o600 });
    }
  }
  /** One process owns a fleet: two operators (or a second conductor) would restart and assign twice. */
  acquire() {
    if (this.locked) return;
    const mine = { pid: process.pid, host: hostname(), startedAt: iso(this.clock()) };
    for (let attempt = 0; attempt < 2; attempt++) {
      try { writeFileSync(this.paths.lock, JSON.stringify(mine), { mode: 0o600, flag: 'wx' }); HELD_LOCKS.add(resolve(this.paths.lock)); this.locked = true; this.lockedAt = mine.startedAt; return; }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      const held = readJson(this.paths.lock, {});
      const alive = held.host === mine.host && held.pid === process.pid ? this.#lockOfThisProcess() : held.host === mine.host ? (() => { try { process.kill(held.pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } })()
        : this.clock() - statSync(this.paths.lock).mtimeMs < this.cfg.staleLockMinutes * 60000;
      if (alive) throw new Error(`Another fleet operator runs this fleet (process ${held.pid} on ${held.host}, since ${held.startedAt}); file a request for it instead (requestFleetOperator).`);
      rmSync(this.paths.lock, { force: true });
      this.note('operator.lock_taken_over', `The lock of an operator that is gone (process ${held.pid} on ${held.host}) was taken over.`);
    }
    throw new Error('Could not take the fleet operator lock.');
  }
  /**
   * A lock with this process's own id: another operator in this process holds it, or an operator that is gone had the
   * same id (a container that starts again gives its program the same one each time). Only a lock that nobody here
   * holds and that was last written before this process started is the second kind.
   */
  #lockOfThisProcess() {
    return HELD_LOCKS.has(resolve(this.paths.lock)) || statSync(this.paths.lock).mtimeMs >= Date.now() - process.uptime() * 1000;
  }
  release() {
    if (!this.locked) return;
    const held = readJson(this.paths.lock, {});
    if (held.pid === process.pid && held.host === hostname()) rmSync(this.paths.lock, { force: true });
    HELD_LOCKS.delete(resolve(this.paths.lock));
    this.locked = false;
  }

  /* ---------------- requests ---------------- */
  /** Take the requests filed for this operator, oldest first. A request that does not make sense is noted and dropped. */
  #takeRequests() {
    const folder = join(this.directory, 'requests');
    // By the time they were filed: the names are ids a caller may choose, so their order says nothing.
    const filed = readdirSync(folder).filter(name => name.endsWith('.json')).sort().map(name => ({ name, request: readJson(join(folder, name)) }));
    const at = ({ request }) => Date.parse(request?.requestedAt) || 0;
    for (const { name, request } of filed.sort((a, b) => at(a) - at(b))) {
      const id = typeof request?.id === 'string' ? request.id : name.replace(/\.json$/, '');
      try { this.#accept(validateOperatorRequest(request ?? {})); }
      catch (error) {
        this.#record({ id, kind: request?.kind, by: request?.by, requestedAt: request?.requestedAt }, 'refused', errorText(error));
        this.note('operator.request_refused', `Request ${name} refused: ${errorText(error)}`, { request: id, by: request?.by ?? null });
      }
    }
    // The files go only once the state that records them is saved: a process that ends in between takes them again (each
    // id once: #accept skips a request it already took).
    this.#save();
    for (const { name } of filed) rmSync(join(folder, name), { force: true });
  }
  /** Remember where a request stands, for readFleetOperatorRequest (the last 200). */
  #record(request, status, text) {
    const list = this.state.requests ??= [];
    let entry = list.find(value => value.id === request.id);
    if (!entry) {
      entry = { id: request.id, kind: typeof request.kind === 'string' ? request.kind.slice(0, 40) : null, by: typeof request.by === 'string' ? request.by.slice(0, LIMITS.by) : null, requestedAt: request.requestedAt ?? null };
      list.unshift(entry);
    }
    Object.assign(entry, { status, text: String(text ?? '').slice(0, 600), at: iso(this.clock()) });
    this.state.requests = list.slice(0, LIMITS.requests);
    return entry;
  }
  #accept(request) {
    const at = iso(this.clock()), by = request.by ?? null, who = by ? ` (${by})` : '', tag = { request: request.id, by };
    if (this.state.requests?.some(entry => entry.id === request.id && entry.status !== 'waiting')) return; // filed twice
    if (request.kind === 'clear') {
      const record = this.#machine(request.machine);
      record.failing = null; record.restarts = []; record.start = null;
      this.note('operator.machine_cleared', `${request.machine} is looked after again${who}: it is started when it stops.`, { machine: request.machine, ...tag });
      this.#record(request, 'done', `${request.machine} is looked after again.`);
      return;
    }
    if (request.kind === 'pause-intake' || request.kind === 'resume-intake') {
      this.state.intakePaused = request.kind === 'pause-intake';
      this.note(`operator.intake_${this.state.intakePaused ? 'paused' : 'resumed'}`, this.state.intakePaused ? `Intake paused on request${who}: no new work is taken in.` : `Intake resumed${who}.`, tag);
      this.#record(request, 'done', this.state.intakePaused ? 'Intake paused: no new work is taken in.' : 'Intake resumed.');
      return;
    }
    if (request.kind === 'pause') {
      const before = this.state.paused, why = request.why.trim();
      if (before?.request && before.request !== request.id && !before.stopped) this.#record({ id: before.request }, 'done', `Replaced by pause request ${request.id}.`);
      // A new pause asks the provider again which machines run: one before it may have said stopped, and a resume that
      // started only some of them since leaves those running.
      this.state.paused = { since: before?.since ?? at, why, by, request: request.id, stopped: false, stoppedAt: null, tries: before?.tries ?? 0 };
      this.#restartAutoscaleClocks();
      if (this.state.resume) { this.#record({ id: this.state.resume.request }, 'refused', `The fleet was paused again by request ${request.id} before it was resumed.`); this.state.resume = null; }
      this.note('operator.paused', before ? `Pause reason changed${who}: ${why}` : `Fleet paused${who}: ${why}. Its machines stop${this.running ? ' once the running job ends' : ''}; requests are still taken.`, { why, ...tag });
      this.#record(request, 'running', 'Stopping the machines.');
      return;
    }
    if (request.kind === 'resume') {
      if (!this.state.paused) { this.#record(request, 'done', 'The fleet was not paused.'); return; }
      this.state.resume = { request: request.id, by, requestedAt: request.requestedAt ?? at, tries: 0 };
      this.note('operator.resume_requested', `Resume requested${who}: the machines start in this round.`, tag);
      this.#record(request, 'running', 'Starting the machines.');
      return;
    }
    if (request.kind === 'set-goal') {
      const text = request.text.trim();
      this.state.goal = { text, setAt: at, by, request: request.id, told: [] };
      this.note('operator.goal_set', `New goal${who}: ${text.slice(0, 200)}${text.length > 200 ? '…' : ''}`, tag);
      this.#record(request, 'done', 'Goal set. Each team lead is told the next time the board can be reached.');
      return;
    }
    if (request.kind === 'set-priority') {
      this.state.priority = [...request.issues];
      const list = request.issues.map(n => `#${n}`).join(', ');
      this.note('operator.priority_set', request.issues.length ? `New priority${who}: ${list.slice(0, 300)} first.` : `Priority cleared${who}: the app's own order decides.`, { issues: request.issues, ...tag });
      this.#record(request, 'done', request.issues.length ? `The intake hands out ${list.slice(0, 300)} first.` : 'Priority cleared.');
      return;
    }
    if (request.kind === 'cancel-task' || request.kind === 'retry-task') {
      if (!this.intake?.cancelTask) { this.#record(request, 'refused', 'This operator runs no issue intake, so it has no tasks of its own to change.'); this.note('operator.request_refused', `Request ${request.id} refused: no issue intake.`, tag); return; }
      this.state.taskActions = [...(this.state.taskActions ?? []), { id: request.id, kind: request.kind, taskId: request.taskId, freshTeam: request.freshTeam === true, by }];
      this.#record(request, 'queued', 'The intake carries it out in this round.');
      return;
    }
    if (this.state.jobs.some(job => job.id === request.id) || this.state.history.some(job => job.id === request.id)) return;
    if (request.kind === 'resize' && request.machines > this.cfg.maxMachines) {
      this.#record(request, 'refused', `This operator runs at most ${this.cfg.maxMachines} machines (maxMachines).`);
      this.note('operator.request_refused', `Request ${request.id} refused: a resize to ${request.machines} machines is over this operator's limit of ${this.cfg.maxMachines}.`, tag);
      return;
    }
    const job = { id: request.id, kind: request.kind, by, requestedAt: request.requestedAt ?? at, status: 'pending', attempts: 0 };
    if (request.kind === 'rollout') Object.assign(job, { bundlePath: request.bundlePath ?? null, changes: request.changes ?? {} });
    else job.machines = request.machines;
    this.state.jobs.push(job);
    const later = this.state.paused ? ' It runs once the fleet is resumed.' : this.running || this.state.jobs.length > 1 ? ' It runs after the jobs before it.' : '';
    this.note('operator.job_queued', `${describe(job)}${who}: queued.${later}`, { job: job.id, ...tag });
    this.#record(request, 'queued', `Queued.${later}`);
  }
  #request(request) {
    const id = requestFleetOperator(this.fleet.directory, request);
    if (!this.locked) return { id, queued: true };
    this.#takeRequests();
    if (!['rollout', 'resize'].includes(request.kind)) {
      const entry = this.state.requests.find(value => value.id === id), status = entry?.status ?? 'done';
      return { id, kind: request.kind, status, ...(status !== 'done' ? { text: entry.text } : {}) };
    }
    return this.#waitFor(id);
  }
  async #waitFor(id) {
    for (;;) {
      const ended = this.state.history.find(job => job.id === id);
      if (ended) return ended;
      const job = this.state.jobs.find(value => value.id === id);
      if (!job) return { id, status: 'refused' };
      if (this.state.paused && !this.running) return { ...job, waiting: 'The fleet is paused; the job runs once it is resumed.' };
      const driving = this.#drive();
      if (driving) await driving;
      else await sleep(Math.max(1, Date.parse(job.nextAt ?? 0) - this.clock()));
    }
  }
  /**
   * Roll a new SDK bundle and/or plan settings (reasoningEffort, modelProvider) through every machine: workers one at
   * a time, m0 last, each proved to run with the new settings before the next. Resolves with the finished job when
   * this operator runs the fleet; from another process it files the request and resolves with `{ id, queued: true }`.
   */
  rollout({ bundlePath, id, ...changes } = {}) { return this.#request({ kind: 'rollout', id, bundlePath, changes }); }
  /** The running job's promise (it never rejects; the job records how it ended), or null when none runs. */
  settle() { return this.running ?? null; }
  /** Set how many machines work: more grows the fleet (parked machines start first), fewer parks the highest ones. */
  resize({ machines, id } = {}) { return this.#request({ kind: 'resize', id, machines }); }
  /** A machine reported as failing is looked after again (started when it stops). */
  clear(machine) { return this.#request({ kind: 'clear', machine }); }
  /** Pause the whole fleet: its machines stop (after a running job), requests and light rounds go on. */
  pause({ why, by } = {}) { return this.#request({ kind: 'pause', why, by }); }
  /** Start the machines of a paused fleet again. */
  resume({ by } = {}) { return this.#request({ kind: 'resume', by }); }
  /** The fleet's goal from now on; every team lead is told when the board can be reached. */
  setGoal({ text, by } = {}) { return this.#request({ kind: 'set-goal', text, by }); }
  /** The issues the intake hands out first, in this order ([] clears it). */
  setPriority({ issues, by } = {}) { return this.#request({ kind: 'set-priority', issues, by }); }

  /* ---------------- pause and resume ---------------- */
  /** A paused fleet stops its machines once no job runs; a resume starts them again. Both are tried again each round. */
  async #pauseRound() {
    const paused = this.state.paused, resume = this.state.resume, at = iso(this.clock());
    if (!paused || this.running) return;
    const retired = this.fleet.state?.status === 'retired' || this.fleet.state?.shutdownIntent;
    if (resume) {
      resume.tries = (resume.tries ?? 0) + 1;
      try {
        const parkedIds = (this.fleet.state?.machines ?? [])
          .filter(machine => this.state.machines[shortName(machine.name)]?.parked)
          .map(machine => machine.id);
        // Also after a stop that failed half way: some machines are down, and the fleet stays closed until start().
        if (!retired && (paused.stopped || paused.tries > 0 || this.fleet.state?.status === 'stopped')) {
          await this.fleet.start({ attempt: `resume-${resume.request.slice(-40)}-${resume.tries}`, exclude: parkedIds });
        }
        // A pause filed while the machines were starting stands: the machines stop again in the next round.
        if (this.state.resume !== resume || this.state.paused !== paused) {
          this.note('operator.resume_overtaken', 'A pause came in while the machines were starting: they stop again.', { request: resume.request });
          return this.#save();
        }
        // Parked machines were left stopped; clear restart counts on all machines.
        for (const record of Object.values(this.state.machines)) {
          record.restarts = []; record.start = null;
          if (record.parked) record.parked = { ...record.parked, draining: false };
        }
        this.state.paused = null; this.state.resume = null;
        this.#restartAutoscaleClocks();
        if (paused.request && !paused.stopped) this.#record({ id: paused.request }, 'done', `Resumed by request ${resume.request} before the machines stopped.`);
        this.#record({ id: resume.request }, 'done', retired ? 'The fleet is retired; it is no longer paused but its machines stay off.' : 'The machines are started again.');
        this.note('operator.resumed', `Fleet resumed${resume.by ? ` (${resume.by})` : ''} after a pause since ${paused.since}: its machines start, the intake goes on.`, { request: resume.request, by: resume.by ?? null });
      } catch (error) {
        const text = errorText(error, this.secrets);
        if (this.state.resume !== resume) return this.#save(); // a new pause replaced this resume meanwhile
        this.#problem(`The machines could not be started again: ${text}`);
        this.#record({ id: resume.request }, 'running', `Starting the machines failed (try ${resume.tries}); tried again next round: ${text}`);
        this.note('operator.resume_failed', `The machines could not be started again (try ${resume.tries}); the next round tries again: ${text}`, { request: resume.request });
      }
      return this.#save();
    }
    if (paused.stopped) return;
    paused.tries = (paused.tries ?? 0) + 1;
    try {
      if (!retired) {
        // The provider, not the fleet's journal, says which machines run: after a resume that started only some of
        // them, the journal still says stopped. Stopped is recorded only once the provider shows none running.
        const running = machines => machines.filter(machine => !OFF.has(machine.state));
        if (this.fleet.state?.status !== 'stopped' || running(await this.fleet.machineStates()).length) {
          await this.fleet.stop({ cycle: `pause-${(paused.request ?? 'app').slice(-40)}-${paused.tries}` });
          const left = running(await this.fleet.machineStates());
          if (left.length) throw new Error(`${left.map(machine => `${shortName(machine.name)} (${machine.state})`).join(', ')} still ${left.length > 1 ? 'run' : 'runs'} at the provider.`);
        }
      }
      if (this.state.paused !== paused) return this.#save(); // a new pause came in meanwhile: it asks the provider again
      Object.assign(paused, { stopped: true, stoppedAt: at });
      if (paused.request) this.#record({ id: paused.request }, 'done', 'The fleet is paused; its machines are stopped.');
      this.note('operator.machines_stopped', `Fleet paused: every machine is stopped. Volumes, sessions and the board stay; requests are still taken.`, { request: paused.request ?? null });
    } catch (error) {
      const text = errorText(error, this.secrets);
      this.#problem(`The machines could not be stopped for the pause: ${text}`);
      if (paused.request) this.#record({ id: paused.request }, 'running', `Stopping the machines failed (try ${paused.tries}); tried again next round: ${text}`);
      this.note('operator.pause_failed', `The machines could not be stopped for the pause (try ${paused.tries}); the next round tries again: ${text}`, { request: paused.request ?? null });
    }
    this.#save();
  }

  /* ---------------- goal, priority and task actions ---------------- */
  #prioritise(queue) {
    const list = this.state.priority ?? [];
    if (!list.length || !Array.isArray(queue)) return queue;
    const rank = piece => { const index = list.indexOf(piece.issue); return index < 0 ? Infinity : index; };
    return queue.map((piece, index) => ({ piece, index })).sort((a, b) => (rank(a.piece) - rank(b.piece)) || a.index - b.index).map(entry => entry.piece);
  }
  /** Tell each team lead on the board the goal set through the operator, once per goal. */
  async #tellGoal(observation) {
    const goal = this.state.goal;
    if (!goal || typeof this.fleet.command !== 'function') return;
    const leads = (observation?.agents ?? []).map(agent => agent.id).filter(id => /^m\d+-a0$/.test(id ?? '') && !goal.told.includes(id) && !this.#parked(id.split('-')[0]));
    const told = [];
    for (const lead of leads) {
      try {
        await this.fleet.command(lead, { id: `goal-${goal.request}-${lead}`, action: 'message',
          message: `The fleet's goal changed${goal.by ? ` (set by ${goal.by})` : ''}. From now on, plan your team's work toward it:\n\n${goal.text}` });
        goal.told.push(lead); told.push(lead);
      } catch (error) { this.#problem(`Could not tell ${lead} the new goal: ${errorText(error, this.secrets)}`); break; }
    }
    if (told.length) { this.note('operator.goal_told', `The new goal reached ${told.join(', ')}.`, { request: goal.request }); this.#save(); }
  }
  /** cancel-task and retry-task, carried out by the intake between its rounds. */
  async #taskActions() {
    if (!this.intake || !this.state.taskActions?.length || this.intake.busy) return;
    const waiting = new Set();
    for (const action of [...this.state.taskActions]) {
      if (waiting.has(action.taskId)) continue; // an earlier action on the same task comes first
      const tag = { request: action.id, by: action.by ?? null, taskId: action.taskId };
      try {
        const text = action.kind === 'cancel-task' ? await this.intake.cancelTask(action.taskId, { by: action.by })
          : await this.intake.retryTask(action.taskId, { freshTeam: action.freshTeam, by: action.by });
        this.#record(action, 'done', text);
        this.note(action.kind === 'cancel-task' ? 'operator.task_cancelled' : 'operator.task_retried', text, tag);
      } catch (error) {
        if (error?.busy) { waiting.add(action.taskId); this.#record(action, 'queued', `Not done yet, tried again in the next round: ${errorText(error, this.secrets)}`); continue; }
        this.#record(action, 'refused', errorText(error, this.secrets));
        this.note('operator.request_refused', `Request ${action.id} refused: ${errorText(error, this.secrets)}`, tag);
      }
      this.state.taskActions = this.state.taskActions.filter(value => value !== action);
    }
    this.#save();
  }

  /* ---------------- machines ---------------- */
  #machine(name) { return (this.state.machines[name] ??= { restarts: [], failing: null, parked: null }); }
  #parked(name) { return Boolean(this.state.machines[name]?.parked); }
  /** A machine the running job is changing right now, or will change: the job, not the health check, looks after it. */
  #heldByJob(machine) {
    const job = this.current;
    if (!job) return false;
    if (machine.id === this.inFlight) return true;
    if (job.kind === 'rollout') {
      const update = this.fleet.state?.planUpdate;
      return !(update && !update.completedAt && update.done?.[machine.id]);
    }
    const grow = this.fleet.state?.grow;
    return machine.index === 0 || (grow && !grow.completedAt && machine.index >= grow.from && !grow.done?.[machine.id]);
  }
  #fleetEvent(event) {
    const body = event?.body ?? {}, m0 = this.fleet.state?.machines?.[0]?.id;
    if (event.type === 'plan.machine_updated') {
      this.inFlight = body.machineId;
      if (body.machineId === m0 && !this.m0Away) { this.m0Away = true; this.note('operator.intake_paused', 'm0 restarts with the new settings: intake waits until it is back.'); }
    }
    if (event.type === 'plan.machine_confirmed') {
      if (body.machineId === this.inFlight) this.inFlight = null;
      if (body.machineId === m0) this.#m0Back();
      const name = this.fleet.state?.machines?.find(machine => machine.id === body.machineId)?.name ?? body.machineId;
      this.note('operator.machine_confirmed', `${shortName(name)} runs with the new settings${body.reasoningEffort ? ` (reasoning effort ${body.reasoningEffort})` : ''}.`, { machineId: body.machineId });
    }
    if (event.type === 'plan.machine_settings_old') this.note('operator.machine_settings_old', `A machine started with older settings; it is updated again (try ${body.attempt}).`, { machineId: body.machineId });
  }
  #m0Back() { if (this.m0Away) { this.m0Away = false; this.note('operator.intake_resumed', 'm0 is back: intake goes on.'); } }

  /** Start machines that stopped on their own; report one that keeps stopping; drain and stop parked machines. */
  async #health(machines) {
    const fleetState = this.fleet.state;
    if (['stopped', 'retired'].includes(fleetState?.status) || fleetState?.shutdownIntent || this.state.paused) return;
    const now = this.clock(), window = this.cfg.restartWindowMinutes * 60000;
    for (const machine of machines) {
      const name = shortName(machine.name), record = this.#machine(name);
      record.restarts = record.restarts.filter(at => now - Date.parse(at) < window);
      if (record.parked) { await this.#drain(machine, record); continue; }
      if (machine.state === 'missing') { this.#problem(`${name} is missing at the provider (not in its machine list).`); continue; }
      if (!DOWN.has(machine.state) || this.#heldByJob(machine)) continue;
      if (record.failing) continue;
      const exit = machine.lastExit ? `; last exit code ${machine.lastExit.code ?? 'unknown'}${machine.lastExit.oom ? ', out of memory' : ''}` : '';
      if (record.restarts.length >= this.cfg.maxRestarts) {
        record.failing = { since: iso(now), reason: `stopped ${record.restarts.length + 1} times within ${this.cfg.restartWindowMinutes} minutes${exit}` };
        this.note('operator.machine_failing', `${name} keeps stopping (${record.failing.reason}). It is left stopped: look at it (/data/factory/bootstrap.log), then clear it.`, { machine: name, lastExit: machine.lastExit });
        continue;
      }
      if (record.start && now < Date.parse(record.start.retryAt)) { this.#problem(startProblem(name, record.start)); continue; }
      try {
        const started = await this.fleet.startMachine(machine.id);
        // Only a start that worked counts as a restart: a provider that refuses says nothing about the machine.
        record.restarts.push(iso(now)); record.start = null;
        this.note('operator.machine_restarted', `${name} had stopped (${machine.state}${exit}); started again (${record.restarts.length} of ${this.cfg.maxRestarts} in ${this.cfg.restartWindowMinutes} minutes).`, { machine: name, state: started.state, lastExit: machine.lastExit });
      } catch (error) {
        // Asked again after 1, 2, 4 ... minutes, at most retryMinutes apart, for as long as it takes.
        const tries = (record.start?.tries ?? 0) + 1, minutes = Math.min(this.cfg.retryMinutes, 2 ** Math.min(tries - 1, 10));
        record.start = { tries, retryAt: iso(now + minutes * 60000), error: errorText(error, this.secrets) };
        this.#problem(startProblem(name, record.start));
        this.note('operator.machine_restart_failed', `${name} could not be started (try ${tries}): ${record.start.error}`, { machine: name });
      }
    }
    this.#save();
  }
  /** A parked machine stops once its team has no work left with the intake or on the board, or after drainMinutes. */
  async #drain(machine, record) {
    if (!record.parked.draining) {
      if (DOWN.has(machine.state) || machine.state === 'missing') return;
      // A parked machine found running (e.g. started by hand outside the operator) drains and stops again.
      record.parked = { ...record.parked, since: iso(this.clock()), draining: true };
      this.note('operator.machine_parked_running', `${shortName(machine.name)} is parked but was running (${machine.state}); draining and stopping it again.`, { machine: shortName(machine.name), state: machine.state });
    }
    const team = machine.index;
    const pieces = Object.values(this.intake?.records ?? {}).filter(task => task.team === team && ACTIVE.includes(task.status)).map(task => task.taskId);
    const busy = new Set([...pieces, ...this.#boardTasksOf(shortName(machine.name)).map(task => task.taskId)]).size;
    const waited = this.clock() - Date.parse(record.parked.since) >= this.cfg.drainMinutes * 60000;
    // Before the board was read once, nobody knows whether the team is at work.
    if ((busy || !this.lastObservation) && !waited) return;
    // Autoscale parks to save; it never stops a team at work that nobody else can take over from.
    if (record.parked.by === 'autoscale' && this.#tasksNobodyTakes(shortName(machine.name)).length) return;
    const parked = record.parked;
    try {
      if (!DOWN.has(machine.state)) await this.fleet.stopMachine(machine.id);
      if (record.parked !== parked) return; // unparked (by a resize) while it was being stopped: that stands
      record.parked = { ...record.parked, draining: false, stoppedAt: iso(this.clock()) };
      this.note('operator.machine_parked', `${shortName(machine.name)} is parked${busy ? ` after ${this.cfg.drainMinutes} minutes with ${busy} piece(s) still open` : ': its team has no work left'}; its volume and sessions stay.`, { machine: shortName(machine.name) });
    } catch (error) { this.note('operator.machine_park_failed', `${shortName(machine.name)} could not be stopped: ${errorText(error, this.secrets)}`); }
  }
  /** The open board tasks of one machine's agents, as the board was last read. */
  #boardTasksOf(name) {
    const its = id => typeof id === 'string' && id.startsWith(`${name}-`);
    return openBoardTasks(this.lastObservation?.observation).filter(task => its(task.lease?.owner) || its(task.assignee));
  }
  /** Those of them that belong to no piece of the intake, which could hand it to another team. */
  #tasksNobodyTakes(name) {
    const parents = new Map((this.lastObservation?.observation?.workflows ?? []).map(task => [task.taskId, task.parentTask]));
    const piece = (id, steps = 20) => Boolean(id && steps) && (Boolean(this.intake?.pieceOf?.(id)) || piece(parents.get(id), steps - 1));
    return this.#boardTasksOf(name).map(task => task.taskId).filter(id => !piece(id));
  }
  /**
   * What a parked machine left open when it was stopped goes to the other teams. Called after a round in which the board
   * was read and the intake took over what it says, so a hand-in that was accepted meanwhile is not lost.
   */
  #releaseParked(machines) {
    for (const machine of machines ?? []) {
      const name = shortName(machine.name), parked = this.state.machines[name]?.parked;
      if (!parked || parked.draining || !(DOWN.has(machine.state) || machine.state === 'missing')) continue;
      const released = this.intake?.releaseTeam?.(machine.index, `${name} is parked`) ?? [];
      if (released.length) this.note('operator.pieces_released', `${name} is parked with ${released.length} piece(s) open (${released.join(', ')}): other teams take them.`, { machine: name, pieces: released });
      const left = this.#tasksNobodyTakes(name);
      if (left.length) this.#problem(`${name} is parked with open tasks on the board (${left.slice(0, 5).join(', ')}${left.length > 5 ? ', ...' : ''}): resize the fleet up to go on with them, or pause them.`);
    }
  }
  #problem(text) { if (!this.problems.includes(text)) this.problems.push(text); }

  /* ---------------- jobs ---------------- */
  /** Start the next job when none runs. Returns the running job's promise, or null when nothing is due. */
  #drive() {
    if (this.running) return this.running;
    if (this.state.paused) return null; // jobs wait for the resume
    if (this.halting.signal.aborted) return null; // the operator is stopping: the next one runs them
    const now = this.clock();
    const job = this.state.jobs.find(value => value.status === 'pending' || value.status === 'retry' && Date.parse(value.nextAt) <= now);
    if (!job) return null;
    this.running = this.#runJob(job).finally(() => { this.running = null; this.current = null; this.inFlight = null; this.#m0Back(); });
    return this.running;
  }
  async #keys() {
    const keys = await this.keys();
    this.secrets = [keys?.providerKey, keys?.deployKey, keys?.githubToken, ...Object.values(keys?.mcpSecrets ?? {}), ...Object.values(keys?.evidenceTokens ?? {})].filter(value => typeof value === 'string' && value.length >= 8);
    return keys ?? {};
  }
  async #runJob(job) {
    this.current = job;
    Object.assign(job, { status: 'running', startedAt: job.startedAt ?? iso(this.clock()), attempts: job.attempts + 1 });
    this.#save();
    this.#record(job, 'running', `Started${job.attempts > 1 ? ` (try ${job.attempts} of ${this.cfg.maxAttempts})` : ''}.`);
    this.note('operator.job_started', `${describe(job)}: started${job.attempts > 1 ? ` (try ${job.attempts} of ${this.cfg.maxAttempts})` : ''}.`, { job: job.id });
    try {
      const result = job.kind === 'rollout' ? await this.#rollout(job) : await this.#resize(job);
      Object.assign(job, { status: 'done', result, completedAt: iso(this.clock()), lastError: undefined });
      this.#writePlan();
      this.#record(job, 'done', `Done${summary(result)}.`);
      this.note('operator.job_done', `${describe(job)}: done${summary(result)}.`, { job: job.id, result });
      if (job.by !== 'autoscale') {
        this.#restartAutoscaleClocks();
        if (job.kind === 'resize') this.#holdAutoscale();
      }
    } catch (error) {
      job.lastError = errorText(error, this.secrets);
      if (this.halting.signal.aborted) {
        // Stopped with the operator, at a step it can go on from: not a failed try. The next operator finishes it.
        Object.assign(job, { status: 'pending', attempts: job.attempts - 1 });
        this.#record(job, 'queued', 'Stopped with the operator where it was; the next operator finishes it.');
        this.note('operator.job_halted', `${describe(job)}: stopped with the operator; the next operator finishes it from where it stopped.`, { job: job.id });
      } else if (job.attempts >= this.cfg.maxAttempts) {
        Object.assign(job, { status: 'failed', completedAt: iso(this.clock()) });
        if (job.kind === 'resize' && job.by === 'autoscale') this.#holdAutoscale(job.machines);
        this.#record(job, 'failed', `Failed after ${job.attempts} tries and needs a person: ${job.lastError}`);
        this.note('operator.job_failed', `${describe(job)}: failed after ${job.attempts} tries and needs a person: ${job.lastError}`, { job: job.id });
      } else {
        Object.assign(job, { status: 'retry', nextAt: iso(this.clock() + this.cfg.retryMinutes * 60000) });
        this.#record(job, 'retry', `Stopped (${job.lastError}); tried again in ${this.cfg.retryMinutes} minutes, where it stopped.`);
        this.note('operator.job_retry', `${describe(job)}: stopped (${job.lastError}); tried again in ${this.cfg.retryMinutes} minutes, where it stopped.`, { job: job.id });
      }
    }
    if (['done', 'failed'].includes(job.status)) {
      this.state.jobs = this.state.jobs.filter(value => value !== job);
      this.state.history = [job, ...this.state.history].slice(0, 20);
    }
    this.#save();
    return job;
  }
  async #rollout(job) {
    const plan = this.fleet.state.plan;
    const bundlePath = job.bundlePath ?? this.state.bundlePath;
    if (!bundlePath) throw new Error('No SDK bundle: give the operator the bundlePath the fleet runs, or roll out a new one.');
    // A bundle-only rollout keeps the plan: the same reasoning effort, staged again with the new bundle.
    const changes = Object.keys(job.changes ?? {}).length ? job.changes : { reasoningEffort: plan.reasoningEffort };
    const result = await this.fleet.updatePlan(changes, { bundlePath, ...await this.#keys(), timeoutMs: this.cfg.timeoutMs, pollMs: this.cfg.pollMs, signal: this.halting.signal });
    this.state.bundlePath = bundlePath;
    return result;
  }
  async #resize(job) {
    const plan = this.fleet.state.plan, target = job.machines, outcome = { machines: target, started: [], parked: [] };
    // Parked machines below the new size work again first: no new machine where a parked one waits.
    for (const machine of this.fleet.state.machines.slice(0, Math.min(target, plan.machines))) {
      const name = shortName(machine.name), record = this.state.machines[name];
      if (!record?.parked) continue;
      this.#halted();
      record.parked = null; record.restarts = []; record.failing = null; record.start = null; this.#save();
      await this.fleet.startMachine(machine.id);
      outcome.started.push(name);
      this.note('operator.machine_unparked', `${name} works again.`, { machine: name });
    }
    // A grow that stopped part way is finished to its own size first (the fleet refuses any other); then grow further
    // if target is larger still, or park extras if target is smaller. A target that needs none of its machines does not
    // wait for it: a grow the provider keeps refusing must not stop the fleet from getting smaller.
    const unfinished = this.fleet.state.grow && !this.fleet.state.grow.completedAt ? this.fleet.state.grow : null;
    if (unfinished && target > unfinished.from) {
      if (!this.state.bundlePath) throw new Error('No SDK bundle: give the operator the bundlePath the fleet runs.');
      this.#halted();
      outcome.grow = await this.fleet.grow({ machines: unfinished.machines },
        { bundlePath: this.state.bundlePath, ...await this.#keys(), timeoutMs: this.cfg.timeoutMs, pollMs: this.cfg.pollMs, signal: this.halting.signal });
    }
    if (target > this.fleet.state.plan.machines) {
      if (!this.state.bundlePath) throw new Error('No SDK bundle: give the operator the bundlePath the fleet runs.');
      this.#halted();
      outcome.grow = await this.fleet.grow({ machines: target },
        { bundlePath: this.state.bundlePath, ...await this.#keys(), timeoutMs: this.cfg.timeoutMs, pollMs: this.cfg.pollMs, signal: this.halting.signal });
    }
    for (const machine of this.fleet.state.machines.slice(Math.max(1, target))) {
      const name = shortName(machine.name), record = this.#machine(name);
      if (record.parked) continue;
      record.parked = { since: iso(this.clock()), draining: true, by: job.by ?? null };
      outcome.parked.push(name);
      this.note('operator.machine_draining', `${name} takes no new work and stops once its team's pieces are done.`, { machine: name });
    }
    this.#save();
    return outcome;
  }
  /** A job of an operator that is stopping ends here, before its next step. */
  #halted() {
    if (this.halting.signal.aborted) throw Object.assign(new Error('The operator is stopping.'), { name: 'AbortError', code: 'ABORT_ERR' });
  }
  #writePlan() {
    if (!this.planFile || !this.fleet.state?.plan) return;
    writeJson(this.planFile, this.fleet.state.plan);
  }

  /* ---------------- autonomous machine scaling ---------------- */
  /** "Idle since" and "fewer machines would do since" start over: what they measured is no longer true. */
  #restartAutoscaleClocks() { this.state.autoscale = {}; this.state.autoscaleIdleSince = null; }
  /**
   * Autoscale does not go against a person's resize, and does not repeat a resize of its own that failed for good
   * (`failed`: the size it asked for), until the work needs another number of machines or scaleDownAfterS passed.
   */
  #holdAutoscale(failed = null) {
    if (this.autoscale) this.state.autoscaleHold = { failed, until: this.clock() + this.autoscale.scaleDownAfterS * 1000 };
  }
  /** Scale worker machines up/down with work demand, and optionally auto-pause when completely idle. */
  async #autoscaleRound(machines, observation, intake) {
    if (!this.autoscale || this.state.paused || this.running || this.state.jobs.length > 0 || !Array.isArray(machines)) return;
    if (intake === null && observation === null) return; // no fresh work signal this round
    // Without the board or the intake's queue, nobody knows how much work waits: then the fleet may grow for the work
    // that is known, but never gets smaller or pauses. (An intake paused on request hands nothing out: its queue is no work.)
    const known = observation !== null && (!this.intake || this.state.intakePaused || (intake !== null && !intake.skipped && intake.queueKnown !== false));
    const now = this.clock();
    const activeIntake = Object.values(this.intake?.records ?? {}).filter(task => ACTIVE.includes(task.status)).length;
    const queuedIntake = intake?.queue?.length ?? 0;
    const openBoard = openBoardTasks(observation).length;
    const demand = Math.max(activeIntake, openBoard);
    const queued = queuedIntake;
    const fleetMachines = this.fleet.state?.machines ?? machines;
    const activeMachines = Math.max(1, fleetMachines.filter(machine => !this.#parked(shortName(machine.name))).length);

    if (known && this.autoscale.idlePauseAfterS > 0 && demand === 0 && queued === 0 && activeMachines <= this.autoscale.minMachines) {
      this.state.autoscaleIdleSince ??= now;
      if (now - this.state.autoscaleIdleSince >= this.autoscale.idlePauseAfterS * 1000) {
        this.state.autoscaleIdleSince = null;
        this.#accept({ id: `autoscale-pause-${now.toString(36)}-${randomBytes(3).toString('hex')}`, kind: 'pause', by: 'autoscale', why: 'Idle: no active or queued work.' });
        this.#save();
        await this.#pauseRound();
        return;
      }
    } else if (known || demand > 0 || queued > 0) {
      this.state.autoscaleIdleSince = null;
    }

    const decision = decide(this.autoscale.policy, { demand, queued, burstReady: activeMachines, burstStarting: 0, autoDrain: false }, this.state.autoscale ?? {}, now);
    if (!known && decision.burst <= activeMachines) return this.#save();
    this.state.autoscale = decision.state;
    let desired = decision.burst;
    const hold = this.state.autoscaleHold;
    if (hold) {
      if (known) hold.wanted ??= decision.floors.wanted;
      if (now >= hold.until || known && hold.wanted !== decision.floors.wanted) this.state.autoscaleHold = null;
      else if (hold.failed === null ? desired > activeMachines : desired === hold.failed) {
        if (hold.failed !== null) this.#problem(`Autoscale wants ${desired} machines, but its last resize to that size failed; it asks again at ${iso(hold.until)} or when the work changes.`);
        desired = activeMachines;
      }
    }
    const provisioned = this.fleet.state?.plan?.machines ?? fleetMachines.length;
    if (desired > provisioned && !this.state.bundlePath) {
      desired = Math.max(activeMachines, provisioned);
      this.#problem(`Autoscale wants ${decision.burst} machines, but bundlePath is not set so the fleet cannot grow beyond ${desired}.`);
    }
    if (desired !== activeMachines) {
      this.#accept({ id: `autoscale-resize-${now.toString(36)}-${randomBytes(3).toString('hex')}`, kind: 'resize', machines: desired, by: 'autoscale' });
      this.#save();
      this.#drive()?.catch?.(() => {});
    } else {
      this.#save();
    }
  }

  /* ---------------- the round ---------------- */
  /** One round: requests, the next job, GPU pool, machine health, the board, the intake, autoscale, then the status. */
  async tick() {
    this.ticks++; this.problems = [];
    this.#takeRequests();
    // A paused fleet does light rounds: requests, machine states, the status (with the board as last seen).
    await this.#pauseRound();
    const job = this.#drive();
    job?.catch?.(() => {});
    await this.#taskActions();
    if (this.gpuPool && typeof this.gpuPool.tick === 'function' && !this.gpuPool.runningLoop) {
      try { await this.gpuPool.tick(); }
      catch (error) { this.#problem(`GPU pool round failed: ${errorText(error, this.secrets)}`); }
    }
    let machines = null, observation = null, intake = null;
    try { machines = await this.fleet.machineStates(); await this.#health(machines); }
    catch (error) { this.#problem(`Could not read the machines: ${errorText(error, this.secrets)}`); }
    const m0 = machines?.[0];
    if (!this.m0Away && m0?.state === 'started' && !this.state.paused?.stopped) {
      try { observation = await this.fleet.observe(); }
      catch (error) { this.#problem(`Could not read the board on m0: ${errorText(error, this.secrets)}`); }
    }
    if (observation && !this.state.paused) await this.#tellGoal(observation);
    // Intake waits only while a job restarts m0 or the fleet is paused; GitHub-side work goes on while the board cannot be read.
    // When paused by autoscale, keep watching GitHub (observation: null) so new queued work wakes the fleet automatically.
    if (this.intake && !this.m0Away && !this.state.intakePaused) {
      if (!this.state.paused) {
        try { intake = await this.intake.tick({ observation }); }
        catch (error) { this.#problem(`Intake round failed: ${errorText(error, this.secrets)}`); }
      } else if (this.autoscale && this.state.paused.by === 'autoscale' && !this.state.resume) {
        try {
          intake = await this.intake.tick({ observation: null });
          if ((intake?.queue?.length ?? 0) > 0) {
            this.#accept({ id: `autoscale-resume-${this.clock().toString(36)}-${randomBytes(3).toString('hex')}`, kind: 'resume', by: 'autoscale' });
            this.#save();
            await this.#pauseRound();
            try { machines = await this.fleet.machineStates(); } catch { /* keep previous observation */ }
          }
        } catch (error) { this.#problem(`Intake round failed: ${errorText(error, this.secrets)}`); }
      }
    }
    for (const text of intake?.problems ?? []) this.#problem(text);
    this.lastIntake = intake ?? this.lastIntake;
    if (observation) this.lastObservation = { at: iso(this.clock()), observation };
    if (observation && (!this.intake || intake && !intake.skipped)) this.#releaseParked(machines);
    await this.#autoscaleRound(machines, observation, intake);
    return this.writeStatus(machines);
  }
  /** Run rounds until the signal aborts. One process per fleet: the lock is taken first and given back at the end. */
  async run({ signal } = {}) {
    this.acquire();
    if (this.halting.signal.aborted) this.halting = new AbortController();
    this.note('operator.started', `Operator started for fleet ${this.fleet.state?.plan?.app ?? this.fleet.directory} (process ${process.pid}).`);
    try {
      while (!signal?.aborted) {
        const started = this.clock();
        try { await this.tick(); } catch (error) { this.#problem(errorText(error, this.secrets)); this.note('operator.round_failed', `A round failed: ${errorText(error, this.secrets)}`); }
        try { writeFileSync(this.paths.lock, JSON.stringify({ pid: process.pid, host: hostname(), startedAt: this.lockedAt, at: iso(this.clock()) }), { mode: 0o600 }); } catch { /* the next round writes it */ }
        await sleep(this.cfg.intervalMs - (this.clock() - started), signal);
      }
      // A job in progress is told to stop and ends at its next step, before it changes the next machine; its state lets
      // the next operator finish it. The lock stays until it has ended, so no other operator drives the fleet beside it.
      this.halting.abort();
      if (this.running) {
        this.note('operator.stopping', 'Operator stopping: the running job ends at its next step first (Ctrl+C again ends at once; the next operator finishes the job).');
        await this.running;
      }
    } finally {
      this.note('operator.stopped', 'Operator stopped.');
      this.release();
      await this.fleet.disconnect?.().catch(() => {});
    }
  }

  /* ---------------- status ---------------- */
  /** The one status of the fleet and its operator, also written to status.json. */
  status() { return readJson(this.paths.status); }
  writeStatus(machines = null) {
    const fleetState = this.fleet.state ?? {}, plan = fleetState.plan ?? {}, observed = this.lastObservation?.observation;
    const agents = observed?.agents ?? [];
    const records = Object.values(this.intake?.records ?? {});
    const status = {
      at: iso(this.clock()),
      state: this.state.paused ? 'paused' : 'running',
      paused: this.state.paused ? { since: this.state.paused.since, why: this.state.paused.why, by: this.state.paused.by ?? null,
        stopped: Boolean(this.state.paused.stopped), stoppedAt: this.state.paused.stoppedAt ?? null, resuming: Boolean(this.state.resume) } : null,
      goal: this.state.goal ? { text: this.state.goal.text, setAt: this.state.goal.setAt, by: this.state.goal.by ?? null, told: this.state.goal.told.length } : null,
      priority: this.state.priority ?? [],
      fleet: { app: plan.app, runId: plan.runId, status: fleetState.status ?? null, machines: plan.machines, agentsPerMachine: plan.agentsPerMachine,
        agents: (plan.machines ?? 0) * (plan.agentsPerMachine ?? 0), model: plan.model, reasoningEffort: plan.reasoningEffort,
        endpoints: plan.modelProvider?.baseUrls ?? null, bundleSha256: fleetState.bundleSha256 ?? null, bundlePath: this.state.bundlePath },
      operator: { pid: process.pid, host: hostname(), running: this.locked, ticks: this.ticks, intervalMs: this.cfg.intervalMs },
      machines: (machines ?? fleetState.machines?.map((machine, index) => ({ ...machine, index, state: 'unknown' })) ?? []).map(machine => {
        const name = shortName(machine.name), record = this.state.machines[name] ?? {};
        // A machine made by deploy() has no bundle mark: it runs the bundle the fleet was deployed with.
        const bundle = machine.bundle ?? fleetState.runtimeBundles?.[machine.id] ?? (machine.state === 'unknown' ? undefined : fleetState.deployBundleSha256 ?? fleetState.bundleSha256);
        return { name, id: machine.id, state: machine.state, bundle: bundle === undefined ? 'unknown' : bundle === fleetState.bundleSha256 ? 'current' : 'older',
          restarts: record.restarts?.length ?? 0, failing: record.failing ?? null, parked: record.parked ?? null, lastExit: machine.lastExit ?? null,
          agents: agents.filter(agent => agent.machine === name).length };
      }),
      agents: observed ? { total: agents.length, observedAt: this.lastObservation.at,
        working: agents.filter(agent => agent.nativeRuntime?.turnStatus === 'inProgress').length,
        broken: agents.filter(agent => agent.nativeRuntime?.broken).length,
        starting: agents.filter(agent => !agent.nativeRuntime).length } : null,
      job: this.current ? { ...this.current, inFlight: this.inFlight } : null,
      jobs: this.state.jobs.filter(job => job !== this.current),
      history: this.state.history.slice(0, 5),
      requests: (this.state.requests ?? []).slice(0, 20),
      taskActions: (this.state.taskActions ?? []).length,
      intake: this.intake ? { paused: this.state.paused ? 'fleet paused' : this.m0Away ? 'm0 restarts' : this.state.intakePaused ? 'on request' : false,
        label: this.intake.cfg?.label ?? null,
        queue: this.lastIntake?.queueKnown === false ? null : this.lastIntake?.queue?.length ?? null, active: records.filter(task => ACTIVE.includes(task.status)).length,
        byStatus: Object.fromEntries([...new Set(records.map(task => task.status))].map(value => [value, records.filter(task => task.status === value).length])),
        events: this.lastIntake?.events?.slice(-10) ?? [],
        // The pieces a person can cancel or send round again from the fleet's controls.
        pieces: records.filter(task => !DONE.includes(task.status) && !(RELEASED.includes(task.status) && !task.retriedBy)).slice(0, 200)
          .map(task => ({ taskId: task.taskId, issue: task.issue, status: task.status, team: task.team ?? null })) } : null,
      autoscale: this.autoscale ? {
        minMachines: this.autoscale.minMachines, maxMachines: this.autoscale.maxMachines,
        tasksPerMachine: this.autoscale.tasksPerMachine, targetFill: this.autoscale.targetFill,
        scaleDownAfterS: this.autoscale.scaleDownAfterS, idlePauseAfterS: this.autoscale.idlePauseAfterS,
        lastTarget: this.state.autoscale?.lastTarget ?? null,
        belowSince: this.state.autoscale?.belowSince ? iso(this.state.autoscale.belowSince) : null,
        idleSince: this.state.autoscaleIdleSince ? iso(this.state.autoscaleIdleSince) : null,
      } : null,
      gpuPool: this.gpuPool ? (this.gpuPool.status() ?? null) : null,
      problems: this.problems,
    };
    writeJson(this.paths.status, status);
    return status;
  }
}

/** m3 from factory-<run>-m3. */
const shortName = name => /-(m\d+)$/.exec(name ?? '')?.[1] ?? name;
const startProblem = (name, start) => `${name} could not be started (try ${start.tries}); tried again after ${start.retryAt}: ${start.error}`;
function describe(job) {
  if (job.kind === 'resize') return `Resize to ${job.machines} machine(s)`;
  const what = [job.bundlePath && 'new bundle', ...Object.entries(job.changes ?? {}).map(([key, value]) => key === 'reasoningEffort' ? `reasoning effort ${value}` : 'model endpoint')].filter(Boolean);
  return `Rollout (${what.join(', ') || 'same settings'})`;
}
function summary(result) {
  if (!result) return '';
  if (result.unchanged) return ': nothing to change';
  if (result.parked || result.started) return [result.grow && ` (${result.grow.added ?? 0} new)`, result.started.length && `, started ${result.started.join(', ')}`, result.parked.length && `, parking ${result.parked.join(', ')}`].filter(Boolean).join('');
  return ` (${result.updated ?? 0} updated, ${result.confirmed ?? 0} confirmed, ${result.stopped ?? 0} stopped)`;
}
