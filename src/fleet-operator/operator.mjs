import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { replaceFile } from '../cloud-lite/replace-file.mjs';
import { redact } from '../cloud-lite/protocol.mjs';
import { createIssueIntake } from '../issue-intake/intake.mjs';
import { fleetBoard } from '../issue-intake/adapters.mjs';
import { ACTIVE } from '../issue-intake/rules.mjs';

/**
 * flujo-factory/fleet-operator (flujo-app/FACTORY#145): one long-running process that owns a cloud-lite fleet.
 * Each round it looks after the machines (a machine that stopped on its own is started again, one that keeps
 * stopping is reported instead), reads the board, runs the issue intake and writes one status and a feed. Changes
 * (a rollout of a new bundle or reasoning effort, more or fewer machines) are requests: one call, done by the
 * operator safely and finished after a stop. FLEET_OPERATOR.md explains it in full.
 */
export const OPERATOR_DEFAULTS = Object.freeze({
  intervalMs: 60000, maxRestarts: 3, restartWindowMinutes: 60, retryMinutes: 5, maxAttempts: 3, drainMinutes: 120,
  timeoutMs: 300000, pollMs: 5000, feedLines: 5000, staleLockMinutes: 10,
});
/** Fly states of a machine that is down and can be started again. */
const DOWN = new Set(['stopped', 'failed', 'suspended', 'created']);
/** The plan settings a rollout may change on a running fleet (the rest needs a new run). */
const ROLLOUT_CHANGES = ['reasoningEffort', 'modelProvider'];
const REQUESTS = ['rollout', 'resize', 'clear', 'pause-intake', 'resume-intake'];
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
  if (request.kind === 'resize' && (!Number.isSafeInteger(request.machines) || request.machines < 1)) throw new TypeError('A resize names how many machines should work: a whole number of at least 1 (m0 always stays).');
  if (request.kind === 'clear' && !/^m\d+$/.test(request.machine ?? '')) throw new TypeError('Name the machine to clear, for example m3.');
  return request;
}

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
  writeJson(join(directory, `${id}.json`), { ...request, id, requestedAt: new Date().toISOString() });
  return id;
}

/** The operator's latest status (status.json), or null before its first round. */
export const readFleetOperatorStatus = fleetDirectory => readJson(join(operatorDirectory(fleetDirectory), 'status.json'));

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
  constructor({ fleet, keys = () => ({}), bundlePath, intake = null, planFile = null, log = () => {}, now = () => Date.now(), ...settings } = {}) {
    if (!fleet?.directory || typeof fleet.machineStates !== 'function') throw new TypeError('A fleet operator needs a cloud-lite fleet (with its private folder).');
    if (bundlePath !== undefined && !isAbsolute(bundlePath)) throw new TypeError('bundlePath is the absolute path of the SDK tarball the fleet runs.');
    this.cfg = { ...OPERATOR_DEFAULTS, ...settings };
    for (const name of ['intervalMs', 'maxRestarts', 'restartWindowMinutes', 'retryMinutes', 'maxAttempts', 'drainMinutes', 'timeoutMs', 'pollMs', 'feedLines', 'staleLockMinutes']) {
      if (!Number.isFinite(this.cfg[name]) || this.cfg[name] < 0) throw new TypeError(`${name} must be a number of at least 0.`);
    }
    Object.assign(this, { fleet, keys, planFile, logger: log, clock: now });
    this.directory = operatorDirectory(fleet.directory);
    mkdirSync(join(this.directory, 'requests'), { recursive: true, mode: 0o700 });
    this.paths = { state: join(this.directory, 'state.json'), status: join(this.directory, 'status.json'), feed: join(this.directory, 'feed.jsonl'), lock: join(this.directory, 'lock') };
    this.state = { schemaVersion: 1, bundlePath: bundlePath ?? null, machines: {}, jobs: [], history: [], intakePaused: false, ...readJson(this.paths.state, {}) };
    if (bundlePath && !this.state.bundlePath) this.state.bundlePath = bundlePath;
    // A job that was running when the process ended is finished by calling the same fleet call again.
    for (const job of this.state.jobs) if (job.status === 'running') job.status = 'pending';
    this.secrets = [];
    this.inFlight = null; this.m0Away = false; this.running = null; this.ticks = 0; this.locked = false; this.problems = [];
    this.intake = intake && typeof intake.tick !== 'function' ? createIssueIntake({ board: fleetBoard(fleet), ...intake }) : intake;
    // The intake hands work only to teams whose machines are not parked.
    if (this.intake) {
      const teams = this.intake.teamsOf;
      this.intake.teamsOf = observation => teams.call(this.intake, observation).filter(team => !this.#parked(`m${team.id}`));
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
      try { writeFileSync(this.paths.lock, JSON.stringify(mine), { mode: 0o600, flag: 'wx' }); this.locked = true; this.lockedAt = mine.startedAt; return; }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      const held = readJson(this.paths.lock, {});
      const alive = held.host === mine.host ? (() => { try { process.kill(held.pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } })()
        : this.clock() - statSync(this.paths.lock).mtimeMs < this.cfg.staleLockMinutes * 60000;
      if (alive) throw new Error(`Another fleet operator runs this fleet (process ${held.pid} on ${held.host}, since ${held.startedAt}); file a request for it instead (requestFleetOperator).`);
      rmSync(this.paths.lock, { force: true });
      this.note('operator.lock_taken_over', `The lock of an operator that is gone (process ${held.pid} on ${held.host}) was taken over.`);
    }
    throw new Error('Could not take the fleet operator lock.');
  }
  release() {
    if (!this.locked) return;
    const held = readJson(this.paths.lock, {});
    if (held.pid === process.pid && held.host === hostname()) rmSync(this.paths.lock, { force: true });
    this.locked = false;
  }

  /* ---------------- requests ---------------- */
  /** Take the requests filed for this operator, oldest first. A request that does not make sense is noted and dropped. */
  #takeRequests() {
    const folder = join(this.directory, 'requests');
    const files = readdirSync(folder).filter(name => name.endsWith('.json')).sort();
    for (const name of files) {
      const file = join(folder, name), request = readJson(file);
      rmSync(file, { force: true });
      try { this.#accept(validateOperatorRequest(request ?? {})); }
      catch (error) { this.note('operator.request_refused', `Request ${name} refused: ${errorText(error)}`, { request: request?.id ?? name }); }
    }
    this.#save();
  }
  #accept(request) {
    const at = iso(this.clock());
    if (request.kind === 'clear') {
      const record = this.#machine(request.machine);
      record.failing = null; record.restarts = [];
      this.note('operator.machine_cleared', `${request.machine} is looked after again: it is started when it stops.`, { machine: request.machine });
      return;
    }
    if (request.kind === 'pause-intake' || request.kind === 'resume-intake') {
      this.state.intakePaused = request.kind === 'pause-intake';
      this.note(`operator.intake_${this.state.intakePaused ? 'paused' : 'resumed'}`, this.state.intakePaused ? 'Intake paused on request: no new work is taken in.' : 'Intake resumed.');
      return;
    }
    if (this.state.jobs.some(job => job.id === request.id) || this.state.history.some(job => job.id === request.id)) return;
    const job = { id: request.id, kind: request.kind, requestedAt: request.requestedAt ?? at, status: 'pending', attempts: 0 };
    if (request.kind === 'rollout') Object.assign(job, { bundlePath: request.bundlePath ?? null, changes: request.changes ?? {} });
    else job.machines = request.machines;
    this.state.jobs.push(job);
    this.note('operator.job_queued', `${describe(job)}: queued.`, { job: job.id });
  }
  #request(request) {
    const id = requestFleetOperator(this.fleet.directory, request);
    if (!this.locked) return { id, queued: true };
    this.#takeRequests();
    if (!['rollout', 'resize'].includes(request.kind)) return { id, kind: request.kind, status: 'done' };
    return this.#waitFor(id);
  }
  async #waitFor(id) {
    for (;;) {
      const ended = this.state.history.find(job => job.id === id);
      if (ended) return ended;
      const job = this.state.jobs.find(value => value.id === id);
      if (!job) return { id, status: 'refused' };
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
    if (['stopped', 'retired'].includes(fleetState?.status) || fleetState?.shutdownIntent) return;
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
      record.restarts.push(iso(now));
      try {
        const started = await this.fleet.startMachine(machine.id);
        this.note('operator.machine_restarted', `${name} had stopped (${machine.state}${exit}); started again (${record.restarts.length} of ${this.cfg.maxRestarts} in ${this.cfg.restartWindowMinutes} minutes).`, { machine: name, state: started.state, lastExit: machine.lastExit });
      } catch (error) {
        this.note('operator.machine_restart_failed', `${name} could not be started: ${errorText(error, this.secrets)}`, { machine: name });
      }
    }
    this.#save();
  }
  /** A parked machine stops once its team has no work left with the intake, or after drainMinutes. */
  async #drain(machine, record) {
    if (!record.parked.draining) return;
    const team = machine.index;
    const busy = Object.values(this.intake?.records ?? {}).filter(task => task.team === team && ACTIVE.includes(task.status)).length;
    const waited = this.clock() - Date.parse(record.parked.since) >= this.cfg.drainMinutes * 60000;
    if (busy && !waited) return;
    try {
      if (!DOWN.has(machine.state)) await this.fleet.stopMachine(machine.id);
      record.parked = { ...record.parked, draining: false, stoppedAt: iso(this.clock()) };
      this.note('operator.machine_parked', `${shortName(machine.name)} is parked${busy ? ` after ${this.cfg.drainMinutes} minutes with ${busy} piece(s) still open` : ': its team has no work left'}; its volume and sessions stay.`, { machine: shortName(machine.name) });
    } catch (error) { this.note('operator.machine_park_failed', `${shortName(machine.name)} could not be stopped: ${errorText(error, this.secrets)}`); }
  }
  #problem(text) { if (!this.problems.includes(text)) this.problems.push(text); }

  /* ---------------- jobs ---------------- */
  /** Start the next job when none runs. Returns the running job's promise, or null when nothing is due. */
  #drive() {
    if (this.running) return this.running;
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
    this.note('operator.job_started', `${describe(job)}: started${job.attempts > 1 ? ` (try ${job.attempts} of ${this.cfg.maxAttempts})` : ''}.`, { job: job.id });
    try {
      const result = job.kind === 'rollout' ? await this.#rollout(job) : await this.#resize(job);
      Object.assign(job, { status: 'done', result, completedAt: iso(this.clock()), lastError: undefined });
      this.#writePlan();
      this.note('operator.job_done', `${describe(job)}: done${summary(result)}.`, { job: job.id, result });
    } catch (error) {
      job.lastError = errorText(error, this.secrets);
      if (job.attempts >= this.cfg.maxAttempts) {
        Object.assign(job, { status: 'failed', completedAt: iso(this.clock()) });
        this.note('operator.job_failed', `${describe(job)}: failed after ${job.attempts} tries and needs a person: ${job.lastError}`, { job: job.id });
      } else {
        Object.assign(job, { status: 'retry', nextAt: iso(this.clock() + this.cfg.retryMinutes * 60000) });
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
    const result = await this.fleet.updatePlan(changes, { bundlePath, ...await this.#keys(), timeoutMs: this.cfg.timeoutMs, pollMs: this.cfg.pollMs });
    this.state.bundlePath = bundlePath;
    return result;
  }
  async #resize(job) {
    const plan = this.fleet.state.plan, target = job.machines, outcome = { machines: target, started: [], parked: [] };
    // Parked machines below the new size work again first: no new machine where a parked one waits.
    for (const machine of this.fleet.state.machines.slice(0, Math.min(target, plan.machines))) {
      const name = shortName(machine.name), record = this.state.machines[name];
      if (!record?.parked) continue;
      record.parked = null; record.restarts = []; record.failing = null; this.#save();
      await this.fleet.startMachine(machine.id);
      outcome.started.push(name);
      this.note('operator.machine_unparked', `${name} works again.`, { machine: name });
    }
    // A grow that stopped part way is finished to its own size first (the fleet refuses any other); then fewer park.
    const unfinished = this.fleet.state.grow && !this.fleet.state.grow.completedAt ? this.fleet.state.grow.machines : null;
    if (target > plan.machines || unfinished) {
      if (!this.state.bundlePath) throw new Error('No SDK bundle: give the operator the bundlePath the fleet runs.');
      outcome.grow = await this.fleet.grow({ machines: unfinished ?? target },
        { bundlePath: this.state.bundlePath, ...await this.#keys(), timeoutMs: this.cfg.timeoutMs, pollMs: this.cfg.pollMs });
    }
    for (const machine of this.fleet.state.machines.slice(Math.max(1, target))) {
      const name = shortName(machine.name), record = this.#machine(name);
      if (record.parked) continue;
      record.parked = { since: iso(this.clock()), draining: true };
      outcome.parked.push(name);
      this.note('operator.machine_draining', `${name} takes no new work and stops once its team's pieces are done.`, { machine: name });
    }
    this.#save();
    return outcome;
  }
  #writePlan() {
    if (!this.planFile || !this.fleet.state?.plan) return;
    writeJson(this.planFile, this.fleet.state.plan);
  }

  /* ---------------- the round ---------------- */
  /** One round: requests, the next job, machine health, the board, the intake, then the status. */
  async tick() {
    this.ticks++; this.problems = [];
    this.#takeRequests();
    const job = this.#drive();
    job?.catch?.(() => {});
    let machines = null, observation = null, intake = null;
    try { machines = await this.fleet.machineStates(); await this.#health(machines); }
    catch (error) { this.#problem(`Could not read the machines: ${errorText(error, this.secrets)}`); }
    const m0 = machines?.[0];
    if (!this.m0Away && m0?.state === 'started') {
      try { observation = await this.fleet.observe(); }
      catch (error) { this.#problem(`Could not read the board on m0: ${errorText(error, this.secrets)}`); }
    }
    // Intake waits only while a job restarts m0; GitHub-side work goes on while the board cannot be read.
    if (this.intake && !this.m0Away && !this.state.intakePaused) {
      try { intake = await this.intake.tick({ observation }); }
      catch (error) { this.#problem(`Intake round failed: ${errorText(error, this.secrets)}`); }
    }
    this.lastIntake = intake ?? this.lastIntake;
    if (observation) this.lastObservation = { at: iso(this.clock()), observation };
    return this.writeStatus(machines);
  }
  /** Run rounds until the signal aborts. One process per fleet: the lock is taken first and given back at the end. */
  async run({ signal } = {}) {
    this.acquire();
    this.note('operator.started', `Operator started for fleet ${this.fleet.state?.plan?.app ?? this.fleet.directory} (process ${process.pid}).`);
    try {
      while (!signal?.aborted) {
        const started = this.clock();
        try { await this.tick(); } catch (error) { this.#problem(errorText(error, this.secrets)); this.note('operator.round_failed', `A round failed: ${errorText(error, this.secrets)}`); }
        try { writeFileSync(this.paths.lock, JSON.stringify({ pid: process.pid, host: hostname(), startedAt: this.lockedAt, at: iso(this.clock()) }), { mode: 0o600 }); } catch { /* the next round writes it */ }
        await sleep(this.cfg.intervalMs - (this.clock() - started), signal);
      }
      // A job in progress ends at its next step on its own; its state lets the next operator finish it.
      if (this.running) await Promise.race([this.running, sleep(1000)]);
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
      intake: this.intake ? { paused: this.m0Away ? 'm0 restarts' : this.state.intakePaused ? 'on request' : false,
        queue: this.lastIntake?.queue?.length ?? null, active: records.filter(task => ACTIVE.includes(task.status)).length,
        byStatus: Object.fromEntries([...new Set(records.map(task => task.status))].map(value => [value, records.filter(task => task.status === value).length])),
        events: this.lastIntake?.events?.slice(-10) ?? [] } : null,
      problems: this.problems,
    };
    writeJson(this.paths.status, status);
    return status;
  }
}

/** m3 from factory-<run>-m3. */
const shortName = name => /-(m\d+)$/.exec(name ?? '')?.[1] ?? name;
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
