import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FLY_PRICES_SCHEMA, FlyJobMachines, JOB_MACHINES_SCHEMA, flyMachineRate, flyVolumeRate, runCaptured, validateFlyPrices, validateJobMachinePlan,
} from '../src/cloud-lite/job-machines.mjs';
import { runFlyJobsCli } from '../src/fly-jobs-cli.mjs';
import { tempDir } from './support/temp-dir.mjs';

const APP = 'tmp-jobs-test';
const PATTERN = '^tmp-[a-z0-9-]+$';
const IMAGE = `registry.example.test/tmp-jobs-test@sha256:${'a'.repeat(64)}`;
const MiB = 1024 * 1024;
const START = Date.parse('2026-01-05T10:00:00.000Z');
const iso = ms => new Date(ms).toISOString();
// Built at run time so no key-shaped literal sits in the source.
const fakeToken = label => `fake-token-${label}-${randomBytes(12).toString('hex')}`;
const canary = () => `canary-${randomBytes(16).toString('hex')}`;
const cliPath = fileURLToPath(new URL('../bin/factory-public.mjs', import.meta.url));

const plan = (extra = {}) => ({ app: APP, appPattern: PATTERN, runId: 'run-1', regions: ['ord', 'ams'], image: IMAGE,
  guest: { cpuKind: 'performance', cpus: 2, memoryMb: 4096 }, volumeGb: 10, hardLifetimeS: 3600, ...extra });

function fakeClock(start = START) {
  const c = { now: start };
  c.clock = () => c.now;
  c.sleep = async ms => { c.now += Math.max(0, ms); };
  return c;
}

/** An in-memory Fly Machines API for one app. `hooks` may answer a call first: (call, handle) => reply | undefined. */
function fakeFly({ clock, app = APP } = {}) {
  const machines = new Map(), volumes = new Map(), deleted = [], calls = [], hooks = [];
  let seq = 0, appExists = true;
  const nextId = prefix => `${prefix}${(++seq).toString(16).padStart(12, '0')}`;
  const reply = (status, body) => ({ status, ok: status >= 200 && status < 300, text: async () => (body === undefined ? '' : JSON.stringify(body)) });
  // A machine that is gone: only `include_deleted` still shows it.
  const end = id => { deleted.push({ ...machines.get(id), state: 'destroyed', updated_at: iso(clock.now) }); machines.delete(id); detach(id); };
  const detach = id => { for (const v of volumes.values()) if (v.attached_machine_id === id) v.attached_machine_id = null; };
  function handle(call) {
    const base = `/v1/apps/${app}`;
    if (!call.path.startsWith(base)) return reply(404, { error: 'app not found' });
    const rest = call.path.slice(base.length);
    if (rest === '' && call.method === 'GET') return appExists ? reply(200, { name: app }) : reply(404, { error: 'app not found' });
    if (rest === '/volumes' && call.method === 'POST') {
      const v = { id: nextId('vol_'), name: call.body.name, region: call.body.region, size_gb: call.body.size_gb, state: 'created',
        attached_machine_id: null, created_at: iso(clock.now) };
      volumes.set(v.id, v); return reply(200, v);
    }
    if (rest === '/volumes' && call.method === 'GET') return reply(200, [...volumes.values()]);
    let match = /^\/volumes\/([^/]+)$/.exec(rest);
    if (match && call.method === 'GET') return volumes.has(match[1]) ? reply(200, volumes.get(match[1])) : reply(404, { error: 'volume not found' });
    if (match && call.method === 'DELETE') {
      const v = volumes.get(match[1]);
      if (!v) return reply(404, { error: 'volume not found' });
      if (v.attached_machine_id && machines.has(v.attached_machine_id)) return reply(412, { error: 'volume is attached to a machine' });
      volumes.delete(match[1]); return reply(200, { ...v, state: 'pending_destroy' });
    }
    if (rest === '/machines' && call.method === 'POST') {
      const m = { id: nextId(''), name: call.body.name, region: call.body.region, state: 'created', instance_id: 'i1',
        created_at: iso(clock.now), config: call.body.config };
      machines.set(m.id, m);
      const volume = call.body.config.mounts?.[0]?.volume;
      if (volume && volumes.has(volume)) volumes.get(volume).attached_machine_id = m.id;
      return reply(200, m);
    }
    if (rest === '/machines' && call.method === 'GET') return reply(200, [...machines.values(), ...(call.query === '?include_deleted=true' ? deleted : [])]);
    match = /^\/machines\/([^/]+)$/.exec(rest);
    if (match && call.method === 'GET') return machines.has(match[1]) ? reply(200, machines.get(match[1])) : reply(404, { error: 'machine not found' });
    if (match && call.method === 'DELETE') {
      const m = machines.get(match[1]);
      if (!m) return reply(404, { error: 'machine not found' });
      if (m.stubborn) return reply(200, { ok: true });
      if (m.dyingPolls) { m.state = 'destroying'; return reply(200, { ok: true }); }
      end(match[1]); return reply(200, { ok: true });
    }
    match = /^\/machines\/([^/]+)\/exec$/.exec(rest);
    if (match && call.method === 'POST') return machines.has(match[1]) ? reply(200, { exit_code: 0, stdout: 'ok\n', stderr: '' }) : reply(404, { error: 'machine not found' });
    return reply(404, { error: 'no such route' });
  }
  async function fetchImpl(url, init = {}) {
    const parsed = new URL(url);
    const call = { method: init.method ?? 'GET', path: parsed.pathname, query: parsed.search, body: init.body ? JSON.parse(init.body) : undefined,
      headers: init.headers ?? {}, at: clock.now };
    calls.push(call);
    for (const hook of hooks) {
      const out = await hook(call, handle);
      if (out !== undefined) return out;
    }
    // A machine being destroyed stays visible for a few reads.
    const getMatch = /^\/v1\/apps\/[^/]+\/machines\/([^/]+)$/.exec(call.path);
    if (getMatch && call.method === 'GET') {
      const m = machines.get(getMatch[1]);
      if (m?.state === 'destroying' && --m.dyingPolls <= 0) { machines.delete(m.id); detach(m.id); }
    }
    return handle(call);
  }
  const addMachine = (fields = {}) => {
    const m = { id: nextId(''), name: fields.name ?? `other-${seq}`, region: fields.region ?? 'ord', state: fields.state ?? 'started', instance_id: 'i1',
      created_at: fields.created_at ?? iso(clock.now), config: { image: IMAGE, guest: { cpu_kind: 'performance', cpus: 2, memory_mb: 4096 },
        metadata: fields.metadata ?? {}, mounts: fields.volume ? [{ volume: fields.volume, path: '/data' }] : [] } };
    machines.set(m.id, m);
    if (fields.volume && volumes.has(fields.volume)) volumes.get(fields.volume).attached_machine_id = m.id;
    return m;
  };
  const addVolume = (fields = {}) => {
    const v = { id: nextId('vol_'), name: fields.name ?? `stray_${seq}`, region: fields.region ?? 'ord', size_gb: fields.size_gb ?? 10, state: 'created',
      attached_machine_id: null, created_at: fields.created_at ?? iso(clock.now) };
    volumes.set(v.id, v); return v;
  };
  const posts = suffix => calls.filter(c => c.method === 'POST' && c.path.endsWith(suffix));
  return { fetchImpl, machines, volumes, deleted, end, calls, hooks, reply, posts, addMachine, addVolume, setAppExists: value => { appExists = value; } };
}

/** A recorded flyctl. `handlers` may answer first: (args, input) => result | Error | undefined. */
function fakeFlyctl({ tokens = [fakeToken('a')] } = {}) {
  const calls = [], handlers = [];
  let issued = 0;
  async function run(args, { input, timeoutMs } = {}) {
    calls.push({ args: [...args], input, timeoutMs });
    for (const handler of handlers) {
      const out = await handler(args, input);
      if (out instanceof Error) throw out;
      if (out !== undefined) return out;
    }
    if (args[0] === 'auth' && args[1] === 'token') return { exitCode: 0, stdout: `${tokens[Math.min(issued++, tokens.length - 1)]}\n`, stderr: '' };
    return { exitCode: 0, stdout: '', stderr: '' };
  }
  return { run, calls, handlers, tokens };
}

function setup({ planExtra = {}, directory = tempDir('factory-job-machines-'), env = {}, clock = fakeClock(), fly, flyctl, ...options } = {}) {
  fly ??= fakeFly({ clock });
  flyctl ??= fakeFlyctl();
  const events = [];
  const make = (more = {}) => new FlyJobMachines({ directory, plan: plan(planExtra), env, fetchImpl: fly.fetchImpl, flyRunner: flyctl.run,
    clock: clock.clock, sleep: clock.sleep, onEvent: event => events.push(event), ...options, ...more });
  return { jobs: make(), make, fly, flyctl, clock, events, directory,
    journalText: () => readFileSync(join(directory, 'job-machines.jsonl'), 'utf8'),
    journal: () => readFileSync(join(directory, 'job-machines.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line)) };
}
const intents = (lines, key) => lines.filter(line => line.kind === 'intent' && line.key === key).map(line => line.state);

test('plan validation refuses unsafe plans and returns a frozen copy with defaults', () => {
  const valid = validateJobMachinePlan(plan());
  assert.equal(valid.org, 'personal');
  assert.equal(valid.volumePath, '/data');
  assert.equal(valid.stopTimeoutS, 90);
  assert.ok(Object.isFrozen(valid) && Object.isFrozen(valid.guest) && Object.isFrozen(valid.regions));
  // Why a closing $ is required: without it the pattern also matches longer names.
  assert.match('tmp-website', new RegExp('^tmp-'));
  const refusals = [
    { app: 'website-prod' }, { appPattern: 'tmp-[a-z0-9-]+$' }, { appPattern: '^tmp-' }, { appPattern: '^tmp-\\$' }, { appPattern: undefined },
    { appPattern: '^tmp-[$' }, { image: 'registry.example.test/tmp-jobs-test:latest' }, { image: `registry.example.test/x@sha256:${'a'.repeat(63)}` },
    { guest: { cpuKind: 'performance', cpus: 2, memoryMb: 1000 } }, { guest: { cpuKind: 'performance', cpus: 2, memoryMb: 128 } },
    { guest: { cpuKind: 'performance', cpus: 0, memoryMb: 4096 } }, { guest: { cpuKind: 'performance', cpus: 17, memoryMb: 4096 } },
    { guest: { cpuKind: 'gpu', cpus: 2, memoryMb: 4096 } }, { guest: { cpuKind: 'shared', cpus: 1, memoryMb: 256, gpus: 1 } },
    { extra: true }, { regions: [] }, { regions: ['ORD'] }, { regions: ['ord', 'ord'] }, { regions: ['ord', 'ams', 'iad', 'sjc', 'fra', 'lhr'] },
    { runId: 'Run_1' }, { runId: undefined }, { volumeGb: 501 }, { volumeGb: -1 }, { volumeGb: 1.5 }, { hardLifetimeS: 59 }, { hardLifetimeS: 86401 },
    { volumePath: 'data' }, { volumePath: '/' }, { org: 'Bad Org' }, { stopTimeoutS: 0 },
  ];
  for (const extra of refusals) assert.throws(() => validateJobMachinePlan(plan(extra)), TypeError, JSON.stringify(extra));
  assert.throws(() => new FlyJobMachines({ directory: 'relative/folder', plan: plan() }), TypeError);
  assert.throws(() => new FlyJobMachines({ directory: tempDir('factory-job-machines-'), plan: plan({ app: 'website-prod' }) }), TypeError);
  // A management scope (no image) is enough for listing and stopping, and also refuses an app outside the pattern.
  assert.doesNotThrow(() => new FlyJobMachines({ directory: tempDir('factory-job-machines-'), plan: { app: APP, appPattern: PATTERN } }));
  assert.throws(() => new FlyJobMachines({ directory: tempDir('factory-job-machines-'), plan: { app: 'website-prod', appPattern: PATTERN } }), TypeError);
});

test('create journals each provider call first and reconciles an unknown create by name instead of creating twice', async () => {
  const s = setup();
  let lost = false;
  s.fly.hooks.push(async (call, handle) => {
    if (!lost && call.method === 'POST' && call.path.endsWith('/machines')) { lost = true; handle(call); throw new TypeError('fetch failed'); }
  });
  await assert.rejects(s.jobs.create('job-a'), { code: 'JOB_MACHINES_UNREACHABLE' });
  let lines = s.journal();
  assert.ok(lines.every(line => line.schema === JOB_MACHINES_SCHEMA));
  assert.deepEqual(intents(lines, 'job-a.volume'), ['running', 'succeeded']);
  assert.deepEqual(intents(lines, 'job-a.machine'), ['running', 'unknown']);
  assert.equal(s.fly.machines.size, 1);
  const [existing] = s.fly.machines.values();

  const again = s.make();
  const result = await again.create('job-a');
  assert.equal(result.machineId, existing.id);
  assert.equal(s.fly.posts('/machines').length, 1, 'no second machine was created');
  assert.equal(s.fly.posts('/volumes').length, 1, 'the volume was reused');
  lines = s.journal();
  assert.deepEqual(intents(lines, 'job-a.machine'), ['running', 'unknown', 'succeeded']);
  assert.deepEqual(await again.create('job-a'), result, 'a finished job returns its first result');

  // A create lost before it reached Fly is reconciled as absent and then made once.
  let dropped = false;
  s.fly.hooks.push(async call => {
    if (!dropped && call.method === 'POST' && call.path.endsWith('/machines') && call.body.name === 'run-1-job-b') { dropped = true; throw new TypeError('fetch failed'); }
  });
  await assert.rejects(again.create('job-b'), { code: 'JOB_MACHINES_UNREACHABLE' });
  const third = s.make();
  const b = await third.create('job-b');
  assert.equal([...s.fly.machines.values()].filter(m => m.name === 'run-1-job-b').length, 1);
  assert.equal(b.name, 'run-1-job-b');
  assert.deepEqual(intents(s.journal(), 'job-b.machine'), ['running', 'unknown', 'failed', 'running', 'succeeded']);
});

test('the job deadline is one value: the create request time plus the hard lifetime', async () => {
  const s = setup();
  let machinePost;
  s.fly.hooks.push(async call => { if (call.method === 'POST' && call.path.endsWith('/machines')) machinePost = call; });
  const result = await s.jobs.create('job-a', { env: { MODE: 'test' }, metadata: { role: 'task' } });
  const expected = iso(machinePost.at + 3600 * 1000);
  const { config } = machinePost.body;
  assert.equal(config.env.FACTORY_JOB_DEADLINE, expected);
  assert.equal(config.metadata['factory.deadline'], expected);
  assert.equal(result.hardDeadline, expected);
  assert.deepEqual(config.env, { MODE: 'test', FACTORY_JOB_RUN: 'run-1', FACTORY_JOB_ID: 'job-a', FACTORY_JOB_DEADLINE: expected });
  assert.deepEqual(config.metadata, { role: 'task', 'factory.run': 'run-1', 'factory.job': 'job-a', 'factory.deadline': expected, 'factory.volume': result.volumeId });
  assert.deepEqual(machinePost.body.name, 'run-1-job-a');
  assert.equal(machinePost.body.region, 'ord');
  assert.deepEqual({ ...config, env: undefined, metadata: undefined }, { image: IMAGE, guest: { cpu_kind: 'performance', cpus: 2, memory_mb: 4096 },
    auto_destroy: true, restart: { policy: 'no' }, mounts: [{ volume: result.volumeId, path: '/data' }], services: [], checks: {},
    stop_config: { timeout: '90s', signal: 'SIGTERM' }, env: undefined, metadata: undefined });
  assert.equal('files' in config || 'init' in config, false, 'no files, no init override');
  const volumePost = s.fly.posts('/volumes')[0];
  assert.deepEqual(volumePost.body, { name: 'run_1_job_a', region: 'ord', size_gb: 10, encrypted: true, auto_backup_enabled: false,
    compute: { cpu_kind: 'performance', cpus: 2, memory_mb: 4096 } });
  assert.deepEqual(Object.keys(result).sort(), ['createdAt', 'hardDeadline', 'machineId', 'name', 'region', 'volumeId']);
  assert.equal(result.region, 'ord');
});

test('creates keep createGapMs between create calls', async () => {
  const s = setup();
  await s.jobs.create('job-a');
  await s.jobs.create('job-b');
  const times = s.fly.calls.filter(c => c.method === 'POST').map(c => c.at);
  assert.equal(times.length, 4);
  for (let i = 1; i < times.length; i++) assert.ok(times[i] - times[i - 1] >= 1100, `gap ${i}: ${times[i] - times[i - 1]}`);
});

test('a capacity error moves to the next region and deletes the orphan volume', async () => {
  const s = setup();
  s.fly.hooks.push(async call => {
    if (call.method === 'POST' && call.path.endsWith('/machines') && call.body.region === 'ord') {
      return s.fly.reply(412, { error: 'insufficient resources to create new machine with existing volume' });
    }
  });
  const result = await s.jobs.create('job-a');
  assert.equal(result.region, 'ams');
  assert.equal(s.fly.volumes.size, 1);
  assert.equal([...s.fly.volumes.values()][0].region, 'ams');
  assert.equal(s.fly.calls.filter(c => c.method === 'DELETE' && c.path.includes('/volumes/')).length, 1);
  assert.deepEqual(intents(s.journal(), 'job-a.volume'), ['running', 'succeeded', 'failed', 'running', 'succeeded']);

  // Capacity refused at the volume: the next region, nothing to delete.
  const t = setup();
  t.fly.hooks.push(async call => {
    if (call.method === 'POST' && call.path.endsWith('/volumes') && call.body.region === 'ord') return t.fly.reply(422, { error: 'Not enough capacity in region' });
  });
  assert.equal((await t.jobs.create('job-a')).region, 'ams');
  assert.equal(t.fly.calls.filter(c => c.method === 'DELETE').length, 0);

  // Every region full: JOB_MACHINES_CAPACITY and no volume left behind.
  const u = setup();
  u.fly.hooks.push(async call => {
    if (call.method === 'POST' && call.path.endsWith('/machines')) return u.fly.reply(412, { error: 'could not reserve resource for machine: insufficient memory available to fulfill request' });
  });
  await assert.rejects(u.jobs.create('job-a'), { code: 'JOB_MACHINES_CAPACITY' });
  assert.equal(u.fly.volumes.size, 0);
});

test('an organization machine-limit error is never retried', async () => {
  const s = setup();
  s.fly.hooks.push(async call => {
    if (call.method === 'POST' && call.path.endsWith('/machines')) return s.fly.reply(422, { error: 'Your organization has reached its machine limit. Please contact billing.' });
  });
  await assert.rejects(s.jobs.create('job-a'), { code: 'JOB_MACHINES_LIMIT' });
  assert.equal(s.fly.posts('/machines').length, 1);
  assert.equal(s.fly.posts('/volumes').length, 1, 'no other region was tried');
  assert.equal(s.fly.volumes.size, 0, 'the unused volume was deleted');
});

test('exec puts stdin in the request body and a canary never reaches the journal, events or an error', async () => {
  const s = setup();
  const { machineId } = await s.jobs.create('job-a');
  const secret = canary();
  const stdin = `${JSON.stringify({ schema: 'example.secrets/1', key: secret })}\n`;
  let body;
  const answers = [
    { status: 200, body: { exit_code: 0, stdout: '{"phase":"running"}\n', stderr: '' } },
    { status: 200, body: { stdout: 'no exit code means 0', stderr: '' } },
    { status: 200, body: { exit_code: 2, stdout: '', stderr: 'refused' } },
    { status: 500, body: { error: `could not run: ${secret}` } },
    new Error(`socket closed while sending ${stdin}`),
  ];
  s.fly.hooks.push(async call => {
    if (!call.path.endsWith('/exec')) return undefined;
    body = call.body;
    const next = answers.shift();
    if (next instanceof Error) throw next;
    return s.fly.reply(next.status, next.body);
  });
  const result = await s.jobs.exec(machineId, ['/usr/local/bin/ctl', 'launch'], { stdin });
  assert.deepEqual(result, { exitCode: 0, stdout: '{"phase":"running"}\n', stderr: '' });
  assert.deepEqual(body, { command: ['/usr/local/bin/ctl', 'launch'], timeout: 30, stdin });
  assert.equal((await s.jobs.exec(machineId, ['/usr/local/bin/ctl', 'status'])).exitCode, 0);
  assert.equal('stdin' in body, false, 'no stdin field without stdin');
  assert.equal((await s.jobs.exec(machineId, ['/usr/local/bin/ctl', 'launch'], { stdin, timeoutS: 5 })).exitCode, 2);
  assert.equal(body.timeout, 5);
  for (let i = 0; i < 2; i++) {
    const error = await s.jobs.exec(machineId, ['/usr/local/bin/ctl', 'launch'], { stdin }).then(() => null, e => e);
    assert.equal(error?.code, 'JOB_MACHINES_UNREACHABLE');
    assert.equal(error.message.includes(secret), false, error.message);
    assert.equal(String(error.stack).includes(secret), false);
  }
  assert.equal(s.journalText().includes(secret), false);
  assert.equal(JSON.stringify(s.events).includes(secret), false);
  assert.ok(s.events.some(event => event.type === 'job-machines.exec'));
});

test('execSsh builds the flyctl ssh command, pipes stdin and keeps the canary out of everything', async () => {
  const s = setup();
  const { machineId } = await s.jobs.create('job-a');
  const secret = canary();
  const stdin = `${JSON.stringify({ schema: 'example.secrets/1', key: secret })}\n`;
  const answers = [
    { exitCode: 0, stdout: '{"phase":"running"}\n', stderr: '' },
    { exitCode: 3, stdout: '', stderr: `error: could not parse ${stdin}` },
    new Error(`Fly ssh console timed out while holding ${secret}`),
  ];
  s.flyctl.handlers.push(async args => (args[0] === 'ssh' && args[1] === 'console' ? answers.shift() : undefined));
  const ok = await s.jobs.execSsh(machineId, ['/usr/local/bin/ctl', 'launch'], { stdin });
  assert.deepEqual(ok, { exitCode: 0, stdout: '{"phase":"running"}\n', stderr: '' });
  const call = s.flyctl.calls.find(c => c.args[0] === 'ssh');
  assert.deepEqual(call.args, ['ssh', 'console', '--app', APP, '--machine', machineId, '--quiet', '-C', '/usr/local/bin/ctl launch']);
  assert.equal(call.input, stdin);
  assert.equal(call.timeoutMs, 60000);
  const failed = await s.jobs.execSsh(machineId, ['/usr/local/bin/ctl', 'launch'], { stdin });
  assert.equal(failed.exitCode, 3);
  assert.equal(failed.stderr.includes(secret), false, 'stdin echoed by flyctl is removed');
  const timedOut = await s.jobs.execSsh(machineId, ['/usr/local/bin/ctl', 'launch'], { stdin }).then(() => null, e => e);
  assert.equal(timedOut?.code, 'JOB_MACHINES_UNREACHABLE');
  assert.equal(timedOut.message.includes(secret), false, timedOut.message);
  const before = s.flyctl.calls.length;
  for (const argv of [['ctl', 'two words'], ['ctl', "it's"], ['ctl', ''], ['ctl', 'a;b'], ['ctl', '$(id)'], ['ctl', `${secret} x`], []]) {
    const error = await s.jobs.execSsh(machineId, argv, { stdin }).then(() => null, e => e);
    assert.ok(error instanceof TypeError, JSON.stringify(argv));
    assert.equal(error.message.includes(secret), false);
  }
  assert.equal(s.flyctl.calls.length, before, 'a refused command never reaches flyctl');
  assert.equal(JSON.stringify(s.flyctl.calls.map(c => c.args)).includes(secret), false);
  assert.equal(s.journalText().includes(secret), false);
  assert.equal(JSON.stringify(s.events).includes(secret), false);
});

test('exec and execSsh cap stdout and stderr at 1 MiB each', async () => {
  const s = setup();
  const { machineId } = await s.jobs.create('job-a');
  s.fly.hooks.push(async call => (call.path.endsWith('/exec') ? s.fly.reply(200, { exit_code: 0, stdout: 'x'.repeat(2 * MiB), stderr: 'y'.repeat(1.5 * MiB) }) : undefined));
  const big = await s.jobs.exec(machineId, ['/bin/true']);
  assert.equal(Buffer.byteLength(big.stdout), MiB);
  assert.equal(Buffer.byteLength(big.stderr), MiB);
  assert.equal(big.truncated, true);
  s.flyctl.handlers.push(async args => (args[0] === 'ssh' ? { exitCode: 0, stdout: 'z'.repeat(3 * MiB), stderr: '' } : undefined));
  const viaSsh = await s.jobs.execSsh(machineId, ['/bin/true']);
  assert.equal(Buffer.byteLength(viaSsh.stdout), MiB);
  assert.equal(viaSsh.truncated, true);
});

test('the built-in runner pipes stdin, caps output, never uses a shell and stops a command at its timeout', async () => {
  const echoed = await runCaptured(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], { input: 'hello from stdin' });
  assert.deepEqual(echoed, { exitCode: 0, stdout: 'hello from stdin', stderr: '' });
  const big = await runCaptured(process.execPath, ['-e', "process.stdout.write('x'.repeat(3 * 1024 * 1024)); process.exitCode = 4"], { cap: MiB });
  assert.equal(big.exitCode, 4);
  assert.equal(big.stdout.length, MiB);
  assert.equal(big.truncated, true);
  // An argument with shell characters reaches the program unchanged.
  const literal = await runCaptured(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', '$(echo no) & echo no']);
  assert.equal(literal.stdout, '$(echo no) & echo no');
  await assert.rejects(runCaptured(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { timeoutMs: 300 }), { code: 'JOB_MACHINES_UNREACHABLE' });
  await assert.rejects(runCaptured(join(tempDir('factory-job-machines-'), 'no-such-program'), []), { code: 'JOB_MACHINES_UNREACHABLE' });
});

test('a timeout also holds when a program the command started keeps its output open', async () => {
  const leaves = `require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 12000)'], { stdio: 'inherit', detached: true }); setTimeout(() => {}, 15000);`;
  const began = Date.now();
  await assert.rejects(runCaptured(process.execPath, ['-e', leaves], { timeoutMs: 1500 }), { code: 'JOB_MACHINES_UNREACHABLE' });
  assert.ok(Date.now() - began < 10_000, `it took ${Date.now() - began} ms`);
});

test('fetchFile checks size and sha256, retries once to <local>.retry, then fails with JOB_MACHINES_TRANSFER', async () => {
  const s = setup();
  const { machineId } = await s.jobs.create('job-a');
  const good = Buffer.from('the real archive');
  const sha256 = (await import('node:crypto')).createHash('sha256').update(good).digest('hex');
  const contents = [];
  s.flyctl.handlers.push(async args => {
    if (args[0] !== 'ssh' || args[1] !== 'sftp' || args[2] !== 'get') return undefined;
    const next = contents.shift();
    if (next === null) return { exitCode: 1, stdout: '', stderr: 'connection lost' };
    writeFileSync(args[4], next);
    return { exitCode: 0, stdout: '', stderr: '' };
  });
  const folder = tempDir('factory-job-machines-');
  const local = join(folder, 'evidence', 'archive.tgz');
  contents.push(good);
  const first = await s.jobs.fetchFile(machineId, '/data/out/archive.tgz', local, { sha256, bytes: good.length });
  assert.equal(first.retried, false);
  assert.deepEqual(s.flyctl.calls.at(-1).args, ['ssh', 'sftp', 'get', '/data/out/archive.tgz', local, '--app', APP, '--machine', machineId, '--quiet']);
  contents.push(Buffer.from('a truncated copy'), good);
  const second = await s.jobs.fetchFile(machineId, '/data/out/archive.tgz', local, { sha256, bytes: good.length });
  assert.equal(second.retried, true);
  assert.equal(s.flyctl.calls.at(-1).args[4], `${local}.retry`);
  assert.deepEqual(readFileSync(local), good);
  assert.equal(existsSync(`${local}.retry`), false);
  contents.push(Buffer.from('wrong'), null);
  await assert.rejects(s.jobs.fetchFile(machineId, '/data/out/archive.tgz', local, { sha256, bytes: good.length }), { code: 'JOB_MACHINES_TRANSFER' });
  assert.equal(existsSync(local) || existsSync(`${local}.retry`), false, 'no wrong file is left behind');

  writeFileSync(local, good);
  const put = await s.jobs.putFile(machineId, local, '/data/in/archive.tgz');
  assert.deepEqual(put, { remotePath: '/data/in/archive.tgz', bytes: good.length, sha256 });
  assert.deepEqual(s.flyctl.calls.at(-1).args, ['ssh', 'sftp', 'put', local, '/data/in/archive.tgz', '--app', APP, '--machine', machineId, '--quiet']);
  s.flyctl.handlers.unshift(async args => (args[2] === 'put' ? { exitCode: 1, stdout: '', stderr: 'file exists' } : undefined));
  await assert.rejects(s.jobs.putFile(machineId, local, '/data/in/archive.tgz'), { code: 'JOB_MACHINES_TRANSFER' });
});

test('destroy waits for the machine, deletes the journaled volume even when the machine is gone, and is idempotent', async () => {
  const s = setup();
  const a = await s.jobs.create('job-a');
  // The machine ended by itself (auto_destroy): its metadata is gone with it.
  s.fly.machines.delete(a.machineId);
  s.fly.volumes.get(a.volumeId).attached_machine_id = null;
  const gone = await s.jobs.destroy(a.machineId);
  assert.equal(gone.machineGone, true);
  assert.equal(gone.volumeGone, true);
  assert.ok(s.fly.calls.some(c => c.method === 'DELETE' && c.path.endsWith(`/volumes/${a.volumeId}`)));
  assert.equal(s.fly.volumes.size, 0);
  const again = await s.jobs.destroy(a.machineId);
  assert.deepEqual({ machineGone: again.machineGone, volumeGone: again.volumeGone }, { machineGone: true, volumeGone: true });
  assert.deepEqual(intents(s.journal(), 'job-a.destroy'), ['running', 'succeeded', 'running', 'succeeded']);

  // A machine that takes a few reads to disappear: destroy waits, and the volume waits until it is detached.
  const b = await s.jobs.create('job-b');
  s.fly.machines.get(b.machineId).dyingPolls = 3;
  const waited = await s.jobs.destroy(b.machineId);
  assert.equal(waited.machineGone, true);
  assert.equal(waited.volumeGone, true);
  assert.ok(waited.seconds >= 4, `waited ${waited.seconds} s`);
  assert.ok(s.fly.calls.some(c => c.method === 'DELETE' && c.query === '?force=true'));

  // A machine that never goes away: destroy reports it and the journal keeps the call open.
  const c = await s.jobs.create('job-c');
  s.fly.machines.get(c.machineId).stubborn = true;
  const stuck = await s.jobs.destroy(c.machineId, { timeoutS: 10 });
  assert.equal(stuck.machineGone, false);
  assert.equal(stuck.volumeGone, false);
  assert.deepEqual(intents(s.journal(), 'job-c.destroy'), ['running', 'unknown']);
});

test('sweep destroys over-age machines and orphan volumes, spares young ones, and dry-runs without deleting', async () => {
  const s = setup();
  const old = await s.jobs.create('job-old');
  const orphan = await s.jobs.create('job-orphan');
  s.fly.machines.delete(orphan.machineId);
  s.fly.volumes.get(orphan.volumeId).attached_machine_id = null;
  s.clock.now += 3000 * 1000;
  const young = await s.jobs.create('job-young');
  const other = s.fly.addMachine({ metadata: { 'factory.run': 'run-2', 'factory.job': 'x', 'factory.deadline': iso(START) } });
  s.clock.now = START + (3600 + 601) * 1000 + 5000;
  // Created a moment ago, its machine already gone: detached for less than 10 minutes.
  const youngOrphan = await s.jobs.create('job-young-orphan');
  s.fly.machines.delete(youngOrphan.machineId);
  s.fly.volumes.get(youngOrphan.volumeId).attached_machine_id = null;

  const dry = await s.jobs.sweep({ dryRun: true });
  assert.deepEqual(dry.machines.map(m => m.id), [old.machineId]);
  assert.deepEqual(dry.volumes.map(v => v.id), [orphan.volumeId]);
  assert.equal(dry.dryRun, true);
  assert.equal(s.fly.machines.size, 3, 'a dry run deletes nothing');

  const report = await s.jobs.sweep();
  assert.deepEqual(report.machines.map(m => m.id), [old.machineId]);
  assert.deepEqual(report.volumes.map(v => v.id), [orphan.volumeId]);
  assert.deepEqual(report.errors, []);
  assert.equal(s.fly.machines.has(old.machineId), false);
  assert.equal(s.fly.volumes.has(old.volumeId), false);
  assert.equal(s.fly.volumes.has(orphan.volumeId), false);
  assert.ok(s.fly.machines.has(young.machineId));
  assert.ok(s.fly.volumes.has(youngOrphan.volumeId), 'a volume detached for less than 10 minutes stays');
  assert.ok(s.fly.machines.has(other.id), 'another run is left alone without all');

  assert.deepEqual((await s.jobs.sweep({ all: true, olderThanS: 10 * 86400 })).machines, [], 'olderThanS only narrows a sweep');
  const all = await s.jobs.sweep({ all: true });
  assert.deepEqual(all.machines.map(m => m.id), [other.id]);
  assert.equal(s.fly.machines.has(other.id), false);
});

test('list returns only this run unless all is set', async () => {
  const s = setup();
  const mine = await s.jobs.create('job-a');
  const otherVolume = s.fly.addVolume({ name: 'run_2_x' });
  const other = s.fly.addMachine({ metadata: { 'factory.run': 'run-2', 'factory.job': 'x' }, volume: otherVolume.id });
  const run = await s.jobs.list();
  assert.deepEqual(run.machines.map(m => m.id), [mine.machineId]);
  assert.deepEqual(run.volumes.map(v => v.id), [mine.volumeId]);
  assert.equal(run.machines[0].run, 'run-1');
  assert.equal(run.machines[0].job, 'job-a');
  const everything = await s.jobs.list({ all: true });
  assert.deepEqual(everything.machines.map(m => m.id).sort(), [mine.machineId, other.id].sort());
  assert.deepEqual(everything.volumes.map(v => v.id).sort(), [mine.volumeId, otherVolume.id].sort());
  assert.equal((await s.jobs.get(other.id)).run, 'run-2');
  assert.equal(await s.jobs.get('ffffffffffffff'), null);
  const inventory = JSON.parse(readFileSync(join(s.directory, 'inventory.json'), 'utf8'));
  assert.equal(inventory.machines.length, 2);
});

test('meter adds machine and volume seconds with the prices file and its region markup', async () => {
  const prices = { schema: FLY_PRICES_SCHEMA, checkedAt: '2026-01-01T00:00:00.000Z', source: 'example', cpuUsdPerSecond: { performance: 0.00001, shared: 0.000001 },
    includedMemoryMbPerCpu: { performance: 2048, shared: 256 }, memoryUsdPerGbSecond: 0.000002, volumeUsdPerGbSecond: 0.0000001, regionMarkup: { ord: 1, ams: 1.5 } };
  assert.deepEqual(validateFlyPrices(prices), prices);
  // The same formula is exported for a caller's own look-ahead (per second).
  assert.equal(Math.round(flyMachineRate(prices, { cpuKind: 'performance', cpus: 8, memoryMb: 32768 }, 'ams') * 1e9), 168000);
  assert.equal(Math.round(flyVolumeRate(prices, 100, 'ams') * 1e9), 15000);
  assert.throws(() => flyMachineRate(prices, { cpuKind: 'performance', cpus: 1, memoryMb: 2048 }, 'fra'), TypeError);
  for (const bad of [{ schema: 'other/1' }, { extra: 1 }, { memoryUsdPerGbSecond: -1 }, { regionMarkup: { ORD: 1 } }, { regionMarkup: { ord: 0 } },
    { cpuUsdPerSecond: { performance: 1 } }]) assert.throws(() => validateFlyPrices({ ...prices, ...bad }), TypeError, JSON.stringify(bad));
  const s = setup({ planExtra: { guest: { cpuKind: 'performance', cpus: 8, memoryMb: 32768 }, volumeGb: 100 }, createGapMs: 0 });
  const a = await s.jobs.create('job-a', { region: 'ams' });
  s.clock.now += 1000 * 1000;
  const meter = s.jobs.meter({ prices });
  assert.equal(meter.machines.length, 1);
  assert.equal(meter.machines[0].seconds, 1000);
  assert.equal(meter.machines[0].usd, 0.168); // (8 * 0.00001 + 16 * 0.000002) * 1.5 * 1000
  assert.equal(meter.volumes[0].usd, 0.015); // 100 * 0.0000001 * 1.5 * 1000
  assert.equal(meter.usd, 0.183);
  await s.jobs.destroy(a.machineId);
  s.clock.now += 5000 * 1000;
  assert.equal(s.jobs.meter({ prices }).usd, 0.183, 'metering ends at the confirmed deletion');
  const { ams, ...withoutAms } = prices.regionMarkup;
  assert.throws(() => s.jobs.meter({ prices: { ...prices, regionMarkup: withoutAms } }), TypeError);
  assert.throws(() => s.jobs.meter({}), TypeError, 'a Fly meter needs a prices file');

  const shared = setup({ planExtra: { guest: { cpuKind: 'shared', cpus: 1, memoryMb: 1024 }, volumeGb: 0 }, createGapMs: 0 });
  await shared.jobs.create('job-a');
  shared.clock.now += 2000 * 1000;
  assert.equal(shared.jobs.meter({ prices }).usd, 0.005); // (1 * 0.000001 + 768 / 1024 * 0.000002) * 1 * 2000
});

test('fly-jobs stop-all deletes every machine and volume, and --check reports what is left', async () => {
  const clock = fakeClock();
  const fly = fakeFly({ clock });
  const flyctl = fakeFlyctl();
  const directory = tempDir('factory-fly-jobs-cli-');
  const out = [], err = [];
  const cli = (args, env = {}) => runFlyJobsCli(args, { stdout: { write: text => out.push(text) }, stderr: { write: text => err.push(text) }, env,
    fetchImpl: fly.fetchImpl, flyRunner: flyctl.run, clock: clock.clock, sleep: clock.sleep });
  const base = ['--app', APP, '--app-pattern', PATTERN, '--directory', directory];
  const v1 = fly.addVolume({ name: 'run_1_a' }), v2 = fly.addVolume({ name: 'run_2_a' });
  const m1 = fly.addMachine({ metadata: { 'factory.run': 'run-1', 'factory.job': 'a' }, volume: v1.id });
  fly.addMachine({ metadata: { 'factory.run': 'run-2', 'factory.job': 'a' }, volume: v2.id });
  fly.addVolume({ name: 'stray_volume' });

  assert.equal(await cli(['stop-all', '--check', ...base]), 1);
  assert.equal(fly.machines.size, 2, '--check deletes nothing');
  assert.equal(await cli(['stop-all', '--run', 'run-1', ...base]), 0);
  assert.equal(fly.machines.has(m1.id), false);
  assert.equal(fly.volumes.has(v1.id), false);
  assert.equal(fly.machines.size, 1, 'another run stays with --run');
  assert.equal(await cli(['stop-all', '--check', '--json', ...base]), 1);
  const report = JSON.parse(out.at(-1));
  assert.equal(report.schema, 'factory.fly-jobs/1');
  assert.equal(report.command, 'stop-all');
  assert.equal(report.result.left.machines.length, 1);
  assert.equal(report.result.left.volumes.length, 2);
  assert.equal(await cli(['stop-all', ...base]), 0);
  assert.equal(fly.machines.size + fly.volumes.size, 0);
  assert.equal(await cli(['stop-all', '--check', ...base]), 0);

  const stubborn = fly.addMachine({ metadata: { 'factory.run': 'run-3', 'factory.job': 'a' } });
  stubborn.stubborn = true;
  assert.equal(await cli(['stop-all', ...base]), 1, 'a machine that is still there fails the stop');

  // The pattern may come from the environment; usage errors and a refused app exit 2 before any provider call.
  const calls = fly.calls.length;
  assert.equal(await cli(['stop-all', '--check', '--app', APP, '--directory', directory], { FACTORY_FLY_JOBS_APP_PATTERN: PATTERN }), 1);
  assert.ok(fly.calls.length > calls);
  const before = fly.calls.length;
  for (const args of [
    ['stop-all', '--app', 'website-prod', '--app-pattern', PATTERN, '--directory', directory],
    ['stop-all', '--app', APP, '--directory', directory],
    ['stop-all', '--app', APP, '--app-pattern', '^tmp-', '--directory', directory],
    ['list', '--check', ...base], ['sweep', '--run', 'run-1', '--all', ...base], ['reboot', ...base], ['list', '--bogus', ...base],
    ['list', '--app', APP, '--app-pattern', PATTERN, '--directory', 'relative'], ['meter', ...base], ['list', '--run', 'Bad_Run', ...base],
  ]) assert.equal(await cli(args), 2, JSON.stringify(args));
  assert.equal(fly.calls.length, before);
  assert.equal(await cli(['--help']), 0);
  assert.match(out.at(-1), /^Usage: factory fly-jobs <ensure-app\|list\|sweep\|stop-all\|meter>/);
});

test('fly-jobs ensure-app, list, sweep and meter work through the same module', async () => {
  const clock = fakeClock();
  const fly = fakeFly({ clock });
  const flyctl = fakeFlyctl();
  const directory = tempDir('factory-fly-jobs-cli-');
  const out = [];
  const cli = args => runFlyJobsCli(args, { stdout: { write: text => out.push(text) }, stderr: { write: () => {} }, env: {},
    fetchImpl: fly.fetchImpl, flyRunner: flyctl.run, clock: clock.clock, sleep: clock.sleep });
  const base = ['--app', APP, '--app-pattern', PATTERN, '--directory', directory, '--json'];
  fly.setAppExists(false);
  assert.equal(await cli(['ensure-app', ...base, '--org', 'example-org']), 0);
  assert.deepEqual(flyctl.calls.at(-1).args, ['apps', 'create', APP, '--org', 'example-org']);
  assert.deepEqual(JSON.parse(out.at(-1)).result, { app: APP, created: true });
  fly.setAppExists(true);
  assert.equal(await cli(['ensure-app', ...base]), 0);
  assert.deepEqual(JSON.parse(out.at(-1)).result, { app: APP, created: false });
  fly.addMachine({ metadata: { 'factory.run': 'run-1', 'factory.job': 'a', 'factory.deadline': iso(START - 3600 * 1000) } });
  fly.addMachine({ metadata: { 'factory.run': 'run-2', 'factory.job': 'a' } });
  assert.equal(await cli(['list', '--run', 'run-1', ...base]), 0);
  assert.equal(JSON.parse(out.at(-1)).result.machines.length, 1);
  assert.equal(await cli(['list', ...base]), 0);
  assert.equal(JSON.parse(out.at(-1)).result.machines.length, 2);
  assert.equal(await cli(['sweep', '--dry-run', ...base]), 0);
  assert.equal(JSON.parse(out.at(-1)).result.machines.length, 1);
  assert.equal(fly.machines.size, 2);
  const prices = join(directory, 'prices.json');
  writeFileSync(prices, JSON.stringify({ schema: FLY_PRICES_SCHEMA, checkedAt: '2026-01-01T00:00:00.000Z', source: 'example',
    cpuUsdPerSecond: { performance: 0.00001, shared: 0.000001 }, includedMemoryMbPerCpu: { performance: 2048, shared: 256 },
    memoryUsdPerGbSecond: 0.000002, volumeUsdPerGbSecond: 0.0000001, regionMarkup: { ord: 1 } }));
  clock.now += 100 * 1000;
  assert.equal(await cli(['meter', '--prices', prices, ...base]), 0);
  assert.equal(JSON.parse(out.at(-1)).result.usd, 0.004); // 2 machines * 2 CPUs * 0.00001 * 100 s
  assert.equal(await cli(['sweep', ...base.filter(a => a !== '--json')]), 0);
  assert.equal(fly.machines.size, 1);
});

test('the docker backend runs privileged containers with their own volume and maps exec and files to docker', async () => {
  const clock = fakeClock();
  const containers = new Map(), dockerVolumes = new Map(), calls = [];
  let seq = 0;
  const ok = stdout => ({ exitCode: 0, stdout, stderr: '' });
  async function docker(args, { input } = {}) {
    calls.push({ args: [...args], input });
    const [verb, ...rest] = args;
    if (verb === 'volume' && rest[0] === 'create') { const name = rest.at(-1); dockerVolumes.set(name, { Name: name, CreatedAt: iso(clock.now), Labels: {} }); return ok(`${name}\n`); }
    if (verb === 'volume' && rest[0] === 'ls') return ok([...dockerVolumes.keys()].map(n => `${n}\n`).join(''));
    if (verb === 'volume' && rest[0] === 'inspect') return dockerVolumes.has(rest[1]) || rest.length > 2 ? ok(JSON.stringify(rest.slice(1).map(n => dockerVolumes.get(n)).filter(Boolean))) : { exitCode: 1, stdout: '', stderr: 'Error: No such volume' };
    if (verb === 'volume' && rest[0] === 'rm') return dockerVolumes.delete(rest[1]) ? ok(rest[1]) : { exitCode: 1, stdout: '', stderr: 'Error: No such volume' };
    if (verb === 'run') {
      const id = (++seq).toString(16).padStart(64, '0');
      const labels = {};
      args.forEach((value, i) => { if (value === '--label') { const [k, ...v] = args[i + 1].split('='); labels[k] = v.join('='); } });
      containers.set(id, { Id: id, Name: `/${args[args.indexOf('--name') + 1]}`, Created: iso(clock.now), State: { Status: 'running' }, Config: { Labels: labels, Image: args.at(-1) },
        Mounts: [{ Type: 'volume', Name: labels['factory.volume'] }] });
      return ok(`${id}\n`);
    }
    if (verb === 'ps') return ok([...containers.keys()].map(id => `${id}\n`).join(''));
    if (verb === 'inspect') { const found = rest.filter(x => containers.has(x)).map(x => containers.get(x)); return found.length ? ok(JSON.stringify(found)) : { exitCode: 1, stdout: '', stderr: 'Error: No such object' }; }
    if (verb === 'rm') return containers.delete(rest.at(-1)) ? ok('') : { exitCode: 1, stdout: '', stderr: 'Error: No such container' };
    if (verb === 'exec') return ok('exec-out');
    // Copy out of a container: the source is `<id>:<path>` (a Windows target such as C:\... has a colon too).
    if (verb === 'cp') { if (containers.has(rest[0].split(':')[0])) writeFileSync(rest[1], 'copied'); return ok(''); }
    return { exitCode: 1, stdout: '', stderr: 'unknown' };
  }
  const jobs = new FlyJobMachines({ directory: tempDir('factory-job-machines-'), plan: plan(), backend: 'docker', dockerRunner: docker, clock: clock.clock, sleep: clock.sleep, env: {} });
  assert.deepEqual(await jobs.ensureApp(), { app: APP, created: false });
  assert.equal(calls.length, 0, 'docker has no app to create');
  const made = await jobs.create('job-a', { env: { MODE: 'test' }, metadata: { role: 'task' } });
  assert.deepEqual(calls[0].args, ['volume', 'create', '--label', `factory.app=${APP}`, '--label', 'factory.run=run-1', '--label', 'factory.job=job-a',
    '--label', 'factory.region=ord', 'run_1_job_a']);
  const run = calls.find(c => c.args[0] === 'run').args;
  const deadline = made.hardDeadline;
  assert.deepEqual(run, ['run', '-d', '--privileged', '--cgroupns=private', '--name', 'run-1-job-a', '--label', 'factory.run=run-1', '--label', 'factory.job=job-a',
    '--label', `factory.app=${APP}`, '--label', 'factory.region=ord', '--label', `factory.deadline=${deadline}`, '--label', 'factory.volume=run_1_job_a',
    '--label', 'role=task', '-v', 'run_1_job_a:/data', '-e', 'MODE=test', '-e', 'FACTORY_JOB_RUN=run-1', '-e', 'FACTORY_JOB_ID=job-a',
    '-e', `FACTORY_JOB_DEADLINE=${deadline}`, IMAGE]);
  assert.equal(made.volumeId, 'run_1_job_a');
  assert.equal((await jobs.get(made.machineId)).state, 'started');
  const secret = canary();
  assert.equal((await jobs.exec(made.machineId, ['/usr/local/bin/ctl', 'status'], { stdin: secret })).stdout, 'exec-out');
  assert.deepEqual(calls.at(-1), { args: ['exec', '-i', made.machineId, '/usr/local/bin/ctl', 'status'], input: secret });
  await jobs.execSsh(made.machineId, ['/usr/local/bin/ctl', 'launch'], { stdin: secret });
  assert.deepEqual(calls.at(-1).args, ['exec', '-i', made.machineId, '/usr/local/bin/ctl', 'launch']);
  const local = join(tempDir('factory-job-machines-'), 'out.tgz');
  await jobs.fetchFile(made.machineId, '/data/out/out.tgz', local);
  assert.deepEqual(calls.at(-1).args, ['cp', `${made.machineId}:/data/out/out.tgz`, local]);
  await jobs.putFile(made.machineId, local, '/data/in/out.tgz');
  assert.deepEqual(calls.at(-1).args, ['cp', local, `${made.machineId}:/data/in/out.tgz`]);
  containers.get(made.machineId).State.Status = 'exited';
  assert.equal((await jobs.get(made.machineId)).state, 'destroyed', 'an exited container counts as destroyed');
  clock.now += 60 * 1000;
  assert.equal(jobs.meter({}).usd, 0);
  // Ended containers (both jobs here) are removed by sweep, as Fly's auto_destroy would have done, with their volumes.
  const ended = await jobs.create('job-b');
  containers.get(ended.machineId).State.Status = 'exited';
  const swept = await jobs.sweep();
  assert.deepEqual(swept.machines.map(m => [m.id, m.reason]), [[made.machineId, 'ended'], [ended.machineId, 'ended']]);
  assert.equal(containers.has(ended.machineId), false);
  assert.ok(calls.some(c => c.args.join(' ') === 'volume rm run_1_job_b'), 'its journaled volume goes with it');
  // destroy after that is idempotent.
  const gone = await jobs.destroy(made.machineId);
  assert.deepEqual({ machineGone: gone.machineGone, volumeGone: gone.volumeGone }, { machineGone: true, volumeGone: true });
  assert.ok(calls.some(c => c.args.join(' ') === `rm -f ${made.machineId}`));
  assert.ok(calls.some(c => c.args.join(' ') === 'volume rm run_1_job_a'));
  assert.equal(containers.size + dockerVolumes.size, 0);
});

test('the Fly token comes from flyctl auth token --quiet, is re-read on a 401 at most once a minute, and is never written', async () => {
  const [tokenA, tokenB, tokenC] = [fakeToken('a'), fakeToken('b'), fakeToken('c')];
  const flyctl = fakeFlyctl({ tokens: [tokenA, tokenB, tokenC] });
  const s = setup({ flyctl });
  const unauthorized = new Set();
  s.fly.hooks.push(async call => (unauthorized.has(call.headers.Authorization) ? s.fly.reply(401, { error: 'unauthorized' }) : undefined));
  unauthorized.add(`Bearer ${tokenA}`);
  await s.jobs.list();
  const authCalls = () => flyctl.calls.filter(c => c.args[0] === 'auth');
  assert.equal(authCalls().length, 2);
  assert.deepEqual(authCalls()[0].args, ['auth', 'token', '--quiet']);
  assert.equal(s.fly.calls.at(-1).headers.Authorization, `Bearer ${tokenB}`);
  // A second 401 within a minute: provider unreachable, no new token read.
  s.clock.now += 30 * 1000;
  unauthorized.add(`Bearer ${tokenB}`);
  await assert.rejects(s.jobs.list(), { code: 'JOB_MACHINES_AUTH' });
  assert.equal(authCalls().length, 2);
  // More than a minute later: read again and go on.
  s.clock.now += 61 * 1000;
  await s.jobs.list();
  assert.equal(authCalls().length, 3);
  assert.equal(s.fly.calls.at(-1).headers.Authorization, `Bearer ${tokenC}`);
  // Two 401s in a row (the new token is refused too) end in JOB_MACHINES_AUTH.
  s.clock.now += 120 * 1000;
  unauthorized.add(`Bearer ${tokenC}`);
  await assert.rejects(s.jobs.list(), { code: 'JOB_MACHINES_AUTH' });
  for (const token of [tokenA, tokenB, tokenC]) {
    assert.equal(s.journalText().includes(token), false);
    assert.equal(JSON.stringify(s.events).includes(token), false);
    assert.equal(readFileSync(join(s.directory, 'inventory.json'), 'utf8').includes(token), false);
  }

  // FLY_API_TOKEN is used as given, without flyctl; a FlyV1 token is sent without the Bearer word.
  const envToken = `FlyV1 ${fakeToken('env')}`;
  const t = setup({ env: { FLY_API_TOKEN: envToken } });
  await t.jobs.list();
  assert.equal(t.flyctl.calls.length, 0);
  assert.equal(t.fly.calls.at(-1).headers.Authorization, envToken);
  const failing = fakeFlyctl();
  failing.handlers.push(async args => (args[0] === 'auth' ? { exitCode: 1, stdout: '', stderr: 'not logged in' } : undefined));
  await assert.rejects(setup({ flyctl: failing }).jobs.list(), { code: 'JOB_MACHINES_AUTH' });
});

/** A Fly fake that answers `status` to every request sent with one of the `refused` Authorization values. */
function refuseTokens(s, status) {
  const refused = new Set();
  s.fly.hooks.push(async call => (refused.has(call.headers.Authorization) ? s.fly.reply(status, { error: 'token refused' }) : undefined));
  return refused;
}
const tokenReads = s => s.events.filter(event => event.type === 'job-machines.token-read').length;

test('a 403 is treated like a 401: the token is read again once and the call goes on', async () => {
  const [tokenA, tokenB] = [fakeToken('a'), fakeToken('b')];
  const s = setup({ flyctl: fakeFlyctl({ tokens: [tokenA, tokenB] }) });
  const machine = s.fly.addMachine({ name: 'job-x' });
  refuseTokens(s, 403).add(`Bearer ${tokenA}`);
  const answer = await s.jobs.api('GET', `/machines/${machine.id}`);
  assert.equal(answer.status, 200);
  assert.equal(s.flyctl.calls.filter(c => c.args[0] === 'auth').length, 2);
  assert.equal(tokenReads(s), 2);
  assert.equal(s.fly.calls.at(-1).headers.Authorization, `Bearer ${tokenB}`);
  // The machine list and a forced delete recover the same way after Fly starts refusing the new token too, a minute later.
  s.clock.now += 61 * 1000;
  const tokenC = fakeToken('c');
  s.flyctl.tokens.push(tokenC);
  refuseTokens(s, 403).add(`Bearer ${tokenB}`);
  await s.jobs.list({ all: true });
  assert.equal(tokenReads(s), 3);
  assert.equal((await s.jobs.api('DELETE', `/machines/${machine.id}?force=true`)).status, 200);
  assert.equal(s.fly.calls.at(-1).headers.Authorization, `Bearer ${tokenC}`);
  for (const token of [tokenA, tokenB, tokenC]) assert.equal(JSON.stringify(s.events).includes(token) || s.journalText().includes(token), false);
});

test('a second 403 within a minute throws JOB_MACHINES_AUTH, not JOB_MACHINES_UNREACHABLE', async () => {
  const [tokenA, tokenB] = [fakeToken('a'), fakeToken('b')];
  const s = setup({ flyctl: fakeFlyctl({ tokens: [tokenA, tokenB] }) });
  const refused = refuseTokens(s, 403);
  refused.add(`Bearer ${tokenA}`);
  refused.add(`Bearer ${tokenB}`);
  const error = await s.jobs.api('GET', '/machines/m1').then(() => null, caught => caught);
  assert.equal(error?.code, 'JOB_MACHINES_AUTH');
  assert.equal(error.status, 403);
  assert.equal(error.message.includes(tokenA) || error.message.includes(tokenB), false);
  assert.equal(tokenReads(s), 2);
  assert.equal(s.fly.calls.length, 2);
  // The machine list ends the same way, and a 401 then a 403 count as the same refusal rule.
  const t = setup({ flyctl: fakeFlyctl({ tokens: [tokenA, tokenB] }) });
  refuseTokens(t, 401).add(`Bearer ${tokenA}`);
  refuseTokens(t, 403).add(`Bearer ${tokenB}`);
  await assert.rejects(t.jobs.list(), { code: 'JOB_MACHINES_AUTH' });
  assert.equal(tokenReads(t), 2);
});

test('a 403 for a token from FLY_API_TOKEN throws JOB_MACHINES_AUTH at once: that token cannot be read again', async () => {
  const envToken = fakeToken('env');
  const s = setup({ env: { FLY_API_TOKEN: envToken } });
  refuseTokens(s, 403).add(`Bearer ${envToken}`);
  const error = await s.jobs.api('GET', '/machines/m1').then(() => null, caught => caught);
  assert.equal(error?.code, 'JOB_MACHINES_AUTH');
  assert.equal(error.status, 403);
  assert.match(error.message, /FLY_API_TOKEN/);
  assert.equal(error.message.includes(envToken), false);
  assert.equal(tokenReads(s), 1);
  assert.equal(s.flyctl.calls.length, 0);
  assert.equal(s.fly.calls.length, 1, 'no second try with the same token');
  await assert.rejects(s.jobs.list(), { code: 'JOB_MACHINES_AUTH' });
  assert.equal(tokenReads(s), 1);
});

test('a request sent with a token already replaced after a 403 retries with the new token, without a new read', async () => {
  const [tokenA, tokenB] = [fakeToken('a'), fakeToken('b')];
  const s = setup({ flyctl: fakeFlyctl({ tokens: [tokenA, tokenB] }) });
  await s.jobs.list();
  assert.equal(tokenReads(s), 1);
  let refusedOnce = false, openGate;
  const gate = new Promise(resolve => { openGate = resolve; });
  // Code that never sends the new token must fail this test, not hang it.
  const stuck = setTimeout(() => openGate(), 2000);
  gate.then(() => clearTimeout(stuck));
  s.fly.hooks.push(async call => {
    if (call.headers.Authorization === `Bearer ${tokenB}`) { openGate(); return undefined; }
    if (call.headers.Authorization !== `Bearer ${tokenA}`) return undefined;
    // The first refusal comes at once; the second only after a request with the new token went out.
    if (refusedOnce) await gate;
    refusedOnce = true;
    return s.fly.reply(403, { error: 'token refused' });
  });
  const [machines, volumes] = await Promise.all([s.jobs.api('GET', '/machines'), s.jobs.api('GET', '/volumes')]);
  assert.deepEqual([machines.status, volumes.status], [200, 200]);
  assert.equal(tokenReads(s), 2);
  assert.equal(s.fly.calls.filter(c => c.headers.Authorization === `Bearer ${tokenB}`).length, 2);
});

test('other refusals (400, 404, 409, 412, 422) keep their meaning and never read the token again', async () => {
  const s = setup();
  const statuses = [400, 404, 409, 412, 422];
  s.fly.hooks.push(async call => {
    const match = /\/machines\/answer-(\d+)$/.exec(call.path);
    return match ? s.fly.reply(Number(match[1]), { error: 'no' }) : undefined;
  });
  for (const status of statuses) assert.equal((await s.jobs.api('GET', `/machines/answer-${status}`)).status, status);
  assert.equal(await s.jobs.get('answer-404'), null);
  await assert.rejects(s.jobs.get('answer-422'), { code: 'JOB_MACHINES_UNREACHABLE' });
  assert.equal(tokenReads(s), 1);
  assert.equal(s.fly.calls.length, statuses.length + 2);
});

test('ensureApp creates the app with flyctl only when Fly does not know it', async () => {
  const s = setup();
  assert.deepEqual(await s.jobs.ensureApp(), { app: APP, created: false });
  assert.equal(s.flyctl.calls.filter(c => c.args[0] === 'apps').length, 0);
  s.fly.setAppExists(false);
  assert.deepEqual(await s.jobs.ensureApp(), { app: APP, created: true });
  assert.deepEqual(s.flyctl.calls.at(-1).args, ['apps', 'create', APP, '--org', 'personal']);
  assert.deepEqual(intents(s.journal(), 'app.create'), ['running', 'succeeded']);
});

test('create refuses unsafe env, metadata, names and regions before any provider call', async () => {
  const s = setup();
  for (const [jobId, options] of [
    ['job-a', { env: { FACTORY_EXTRA: '1' } }], ['job-a', { env: { lower: '1' } }], ['job-a', { env: { BIG: 'x'.repeat(4097) } }],
    ['job-a', { env: { NUMBER: 5 } }], ['job-a', { metadata: { 'factory.extra': '1' } }], ['job-a', { metadata: { Bad: '1' } }],
    ['job-a', { metadata: { role: 7 } }], ['job-a', { name: 'Bad_Name' }], ['Job_A', {}], ['job-a', { region: 'fra' }],
    ['j'.repeat(42), {}],
  ]) await assert.rejects(s.jobs.create(jobId, options), TypeError, JSON.stringify([jobId, options]));
  assert.equal(s.fly.calls.length, 0);
  await s.jobs.create('job-a', { name: 'custom-name' });
  await assert.rejects(s.jobs.create('job-b', { name: 'custom-name' }), TypeError, 'two jobs cannot share a machine name');
  // Also when both are asked for at the same time.
  const both = await Promise.allSettled([s.jobs.create('job-c', { name: 'twin-name' }), s.jobs.create('job-d', { name: 'twin-name' })]);
  assert.deepEqual(both.map(r => r.status), ['fulfilled', 'rejected']);
  assert.ok(both[1].reason instanceof TypeError);
  assert.equal([...s.fly.machines.values()].filter(m => m.name === 'twin-name').length, 1);
});

test('flyctl calls go through flujo-cloud\'s runner when a flujo-cloud path is given', async () => {
  const flujo = tempDir('factory-job-machines-flujo-');
  mkdirSync(join(flujo, 'lib'));
  writeFileSync(join(flujo, 'lib', 'process.mjs'), `
export function createFlyRunner(options) {
  return { async run(args, { input = '', timeoutMs } = {}) {
    globalThis.__jobMachinesFlujoRuns.push({ args, input, timeoutMs, binary: options.binary });
    if (args[0] === 'ssh') throw new Error('Fly ssh console failed (exit 3). Fly output is withheld to protect credentials.');
    return 'done';
  }, proxy() {} };
}
export async function unusedLoopbackPort() { return 0; }
`);
  writeFileSync(join(flujo, 'lib', 'machines.mjs'), 'export async function createMachine() {}\n');
  writeFileSync(join(flujo, 'lib', 'bridge.mjs'), 'export function buildMachineConfig() {}\n');
  writeFileSync(join(flujo, 'lib', 'images.mjs'), 'export async function resolveWorkerImage() {}\n');
  globalThis.__jobMachinesFlujoRuns = [];
  const clock = fakeClock();
  const fly = fakeFly({ clock });
  fly.setAppExists(false);
  const jobs = new FlyJobMachines({ directory: tempDir('factory-job-machines-'), plan: plan(), flujoCloudPath: flujo, flyCommand: 'flyctl-test',
    env: { FLY_API_TOKEN: fakeToken('env') }, fetchImpl: fly.fetchImpl, clock: clock.clock, sleep: clock.sleep });
  assert.deepEqual(await jobs.ensureApp(), { app: APP, created: true });
  assert.deepEqual(globalThis.__jobMachinesFlujoRuns[0].args, ['apps', 'create', APP, '--org', 'personal']);
  assert.equal(globalThis.__jobMachinesFlujoRuns[0].binary, 'flyctl-test');
  fly.setAppExists(true);
  const { machineId } = await jobs.create('job-a');
  const result = await jobs.execSsh(machineId, ['/usr/local/bin/ctl', 'status']);
  assert.equal(result.exitCode, 3);
  delete globalThis.__jobMachinesFlujoRuns;
});

test('factory --help shows the job machine line after the model router line, and the command is reachable', () => {
  const help = spawnSync(process.execPath, [cliPath, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  const lines = help.stdout.split('\n');
  const line = 'Disposable job machines (experimental): factory fly-jobs <ensure-app|list|sweep|stop-all|meter> --app <name> --app-pattern <regex> [options]';
  assert.ok(lines.includes(line), help.stdout);
  assert.equal(lines.indexOf(line), lines.findIndex(text => text.startsWith('Model router (experimental):')) + 1);
  const sub = spawnSync(process.execPath, [cliPath, 'fly-jobs', '--help'], { encoding: 'utf8' });
  assert.equal(sub.status, 0);
  assert.match(sub.stdout, /factory fly-jobs <ensure-app\|list\|sweep\|stop-all\|meter>/);
  // Refused before any provider call, so no network is used.
  const refused = spawnSync(process.execPath, [cliPath, 'fly-jobs', 'list', '--app', 'website-prod', '--app-pattern', PATTERN], { encoding: 'utf8', env: { ...process.env, FLY_API_TOKEN: '' } });
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /pattern/);
});

test('wait polls until the state is reached and reports a timeout or an ended machine without throwing', async () => {
  const s = setup();
  const { machineId } = await s.jobs.create('job-a');
  let reads = 0;
  s.fly.hooks.push(async call => {
    if (call.method === 'GET' && call.path.endsWith(`/machines/${machineId}`) && ++reads === 3) s.fly.machines.get(machineId).state = 'started';
  });
  const started = await s.jobs.wait(machineId);
  assert.deepEqual({ state: started.state, reached: started.reached }, { state: 'started', reached: true });
  assert.ok(started.seconds >= 4);
  const timedOut = await s.jobs.wait(machineId, 'stopped', { timeoutS: 5 });
  assert.deepEqual({ state: timedOut.state, reached: timedOut.reached }, { state: 'started', reached: false });
  s.fly.machines.delete(machineId);
  assert.equal((await s.jobs.wait(machineId, 'started')).reached, false, 'a machine that ended will never start');
  assert.equal((await s.jobs.wait(machineId, 'destroyed')).reached, true);
});

test('a list that started before a create finished never marks the new volume or machine as gone', async () => {
  const s = setup();
  let release;
  const held = new Promise(resolve => { release = resolve; });
  let holding = true;
  // The volume list is answered from the state before the create, but only after the create went through.
  s.fly.hooks.push(async (call, handle) => {
    if (holding && call.method === 'GET' && call.path.endsWith('/volumes')) { const early = await handle(call); await held; return early; }
  });
  const listing = s.jobs.list();
  const created = await s.jobs.create('job-a');
  holding = false;
  release();
  await listing;
  const lines = s.journal();
  assert.equal(lines.some(line => line.kind === 'gone'), false, JSON.stringify(lines.filter(line => line.kind === 'gone')));
  s.clock.now += 100 * 1000;
  await s.jobs.list();
  assert.equal(s.journal().some(line => line.kind === 'gone'), false, 'still there on the next list');
  s.fly.machines.delete(created.machineId);
  s.fly.volumes.delete(created.volumeId);
  await s.jobs.list();
  assert.deepEqual(s.journal().filter(line => line.kind === 'gone').map(line => line.id).sort(), [created.machineId, created.volumeId].sort());
});

test('a delete left open does not slow later creates; sweep and stop-all finish it', async () => {
  const s = setup();
  const stuck = await s.jobs.create('job-stuck');
  s.fly.machines.get(stuck.machineId).stubborn = true;
  assert.equal((await s.jobs.destroy(stuck.machineId, { timeoutS: 10 })).machineGone, false);
  const deletes = () => s.fly.calls.filter(c => c.method === 'DELETE' && c.path.endsWith(`/machines/${stuck.machineId}`)).length;
  const before = deletes();
  await s.make().create('job-next');
  assert.equal(deletes(), before, 'create does not re-run an open delete');
  s.fly.machines.get(stuck.machineId).stubborn = false;
  await s.make().sweep();
  assert.equal(s.fly.machines.has(stuck.machineId), false, 'sweep finished the open delete');
  assert.deepEqual(intents(s.journal(), 'job-stuck.destroy').slice(-1), ['succeeded']);
});

// ---- Fix-up tests (review findings) ----

const PRICES = { schema: FLY_PRICES_SCHEMA, checkedAt: '2026-01-01T00:00:00.000Z', source: 'example', cpuUsdPerSecond: { performance: 0.00001, shared: 0.000001 },
  includedMemoryMbPerCpu: { performance: 2048, shared: 256 }, memoryUsdPerGbSecond: 0.000002, volumeUsdPerGbSecond: 0.0000001, regionMarkup: { ord: 1, ams: 1.5 } };
const cliWith = (s, out = [], err = []) => args => runFlyJobsCli(args, { stdout: { write: text => out.push(text) }, stderr: { write: text => err.push(text) }, env: {},
  fetchImpl: s.fly.fetchImpl, flyRunner: s.flyctl.run, clock: s.clock.clock, sleep: s.clock.sleep });

test('a command-line sweep on a run journal leaves an unsettled create to the run, so the resumed run makes one machine', async () => {
  const s = setup();
  let lost = false;
  s.fly.hooks.push(async (call, handle) => {
    if (!lost && call.method === 'POST' && call.path.endsWith('/machines')) { lost = true; handle(call); throw new TypeError('fetch failed'); }
  });
  await assert.rejects(s.jobs.create('job-a'), { code: 'JOB_MACHINES_UNREACHABLE' });
  assert.equal(await cliWith(s)(['sweep', '--app', APP, '--app-pattern', PATTERN, '--directory', s.directory]), 0);
  assert.equal(await cliWith(s)(['sweep', '--run', 'run-1', '--app', APP, '--app-pattern', PATTERN, '--directory', s.directory]), 0);
  assert.deepEqual(intents(s.journal(), 'job-a.machine'), ['running', 'unknown'], 'only the run itself settles its creates');
  const [existing] = s.fly.machines.values();
  const result = await s.make().create('job-a');
  assert.equal(result.machineId, existing.id);
  assert.equal([...s.fly.machines.values()].filter(m => m.name === 'run-1-job-a').length, 1, 'no second machine for the job');
});

test('exec and execSsh hide a stdin value echoed on its own in stdout and stderr', async () => {
  const s = setup();
  const { machineId } = await s.jobs.create('job-a');
  const secret = canary();
  const stdin = `${JSON.stringify({ schema: 'example.secrets/1', key: secret })}\n`;
  const apiAnswers = [{ exit_code: 0, stdout: `using key ${secret}\n`, stderr: '' }, { exit_code: 3, stdout: '', stderr: `error: key ${secret} refused` }];
  s.fly.hooks.push(async call => (call.path.endsWith('/exec') ? s.fly.reply(200, apiAnswers.shift()) : undefined));
  const sshAnswers = [{ exitCode: 0, stdout: `bad key ${secret}`, stderr: '' }, { exitCode: 3, stdout: '', stderr: `error: key ${secret} refused` }];
  s.flyctl.handlers.push(async args => (args[0] === 'ssh' && args[1] === 'console' ? sshAnswers.shift() : undefined));
  const outputs = [
    await s.jobs.exec(machineId, ['/usr/local/bin/ctl', 'launch'], { stdin }),
    await s.jobs.exec(machineId, ['/usr/local/bin/ctl', 'launch'], { stdin }),
    await s.jobs.execSsh(machineId, ['/usr/local/bin/ctl', 'launch'], { stdin }),
    await s.jobs.execSsh(machineId, ['/usr/local/bin/ctl', 'launch'], { stdin }),
  ];
  assert.deepEqual(outputs.map(o => o.exitCode), [0, 3, 0, 3]);
  for (const out of outputs) assert.equal(JSON.stringify(out).includes(secret), false, JSON.stringify(out));
  assert.match(outputs[1].stderr, /error: key \[REDACTED\] refused/);
});

test('exec reports a command ended by a signal as a failure', async () => {
  const s = setup();
  const { machineId } = await s.jobs.create('job-a');
  const answers = [{ exit_signal: 9, stdout: 'partial', stderr: '' }, { exit_code: 0, exit_signal: 0, stdout: 'fine', stderr: '' }, { exit_code: 1, exit_signal: 15, stdout: '', stderr: '' }];
  s.fly.hooks.push(async call => (call.path.endsWith('/exec') ? s.fly.reply(200, answers.shift()) : undefined));
  const killed = await s.jobs.exec(machineId, ['/usr/local/bin/ctl', 'launch']);
  assert.equal(killed.exitCode, 137);
  assert.equal(killed.signal, 9);
  const fine = await s.jobs.exec(machineId, ['/usr/local/bin/ctl', 'status']);
  assert.deepEqual(fine, { exitCode: 0, stdout: 'fine', stderr: '' });
  const both = await s.jobs.exec(machineId, ['/usr/local/bin/ctl', 'status']);
  assert.equal(both.exitCode, 1);
  assert.equal(both.signal, 15);
});

test('a list that leaves out a live machine once does not stop the meter or the sweep', async () => {
  const s = setup({ createGapMs: 0 });
  const a = await s.jobs.create('job-a');
  s.clock.now += 60 * 1000;
  let skip = 1;
  s.fly.hooks.push(async call => {
    if (skip > 0 && call.method === 'GET' && (call.path.endsWith('/machines') || call.path.endsWith('/volumes'))) {
      if (call.path.endsWith('/volumes')) skip--;
      return s.fly.reply(200, []);
    }
  });
  await s.jobs.list();
  assert.equal(s.journal().some(line => line.kind === 'gone'), false, 'a machine Fly still has is not marked gone');
  await s.jobs.list();
  s.clock.now += 3600 * 1000;
  const meter = s.jobs.meter({ prices: PRICES });
  assert.equal(meter.machines.find(m => m.id === a.machineId).seconds, 3660);
  assert.equal(meter.volumes.find(v => v.id === a.volumeId).seconds, 3660);

  // Even when a lookup also missed it, a resource seen again counts again, and its volume can still be swept.
  const t = setup({ createGapMs: 0 });
  const b = await t.jobs.create('job-b');
  t.clock.now += 60 * 1000;
  let hide = true;
  t.fly.hooks.push(async call => {
    if (!hide || call.method !== 'GET') return undefined;
    if (call.path.endsWith('/machines') || call.path.endsWith('/volumes')) return t.fly.reply(200, []);
    if (call.path.endsWith(`/machines/${b.machineId}`) || call.path.endsWith(`/volumes/${b.volumeId}`)) return t.fly.reply(404, { error: 'not found' });
  });
  await t.jobs.list();
  assert.equal(t.journal().filter(line => line.kind === 'gone').length, 2);
  hide = false;
  t.clock.now += 1000;
  await t.jobs.list();
  t.clock.now += 3600 * 1000;
  const again = t.jobs.meter({ prices: PRICES });
  assert.equal(again.machines.find(m => m.id === b.machineId).to, null);
  assert.equal(again.machines.find(m => m.id === b.machineId).seconds, 3661);
  t.fly.machines.delete(b.machineId);
  t.fly.volumes.get(b.volumeId).attached_machine_id = null;
  await t.jobs.list();
  t.clock.now += 700 * 1000;
  const swept = await t.jobs.sweep();
  assert.deepEqual(swept.volumes.map(v => v.id), [b.volumeId], 'the volume seen again is swept once it is an orphan');
});

test('meter counts every machine and volume of the app by default, labelled or not', async () => {
  const s = setup({ createGapMs: 0 });
  await s.jobs.create('job-a');
  s.fly.addMachine({ metadata: { 'factory.run': 'run-2', 'factory.job': 'x' } });
  s.fly.addMachine({});
  await s.jobs.list({ all: true });
  s.clock.now += 100 * 1000;
  assert.equal(s.jobs.meter({ prices: PRICES }).machines.length, 3);
  assert.equal(s.jobs.meter({ prices: PRICES, all: false }).machines.length, 1);
});

test('the app pattern needs its own closing $, even where the whole-name match would hide the gap', () => {
  for (const appPattern of ['^tmp-[a-z0-9-]+', '^tmp-.*|x\\$']) {
    assert.match(APP, new RegExp(`^(?:${appPattern})$`), 'the app itself matches');
    assert.throws(() => validateJobMachinePlan(plan({ appPattern })), /must end with \$/, appPattern);
  }
});

test('destroy takes the volume from the journal without a list, and falls back to the volume name', async () => {
  const s = setup();
  const a = await s.jobs.create('job-a');
  s.fly.machines.delete(a.machineId);
  s.fly.volumes.get(a.volumeId).attached_machine_id = null;
  const before = s.fly.calls.length;
  const gone = await s.jobs.destroy(a.machineId);
  assert.deepEqual({ machineGone: gone.machineGone, volumeGone: gone.volumeGone }, { machineGone: true, volumeGone: true });
  assert.equal(s.fly.calls.slice(before).some(c => c.method === 'GET' && c.path.endsWith('/volumes')), false, 'no volume list was needed');

  // A machine known only from a list, whose volume is not in its config: the volume is found by its name.
  const t = setup();
  const volume = t.fly.addVolume({ name: 'run_1_job_b' });
  const machine = t.fly.addMachine({ metadata: { 'factory.run': 'run-1', 'factory.job': 'job-b' } });
  const scope = t.make({ plan: { app: APP, appPattern: PATTERN, runId: 'run-1' }, directory: tempDir('factory-job-machines-') });
  await scope.list();
  const result = await scope.destroy(machine.id);
  assert.equal(result.volumeGone, true);
  assert.equal(t.fly.volumes.has(volume.id), false);
});

test('sweep spares a machine for 10 minutes after its deadline', async () => {
  const s = setup();
  const now = s.clock.now;
  const grace = s.fly.addMachine({ metadata: { 'factory.run': 'run-1', 'factory.job': 'late', 'factory.deadline': iso(now - 300 * 1000) } });
  const over = s.fly.addMachine({ metadata: { 'factory.run': 'run-1', 'factory.job': 'over', 'factory.deadline': iso(now - 601 * 1000) } });
  const report = await s.jobs.sweep();
  assert.deepEqual(report.machines.map(m => m.id), [over.id]);
  assert.ok(s.fly.machines.has(grace.id));
});

test('meter starts at the create request when Fly reports a later created_at', async () => {
  const s = setup({ planExtra: { volumeGb: 0 }, createGapMs: 0 });
  s.fly.hooks.push(async (call, handle) => {
    if (call.method === 'POST' && call.path.endsWith('/machines')) {
      const answer = handle(call);
      const made = JSON.parse(await answer.text());
      const m = s.fly.machines.get(made.id);
      m.created_at = iso(s.clock.now + 30 * 1000);
      return s.fly.reply(200, m);
    }
  });
  const start = s.clock.now;
  const a = await s.jobs.create('job-a');
  s.clock.now = start + 100 * 1000;
  const meter = s.jobs.meter({ prices: PRICES });
  assert.equal(meter.machines.find(m => m.id === a.machineId).seconds, 100);
});

test('stop-all --run without a journal finds the run\'s orphan volumes by name', async () => {
  const s = setup();
  const cli = cliWith(s);
  const orphan = s.fly.addVolume({ name: 'run_1_job_a' });
  const otherRun = s.fly.addVolume({ name: 'run_2_job_a' });
  const borrowed = s.fly.addVolume({ name: 'run_1_job_z' });
  s.fly.addMachine({ metadata: { 'factory.run': 'run-2', 'factory.job': 'z' }, volume: borrowed.id });
  const base = ['--app', APP, '--app-pattern', PATTERN, '--run', 'run-1'];
  assert.equal(await cli(['stop-all', '--check', ...base]), 1, 'the orphan volume counts as left');
  assert.equal(await cli(['stop-all', ...base]), 0);
  assert.equal(s.fly.volumes.has(orphan.id), false);
  assert.ok(s.fly.volumes.has(otherRun.id), 'another run\'s volume stays');
  assert.ok(s.fly.volumes.has(borrowed.id), 'a volume in use by another run\'s machine stays');
  assert.equal(await cli(['stop-all', '--check', ...base]), 0);
});

const runArgs = (s, ...args) => [...args, '--app', APP, '--app-pattern', PATTERN, '--directory', s.directory];
const until = async (check, what) => { for (let i = 0; !check(); i++) { assert.ok(i < 500, what); await new Promise(resolve => setImmediate(resolve)); } };

test('a 408 or 409 for a create is unclear: the next create finds its machine instead of making a second one', async () => {
  for (const status of [408, 409]) {
    const s = setup();
    let first = true;
    s.fly.hooks.push(async (call, handle) => {
      if (first && call.method === 'POST' && call.path.endsWith('/machines')) { first = false; handle(call); return s.fly.reply(status, { error: 'conflict' }); }
    });
    await assert.rejects(s.jobs.create('job-a'), error => error.code === 'JOB_MACHINES_UNREACHABLE' && error.definite === false && error.status === status);
    assert.deepEqual(intents(s.journal(), 'job-a.machine'), ['running', 'unknown']);
    const [made] = s.fly.machines.values();
    assert.equal((await s.jobs.create('job-a')).machineId, made.id);
    assert.equal(s.fly.machines.size, 1);
  }
  // Other refusals still mean that nothing was made.
  const s = setup();
  s.fly.hooks.push(async call => (call.method === 'POST' && call.path.endsWith('/machines') ? s.fly.reply(422, { error: 'bad guest' }) : undefined));
  await assert.rejects(s.jobs.create('job-a'), { code: 'JOB_MACHINES_REFUSED', definite: true });
});

test('a machine that ended before its unclear create was settled is metered, and its job never runs twice', async () => {
  const s = setup();
  let first = true;
  s.fly.hooks.push(async (call, handle) => {
    if (first && call.method === 'POST' && call.path.endsWith('/machines')) { first = false; handle(call); throw new TypeError('fetch failed'); }
  });
  // A machine of an earlier run with the same names is not this create's.
  const earlier = s.fly.addMachine({ name: 'run-1-job-a', metadata: { 'factory.run': 'run-1', 'factory.job': 'job-a' }, created_at: iso(START - 86400_000) });
  s.fly.end(earlier.id);
  await assert.rejects(s.jobs.create('job-a'), { code: 'JOB_MACHINES_UNREACHABLE' });
  const [made] = s.fly.machines.values();
  s.clock.now += 600_000;
  s.fly.end(made.id);          // the job is done and auto_destroy removed the machine
  s.clock.now += 3600_000;
  const result = await s.make().create('job-a');
  assert.equal(result.machineId, made.id);
  assert.equal(s.fly.posts('/machines').length, 1);
  const jobs = s.make();
  const metered = jobs.meter({ prices: PRICES }).machines;
  assert.deepEqual(metered.map(m => [m.id, Math.round(m.seconds)]), [[made.id, 600]]);
  // The job's volume is still found and deleted.
  assert.equal((await jobs.destroy(result.machineId)).volumeGone, true);
  assert.equal(s.fly.volumes.size, 0);
});

test('a journal line cut off by a crash never swallows the next entry', async () => {
  const s = setup();
  await s.jobs.create('job-a');
  const path = join(s.directory, 'job-machines.jsonl');
  writeFileSync(path, `${s.journalText()}{"schema":"factory.job-machines/1","kind":"gone","res`);
  const b = await s.make().create('job-b');
  const again = s.make();
  assert.equal(again.journal.intents.get('job-b.machine')?.state, 'succeeded');
  assert.equal(again.journal.machines.has(b.machineId), true);
  // Only the cut line itself is lost. The entry after it is the request of a paid call: without it, a crash
  // during that call would leave a machine nobody knows about.
  const lines = s.journalText().trim().split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
  assert.deepEqual(intents(lines, 'job-b.volume'), ['running', 'succeeded']);
  assert.deepEqual(intents(lines, 'job-b.machine'), ['running', 'succeeded']);
});

test('stopAll refuses the creates that wait, and deletes the machine of the one under way', async () => {
  const s = setup();
  let release, held = false;
  const gate = new Promise(resolve => { release = resolve; });
  s.fly.hooks.push(async (call, handle) => {
    if (!held && call.method === 'POST' && call.path.endsWith('/machines')) { held = true; await gate; return handle(call); }
  });
  const creates = ['a', 'b', 'c'].map(job => s.jobs.create(`job-${job}`).catch(error => error));
  await until(() => held, 'the first create reached Fly');
  // It is made only after the stop has read its first list.
  s.fly.hooks.push(async (call, handle) => { if (call.method === 'GET' && call.path.endsWith('/machines')) { const list = handle(call); release(); return list; } });
  const report = await s.jobs.stopAll();
  const [a, b, c] = await Promise.all(creates);
  assert.ok(a.machineId, 'the create under way finished');
  for (const error of [b, c]) { assert.equal(error.code, 'JOB_MACHINES_REFUSED'); assert.match(error.message, /stop-all/); }
  assert.equal(report.ok, true);
  assert.deepEqual([s.fly.machines.size, s.fly.volumes.size, s.fly.posts('/machines').length], [0, 0, 1]);
  assert.ok((await s.jobs.create('job-d')).machineId, 'a create asked for after the stop is a new decision');
});

test('stop-all and --check do not report "nothing is left" while a create of the run may still appear', async () => {
  const s = setup();
  let arrive;
  s.fly.hooks.push(async (call, handle) => {
    if (call.method === 'POST' && call.path.endsWith('/machines')) { arrive = () => handle(call); throw new TypeError('fetch failed'); }
  });
  await assert.rejects(s.jobs.create('job-a'), { code: 'JOB_MACHINES_UNREACHABLE' });
  const out = [], cli = cliWith(s, out);
  assert.equal(await cli(runArgs(s, 'stop-all')), 1);
  assert.match(out.at(-1), /^Nothing is listed\.\nstill open: the create of run-1-job-a /);
  assert.equal(await cli(runArgs(s, 'stop-all', '--check', '--json')), 1);
  assert.deepEqual(JSON.parse(out.at(-1)).result.openCreates.map(c => c.key), ['job-a.machine']);
  assert.equal(await cli(runArgs(s, 'stop-all', '--check', '--run', 'run-2')), 0, 'another run does not wait for it');
  arrive();
  assert.equal(await cli(runArgs(s, 'stop-all')), 0, 'the late machine was seen and deleted');
  assert.equal(s.fly.machines.size, 0);
  assert.equal(await cli(runArgs(s, 'stop-all', '--check')), 0);
  // One that never appears stops counting once Fly can no longer be working on it.
  await assert.rejects(s.jobs.create('job-b'), { code: 'JOB_MACHINES_UNREACHABLE' });
  assert.equal(await cli(runArgs(s, 'stop-all')), 1);
  s.clock.now += 331_000;
  assert.equal(await cli(runArgs(s, 'stop-all', '--check')), 0);
  assert.match(out.at(-1), /^Nothing is left\./);
});

test('a sweep without the run\'s journal spares a volume whose machine ended less than 10 minutes ago', async () => {
  const s = setup();
  const cli = cliWith(s), base = ['sweep', '--app', APP, '--app-pattern', PATTERN];
  const used = s.fly.addVolume({ name: 'run_1_job_a' }), orphan = s.fly.addVolume({ name: 'run_1_job_b' });
  const machine = s.fly.addMachine({ metadata: { 'factory.run': 'run-1', 'factory.job': 'job-a' }, volume: used.id });
  s.clock.now += 3600_000;
  s.fly.end(machine.id);
  s.clock.now += 60_000;
  assert.equal(await cli(base), 0);
  assert.deepEqual([...s.fly.volumes.keys()], [used.id], 'the volume never used for an hour is deleted, the other stays');
  s.clock.now += 600_000;
  assert.equal(await cli(base), 0);
  assert.equal(s.fly.volumes.size, 0);
  // When Fly does not answer that question, nothing is deleted on a guess.
  s.fly.addVolume({ name: 'run_1_job_c', created_at: iso(START) });
  s.fly.hooks.push(async call => (call.query === '?include_deleted=true' ? s.fly.reply(400, { error: 'no' }) : undefined));
  assert.equal(await cli(base), 0);
  assert.equal(s.fly.volumes.size, 1);
  assert.ok(orphan.id);
});

test('meter without --directory says that it counts only what exists now', async () => {
  const s = setup();
  const out = [], cli = cliWith(s, out);
  const prices = join(s.directory, 'prices.json');
  writeFileSync(prices, JSON.stringify(PRICES));
  const { machineId } = await s.jobs.create('job-a');
  s.clock.now += 3600_000;
  await s.jobs.destroy(machineId);
  const base = ['meter', '--app', APP, '--app-pattern', PATTERN, '--prices', prices];
  assert.equal(await cli(base), 0);
  assert.match(out.at(-1), /^0 USD .* Only what exists now is counted/);
  assert.equal(await cli([...base, '--json']), 0);
  assert.equal(JSON.parse(out.at(-1)).result.existingOnly, true);
  assert.equal(await cli([...base, '--directory', s.directory]), 0);
  assert.match(out.at(-1), /^0\.\d+ USD for 1 machine and 1 volume \(from the prices file\)\.\n$/);
});

test('WORKFLOWS.md: the Fly login paragraph says to treat JOB_MACHINES_AUTH itself as Fly unreachable, before the FLY_API_TOKEN rule', () => {
  const doc = readFileSync(fileURLToPath(new URL('../WORKFLOWS.md', import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
  const start = doc.indexOf('**The Fly login.**');
  assert.ok(start >= 0, 'the Fly login paragraph exists');
  const para = doc.slice(start, doc.indexOf('\n\n', start)).replace(/\s+/g, ' ');
  const treat = para.indexOf('Treat `JOB_MACHINES_AUTH` as "Fly cannot be reached for now", never as a sign that a machine is lost.');
  assert.ok(treat >= 0, 'the advice names JOB_MACHINES_AUTH, not a vague "that"');
  assert.equal(para.includes('Treat that as'), false);
  const envRule = para.indexOf('A token from `FLY_API_TOKEN` cannot be read again');
  assert.ok(envRule > treat, 'the FLY_API_TOKEN rule follows the general advice');
});
