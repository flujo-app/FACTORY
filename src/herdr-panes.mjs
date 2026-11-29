import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { herdrPane } from './herdr.mjs';

/**
 * Panes of their own in herdr (https://herdr.dev) for agents that have no terminal: workers your agent starts
 * in the background, and the agents of a Docker or cloud fleet. FACTORY opens one pane per agent, runs a small
 * follower in it (so the pane shows what the agent does), and reports the agent to herdr itself, by herdr's
 * documented report-agent and report-metadata commands: herdr cannot see the agent's program in the pane.
 */
export const FOLLOW_SOURCE = 'factory:follow';
export const FOLLOW_AGENT = 'factory';

/** Runs one herdr command and reads its JSON answer. Never throws: `{ ok, result, error }`. */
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
      finish(code === 0 && !json?.error ? { ok: true, result: json?.result ?? json } : { ok: false, error: json?.error?.message ?? `herdr ended with ${code}` });
    });
  });
}

// Both separators, on every system, as herdr does: a pane's shell can be reported as a Windows path.
const shellName = name => String(name ?? '').split(/[\\/]/).pop().replace(/^-/, '').replace(/\.exe$/i, '').toLowerCase();
const quoteWindows = value => {
  if (value && !/[\s"]/.test(value)) return value;
  let quoted = '"', slashes = 0;
  for (const ch of value) {
    if (ch === '\\') { slashes++; continue; }
    quoted += '\\'.repeat(ch === '"' ? slashes * 2 + 1 : slashes) + ch; slashes = 0;
  }
  return quoted + '\\'.repeat(slashes * 2) + '"';
};

/**
 * The command line that runs `argv` in a pane's shell, quoted for that shell: PowerShell (herdr's default on Windows),
 * cmd, or a POSIX-style shell (bash, zsh, fish, sh). An unknown shell gets PowerShell on Windows and POSIX elsewhere.
 */
export function shellCommand(argv, shell, platform = process.platform) {
  const name = shellName(shell) || (platform === 'win32' ? 'pwsh' : 'sh');
  if (name === 'pwsh' || name === 'powershell') return '& ' + argv.map(arg => `'${String(arg).replace(/'/g, "''")}'`).join(' ');
  if (name === 'cmd') return argv.map(arg => quoteWindows(String(arg))).join(' ');
  return argv.map(arg => `'${String(arg).replace(/'/g, `'\\''`)}'`).join(' ');
}

/** The shell running in a pane, from herdr's process information (the first process it lists). */
export async function paneShell(env, paneId, options) {
  const info = await herdrCall(env, ['pane', 'process-info', '--pane', paneId], options);
  if (!info.ok) return null;
  const found = [];
  const walk = value => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === 'object') { if (typeof value.name === 'string') found.push(value.name); Object.values(value).forEach(walk); }
  };
  walk(info.result);
  return found[0] ?? null;
}

const readJson = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
const writeJson = (file, value) => { mkdirSync(dirname(file), { recursive: true, mode: 0o700 }); writeFileSync(file + '.next', JSON.stringify(value, null, 1), { mode: 0o600 }); renameSync(file + '.next', file); };
const paneOf = result => result?.root_pane?.pane_id ?? result?.pane?.pane_id ?? result?.pane_id ?? null;

/**
 * Gives an agent a pane of its own and starts `argv` in it. Agents are grouped: one herdr tab per group
 * (for example "FACTORY team", or one per fleet machine), in the workspace of the pane this process runs in.
 * The first agent of a group gets the tab's first pane; later ones split the group's last pane, right then down.
 * `layoutFile` remembers the panes, so an agent that already has a live pane keeps it (and nothing is started).
 * Returns the pane id, or null when herdr is not reachable. Never throws.
 */
export async function openAgentPane({ env = process.env, layoutFile, group, groupLabel, agentId, cwd, argv, platform = process.platform, ...options }) {
  const here = herdrPane(env);
  if (!here) return null;
  const layout = readJson(layoutFile) ?? { groups: {}, panes: {} };
  layout.groups ??= {}; layout.panes ??= {};
  const alive = async paneId => paneId ? (await herdrCall(env, ['pane', 'get', paneId], options)).ok : false;
  if (await alive(layout.panes[agentId])) return layout.panes[agentId];
  const members = layout.groups[group]?.panes ?? [];
  const living = [];
  for (const paneId of members) if (await alive(paneId)) living.push(paneId);
  let paneId;
  if (living.length) {
    const split = await herdrCall(env, ['pane', 'split', living.at(-1), '--direction', living.length % 2 ? 'right' : 'down', '--no-focus', ...(cwd ? ['--cwd', cwd] : [])], options);
    paneId = split.ok ? paneOf(split.result) : null;
  } else {
    const current = await herdrCall(env, ['pane', 'get', here.paneId], options);
    const workspace = current.ok ? current.result?.pane?.workspace_id ?? current.result?.workspace_id : null;
    const tab = await herdrCall(env, ['tab', 'create', ...(workspace ? ['--workspace', workspace] : []), '--label', groupLabel ?? group, '--no-focus', ...(cwd ? ['--cwd', cwd] : [])], options);
    paneId = tab.ok ? paneOf(tab.result) : null;
  }
  if (!paneId) return null;
  let shell = null;
  for (let tries = 0; tries < 15 && !shell; tries++) { shell = await paneShell(env, paneId, options); if (!shell) await new Promise(done => setTimeout(done, 200)); }
  const ran = await herdrCall(env, ['pane', 'run', paneId, shellCommand(argv, shell, platform)], options);
  if (!ran.ok) return null;
  layout.groups[group] = { label: groupLabel ?? group, panes: [...living, paneId] };
  layout.panes[agentId] = paneId;
  try { writeJson(layoutFile, layout); } catch {}
  return paneId;
}

/**
 * Tells herdr about one agent shown in a pane: its state (working, idle or blocked, as herdr's report-agent),
 * and how it looks (name, pane title, the text next to its state, and $factory_agent / $factory_job values).
 * Sends only changes, in rising order. `release()` hands the pane back to herdr.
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
      await herdrCall(env, ['pane', 'report-agent', paneId, '--source', FOLLOW_SOURCE, '--agent', FOLLOW_AGENT, '--state', state, ...(message ? ['--message', message] : []), '--seq', seq()], options);
    },
    async look({ name, title, working, idle, agentToken, jobToken }) {
      const key = JSON.stringify([name, title, working, idle, agentToken, jobToken]);
      if (key === shownLook) return;
      shownLook = key;
      const text = value => String(value).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
      await herdrCall(env, ['pane', 'report-metadata', paneId, '--source', FOLLOW_SOURCE, '--display-agent', text(name),
        ...(title ? ['--title', text(title)] : ['--clear-title']),
        ...(working || idle ? [...(working ? ['--state-label', `working=${text(working)}`] : []), ...(idle ? ['--state-label', `idle=${text(idle)}`] : [])] : ['--clear-state-labels']),
        '--token', `factory_agent=${text(agentToken ?? '')}`, ...(jobToken ? ['--token', `factory_job=${text(jobToken)}`] : ['--clear-token', 'factory_job']),
        '--seq', seq()], options);
    },
    async release() {
      shownState = shownLook = undefined;
      await herdrCall(env, ['pane', 'report-metadata', paneId, '--source', FOLLOW_SOURCE, '--clear-display-agent', '--clear-title', '--clear-state-labels',
        '--clear-token', 'factory_agent', '--clear-token', 'factory_job', '--seq', seq()], options);
      await herdrCall(env, ['pane', 'release-agent', paneId, '--source', FOLLOW_SOURCE, '--agent', FOLLOW_AGENT, '--seq', seq()], options);
    },
  };
}

