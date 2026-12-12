// Pool backend: Docker on plain Linux servers over SSH. This is the bare-metal (Hetzner, OVH, any
// rented box) and "any cloud VM" backend: no agent to install, only sshd and Docker on the host.
//
// Each replica is one container labelled `factory.pool=<pool>`; only those are ever touched. Each
// host has a number of slots; replicas are spread over the hosts with the most free slots. SSH
// runs with BatchMode and strict host-key checking against a known_hosts file the caller provides,
// so a pool never talks to a host whose key it has not been given.

import { spawn } from 'node:child_process';
import { checkPoolName, summarize } from '../pool.mjs';

const IMAGE = /^[A-Za-z0-9][A-Za-z0-9._/:-]{0,255}@sha256:[0-9a-f]{64}$/;
const HOST = /^[A-Za-z0-9.:_-]{1,253}$/;
const USER = /^[a-z_][a-z0-9_-]{0,31}$/;
const STATE = { running: 'ready', created: 'starting', restarting: 'starting', paused: 'stopped', exited: 'stopped', removing: 'stopped', dead: 'failed' };

/** Quotes one argument for a POSIX shell. */
export function shellQuote(value) {
  const text = String(value);
  if (/^[A-Za-z0-9_./=:@%+,-]+$/.test(text)) return text;
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

function checkHost(host) {
  if (!HOST.test(host.host ?? '')) throw new TypeError(`Bad host name: ${host.host}`);
  if (!USER.test(host.user ?? 'root')) throw new TypeError(`Bad SSH user: ${host.user}`);
  const port = host.port ?? 22;
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new TypeError('Bad SSH port.');
  const slots = host.slots ?? 1;
  if (!Number.isSafeInteger(slots) || slots < 0) throw new TypeError('slots must be a whole number of at least 0.');
  return { host: host.host, user: host.user ?? 'root', port, slots, name: host.name ?? host.host };
}

/** Runs a command on a host with the system ssh client. Returns { code, stdout, stderr }. */
export function sshRunner({ knownHostsFile, identityFile, connectTimeoutS = 15, timeoutMs = 120_000 }) {
  if (!knownHostsFile) throw new TypeError('knownHostsFile is required: hosts are checked strictly.');
  return (host, argv) => new Promise((resolve, reject) => {
    const args = [
      '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', `UserKnownHostsFile=${knownHostsFile}`,
      '-o', `ConnectTimeout=${connectTimeoutS}`, '-o', 'LogLevel=ERROR', '-p', String(host.port),
    ];
    if (identityFile) args.push('-i', identityFile, '-o', 'IdentitiesOnly=yes');
    args.push(`${host.user}@${host.host}`, '--', argv.map(shellQuote).join(' '));
    const child = spawn('ssh', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

/**
 * options: { pool, hosts: [{ host, user, port, slots, name }], image (pinned by digest),
 *            command: [], env: {}, ports: ['8000:8000'], gpus: 'all' | null, dockerArgs: [],
 *            run (exec function; default sshRunner(options.ssh)), ssh: { knownHostsFile, identityFile } }
 */
export function sshDockerBackend(options) {
  const pool = checkPoolName(options.pool);
  if (!IMAGE.test(options.image ?? '')) throw new TypeError('image must be pinned by digest (name@sha256:...).');
  const hosts = (options.hosts ?? []).map(checkHost);
  if (!hosts.length) throw new TypeError('At least one host is required.');
  const run = options.run ?? sshRunner(options.ssh ?? {});
  const label = `factory.pool=${pool}`;

  async function docker(host, argv) {
    const result = await run(host, ['docker', ...argv]);
    if (result.code !== 0) throw new Error(`docker ${argv[0]} on ${host.name} failed (${result.code}): ${String(result.stderr).trim().slice(0, 400)}`);
    return result.stdout;
  }

  async function listHost(host) {
    const out = await docker(host, ['ps', '-a', '--filter', `label=${label}`, '--format', '{{.ID}}\t{{.State}}\t{{.Names}}\t{{.CreatedAt}}']);
    return out.split('\n').filter(Boolean).map(line => {
      const [id, state, name, createdAt] = line.split('\t');
      return { id: `${host.name}/${id}`, containerId: id, name, state: STATE[state] ?? 'starting', dockerState: state, where: host.name, host, createdAt };
    });
  }

  async function listAll() { return (await Promise.all(hosts.map(listHost))).flat(); }

  function runArgs(index) {
    const argv = ['run', '-d', '--label', label, '--name', `${pool}-${Date.now().toString(36)}-${index}`, '--restart', 'unless-stopped'];
    for (const [key, value] of Object.entries(options.env ?? {})) argv.push('-e', `${key}=${value}`);
    for (const port of options.ports ?? []) argv.push('-p', port);
    if (options.gpus) argv.push('--gpus', options.gpus);
    argv.push(...(options.dockerArgs ?? []), options.image, ...(options.command ?? []));
    return argv;
  }

  return {
    kind: 'ssh-docker',
    describe: () => ({ kind: 'ssh-docker', pool, image: options.image, hosts: hosts.map(h => ({ name: h.name, slots: h.slots })) }),
    capacity: () => hosts.reduce((sum, host) => sum + host.slots, 0),

    async observe() { return summarize((await listAll()).map(({ host, ...replica }) => replica)); },

    async scaleTo(n) {
      if (!Number.isSafeInteger(n) || n < 0) throw new TypeError('scaleTo needs a whole number of at least 0.');
      const all = await listAll();
      const live = all.filter(r => r.state === 'ready' || r.state === 'starting');
      const dead = all.filter(r => r.state === 'stopped' || r.state === 'failed');
      const started = [], stopped = [], removed = [];
      // Clear out stopped and failed containers first: a host's slots count only live ones.
      for (const replica of dead) { await docker(replica.host, ['rm', '-f', replica.containerId]); removed.push(replica.id); }
      if (live.length < n) {
        const used = new Map(hosts.map(host => [host.name, live.filter(r => r.where === host.name).length]));
        for (let i = live.length; i < n; i++) {
          const host = [...hosts].sort((a, b) => (b.slots - used.get(b.name)) - (a.slots - used.get(a.name)))[0];
          if (host.slots - used.get(host.name) <= 0) break; // Out of machines: the ladder adds hosts, not this call.
          const id = (await docker(host, runArgs(i))).trim().slice(0, 12);
          used.set(host.name, used.get(host.name) + 1);
          started.push(`${host.name}/${id}`);
        }
      } else if (live.length > n) {
        const extra = [...live].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))).slice(0, live.length - n);
        for (const replica of extra) { await docker(replica.host, ['rm', '-f', replica.containerId]); stopped.push(replica.id); }
      }
      const seen = summarize((await listAll()).map(({ host, ...replica }) => replica));
      return { ...seen, started, stopped, removed, short: Math.max(0, n - seen.ready - seen.starting) };
    },

    async retire() {
      const removed = [];
      for (const replica of await listAll()) { await docker(replica.host, ['rm', '-f', replica.containerId]); removed.push(replica.id); }
      return { removed };
    },
  };
}
