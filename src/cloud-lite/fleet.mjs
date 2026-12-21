import { mkdirSync, readFileSync, writeFileSync, existsSync, openSync, fsyncSync, closeSync, readSync, ftruncateSync, writeSync } from 'node:fs';
import { join, resolve, isAbsolute } from 'node:path';
import { secret, hash, agentInventory, validateCloudLitePlan, machineConfig, redact, planIdentity, PLAN_UPDATES } from './protocol.mjs';
import { CodexRpc } from './rpc.mjs';
import { cloudLiteBootstrap } from './bootstrap.mjs';
import { loadFlujoCloudInfrastructure } from './upstream.mjs';
import { fileURLToPath } from 'node:url';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { createEvidenceClient } from '../evidence.mjs';
import { plainHttpHosts } from '../model-provider.mjs';
import { mcpPlainHttpHosts, validateMcpSecrets } from './mcp-servers.mjs';
import { replaceFile } from './replace-file.mjs';

const TRACE_PAGE_SIZE = 100;
export const MACHINE_REQUEST_LIMIT = 1000 * 1000;
const DEFAULT_OBSERVATION_PAGES = 5;
const TRACE_PAGE_BYTE_LIMIT = 512 * 1024;
const TRACE_SINGLE_RECORD_LIMIT = 2 * 1024 * 1024 + 4096;
const TRACE_RECOVERY_WINDOW = TRACE_SINGLE_RECORD_LIMIT;

function nativeStopTarget(agentId, native) {
  if (!native || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(native.threadId ?? '')
    || !['active','idle','archived'].includes(native.threadStatus)
    || native.threadStatus === 'active' && (native.turnStatus !== 'inProgress' || !native.turnId)
    || native.turnStatus === 'inProgress' && native.threadStatus !== 'active') {
    throw new Error(`Agent ${agentId} lacks a consistent registered native thread/turn state; refusing an unbound stop.`);
  }
  return { expectedThreadId: native.threadId, expectedTurnId: native.turnId ?? null };
}

/** Whether the board holds a valid stop receipt for this agent's current native session and turn. */
function provenStopped(agent) {
  const native = agent?.nativeRuntime, receipt = native?.operatorStopReceipt;
  return Boolean(receipt) && receipt.threadId === native.threadId && ['idle', 'archived'].includes(native.threadStatus) && ['idle', 'archived'].includes(receipt.threadStatus)
    && native.turnStatus !== 'inProgress' && (receipt.turnId ?? null) === (native.turnId ?? null) && (receipt.turnStatus ?? null) === (native.turnStatus ?? null);
}

function lastPersistedTraceSequence(file) {
  if (!existsSync(file)) return 0;
  const fd = openSync(file, 'r+');
  try {
    const size = statSync(file).size;
    if (!size) return 0;
    const lastByte = Buffer.alloc(1);
    readSync(fd, lastByte, 0, 1, size - 1);
    const complete = lastByte[0] === 10;
    let position = complete ? size - 1 : size;
    let newline = -1;
    while (position > 0 && (complete ? size - 1 : size) - position < TRACE_RECOVERY_WINDOW) {
      const start = Math.max(0, position - 64 * 1024);
      const chunk = Buffer.alloc(position - start);
      readSync(fd, chunk, 0, chunk.length, start);
      const found = chunk.lastIndexOf(10);
      if (found >= 0) { newline = start + found; break; }
      position = start;
    }
    if (newline < 0 && position > 0) throw new Error('Trace tail exceeds the bounded recovery window.');
    const lineStart = newline + 1;
    if (!complete) {
      const fragment = Buffer.alloc(size - lineStart);
      readSync(fd, fragment, 0, fragment.length, lineStart);
      const evidence = `${file}.preserved-tail-${hash(fragment)}.raw`;
      let evidenceFd;
      try {
        evidenceFd = openSync(evidence, 'wx', 0o600);
        writeSync(evidenceFd, fragment);
        fsyncSync(evidenceFd);
      } catch (error) {
        if (error.code !== 'EEXIST' || !readFileSync(evidence).equals(fragment)) throw error;
      } finally { if (evidenceFd !== undefined) closeSync(evidenceFd); }
      ftruncateSync(fd, lineStart);
      fsyncSync(fd);
      return lastPersistedTraceSequence(file);
    }
    const lineLength = size - 1 - lineStart;
    if (lineLength > TRACE_RECOVERY_WINDOW) throw new Error('Trace tail record exceeds the bounded recovery window.');
    const bytes = Buffer.alloc(lineLength);
    readSync(fd, bytes, 0, lineLength, lineStart);
    const line = bytes.toString('utf8');
    if (!line) return 0;
    const event = JSON.parse(line);
    if (!Number.isSafeInteger(event.seq) || event.seq < 1) throw new Error('Persisted trace tail has an invalid sequence.');
    return event.seq;
  } finally { closeSync(fd); }
}

function appendTracePage(file, events, after, through) {
  const fresh = [];
  let previous = after;
  for (const event of events) {
    if (!Number.isSafeInteger(event.seq) || event.seq <= previous) throw new Error('Trace page sequence is not strictly increasing.');
    if (event.seq > through) throw new Error('Trace page exceeded its fixed watermark.');
    previous = event.seq;
    if (event.seq > after) fresh.push(event);
  }
  if (!fresh.length) return after;
  const fd = openSync(file, 'a', 0o600);
  try {
    for (const event of fresh) {
      const record = Buffer.from(JSON.stringify(event) + '\n');
      let offset = 0;
      while (offset < record.length) {
        const written = writeSync(fd, record, offset, record.length - offset);
        if (!written) throw new Error('Trace archive write made no progress.');
        offset += written;
      }
    }
    fsyncSync(fd);
  } finally { closeSync(fd); }
  return fresh.at(-1).seq;
}

function persistObservation(file, value) {
  const temporary = `${file}.${secret()}.next`;
  const fd = openSync(temporary, 'wx', 0o600);
  try { writeFileSync(fd, JSON.stringify(value)); fsyncSync(fd); } finally { closeSync(fd); }
  replaceFile(temporary, file);
}

// A local file that is only busy for a moment (on Windows, one another process is reading or a scanner holds), not a
// missing file, a full disk or an error from the coordinator: those do not clear on their own and still end supervise().
// Only on Windows, and only for a few rounds in a row: a lasting permission error is a real one and ends it too.
const FILE_CALLS = new Set(['open', 'read', 'write', 'fsync', 'close', 'rename', 'unlink']);
const BUSY = new Set(['EPERM', 'EACCES', 'EBUSY']);
const fileError = error => typeof error?.path === 'string' && FILE_CALLS.has(error.syscall) && BUSY.has(error.code);
const BUSY_ROUNDS = 3;
/**
 * Errors of a read from the coordinator (a lost connection, m0 restarting, a proxy that went away, a 5xx). They pass, so
 * the supervisor goes on through them: without a deadline for this many rounds in a row, with one until the deadline.
 */
const COORDINATOR_ERRORS = new WeakSet();
const READ_ROUNDS = 20;
/** Shutdown errors after which the supervisor tries again in its next round. */
const PENDING = ['EVIDENCE_PENDING', 'SHUTDOWN_PENDING'];
/** After the deadline, how long a shutdown may stay pending before the machines stop without its proof. */
const SHUTDOWN_GRACE_MS = 30 * 60 * 1000;
// Machine states in which a machine is running or on its way there; an update brings it back to running.
const RUNNING = new Set(['started', 'starting', 'replacing', 'updating']);
/**
 * A long fleet call (updatePlan, grow) that its caller asked to stop ends at its next step, before it changes the next
 * machine. What it did so far is journaled: calling `again` with the same settings finishes it.
 */
function halt(signal, again) {
  if (signal?.aborted) throw Object.assign(new Error(`Stopped on request; call ${again} again with the same settings to finish.`), { name: 'AbortError', code: 'ABORT_ERR' });
}
/** Wait `ms`, or less when `signal` aborts. */
const pause = (ms, signal) => new Promise(resolve => {
  if (signal?.aborted) return resolve();
  const finish = () => { clearTimeout(timer); signal?.removeEventListener('abort', finish); resolve(); };
  const timer = setTimeout(finish, ms); signal?.addEventListener('abort', finish, { once: true });
});
/** The machine name of m<index> in a run. */
const machineName = (runId, index) => `factory-${runId}-m${index}`;
/** 3 from factory-<run>-m3. */
const indexOf = name => Number(/-m(\d+)$/.exec(name ?? '')?.[1] ?? NaN);
/**
 * Run on a machine with `machine exec`: which settings its runtime really started with. It reads the environment of the
 * running factory-cloud-runtime process and prints only a fingerprint of the boot settings and the reasoning effort in
 * them, never the settings themselves. Before the runtime runs (its set-up is still going) it says so.
 */
const RUNTIME_SETTINGS_CHECK = `const fs=require('node:fs'),{createHash}=require('node:crypto');let seen={runtime:'starting'};
for(const pid of fs.readdirSync('/proc')){if(!/^[0-9]+$/.test(pid)||Number(pid)===process.pid)continue;let command='';
try{command=fs.readFileSync('/proc/'+pid+'/cmdline','utf8');}catch{continue;}if(!command.includes('factory-cloud-runtime.mjs'))continue;
const entry=fs.readFileSync('/proc/'+pid+'/environ','utf8').split(String.fromCharCode(0)).find(line=>line.startsWith('FACTORY_CLOUD_BOOTSTRAP_B64='));
if(!entry){seen={runtime:'running'};break;}const value=entry.slice(entry.indexOf('=')+1);let effort=null;
try{effort=JSON.parse(Buffer.from(value,'base64').toString()).plan.reasoningEffort??null;}catch{}
seen={runtime:'running',settingsSha256:createHash('sha256').update(value).digest('hex'),reasoningEffort:effort};break;}
console.log('FACTORY_RUNTIME_SETTINGS '+JSON.stringify(seen));`;
/** The same check as one `machine exec` command. */
export const RUNTIME_SETTINGS_COMMAND = `node -e "eval(Buffer.from('${Buffer.from(RUNTIME_SETTINGS_CHECK).toString('base64')}','base64').toString())"`;
/** How many times a plan update loads the settings into one machine before it gives up and says so. */
const SETTINGS_ATTEMPTS = 3;

/** The keys a plan needs on its machines, checked before anything is created or staged. */
function requireFleetKeys(plan, auth, { githubToken, deployKey, providerKey }) {
  // A self-hosted model provider replaces the subscription broker; a read-only
  // SSH deploy key can replace the GitHub token for repository access.
  const providerMode = Boolean(plan?.modelProvider);
  if (plan.repository && !githubToken && !deployKey || !providerMode && !auth) throw new TypeError('Select a subscription auth broker (or a model provider) and, for Git tasks, a GitHub credential or deploy key.');
  if (providerMode && (typeof providerKey !== 'string' || providerKey.length < 8)) throw new TypeError('A model provider needs its API key.');
  if (!providerMode && auth.program && auth.program !== (plan.workerProgram ?? 'codex')) throw new TypeError(`A ${auth.program} subscription broker cannot serve ${plan.workerProgram ?? 'codex'} workers.`);
  if (deployKey !== undefined && (!plan.repository || typeof deployKey !== 'string' || !/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(deployKey))) throw new TypeError('A deploy key must be a private SSH key for the plan repository.');
}

/** What every machine reads at start from the staged FACTORY_CLOUD_BOOTSTRAP_B64 secret: the plan, credentials and keys. */
function bootSettings({ plan, credentials, operatorToken, initialAuth, githubToken, evidenceTokens, deployKey, providerKey, mcpSecrets }) {
  return Buffer.from(JSON.stringify({ plan, credentials, operatorToken, initialAuth, githubToken, evidenceTokens, deployKey, providerKey, ...(Object.keys(mcpSecrets).length ? { mcpSecrets } : {}) })).toString('base64');
}

/** Only this native host owns managed refresh; remote harnesses receive external access tokens. */
export class CodexSubscriptionBroker {
  program = 'codex';
  constructor({ authFile, codexCommand = 'codex' } = {}) {
    if (!isAbsolute(authFile ?? '')) throw new TypeError('Select the existing absolute Codex subscription auth file.');
    this.authFile = authFile; this.command = codexCommand;
  }
  read() {
    const cache = JSON.parse(readFileSync(this.authFile, 'utf8'));
    if (cache.OPENAI_API_KEY || !cache.tokens?.access_token || !cache.tokens?.account_id) throw new Error('A ChatGPT subscription login is required; API-key fallback is disabled.');
    const jwt = JSON.parse(Buffer.from(cache.tokens.access_token.split('.')[1], 'base64url').toString());
    return { accessToken: cache.tokens.access_token, chatgptAccountId: cache.tokens.account_id,
      chatgptPlanType: jwt['https://api.openai.com/auth']?.chatgpt_plan_type };
  }
  async refresh() {
    if (this.refreshing) return this.refreshing;
    this.refreshing = (async () => {
      const home = resolve(this.authFile, '..');
      const rpc = new CodexRpc({ command: this.command, args: ['-c', 'mcp_servers={}'], env: { ...process.env, CODEX_HOME: home } });
      try { await rpc.initialize(); await rpc.request('account/read', { refreshToken: true }); return this.read(); }
      finally { rpc.close(); }
    })().finally(() => { this.refreshing = null; });
    return this.refreshing;
  }
}

/**
 * A Claude subscription token from `claude setup-token`, kept in a private file on this host. It is
 * long-lived and has no refresh token to protect; replacing the file rotates it for running workers.
 */
export class ClaudeSubscriptionBroker {
  program = 'claude';
  constructor({ tokenFile } = {}) {
    if (!isAbsolute(tokenFile ?? '')) throw new TypeError('Select the absolute private Claude subscription token file.');
    this.tokenFile = tokenFile;
  }
  read() {
    const token = readFileSync(this.tokenFile, 'utf8').trim();
    if (token.length < 20 || /\s/.test(token)) throw new Error('The token file must hold one token from claude setup-token.');
    if (token.startsWith('sk-ant-api')) throw new Error('A Claude subscription token is required; API-key fallback is disabled.');
    return { accessToken: token };
  }
  async refresh() { return this.read(); }
}

export class FactoryCloudLiteFleet {
  constructor({ directory, flujoCloudPath = process.env.FACTORY_FLUJO_CLOUD_PATH, infrastructure, flyCommand = 'flyctl', flyEnv = process.env, proxyEnv = flyEnv, execute, auth, onEvent = () => {} } = {}) {
    if (!isAbsolute(directory ?? '')) throw new TypeError('An absolute private fleet directory is required.');
    this.directory = directory; this.flyCommand = flyCommand; this.flyEnv = flyEnv; this.execute = execute; this.auth = auth; this.onEvent = onEvent;
    this.flujoCloudPath = flujoCloudPath; this.infrastructure = infrastructure;
    this.proxyEnv = proxyEnv;
    mkdirSync(directory, { recursive: true, mode: 0o700 }); this.journalPath = join(directory, 'fleet.json');
    this.state = existsSync(this.journalPath) ? JSON.parse(readFileSync(this.journalPath, 'utf8')) : null;
  }
  save() {
    const temporary = `${this.journalPath}.${secret()}.next`;
    const fd = openSync(temporary, 'wx', 0o600);
    try { writeFileSync(fd, JSON.stringify(this.state, null, 2)); fsyncSync(fd); } finally { closeSync(fd); }
    replaceFile(temporary, this.journalPath);
  }
  /** Fly's Machines API takes at most 1 MB per machine request; Docker and Sprites have no such limit. */
  get machineRequestLimit() { return MACHINE_REQUEST_LIMIT; }
  event(type, body) { const event = { observedAt: new Date().toISOString(), type, body }; this.onEvent(event); }
  async upstream() {
    this.infrastructure ??= await loadFlujoCloudInfrastructure({ directory: this.flujoCloudPath, binary: this.flyCommand, env: this.flyEnv, proxyEnv: this.proxyEnv, cwd: this.directory });
    return this.infrastructure;
  }
  async fly(args, options = {}) {
    if (this.execute) return this.execute(this.flyCommand, args, { env: this.flyEnv, ...options, secrets: [...(this.knownSecrets ?? []), this.flyEnv.FLY_API_TOKEN, this.flyEnv.FLY_ACCESS_TOKEN].filter(Boolean) });
    return (await this.upstream()).run(args, options);
  }
  async stage(key, operation) {
    if (existsSync(this.journalPath)) this.state = JSON.parse(readFileSync(this.journalPath, 'utf8'));
    const prior = this.state.operations[key];
    if (prior?.state === 'succeeded') return prior.result;
    if (prior) throw new Error(`Operation ${key} is ${prior.state}; inspect the existing provider identity before recovery.`);
    const intents = join(this.directory, 'intents'); mkdirSync(intents, { recursive: true, mode: 0o700 });
    const intentFile = join(intents, `${hash(key)}.json`);
    try { writeFileSync(intentFile, JSON.stringify({ key, app: this.state.plan.app, startedAt: new Date().toISOString() }), { mode: 0o600, flag: 'wx' }); }
    catch (error) { if (error.code === 'EEXIST') throw new Error(`Operation ${key} retains an original intent; reconcile before dispatch.`); throw error; }
    this.state.operations[key] = { state: 'running', startedAt: new Date().toISOString() }; this.save(); this.event('provider.started', { key });
    try {
      const result = await operation(); this.state.operations[key] = { ...this.state.operations[key], state: 'succeeded', result, endedAt: new Date().toISOString() };
      this.save(); this.event('provider.succeeded', { key, result }); return result;
    } catch (error) {
      this.state.operations[key] = { ...this.state.operations[key], state: 'unknown', error: redact(error.message, this.knownSecrets), endedAt: new Date().toISOString() };
      this.save(); this.event('provider.unknown', { key, error: this.state.operations[key].error }); throw error;
    }
  }
  /** Whether the journal entry `entry` was begun and did not succeed (its outcome is unknown, or it is still running). */
  #open(entry) {
    const prior = this.state.operations[entry];
    return prior ? prior.state !== 'succeeded' : existsSync(join(this.directory, 'intents', `${hash(entry)}.json`));
  }
  /** Whether a call made with #repeatable under `key` succeeded, on its first try or a later one. */
  #succeeded(key) {
    return Object.entries(this.state.operations ?? {}).some(([entry, operation]) => (entry === key || entry.startsWith(`${key}.retry-`)) && operation.state === 'succeeded');
  }
  /**
   * A provider call that does no harm when it is sent twice (a stop, a start, a delete, an update to the same settings),
   * under the journal entry `key`. Unlike a creation, a try whose outcome is unknown (a lost answer, a host that died)
   * does not block it for good: the call is sent again, under an entry of its own (`key.retry-2`, `key.retry-3` ...).
   * One that succeeded is not sent again.
   */
  async #repeatable(key, operation) {
    if (existsSync(this.journalPath)) this.state = JSON.parse(readFileSync(this.journalPath, 'utf8'));
    let entry = key;
    for (let attempt = 2; this.#open(entry); attempt++) entry = `${key}.retry-${attempt}`;
    return this.stage(entry, operation);
  }
  /**
   * A plain-http model or MCP address is a server on the deploying computer. Machines can use it only where the
   * provider says under which name they reach that computer; Fly machines cannot reach it at all.
   */
  #requireReachable(plan) {
    for (const [what, localHosts] of [['a model server', plan.modelProvider ? plainHttpHosts(plan.modelProvider) : []], ['an MCP server', mcpPlainHttpHosts(plan.mcpServers)]]) {
      if (!localHosts.length) continue;
      const reachableAs = this.infrastructure?.localModelHost;
      if (!reachableAs) throw new TypeError(`${what[0].toUpperCase()}${what.slice(1)} on this computer (plain http) cannot be reached from Fly machines; give them an https address.`);
      if (localHosts.some(host => host !== reachableAs)) throw new TypeError(`Inside a container, localhost is the container itself; reach ${what} on this computer as http://${reachableAs}:<port>.`);
    }
  }
  /** A grow that stopped part way is finished before anything else changes the plan or the machines. */
  #requireNoGrow() {
    const pending = this.state?.grow;
    if (pending && !pending.completedAt) throw new Error(`This fleet is growing to ${pending.machines} machines; call grow({ machines: ${pending.machines} }) again to finish that first.`);
  }
  async prepare(input) {
    if (existsSync(this.journalPath)) this.state = JSON.parse(readFileSync(this.journalPath, 'utf8'));
    this.#requireNoGrow();
    const plan = validateCloudLitePlan(input);
    this.#requireReachable(plan);
    if (this.state) {
      if (JSON.stringify(this.state.plan) !== JSON.stringify(plan)) {
        if (plan.machines > this.state.plan.machines && JSON.stringify({ ...this.state.plan, machines: plan.machines }) === JSON.stringify(plan)) {
          throw new Error(`Existing fleet binding differs: it has ${this.state.plan.machines} machines. Add machines to the running fleet with grow({ machines: ${plan.machines} }).`);
        }
        throw new Error('Existing fleet binding differs.');
      }
    } else {
      const credentials = Object.fromEntries(agentInventory(plan).map(a => [a.id, secret()]));
      writeFileSync(join(this.directory, 'credentials.json'), JSON.stringify({ credentials, operatorToken: secret() }), { mode: 0o600, flag: 'wx' });
      this.state = { schemaVersion: 1, plan, image: null, operations: {}, machines: [], createdAt: new Date().toISOString() }; this.save();
    }
    if (plan.existingApp) {
      // An app made beforehand (for example with a deploy token that may touch only that app): use it as it is,
      // never create or delete it. Only this run's Machines and volumes belong to the fleet.
      await this.stage('app.adopt', async () => {
        const inventory = JSON.parse(await this.fly(['machine', 'list', '--app', plan.app, '--json']) || '[]');
        if (!Array.isArray(inventory)) throw new Error('The existing app could not be read.');
        return { app: plan.app, adopted: true };
      });
    } else {
      await this.stage('app.create', async () => { await this.fly(['apps', 'create', plan.app, '--org', plan.org ?? 'personal', ...(plan.network ? ['--network', plan.network] : [])]); return { app: plan.app }; });
    }
    return this.snapshot();
  }
  async deploy(input, { image, imageSource, channel, githubToken, bundlePath, evidenceTokens, deployKey, providerKey, mcpSecrets } = {}) {
    const providerMode = Boolean(input?.modelProvider);
    requireFleetKeys(input, this.auth, { githubToken, deployKey, providerKey });
    // Keys for the plan's MCP servers: exactly the ones it refers to, checked before anything is created.
    mcpSecrets = validateMcpSecrets(validateCloudLitePlan(input).mcpServers, mcpSecrets);
    if (imageSource) image = (await (await this.upstream()).resolveWorkerImage({ source: imageSource, image, channel })).image;
    if (!image) throw new TypeError('Select an immutable worker image or its upstream FLUJO compatibility advertisement.');
    await this.prepare(input); const plan = this.state.plan;
    if(plan.collection){
      const path=join(this.directory,'evidence-credentials.json');
      if(!evidenceTokens && existsSync(path))evidenceTokens=JSON.parse(readFileSync(path));
      if(!evidenceTokens || Array.from({length:plan.machines},(_,i)=>evidenceTokens[`m${i}`]).some(token=>typeof token!=='string'||token.length<32))throw new Error('Configure one archive credential per machine.');
      if(new Set(Object.values(evidenceTokens)).size!==plan.machines)throw new Error('Archive credentials must be distinct per machine.');
      if(existsSync(path) && hash(JSON.parse(readFileSync(path)))!==hash(evidenceTokens))throw new Error('Retain original archive credentials on recovery.');
      if(!existsSync(path))writeFileSync(path,JSON.stringify(evidenceTokens),{mode:0o600,flag:'wx'});
      // Preflight the external archive before provisioning paid worker machines.
      for(const [machineId,token]of Object.entries(evidenceTokens)){
        const identity=await createEvidenceClient({url:plan.collection.url,token}).identity();
        if(identity.runId!==plan.runId || identity.machineId!==machineId)throw new Error('Archive credential is bound to a different run/machine.');
      }
    }
    if (this.state.image && this.state.image !== image) throw new Error('Existing fleet image differs.');
    this.state.image = image; this.save();
    let bootstrapPath;
    if (bundlePath) {
      if (!isAbsolute(bundlePath)) throw new TypeError('Select an absolute SDK tarball path.');
      const bundleDigest = hash(readFileSync(bundlePath));
      if (this.state.bundleSha256 && this.state.bundleSha256 !== bundleDigest) throw new Error('Existing fleet bundle differs.');
      this.state.bundleSha256 = bundleDigest; this.save();
      bootstrapPath = join(this.directory, 'bootstrap.sh'); writeFileSync(bootstrapPath, cloudLiteBootstrap(bundleDigest, { workerProgram: plan.workerProgram }), { mode: 0o600 });
    }
    const { credentials, operatorToken } = JSON.parse(readFileSync(join(this.directory, 'credentials.json')));
    const initialAuth = providerMode ? {} : this.auth.read(); this.knownSecrets = [githubToken, initialAuth.accessToken, operatorToken, deployKey, providerKey, ...Object.values(mcpSecrets), ...Object.values(credentials),...Object.values(evidenceTokens??{})];
    await this.stage('app.credentials', async () => {
      const config = bootSettings({ plan, credentials, operatorToken, initialAuth, githubToken, evidenceTokens, deployKey, providerKey, mcpSecrets });
      this.knownSecrets.push(config);
      await this.fly(['secrets', 'import', '--app', plan.app, '--stage'], { input: `FACTORY_CLOUD_BOOTSTRAP_B64=${config}\n` });
      return { staged: true };
    });
    for (let index = 0; index < plan.machines; index++) await this.#createMachine(index, { image, bundlePath, bootstrapPath });
    this.state.status = 'provisioned'; this.save(); return this.snapshot();
  }
  /**
   * Create machine m<index> of the journal's plan with its own volume, as the journaled stages `m<index>.volume` and
   * `m<index>.machine-create`: a stage that succeeded is not repeated, so a call that stopped part way continues here.
   */
  async #createMachine(index, { image, bundlePath, bootstrapPath, metadata = {} }) {
    const plan = this.state.plan;
    const name = machineName(plan.runId, index);
    const volume = await this.stage(`m${index}.volume`, async () => {
      const raw = await this.fly(['volumes', 'create', `factory_m${index}`, '--app', plan.app, '--region', plan.region, '--size', String(plan.diskGb), '--scheduled-snapshots=false', '--yes', '--json']);
      const parsed = JSON.parse(raw); return { id: parsed.id ?? parsed.ID };
    });
    // A creation whose outcome was unknown: the provider may have made the machine and only its answer, or the read
    // after it, was lost. Look for it by name. One that is there is the fleet's own from now on; one that is not is
    // created again, under an entry of its own. That cannot make a second machine: the volume above holds on to the
    // machine it is attached to, so the provider refuses another one with it.
    const createKey = `m${index}.machine-create`;
    let createEntry = createKey;
    for (let attempt = 2; this.#open(createEntry); attempt++) {
      const kept = this.state.machines.find(machine => machine.name === name);
      if (kept) return kept;
      const inventory = JSON.parse(await this.fly(['machine', 'list', '--app', plan.app, '--json']) || '[]');
      const { adopted, problems } = this.#adoptUncertain(inventory);
      if (problems.length) throw new Error(problems.join(' '));
      const found = adopted.find(machine => machine.name === name);
      if (found) return found;
      createEntry = `${createKey}.retry-${attempt}`;
    }
    const upstream = await this.upstream();
    const base = upstream.buildMachineConfig({ image, volumeId: volume.id, owner: plan.runId }, { idle: false, memoryMb: plan.memoryMb });
    const config = { ...base, ...machineConfig(plan, { image, volumeId: volume.id, index, environment: {
      FACTORY_MACHINE_INDEX: String(index), ...(index ? { FACTORY_BOARD_MACHINE_ID: this.state.machines[0]?.id } : {}),
    } }) };
    Object.assign(config.metadata, metadata);
    config.init = { exec: bundlePath ? ['/bin/bash', '/opt/factory-bootstrap.sh'] : ['node', '/opt/factory/bin/factory-cloud-runtime.mjs'] };
    const configPath = join(this.directory, `m${index}.machine.json`); writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
    const old = this.state.operations[`m${index}.machine`];
    if (old?.state === 'unknown' && old.error?.includes('unknown flag: --json')) {
      const inventory = JSON.parse(await this.fly(['machine', 'list', '--app', plan.app, '--json']));
      if (inventory.some(x => x.name === name || x.Name === name)) throw new Error('A machine exists despite the CLI validation refusal; retain the original outcome.');
      this.state.operations[`m${index}.machine`] = { ...old, state: 'not_applied', reconciliation: 'Closed CLI argument refusal plus exact-name provider absence.' }; this.save();
    }
    // Fly's Machines API refuses a request body over 1 MB with a bare 400; refuse it here, before anything is journaled.
    const requestBytes = Buffer.byteLength(JSON.stringify({ name, region: plan.region, config }))
      + (bundlePath ? Math.ceil(statSync(bundlePath).size / 3) * 4 + Math.ceil(statSync(bootstrapPath).size / 3) * 4 + 200 : 0);
    if (requestBytes > this.machineRequestLimit && !this.state.operations[createKey]) {
      throw new Error('The machine request is over the Machines API limit of 1 MB; pack the SDK bundle with packFactorySdk(file, { worker: true }).');
    }
    const machine = await this.stage(createEntry, async () => {
      if (bundlePath) config.files = [
        { guest_path: '/tmp/factory-sdk.tgz', raw_value: readFileSync(bundlePath).toString('base64') },
        { guest_path: '/opt/factory-bootstrap.sh', raw_value: readFileSync(bootstrapPath).toString('base64') },
      ];

      // This is flujo-cloud's existing Machines API helper. No positional CLI
      // image resolver, image build, registry login or push occurs here.
      await upstream.createMachine({ app: plan.app, name, region: plan.region, config });
      const inventory = JSON.parse(await this.fly(['machine', 'list', '--app', plan.app, '--json']));
      const matching = inventory.filter(x => x.name === name || x.Name === name);
      if (matching.length !== 1) throw new Error('Exactly one original machine must be observed after creation.');
      const value = matching[0]; const id = value.id ?? value.ID;
      if (typeof id !== 'string' || !/^[a-zA-Z0-9-]+$/.test(id)) throw new Error('Provider machine identity was not confirmed.');
      return { id, name, volumeId: volume.id, config: { cpuKind: plan.cpuKind, cpus: plan.cpus, memoryMb: plan.memoryMb, diskGb: plan.diskGb } };
    });
    if (!this.state.machines.some(x => x.id === machine.id)) { this.state.machines.push(machine); this.save(); }
    return machine;
  }
  /**
   * Machines whose creation had an unknown outcome and that the journal does not hold yet: found in the provider's
   * `inventory` by name and run label, and recorded as the fleet's own (in index order), so a stop, the operator's
   * health check and a pause see them like the others. Returns those recorded now, and a problem for each name that
   * more than one machine of this run has (nothing is recorded for it).
   */
  /** The names of machines whose creation had an unknown outcome and that the journal does not hold. */
  #uncertainNames() {
    const names = new Set();
    for (const [key, operation] of Object.entries(this.state?.operations ?? {})) {
      const match = /^m(\d+)\.machine-create(?:\.retry-\d+)?$/.exec(key);
      if (match && operation.state !== 'succeeded') names.add(machineName(this.state.plan.runId, Number(match[1])));
    }
    return [...names].filter(name => !this.state.machines.some(machine => machine.name === name));
  }
  #adoptUncertain(inventory) {
    const plan = this.state.plan, adopted = [], problems = [];
    for (const name of this.#uncertainNames()) {
      const found = inventory.filter(value => (value.name ?? value.Name) === name && value.config?.metadata?.['factory.run'] === plan.runId
        && !['destroyed', 'destroying'].includes(value.state));
      if (found.length > 1) { problems.push(`${found.length} machines are named ${name} (${found.map(value => value.id ?? value.ID).join(', ')}); look at them before going on.`); continue; }
      if (!found.length) continue;
      const value = found[0], id = value.id ?? value.ID;
      if (typeof id !== 'string' || !/^[a-zA-Z0-9-]+$/.test(id)) { problems.push(`The provider's machine ${name} has no usable id.`); continue; }
      const index = indexOf(name), volumeId = value.config?.mounts?.[0]?.volume ?? this.state.operations[`m${index}.volume`]?.result?.id ?? null;
      const machine = { id, name, volumeId, config: { cpuKind: plan.cpuKind, cpus: plan.cpus, memoryMb: plan.memoryMb, diskGb: plan.diskGb },
        reconciled: 'Found by name at the provider after a creation with an unknown outcome.' };
      this.state.machines.push(machine);
      this.state.machines.sort((a, b) => indexOf(a.name) - indexOf(b.name));
      adopted.push(machine);
      this.event('machine.reconciled', { machineId: id, name });
    }
    if (adopted.length) this.save();
    return { adopted, problems };
  }
  /**
   * Ask the coordinator through the fleet's one private connection, opened on first use and shared by calls at the same
   * time. When the coordinator refuses, the error carries the HTTP `status` and the coordinator's own words.
   */
  async request(path, body) {
    let connection;
    try { connection = this.connection ?? await this.#connect(); }
    catch (error) {
      // m0 restarting or a proxy that is slow to come up passes; another owner of m0, or a fleet being stopped, does not.
      if (/is not started|did not become ready/.test(error?.message ?? '')) COORDINATOR_ERRORS.add(error);
      throw error;
    }
    // Only a broken connection is dropped, and only by a caller that still uses it: others may already have a new one.
    const drop = async error => { if (typeof error === 'object' && error) COORDINATOR_ERRORS.add(error); if (this.connection === connection) await this.disconnect(); throw error; };
    try { connection.check(); } catch (error) { return drop(error); }
    const { operatorToken } = JSON.parse(readFileSync(join(this.directory, 'credentials.json')));
    let response, text;
    try {
      response = await fetch(`${connection.origin}${path}`, { method: body === undefined ? 'GET' : 'POST',
        headers: { Authorization: `Bearer ${operatorToken}`, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'error', signal: AbortSignal.timeout(30000) });
      if (response.ok) return await response.json();
      text = await response.text();
    } catch (error) { return drop(error); }
    let reason; try { reason = JSON.parse(text).error; } catch { /* not the coordinator's own answer */ }
    const error = Object.assign(new Error(`Fleet coordinator ${path} returned ${response.status}${typeof reason === 'string' && reason ? `: ${reason.slice(0, 2000)}` : '.'}`), { status: response.status });
    if (response.status >= 500) COORDINATOR_ERRORS.add(error);
    throw error;
  }
  /** Calls that need a connection at the same time open one together; it is the fleet's connection only once it answers. */
  async #connect() {
    // A fleet being stopped or retired has no coordinator to reach: never open a proxy for it (a caller's late status
    // read would otherwise leave a private proxy process running after the fleet is gone).
    if (this.closed()) throw new Error('The fleet is being stopped or is retired: no connection to its coordinator is opened.');
    return this.connecting ??= this.#openConnection().finally(() => { this.connecting = null; });
  }
  async #openConnection() {
    const upstream = await this.upstream();
    const inventory = JSON.parse(await this.fly(['machine', 'list', '--app', this.state.plan.app, '--json']));
    const first = this.state.machines[0];
    const owned = inventory.find(x => x.id === first?.id);
    if (!owned || owned.config?.metadata?.['factory.run'] !== this.state.plan.runId || owned.config?.metadata?.['factory.machine'] !== 'm0') {
      throw new Error('Coordinator Machine ownership differs from the original fleet journal.');
    }
    if (owned.state !== 'started') throw new Error('Original coordinator Machine is not started.');
    const connection = this.opening = await upstream.proxy({ app: this.state.plan.app, org: this.state.plan.org ?? 'personal', machineId: first.id, localPort: await upstream.unusedLoopbackPort() });
    const deadline = Date.now() + 30000;
    try {
      for (;;) {
        // the fleet was stopped or disconnected while this proxy was being opened: close it again at once
        if (this.closed() || this.opening !== connection) throw new Error('The fleet was stopped while its connection was being opened.');
        connection.check();
        try {
          const response = await fetch(connection.origin + '/health', { signal: AbortSignal.timeout(2000), redirect: 'error' });
          const health = await response.json();
          if (response.ok && health.runId === this.state.plan.runId && health.runtime === 'factory-cloud-lite' && this.opening === connection && !this.closed()) break;
        } catch { /* flujo-cloud starts the owned proxy asynchronously. */ }
        if (Date.now() >= deadline) throw new Error('Original coordinator did not become ready through the upstream private proxy.');
        await new Promise(resolve => setTimeout(resolve, 500));
      }
    } catch (error) { if (this.opening === connection) { this.opening = null; await connection.stop(); } throw error; }
    this.opening = null; this.connection = connection;
    return connection;
  }
  async disconnect() {
    const open = [this.connection, this.opening].filter(Boolean); this.connection = null; this.opening = null;
    for (const connection of open) await connection.stop();
  }
  /** Being stopped here, or retired: from then on no new connection to the coordinator is opened (start() opens it up again). */
  closed() { return !!this.closing || this.state?.status === 'retired'; }
  async start({ attempt, exclude = [], includeParked = false } = {}) {
    if (!/^[a-z0-9-]{3,64}$/.test(attempt ?? '')) throw new TypeError('Select a stable recovery attempt identity.');
    const skip = new Set(Array.isArray(exclude) ? exclude : []);
    if (!includeParked) {
      try {
        const opState = JSON.parse(readFileSync(join(this.directory, 'operator', 'state.json'), 'utf8'));
        for (const machine of this.state.machines ?? []) {
          const short = /-(m\d+)$/.exec(machine.name ?? '')?.[1] ?? machine.name;
          if (opState?.machines?.[short]?.parked) skip.add(machine.id);
        }
      } catch { /* no operator state */ }
    }
    this.closing = false;
    // A stop that follows this start is a new stop, with its own journal entries (see stop()).
    if (this.state.startAttempt !== attempt) { this.state.startAttempt = attempt; this.save(); }
    // Every machine is tried: one the provider refuses does not keep the ones after it stopped. The error names those
    // that did not start; calling start() again (with the same attempt, too) tries them again.
    const failed = [];
    for (const machine of [...this.state.machines]) {
      if (skip.has(machine.id)) continue;
      try {
        await this.#repeatable(`${machine.id}.start.${attempt}`, async () => {
          const inventory = JSON.parse(await this.fly(['machine', 'list', '--app', this.state.plan.app, '--json']));
          const original = inventory.find(value => value.id === machine.id);
          if (!original || original.name !== machine.name || original.config?.metadata?.['factory.run'] !== this.state.plan.runId) throw new Error('Start requires the original owned Machine identity.');
          if (original.state !== 'started') {
            // 'created': updated while stopped (updatePlan), and not started since; 'failed' and 'suspended' start as well.
            if (!['stopped', 'created', 'failed', 'suspended'].includes(original.state)) throw new Error(`Original Machine is ${original.state}; observe it before starting.`);
            await this.fly(['machine', 'start', machine.id, '--app', this.state.plan.app]);
          }
          const readback = JSON.parse(await this.fly(['machine', 'list', '--app', this.state.plan.app, '--json'])).find(value => value.id === machine.id);
          return { machineId: machine.id, state: readback?.state };
        });
      } catch (error) { failed.push({ machine, error }); }
    }
    if (failed.length) {
      throw Object.assign(new Error(`Could not start ${failed.map(({ machine, error }) => `${machine.name ?? machine.id} (${redact(error.message, this.knownSecrets)})`).join(', ')}. Every other machine is started; call start() again to retry, or stop() to stop them.`,
        { cause: failed[0].error }), { machineIds: failed.map(({ machine }) => machine.id) });
    }
    // A sealed fleet stays stopped in the journal: its sessions cannot resume work.
    if (this.state.status === 'stopped' && !this.state.shutdownIntent) { this.state.status = 'provisioned'; this.save(); }
    return this.snapshot();
  }
  async observe({ maxPages = DEFAULT_OBSERVATION_PAGES } = {}) {
    if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 25) throw new TypeError('Select a bounded trace page budget.');
    // A watcher may run beside a deployment/recovery controller. Its cursor and
    // observations must never replace that controller's provisioning receipts.
    const observationPath = join(this.directory, 'observation.json');
    const snapshot = await this.request('/operator/status');
    if (snapshot.refreshRequested && this.auth) { const auth = await this.auth.refresh(); this.knownSecrets?.push(auth.accessToken); await this.request('/operator/auth', auth); }
    const retained = existsSync(observationPath) ? JSON.parse(readFileSync(observationPath, 'utf8')) : null;
    if (retained && retained.runId !== this.state.plan.runId) throw new Error('Observation journal belongs to another fleet.');
    const observedWatermark = Number.isSafeInteger(snapshot.traceSequence) && snapshot.traceSequence >= 0 ? snapshot.traceSequence : null;
    if (observedWatermark === null) throw new Error('Fleet status did not provide a fixed trace watermark.');
    const priorWatermark = retained?.collection?.complete === false ? retained.traceWatermark : null;
    const traceWatermark = priorWatermark ?? observedWatermark;
    if (!Number.isSafeInteger(traceWatermark) || traceWatermark < 0 || traceWatermark > observedWatermark) throw new Error('Retained trace watermark is invalid or ahead of coordinator status.');
    const traceFile = join(this.directory, 'traces.jsonl');
    let traceCursor = retained?.traceCursor ?? this.state.traceCursor ?? 0;
    if (!Number.isSafeInteger(traceCursor) || traceCursor < 0) throw new Error('Retained trace cursor is invalid.');
    if (traceCursor > traceWatermark) throw new Error('Retained trace cursor is ahead of its fixed watermark.');
    const durableCursor = lastPersistedTraceSequence(traceFile);
    if (durableCursor < traceCursor) throw new Error('Retained trace cursor is ahead of durable trace evidence.');
    if (durableCursor > traceWatermark) throw new Error('Durable trace evidence is ahead of the fixed collection watermark.');
    // A crash after append+fsync but before cursor replacement leaves complete
    // rows in the trace file. Reconcile from that durable tail without appending
    // the same rows again.
    traceCursor = durableCursor;
    let pages = 0;
    let lastPageEvents = 0;
    let eventsCollected = 0;
    const observationStarted = Date.now();
    while (traceCursor < traceWatermark && pages < maxPages) {
      const report = await this.request(`/operator/events?after=${traceCursor}&through=${traceWatermark}`);
      if (!Array.isArray(report.events) || report.events.length > TRACE_PAGE_SIZE) throw new Error('Coordinator returned an invalid bounded trace page.');
      if (!report.events.length) break;
      const pageBytes = report.events.reduce((total, event) => total + Buffer.byteLength(JSON.stringify(event)), 0);
      if (pageBytes > TRACE_PAGE_BYTE_LIMIT && !(report.events.length === 1 && pageBytes <= TRACE_SINGLE_RECORD_LIMIT)) {
        throw new Error('Coordinator returned a trace page above the byte limit.');
      }
      const nextCursor = appendTracePage(traceFile, report.events, traceCursor, traceWatermark);
      if (nextCursor <= traceCursor) throw new Error('Trace page did not advance within the fixed watermark.');
      traceCursor = nextCursor;
      pages++;
      lastPageEvents = report.events.length;
      eventsCollected += report.events.length;
      const collection = { traceCursor, traceWatermark, observedWatermark, complete: traceCursor >= traceWatermark,
        remainingLag: Math.max(0, traceWatermark - traceCursor), observedLag: Math.max(0, observedWatermark - traceCursor),
        pages, eventsCollected, lastPageEvents, durationMs: Date.now() - observationStarted };
      persistObservation(observationPath, { runId: this.state.plan.runId, traceCursor, traceWatermark, observation: snapshot, collection });
    }
    const collection = { traceCursor, traceWatermark, observedWatermark, complete: traceCursor >= traceWatermark,
      remainingLag: Math.max(0, traceWatermark - traceCursor), observedLag: Math.max(0, observedWatermark - traceCursor),
      pages, eventsCollected, lastPageEvents, durationMs: Date.now() - observationStarted };
    snapshot.traceCollection = collection;
    persistObservation(observationPath, { runId: this.state.plan.runId, traceCursor, traceWatermark, observation: snapshot, collection });
    this.state = JSON.parse(readFileSync(this.journalPath, 'utf8'));
    this.state.traceCursor = traceCursor; this.state.observation = snapshot;
    return snapshot;
  }
  snapshot() { return structuredClone(this.state); }
  async command(agent, { id, action = 'message', message, expectedThreadId, expectedTurnId } = {}) {
    // The coordinator binds an omitted legacy stop target when it first
    // records the stable id, then reuses that stored binding on retries.
    return this.request('/operator/command', { id, recipient: agent, action, message, expectedThreadId, expectedTurnId });
  }
  /**
   * The journal's own machines as the provider sees them now: name, index (m<i>), Fly state, the plan and bundle in
   * their metadata, and the last exit Fly recorded (code, OOM). Machines of other runs in the same app are left out.
   */
  async machineStates() {
    if (existsSync(this.journalPath)) this.state = JSON.parse(readFileSync(this.journalPath, 'utf8'));
    const inventory = JSON.parse(await this.fly(['machine', 'list', '--app', this.state.plan.app, '--json']) || '[]');
    // A machine whose creation had an unknown outcome is one of them once the provider shows it.
    const { problems } = this.#adoptUncertain(inventory);
    for (const problem of problems) this.event('machine.uncertain', { problem });
    return this.state.machines.map((machine, index) => {
      const seen = inventory.find(value => value.id === machine.id && value.config?.metadata?.['factory.run'] === this.state.plan.runId);
      const exit = (seen?.events ?? []).filter(event => event?.type === 'exit').sort((a, b) => (b.timestamp ?? 0) - (a.timestamp ?? 0))[0];
      const exitEvent = exit?.request?.exit_event;
      return { id: machine.id, name: machine.name, index, state: seen?.state ?? 'missing',
        plan: seen?.config?.metadata?.['factory.plan'] ?? null, bundle: seen?.config?.metadata?.['factory.bundle'] ?? null,
        lastExit: exit ? { at: exit.timestamp ? new Date(exit.timestamp).toISOString() : null, code: exitEvent?.exit_code ?? null, oom: exitEvent?.oom_killed ?? false } : null };
    });
  }
  /**
   * Start one of the journal's machines that stopped (or was created and never started) on its own, with the settings
   * it already has. Unlike start(), nothing is journaled: a later stop() or start() of the whole fleet is unchanged.
   * Returns the state read back, or `{ started: false, state }` for a machine that is running or on its way.
   */
  async startMachine(machineId) {
    const machine = this.state.machines.find(value => value.id === machineId);
    if (!machine) throw new TypeError('Select one of the fleet journal\'s own machines.');
    if (this.closed() || this.state.shutdownIntent) throw new Error('This fleet is being stopped or is retired: its machines are not started again.');
    const original = await this.#ownedMachine(machine, 'Starting a machine');
    if (!['stopped', 'created', 'suspended', 'failed'].includes(original.state)) return { machineId, started: false, state: original.state };
    await this.fly(['machine', 'start', machine.id, '--app', this.state.plan.app]);
    const readback = JSON.parse(await this.fly(['machine', 'list', '--app', this.state.plan.app, '--json'])).find(value => value.id === machine.id);
    this.event('machine.started', { machineId, name: machine.name, from: original.state, state: readback?.state });
    return { machineId, started: true, state: readback?.state };
  }
  /** Stop one worker machine (never m0, which holds the board); its volume, sessions and settings stay. */
  async stopMachine(machineId) {
    const index = this.state.machines.findIndex(value => value.id === machineId);
    if (index < 0) throw new TypeError('Select one of the fleet journal\'s own machines.');
    if (index === 0) throw new Error('m0 holds the board; it stops only with the whole fleet.');
    const machine = this.state.machines[index], original = await this.#ownedMachine(machine, 'Stopping a machine');
    if (['stopped', 'stopping', 'created', 'suspended'].includes(original.state)) return { machineId, stopped: false, state: original.state };
    await this.fly(['machine', 'stop', machine.id, '--app', this.state.plan.app]);
    this.event('machine.stopped', { machineId, name: machine.name });
    return { machineId, stopped: true };
  }
  /** Replace only the runtime bundle on the original, journal-owned Machines. */
  async updateRuntime({ bundlePath, machineIds } = {}) {
    if (!isAbsolute(bundlePath ?? '')) throw new TypeError('Select an absolute SDK tarball path.');
    const digest = hash(readFileSync(bundlePath));
    const selected = machineIds === undefined ? this.state.machines : this.state.machines.filter(machine => machineIds.includes(machine.id));
    if (machineIds !== undefined && (!Array.isArray(machineIds) || !machineIds.length || new Set(machineIds).size !== machineIds.length || selected.length !== machineIds.length)) {
      throw new TypeError('Select original journal-owned Machine identities.');
    }
    const bootstrapPath = join(this.directory, `bootstrap-${digest}.sh`);
    writeFileSync(bootstrapPath, cloudLiteBootstrap(digest, { workerProgram: this.state.plan.workerProgram }), { mode: 0o600 });
    for (const machine of selected) {
      // Updating a machine to the same bundle twice does no harm, so an update whose answer was lost is sent again.
      await this.#repeatable(`${machine.id}.runtime.${digest}`, async () => {
        const original = await this.#ownedMachine(machine, 'Runtime update');
        const readback = await this.#replaceMachine(machine, original, { digest, bundlePath, bootstrapPath });
        return { machineId: machine.id, digest, state: readback.state };
      });
    }
    this.state.runtimeBundles = { ...this.state.runtimeBundles, ...Object.fromEntries(selected.map(machine => [machine.id, digest])) };
    if (selected.length === this.state.machines.length) this.state.bundleSha256 = digest;
    this.save(); return { updated: selected.length, digest };
  }
  /** The provider's record of one of this journal's own Machines, after checking that it is still that Machine. */
  async #ownedMachine(machine, what) {
    const inventory = JSON.parse(await this.fly(['machine', 'list', '--app', this.state.plan.app, '--json']));
    const original = inventory.find(value => value.id === machine.id);
    if (!original || original.name !== machine.name || original.config?.metadata?.['factory.run'] !== this.state.plan.runId) {
      throw new Error(`${what} requires the exact original Machine identity.`);
    }
    return original;
  }
  /**
   * Make the next machine update load the app's latest secrets. flyctl remembers, in the user's own config file, the
   * secrets version it last set for each app and asks Fly for at least that version on `machine update`. Another flyctl
   * on the same account (a second fleet, a conductor) rewrites that file from its own older copy, so the remembered
   * version can go back: the machine then boots with an older secret. `secrets sync` remembers the latest version again.
   */
  async #syncSecrets() {
    try { await this.fly(['secrets', 'sync', '--app', this.state.plan.app]); }
    catch (error) { this.event('secrets.sync_failed', { error: redact(error.message, this.knownSecrets ?? []) }); }
  }
  /**
   * Update one original Machine to the SDK bundle `digest`, with the staged secrets and any extra `metadata`. On Fly an
   * update also loads the app's staged secrets. A machine that is not running stays stopped with `skipStart`.
   */
  async #replaceMachine(machine, original, { digest, bundlePath, bootstrapPath, metadata = {}, skipStart = false }) {
    await this.#syncSecrets();
    const config = original.config;
    config.init = { exec: ['/bin/bash', '/opt/factory-bootstrap.sh'] };
    config.env.FACTORY_BOARD_MACHINE_ID = this.state.machines[0].id;
    config.env.FACTORY_BOARD_PORT = '4200';
    config.services = [];
    config.metadata['factory.bundle'] = digest;
    Object.assign(config.metadata, metadata);
    const plan = metadata['factory.plan'] ? `.${metadata['factory.plan'].slice(0, 16)}` : '';
    const configPath = join(this.directory, `${machine.id}.${digest}${plan}.machine.json`);
    writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 });
    await this.fly(['machine', 'update', machine.id, '--app', this.state.plan.app, '--machine-config', configPath,
      '--file-local', `/tmp/factory-sdk.tgz=${bundlePath}`, '--file-local', `/opt/factory-bootstrap.sh=${bootstrapPath}`,
      ...(skipStart ? ['--skip-start'] : []), '--yes', '--detach']);
    const readback = JSON.parse(await this.fly(['machine', 'list', '--app', this.state.plan.app, '--json'])).find(value => value.id === machine.id);
    if (readback?.config?.metadata?.['factory.bundle'] !== digest || readback.config.env.FACTORY_BOARD_MACHINE_ID !== this.state.machines[0].id
      || Object.entries(metadata).some(([key, value]) => readback.config.metadata[key] !== value)) {
      throw new Error('Original Machine did not confirm the runtime update.');
    }
    return readback;
  }
  /**
   * Change a running fleet's plan without a new run: its `reasoningEffort`, or its `modelProvider` (another endpoint of
   * the same served model). The run, its machines and volumes, the board with its tasks, every credential and the
   * agents' sessions stay; only these settings change, so a turn in progress on a machine ends when that machine
   * restarts and its agent resumes its thread.
   *
   * Everything is checked before anything is staged: only these two settings may change, the served model stays, and
   * an effort must be one the provider lists in `efforts` (when it lists them). Then the new boot settings are staged
   * and each machine is updated, one at a time and the board's machine (m0) last, with the SDK bundle at `bundlePath`
   * (the one the machines run, or a newer one: then this is also a runtime update, in the same restart). A machine that
   * is stopped is updated and stays stopped. The keys go to the machines again, as for `deploy`, since the staged
   * settings hold them.
   *
   * A machine counts as done only when its running runtime shows the new settings (`machine exec` reads a fingerprint
   * of them, never the settings). Fly can boot a machine with an older version of the app secret; such a machine is
   * updated again, up to three times. Calling again with the same settings finishes an update that stopped part way,
   * and checks machines an earlier update counted as done without that proof.
   */
  async updatePlan(changes, { bundlePath, githubToken, deployKey, providerKey, mcpSecrets, timeoutMs = 300000, pollMs = 5000, signal } = {}) {
    if (existsSync(this.journalPath)) this.state = JSON.parse(readFileSync(this.journalPath, 'utf8'));
    if (!changes || typeof changes !== 'object' || Array.isArray(changes) || !Object.keys(changes).length) throw new TypeError(`Name the settings to change: ${PLAN_UPDATES.join(' or ')}.`);
    const others = Object.keys(changes).filter(name => !PLAN_UPDATES.includes(name));
    if (others.length) throw new TypeError(`A running fleet can change only its ${PLAN_UPDATES.join(' and ')}; ${others.join(', ')} needs a new run.`);
    this.#requireNoGrow();
    if (!this.state?.plan || this.state.machines?.length !== this.state.plan.machines) throw new Error('Deploy the whole fleet before changing its plan.');
    if (this.state.status === 'retired' || this.state.shutdownIntent) throw new Error('This fleet is shut down for good; its plan no longer changes.');
    if (!isAbsolute(bundlePath ?? '')) throw new TypeError('Select the absolute SDK tarball path: the bundle the machines run, or a newer one.');
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || !Number.isSafeInteger(pollMs) || pollMs < 1) throw new TypeError('Select a timeout of at least 1000 ms and a positive poll interval.');
    const current = this.state.plan;
    const plan = validateCloudLitePlan({ ...current, ...changes });
    if (hash(planIdentity(plan)) !== hash(planIdentity(current))) throw new Error('A running fleet keeps its served model: only its reasoning effort and model endpoint can change. Another model needs a new run.');
    this.#requireReachable(plan);
    requireFleetKeys(plan, this.auth, { githubToken, deployKey, providerKey });
    mcpSecrets = validateMcpSecrets(plan.mcpServers, mcpSecrets);
    const digest = hash(plan), bundleDigest = hash(readFileSync(bundlePath));
    const { credentials, operatorToken } = JSON.parse(readFileSync(join(this.directory, 'credentials.json')));
    const evidenceTokens = plan.collection ? JSON.parse(readFileSync(join(this.directory, 'evidence-credentials.json'))) : undefined;
    const initialAuth = plan.modelProvider ? {} : this.auth.read();
    const settings = bootSettings({ plan, credentials, operatorToken, initialAuth, githubToken, evidenceTokens, deployKey, providerKey, mcpSecrets });
    this.knownSecrets = [...(this.knownSecrets ?? []), githubToken, initialAuth.accessToken, operatorToken, deployKey, providerKey, ...Object.values(mcpSecrets),
      ...Object.values(credentials), ...Object.values(evidenceTokens ?? {}), settings];
    const settingsSha256 = hash(settings);
    // Machines an earlier call already proved, for these same settings and bundle.
    const previous = this.state.planUpdate;
    const done = previous?.digest === digest && previous.bundleSha256 === bundleDigest && previous.settingsSha256 === settingsSha256 ? { ...previous.done } : {};
    if (digest === hash(current) && bundleDigest === this.state.bundleSha256 && previous?.completedAt && this.state.machines.every(machine => done[machine.id])) {
      return { updated: 0, digest, bundleSha256: bundleDigest, reasoningEffort: plan.reasoningEffort, unchanged: true };
    }
    const bootstrapPath = join(this.directory, `bootstrap-${bundleDigest}.sh`);
    writeFileSync(bootstrapPath, cloudLiteBootstrap(bundleDigest, { workerProgram: plan.workerProgram }), { mode: 0o600 });
    this.state.planUpdate = { digest, bundleSha256: bundleDigest, settingsSha256, changes: Object.keys(changes), startedAt: new Date().toISOString(), done }; this.save();
    this.event('plan.update_started', { digest, bundleSha256: bundleDigest, changes: Object.keys(changes) });
    // Staging the same settings again changes nothing, so a repeated call stages them again rather than trusting an earlier outcome.
    await this.fly(['secrets', 'import', '--app', plan.app, '--stage'], { input: `FACTORY_CLOUD_BOOTSTRAP_B64=${settings}\n` });
    this.state.plan = plan; this.state.planUpdate.stagedAt = new Date().toISOString(); this.save();
    this.event('plan.staged', { digest });
    // Worker machines first and the board's machine last: the board keeps serving the others while they restart.
    let updated = 0;
    for (const machine of [...this.state.machines.slice(1), this.state.machines[0]]) {
      if (done[machine.id]) continue;
      halt(signal, 'updatePlan');
      const outcome = await this.#loadSettings(machine, { digest, bundleDigest, bundlePath, bootstrapPath, settingsSha256, timeoutMs, pollMs, again: 'updatePlan', signal });
      if (outcome.updated) updated++;
      done[machine.id] = outcome.state;
      this.state.planUpdate.done = done; this.save();
    }
    this.state.runtimeBundles = { ...this.state.runtimeBundles, ...Object.fromEntries(this.state.machines.map(machine => [machine.id, bundleDigest])) };
    this.state.bundleSha256 = bundleDigest;
    this.state.planUpdate.completedAt = new Date().toISOString(); this.save();
    const confirmed = Object.values(done).filter(value => value === 'running').length, stopped = Object.values(done).filter(value => value === 'stopped').length;
    this.event('plan.updated', { digest, updated, confirmed, stopped });
    return { updated, confirmed, stopped, digest, bundleSha256: bundleDigest, reasoningEffort: plan.reasoningEffort };
  }
  /**
   * Load the staged settings into one of the journal's machines and prove that its runtime started with them. A running
   * machine whose metadata already shows this plan and bundle is only checked; any other is updated with the bundle at
   * `bundlePath` (a stopped one stays stopped and cannot be checked). A machine that boots with an older version of the
   * app secret is updated again, up to three times. `again` names the call that finishes the work when this stops.
   * Returns whether the machine is now 'running' (proven) or 'stopped', and whether it was updated.
   */
  async #loadSettings(machine, { digest, bundleDigest, bundlePath, bootstrapPath, settingsSha256, timeoutMs, pollMs, again, signal }) {
    const seconds = Math.round(timeoutMs / 1000), app = this.state.plan.app;
    let original = await this.#ownedMachine(machine, 'A plan update');
    const running = RUNNING.has(original.state);
    let load = !running || original.config?.metadata?.['factory.plan'] !== digest || original.config.metadata['factory.bundle'] !== bundleDigest;
    let updated = false;
    for (let attempt = 1; ; attempt++) {
      if (load) {
        // A new marker on every attempt makes each one a real change of the machine, so Fly loads the secrets again.
        const metadata = { 'factory.plan': digest, 'factory.settings': `${settingsSha256.slice(0, 16)}.${Date.now().toString(36)}` };
        let observed = await this.#replaceMachine(machine, original, { digest: bundleDigest, bundlePath, bootstrapPath, metadata, skipStart: !running });
        updated = true;
        this.event('plan.machine_updated', { machineId: machine.id, digest, running, attempt });
        // One machine at a time: the next one waits until this one runs again.
        const deadline = Date.now() + timeoutMs;
        while (running && observed?.state !== 'started') {
          if (Date.now() >= deadline) throw new Error(`Machine ${machine.name} has its new settings but did not run again within ${seconds} seconds. Look at it, then call ${again} again with the same settings to update the other machines.`);
          await pause(pollMs, signal); halt(signal, again);
          observed = JSON.parse(await this.fly(['machine', 'list', '--app', app, '--json'])).find(value => value.id === machine.id);
        }
      }
      if (!running) return { state: 'stopped', updated };
      const seen = await this.#runtimeSettings(machine, Date.now() + timeoutMs, pollMs, again, signal);
      if (seen.settingsSha256 === settingsSha256) {
        this.event('plan.machine_confirmed', { machineId: machine.id, reasoningEffort: seen.reasoningEffort });
        return { state: 'running', updated };
      }
      this.event('plan.machine_settings_old', { machineId: machine.id, attempt, reasoningEffort: seen.reasoningEffort });
      if (attempt >= SETTINGS_ATTEMPTS) {
        throw new Error(`Machine ${machine.name} still starts with older settings (reasoning effort ${seen.reasoningEffort ?? 'unknown'}) after ${attempt} updates: Fly keeps giving it an older version of the app secret. Run \`flyctl secrets list --app ${app}\` and look at the machine, then call ${again} again with the same settings.`);
      }
      load = true; original = await this.#ownedMachine(machine, 'A plan update');
    }
  }
  /**
   * Add machines to a running fleet without a new run: raise the plan's `machines` to `machines`, keeping every other
   * setting (`agentsPerMachine` too). The run, its machines, volumes, board, tasks, credentials and the agents' sessions
   * stay. The new agents get their own board credentials; the boot settings with all of them are staged again; the new
   * machines and their volumes are created as the journaled stages `m<i>.volume` / `m<i>.machine-create`, with the
   * image the fleet runs and the SDK bundle at `bundlePath`; then each new machine is checked to run with the new
   * settings, and the board's machine (m0) is updated last with them, so its board enrolls the new agents. The other
   * machines keep running untouched.
   *
   * The bundle must hold a board that takes a larger fleet (this FACTORY or newer): m0 runs it from this update on.
   * A fleet never shrinks (stop the machines it no longer needs instead). Calling again with the same number finishes
   * a grow that stopped part way; once it is done, it changes nothing and returns `{ unchanged: true }`.
   */
  async grow(size, { bundlePath, githubToken, deployKey, providerKey, mcpSecrets, evidenceTokens, timeoutMs = 300000, pollMs = 5000, signal } = {}) {
    if (existsSync(this.journalPath)) this.state = JSON.parse(readFileSync(this.journalPath, 'utf8'));
    if (!size || typeof size !== 'object' || Array.isArray(size)) throw new TypeError('Select how many machines the fleet should have: grow({ machines }).');
    const others = Object.keys(size).filter(name => name !== 'machines');
    if (others.length) throw new TypeError(`A fleet grows only in machines; ${others.join(', ')} stays as it is (agentsPerMachine is fixed for a run, other settings change with updatePlan or a new run).`);
    const { machines } = size;
    if (!Number.isSafeInteger(machines) || machines < 1) throw new TypeError('Select how many machines the fleet should have: a positive whole number.');
    if (!this.state?.plan) throw new Error('Deploy the fleet before growing it.');
    if (this.state.status === 'retired' || this.state.shutdownIntent) throw new Error('This fleet is shut down for good; it no longer grows.');
    const current = this.state.plan, pending = this.state.grow && !this.state.grow.completedAt ? this.state.grow : null;
    if (machines < current.machines) throw new Error(`This fleet has ${current.machines} machines and does not shrink to ${machines}; stop the machines it no longer needs instead.`);
    if (pending && pending.machines !== machines) throw new Error(`This fleet is growing to ${pending.machines} machines; call grow({ machines: ${pending.machines} }) again to finish that first.`);
    if (!pending && machines === current.machines && this.state.machines?.length === machines) {
      return { unchanged: true, machines, agents: machines * current.agentsPerMachine, added: 0 };
    }
    if (!pending && this.state.machines?.length !== current.machines) throw new Error('Deploy the whole fleet before growing it.');
    if (!this.state.image) throw new Error('The fleet journal has no worker image; deploy the fleet before growing it.');
    if (!isAbsolute(bundlePath ?? '')) throw new TypeError('Select the absolute SDK tarball path the new machines and the board machine run.');
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || !Number.isSafeInteger(pollMs) || pollMs < 1) throw new TypeError('Select a timeout of at least 1000 ms and a positive poll interval.');
    const plan = validateCloudLitePlan({ ...current, machines });
    this.#requireReachable(plan);
    requireFleetKeys(plan, this.auth, { githubToken, deployKey, providerKey });
    mcpSecrets = validateMcpSecrets(plan.mcpServers, mcpSecrets);
    const from = pending?.from ?? current.machines;
    // Archive credentials: the ones the fleet has, plus one per new machine, distinct and bound to this run.
    const evidencePath = join(this.directory, 'evidence-credentials.json');
    let evidence;
    if (plan.collection) {
      const kept = existsSync(evidencePath) ? JSON.parse(readFileSync(evidencePath, 'utf8')) : {};
      for (const [machineId, token] of Object.entries(evidenceTokens ?? {})) {
        if (kept[machineId] !== undefined && kept[machineId] !== token) throw new Error('Retain original archive credentials on recovery.');
      }
      evidence = { ...kept, ...evidenceTokens };
      const wanted = Array.from({ length: machines }, (_, index) => `m${index}`);
      if (wanted.some(id => typeof evidence[id] !== 'string' || evidence[id].length < 32)) throw new Error('Configure one archive credential per machine, the new ones too.');
      if (new Set(wanted.map(id => evidence[id])).size !== machines) throw new Error('Archive credentials must be distinct per machine.');
      for (const id of wanted.filter(id => kept[id] === undefined)) {
        const identity = await createEvidenceClient({ url: plan.collection.url, token: evidence[id] }).identity();
        if (identity.runId !== plan.runId || identity.machineId !== id) throw new Error('Archive credential is bound to a different run/machine.');
      }
    }
    const bundleDigest = hash(readFileSync(bundlePath)), digest = hash(plan);
    if (!pending) {
      this.state.grow = { from, machines, digest, bundleSha256: bundleDigest, startedAt: new Date().toISOString(), done: {} }; this.save();
      this.event('fleet.grow_started', { from, machines, digest });
    } else if (pending.bundleSha256 !== bundleDigest) {
      throw new Error('This fleet is growing with another SDK bundle; call grow again with that same bundle to finish first.');
    }
    // Board credentials: the existing ones stay, each new agent gets its own.
    const credentialsPath = join(this.directory, 'credentials.json');
    const stored = JSON.parse(readFileSync(credentialsPath, 'utf8'));
    const minted = agentInventory(plan).filter(agent => !stored.credentials[agent.id]);
    if (minted.length) {
      const next = { ...stored, credentials: { ...stored.credentials, ...Object.fromEntries(minted.map(agent => [agent.id, secret()])) } };
      const temporary = `${credentialsPath}.${secret()}.next`;
      const fd = openSync(temporary, 'wx', 0o600);
      try { writeFileSync(fd, JSON.stringify(next)); fsyncSync(fd); } finally { closeSync(fd); }
      replaceFile(temporary, credentialsPath);
    }
    if (evidence && hash(evidence) !== hash(existsSync(evidencePath) ? JSON.parse(readFileSync(evidencePath, 'utf8')) : {})) {
      const temporary = `${evidencePath}.${secret()}.next`;
      const fd = openSync(temporary, 'wx', 0o600);
      try { writeFileSync(fd, JSON.stringify(evidence)); fsyncSync(fd); } finally { closeSync(fd); }
      replaceFile(temporary, evidencePath);
    }
    const { credentials, operatorToken } = JSON.parse(readFileSync(credentialsPath, 'utf8'));
    const initialAuth = plan.modelProvider ? {} : this.auth.read();
    const settings = bootSettings({ plan, credentials, operatorToken, initialAuth, githubToken, evidenceTokens: evidence, deployKey, providerKey, mcpSecrets });
    this.knownSecrets = [...(this.knownSecrets ?? []), githubToken, initialAuth.accessToken, operatorToken, deployKey, providerKey, ...Object.values(mcpSecrets),
      ...Object.values(credentials), ...Object.values(evidence ?? {}), settings];
    const settingsSha256 = hash(settings);
    if (this.state.grow.settingsSha256 !== settingsSha256) { this.state.grow.settingsSha256 = settingsSha256; this.state.grow.done = {}; }
    const done = this.state.grow.done;
    // Staging the same settings again changes nothing, so a repeated call stages them again rather than trusting an earlier outcome.
    await this.fly(['secrets', 'import', '--app', plan.app, '--stage'], { input: `FACTORY_CLOUD_BOOTSTRAP_B64=${settings}\n` });
    this.state.plan = plan; this.state.grow.stagedAt = new Date().toISOString(); this.save();
    this.event('fleet.grow_staged', { machines, digest });
    const bootstrapPath = join(this.directory, `bootstrap-${bundleDigest}.sh`);
    writeFileSync(bootstrapPath, cloudLiteBootstrap(bundleDigest, { workerProgram: plan.workerProgram }), { mode: 0o600 });
    // New machines first: their runtimes wait for the board until m0 knows their agents.
    const added = [];
    for (let index = from; index < machines; index++) {
      halt(signal, 'grow');
      // flyctl may remember an older secrets version (see #syncSecrets); a new machine gets the latest one.
      if (!this.state.operations[`m${index}.machine-create`]) await this.#syncSecrets();
      const machine = await this.#createMachine(index, { image: this.state.image, bundlePath, bootstrapPath,
        metadata: { 'factory.bundle': bundleDigest, 'factory.plan': digest } });
      added.push(machine);
    }
    const load = { digest, bundleDigest, bundlePath, bootstrapPath, settingsSha256, timeoutMs, pollMs, again: 'grow', signal };
    let updated = 0;
    for (const machine of [...added, this.state.machines[0]]) {
      if (done[machine.id]) continue;
      halt(signal, 'grow');
      const outcome = await this.#loadSettings(machine, load);
      if (outcome.updated) updated++;
      done[machine.id] = outcome.state; this.state.grow.done = done; this.save();
    }
    this.state.runtimeBundles = { ...this.state.runtimeBundles, ...Object.fromEntries([...added, this.state.machines[0]].map(machine => [machine.id, bundleDigest])) };
    if (this.state.machines.every(machine => this.state.runtimeBundles[machine.id] === bundleDigest)) this.state.bundleSha256 = bundleDigest;
    this.state.grow.completedAt = new Date().toISOString(); this.save();
    const result = { machines, agents: machines * plan.agentsPerMachine, added: added.length, addedMachines: added.map(machine => machine.name),
      updated, confirmed: Object.values(done).filter(value => value === 'running').length, digest, bundleSha256: bundleDigest };
    this.event('fleet.grown', result);
    return result;
  }
  /**
   * The settings the runtime on a running machine started with, read with `machine exec` until the runtime runs (its
   * set-up may still be going after a new bundle) or `deadline` passes.
   */
  async #runtimeSettings(machine, deadline, pollMs, again = 'updatePlan', signal) {
    let problem = 'its runtime did not start';
    for (;;) {
      try {
        const raw = await this.fly(['machine', 'exec', machine.id, RUNTIME_SETTINGS_COMMAND, '--app', this.state.plan.app, '--timeout', '30']);
        const line = String(raw).split('\n').findLast(value => value.startsWith('FACTORY_RUNTIME_SETTINGS '));
        if (!line) problem = 'it did not answer the settings check';
        else {
          const seen = JSON.parse(line.slice('FACTORY_RUNTIME_SETTINGS '.length));
          if (seen.runtime === 'running' && !seen.settingsSha256) throw new Error(`Machine ${machine.name} runs its runtime without boot settings; look at it before updating its plan.`);
          if (seen.runtime === 'running') return seen;
          problem = 'its runtime did not start';
        }
      } catch (error) {
        if (/without boot settings/.test(error.message)) throw error;
        problem = 'the settings check did not get through';
      }
      if (Date.now() >= deadline) throw new Error(`Machine ${machine.name} runs again, but ${problem} in time, so its new settings are not confirmed. Look at it (/data/factory/bootstrap.log), then call ${again} again with the same settings.`);
      await pause(pollMs, signal); halt(signal, again);
    }
  }
  async quiesce({ timeoutMs = 120000, attempt = 'default' } = {}) { return this.#stopAgents({ timeoutMs, attempt }); }
  /**
   * Send every agent a durable stop and wait for the proof. With `anyReceipt` an agent that already proved its current
   * session and turn stopped gets no new stop, and whichever stop command proves it counts: at the plan's deadline each
   * machine stops its own agents at the same moment as the host does. The agents of the machines in `skip` (m<i>, ones
   * that are not running) get no stop and are not waited for: they cannot answer.
   */
  async #stopAgents({ timeoutMs, attempt, anyReceipt = false, skip = [] }) {
    if (!/^[a-z0-9-]{3,48}$/.test(attempt)) throw new Error('Select a stable stop attempt identity.');
    const inventory = agentInventory(this.state.plan).filter(agent => !skip.includes(agent.machine));
    const initial = await this.request('/operator/status');
    const initialById = new Map(initial.agents.map(agent => [agent.id, agent]));
    const stopCommands = new Map();
    for (const agent of inventory) {
      if (anyReceipt && provenStopped(initialById.get(agent.id))) continue;
      const observed = initialById.get(agent.id)?.nativeRuntime;
      const target = nativeStopTarget(agent.id, observed);
      const commandId = `quiesce-${this.state.plan.runId}-${attempt}-${agent.id}`;
      const sent = await this.command(agent.id, { id: commandId, action: 'stop', ...target });
      // The board may already hold a stop for exactly this session and turn; then that one brings the receipt.
      stopCommands.set(agent.id, sent?.stopId ?? commandId);
    }
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const snapshot = await this.request('/operator/status');
      const byId = new Map(snapshot.agents.map(agent => [agent.id, agent]));
      const allStopped = snapshot.agents.length === agentInventory(this.state.plan).length && inventory.every(expected => {
        const agent = byId.get(expected.id);
        const native = agent?.nativeRuntime;
        const receipt = native?.operatorStopReceipt;
        if (anyReceipt) return provenStopped(agent) && native.threadId === initialById.get(expected.id)?.nativeRuntime?.threadId;
        if (!native || !receipt || receipt.commandId !== stopCommands.get(expected.id) || receipt.threadId !== native.threadId
          || !['idle','archived'].includes(receipt.threadStatus) || !['idle','archived'].includes(native.threadStatus)
          || native.turnStatus === 'inProgress') return false;
        if (receipt.turnId && (receipt.turnId !== native.turnId || receipt.turnStatus !== native.turnStatus)) return false;
        const target = initialById.get(expected.id)?.nativeRuntime;
        if (!target || native.threadId !== target.threadId || (native.turnId ?? null) !== (target.turnId ?? null)) return false;
        if (receipt.turnId !== (target.turnId ?? undefined)) return false;
        if (target.turnStatus === 'inProgress') {
          if (!['completed','interrupted'].includes(native.turnStatus) || receipt.turnStatus !== native.turnStatus) return false;
        } else if (receipt.turnStatus !== target.turnStatus) return false;
        return true;
      });
      if (allStopped) {
        this.state.quiescedAt = new Date().toISOString(); this.save(); return { agents: inventory.length, quiescedAt: this.state.quiescedAt };
      }
      if (Date.now() >= deadline) throw Object.assign(new Error('Original agents have not all acknowledged stop; retain the live fleet and inspect its commands.'), { code: 'STOP_UNCONFIRMED' });
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }
  async collect({ attempt = 'default', concurrency = 3, transferTimeoutMs = 7200000, includeGitObjects = true, machineIds } = {}) {
    if (!/^[a-z0-9-]{3,32}$/.test(attempt)) throw new Error('Select a stable collection attempt identity.');
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 10) throw new Error('Select 1 to 10 simultaneous Machine collections.');
    if (!Number.isSafeInteger(transferTimeoutMs) || transferTimeoutMs < 30000) throw new Error('Select a transfer timeout of at least 30 seconds.');
    if (typeof includeGitObjects !== 'boolean') throw new Error('Select whether to include Git object stores.');
    const selected = machineIds === undefined ? this.state.machines : this.state.machines.filter(machine => machineIds.includes(machine.id));
    if (machineIds !== undefined && (!Array.isArray(machineIds) || !machineIds.length || new Set(machineIds).size !== machineIds.length || selected.length !== machineIds.length)) throw new Error('Select original journal-owned Machine identities.');
    await this.quiesce({ attempt: `collection-${attempt}` });
    const artifacts = join(this.directory, 'artifacts'); mkdirSync(artifacts, { recursive: true, mode: 0o700 });
    // Fly's exec endpoint can reject a large command while flyctl still exits
    // zero. Compress the embedded module before the two transport encodings.
    const collector = gzipSync(readFileSync(fileURLToPath(new URL('./collect.mjs', import.meta.url)))).toString('base64');
    const receipts = [...(this.state.artifacts ?? [])].filter(receipt => !selected.some(machine => machine.id === receipt.machineId)); const failures = []; let next = 0;
    const capture = async machine => {
      this.event('artifacts.started', { machineId: machine.id });
      const job = `/data/factory/collection-${this.state.plan.runId}-${attempt}.json`;
      const worker = `import {writeFileSync,renameSync} from 'node:fs'; import {gunzipSync} from 'node:zlib'; const save=value=>{writeFileSync('${job}.next',JSON.stringify({...value,includeGitObjects:${includeGitObjects}}),{mode:384});renameSync('${job}.next','${job}');}; try {const source=gunzipSync(Buffer.from('${collector}','base64')).toString('base64'); const {collectCloudLiteSnapshot}=await import('data:text/javascript;base64,'+source); const receipt=await collectCloudLiteSnapshot({runId:'${this.state.plan.runId}',includeGitObjects:${includeGitObjects}});save({state:'completed',...receipt});}catch(error){save({state:'failed',error:error.message});process.exitCode=1;}`;
      const launch = `const fs=require('node:fs'); const job='${job}'; if(fs.existsSync(job)){console.log(fs.readFileSync(job,'utf8'));}else{fs.writeFileSync(job,JSON.stringify({state:'preparing',includeGitObjects:${includeGitObjects}}),{flag:'wx',mode:384});const out=fs.openSync(job+'.log','a',384);const child=require('node:child_process').spawn(process.execPath,['--input-type=module','-e',Buffer.from('${Buffer.from(worker).toString('base64')}','base64').toString()],{detached:true,stdio:['ignore',out,out]});fs.writeFileSync(job,JSON.stringify({state:'running',pid:child.pid,includeGitObjects:${includeGitObjects}}),{mode:384});child.unref();fs.closeSync(out);console.log(fs.readFileSync(job,'utf8'));}`;
      // Dispatch only a durable detached job; Fly exec's observation timeout
      // must never be interpreted as permission to start another copy.
      try { await this.fly(['machine','exec',machine.id,`node -e "eval(Buffer.from('${Buffer.from(launch).toString('base64')}','base64').toString())"`,'--app',this.state.plan.app,'--timeout','30']); }
      catch { this.event('artifacts.dispatch_unknown', { machineId: machine.id, job }); }
      let receipt; let observationErrors = 0;
      for (;;) {
        const inspect = `const fs=require('node:fs');const value=fs.existsSync('${job}')?JSON.parse(fs.readFileSync('${job}','utf8')):{state:'missing'};if(value.state==='running'){try{process.kill(value.pid,0);}catch{value.state='missing';}}console.log(JSON.stringify(value));`;
        let raw;
        try { raw = await this.fly(['machine','exec',machine.id,`node -e "eval(Buffer.from('${Buffer.from(inspect).toString('base64')}','base64').toString())"`,'--app',this.state.plan.app,'--timeout','30']); observationErrors = 0; }
        catch {
          this.event('artifacts.observation_pending', { machineId: machine.id, job });
          if (++observationErrors >= 3) throw new Error(`Original collection observation remains pending at ${job}; retain its job identity.`);
          await new Promise(resolve => setTimeout(resolve, 30000)); continue;
        }
        const state = JSON.parse(raw.trim().split('\n').findLast(line => line.startsWith('{')));
        if (state.state === 'missing') throw new Error(`Original collection job is missing at ${job}; reconcile dispatch before retrying.`);
        if ((state.includeGitObjects ?? true) !== includeGitObjects) throw new Error('Original collection content differs; select a new explicit capture attempt.');
        if (state.state === 'completed') { receipt = state; break; }
        if (state.state !== 'running') throw new Error(`Original collection job is ${state.state}; inspect ${job} before selecting another attempt.`);
        this.event('artifacts.pending',{machineId:machine.id,job,pid:state.pid});
        await new Promise(resolve => setTimeout(resolve, 30000));
      }
      this.event('artifacts.snapshot', { machineId: machine.id, ...receipt });
      const remote = receipt.archive;
      let destination = join(artifacts, `${machine.id}-${attempt}.tgz`);
      if (existsSync(destination) && statSync(destination).size !== receipt.bytes) {
        this.state.partialDownloads = [...(this.state.partialDownloads ?? []), { machineId: machine.id, file: destination, bytes: statSync(destination).size, expectedBytes: receipt.bytes }];
        this.save(); destination = join(artifacts, `${machine.id}-${attempt}-${secret()}.tgz`);
      }
      if (!existsSync(destination)) {
        this.event('artifacts.transfer_started', { machineId: machine.id, file: destination, expectedBytes: receipt.bytes });
        const progress = setInterval(() => this.event('artifacts.transfer_progress', { machineId: machine.id, bytes: existsSync(destination) ? statSync(destination).size : 0, expectedBytes: receipt.bytes }), 30000);
        try { await this.fly(['ssh', 'sftp', 'get', remote, destination, '--app', this.state.plan.app, '--machine', machine.id, '--quiet'], { timeoutMs: transferTimeoutMs }); }
        finally { clearInterval(progress); }
      }
      const digest = createHash('sha256'); for await (const bytes of createReadStream(destination)) digest.update(bytes);
      if (digest.digest('hex') !== receipt.sha256) throw new Error('Downloaded evidence differs from the original Machine archive.');
      receipts.push({ ...receipt, machineId: machine.id, file: destination });
      this.state.artifacts = receipts; this.save(); this.event('artifacts.collected', receipts.at(-1));
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, selected.length) }, async () => {
      for (;;) { const machine = selected[next++]; if (!machine) return;
        try { await capture(machine); } catch (error) { const failure = { machineId: machine.id, error: error.message }; failures.push(failure); this.event('artifacts.failed', failure); }
      }
    }));
    if (failures.length) throw new Error(`Evidence collection incomplete: ${JSON.stringify(failures)}. Keep the original jobs and volumes.`);
    const complete = this.state.machines.every(machine => receipts.some(receipt => receipt.machineId === machine.id));
    if (complete) this.state.artifactsCollectedAt = new Date().toISOString(); this.save(); return { directory: artifacts, complete, collected: receipts.length, expected: this.state.machines.length };
  }
  /**
   * Stop every machine of the fleet (m0 last); volumes, sessions and the board stay, and start() brings them back.
   * `cycle` names this stop (letters, digits, dashes) when the caller stops one fleet more than once without start():
   * the fleet operator's pause does, so a pause after machines were started one by one still stops them.
   * Every machine is tried, and one that is already stopped or gone counts as stopped. When some could not be stopped,
   * the error names them; calling stop() again tries those again, and start() resumes the fleet instead.
   */
  async stop({ cycle: name } = {}) {
    if (name !== undefined && !/^[a-z0-9-]{3,64}$/.test(name)) throw new TypeError('A stop cycle is 3 to 64 lower-case letters, digits or dashes.');
    // no new connection from here on, and the one that is open goes with the machines (also when a stop fails)
    this.closing = true;
    // One journal entry per machine and start, so a fleet that was started again can be stopped again;
    // repeating a stop without a start in between still sends nothing.
    const cycle = name ? `.${name}` : this.state.startAttempt ? `.${this.state.startAttempt}` : '';
    const failed = [];
    try {
      // A machine whose creation had an unknown outcome may run although the journal never recorded it: found by name,
      // it is stopped with the others. When the provider cannot be asked, the error names it as not stopped.
      const uncertain = this.#uncertainNames();
      if (uncertain.length) {
        try {
          const { problems } = this.#adoptUncertain(JSON.parse(await this.fly(['machine', 'list', '--app', this.state.plan.app, '--json']) || '[]'));
          if (problems.length) throw new Error(problems.join(' '));
        } catch (error) {
          for (const name of this.#uncertainNames()) failed.push({ machine: { name }, error });
        }
      }
      for (const machine of [...this.state.machines].reverse()) {
        try { await this.#stopMachineOnce(machine, `${machine.id}.stop${cycle}`); } catch (error) { failed.push({ machine, error }); }
      }
      if (failed.length) {
        throw Object.assign(new Error(`Could not stop ${failed.map(({ machine, error }) => `${machine.name ?? machine.id} (${redact(error.message, this.knownSecrets)})`).join(', ')}. Every other machine is stopped; call stop() again to retry.`,
          { cause: failed[0].error }), { machineIds: failed.map(({ machine }) => machine.id).filter(Boolean), machineNames: failed.map(({ machine }) => machine.name ?? machine.id) });
      }
      this.state.status = 'stopped'; this.save();
    } finally { await this.disconnect().catch(() => {}); }
  }
  /**
   * Stop one machine under its journal entry. Stopping twice does no harm, so unlike a creation, a stop whose outcome
   * is unknown (a lost answer, a host that died) is sent again, under an entry of its own.
   */
  async #stopMachineOnce(machine, key) {
    return this.#repeatable(key, async () => {
      try { await this.fly(['machine', 'stop', machine.id, '--app', this.state.plan.app]); }
      catch (error) {
        let found;
        try { found = JSON.parse(await this.fly(['machine', 'list', '--app', this.state.plan.app, '--json']) || '[]').find(value => value.id === machine.id); } catch { throw error; }
        if (found && !['stopped', 'destroyed', 'destroying'].includes(found.state)) throw error;
        return { stopped: true, machineId: machine.id, observed: found?.state ?? 'missing' };
      }
      return { stopped: true, machineId: machine.id };
    });
  }
  /** The machines that count for this fleet: in an app shared with others only those with its run label, else all of them. */
  #counted(inventory) {
    return this.state.plan.existingApp ? inventory.filter(value => value.config?.metadata?.['factory.run'] === this.state.plan.runId) : inventory;
  }
  /** Quiesce original sessions, verify remote immutable evidence, then stop exactly the owned machines. */
  async verifiedShutdown({ attempt = 'final', timeoutMs = 120000, evidenceTimeoutMs = 300000, providerTimeoutMs = 120000, retire = false } = {}) {
    if(!this.state.plan.collection)throw new Error('Verified shutdown requires configured continuous evidence collection.');
    if(!Number.isSafeInteger(evidenceTimeoutMs)||evidenceTimeoutMs<1)throw new TypeError('Evidence timeout must be a positive integer.');
    // Sealed native runtimes cannot resume work. Reconcile the same stop intent after a lost provider acknowledgement.
    if(this.state.shutdownIntent && this.state.status!=='retired'){await this.recheckEvidence();await this.stopVerifiedResources({timeoutMs:providerTimeoutMs});}
    const expected=agentInventory(this.state.plan);
    const stopped=snapshot=>snapshot.agents.length===expected.length && expected.every(wanted=>provenStopped(snapshot.agents.find(a=>a.id===wanted.id)));
    if(!this.state.shutdownIntent && this.state.status!=='retired'){
      // Machines stopped by stop() or a pause have no stop proof and no sealed evidence: such a fleet is not shut down
      // for good. Its machines are made sure to be stopped, and the error says how to verify it.
      if(this.state.status==='stopped')return this.#stopUnverified(new Error('its machines were stopped without a stop proof of its agents and without sealed evidence'));
      // A machine that does not run (parked, failing, stopped by hand) cannot stop its agents or seal its evidence:
      // the agents on the running machines are stopped, and then the machines, without a verified shutdown.
      const down=(await this.machineStates()).filter(machine=>!RUNNING.has(machine.state)).map(machine=>`m${indexOf(machine.name)}`);
      if(down.length){
        try{await this.#stopAgents({attempt,timeoutMs,anyReceipt:true,skip:down});}
        catch(error){this.event('shutdown.agents_unconfirmed',{error:redact(error.message,this.knownSecrets)});}
        return this.#stopUnverified(new Error(`${down.join(', ')} ${down.length>1?'do':'does'} not run, so ${down.length>1?'their':'its'} final evidence cannot be sealed`));
      }
      let snapshot=await this.request('/operator/status');
      try{
        if(!stopped(snapshot)){await this.#stopAgents({attempt,timeoutMs,anyReceipt:true});snapshot=await this.request('/operator/status');}
        if(!stopped(snapshot))throw new Error('Native stop proof is incomplete. Preserve original machines.');
      }catch(error){
        // Receipts that never come do not keep the machines running.
        if(error.code==='STOP_UNCONFIRMED' || /stop proof is incomplete/.test(error.message))return this.#stopUnverified(error);
        throw error;
      }
      const seal=await this.request('/operator/evidence-seal',{runId:this.state.plan.runId});
      if(!seal.sealed)throw new Error('Final collection seal is unconfirmed.');
      this.state.shutdownSessions=snapshot.agents.map(agent=>({agentId:agent.id,threadId:agent.nativeRuntime.threadId,stopId:agent.nativeRuntime.operatorStopReceipt.commandId}));this.save();
      const tokens=JSON.parse(readFileSync(join(this.directory,'evidence-credentials.json'))),deadline=Date.now()+evidenceTimeoutMs;
      const receipts=[];
      for(let index=0;index<this.state.plan.machines;index++){
        const machineId=`m${index}`,client=createEvidenceClient({url:this.state.plan.collection.url,token:tokens[machineId]});let receipt;
        for(;;){
          receipt=await client.latest();
          if(receipt?.checkpoint.final)break;
          if(Date.now()>=deadline)throw Object.assign(new Error(`Final evidence for ${machineId} is pending. Native work is stopped; preserve its volume and retry verifiedShutdown.`),{code:'EVIDENCE_PENDING'});
          await new Promise(accept=>setTimeout(accept,1000));
        }
        const checkpoint=receipt.checkpoint,sessions=this.state.shutdownSessions.filter(s=>s.agentId.startsWith(machineId+'-'));
        if(checkpoint.roots.length!==5 || ['workspaces','sessions','results','runtime','board'].some(name=>!checkpoint.roots.some(root=>root.name===name)))throw new Error('Final cloud evidence is missing a required capture root.');
        if(checkpoint.runId!==this.state.plan.runId || checkpoint.machineId!==machineId || checkpoint.sessions.length!==sessions.length
          || sessions.some(s=>!checkpoint.sessions.some(actual=>actual.agentId===s.agentId && actual.threadId===s.threadId && actual.stopId===s.stopId)))throw new Error('Final archive does not account for the original stopped sessions.');
        receipts.push(receipt);
      }
      const readback=await this.request('/operator/status');
      if(!stopped(readback) || this.state.shutdownSessions.some(s=>{const native=readback.agents.find(a=>a.id===s.agentId)?.nativeRuntime;return native?.threadId!==s.threadId || native.operatorStopReceipt?.commandId!==s.stopId;}))throw new Error('Sessions changed while evidence was being verified. Preserve the fleet.');
      this.state.verifiedEvidence={verifiedAt:new Date().toISOString(),receipts};this.save();
      const owned=this.#counted(JSON.parse(await this.fly(['machine','list','--app',this.state.plan.app,'--json'])));
      if(owned.length!==this.state.machines.length || this.state.machines.some(machine=>!owned.some(m=>m.id===machine.id && m.config?.metadata?.['factory.run']===this.state.plan.runId && m.config?.mounts?.some(mount=>mount.volume===machine.volumeId))))throw new Error('Provider ownership changed; preserve resources.');
      this.state.shutdownIntent={createdAt:new Date().toISOString(),evidence:this.state.verifiedEvidence.receipts.map(receipt=>receipt.digest)};this.save();
      await this.stopVerifiedResources({timeoutMs:providerTimeoutMs});
    }
    if(this.state.status!=='retired'){
      const machines=this.#counted(JSON.parse(await this.fly(['machine','list','--app',this.state.plan.app,'--json'])));
      if(machines.length!==this.state.machines.length || this.state.machines.some(owned=>!machines.some(m=>m.id===owned.id && m.state==='stopped' && m.config?.metadata?.['factory.run']===this.state.plan.runId && m.config?.mounts?.some(mount=>mount.volume===owned.volumeId))))throw new Error('Provider has not confirmed all original machines stopped.');
      this.state.shutdownVerifiedAt=new Date().toISOString();this.save();
      if(retire)await this.retire();
    }
    return {status:this.state.status,shutdownVerifiedAt:this.state.shutdownVerifiedAt,evidence:this.state.verifiedEvidence};
  }
  /**
   * A shutdown that cannot be verified (`cause` says why) still stops every machine: volumes, sessions and the board
   * stay, nothing runs on. Always throws, with code SHUTDOWN_UNVERIFIED: no shutdownVerifiedAt is recorded, so retire()
   * keeps refusing. Starting the fleet again and calling verifiedShutdown() verifies it.
   */
  async #stopUnverified(cause) {
    const why = redact(cause?.message ?? String(cause), this.knownSecrets);
    try { await this.stop({ cycle: `unverified-${Date.now().toString(36)}` }); }
    catch (error) {
      throw Object.assign(new Error(`The shutdown could not be verified (${why}), and the machines could not all be stopped either: ${error.message}`, { cause: error }),
        { code: 'SHUTDOWN_UNVERIFIED', machineIds: error.machineIds ?? [], machineNames: error.machineNames ?? [] });
    }
    this.event('shutdown.unverified', { error: why });
    throw Object.assign(new Error(`The shutdown could not be verified (${why}). Every machine is stopped all the same; volumes, sessions and the board stay. To verify it, start the fleet again and call verifiedShutdown().`, { cause }),
      { code: 'SHUTDOWN_UNVERIFIED', stopped: true });
  }
  async recheckEvidence(){
    if(this.state.verifiedEvidence?.receipts?.length!==this.state.plan.machines)throw new Error('Incomplete verified evidence census.');
    const tokens=JSON.parse(readFileSync(join(this.directory,'evidence-credentials.json')));
    for(const expected of this.state.verifiedEvidence.receipts){
      const actual=await createEvidenceClient({url:this.state.plan.collection.url,token:tokens[expected.checkpoint.machineId]}).latest();
      if(!actual?.checkpoint.final || actual.digest!==expected.digest)throw new Error('Retained final evidence changed or is missing. Preserve owned volumes.');
    }
  }
  async stopVerifiedResources({timeoutMs=120000}={}){
    if(!this.state.shutdownIntent)throw new Error('A verified native/evidence stop intent is required.');
    if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1)throw new TypeError('Provider confirmation timeout must be positive.');
    const owned=inventory=>inventory.length===this.state.machines.length && this.state.machines.every(machine=>inventory.some(m=>m.id===machine.id && m.config?.metadata?.['factory.run']===this.state.plan.runId && m.config?.mounts?.some(mount=>mount.volume===machine.volumeId)));
    const readback=async()=>{
      let inventory;
      try{inventory=this.#counted(JSON.parse(await this.fly(['machine','list','--app',this.state.plan.app,'--json'])));}
      catch(cause){throw Object.assign(new Error('Provider state is unconfirmed; retain the original stop intent.',{cause}),{code:'SHUTDOWN_PENDING'});}
      if(!owned(inventory))throw new Error('Provider ownership changed; preserve resources.');return inventory;
    };
    const inventory=await readback();
    for(const machine of [...this.state.machines].reverse()){
      if(!['stopped','stopping'].includes(inventory.find(m=>m.id===machine.id).state)){
        try{await this.fly(['machine','stop',machine.id,'--app',this.state.plan.app]);}
        catch{this.event('shutdown.stop_unconfirmed',{machineId:machine.id});}
      }
    }
    const deadline=Date.now()+timeoutMs;
    for(;;){
      try{if((await readback()).every(machine=>machine.state==='stopped'))break;}
      catch(error){if(error.code!=='SHUTDOWN_PENDING')throw error;}
      if(Date.now()>=deadline)throw Object.assign(new Error('Provider shutdown remains unconfirmed; retain the original stop intent.'),{code:'SHUTDOWN_PENDING'});
      await new Promise(accept=>setTimeout(accept,Math.min(2000,deadline-Date.now())));
    }
    this.state.status='stopped';this.state.shutdownVerifiedAt=new Date().toISOString();this.save();
  }
  /**
   * Run this supervisor in a durable host process. No implicit duration or model calls.
   *
   * The deadline is checked first in every round, before anything is read, so a read that fails cannot keep the fleet
   * from stopping on time. Reads from the coordinator that fail (a lost connection, m0 restarting) pass: with a deadline
   * every failed read does, until the deadline; without one, `readRounds` of them in a row. Once the supervisor decides
   * to shut down (deadline, signal or `shouldStop`), the machines stop in the end even when the shutdown cannot be
   * verified: then supervise() ends with a SHUTDOWN_UNVERIFIED error, and the machines are stopped. A shutdown that is
   * pending after the deadline (evidence not final yet) is tried again each round for `graceMs`, then the same happens.
   */
  async supervise({ shouldStop, signal, intervalMs = 15000, platform = process.platform, readRounds = READ_ROUNDS, graceMs = SHUTDOWN_GRACE_MS, ...shutdownOptions } = {}) {
    if(!this.state.plan.collection || !this.state.plan.shutdown && typeof shouldStop!=='function' && !signal)throw new Error('Configure collection and an explicit completion predicate, deadline or abort signal.');
    if(!Number.isSafeInteger(intervalMs)||intervalMs<1000)throw new TypeError('Supervisor interval must be at least 1000 ms.');
    if(!Number.isSafeInteger(readRounds)||readRounds<0||!Number.isSafeInteger(graceMs)||graceMs<0)throw new TypeError('readRounds and graceMs are whole numbers of at least 0.');
    const deadline=this.state.plan.shutdown?Date.parse(this.state.plan.shutdown.deadlineUtc):null;
    const passed=()=>deadline!==null && Date.now()>=deadline;
    let busy=0,unread=0,pendingSince=null;
    for(;;){
      try{
        if(this.state.shutdownIntent || signal?.aborted || passed())return await this.#finalShutdown(shutdownOptions);
        let snapshot,observed=true;
        try{snapshot=await this.observe();busy=0;unread=0;}
        catch(error){
          // A local file that was briefly unavailable (on Windows, one a follower is reading), or a coordinator that
          // did not answer, does not end the supervisor: the next round observes again, after checking the deadline.
          const local=platform==='win32' && fileError(error) && ++busy<=BUSY_ROUNDS;
          const read=!local && (deadline!==null || COORDINATOR_ERRORS.has(error) && ++unread<=readRounds);
          if(!local && !read)throw error;
          observed=false;this.event('observe.failed',{error:redact(error.message,this.knownSecrets),code:error.code,status:error.status});
        }
        if(observed && shouldStop && await shouldStop(snapshot))return await this.#finalShutdown(shutdownOptions);
      }catch(error){
        if(!PENDING.includes(error.code)||signal?.aborted)throw error;
        this.event('shutdown.pending',{error:error.message});
        // Past the deadline, a shutdown that stays pending does not keep the machines running for ever.
        if(passed()){pendingSince??=Date.now();if(Date.now()-pendingSince>=graceMs)return await this.#stopUnverified(error);}
      }
      await new Promise(accept=>{const finish=()=>{clearTimeout(timer);signal?.removeEventListener('abort',finish);accept();};const timer=setTimeout(finish,intervalMs);signal?.addEventListener('abort',finish,{once:true});});
    }
  }
  /** The supervisor's shutdown: verified where it can be; where it cannot, the machines stop all the same (SHUTDOWN_UNVERIFIED). */
  async #finalShutdown(options) {
    try { return await this.verifiedShutdown(options); }
    catch (error) {
      if (PENDING.includes(error.code) || error.code === 'SHUTDOWN_UNVERIFIED') throw error;
      return this.#stopUnverified(error);
    }
  }
  async retire() {
    if(this.state.plan.collection && (!this.state.shutdownVerifiedAt || !this.state.verifiedEvidence?.receipts?.length))throw new Error('Verify final archive receipts and provider shutdown before retiring continuous-collection volumes.');
    if(this.state.plan.collection && this.state.status!=='retired')await this.recheckEvidence();
    if (this.state.plan.existingApp) return this.retireOwnedResources();
    const app = this.state.plan.app;
    try {
      if (!this.#succeeded('app.retire')) {
        let inventory, volumes;
        try {
          inventory = JSON.parse(await this.fly(['machine', 'list', '--app', app, '--json']));
          volumes = JSON.parse(await this.fly(['volumes', 'list', '--app', app, '--json']));
        } catch (error) {
          // An earlier retire whose answer was lost may have deleted the app already: then there is nothing left to check.
          if (!this.#open('app.retire') || await this.#appListed(app).catch(() => true)) throw error;
          inventory = []; volumes = [];
        }
        // A deployment can stop part way, so what this journal created is the inventory, not the plan's full size.
        // A Machine whose creation has an unknown outcome still proves itself by its run label.
        const journaledVolumes = new Set(Object.entries(this.state.operations).filter(([key, operation]) => /^m\d+\.volume$/.test(key) && operation.state === 'succeeded').map(([, operation]) => operation.result?.id));
        const uncertainMachines = new Set(this.#uncertainNames());
        const labelled = value => value.config?.metadata?.['factory.run'] === this.state.plan.runId;
        if (inventory.some(value => !labelled(value) || !(this.state.machines.some(machine => machine.id === value.id && machine.name === value.name && value.config?.mounts?.some(mount => mount.volume === machine.volumeId)) || uncertainMachines.has(value.name)))
          || volumes.some(value => !journaledVolumes.has(value.id))) {
          throw new Error('Retirement requires the exact original Machine and volume inventory; retain resources whose ownership differs.');
        }
      }
      // Deleting an app twice does no harm: a delete whose answer was lost is sent again, and one the provider refuses
      // counts as done only when the app is no longer listed.
      await this.#repeatable('app.retire', async () => {
        try { await this.fly(['apps', 'destroy', app, '--yes']); }
        catch (error) { if (await this.#appListed(app).catch(() => true)) throw error; }
        return { app, retired: true };
      });
      this.state.status = 'retired'; this.save();
    } finally { await this.disconnect().catch(() => {}); }
  }
  /** Whether the provider still lists the app `app`. */
  async #appListed(app) {
    const apps = JSON.parse(await this.fly(['apps', 'list', '--json']) || '[]');
    if (!Array.isArray(apps)) throw new Error('The provider\'s app list could not be read.');
    return apps.some(value => (value.Name ?? value.name ?? value.ID ?? value.id) === app);
  }
  /**
   * Delete one machine or volume of the fleet's journal. A delete is safe to repeat: one whose answer was lost is sent
   * again under an entry of its own, and one the provider refuses counts as done when the provider no longer lists it.
   */
  async #destroy(kind, id) {
    const app = this.state.plan.app;
    return this.#repeatable(`${id}.destroy`, async () => {
      try {
        if (kind === 'machine') await this.fly(['machine', 'destroy', id, '--app', app, '--force']);
        else await this.fly(['volumes', 'destroy', id, '--app', app, '--yes']);
      }
      catch (error) {
        let seen;
        try {
          const listed = kind === 'machine' ? await this.fly(['machine', 'list', '--app', app, '--json']) : await this.fly(['volumes', 'list', '--app', app, '--json']);
          seen = JSON.parse(listed || '[]').find(value => (value.id ?? value.ID) === id);
        } catch { throw error; }
        if (seen && !['destroyed', 'destroying', 'pending_destroy'].includes(seen.state ?? seen.State)) throw error;
      }
      return kind === 'machine' ? { machineId: id, destroyed: true } : { volumeId: id, destroyed: true };
    });
  }
  /**
   * Retirement inside an existing app: the app stays. Only this run's own Machines (by run label and journal)
   * and the volumes this journal created are deleted; anything else in the app is never touched. Every one is tried;
   * the error names those that could not be deleted, and calling retire() again tries them again.
   */
  async retireOwnedResources() {
    const plan = this.state.plan;
    try {
      const inventory = JSON.parse(await this.fly(['machine', 'list', '--app', plan.app, '--json']) || '[]');
      const uncertain = new Set(this.#uncertainNames());
      const labelled = value => value.config?.metadata?.['factory.run'] === plan.runId;
      const owned = inventory.filter(value => labelled(value) && (this.state.machines.some(machine => machine.id === value.id && machine.name === value.name) || uncertain.has(value.name)));
      const failed = [];
      for (const machine of owned) {
        try { await this.#destroy('machine', machine.id); } catch (error) { failed.push(`machine ${machine.name ?? machine.id} (${redact(error.message, this.knownSecrets)})`); }
      }
      const volumes = JSON.parse(await this.fly(['volumes', 'list', '--app', plan.app, '--json']) || '[]');
      const journaled = new Set(Object.entries(this.state.operations).filter(([key, operation]) => /^m\d+\.volume$/.test(key) && operation.state === 'succeeded').map(([, operation]) => operation.result?.id));
      for (const volume of volumes.filter(value => journaled.has(value.id))) {
        try { await this.#destroy('volume', volume.id); } catch (error) { failed.push(`volume ${volume.id}${volume.name ? ` (${volume.name})` : ''} (${redact(error.message, this.knownSecrets)})`); }
      }
      if (failed.length) throw new Error(`Could not delete ${failed.join(', ')}. Everything else of this run is deleted; call retire() again to retry.`);
      // A volume whose creation had an unknown outcome may exist. Its name alone does not prove it is this run's in a shared
      // app, so it is not deleted here, but the run is not called retired while one that may be its own is still there.
      const unclear = new Set(Object.entries(this.state.operations).filter(([key, operation]) => /^m\d+\.volume$/.test(key) && operation.state !== 'succeeded').map(([key]) => `factory_${key.split('.')[0]}`));
      const left = volumes.filter(value => unclear.has(value.name) && !journaled.has(value.id) && !value.attached_machine_id);
      if (left.length) throw new Error(`The creation of a volume had an unknown outcome, and ${left.map(value => `${value.id} (${value.name})`).join(', ')} may be this run's. Check it, delete it by hand if it is, then retire again.`);
      this.state.status = 'retired'; this.save();
      return { app: plan.app, kept: true };
    } finally { await this.disconnect().catch(() => {}); }
  }
}
