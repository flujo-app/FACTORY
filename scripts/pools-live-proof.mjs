#!/usr/bin/env node
// Live proof of FACTORY pools on real machines, then full cleanup. Costs cents.
//
//   MODAL_PYTHON=<python with modal> node scripts/pools-live-proof.mjs [--out proof.json] [--parts modal,ssh,fly]
//
// modal (default): deploys a throwaway Modal app gs-pools-modal-<time> with a small CPU function
//   (2 requests per container, at most 3 containers). Scales its warm floor 0 -> 3 -> 0 and times
//   it, then runs the autoscaler and the slow lane as a control loop with real requests: normal and
//   heavy users arrive, the pool grows, heavy users wait behind normal users but all finish, and
//   the pool returns to zero. The app is stopped at the end.
// ssh (default): a throwaway Modal sandbox runs Docker and sshd (standing in for a rented server),
//   reached through a raw TCP tunnel with a host key generated here, so SSH checks it strictly.
//   The SSH + Docker backend scales containers 0 -> 3 -> 1 -> 4 (one short: the host has 3 slots)
//   -> 0. The sandbox and its app are removed at the end.
// fly (opt-in; needs FLY_API_TOKEN that may create apps, and FLY_ORG): app gs-pools-fly-<time>,
//   machines 0 -> 3 -> 0 -> 3 -> 0 and the same control loop; the app is deleted at the end.

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  autoscalePolicy, createSlowLane, flyMachinesBackend, modalFunctionsBackend, modalHelper, reconcile,
  sshDockerBackend, sshRunner,
} from '../src/pools/index.mjs';

const run = promisify(execFile);
const BUSYBOX = 'docker.io/library/busybox@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec'; // 1.37.0
const FLY_API = 'https://api.machines.dev/v1';
const GS = /^gs-pools-(fly|ssh|modal)-[a-z0-9]+$/;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const PYTHON = process.env.MODAL_PYTHON || 'python3';

const args = process.argv.slice(2);
const out = args.includes('--out') ? args[args.indexOf('--out') + 1] : null;
const parts = (args.includes('--parts') ? args[args.indexOf('--parts') + 1] : 'modal,ssh').split(',');
const flyToken = process.env.FLY_API_TOKEN;
const flyOrg = process.env.FLY_ORG;
if (parts.includes('fly') && (!flyToken || !flyOrg)) throw new Error('The fly part needs FLY_API_TOKEN and FLY_ORG.');
const stamp = Date.now().toString(36);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const log = (...items) => console.error(new Date().toISOString().slice(11, 19), ...items);
const seconds = since => Math.round((Date.now() - since) / 100) / 10;

async function waitFor(label, backend, test, limitS = 240) {
  const began = Date.now();
  for (;;) {
    const seen = await backend.observe();
    if (test(seen)) { log(label, `${seconds(began)}s`); return { seen, s: seconds(began) }; }
    if (Date.now() - began > limitS * 1000) throw new Error(`${label}: not reached in ${limitS}s (ready ${seen.ready})`);
    await sleep(2000);
  }
}

/**
 * The real control loop: 4 normal users with one request each and 1 heavy user with 3 requests.
 * `work(user)` does the request on the pool. Every 2 s: read the lane's demand, let the autoscaler
 * decide, apply it, and give the lane the seats that exist (or, for on-demand backends, the seats
 * planned). Ends when all requests finished and the pool is back at zero.
 */
async function controlLoop(backend, work, { seatsPerReplica = 2, burstMax = 3, limitS = 360 } = {}) {
  const lane = createSlowLane({ capacity: 0, tiers: { plus: { rank: 1, heavyAt: 100 } }, maxSlowWaitS: 180 });
  lane.charge('heavy', 1000); // this user used a lot recently
  const policy = autoscalePolicy({ seatsPerReplica, burstMax, targetFill: 1, scaleDownAfterS: 10 });
  const t0 = Date.now();
  const finished = [];
  const request = user => lane.run({ user, tier: 'plus' }, async ticket => {
    const startedS = seconds(t0);
    const result = await work(user);
    finished.push({ user, lane: ticket.lane, waitedS: Math.round(ticket.waitedMs / 100) / 10, startedS, doneS: seconds(t0), result });
    return { cost: 10 };
  });
  let all = false;
  const jobs = [...['a', 'b', 'c', 'd'].map(request), ...[1, 2, 3].map(() => request('heavy'))];
  Promise.all(jobs).then(() => { all = true; }, error => { log('a request failed', error.message); all = true; });
  const timeline = [];
  let state = {};
  while (seconds(t0) < limitS) {
    const demand = lane.demand();
    const step = await reconcile({ burst: backend, policy, demand, state, now: Date.now() });
    state = step.state;
    const ready = step.applied ? step.applied.ready : step.observed.burst.ready;
    const replicas = backend.servesOnDemand ? Math.max(ready, step.decision.burst) : ready;
    lane.setCapacity(replicas * seatsPerReplica);
    const row = { t: seconds(t0), ...demand, target: step.decision.burst, reason: step.decision.reason, ready };
    timeline.push(row);
    log('loop', JSON.stringify(row));
    if (all && ready === 0 && step.decision.burst === 0) break;
    await sleep(2000);
  }
  const normalDone = Math.max(...finished.filter(f => f.user !== 'heavy').map(f => f.doneS));
  const heavyStart = Math.min(...finished.filter(f => f.user === 'heavy').map(f => f.startedS));
  return {
    timeline, finished, allFinished: all && finished.length === jobs.length, secondsToZero: seconds(t0),
    heavyStartedAfterNormalDone: heavyStart >= normalDone - 1, lane: lane.snapshot(),
  };
}

// ---------- Modal ----------

async function modalPart() {
  const app = `gs-pools-modal-${stamp}`;
  const dir = await mkdtemp(path.join(tmpdir(), 'gs-pools-modal-'));
  const file = path.join(dir, 'gs_pools_app.py');
  await writeFile(file, [
    'import os, time', 'import modal', `app = modal.App(${JSON.stringify(app)})`,
    "@app.function(image=modal.Image.debian_slim(python_version='3.12'), cpu=0.25, memory=256, max_containers=3, scaledown_window=10, timeout=120)",
    '@modal.concurrent(max_inputs=2)',
    "def work(seconds: float = 8.0, user: str = '') -> dict:",
    '    began = time.time()', '    time.sleep(seconds)',
    "    return {'user': user, 'container': os.environ.get('MODAL_TASK_ID'), 'began': began}", '',
  ].join('\n'));
  const result = { app, steps: {} };
  const helper = modalHelper({ python: PYTHON });
  try {
    const deployed = Date.now();
    await run('modal', ['deploy', file], { cwd: dir, timeout: 300_000 });
    result.deployS = seconds(deployed);
    log('deployed', app, `${result.deployS}s`);
    const backend = modalFunctionsBackend({ pool: 'proof', app, appPattern: GS, function: 'work', helper, scaledownS: 10 });
    await backend.scaleTo(3);
    result.steps.up3 = (await waitFor('modal warm floor 0 -> 3', backend, seen => seen.ready >= 3)).s;
    await backend.scaleTo(0);
    result.steps.down0 = (await waitFor('modal warm floor 3 -> 0', backend, seen => seen.ready === 0)).s;
    result.loop = await controlLoop(backend, user => helper(['call', '--app', app, '--function', 'work', '--kwargs', JSON.stringify({ seconds: 8, user })]).then(r => r.result.container));
    result.containersUsed = [...new Set(result.loop.finished.map(f => f.result))].length;
    await backend.retire();
  } finally {
    await run('modal', ['app', 'stop', '-y', app]).catch(error => log('cleanup failed', app, error.message));
    await rm(dir, { recursive: true, force: true });
    log('stopped app', app);
  }
  return result;
}

// ---------- SSH + Docker on a throwaway host ----------

async function sshPart() {
  const app = `gs-pools-ssh-${stamp}`;
  const dir = await mkdtemp(path.join(tmpdir(), 'gs-pools-ssh-'));
  const result = { app, steps: [] };
  let sandbox = null;
  try {
    await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'gs-host', '-f', path.join(dir, 'host')]);
    await run('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'gs-client', '-f', path.join(dir, 'client')]);
    const began = Date.now();
    const started = await run(PYTHON, ['-I', path.join(HERE, 'pools-sandbox-host.py'), 'start', '--app', app,
      '--host-key', path.join(dir, 'host'), '--authorized-key', path.join(dir, 'client.pub')], { timeout: 600_000 });
    sandbox = JSON.parse(started.stdout.trim().split('\n').pop());
    result.hostUpS = seconds(began);
    log('host up', `${sandbox.host}:${sandbox.port}`, `${result.hostUpS}s`);
    const hostPub = (await readFile(path.join(dir, 'host.pub'), 'utf8')).split(' ').slice(0, 2).join(' ');
    await writeFile(path.join(dir, 'known_hosts'), `[${sandbox.host}]:${sandbox.port} ${hostPub}\n`);
    const runner = sshRunner({ knownHostsFile: path.join(dir, 'known_hosts'), identityFile: path.join(dir, 'client') });
    const host = { host: sandbox.host, port: sandbox.port, user: 'root', slots: 3, name: 'gs-host' };
    const version = await runner(host, ['docker', 'version', '--format', '{{.Server.Version}}']);
    if (version.code !== 0) throw new Error(`docker over ssh failed: ${version.stderr}`);
    result.dockerVersion = version.stdout.trim();
    // Strict host keys are the point: the same host under a key we did not generate must be refused.
    const clientPub = (await readFile(path.join(dir, 'client.pub'), 'utf8')).split(' ').slice(0, 2).join(' ');
    await writeFile(path.join(dir, 'wrong_known_hosts'), `[${sandbox.host}]:${sandbox.port} ${clientPub}\n`);
    const wrong = await sshRunner({ knownHostsFile: path.join(dir, 'wrong_known_hosts'), identityFile: path.join(dir, 'client') })(host, ['true']);
    result.wrongHostKeyRefused = wrong.code !== 0;
    const backend = sshDockerBackend({ pool: 'proof', image: BUSYBOX, hosts: [host], command: ['sleep', '86400'], dockerArgs: ['--network', 'none'], run: runner });
    for (const n of [3, 1, 4, 0]) {
      const t = Date.now();
      const step = await backend.scaleTo(n);
      result.steps.push({ to: n, seconds: seconds(t), ready: step.ready, started: step.started.length, stopped: step.stopped.length, short: step.short });
      log(`ssh scaleTo(${n})`, JSON.stringify(result.steps.at(-1)));
    }
    result.retired = await backend.retire();
  } finally {
    if (sandbox) await run(PYTHON, ['-I', path.join(HERE, 'pools-sandbox-host.py'), 'stop', '--id', sandbox.id]).catch(error => log('sandbox stop failed', error.message));
    await run('modal', ['app', 'stop', '-y', app]).catch(error => log('cleanup failed', app, error.message));
    await rm(dir, { recursive: true, force: true });
    log('removed host', app);
  }
  return result;
}

// ---------- Fly Machines ----------

async function flyApi(method, route, body, ok = [200, 201, 202, 204]) {
  const response = await fetch(`${FLY_API}${route}`, { method, headers: { Authorization: `Bearer ${flyToken}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const text = await response.text();
  if (!ok.includes(response.status)) throw new Error(`${method} ${route} -> ${response.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

async function deleteFlyApp(app) {
  if (!GS.test(app)) throw new Error(`Refusing to delete ${app}: not a proof app.`);
  const machines = await flyApi('GET', `/apps/${app}/machines`, undefined, [200, 404]);
  for (const machine of Array.isArray(machines) ? machines : []) await flyApi('DELETE', `/apps/${app}/machines/${machine.id}?force=true`, undefined, [200, 404]);
  await flyApi('DELETE', `/apps/${app}`, undefined, [200, 202, 204, 404]);
  log('deleted app', app);
}

async function flyPart() {
  const app = `gs-pools-fly-${stamp}`;
  const result = { app, steps: [] };
  const backend = flyMachinesBackend({
    pool: 'proof', app, appPattern: GS, org: flyOrg, token: flyToken, image: BUSYBOX, region: process.env.FLY_PROOF_REGION ?? 'fra',
    guest: { cpu_kind: 'shared', cpus: 1, memory_mb: 256 }, init: { cmd: ['sleep', '86400'] }, keepStopped: 3,
  });
  try {
    await backend.ensureApp();
    for (const n of [3, 0, 3, 0]) {
      const t = Date.now();
      const step = await backend.scaleTo(n);
      result.steps.push({ to: n, seconds: seconds(t), ready: step.ready, created: step.created.length, started: step.started.length, stopped: step.stopped.length });
      log(`fly scaleTo(${n})`, JSON.stringify(result.steps.at(-1)));
    }
    result.loop = await controlLoop(backend, () => sleep(8000).then(() => 'fly'));
    await backend.retire();
  } finally {
    await deleteFlyApp(app).catch(error => log('cleanup failed', app, error.message));
  }
  return result;
}

const proof = { at: new Date().toISOString(), parts };
for (const part of parts) {
  try {
    proof[part] = await { modal: modalPart, ssh: sshPart, fly: flyPart }[part]();
  } catch (error) {
    proof[part] = { error: error.message };
    log(part, 'failed:', error.message);
  }
}
const text = JSON.stringify(proof, null, 2);
if (out) await writeFile(out, text);
console.log(text);
