// Disposable job machines (experimental): one short-lived machine per job, each with its own volume, created,
// watched and deleted again. Fly is the main backend (Machines API through fetch; flyctl only for `apps create`,
// `auth token`, `ssh sftp` and `ssh console`); a `docker` backend runs the same plan on the local Docker for
// rehearsals. Every call that creates or deletes something is written to a private journal first, so a crash
// never leaves a machine nobody knows about. Generic on purpose: the app pattern is required and has no default.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, createReadStream, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { redact, secret } from './protocol.mjs';
import { replaceFile } from './replace-file.mjs';
import { loadFlujoCloudInfrastructure } from './upstream.mjs';

/** The journal format: one JSON object per line in `<directory>/job-machines.jsonl`. */
export const JOB_MACHINES_SCHEMA = 'factory.job-machines/1';
/** The prices file format used by `meter`. FACTORY ships no prices. */
export const FLY_PRICES_SCHEMA = 'factory.fly-prices/1';
/** The last inventory, kept in `<directory>/inventory.json`. */
export const JOB_MACHINES_INVENTORY_SCHEMA = 'factory.job-machines.inventory/1';
export const JOB_MACHINES_ERROR_CODES = Object.freeze(['JOB_MACHINES_CAPACITY', 'JOB_MACHINES_LIMIT', 'JOB_MACHINES_TRANSFER',
  'JOB_MACHINES_AUTH', 'JOB_MACHINES_UNREACHABLE', 'JOB_MACHINES_REFUSED']);

const OUTPUT_CAP = 1024 * 1024;
const SWEEP_GRACE_MS = 600_000;
const SETTLE_MS = 30_000;
const POLL_MS = 2000;
// A create call waits at most 300 s for Fly's answer: until then (and a little longer) its machine may still appear.
const CREATE_OPEN_MS = 330_000;
// How far this computer's clock may be ahead of Fly's when a machine is matched to the create that asked for it.
const CLOCK_SKEW_MS = 120_000;
const AUTH_WINDOW_MS = 60_000;
const GONE_STATES = new Set(['destroyed', 'pending_destroy']);
const APP = /^[a-z][a-z0-9-]{2,62}$/;
const ORG = /^[a-z0-9][a-z0-9-]{0,63}$/;
const RUN_ID = /^[a-z0-9][a-z0-9-]{0,30}$/;
const JOB_ID = /^[a-z0-9][a-z0-9-]{0,40}$/;
const MACHINE_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const REGION = /^[a-z]{3}$/;
const IMAGE = /^[A-Za-z0-9][A-Za-z0-9._/:-]{0,255}@sha256:[0-9a-f]{64}$/;
const ENV_KEY = /^[A-Z][A-Z0-9_]{0,63}$/;
const META_KEY = /^[a-z0-9][a-z0-9._-]{0,62}$/;
const MACHINE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const SSH_ARG = /^[A-Za-z0-9/._=:-]{1,200}$/;
const REMOTE_PATH = /^\/[A-Za-z0-9._/-]{1,1024}$/;
const VOLUME_PATH = /^\/[A-Za-z0-9._-][A-Za-z0-9._/-]{0,200}$/;
const SHA256 = /^[0-9a-f]{64}$/;
// Fly's wording for a full region and for the organization's machine limit. Checked by the first real runs.
const CAPACITY_TEXT = /insufficient (?:resources|memory|cpus?|capacity)|not enough capacity|no capacity|capacity (?:is )?(?:not available|unavailable)|could not reserve resource|no (?:available )?hosts? (?:available|found)/i;
const LIMIT_TEXT = /machine limit|maximum number of machines|machines? limit (?:reached|exceeded)|too many machines|machine quota/i;

const iso = ms => new Date(ms).toISOString();
const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isInt = (value, low, high) => Number.isSafeInteger(value) && value >= low && value <= high;
const round6 = value => Math.round(value * 1e6) / 1e6;
const notGone = item => !GONE_STATES.has(item.state);
const sha256File = async file => { const digest = createHash('sha256'); for await (const chunk of createReadStream(file)) digest.update(chunk); return digest.digest('hex'); };

/** An error from a provider call. `definite` means the provider refused and created nothing. */
export class JobMachinesError extends Error {
  constructor(code, message, { status, definite = false } = {}) {
    super(message);
    this.name = 'JobMachinesError';
    this.code = code;
    this.definite = definite;
    if (status !== undefined) this.status = status;
  }
}

function refuseUnknown(value, keys, what) {
  for (const key of Object.keys(value)) if (!keys.includes(key)) throw new TypeError(`Unknown ${what} setting: ${key}.`);
}

function deepFreeze(value) {
  if (value && typeof value === 'object') { for (const child of Object.values(value)) deepFreeze(child); Object.freeze(value); }
  return value;
}

/**
 * Checks an app pattern and returns it as a whole-name regular expression. The source must start with `^` and end
 * with an unescaped `$`: `^tmp-` alone would also match `tmp-website`.
 */
export function compileAppPattern(source) {
  if (typeof source !== 'string' || source.length < 3 || source.length > 200) {
    throw new TypeError('An app pattern is required: a regular expression that starts with ^ and ends with $.');
  }
  if (!source.startsWith('^')) throw new TypeError('The app pattern must start with ^ so it matches whole app names only.');
  const backslashes = /\\*$/.exec(source.slice(0, -1))[0].length;
  if (!source.endsWith('$') || backslashes % 2 === 1) throw new TypeError('The app pattern must end with $ so it cannot also match longer app names.');
  try { return new RegExp(`^(?:${source})$`); } catch { throw new TypeError('The app pattern is not a valid regular expression.'); }
}

/** The part of a plan that listing, sweeping and stopping need: `{ app, appPattern, org = 'personal', runId? }`. */
export function validateJobMachineScope(input) {
  if (!isObject(input)) throw new TypeError('A job machine plan object is required.');
  refuseUnknown(input, ['app', 'appPattern', 'org', 'runId'], 'plan');
  const pattern = compileAppPattern(input.appPattern);
  if (typeof input.app !== 'string' || !APP.test(input.app)) throw new TypeError('Select a Fly app name: lowercase letters, digits and dashes.');
  if (!pattern.test(input.app)) throw new TypeError(`The app ${input.app} does not match the app pattern; nothing is done to it.`);
  const org = input.org ?? 'personal';
  if (typeof org !== 'string' || !ORG.test(org)) throw new TypeError('Select a Fly organization name.');
  if (input.runId !== undefined && (typeof input.runId !== 'string' || !RUN_ID.test(input.runId))) {
    throw new TypeError('A run id is 1 to 31 lowercase letters, digits and dashes, starting with a letter or digit.');
  }
  return deepFreeze({ app: input.app, appPattern: input.appPattern, org, runId: input.runId ?? null });
}

const PLAN_KEYS = ['app', 'appPattern', 'org', 'runId', 'regions', 'image', 'guest', 'volumeGb', 'volumePath', 'hardLifetimeS', 'stopTimeoutS'];

/** Checks a full plan (needed to create machines) and returns a frozen copy. Unknown keys are refused. */
export function validateJobMachinePlan(input) {
  if (!isObject(input)) throw new TypeError('A job machine plan object is required.');
  refuseUnknown(input, PLAN_KEYS, 'plan');
  const scope = validateJobMachineScope({ app: input.app, appPattern: input.appPattern, org: input.org, runId: input.runId });
  if (!scope.runId) throw new TypeError('A plan that creates machines needs a run id.');
  const { regions, image, guest } = input;
  if (!Array.isArray(regions) || regions.length < 1 || regions.length > 5 || regions.some(r => typeof r !== 'string' || !REGION.test(r)) || new Set(regions).size !== regions.length) {
    throw new TypeError('Select 1 to 5 different regions, each three lowercase letters.');
  }
  if (typeof image !== 'string' || !IMAGE.test(image)) throw new TypeError('The image must be pinned by digest: <name>@sha256:<64 hex>.');
  if (!isObject(guest)) throw new TypeError('Select the machine size: guest { cpuKind, cpus, memoryMb }.');
  refuseUnknown(guest, ['cpuKind', 'cpus', 'memoryMb'], 'guest');
  if (!['performance', 'shared'].includes(guest.cpuKind)) throw new TypeError('guest.cpuKind is performance or shared.');
  if (!isInt(guest.cpus, 1, 16)) throw new TypeError('guest.cpus is a whole number from 1 to 16.');
  if (!isInt(guest.memoryMb, 256, 131072) || guest.memoryMb % 256 !== 0) throw new TypeError('guest.memoryMb is a multiple of 256 from 256 to 131072.');
  const volumeGb = input.volumeGb;
  if (!(volumeGb === 0 || isInt(volumeGb, 1, 500))) throw new TypeError('volumeGb is 0 (no volume) or a whole number from 1 to 500.');
  const volumePath = input.volumePath ?? '/data';
  if (typeof volumePath !== 'string' || !VOLUME_PATH.test(volumePath) || volumePath.includes('..')) throw new TypeError('volumePath is an absolute path inside the machine, not /.');
  if (!isInt(input.hardLifetimeS, 60, 86400)) throw new TypeError('hardLifetimeS is a whole number of seconds from 60 to 86400.');
  const stopTimeoutS = input.stopTimeoutS ?? 90;
  if (!isInt(stopTimeoutS, 1, 3600)) throw new TypeError('stopTimeoutS is a whole number of seconds from 1 to 3600.');
  return deepFreeze({ ...scope, regions: [...regions], image, guest: { cpuKind: guest.cpuKind, cpus: guest.cpus, memoryMb: guest.memoryMb },
    volumeGb, volumePath, hardLifetimeS: input.hardLifetimeS, stopTimeoutS });
}

/** Checks a `factory.fly-prices/1` file. Every figure comes from the caller; unknown keys are refused. */
export function validateFlyPrices(input) {
  if (!isObject(input) || input.schema !== FLY_PRICES_SCHEMA) throw new TypeError(`A prices file needs schema ${FLY_PRICES_SCHEMA}.`);
  refuseUnknown(input, ['schema', 'checkedAt', 'source', 'cpuUsdPerSecond', 'includedMemoryMbPerCpu', 'memoryUsdPerGbSecond', 'volumeUsdPerGbSecond', 'regionMarkup'], 'prices');
  if (typeof input.checkedAt !== 'string' || !Number.isFinite(Date.parse(input.checkedAt))) throw new TypeError('prices.checkedAt is the date the prices were read.');
  if (typeof input.source !== 'string' || !input.source.trim() || input.source.length > 500) throw new TypeError('prices.source says where the prices come from.');
  const rate = (value, what) => { if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new TypeError(`${what} is a number of at least 0.`); };
  for (const field of ['cpuUsdPerSecond', 'includedMemoryMbPerCpu']) {
    if (!isObject(input[field])) throw new TypeError(`prices.${field} needs performance and shared.`);
    refuseUnknown(input[field], ['performance', 'shared'], `prices.${field}`);
    for (const kind of ['performance', 'shared']) rate(input[field][kind], `prices.${field}.${kind}`);
  }
  rate(input.memoryUsdPerGbSecond, 'prices.memoryUsdPerGbSecond');
  rate(input.volumeUsdPerGbSecond, 'prices.volumeUsdPerGbSecond');
  if (!isObject(input.regionMarkup)) throw new TypeError('prices.regionMarkup maps regions to a price factor.');
  for (const [region, factor] of Object.entries(input.regionMarkup)) {
    if (!REGION.test(region) || typeof factor !== 'number' || !Number.isFinite(factor) || factor <= 0) throw new TypeError('Each region markup is a region name and a factor above 0.');
  }
  return input;
}

/** USD per second for one machine: (cpus * cpu rate + memory above the included part * memory rate) * region markup. */
export function flyMachineRate(prices, guest, region) {
  const markup = prices.regionMarkup[region];
  if (markup === undefined) throw new TypeError(`The prices file has no markup for region ${region}.`);
  if (!guest || !['performance', 'shared'].includes(guest.cpuKind)) throw new TypeError('A metered machine has no known size.');
  const extraMb = Math.max(0, guest.memoryMb - guest.cpus * prices.includedMemoryMbPerCpu[guest.cpuKind]);
  return (guest.cpus * prices.cpuUsdPerSecond[guest.cpuKind] + extraMb / 1024 * prices.memoryUsdPerGbSecond) * markup;
}

/** USD per second for one volume: size * volume rate * region markup (the markup is applied to volumes too, to stay on the high side). */
export function flyVolumeRate(prices, sizeGb, region) {
  const markup = prices.regionMarkup[region];
  if (markup === undefined) throw new TypeError(`The prices file has no markup for region ${region}.`);
  if (!Number.isFinite(sizeGb)) throw new TypeError('A metered volume has no known size.');
  return sizeGb * prices.volumeUsdPerGbSecond * markup;
}

/** `<runId>_<jobId>` with dashes as underscores, cut to Fly's 30 characters. */
export function jobVolumeName(runId, jobId) { return `${runId}_${jobId}`.replace(/-/g, '_').slice(0, 30); }

function capText(value) {
  const bytes = Buffer.from(String(value ?? ''), 'utf8');
  return bytes.length > OUTPUT_CAP ? { text: bytes.subarray(0, OUTPUT_CAP).toString('utf8'), truncated: true } : { text: bytes.toString('utf8'), truncated: false };
}

function collectStrings(value, found, depth = 0) {
  if (depth > 8) return;
  if (typeof value === 'string') found.add(value);
  else if (value && typeof value === 'object') for (const child of Object.values(value)) collectStrings(child, found, depth + 1);
}

/** What counts as secret in a call's stdin: the whole text, each line, and each string value of a JSON line. */
function stdinSecrets(stdin) {
  if (typeof stdin !== 'string' || !stdin) return [];
  const found = new Set([stdin, stdin.trim()]);
  for (const line of stdin.split(/\r?\n/)) {
    if (line.trim()) found.add(line.trim());
    try { collectStrings(JSON.parse(line), found); } catch { /* not JSON: the line itself is enough */ }
  }
  return [...found].filter(value => value.length >= 8);
}

function redactText(text, secrets) {
  let out = String(text ?? '');
  for (const value of [...new Set(secrets)].filter(item => typeof item === 'string' && item.length >= 8).sort((a, b) => b.length - a.length)) out = out.split(value).join('[REDACTED]');
  return redact(out);
}

/**
 * Runs a program with an argument list (never a shell), feeds `input` on stdin and closes it, and keeps at most
 * `cap` bytes of each output stream. Output is never echoed. A timeout stops the program and throws.
 * Resolves `{ exitCode, stdout, stderr }` (plus `truncated: true` when output was cut) for any exit code.
 */
export function runCaptured(command, args, { env = process.env, input, timeoutMs = 300_000, cap = OUTPUT_CAP, label = 'The command' } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawn(command, args, { env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch { reject(new JobMachinesError('JOB_MACHINES_UNREACHABLE', `${label} could not be started.`)); return; }
    const out = [], err = [];
    let outBytes = 0, errBytes = 0, truncated = false, timedOut = false, settled = false;
    const keep = (list, chunk, used) => {
      const room = cap - used;
      if (room > 0) list.push(room >= chunk.length ? chunk : chunk.subarray(0, room));
      if (chunk.length > room) truncated = true;
      return used + chunk.length;
    };
    child.stdout.on('data', chunk => { outBytes = keep(out, chunk, outBytes); });
    child.stderr.on('data', chunk => { errBytes = keep(err, chunk, errBytes); });
    child.stdin.on('error', () => {});
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
      // A program it started may hold the output open: without this, `close` would wait for that one too.
      child.stdout.destroy(); child.stderr.destroy();
    }, timeoutMs);
    child.once('error', error => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(new JobMachinesError('JOB_MACHINES_UNREACHABLE', error.code === 'ENOENT' ? `${label} was not found; check that it is installed and on the PATH.` : `${label} could not be started.`));
    });
    child.once('close', code => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (timedOut) { reject(new JobMachinesError('JOB_MACHINES_UNREACHABLE', `${label} did not finish within ${timeoutMs} ms and was stopped.`)); return; }
      resolve({ exitCode: code ?? 1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), ...(truncated ? { truncated: true } : {}) });
    });
    child.stdin.end(input ?? '');
  });
}

function normalizeRun(result) {
  if (!isObject(result) || !Number.isInteger(result.exitCode)) throw new JobMachinesError('JOB_MACHINES_UNREACHABLE', 'A command runner gave no exit code.');
  return { exitCode: result.exitCode, stdout: String(result.stdout ?? ''), stderr: String(result.stderr ?? ''), ...(Number.isInteger(result.signal) ? { signal: result.signal } : {}),
    ...(result.truncated ? { truncated: true } : {}) };
}

/** The private journal: append-only lines, so a crash or a second writer never loses earlier records. */
class Journal {
  constructor(directory) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.path = join(directory, 'job-machines.jsonl');
    this.inventoryPath = join(directory, 'inventory.json');
    this.plan = null;
    this.intents = new Map();
    this.machines = new Map();
    this.volumes = new Map();
    this.volumeStates = new Map();
    if (existsSync(this.path)) {
      for (const line of readFileSync(this.path, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        let entry;
        try { entry = JSON.parse(line); } catch { continue; } // a line cut off by a crash
        if (entry?.schema === JOB_MACHINES_SCHEMA) this.apply(entry);
      }
    }
    this.inventory = null;
    try {
      const saved = JSON.parse(readFileSync(this.inventoryPath, 'utf8'));
      if (saved?.schema === JOB_MACHINES_INVENTORY_SCHEMA) this.inventory = saved;
    } catch { /* no inventory yet */ }
  }
  apply(entry) {
    // firstSeenAt: when this journal first heard of the resource (a list begun earlier cannot prove it gone).
    const merge = (map, id, record) => {
      const old = map.get(id) ?? { id, firstSeenAt: entry.at };
      const next = { ...old };
      for (const [key, value] of Object.entries(record ?? {})) if (value !== null && value !== undefined) next[key] = value;
      map.set(id, next);
    };
    if (entry.kind === 'plan') this.plan ??= entry.plan;
    else if (entry.kind === 'intent') this.intents.set(entry.key, entry);
    else if (entry.kind === 'machine') merge(this.machines, entry.id, entry.record);
    else if (entry.kind === 'volume') merge(this.volumes, entry.id, entry.record);
    else if (entry.kind === 'gone') {
      const map = entry.resource === 'machine' ? this.machines : this.volumes;
      if (!map.get(entry.id)?.goneAt) merge(map, entry.id, { goneAt: entry.at });
    } else if (entry.kind === 'seen-again') {
      // A list begun after the gone mark still shows it: it was not gone, so it counts again until a confirmed deletion.
      const map = entry.resource === 'machine' ? this.machines : this.volumes;
      const old = map.get(entry.id);
      if (old?.goneAt) { const next = { ...old }; delete next.goneAt; map.set(entry.id, next); }
    } else if (entry.kind === 'volume-state') this.volumeStates.set(entry.id, { attachedMachineId: entry.attachedMachineId ?? null, since: entry.since });
  }
  append(kind, body, at) {
    const entry = { schema: JOB_MACHINES_SCHEMA, at, kind, ...body };
    const fd = openSync(this.path, 'a+', 0o600);
    try {
      // A line cut off by a crash has no line end: without one here it would swallow this entry too.
      const last = Buffer.alloc(1), { size } = fstatSync(fd);
      const cut = size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 10;
      writeSync(fd, `${cut ? '\n' : ''}${JSON.stringify(entry)}\n`); fsyncSync(fd);
    } finally { closeSync(fd); }
    this.apply(entry);
    return entry;
  }
  saveInventory(inventory) {
    const temporary = `${this.inventoryPath}.${secret().slice(0, 16)}.next`;
    writeFileSync(temporary, JSON.stringify(inventory), { mode: 0o600 });
    replaceFile(temporary, this.inventoryPath);
    this.inventory = inventory;
  }
}

function normalizeFlyMachine(raw) {
  if (!isObject(raw) || typeof raw.id !== 'string' || !MACHINE_ID.test(raw.id)) throw new JobMachinesError('JOB_MACHINES_UNREACHABLE', 'Fly returned a machine without a usable id.');
  const config = isObject(raw.config) ? raw.config : {};
  const metadata = isObject(config.metadata) ? { ...config.metadata } : {};
  const guest = isObject(config.guest) ? { cpuKind: config.guest.cpu_kind, cpus: config.guest.cpus, memoryMb: config.guest.memory_mb } : null;
  const volume = metadata['factory.volume'] && metadata['factory.volume'] !== 'none' ? metadata['factory.volume'] : config.mounts?.[0]?.volume ?? null;
  return { id: raw.id, name: raw.name ?? null, state: raw.state ?? 'unknown', region: raw.region ?? null, createdAt: raw.created_at ?? null,
    run: metadata['factory.run'] ?? null, job: metadata['factory.job'] ?? null, deadline: metadata['factory.deadline'] ?? null, volumeId: volume,
    image: config.image ?? null, guest, metadata };
}

function normalizeFlyVolume(raw) {
  if (!isObject(raw) || typeof raw.id !== 'string' || !MACHINE_ID.test(raw.id)) throw new JobMachinesError('JOB_MACHINES_UNREACHABLE', 'Fly returned a volume without a usable id.');
  return { id: raw.id, name: raw.name ?? null, state: raw.state ?? 'created', region: raw.region ?? null, sizeGb: raw.size_gb ?? null,
    attachedMachineId: raw.attached_machine_id || null, createdAt: raw.created_at ?? null };
}

/** Fly: the Machines API through fetch, flyctl for the rest. */
class FlyProvider {
  kind = 'fly';
  priced = true;
  constructor(owner) { this.owner = owner; }
  get app() { return this.owner.plan.app; }
  refusal(response, what) {
    const detail = this.owner.flyDetail(response);
    const text = `${detail} ${response.text}`;
    if (LIMIT_TEXT.test(text)) return new JobMachinesError('JOB_MACHINES_LIMIT', `Fly refused the ${what}: the organization reached its machine limit${detail ? ` (${detail})` : ''}.`, { status: response.status, definite: true });
    if (CAPACITY_TEXT.test(text)) return new JobMachinesError('JOB_MACHINES_CAPACITY', `Fly has no room for the ${what} in this region${detail ? ` (${detail})` : ''}.`, { status: response.status, definite: true });
    // A time-out or a conflict (the name is taken, perhaps by this very call) does not say that nothing was made.
    const unclear = response.status === 408 || response.status === 409;
    if (response.status >= 400 && response.status < 500 && !unclear) return new JobMachinesError('JOB_MACHINES_REFUSED', `Fly refused the ${what} (HTTP ${response.status}${detail ? `: ${detail}` : ''}).`, { status: response.status, definite: true });
    return new JobMachinesError('JOB_MACHINES_UNREACHABLE', `Fly answered HTTP ${response.status} to the ${what}${detail ? ` (${detail})` : ''}.`, { status: response.status });
  }
  unexpected(response, what) { return new JobMachinesError('JOB_MACHINES_UNREACHABLE', `Fly answered HTTP ${response.status} to ${what}.`, { status: response.status }); }
  async appExists() {
    const response = await this.owner.api('GET', '');
    if (response.status === 200) return true;
    if (response.status === 404) return false;
    throw this.unexpected(response, 'the app lookup');
  }
  async createApp() {
    const result = await this.owner.runFly(['apps', 'create', this.app, '--org', this.owner.plan.org], { timeoutMs: 120_000 });
    if (result.exitCode !== 0) throw new JobMachinesError('JOB_MACHINES_UNREACHABLE', `flyctl apps create failed (exit ${result.exitCode}).`);
  }
  async createVolume({ name, region, sizeGb, guest }) {
    const response = await this.owner.api('POST', '/volumes', { timeoutMs: 120_000, body: { name, region, size_gb: sizeGb, encrypted: true,
      auto_backup_enabled: false, compute: { cpu_kind: guest.cpuKind, cpus: guest.cpus, memory_mb: guest.memoryMb } } });
    if (response.status === 200 || response.status === 201) return normalizeFlyVolume(response.json);
    throw this.refusal(response, 'volume');
  }
  async createMachine({ name, region, config }) {
    const response = await this.owner.api('POST', '/machines', { timeoutMs: 300_000, body: { name, region, config } });
    if (response.status === 200 || response.status === 201) return normalizeFlyMachine(response.json);
    throw this.refusal(response, 'machine');
  }
  async getMachine(id) {
    const response = await this.owner.api('GET', `/machines/${id}`);
    if (response.status === 200) return normalizeFlyMachine(response.json);
    if (response.status === 404) return null;
    throw this.unexpected(response, `the machine ${id} lookup`);
  }
  async deleteMachine(id) {
    const response = await this.owner.api('DELETE', `/machines/${id}?force=true`, { timeoutMs: 60_000 });
    if (response.status >= 200 && response.status < 300) return { alreadyGone: false };
    if (response.status === 404) return { alreadyGone: true };
    throw this.unexpected(response, `deleting machine ${id}`);
  }
  async getVolume(id) {
    const response = await this.owner.api('GET', `/volumes/${id}`);
    if (response.status === 200) return normalizeFlyVolume(response.json);
    if (response.status === 404) return null;
    throw this.unexpected(response, `the volume ${id} lookup`);
  }
  async deleteVolume(id) {
    const response = await this.owner.api('DELETE', `/volumes/${id}`, { timeoutMs: 60_000 });
    if (response.status >= 200 && response.status < 300) return { deleted: true };
    if (response.status === 404) return { deleted: true, alreadyGone: true };
    return { deleted: false, refused: this.owner.flyDetail(response) || `HTTP ${response.status}` };
  }
  async listMachines() {
    const response = await this.owner.api('GET', '/machines');
    if (response.status !== 200 || !Array.isArray(response.json)) throw this.unexpected(response, 'the machine list');
    return response.json.map(normalizeFlyMachine);
  }
  /** Machines that are already deleted (Fly keeps them in this list), with `goneAt`: the last time Fly changed them. */
  async listDeletedMachines() {
    const response = await this.owner.api('GET', '/machines?include_deleted=true');
    if (response.status !== 200 || !Array.isArray(response.json)) throw this.unexpected(response, 'the list of deleted machines');
    return response.json.map(raw => ({ ...normalizeFlyMachine(raw), goneAt: raw.updated_at ?? null })).filter(m => !notGone(m));
  }
  async listVolumes() {
    const response = await this.owner.api('GET', '/volumes');
    if (response.status !== 200 || !Array.isArray(response.json)) throw this.unexpected(response, 'the volume list');
    return response.json.map(normalizeFlyVolume);
  }
  async exec(id, argv, { stdin, timeoutS, secrets }) {
    const body = { command: argv, timeout: timeoutS };
    if (stdin !== undefined) body.stdin = stdin;
    const response = await this.owner.api('POST', `/machines/${id}/exec`, { body, timeoutMs: (timeoutS + 15) * 1000, retry: false, secrets });
    if (response.status !== 200 || !isObject(response.json)) {
      const detail = this.owner.flyDetail(response, secrets);
      throw new JobMachinesError('JOB_MACHINES_UNREACHABLE', `Fly exec on machine ${id} answered HTTP ${response.status}${detail ? ` (${detail})` : ''}.`, { status: response.status });
    }
    // Fly leaves exit_code out when it is 0. A command ended by a signal (out of memory, its timeout) is a failure
    // even without an exit code: 128 + the signal number, as a shell reports it.
    const { exit_code: exitCode, exit_signal: signal, stdout, stderr } = response.json;
    const killed = Number.isInteger(signal) && signal > 0;
    const code = Number.isInteger(exitCode) && exitCode !== 0 ? exitCode : killed ? 128 + signal : Number.isInteger(exitCode) ? exitCode : 0;
    return { exitCode: code, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), ...(killed ? { signal } : {}) };
  }
  async execSsh(id, argv, { stdin, timeoutS }) {
    return this.owner.runFly(['ssh', 'console', '--app', this.app, '--machine', id, '--quiet', '-C', argv.join(' ')], { input: stdin ?? '', timeoutMs: timeoutS * 1000 });
  }
  async fetchFile(id, remotePath, localPath, { timeoutMs }) {
    return (await this.owner.runFly(['ssh', 'sftp', 'get', remotePath, localPath, '--app', this.app, '--machine', id, '--quiet'], { timeoutMs })).exitCode === 0;
  }
  async putFile(id, localPath, remotePath, { timeoutMs }) {
    return (await this.owner.runFly(['ssh', 'sftp', 'put', localPath, remotePath, '--app', this.app, '--machine', id, '--quiet'], { timeoutMs })).exitCode === 0;
  }
}

const DOCKER_STATES = { running: 'started', created: 'created', restarting: 'starting', paused: 'suspended', removing: 'destroying', exited: 'destroyed', dead: 'destroyed' };
const dockerTime = value => { const ms = Date.parse(value ?? ''); return Number.isFinite(ms) ? iso(ms) : null; };

/** The local Docker, for rehearsals: privileged containers with their own Docker inside. No regions, no prices. */
class DockerProvider {
  kind = 'docker';
  priced = false;
  constructor(owner) { this.owner = owner; }
  get app() { return this.owner.plan.app; }
  run(args, options) { return this.owner.runDocker(args, options); }
  failure(result, what, definite = true) {
    const detail = redactText(result.stderr.trim().slice(0, 300), this.owner.secrets());
    return new JobMachinesError('JOB_MACHINES_REFUSED', `docker could not ${what}${detail ? `: ${detail}` : ''}.`, { definite });
  }
  async appExists() { return true; }
  async createApp() {}
  async createVolume({ name, region, runId, jobId }) {
    const result = await this.run(['volume', 'create', '--label', `factory.app=${this.app}`, '--label', `factory.run=${runId}`, '--label', `factory.job=${jobId}`,
      '--label', `factory.region=${region}`, name]);
    if (result.exitCode !== 0) throw this.failure(result, 'create the volume');
    return { id: name, name, state: 'created', region, sizeGb: null, attachedMachineId: null, createdAt: iso(this.owner.clock()) };
  }
  async createMachine({ name, region, config, runId, jobId }) {
    const args = ['run', '-d', '--privileged', '--cgroupns=private', '--name', name, '--label', `factory.run=${runId}`, '--label', `factory.job=${jobId}`,
      '--label', `factory.app=${this.app}`, '--label', `factory.region=${region}`];
    const labels = Object.entries(config.metadata).filter(([key]) => key !== 'factory.run' && key !== 'factory.job');
    for (const [key, value] of [...labels.filter(([key]) => key.startsWith('factory.')), ...labels.filter(([key]) => !key.startsWith('factory.'))]) args.push('--label', `${key}=${value}`);
    for (const mount of config.mounts ?? []) args.push('-v', `${mount.volume}:${mount.path}`);
    for (const [key, value] of Object.entries(config.env)) args.push('-e', `${key}=${value}`);
    args.push(config.image);
    // A failed `docker run` may still have created the container, so its outcome is unknown, not refused.
    const result = await this.run(args, { timeoutMs: 300_000 });
    if (result.exitCode !== 0) throw this.failure(result, 'start the container', false);
    const id = result.stdout.trim().split('\n').pop().trim();
    return (await this.getMachine(id)) ?? { id, name, state: 'created', region, createdAt: iso(this.owner.clock()), run: runId, job: jobId,
      deadline: config.metadata['factory.deadline'], volumeId: config.mounts?.[0]?.volume ?? null, image: config.image, guest: null, metadata: config.metadata };
  }
  normalize(container) {
    const labels = container.Config?.Labels ?? {};
    const status = container.State?.Status ?? 'unknown';
    const volume = labels['factory.volume'] && labels['factory.volume'] !== 'none' ? labels['factory.volume'] : (container.Mounts ?? []).find(m => m.Type === 'volume')?.Name ?? null;
    return { id: container.Id, name: String(container.Name ?? '').replace(/^\//, ''), state: DOCKER_STATES[status] ?? status, region: labels['factory.region'] ?? 'local',
      createdAt: dockerTime(container.Created), run: labels['factory.run'] ?? null, job: labels['factory.job'] ?? null, deadline: labels['factory.deadline'] ?? null,
      volumeId: volume, image: container.Config?.Image ?? null, guest: null, metadata: { ...labels }, ...(status === 'exited' || status === 'dead' ? { lingering: true } : {}) };
  }
  async inspect(args, what) {
    const result = await this.run(args);
    if (result.exitCode !== 0) {
      if (/no such/i.test(result.stderr)) return [];
      throw this.failure(result, what, false);
    }
    try { return JSON.parse(result.stdout); } catch { throw new JobMachinesError('JOB_MACHINES_UNREACHABLE', `docker gave unreadable output while it tried to ${what}.`); }
  }
  async getMachine(id) {
    const [container] = await this.inspect(['inspect', '--type', 'container', id], 'inspect the container');
    return container ? this.normalize(container) : null;
  }
  async deleteMachine(id) {
    const result = await this.run(['rm', '-f', id]);
    if (result.exitCode === 0) return { alreadyGone: false };
    if (/no such container/i.test(result.stderr)) return { alreadyGone: true };
    throw this.failure(result, 'remove the container', false);
  }
  async getVolume(id) {
    const [volume] = await this.inspect(['volume', 'inspect', id], 'inspect the volume');
    return volume ? { id: volume.Name, name: volume.Name, state: 'created', region: volume.Labels?.['factory.region'] ?? 'local', sizeGb: null, attachedMachineId: null, createdAt: dockerTime(volume.CreatedAt) } : null;
  }
  async deleteVolume(id) {
    const result = await this.run(['volume', 'rm', id]);
    if (result.exitCode === 0) return { deleted: true };
    if (/no such volume/i.test(result.stderr)) return { deleted: true, alreadyGone: true };
    return { deleted: false, refused: redactText(result.stderr.trim().slice(0, 300), this.owner.secrets()) };
  }
  async listMachines() {
    const result = await this.run(['ps', '-a', '--no-trunc', '--filter', `label=factory.app=${this.app}`, '--format', '{{.ID}}']);
    if (result.exitCode !== 0) throw this.failure(result, 'list containers', false);
    const ids = result.stdout.split('\n').map(line => line.trim()).filter(Boolean);
    return ids.length ? (await this.inspect(['inspect', '--type', 'container', ...ids], 'inspect containers')).map(c => this.normalize(c)) : [];
  }
  async listVolumes() {
    const result = await this.run(['volume', 'ls', '--filter', `label=factory.app=${this.app}`, '--format', '{{.Name}}']);
    if (result.exitCode !== 0) throw this.failure(result, 'list volumes', false);
    const names = result.stdout.split('\n').map(line => line.trim()).filter(Boolean);
    if (!names.length) return [];
    return (await this.inspect(['volume', 'inspect', ...names], 'inspect volumes')).map(v => ({ id: v.Name, name: v.Name, state: 'created',
      region: v.Labels?.['factory.region'] ?? 'local', sizeGb: null, attachedMachineId: null, createdAt: dockerTime(v.CreatedAt) }));
  }
  async exec(id, argv, { stdin, timeoutS }) { return this.run(['exec', '-i', id, ...argv], { input: stdin ?? '', timeoutMs: timeoutS * 1000 }); }
  async execSsh(id, argv, options) { return this.exec(id, argv, options); }
  async fetchFile(id, remotePath, localPath, { timeoutMs }) { return (await this.run(['cp', `${id}:${remotePath}`, localPath], { timeoutMs })).exitCode === 0; }
  async putFile(id, localPath, remotePath, { timeoutMs }) { return (await this.run(['cp', localPath, `${id}:${remotePath}`], { timeoutMs })).exitCode === 0; }
}

const PROVIDER_METHODS = ['appExists', 'createApp', 'createVolume', 'createMachine', 'getMachine', 'deleteMachine', 'getVolume', 'deleteVolume',
  'listMachines', 'listVolumes', 'exec', 'execSsh', 'fetchFile', 'putFile'];

/**
 * Disposable job machines for one app (and, with a full plan, one run).
 *
 * `plan` is a full plan (see validateJobMachinePlan) to create machines, or just `{ app, appPattern, org?, runId? }`
 * to list, sweep, meter and stop. `backend` is 'fly', 'docker', or an object with the methods in PROVIDER_METHODS
 * (the same shapes the built-in backends use; for tests and fakes), and optionally `listDeletedMachines`. `flyRunner` and `dockerRunner` replace the
 * built-in runners: `(args, { input, timeoutMs, env }) => { exitCode, stdout, stderr }`.
 */
export class FlyJobMachines {
  constructor({ directory, plan, backend = 'fly', flujoCloudPath, flyCommand = 'flyctl', dockerCommand = 'docker', flyRunner, dockerRunner,
    env = process.env, fetchImpl = globalThis.fetch, clock = () => Date.now(), sleep = defaultSleep, onEvent = () => {},
    apiBase = 'https://api.machines.dev/v1', createGapMs = 1100 } = {}) {
    if (typeof directory !== 'string' || !isAbsolute(directory)) throw new TypeError('An absolute private folder for the job machine journal is required.');
    const full = isObject(plan) && Object.keys(plan).some(key => !['app', 'appPattern', 'org', 'runId'].includes(key));
    this.plan = full ? validateJobMachinePlan(plan) : validateJobMachineScope(plan);
    this.full = full;
    this.pattern = compileAppPattern(this.plan.appPattern);
    if (flujoCloudPath !== undefined && flujoCloudPath !== null && !isAbsolute(String(flujoCloudPath))) throw new TypeError('Select the absolute flujo-cloud folder.');
    let base;
    try { base = new URL(apiBase); } catch { throw new TypeError('apiBase is the Machines API address.'); }
    if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.search) throw new TypeError('apiBase is a plain http(s) address.');
    if (!isInt(createGapMs, 0, 60_000)) throw new TypeError('createGapMs is a whole number of milliseconds from 0 to 60000.');
    if (typeof clock !== 'function' || typeof sleep !== 'function' || typeof onEvent !== 'function') throw new TypeError('clock, sleep and onEvent are functions.');
    Object.assign(this, { directory, flujoCloudPath: flujoCloudPath ?? null, flyCommand, dockerCommand, env, fetchImpl, clock, sleep, onEvent,
      apiBase: apiBase.replace(/\/+$/, ''), createGapMs });
    this.flyRunner = typeof flyRunner === 'function' ? flyRunner : flyRunner?.run ? flyRunner.run.bind(flyRunner) : null;
    this.dockerRunner = typeof dockerRunner === 'function' ? dockerRunner : dockerRunner?.run ? dockerRunner.run.bind(dockerRunner) : null;
    this.journal = new Journal(directory);
    if (this.journal.plan) {
      if (this.journal.plan.app !== this.plan.app) throw new TypeError('This folder holds the journal of another app; use a new folder.');
      if (this.full && JSON.stringify(this.journal.plan) !== JSON.stringify(this.plan)) throw new TypeError('This folder holds the journal of a different plan; use a new folder for a new plan.');
    } else if (this.full) this.journal.append('plan', { plan: this.plan }, this.now());
    if (backend === 'fly') this.provider = new FlyProvider(this);
    else if (backend === 'docker') this.provider = new DockerProvider(this);
    else if (isObject(backend) && PROVIDER_METHODS.every(name => typeof backend[name] === 'function')) {
      this.provider = backend;
      this.provider.kind ??= 'custom';
      this.provider.priced ??= true;
    } else throw new TypeError(`backend is 'fly', 'docker' or an object with ${PROVIDER_METHODS.join(', ')}.`);
    this.active = new Set();
    this.createChain = Promise.resolve();
    this.creating = 0;    // creates asked for and not over yet
    this.stopping = 0;    // stopAll calls under way: no create starts
    this.stopCount = 0;   // a create asked for before a stopAll does not start after it either
    this.lastCreateAt = -Infinity;
    this.token = null;
    this.tokenRead = null;
    this.tokenSource = null;
    this.lastRefusalAt = null;
    this.upstream = null;
  }

  now() { return iso(this.clock()); }
  /** The run this folder's journal belongs to (its intents and records), even for an instance opened with a scope only. */
  get journalRun() { return this.journal.plan?.runId ?? this.plan.runId; }
  emit(type, body = {}) {
    try { this.onEvent({ type: `job-machines.${type}`, at: this.now(), app: this.plan.app, ...body }); } catch { /* a listener never stops the work */ }
  }
  secrets(extra = []) { return [this.token, this.env?.FLY_API_TOKEN, ...extra]; }
  cleanError(error, secrets = []) {
    if (error instanceof TypeError) return new TypeError(redactText(error.message, this.secrets(secrets)));
    const code = typeof error?.code === 'string' && error.code.startsWith('JOB_MACHINES_') ? error.code : 'JOB_MACHINES_UNREACHABLE';
    return new JobMachinesError(code, redactText(error?.message ?? 'The provider call failed.', this.secrets(secrets)), { status: error?.status, definite: Boolean(error?.definite) });
  }
  flyDetail(response, secrets = []) {
    const text = response.json?.error ?? response.json?.message ?? '';
    return text ? redactText(String(text).slice(0, 300), this.secrets(secrets)) : '';
  }

  async runFly(args, { input, timeoutMs = 300_000 } = {}) {
    const label = `flyctl ${args.slice(0, 2).join(' ')}`;
    if (this.flyRunner) {
      try { return normalizeRun(await this.flyRunner(args, { input, timeoutMs, env: this.env })); }
      catch (error) { throw this.cleanError(error, stdinSecrets(input)); }
    }
    if (this.flujoCloudPath) {
      this.upstream ??= await loadFlujoCloudInfrastructure({ directory: this.flujoCloudPath, binary: this.flyCommand, env: this.env, cwd: this.directory });
      try { return { exitCode: 0, stdout: String(await this.upstream.run(args, { input: input ?? '', timeoutMs }) ?? ''), stderr: '' }; }
      catch (error) {
        // flujo-cloud's runner withholds Fly's output; only the exit code comes through.
        const exit = /\(exit (\d+)\)/.exec(String(error?.message ?? ''));
        if (exit) return { exitCode: Number(exit[1]), stdout: '', stderr: '' };
        if (/timed out/i.test(String(error?.message ?? ''))) throw new JobMachinesError('JOB_MACHINES_UNREACHABLE', `${label} did not finish within ${timeoutMs} ms.`);
        throw new JobMachinesError('JOB_MACHINES_UNREACHABLE', `${label} could not run.`);
      }
    }
    return runCaptured(this.flyCommand, args, { env: this.env, input, timeoutMs, label });
  }
  async runDocker(args, { input, timeoutMs = 120_000 } = {}) {
    if (this.dockerRunner) {
      try { return normalizeRun(await this.dockerRunner(args, { input, timeoutMs, env: this.env })); }
      catch (error) { throw this.cleanError(error, stdinSecrets(input)); }
    }
    return runCaptured(this.dockerCommand, args, { env: this.env, input, timeoutMs, label: `docker ${args[0]}` });
  }

  async flyToken() {
    if (this.token) return this.token;
    // One read at a time: requests running side by side share it.
    this.tokenRead ??= this.readToken().finally(() => { this.tokenRead = null; });
    return this.tokenRead;
  }
  async readToken() {
    const fromEnv = typeof this.env?.FLY_API_TOKEN === 'string' && this.env.FLY_API_TOKEN.trim() ? this.env.FLY_API_TOKEN : null;
    let raw = fromEnv;
    if (!raw) {
      let result;
      try { result = await this.runFly(['auth', 'token', '--quiet'], { timeoutMs: 60_000 }); }
      catch { throw new JobMachinesError('JOB_MACHINES_AUTH', 'Could not read a Fly token: flyctl auth token did not run. Log in with flyctl or set FLY_API_TOKEN.'); }
      if (result.exitCode !== 0) throw new JobMachinesError('JOB_MACHINES_AUTH', `Could not read a Fly token: flyctl auth token failed (exit ${result.exitCode}). Log in with flyctl or set FLY_API_TOKEN.`);
      raw = result.stdout;
    }
    const token = String(raw).trim();
    if (token.length < 20 || token.length > 16_384 || /[\r\n]/.test(token)) throw new JobMachinesError('JOB_MACHINES_AUTH', 'The Fly login did not give a usable token.');
    this.token = token;
    this.tokenSource = fromEnv ? 'environment' : 'flyctl';
    this.emit('token-read', { source: this.tokenSource });
    return token;
  }

  /**
   * One Machines API call for this app. 401 or 403 (Fly refusing the token): read the token again (at most once a
   * minute) and retry once. A token from FLY_API_TOKEN cannot be read again, so a 403 for it fails at once.
   */
  async api(method, path, { body, timeoutMs = 60_000, retry = method !== 'POST', secrets = [] } = {}) {
    if (!this.pattern.test(this.plan.app)) throw new TypeError('The app no longer matches its pattern.');
    const url = `${this.apiBase}/apps/${encodeURIComponent(this.plan.app)}${path}`;
    const label = `${method} ${path.split('?')[0] || '/'}`;
    let tries = 0;
    for (;;) {
      tries++;
      const token = await this.flyToken();
      let response;
      try {
        response = await this.fetchImpl(url, { method, redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
          headers: { Authorization: token.startsWith('FlyV1 ') ? token : `Bearer ${token}`, Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
          body: body === undefined ? undefined : JSON.stringify(body) });
      } catch {
        if (retry && tries < 3) { await this.sleep(1000 * 2 ** (tries - 1)); continue; }
        throw new JobMachinesError('JOB_MACHINES_UNREACHABLE', `The Fly Machines API could not be reached (${label}).`);
      }
      const status = response.status;
      let text = '';
      try { text = String(await response.text()); } catch { text = ''; }
      if (text.length > 8 * OUTPUT_CAP) throw new JobMachinesError('JOB_MACHINES_UNREACHABLE', `Fly gave an oversized answer to ${label}.`);
      if (status === 401 || status === 403) {
        // A request sent with a token that was already replaced just tries again with the new one.
        if (token !== this.token) { tries--; continue; }
        if (status === 403 && this.tokenSource === 'environment') {
          throw new JobMachinesError('JOB_MACHINES_AUTH', 'Fly refused the token from FLY_API_TOKEN (HTTP 403); it cannot be read again. Set a working token or unset FLY_API_TOKEN to use the flyctl login.', { status });
        }
        const now = this.clock();
        if (this.lastRefusalAt !== null && now - this.lastRefusalAt < AUTH_WINDOW_MS) {
          throw new JobMachinesError('JOB_MACHINES_AUTH', 'Fly refused the token twice within a minute; treat Fly as unreachable for now.', { status });
        }
        this.lastRefusalAt = now;
        this.token = null;
        tries--;
        continue;
      }
      if ((status === 429 || (status >= 500 && retry)) && tries < 4) { await this.sleep(1000 * 2 ** (tries - 1)); continue; }
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch { json = null; }
      const answer = { status, text: redactText(text.slice(0, 2000), this.secrets(secrets)), json };
      if (status >= 500 || status === 429) {
        const detail = this.flyDetail(answer, secrets);
        throw new JobMachinesError('JOB_MACHINES_UNREACHABLE', `Fly answered HTTP ${status} to ${label}${detail ? ` (${detail})` : ''}.`, { status });
      }
      return answer;
    }
  }

  async createGap() {
    const wait = this.lastCreateAt + this.createGapMs - this.clock();
    if (wait > 0) await this.sleep(wait);
    this.lastCreateAt = this.clock();
  }

  /** Journals `key` as running, runs `operation`, then journals the outcome. A refused call is `failed`, an unclear one `unknown`. */
  async intent(key, extra, operation, { reopen = false, settle } = {}) {
    const prior = this.journal.intents.get(key);
    if (!reopen && prior && (prior.state === 'running' || prior.state === 'unknown')) throw new Error(`The provider call ${key} is still open; it must be reconciled first.`);
    this.active.add(key);
    this.journal.append('intent', { key, state: 'running', ...extra }, this.now());
    this.emit('intent', { key, state: 'running' });
    try {
      const result = await operation();
      const state = settle ? settle(result) : 'succeeded';
      this.journal.append('intent', { key, state, ...extra, result }, this.now());
      this.emit('intent', { key, state });
      return result;
    } catch (error) {
      const state = error?.definite ? 'failed' : 'unknown';
      this.journal.append('intent', { key, state, ...extra, error: { code: error?.code ?? null, message: redactText(error?.message ?? '', this.secrets()) } }, this.now());
      this.emit('intent', { key, state, code: error?.code ?? null });
      throw error;
    } finally { this.active.delete(key); }
  }

  recordGone(resource, id) {
    const map = resource === 'machine' ? this.journal.machines : this.journal.volumes;
    if (!map.get(id)?.goneAt) this.journal.append('gone', { resource, id }, this.now());
  }

  /** Reads every machine and volume of the app, records new and vanished ones in the journal, and saves the inventory. */
  async inventory() {
    const listedFrom = this.clock();
    const [machines, volumes] = await Promise.all([this.provider.listMachines(), this.provider.listVolumes()]);
    const at = this.clock();
    // Only a resource known well before this list began can be called gone because the list lacks it.
    const settled = record => { const first = Date.parse(record.firstSeenAt ?? ''); return Number.isFinite(first) && first < listedFrom - SETTLE_MS; };
    const live = new Map(machines.filter(notGone).map(m => [m.id, m]));
    for (const volume of volumes) {
      const viaMachine = [...live.values()].find(m => m.volumeId === volume.id)?.id ?? null;
      volume.attachedMachineId = volume.attachedMachineId && live.has(volume.attachedMachineId) ? volume.attachedMachineId : viaMachine;
    }
    // A gone mark older than this list, yet the list shows the resource: reopen it.
    const markedBefore = record => Boolean(record?.goneAt) && Date.parse(record.goneAt) < listedFrom;
    for (const m of live.values()) {
      if (markedBefore(this.journal.machines.get(m.id))) this.journal.append('seen-again', { resource: 'machine', id: m.id }, iso(at));
      if (!this.journal.machines.has(m.id)) {
        this.journal.append('machine', { id: m.id, record: { name: m.name, run: m.run, job: m.job, region: m.region, guest: m.guest, createdAt: m.createdAt,
          hardDeadline: m.deadline, volumeId: m.volumeId, source: 'inventory' } }, iso(at));
      }
    }
    const liveVolumes = volumes.filter(notGone);
    // A volume seen here for the first time without a machine: the machine that used it last may have ended just now.
    let deleted = null;
    const unusedSince = async v => {
      const created = Date.parse(v.createdAt ?? '');
      if (!Number.isFinite(created)) return iso(at);
      if (!this.provider.listDeletedMachines) return v.createdAt;
      try { deleted ??= await this.provider.listDeletedMachines(); } catch { return iso(at); }
      return iso(Math.max(created, ...deleted.filter(m => m.volumeId === v.id).map(m => Date.parse(m.goneAt ?? '') || at)));
    };
    for (const v of liveVolumes) {
      if (markedBefore(this.journal.volumes.get(v.id))) this.journal.append('seen-again', { resource: 'volume', id: v.id }, iso(at));
      if (!this.journal.volumes.has(v.id)) {
        const owner = v.attachedMachineId ? live.get(v.attachedMachineId) : null;
        this.journal.append('volume', { id: v.id, record: { name: v.name, run: owner?.run ?? null, job: owner?.job ?? null, region: v.region, sizeGb: v.sizeGb,
          createdAt: v.createdAt, source: 'inventory' } }, iso(at));
      }
      const before = this.journal.volumeStates.get(v.id);
      const attached = v.attachedMachineId ?? null;
      if (!before || before.attachedMachineId !== attached) {
        const since = before || attached ? iso(at) : await unusedSince(v);
        this.journal.append('volume-state', { id: v.id, attachedMachineId: attached, since }, iso(at));
      }
    }
    // A list that leaves a resource out is not proof enough (one flaky list would stop the meter for good): a direct
    // lookup must confirm it (not found, or destroyed). A lookup that fails leaves the resource as it was.
    const confirmGone = async (resource, id) => {
      let found;
      try { found = resource === 'machine' ? await this.provider.getMachine(id) : await this.provider.getVolume(id); } catch { return; }
      if (!found || GONE_STATES.has(found.state)) this.recordGone(resource, id);
    };
    for (const [id, record] of [...this.journal.machines]) if (!record.goneAt && !live.has(id) && settled(record)) await confirmGone('machine', id);
    const liveVolumeIds = new Set(liveVolumes.map(v => v.id));
    for (const [id, record] of [...this.journal.volumes]) if (!record.goneAt && !liveVolumeIds.has(id) && settled(record)) await confirmGone('volume', id);
    const inventory = { schema: JOB_MACHINES_INVENTORY_SCHEMA, at: iso(at), app: this.plan.app, machines, volumes };
    this.journal.saveInventory(inventory);
    return inventory;
  }

  scoped(inventory, all) {
    if (all || !this.plan.runId) return { machines: inventory.machines.filter(notGone), volumes: inventory.volumes.filter(notGone) };
    const runId = this.plan.runId;
    const machines = inventory.machines.filter(m => m.run === runId && notGone(m));
    const ids = new Set(machines.map(m => m.id));
    // A volume no machine uses and no record ties to a run belongs to this run when its name has the run's prefix
    // (`<run>_`), so a stop of the run finds its orphans without the run's journal. Run ids that share a prefix
    // (run-1, run-1-b) may then also take each other's orphan volumes; that only errs on the side of deleting garbage.
    const prefix = jobVolumeName(runId, '');
    const byName = v => !v.attachedMachineId && (this.journal.volumes.get(v.id)?.run ?? null) === null && typeof v.name === 'string' && v.name.startsWith(prefix);
    const volumes = inventory.volumes.filter(v => notGone(v) && (this.journal.volumes.get(v.id)?.run === runId || ids.has(v.attachedMachineId) || byName(v)));
    return { machines, volumes };
  }

  /**
   * Settles calls a crash left `running` or `unknown`, by name and run in the inventory, before any new call.
   * Deletes are safe to repeat, so only cleanup calls (sweep) finish them; creates never wait for them.
   * Only the run itself (a full plan) settles its volume and machine creates: a list, sweep or stop from another
   * process cannot know whether the run still has that create in flight, and a wrong `failed` would make the
   * resumed run create a second machine for the same job.
   */
  async reconcile({ destroys = false } = {}) {
    const open = [...this.journal.intents.values()].filter(i => (i.state === 'running' || i.state === 'unknown') && !this.active.has(i.key)
      && (destroys || !i.key.endsWith('.destroy')) && (this.full || !(i.key.endsWith('.volume') || i.key.endsWith('.machine'))));
    if (!open.length) return;
    const inventory = await this.inventory();
    for (const entry of open) {
      const { key } = entry;
      const base = { key, region: entry.region, name: entry.name, requestedAt: entry.requestedAt, hardDeadline: entry.hardDeadline, reconciled: true };
      if (key === 'app.create') {
        const exists = await this.provider.appExists();
        this.journal.append('intent', { ...base, state: exists ? 'succeeded' : 'failed', ...(exists ? { result: { app: this.plan.app } } : {}) }, this.now());
      } else if (key.endsWith('.volume')) {
        const job = key.slice(0, -'.volume'.length);
        const found = inventory.volumes.filter(v => v.name === entry.name && notGone(v) && !this.journal.volumes.get(v.id)?.released);
        for (const v of found) this.journal.append('volume', { id: v.id, record: { name: v.name, run: this.journalRun, job, region: v.region, sizeGb: v.sizeGb, createdAt: v.createdAt } }, this.now());
        if (found.length === 1) this.journal.append('intent', { ...base, state: 'succeeded', result: { id: found[0].id, name: found[0].name, region: found[0].region, sizeGb: found[0].sizeGb, createdAt: found[0].createdAt } }, this.now());
        else {
          // None, or several with one name: start clean; any found are recorded and left to the sweep.
          for (const v of found) this.journal.append('volume', { id: v.id, record: { released: 'reconciled' } }, this.now());
          this.journal.append('intent', { ...base, state: 'failed', reason: found.length ? 'several' : 'absent' }, this.now());
        }
      } else if (key.endsWith('.machine')) {
        const job = key.slice(0, -'.machine'.length);
        const newestFirst = (a, b) => String(b.createdAt).localeCompare(String(a.createdAt));
        let found = inventory.machines.filter(m => m.name === entry.name && m.run === this.journalRun && notGone(m)).sort(newestFirst);
        if (!found.length) {
          // The machine may have run and ended already (auto_destroy): it cost money, and its job must not run twice.
          const since = Date.parse(entry.requestedAt ?? '') - CLOCK_SKEW_MS;
          const ended = this.provider.listDeletedMachines ? await this.provider.listDeletedMachines() : inventory.machines.filter(m => !notGone(m));
          found = ended.filter(m => m.name === entry.name && m.run === this.journalRun && Date.parse(m.createdAt ?? '') >= since)
            .map(m => ({ ...m, goneAt: m.goneAt ?? this.now() })).sort(newestFirst);
        }
        for (const m of found) {
          this.journal.append('machine', { id: m.id, record: { name: m.name, run: m.run, job, region: m.region, guest: m.guest, requestedAt: entry.requestedAt,
            createdAt: m.createdAt, hardDeadline: m.deadline, volumeId: m.volumeId, goneAt: m.goneAt } }, this.now());
        }
        if (found.length) {
          const m = found[0];
          this.journal.append('intent', { ...base, state: 'succeeded', result: { machineId: m.id, name: m.name, volumeId: m.volumeId, region: m.region,
            createdAt: m.createdAt ?? entry.requestedAt, hardDeadline: m.deadline ?? entry.hardDeadline } }, this.now());
        } else this.journal.append('intent', { ...base, state: 'failed', reason: 'absent' }, this.now());
      } else if (key.endsWith('.destroy')) {
        if (entry.machineId) await this.destroyMachine(entry.machineId, { timeoutS: 120 }).catch(() => {});
        else if (entry.volumeId) await this.deleteVolumeIntent(entry.volumeId, this.clock() + 120_000).catch(() => {});
      }
    }
  }

  async ensureApp() {
    if (await this.provider.appExists()) return { app: this.plan.app, created: false };
    await this.intent('app.create', {}, async () => { await this.provider.createApp(); return { app: this.plan.app }; }, { reopen: true });
    return { app: this.plan.app, created: true };
  }

  checkJobOptions(jobId, { name, region, env = {}, metadata = {} }) {
    if (!this.full) throw new TypeError('Creating machines needs a full plan (image, size, regions).');
    if (typeof jobId !== 'string' || !JOB_ID.test(jobId)) throw new TypeError('A job id is 1 to 41 lowercase letters, digits and dashes, starting with a letter or digit.');
    const machineName = name ?? `${this.plan.runId}-${jobId}`;
    if (typeof machineName !== 'string' || !MACHINE_NAME.test(machineName)) throw new TypeError('A machine name is 1 to 63 lowercase letters, digits and dashes; give a shorter name.');
    if (region !== undefined && !this.plan.regions.includes(region)) throw new TypeError('The region must be one of the plan\'s regions.');
    if (!isObject(env) || Object.keys(env).length > 100) throw new TypeError('env is an object of at most 100 variables.');
    for (const [key, value] of Object.entries(env)) {
      if (!ENV_KEY.test(key) || key.startsWith('FACTORY_')) throw new TypeError('Environment names are upper case letters, digits and _, and never start with FACTORY_.');
      if (typeof value !== 'string' || Buffer.byteLength(value) > 4096) throw new TypeError('Environment values are text of at most 4096 bytes.');
    }
    if (!isObject(metadata) || Object.keys(metadata).length > 50) throw new TypeError('metadata is an object of at most 50 entries.');
    for (const [key, value] of Object.entries(metadata)) {
      if (!META_KEY.test(key) || key.startsWith('factory.')) throw new TypeError('Metadata names are lower case letters, digits, dots, dashes and _, and never start with factory.');
      if (typeof value !== 'string' || Buffer.byteLength(value) > 4096) throw new TypeError('Metadata values are text of at most 4096 bytes.');
    }
    return { machineName, volumeName: jobVolumeName(this.plan.runId, jobId) };
  }

  /** Names must stay unique per run: reconciling finds machines and volumes by name. Runs inside the create queue. */
  checkUnique(jobId, machineName, volumeName) {
    for (const [key, entry] of this.journal.intents) {
      if (key.endsWith('.machine') && key !== `${jobId}.machine` && entry.name === machineName) throw new TypeError(`Another job already uses the machine name ${machineName}.`);
      if (this.plan.volumeGb > 0 && key.endsWith('.volume') && key !== `${jobId}.volume` && entry.name === volumeName) throw new TypeError('Two jobs would share one volume name; use shorter run or job ids.');
    }
  }

  async releaseVolume(jobId, volume, why) {
    let deleted = false;
    try { deleted = (await this.provider.deleteVolume(volume.id)).deleted; } catch { deleted = false; }
    if (deleted) this.recordGone('volume', volume.id);
    this.journal.append('volume', { id: volume.id, record: { released: why } }, this.now());
    this.journal.append('intent', { key: `${jobId}.volume`, state: 'failed', name: volume.name, region: volume.region, released: why, deleted }, this.now());
    this.emit('volume-released', { job: jobId, volumeId: volume.id, why, deleted });
  }

  /**
   * Creates the job's volume and machine (or returns the job's machine if it exists). On a full region the next
   * region is tried; an organization machine limit is never retried. Returns
   * `{ machineId, name, volumeId, region, createdAt, hardDeadline }`; hardDeadline = request time + hardLifetimeS.
   */
  async create(jobId, options = {}) {
    if (!isObject(options)) throw new TypeError('create options are an object.');
    const { machineName, volumeName } = this.checkJobOptions(jobId, options);
    const stopCount = this.stopCount;
    const goOn = () => {
      if (this.stopping || this.stopCount !== stopCount) throw new JobMachinesError('JOB_MACHINES_REFUSED', `Job ${jobId} was not started: stop-all ended the creates of this run.`, { definite: true });
    };
    goOn();
    const run = async () => {
      goOn();
      this.checkUnique(jobId, machineName, volumeName);
      await this.reconcile();
      const done = this.journal.intents.get(`${jobId}.machine`);
      if (done?.state === 'succeeded') return done.result;
      const plan = this.plan;
      const kept = plan.volumeGb > 0 ? this.journal.intents.get(`${jobId}.volume`) : null;
      const keptVolume = kept?.state === 'succeeded' && !this.journal.volumes.get(kept.result.id)?.goneAt ? kept.result : null;
      const first = options.region ?? keptVolume?.region ?? plan.regions[0];
      const order = [first, ...plan.regions.filter(r => r !== first)];
      for (const region of order) {
        let volume = null;
        if (plan.volumeGb > 0) {
          const current = this.journal.intents.get(`${jobId}.volume`);
          const existing = current?.state === 'succeeded' && !this.journal.volumes.get(current.result.id)?.goneAt ? current.result : null;
          if (existing && existing.region === region) volume = existing;
          else if (existing) await this.releaseVolume(jobId, existing, 'region-change');
          if (!volume) {
            await this.createGap();
            goOn();
            const requestedAt = this.now();
            try {
              volume = await this.intent(`${jobId}.volume`, { name: volumeName, region, requestedAt }, async () => {
                const made = await this.provider.createVolume({ name: volumeName, region, sizeGb: plan.volumeGb, guest: plan.guest, runId: plan.runId, jobId });
                const result = { id: made.id, name: made.name ?? volumeName, region: made.region ?? region, sizeGb: made.sizeGb ?? plan.volumeGb, createdAt: made.createdAt ?? requestedAt };
                this.journal.append('volume', { id: result.id, record: { name: result.name, run: plan.runId, job: jobId, region: result.region, sizeGb: result.sizeGb,
                  requestedAt, createdAt: result.createdAt, source: 'create' } }, this.now());
                return result;
              });
            } catch (error) {
              if (error?.code === 'JOB_MACHINES_CAPACITY') { this.emit('region-full', { job: jobId, region, at: 'volume' }); continue; }
              throw this.cleanError(error);
            }
          }
        }
        await this.createGap();
        goOn();
        const requestedMs = this.clock();
        const requestedAt = iso(requestedMs);
        const hardDeadline = iso(requestedMs + plan.hardLifetimeS * 1000);
        const machineRegion = volume?.region ?? region;
        const config = {
          image: plan.image,
          guest: { cpu_kind: plan.guest.cpuKind, cpus: plan.guest.cpus, memory_mb: plan.guest.memoryMb },
          auto_destroy: true,
          restart: { policy: 'no' },
          ...(volume ? { mounts: [{ volume: volume.id, path: plan.volumePath }] } : {}),
          services: [],
          checks: {},
          stop_config: { timeout: `${plan.stopTimeoutS}s`, signal: 'SIGTERM' },
          env: { ...(options.env ?? {}), FACTORY_JOB_RUN: plan.runId, FACTORY_JOB_ID: jobId, FACTORY_JOB_DEADLINE: hardDeadline },
          metadata: { ...(options.metadata ?? {}), 'factory.run': plan.runId, 'factory.job': jobId, 'factory.deadline': hardDeadline, 'factory.volume': volume?.id ?? 'none' },
        };
        try {
          const result = await this.intent(`${jobId}.machine`, { name: machineName, region: machineRegion, requestedAt, hardDeadline }, async () => {
            const made = await this.provider.createMachine({ name: machineName, region: machineRegion, config, runId: plan.runId, jobId, volume });
            const out = { machineId: made.id, name: made.name ?? machineName, volumeId: volume?.id ?? null, region: made.region ?? machineRegion,
              createdAt: made.createdAt ?? requestedAt, hardDeadline };
            this.journal.append('machine', { id: out.machineId, record: { name: out.name, run: plan.runId, job: jobId, region: out.region, guest: { ...plan.guest },
              requestedAt, createdAt: out.createdAt, hardDeadline, volumeId: out.volumeId, source: 'create' } }, this.now());
            return out;
          });
          this.emit('created', { job: jobId, machineId: result.machineId, region: result.region, hardDeadline });
          return result;
        } catch (error) {
          const definite = error?.code === 'JOB_MACHINES_CAPACITY' || error?.code === 'JOB_MACHINES_LIMIT';
          if (definite && volume) await this.releaseVolume(jobId, volume, error.code === 'JOB_MACHINES_CAPACITY' ? 'capacity' : 'machine-limit');
          if (error?.code === 'JOB_MACHINES_CAPACITY') { this.emit('region-full', { job: jobId, region: machineRegion, at: 'machine' }); continue; }
          throw this.cleanError(error);
        }
      }
      throw new JobMachinesError('JOB_MACHINES_CAPACITY', `No region had room for job ${jobId} (tried ${order.join(', ')}).`, { definite: true });
    };
    this.creating++;
    const next = this.createChain.then(run, run).finally(() => { this.creating--; });
    this.createChain = next.catch(() => {});
    return next;
  }

  checkMachineId(machineId) {
    if (typeof machineId !== 'string' || !MACHINE_ID.test(machineId)) throw new TypeError('Select a machine id.');
  }

  async get(machineId) {
    this.checkMachineId(machineId);
    return this.provider.getMachine(machineId);
  }

  /** Waits until the machine reaches `state`. Returns `{ machineId, state, reached, seconds }`; never throws on a timeout. */
  async wait(machineId, state = 'started', { timeoutS = 300 } = {}) {
    this.checkMachineId(machineId);
    if (typeof state !== 'string' || !/^[a-z_]{3,20}$/.test(state)) throw new TypeError('Select a machine state to wait for.');
    if (!isInt(timeoutS, 1, 86400)) throw new TypeError('timeoutS is a whole number of seconds.');
    const started = this.clock(), end = started + timeoutS * 1000;
    for (;;) {
      const machine = await this.provider.getMachine(machineId);
      const current = machine ? machine.state : 'destroyed';
      const seconds = (this.clock() - started) / 1000;
      if (current === state || (state === 'destroyed' && GONE_STATES.has(current))) return { machineId, state: current, reached: true, seconds };
      if (state !== 'destroyed' && (GONE_STATES.has(current) || current === 'failed')) return { machineId, state: current, reached: false, seconds };
      if (this.clock() >= end) return { machineId, state: current, reached: false, seconds };
      await this.sleep(Math.min(POLL_MS, end - this.clock()));
    }
  }

  checkCommand(argv, timeoutS, stdin, { ssh }) {
    if (!Array.isArray(argv) || argv.length < 1 || argv.length > 64) throw new TypeError('The command is a list of 1 to 64 arguments.');
    argv.forEach((value, index) => {
      if (ssh ? typeof value !== 'string' || !SSH_ARG.test(value) : typeof value !== 'string' || !value || value.length > 4096) {
        throw new TypeError(ssh ? `Argument ${index + 1} of the ssh command needs quoting or is too long; only letters, digits and / . _ = : - are allowed.`
          : `Argument ${index + 1} of the command must be text of 1 to 4096 characters.`);
      }
    });
    if (!isInt(timeoutS, 1, 3600)) throw new TypeError('timeoutS is a whole number of seconds from 1 to 3600.');
    if (stdin !== undefined && (typeof stdin !== 'string' || Buffer.byteLength(stdin) > OUTPUT_CAP)) throw new TypeError('stdin is text of at most 1 MiB.');
  }

  /**
   * Caps and redacts a command's output. Everything stdin held is hidden: the whole text, each line and each JSON
   * string value of 8 or more characters, so a key echoed on its own never comes back (a caller cannot read back
   * a stdin value from the output either).
   */
  finishOutput(result, stdin) {
    const shown = stdinSecrets(stdin);
    const stdout = capText(redactText(result.stdout, this.secrets(shown)));
    const stderr = capText(redactText(result.stderr, this.secrets(shown)));
    return { exitCode: result.exitCode, stdout: stdout.text, stderr: stderr.text, ...(Number.isInteger(result.signal) ? { signal: result.signal } : {}),
      ...(stdout.truncated || stderr.truncated || result.truncated ? { truncated: true } : {}) };
  }

  /** Runs one command on the machine through the Machines API. `stdin` goes only into the request body. */
  async exec(machineId, argv, { stdin, timeoutS = 30 } = {}) {
    this.checkMachineId(machineId);
    this.checkCommand(argv, timeoutS, stdin, { ssh: false });
    const secrets = stdinSecrets(stdin);
    const started = this.clock();
    let result;
    try { result = await this.provider.exec(machineId, [...argv], { stdin, timeoutS, secrets }); }
    catch (error) { throw this.cleanError(error, secrets); }
    const out = this.finishOutput(normalizeRun(result), stdin);
    this.emit('exec', { machineId, argv: [...argv], via: 'api', exitCode: out.exitCode, seconds: (this.clock() - started) / 1000 });
    return out;
  }

  /** The same through `flyctl ssh console` (no shell on this computer; arguments must need no quoting). */
  async execSsh(machineId, argv, { stdin, timeoutS = 60 } = {}) {
    this.checkMachineId(machineId);
    this.checkCommand(argv, timeoutS, stdin, { ssh: true });
    const secrets = stdinSecrets(stdin);
    const started = this.clock();
    let result;
    try { result = await this.provider.execSsh(machineId, [...argv], { stdin, timeoutS, secrets }); }
    catch (error) { throw this.cleanError(error, secrets); }
    const out = this.finishOutput(normalizeRun(result), stdin);
    this.emit('exec', { machineId, argv: [...argv], via: 'ssh', exitCode: out.exitCode, seconds: (this.clock() - started) / 1000 });
    return out;
  }

  /** Copies a file off the machine and checks its size and sha256; one retry to `<local>.retry`, then JOB_MACHINES_TRANSFER. */
  async fetchFile(machineId, remotePath, localPath, { sha256, bytes, timeoutMs = 1_200_000 } = {}) {
    this.checkMachineId(machineId);
    if (typeof remotePath !== 'string' || !REMOTE_PATH.test(remotePath) || remotePath.includes('..')) throw new TypeError('Select an absolute remote path without spaces.');
    if (typeof localPath !== 'string' || !isAbsolute(localPath)) throw new TypeError('Select an absolute local path.');
    if (sha256 !== undefined && (typeof sha256 !== 'string' || !SHA256.test(sha256))) throw new TypeError('sha256 is 64 lowercase hex characters.');
    if (bytes !== undefined && !isInt(bytes, 0, Number.MAX_SAFE_INTEGER)) throw new TypeError('bytes is a whole number.');
    if (!isInt(timeoutMs, 1000, 86_400_000)) throw new TypeError('timeoutMs is a whole number of milliseconds.');
    mkdirSync(dirname(localPath), { recursive: true });
    const attempt = async target => {
      rmSync(target, { force: true });
      let copied = false;
      try { copied = await this.provider.fetchFile(machineId, remotePath, target, { timeoutMs }); } catch { copied = false; }
      if (!copied || !existsSync(target)) return { ok: false, why: 'the copy did not finish' };
      const got = { bytes: statSync(target).size, sha256: await sha256File(target) };
      if (bytes !== undefined && got.bytes !== bytes) return { ok: false, why: `${got.bytes} bytes instead of ${bytes}`, got };
      if (sha256 !== undefined && got.sha256 !== sha256) return { ok: false, why: 'the sha256 differs', got };
      return { ok: true, got };
    };
    const first = await attempt(localPath);
    if (first.ok) { this.emit('fetched', { machineId, remotePath, bytes: first.got.bytes, retried: false }); return { localPath, ...first.got, retried: false }; }
    const retryPath = `${localPath}.retry`;
    const second = await attempt(retryPath);
    if (second.ok) {
      rmSync(localPath, { force: true });
      replaceFile(retryPath, localPath);
      this.emit('fetched', { machineId, remotePath, bytes: second.got.bytes, retried: true });
      return { localPath, ...second.got, retried: true };
    }
    rmSync(localPath, { force: true });
    rmSync(retryPath, { force: true });
    throw new JobMachinesError('JOB_MACHINES_TRANSFER', `Fetching ${remotePath} from machine ${machineId} failed twice: ${first.why}, then ${second.why}.`);
  }

  /** Copies a local file onto the machine (the remote file must not exist yet). */
  async putFile(machineId, localPath, remotePath, { timeoutMs = 600_000 } = {}) {
    this.checkMachineId(machineId);
    if (typeof localPath !== 'string' || !isAbsolute(localPath) || !existsSync(localPath)) throw new TypeError('Select an existing absolute local file.');
    if (typeof remotePath !== 'string' || !REMOTE_PATH.test(remotePath) || remotePath.includes('..')) throw new TypeError('Select an absolute remote path without spaces.');
    if (!isInt(timeoutMs, 1000, 86_400_000)) throw new TypeError('timeoutMs is a whole number of milliseconds.');
    let copied = false;
    try { copied = await this.provider.putFile(machineId, localPath, remotePath, { timeoutMs }); } catch { copied = false; }
    if (!copied) throw new JobMachinesError('JOB_MACHINES_TRANSFER', `Copying to ${remotePath} on machine ${machineId} failed (the remote file must not exist yet).`);
    const result = { remotePath, bytes: statSync(localPath).size, sha256: await sha256File(localPath) };
    this.emit('put', { machineId, remotePath, bytes: result.bytes });
    return result;
  }

  async deleteVolumeUntil(volumeId, end) {
    for (;;) {
      const answer = await this.provider.deleteVolume(volumeId);
      if (answer.deleted) {
        const volume = await this.provider.getVolume(volumeId);
        if (!volume || GONE_STATES.has(volume.state)) { this.recordGone('volume', volumeId); return true; }
      }
      if (this.clock() >= end) return false;
      await this.sleep(Math.min(POLL_MS, Math.max(1, end - this.clock())));
    }
  }

  async deleteVolumeIntent(volumeId, end) {
    return this.intent(`volume:${volumeId}.destroy`, { volumeId }, async () => ({ volumeGone: await this.deleteVolumeUntil(volumeId, end) }),
      { reopen: true, settle: result => (result.volumeGone ? 'succeeded' : 'unknown') });
  }

  async destroyMachine(machineId, { timeoutS }) {
    const record = this.journal.machines.get(machineId);
    const job = record?.job ?? null;
    const run = record?.run ?? null;
    const ours = Boolean(job) && run === this.journalRun;
    const key = ours ? `${job}.destroy` : `machine:${machineId}.destroy`;
    const volumeIntent = ours ? this.journal.intents.get(`${job}.volume`) : null;
    let volumeId = volumeIntent?.state === 'succeeded' ? volumeIntent.result.id : record?.volumeId ?? null;
    const started = this.clock(), end = started + timeoutS * 1000;
    return this.intent(key, { machineId, volumeId }, async () => {
      if (!volumeId) volumeId = (await this.provider.getMachine(machineId))?.volumeId ?? null;
      await this.provider.deleteMachine(machineId);
      let machineGone = false;
      for (;;) {
        const machine = await this.provider.getMachine(machineId);
        if (!machine || GONE_STATES.has(machine.state)) { machineGone = true; break; }
        if (this.clock() >= end) break;
        await this.sleep(Math.min(POLL_MS, Math.max(1, end - this.clock())));
      }
      if (machineGone) this.recordGone('machine', machineId);
      const noVolumes = this.full && this.plan.volumeGb === 0;
      if (!volumeId && job && !noVolumes) {
        const name = jobVolumeName(run ?? this.journalRun, job);
        volumeId = (await this.inventory()).volumes.find(v => v.name === name && notGone(v))?.id ?? null;
      }
      const volumeGone = volumeId ? await this.deleteVolumeUntil(volumeId, end) : true;
      const result = { machineGone, volumeGone, seconds: Math.round((this.clock() - started) / 100) / 10 };
      this.emit('destroyed', { machineId, volumeId, ...result });
      return result;
    }, { reopen: true, settle: result => (result.machineGone && result.volumeGone ? 'succeeded' : 'unknown') });
  }

  /** Deletes the machine (force), waits until it is gone, then deletes its volume. Idempotent: a missing machine is gone. */
  async destroy(machineId, { timeoutS = 300 } = {}) {
    this.checkMachineId(machineId);
    if (!isInt(timeoutS, 1, 86400)) throw new TypeError('timeoutS is a whole number of seconds.');
    try { return await this.destroyMachine(machineId, { timeoutS }); } catch (error) { throw this.cleanError(error); }
  }

  /**
   * Machines past `factory.deadline` + 10 minutes and volumes attached to no machine for at least 10 minutes, of
   * this run (every one of the app with `all`). `olderThanS` only narrows: younger resources are skipped.
   */
  async sweep({ all = false, olderThanS = 0, dryRun = false } = {}) {
    if (!isInt(olderThanS, 0, 365 * 86400)) throw new TypeError('olderThanS is a whole number of seconds.');
    const scopeAll = Boolean(all) || !this.plan.runId;
    if (!dryRun) await this.reconcile({ destroys: true });
    const inventory = await this.inventory();
    const now = this.clock();
    const oldEnough = createdAt => olderThanS === 0 || Date.parse(createdAt ?? '') <= now - olderThanS * 1000;
    const { machines, volumes } = this.scoped(inventory, scopeAll);
    const report = { at: iso(now), scope: scopeAll ? 'all' : 'run', run: scopeAll ? null : this.plan.runId, dryRun: Boolean(dryRun), machines: [], volumes: [], errors: [] };
    for (const m of machines) {
      const deadline = Date.parse(m.deadline ?? '');
      if (!Number.isFinite(deadline) || now < deadline + SWEEP_GRACE_MS || !oldEnough(m.createdAt)) continue;
      const item = { id: m.id, name: m.name, run: m.run, job: m.job, deadline: m.deadline, reason: 'past-deadline' };
      if (!dryRun) {
        try { item.result = await this.destroyMachine(m.id, { timeoutS: 300 }); }
        catch (error) { report.errors.push({ id: m.id, code: error?.code ?? null, message: redactText(error?.message ?? '', this.secrets()) }); }
      }
      report.machines.push(item);
    }
    // Ended local containers count as destroyed (Fly's auto_destroy) but still exist: remove them.
    for (const m of inventory.machines.filter(item => item.lingering && (scopeAll || item.run === this.plan.runId))) {
      const item = { id: m.id, name: m.name, run: m.run, job: m.job, deadline: m.deadline, reason: 'ended' };
      if (!dryRun) {
        try { item.result = await this.destroyMachine(m.id, { timeoutS: 120 }); }
        catch (error) { report.errors.push({ id: m.id, code: error?.code ?? null, message: redactText(error?.message ?? '', this.secrets()) }); }
      }
      report.machines.push(item);
    }
    for (const v of volumes) {
      if (v.attachedMachineId || this.journal.volumes.get(v.id)?.goneAt) continue;
      const since = Date.parse(this.journal.volumeStates.get(v.id)?.since ?? v.createdAt ?? iso(now));
      if (now - since < SWEEP_GRACE_MS || !oldEnough(v.createdAt)) continue;
      const item = { id: v.id, name: v.name, reason: 'orphan', detachedSince: iso(since) };
      if (!dryRun) {
        try { item.volumeGone = (await this.deleteVolumeIntent(v.id, this.clock() + 120_000)).volumeGone; }
        catch (error) { report.errors.push({ id: v.id, code: error?.code ?? null, message: redactText(error?.message ?? '', this.secrets()) }); }
        if (item.volumeGone === false) report.errors.push({ id: v.id, code: 'JOB_MACHINES_UNREACHABLE', message: 'The volume could not be deleted in time.' });
      }
      report.volumes.push(item);
    }
    this.emit('sweep', { scope: report.scope, dryRun: report.dryRun, machines: report.machines.length, volumes: report.volumes.length, errors: report.errors.length });
    return report;
  }

  /**
   * The creates in the journal whose outcome is open and whose machine or volume may still appear: no answer yet,
   * or an unclear one, less than CREATE_OPEN_MS after the request. The file is read again: the run that owns it
   * may be another process.
   */
  openCreates(all) {
    if (!all && this.plan.runId && this.plan.runId !== this.journalRun) return [];
    const { intents, machines, volumes } = new Journal(this.directory);
    return [...intents.values()].filter(entry => {
      const asked = Date.parse(entry.requestedAt ?? '');
      if (!/\.(?:volume|machine)$/.test(entry.key) || !['running', 'unknown'].includes(entry.state) || !(this.clock() - asked < CREATE_OPEN_MS)) return false;
      // Already seen in a list (and from there deleted, or still among what is left): it cannot appear any more.
      const known = entry.key.endsWith('.machine') ? machines : volumes;
      return ![...known.values()].some(item => item.name === entry.name && item.region === entry.region && Date.parse(item.createdAt ?? '') >= asked - CLOCK_SKEW_MS);
    }).map(entry => ({ key: entry.key, name: entry.name ?? null, requestedAt: entry.requestedAt }));
  }

  /**
   * Deletes every machine and volume of this run (or of the app with `all`, the default for a scope without a run).
   * Creates of this object that wait in the queue are refused, and one under way is waited for and deleted too.
   * With `check`, deletes nothing. `ok` is true only when nothing is left and no create is open any more.
   */
  async stopAll({ all = !this.plan.runId, check = false, timeoutS = 240 } = {}) {
    if (!isInt(timeoutS, 10, 3600)) throw new TypeError('timeoutS is a whole number of seconds from 10 to 3600.');
    const started = this.clock(), end = started + timeoutS * 1000;
    if (check) return this.stopReport({ check: true }, this.scoped(await this.inventory(), all), all);
    this.stopping++;
    this.stopCount++;
    try { return await this.stopEverything(all, end); } finally { this.stopping--; }
  }

  stopReport(body, scope, all) {
    const openCreates = this.openCreates(all);
    const report = { ...body, scope: all || !this.plan.runId ? 'all' : 'run', left: { machines: scope.machines.map(m => m.id), volumes: scope.volumes.map(v => v.id) },
      openCreates, ok: !scope.machines.length && !scope.volumes.length && !openCreates.length };
    this.emit('stop-all', { check: report.check, ok: report.ok, machines: report.left.machines.length, volumes: report.left.volumes.length, openCreates: openCreates.length });
    return report;
  }

  async stopEverything(all, end) {
    let inventory = await this.inventory();
    let scope = this.scoped(inventory, all);
    const inScope = m => all || !this.plan.runId || m.run === this.plan.runId;
    // Exited local containers count as destroyed, but are still removed.
    const targets = [...scope.machines, ...inventory.machines.filter(m => m.lingering && inScope(m))];
    const destroyed = [], deleted = [], errors = [];
    const eachLimit = async (items, limit, work) => {
      const queue = [...items];
      await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, async () => { while (queue.length) await work(queue.shift()); }));
    };
    const secondsLeft = () => Math.max(10, Math.ceil((end - this.clock()) / 1000));
    const destroyMachines = items => eachLimit(items, 4, async m => {
      try { destroyed.push({ id: m.id, ...(await this.destroyMachine(m.id, { timeoutS: secondsLeft() })) }); }
      catch (error) { errors.push({ id: m.id, code: error?.code ?? null, message: redactText(error?.message ?? '', this.secrets()) }); }
    });
    await destroyMachines(targets);
    // A create that was under way when the stop began makes its machine after the first list.
    const late = this.creating > 0;
    while (this.creating > 0 && this.clock() < end) await Promise.race([this.createChain, this.sleep(Math.min(POLL_MS, end - this.clock()))]);
    inventory = await this.inventory();
    scope = this.scoped(inventory, all);
    if (late) {
      const tried = new Set(targets.map(m => m.id));
      await destroyMachines(scope.machines.filter(m => !tried.has(m.id)));
      scope = this.scoped(await this.inventory(), all);
    }
    await eachLimit(scope.volumes, 4, async v => {
      try { deleted.push({ id: v.id, ...(await this.deleteVolumeIntent(v.id, Math.max(end, this.clock() + 10_000))) }); }
      catch (error) { errors.push({ id: v.id, code: error?.code ?? null, message: redactText(error?.message ?? '', this.secrets()) }); }
    });
    return this.stopReport({ check: false, destroyed, deleted, errors }, this.scoped(await this.inventory(), all), all);
  }

  async list({ all = false } = {}) {
    const { machines, volumes } = this.scoped(await this.inventory(), Boolean(all));
    return { machines, volumes };
  }

  /**
   * Cost so far, from the journal and the last inventory: each machine from Fly's created_at (or the create request
   * time, if earlier) to its confirmed deletion or `now`, whatever its state; volumes likewise. Every machine and
   * volume of the app that this journal knows counts, labelled or not; `all: false` counts only this run. The docker
   * backend meters 0.
   */
  meter({ prices, now = this.clock(), all = true } = {}) {
    const priced = this.provider.priced !== false;
    const table = priced || prices ? validateFlyPrices(prices) : null;
    const nowMs = typeof now === 'string' ? Date.parse(now) : now;
    if (!Number.isFinite(nowMs)) throw new TypeError('now is a time.');
    const inScope = record => all || !this.plan.runId || record.run === this.plan.runId;
    const span = record => {
      const starts = [record.requestedAt, record.createdAt].map(value => Date.parse(value ?? '')).filter(Number.isFinite);
      if (!starts.length) return null;
      const from = Math.min(...starts);
      const goneMs = Date.parse(record.goneAt ?? '');
      const to = Number.isFinite(goneMs) ? goneMs : nowMs;
      return { from: iso(from), to: Number.isFinite(goneMs) ? record.goneAt : null, seconds: Math.max(0, (to - from) / 1000) };
    };
    let total = 0;
    const machines = [], volumes = [];
    for (const record of this.journal.machines.values()) {
      if (!inScope(record)) continue;
      const time = span(record);
      if (!time) continue;
      const rate = priced ? flyMachineRate(table, record.guest, record.region) : 0;
      total += rate * time.seconds;
      machines.push({ id: record.id, name: record.name ?? null, run: record.run ?? null, job: record.job ?? null, region: record.region ?? null, ...time, usd: round6(rate * time.seconds) });
    }
    for (const record of this.journal.volumes.values()) {
      if (!inScope(record)) continue;
      const time = span(record);
      if (!time) continue;
      const rate = priced ? flyVolumeRate(table, record.sizeGb, record.region) : 0;
      total += rate * time.seconds;
      volumes.push({ id: record.id, name: record.name ?? null, run: record.run ?? null, region: record.region ?? null, sizeGb: record.sizeGb ?? null, ...time, usd: round6(rate * time.seconds) });
    }
    return { at: iso(nowMs), priced, machines, volumes, usd: round6(total) };
  }
}
