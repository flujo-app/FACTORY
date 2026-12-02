import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { herdrPane } from './herdr.mjs';

/**
 * Panes of their own in herdr (https://herdr.dev) for agents that have no terminal: workers your agent starts
 * in the background, and the agents of a Docker or cloud fleet. FACTORY opens one pane per agent, runs a small
 * follower in it (so the pane shows what the agent does), and reports the agent to herdr itself, by herdr's
 * documented report-agent and report-metadata commands: herdr cannot see the agent's program in the pane.
 */
export const FOLLOW_SOURCE = 'factory:follow';
export const FOLLOW_AGENT = 'factory';

/** Runs one herdr command and reads its JSON answer. Never throws: `{ ok, result, error, code }`. */
export function herdrCall(env, args, { spawnImpl = spawn, timeoutMs = 5000 } = {}) {
  const pane = herdrPane(env);
  if (!pane) return Promise.resolve({ ok: false, error: 'not inside herdr' });
  return new Promise(done => {
    let child, out = '', finished = false;
    const finish = value => { if (!finished) { finished = true; clearTimeout(timer); done(value); } };
    try { child = spawnImpl(pane.bin, args, { env: { ...env, ...pane.environment }, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }); }
    catch (error) { done({ ok: false, error: error.message }); return; }
    const timer = setTimeout(() => { try { child.kill(); } catch {} finish({ ok: false, error: 'herdr did not answer in time' }); }, timeoutMs);
    timer.unref?.();
    child.stdout?.on('data', chunk => { out += chunk; });
    child.once('error', error => finish({ ok: false, error: error.message }));
    child.once('close', code => {
      let json = null; try { json = out.trim() ? JSON.parse(out) : null; } catch {}
      finish(code === 0 && !json?.error ? { ok: true, result: json?.result ?? json }
        : { ok: false, error: json?.error?.message ?? `herdr ended with ${code}`, code: json?.error?.code ?? null });
    });
  });
}

// Both separators, on every system, as herdr does: a pane's shell can be reported as a Windows path.
const shellName = name => String(name ?? '').split(/[\\/]/).pop().replace(/^-/, '').replace(/\.exe$/i, '').toLowerCase();
const POSIX_SHELLS = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'mksh', 'ash', 'yash']);
// Programs that may run in a pane without anything else running there: its shell, and Windows' console hosts.
const SHELLS = new Set([...POSIX_SHELLS, 'pwsh', 'powershell', 'cmd', 'nu', 'conhost', 'openconsole']);
/**
 * cmd: an argument with a space, a quote or one of cmd's own characters (& | < > ^ ( ) % !) is put in quotes, where
 * & | < > ^ ( ) are plain text. A %NAME% that names a set variable is still replaced by cmd, even inside quotes:
 * a line typed into cmd has no way to protect % fully.
 */
const quoteWindows = value => {
  if (value && !/[\s"&|<>^()%!]/.test(value)) return value;
  let quoted = '"', slashes = 0;
  for (const ch of value) {
    if (ch === '\\') { slashes++; continue; }
    quoted += '\\'.repeat(ch === '"' ? slashes * 2 + 1 : slashes) + ch; slashes = 0;
  }
  return quoted + '\\'.repeat(slashes * 2) + '"';
};

/**
 * The command line that runs `argv` in a pane's shell, quoted for that shell: PowerShell (herdr's default on Windows),
 * cmd, or a POSIX-style shell (bash, zsh, fish, sh and the like). Any other or unknown shell gets PowerShell on Windows
 * and POSIX elsewhere.
 */
export function shellCommand(argv, shell, platform = process.platform) {
  const name = shellName(shell);
  if (name === 'cmd') return argv.map(arg => quoteWindows(String(arg))).join(' ');
  if (POSIX_SHELLS.has(name) || (platform !== 'win32' && name !== 'pwsh' && name !== 'powershell')) return argv.map(arg => `'${String(arg).replace(/'/g, `'\\''`)}'`).join(' ');
  // PowerShell reads the typographic quotes ‘ ’ ‚ ‛ as single quotes too: each one is doubled like '.
  return '& ' + argv.map(arg => `'${String(arg).replace(/['‘’‚‛]/g, quote => quote + quote)}'`).join(' ');
}

/** The processes herdr lists for a pane, and which of them is its shell (the one `shell_pid` names, else the first). */
function processesOf(result) {
  const processes = []; let shellPid = null;
  const walk = value => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object') {
      if (shellPid === null && Number.isSafeInteger(value.shell_pid)) shellPid = value.shell_pid;
      if (typeof value.name === 'string') processes.push(value);
      Object.values(value).forEach(walk);
    }
  };
  walk(result);
  return { processes, shell: processes.find(item => shellPid !== null && item.pid === shellPid) ?? processes[0] ?? null };
}
const words = value => Array.isArray(value) ? value.flatMap(words) : value && typeof value === 'object' ? Object.values(value).flatMap(words) : typeof value === 'string' ? [value] : [];

/** The shell running in a pane, from herdr's process information. */
export async function paneShell(env, paneId, options) {
  const info = await herdrCall(env, ['pane', 'process-info', '--pane', paneId], options);
  return info.ok ? processesOf(info.result).shell?.name ?? null : null;
}

/**
 * What runs in a pane: `following` (a process names the follower and the agent), `shell` (only its shell: the follower
 * ended, or herdr restored the pane with a fresh shell), `busy` (another program, which nothing is typed into),
 * or `unknown` (herdr gave no usable answer).
 */
async function paneUse(env, paneId, { marker, agentId }, options) {
  const info = await herdrCall(env, ['pane', 'process-info', '--pane', paneId], options);
  if (!info.ok) return { use: 'unknown' };
  const { processes, shell } = processesOf(info.result);
  if (!processes.length) return { use: 'unknown' };
  if (processes.some(item => { const text = words(item).join(' '); return text.includes(marker) && text.includes(agentId); })) return { use: 'following' };
  return { use: processes.some(item => item !== shell && !SHELLS.has(shellName(item.name))) ? 'busy' : 'shell', shell: shell?.name ?? null };
}

/** Whether a pane is still open. Only herdr saying it does not know the pane counts as gone: a slow answer does not. */
async function paneState(env, paneId, options) {
  if (!paneId) return 'gone';
  const got = await herdrCall(env, ['pane', 'get', paneId], options);
  if (got.ok) return 'alive';
  return got.code === 'pane_not_found' || /not.?found|no such pane/i.test(got.error ?? '') ? 'gone' : 'unknown';
}

const readJson = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
const writeJson = (file, value) => { mkdirSync(dirname(file), { recursive: true, mode: 0o700 }); writeFileSync(file + '.next', JSON.stringify(value, null, 1), { mode: 0o600 }); renameSync(file + '.next', file); };
const paneOf = result => result?.root_pane?.pane_id ?? result?.pane?.pane_id ?? result?.pane_id ?? null;
const sleep = ms => new Promise(done => setTimeout(done, ms));
const alive = pid => { if (!Number.isSafeInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };

// herdr's default tab is about 120 by 40 cells, and a cell is about twice as tall as it is wide.
const TAB_COLUMNS = 120, TAB_ROWS = 40;
// A follower started this recently may still be loading, so it is not taken as gone (and started a second time).
const STARTING_MS = 10_000;
// A lock older than this is left over from an opener that hung. One open normally takes seconds, but with herdr
// answering slowly every call may wait its full time limit, so this is generous; a lock whose process ended is
// taken over at once anyway.
const LOCK_STALE_MS = 600_000;

// One open at a time per layout file: inside this process by a queue, across processes by a lock file next to it.
const queues = new Map();
function oneAtATime(key, work) {
  const run = (queues.get(key) ?? Promise.resolve()).then(work);
  const settled = run.catch(() => {});
  queues.set(key, settled);
  settled.then(() => { if (queues.get(key) === settled) queues.delete(key); });
  return run;
}
async function withLock(file, waitMs, work) {
  const lock = file + '.lock', mine = { pid: process.pid, at: Date.now() };
  mkdirSync(dirname(lock), { recursive: true, mode: 0o700 });
  for (const until = Date.now() + waitMs; ;) {
    try {
      const fd = openSync(lock, 'wx', 0o600);
      try { writeFileSync(fd, JSON.stringify(mine)); } finally { closeSync(fd); }
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const held = readJson(lock);
      let age = Infinity; try { age = Date.now() - statSync(lock).mtimeMs; } catch {}
      // A lock whose process is gone, or that is very old, is left over; a lock still being written gets a few seconds.
      const stale = held ? !alive(held.pid) || Date.now() - held.at > LOCK_STALE_MS : age > 5000;
      if (stale) { try { rmSync(lock, { force: true }); } catch {} continue; }
      if (Date.now() >= until) return null;
      await sleep(100);
    }
  }
  try { return await work(); }
  finally { const held = readJson(lock); if (held?.pid === mine.pid && held.at === mine.at) try { rmSync(lock, { force: true }); } catch {} }
}

/**
 * Gives an agent a pane of its own and starts `argv` in it. Agents are grouped: one herdr tab per group
 * (for example "FACTORY team", or one per fleet machine), in the workspace of the pane this process runs in.
 * The first agent of a group gets the tab's first pane; each later one splits the group's largest pane along its
 * longer side, so the panes stay an even grid. `layoutFile` remembers the panes and each one's share of the tab:
 * an agent whose pane is open keeps it, and when only a shell runs there now, its follower is started again.
 * Opens run one at a time per layout file. Returns the pane id, or null when herdr is not reachable. Never throws.
 */
export function openAgentPane({ env = process.env, layoutFile, lockWaitMs = 180_000, ...rest }) {
  if (!herdrPane(env)) return Promise.resolve(null);
  layoutFile = resolve(layoutFile);
  return oneAtATime(layoutFile, () => withLock(layoutFile, lockWaitMs, () => openPane({ env, layoutFile, ...rest }))).catch(() => null);
}

async function openPane({ env, layoutFile, group, groupLabel, agentId, cwd, argv, platform = process.platform, clock = Date.now, ...options }) {
  const here = herdrPane(env);
  const socket = here.environment.HERDR_SOCKET_PATH;
  const saved = readJson(layoutFile);
  // Pane ids start over in every herdr session: a list from another session names panes that are not ours.
  const layout = saved && (!saved.socket || saved.socket === socket) ? saved : {};
  layout.socket = socket; layout.groups ??= {}; layout.panes ??= {}; layout.started ??= {};
  const save = () => { try { writeJson(layoutFile, layout); } catch {} };
  const marker = String(argv[1] ?? argv[0]).split(/[\\/]/).pop();
  const start = async (paneId, shell) => {
    const ran = await herdrCall(env, ['pane', 'run', paneId, shellCommand(argv, shell, platform)], options);
    if (!ran.ok) return false;
    layout.started[paneId] = clock();
    await herdrCall(env, ['pane', 'rename', paneId, agentId], options); // best effort: the pane is named after its agent
    return true;
  };

  const own = layout.panes[agentId];
  const ownState = await paneState(env, own, options);
  if (ownState !== 'gone') {
    if (ownState === 'alive' && clock() - (layout.started[own] ?? 0) > STARTING_MS) {
      const now = await paneUse(env, own, { marker, agentId }, options);
      // Typed into only when herdr still shows the name FACTORY gave the pane: after a herdr restart the same id
      // can name someone's own shell, which must never get a command typed into it.
      const named = now.use === 'shell' ? await herdrCall(env, ['pane', 'get', own], options) : null;
      if (named?.ok && named.result?.pane?.label === agentId && await start(own, now.shell)) save();
    }
    return own;
  }

  const kept = layout.groups[group] ?? {};
  const shares = kept.shares ?? {};
  const living = [];
  for (const paneId of kept.panes ?? []) if (await paneState(env, paneId, options) !== 'gone') living.push(paneId);
  const shareOf = paneId => shares[paneId] ?? { w: 1, h: 1 };
  let paneId, share;
  if (living.length) {
    // The largest pane (the oldest of equals), split along its longer side.
    const target = living.reduce((best, id) => shareOf(id).w * shareOf(id).h > shareOf(best).w * shareOf(best).h ? id : best);
    const { w, h } = shareOf(target);
    const right = w * TAB_COLUMNS >= h * TAB_ROWS * 2;
    const split = await herdrCall(env, ['pane', 'split', target, '--direction', right ? 'right' : 'down', '--no-focus', ...(cwd ? ['--cwd', cwd] : [])], options);
    paneId = split.ok ? paneOf(split.result) : null;
    if (paneId) { share = right ? { w: w / 2, h } : { w, h: h / 2 }; shares[target] = share; }
  } else {
    const current = await herdrCall(env, ['pane', 'get', here.paneId], options);
    const workspace = current.ok ? current.result?.pane?.workspace_id ?? current.result?.workspace_id : null;
    const tab = await herdrCall(env, ['tab', 'create', ...(workspace ? ['--workspace', workspace] : []), '--label', groupLabel ?? group, '--no-focus', ...(cwd ? ['--cwd', cwd] : [])], options);
    paneId = tab.ok ? paneOf(tab.result) : null;
    share = { w: 1, h: 1 };
  }
  if (!paneId) return null;
  // The pane is the agent's from now on, even if starting its follower fails: the next open starts it there.
  const panes = [...living, paneId];
  layout.groups[group] = { label: groupLabel ?? group, panes, shares: Object.fromEntries(panes.map(id => [id, id === paneId ? share : shareOf(id)])) };
  layout.panes[agentId] = paneId;
  let shell = null;
  for (let tries = 0; tries < 15 && !shell; tries++) { shell = await paneShell(env, paneId, options); if (!shell) await sleep(200); }
  const started = await start(paneId, shell);
  save();
  return started ? paneId : null;
}

/**
 * Tells herdr about one agent shown in a pane: its state (working, idle or blocked, as herdr's report-agent),
 * and how it looks (name, pane title, the text next to its state, and $factory_agent / $factory_job values).
 * Sends only changes, in rising order; a report herdr did not accept is sent again next time. `release()` hands
 * the pane back to herdr.
 */
export function paneReporter({ env = process.env, paneId, clock = Date.now, ...options }) {
  let last = 0, shownState, shownLook;
  const seq = () => String(last = Math.max(last + 1, Math.floor(clock()) * 1000));
  return {
    paneId,
    async state({ state, message }) {
      const key = JSON.stringify([state, message ?? null]);
      if (key === shownState) return;
      shownState = key;
      const sent = await herdrCall(env, ['pane', 'report-agent', paneId, '--source', FOLLOW_SOURCE, '--agent', FOLLOW_AGENT, '--state', state, ...(message ? ['--message', message] : []), '--seq', seq()], options);
      if (!sent.ok && shownState === key) shownState = undefined;
    },
    async look({ name, title, working, idle, agentToken, jobToken }) {
      const key = JSON.stringify([name, title, working, idle, agentToken, jobToken]);
      if (key === shownLook) return;
      shownLook = key;
      const text = value => String(value).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
      const sent = await herdrCall(env, ['pane', 'report-metadata', paneId, '--source', FOLLOW_SOURCE, '--display-agent', text(name),
        ...(title ? ['--title', text(title)] : ['--clear-title']),
        ...(working || idle ? [...(working ? ['--state-label', `working=${text(working)}`] : []), ...(idle ? ['--state-label', `idle=${text(idle)}`] : [])] : ['--clear-state-labels']),
        '--token', `factory_agent=${text(agentToken ?? '')}`, ...(jobToken ? ['--token', `factory_job=${text(jobToken)}`] : ['--clear-token', 'factory_job']),
        '--seq', seq()], options);
      if (!sent.ok && shownLook === key) shownLook = undefined;
    },
    async release() {
      shownState = shownLook = undefined;
      await herdrCall(env, ['pane', 'report-metadata', paneId, '--source', FOLLOW_SOURCE, '--clear-display-agent', '--clear-title', '--clear-state-labels',
        '--clear-token', 'factory_agent', '--clear-token', 'factory_job', '--seq', seq()], options);
      await herdrCall(env, ['pane', 'release-agent', paneId, '--source', FOLLOW_SOURCE, '--agent', FOLLOW_AGENT, '--seq', seq()], options);
    },
  };
}
