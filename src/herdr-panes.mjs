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

/** Runs one herdr command and reads its JSON answer. Never throws: `{ ok, result, error, code, timedOut }`. */
export function herdrCall(env, args, { spawnImpl = spawn, timeoutMs = 5000 } = {}) {
  const pane = herdrPane(env);
  if (!pane) return Promise.resolve({ ok: false, error: 'not inside herdr' });
  return new Promise(done => {
    let child, out = '', finished = false;
    const finish = value => { if (!finished) { finished = true; clearTimeout(timer); done(value); } };
    try { child = spawnImpl(pane.bin, args, { env: { ...env, ...pane.environment }, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }); }
    catch (error) { done({ ok: false, error: error.message }); return; }
    // No answer in time: herdr may still have done it (`timedOut`), unlike a call it refused.
    const timer = setTimeout(() => { try { child.kill(); } catch {} finish({ ok: false, error: 'herdr did not answer in time', timedOut: true }); }, timeoutMs);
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

/**
 * What herdr 0.9.5 lists for a pane (`pane process-info`): its shell's pid, the pane's foreground process group, and
 * the processes of that group only. While a program runs, its shell is not listed; on Windows herdr lists a single
 * process, the agent it recognises (Claude Code, Codex and the like) or else the shell.
 */
function processesOf(result) {
  const info = result?.process_info ?? result ?? {};
  const processes = (Array.isArray(info.foreground_processes) ? info.foreground_processes : []).filter(item => item && typeof item === 'object');
  const shellPid = Number.isSafeInteger(info.shell_pid) ? info.shell_pid : null;
  const group = Number.isSafeInteger(info.foreground_process_group_id) ? info.foreground_process_group_id : null;
  return { processes, shellPid, group, shell: shellPid === null ? null : processes.find(item => item.pid === shellPid) ?? null };
}
const words = value => Array.isArray(value) ? value.flatMap(words) : value && typeof value === 'object' ? Object.values(value).flatMap(words) : typeof value === 'string' ? [value] : [];

/** The shell running in a pane, from herdr's process information: only while the shell itself is in the foreground. */
export async function paneShell(env, paneId, options) {
  return (await shellOf(env, paneId, options))?.name ?? null;
}
async function shellOf(env, paneId, options) {
  const info = await herdrCall(env, ['pane', 'process-info', '--pane', paneId], options);
  const shell = info.ok ? processesOf(info.result).shell : null;
  return shell ? { name: shell.name ?? null, pid: shell.pid } : null;
}

/**
 * What runs in a pane: `following` (a process names the follower and the agent), `shell` (the shell alone is in the
 * foreground: the follower ended, or herdr restored the pane with a fresh shell), `busy` (any other program, which
 * nothing is typed into), or `unknown` (herdr gave no usable answer).
 */
async function paneUse(env, paneId, { marker, agentId }, options) {
  const info = await herdrCall(env, ['pane', 'process-info', '--pane', paneId], options);
  if (!info.ok) return { use: 'unknown' };
  const { processes, shellPid, group, shell } = processesOf(info.result);
  if (!processes.length) return { use: 'unknown' };
  if (processes.some(item => { const text = words(item).join(' '); return text.includes(marker) && text.includes(agentId); })) return { use: 'following' };
  // As herdr itself decides it: the shell is idle when the foreground group is the shell's own and only it is listed.
  const idle = shell && (group === null || group === shellPid) && processes.every(item => item.pid === shellPid);
  return idle ? { use: 'shell', shell: shell.name, shellPid } : { use: 'busy' };
}

/**
 * Whether a pane is still open, and the name herdr shows for it. Only herdr saying it does not know the pane counts
 * as gone: a slow answer is `unknown`.
 */
async function paneInfo(env, paneId, options) {
  if (!paneId) return { state: 'gone' };
  const got = await herdrCall(env, ['pane', 'get', paneId], options);
  if (got.ok) return { state: 'alive', label: got.result?.pane?.label ?? null };
  return { state: got.code === 'pane_not_found' || /not.?found|no such pane/i.test(got.error ?? '') ? 'gone' : 'unknown' };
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
 * longer side, so the panes stay an even grid. Each pane is named after its agent, and `layoutFile` remembers the
 * panes and each one's share of the tab. An agent keeps its pane while herdr shows it under the agent's name; when only
 * a shell runs there now, its follower is started again (on Windows, where herdr cannot tell the follower from the
 * shell, only in a shell it never ran in: after a failed first start or a herdr restart). A pane where another program
 * runs is never typed into. Opens run one at a time per layout file. Returns the pane id, or null when herdr is not
 * reachable or slow, or the agent's pane runs another program. Never throws.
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
  layout.socket = socket; layout.groups ??= {}; layout.panes ??= {}; layout.opened ??= {}; layout.started ??= {}; layout.shells ??= {};
  const save = () => { try { writeJson(layoutFile, layout); } catch {} };
  const marker = String(argv[1] ?? argv[0]).split(/[\\/]/).pop();
  const recent = time => clock() - (time ?? -Infinity) <= STARTING_MS;
  /**
   * A pane is an agent's only while herdr shows it under the agent's name, or FACTORY opened it moments ago. After a
   * herdr restart the same id can name someone's own pane: that is never used, split or typed into.
   */
  const ours = (paneId, info, owner) => info.state === 'alive' && (info.label === owner || recent(layout.opened[paneId]));
  // `started` records a follower typed into the pane (or a start herdr did not answer, which may have gone through),
  // and `shells` the shell it surely went into: none for an unanswered start, so on Windows it is typed once more (a
  // running follower ignores typed lines).
  const start = async (paneId, shell) => {
    const ran = await herdrCall(env, ['pane', 'run', paneId, shellCommand(argv, shell?.name ?? null, platform)], options);
    if (ran.ok || ran.timedOut) { layout.started[paneId] = clock(); layout.shells[paneId] = ran.ok ? shell?.pid ?? null : null; }
    return ran.ok;
  };

  const own = layout.panes[agentId];
  const ownInfo = await paneInfo(env, own, options);
  if (ownInfo.state === 'unknown') return null; // herdr is slow: the next open looks again
  if (ours(own, ownInfo, agentId)) {
    if (recent(layout.started[own])) return own; // its follower may still be loading
    const now = await paneUse(env, own, { marker, agentId }, options);
    if (now.use === 'following') return own;
    if (now.use === 'unknown') return layout.started[own] ? own : null;
    if (now.use === 'busy') return null; // another program runs there now: nothing is typed into it
    // Only the shell is in the foreground. On Windows herdr shows just that while the follower (or any program it
    // does not know) runs, so there the follower is started again only in a shell it never ran in: a pane whose
    // first start failed, or one herdr restored with a fresh shell. Elsewhere the follower ended, and runs again.
    if (platform === 'win32' && layout.started[own] && layout.shells[own] === now.shellPid) return own;
    const started = await start(own, { name: now.shell, pid: now.shellPid });
    save();
    return started ? own : null;
  }

  const kept = layout.groups[group] ?? {};
  const shares = kept.shares ?? {};
  const owners = new Map(Object.entries(layout.panes).map(([agent, paneId]) => [paneId, agent]));
  // Panes herdr did not answer for stay in the group (with their share) but are not split; with none confirmed,
  // the next open looks again rather than opening a second tab for the group.
  const living = [], pending = [];
  for (const paneId of kept.panes ?? []) {
    if (paneId === own) continue;
    const info = await paneInfo(env, paneId, options);
    if (info.state === 'unknown') pending.push(paneId);
    else if (ours(paneId, info, owners.get(paneId))) living.push(paneId);
  }
  if (!living.length && pending.length) return null;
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
  // The pane is named after its agent at once, so it stays the agent's even if starting its follower fails:
  // the next open starts it there.
  for (let tries = 0; tries < 2 && !(await herdrCall(env, ['pane', 'rename', paneId, agentId], options)).ok; tries++);
  layout.opened[paneId] = clock();
  const panes = [...living, ...pending, paneId];
  layout.groups[group] = { label: groupLabel ?? group, panes, shares: Object.fromEntries(panes.map(id => [id, id === paneId ? share : shareOf(id)])) };
  layout.panes[agentId] = paneId;
  save();
  let shell = null;
  for (let tries = 0; tries < 15 && !shell; tries++) { shell = await shellOf(env, paneId, options); if (!shell) await sleep(200); }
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
