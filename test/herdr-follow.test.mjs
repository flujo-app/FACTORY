import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Factory, LocalWorkers, followFleet, followWorker, fleetActivity, fleetAgentView, workerView } from '../src/public-sdk.mjs';
import { fleetObserver, tailFile } from '../src/herdr-follow.mjs';
import { openAgentPane, paneReporter, paneShell, shellCommand } from '../src/herdr-panes.mjs';
import { callLocalWorkflowTool } from '../src/workflows/local.mjs';
import { tempDir } from './support/temp-dir.mjs';

const bin = fileURLToPath(new URL('../bin/factory-herdr.mjs', import.meta.url));
const fake = fileURLToPath(new URL('./fixtures/fake-worker.mjs', import.meta.url));
const inside = { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p1', HERDR_BIN_PATH: '/opt/herdr', HERDR_SOCKET_PATH: '/run/herdr.sock' };
const option = (args, name) => args[args.indexOf(name) + 1];
const sleep = ms => new Promise(done => setTimeout(done, ms));

/**
 * A stand-in herdr server: answers the CLI calls FACTORY makes, with herdr's JSON shapes, and records them.
 * Like herdr, it keeps each tab's panes as a split tree (a split halves the pane it splits), remembers what
 * `pane run` started in a pane, and `restore()` gives every pane a fresh shell with the same id, as herdr does when
 * it restarts. Its process-info lists what real herdr 0.9.5 lists: the pane's foreground processes only (the shell
 * while it is idle, else the program it runs), and on Windows (`windows`) a single one: an agent herdr knows, such
 * as Claude Code, else the shell. `fail(args)` makes a call fail; `delayMs` slows answers.
 */
function standInHerdr({ shell = 'pwsh.exe', delayMs = 0, size = [119, 40], fail = () => false, processes, windows = false } = {}) {
  const calls = [], panes = new Set(['w1:p1']), running = new Map(), tabs = new Map(), tabOf = new Map(), labels = new Map(), shells = new Map();
  let next = 2;
  const replace = (node, target, by) => node.pane === target ? by : node.pane ? node : { ...node, first: replace(node.first, target, by), second: replace(node.second, target, by) };
  const answer = args => {
    const [noun, verb, target] = args;
    if (fail(args)) return { error: { code: 'internal', message: 'herdr is busy' }, exit: 1 };
    // Real herdr 0.9.5 answers a missing pane with code pane_not_found, and shows a renamed pane's name as `label`.
    if (noun === 'pane' && verb === 'get') return panes.has(target) ? { result: { pane: { pane_id: target, workspace_id: 'w1', ...(labels.has(target) ? { label: labels.get(target) } : {}) }, type: 'pane_info' } } : { error: { code: 'pane_not_found', message: `pane ${target} not found` }, exit: 1 };
    if (noun === 'pane' && verb === 'rename') labels.set(target, args[3]);
    if (noun === 'tab' && verb === 'create') { const id = `w1:p${next++}`; panes.add(id); tabs.set(id, { pane: id }); tabOf.set(id, id); return { result: { tab: { tab_id: `w1:t${next}` }, root_pane: { pane_id: id } } }; }
    if (noun === 'pane' && verb === 'split') {
      const id = `w1:p${next++}`, root = tabOf.get(target); panes.add(id); tabOf.set(id, root);
      if (root) tabs.set(root, replace(tabs.get(root), target, { direction: option(args, '--direction'), first: { pane: target }, second: { pane: id } }));
      return { result: { pane: { pane_id: id } } };
    }
    if (noun === 'pane' && verb === 'process-info') {
      const pane = option(args, '--pane'), command = running.get(pane), shellPid = shells.get(pane) ?? 10;
      const own = { pid: shellPid, name: shell, argv: [shell], cmdline: shell };
      // A node program shows as MainThread; claude is an agent herdr knows.
      const program = command === undefined ? null : command === 'claude' ? { pid: shellPid + 1, name: 'claude', argv: ['claude'], cmdline: 'claude' } : { pid: shellPid + 1, name: 'MainThread', argv: ['node', command], cmdline: `node ${command}` };
      const listed = processes ?? [windows ? (program?.name === 'claude' ? program : own) : program ?? own];
      return { result: { process_info: { pane_id: pane, shell_pid: shellPid, foreground_process_group_id: listed.some(item => item.pid === shellPid) ? shellPid : listed[0]?.pid ?? shellPid, foreground_processes: listed } } };
    }
    if (noun === 'pane' && verb === 'run') running.set(target, args[3]);
    return { result: { type: 'ok' } };
  };
  const spawnImpl = (command, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.kill = () => {};
    calls.push(args);
    const reply = answer(args);
    const send = () => { child.stdout.emit('data', JSON.stringify(reply)); child.emit('close', reply.exit ?? 0); };
    if (delayMs) setTimeout(send, delayMs); else setImmediate(send);
    return child;
  };
  const of = (noun, verb) => calls.filter(args => args[0] === noun && args[1] === verb);
  /** Each open pane's size in cells, from the split trees. */
  const sizes = () => {
    const found = {};
    const walk = (node, width, height) => {
      if (node.pane) { found[node.pane] = [width, height]; return; }
      const right = node.direction === 'right', first = Math.round((right ? width : height) / 2);
      walk(node.first, right ? first : width, right ? height : first);
      walk(node.second, right ? width - first : width, right ? height : height - first);
    };
    for (const root of tabs.values()) walk(root, ...size);
    return found;
  };
  // Every pane gets a fresh shell, with a new process id, and keeps its id and name.
  const restore = () => { running.clear(); for (const pane of panes) shells.set(pane, (shells.get(pane) ?? 10) + 100); };
  return { calls, panes, running, labels, spawnImpl, of, sizes, restore };
}
const collect = () => { const lines = []; return { lines, out: { write: text => { lines.push(text); } } }; };

test('herdr panes: a command is quoted for the pane\'s own shell', async () => {
  const argv = ['C:\\Program Files\\nodejs\\node.exe', 'C:\\FACTORY\\bin\\factory-herdr.mjs', 'worker', "D:\\team's board.sqlite", 'builder'];
  assert.equal(shellCommand(argv, 'pwsh.exe'), "& 'C:\\Program Files\\nodejs\\node.exe' 'C:\\FACTORY\\bin\\factory-herdr.mjs' 'worker' 'D:\\team''s board.sqlite' 'builder'");
  assert.equal(shellCommand(argv, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe').slice(0, 2), '& ');
  assert.equal(shellCommand(argv, 'cmd.exe'), '"C:\\Program Files\\nodejs\\node.exe" C:\\FACTORY\\bin\\factory-herdr.mjs worker "D:\\team\'s board.sqlite" builder');
  assert.equal(shellCommand(['/usr/bin/node', "/srv/it's.mjs"], '-zsh'), "'/usr/bin/node' '/srv/it'\\''s.mjs'");
  assert.equal(shellCommand(['/usr/bin/node'], '/usr/bin/fish'), "'/usr/bin/node'");
  // A shell herdr did not name: PowerShell on Windows, POSIX elsewhere.
  assert.equal(shellCommand(['node'], null, 'win32'), "& 'node'");
  assert.equal(shellCommand(['node'], null, 'linux'), "'node'");
  // PowerShell reads ‘ ’ ‚ ‛ as single quotes too: each one is doubled.
  assert.equal(shellCommand(['D:\\Mario’s Projekte\\team.sqlite', 'it‘s ‚x‛'], 'pwsh', 'win32'), "& 'D:\\Mario’’s Projekte\\team.sqlite' 'it‘‘s ‚‚x‛‛'");
  // cmd: its own characters are put in quotes even in a path without spaces.
  assert.deepEqual(['C:\\Temp\\R&D\\board.sqlite', 'C:\\Temp\\a^b', 'C:\\x|y', 'C:\\%TEMP%\\b', 'C:\\(1)'].map(path => shellCommand([path], 'cmd.exe')),
    ['"C:\\Temp\\R&D\\board.sqlite"', '"C:\\Temp\\a^b"', '"C:\\x|y"', '"C:\\%TEMP%\\b"', '"C:\\(1)"']);
  // Any other shell on Windows gets PowerShell's quoting, not POSIX's.
  assert.equal(shellCommand(['node', 'a b'], 'nu.exe', 'win32'), "& 'node' 'a b'");
  assert.equal(shellCommand(['node'], 'wsl.exe', 'win32'), "& 'node'");
  assert.equal(shellCommand(['node'], 'bash.exe', 'win32'), "'node'");
  // The shell is the process herdr names by shell_pid, even when another one is listed first.
  const herdr = standInHerdr({ processes: [{ pid: 4, name: 'helper.exe' }, { pid: 10, name: 'cmd.exe' }] });
  assert.equal(await paneShell(inside, 'w1:p1', { spawnImpl: herdr.spawnImpl }), 'cmd.exe');
});

test('herdr panes: one tab per group, then one split pane per agent; a live pane is kept', async () => {
  const dir = tempDir('factory-herdr-panes-');
  const layoutFile = join(dir, 'layout.json');
  const herdr = standInHerdr();
  let now = Date.now();
  const open = (agentId, env = inside) => openAgentPane({ env, layoutFile, group: 'team', groupLabel: 'FACTORY team', agentId, cwd: dir, argv: ['node', 'follow', agentId], spawnImpl: herdr.spawnImpl, clock: () => now });
  assert.equal(await open('builder'), 'w1:p2');
  const [tab] = herdr.of('tab', 'create');
  assert.deepEqual(tab.slice(0, 7), ['tab', 'create', '--workspace', 'w1', '--label', 'FACTORY team', '--no-focus']);
  assert.equal(option(tab, '--cwd'), dir);
  assert.deepEqual(herdr.of('pane', 'run')[0], ['pane', 'run', 'w1:p2', "& 'node' 'follow' 'builder'"]);
  // Each pane is named after its agent.
  assert.deepEqual(herdr.of('pane', 'rename')[0], ['pane', 'rename', 'w1:p2', 'builder']);
  assert.equal(await open('reviewer'), 'w1:p3');
  assert.equal(await open('writer'), 'w1:p4');
  // The largest pane is split along its longer side: the tab's pane to the right, then the left half down.
  assert.deepEqual(herdr.of('pane', 'split').map(args => [args[2], option(args, '--direction')]), [['w1:p2', 'right'], ['w1:p2', 'down']]);
  // Asked again while its pane lives and its follower runs: same pane, nothing started twice.
  now += 60_000;
  assert.equal(await open('builder'), 'w1:p2');
  assert.equal(herdr.of('pane', 'run').length, 3);
  // Its pane was closed: a new one, split from the group's largest living pane.
  herdr.panes.delete('w1:p2');
  assert.equal(await open('builder'), 'w1:p5');
  assert.equal(herdr.of('pane', 'split').at(-1)[2], 'w1:p3');
  const layout = JSON.parse(readFileSync(layoutFile, 'utf8'));
  assert.deepEqual(layout.groups.team.panes, ['w1:p3', 'w1:p4', 'w1:p5']);
  assert.deepEqual(layout.groups.team.shares, { 'w1:p3': { w: 0.5, h: 0.5 }, 'w1:p4': { w: 0.5, h: 0.5 }, 'w1:p5': { w: 0.5, h: 0.5 } });
  assert.equal(layout.panes.builder, 'w1:p5');
  // A list kept for another herdr session names panes of that session: it is not used.
  assert.equal(await open('reviewer', { ...inside, HERDR_SOCKET_PATH: '/run/other.sock' }), 'w1:p6');
  // Outside herdr nothing happens.
  assert.equal(await openAgentPane({ env: {}, layoutFile, group: 'team', agentId: 'x', argv: ['node'] }), null);
});

test('herdr panes: ten agents in one tab come out as an even grid, not ever smaller panes', async () => {
  const dir = tempDir('factory-herdr-grid-');
  const herdr = standInHerdr({ size: [119, 40] });
  const agents = ['lead', ...Array.from({ length: 9 }, (_, index) => `dev${index + 1}`)];
  for (const agentId of agents) assert.ok(await openAgentPane({ env: inside, layoutFile: join(dir, 'layout.json'), group: 'team', agentId, argv: ['node', 'follow', agentId], spawnImpl: herdr.spawnImpl }));
  const sizes = Object.values(herdr.sizes());
  assert.equal(sizes.length, 10);
  assert.ok(sizes.every(([width, height]) => width >= 28 && height >= 10), JSON.stringify(sizes));
  // Each pane's share of the tab is kept, and the shares fill the tab.
  const { shares } = JSON.parse(readFileSync(join(dir, 'layout.json'), 'utf8')).groups.team;
  assert.equal(Object.values(shares).reduce((sum, { w, h }) => sum + w * h, 0), 1);
});

test('herdr panes: a pane whose follower ended gets it started again; nothing is typed into a pane running something else', async () => {
  const dir = tempDir('factory-herdr-restart-');
  const herdr = standInHerdr();
  let now = Date.now();
  const open = agentId => openAgentPane({ env: inside, layoutFile: join(dir, 'layout.json'), group: 'team', agentId, argv: ['node', 'follow', agentId], spawnImpl: herdr.spawnImpl, clock: () => now, platform: 'linux' });
  assert.equal(await open('builder'), 'w1:p2');
  assert.equal(await open('reviewer'), 'w1:p3');
  // Just started: its follower may still be loading, so it is not started a second time.
  herdr.running.delete('w1:p2');
  assert.equal(await open('builder'), 'w1:p2');
  assert.equal(herdr.of('pane', 'run').length, 2);
  // Quit with q: only the shell is left, and the follower runs there again.
  now += 60_000;
  assert.equal(await open('builder'), 'w1:p2');
  assert.deepEqual(herdr.of('pane', 'run').at(-1), ['pane', 'run', 'w1:p2', "& 'node' 'follow' 'builder'"]);
  // herdr restarted and restored its panes with fresh shells: every follower runs again, in the same panes.
  herdr.restore();
  now += 60_000;
  assert.deepEqual([await open('builder'), await open('reviewer')], ['w1:p2', 'w1:p3']);
  assert.deepEqual(herdr.of('pane', 'run').slice(-2).map(args => args[2]), ['w1:p2', 'w1:p3']);
  // A pane that now runs another program (herdr lists only that program, not the shell) is not typed into, and
  // not handed out as the agent's pane.
  const runs = herdr.of('pane', 'run').length;
  herdr.running.set('w1:p2', 'claude');
  now += 60_000;
  assert.equal(await open('builder'), null);
  assert.equal(herdr.of('pane', 'run').length, runs);
  // The same id with only a shell, but no longer the name FACTORY gave it (herdr started over and the id now names
  // someone's own pane): it is not used, not split and not typed into; the agent gets a new pane of its own.
  herdr.running.delete('w1:p3');
  herdr.labels.set('w1:p3', 'notes');
  now += 60_000;
  assert.equal(await open('reviewer'), 'w1:p4');
  assert.deepEqual(herdr.of('pane', 'run').slice(runs).map(args => args[2]), ['w1:p4']);
  assert.deepEqual(herdr.of('pane', 'split').at(-1).slice(0, 3), ['pane', 'split', 'w1:p2']);
  // Every pane of the group now names someone else's: a new tab, nothing split.
  herdr.labels.set('w1:p2', 'my-server'); herdr.labels.set('w1:p4', 'scratch');
  const tabs = herdr.of('tab', 'create').length, splits = herdr.of('pane', 'split').length;
  now += 60_000;
  assert.equal(await open('writer'), 'w1:p5');
  assert.deepEqual([herdr.of('tab', 'create').length, herdr.of('pane', 'split').length], [tabs + 1, splits]);
});

test('herdr panes: a pane whose first start failed is named at once, and its follower starts there at the next open', async () => {
  for (const [platform, gapMs] of [['linux', 60_000], ['linux', 5_000], ['win32', 5_000], ['win32', 60_000]]) {
    const dir = tempDir('factory-herdr-first-run-');
    let failRun = true;
    const herdr = standInHerdr({ fail: args => args[1] === 'run' && failRun, windows: platform === 'win32' });
    let now = Date.now();
    const open = () => openAgentPane({ env: inside, layoutFile: join(dir, 'layout.json'), group: 'team', agentId: 'dev2', argv: ['node', 'follow', 'dev2'], spawnImpl: herdr.spawnImpl, clock: () => now, platform });
    assert.equal(await open(), null);
    assert.equal(herdr.labels.get('w1:p2'), 'dev2');
    // Even moments later (a fleet's next round), the follower is started: none ever ran there.
    failRun = false; now += gapMs;
    assert.equal(await open(), 'w1:p2', `${platform} after ${gapMs} ms`);
    assert.deepEqual(herdr.of('pane', 'run').at(-1), ['pane', 'run', 'w1:p2', "& 'node' 'follow' 'dev2'"]);
    assert.equal(herdr.of('pane', 'run').length, 2);
    assert.equal(herdr.of('tab', 'create').length, 1);
  }
});

test('herdr panes: on Windows, where herdr lists only the shell while the follower runs, the follower runs again only in a fresh shell', async () => {
  const dir = tempDir('factory-herdr-windows-');
  const herdr = standInHerdr({ windows: true });
  let now = Date.now();
  const open = () => openAgentPane({ env: inside, layoutFile: join(dir, 'layout.json'), group: 'team', agentId: 'dev1', argv: ['node', 'follow', 'dev1'], spawnImpl: herdr.spawnImpl, clock: () => now, platform: 'win32' });
  assert.equal(await open(), 'w1:p2');
  // The follower runs, but herdr shows only pwsh: nothing is typed.
  now += 60_000;
  assert.equal(await open(), 'w1:p2');
  // Quit with q in the same shell: herdr's answer looks the same, and someone may be using that shell now.
  herdr.running.delete('w1:p2'); now += 60_000;
  assert.equal(await open(), 'w1:p2');
  assert.equal(herdr.of('pane', 'run').length, 1);
  // herdr restarted and gave the pane a fresh shell: the follower runs there again, once.
  herdr.restore(); now += 60_000;
  assert.equal(await open(), 'w1:p2');
  assert.equal(herdr.of('pane', 'run').length, 2);
  now += 60_000;
  assert.equal(await open(), 'w1:p2');
  assert.equal(herdr.of('pane', 'run').length, 2);
  // Claude Code runs there now: herdr names it, and the pane is not handed out.
  herdr.running.set('w1:p2', 'claude'); now += 60_000;
  assert.equal(await open(), null);
  assert.equal(herdr.of('pane', 'run').length, 2);
});

test('herdr panes: a slow herdr answer keeps the group\'s panes; with none confirmed, no second tab is opened', async () => {
  const dir = tempDir('factory-herdr-slow-');
  let slow = new Set();
  const herdr = standInHerdr({ fail: args => args[0] === 'pane' && args[1] === 'get' && slow.has(args[2]) });
  let now = Date.now();
  const layoutFile = join(dir, 'layout.json');
  const open = agentId => openAgentPane({ env: inside, layoutFile, group: 'team', groupLabel: 'FACTORY team', agentId, argv: ['node', 'follow', agentId], spawnImpl: herdr.spawnImpl, clock: () => now, platform: 'linux' });
  assert.equal(await open('builder'), 'w1:p2');
  assert.equal(await open('reviewer'), 'w1:p3');
  now += 60_000;
  // herdr gives no answer for either pane: the next agent waits for a later open instead of a second tab.
  slow = new Set(['w1:p2', 'w1:p3']);
  assert.equal(await open('writer'), null);
  assert.equal(herdr.of('tab', 'create').length, 1);
  // Only one answers: it is split, and the other keeps its place and share in the group.
  slow = new Set(['w1:p2']);
  assert.equal(await open('writer'), 'w1:p4');
  assert.deepEqual(herdr.of('pane', 'split').at(-1).slice(0, 3), ['pane', 'split', 'w1:p3']);
  const { panes, shares } = JSON.parse(readFileSync(layoutFile, 'utf8')).groups.team;
  assert.deepEqual(panes, ['w1:p3', 'w1:p2', 'w1:p4']);
  assert.deepEqual(shares['w1:p2'], { w: 0.5, h: 1 });
});

test('herdr panes: agents opened at the same time share one tab, and the list keeps them all', async () => {
  const dir = tempDir('factory-herdr-race-');
  const layoutFile = join(dir, 'layout.json');
  const herdr = standInHerdr({ delayMs: 20 });
  const open = agentId => openAgentPane({ env: inside, layoutFile, group: 'team', groupLabel: 'FACTORY team', agentId, argv: ['node', 'follow', agentId], spawnImpl: herdr.spawnImpl });
  const panes = await Promise.all(['builder', 'reviewer', 'writer'].map(open));
  assert.equal(new Set(panes).size, 3);
  assert.equal(herdr.of('tab', 'create').length, 1);
  assert.equal(herdr.of('pane', 'split').length, 2);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(layoutFile, 'utf8')).panes).sort(), ['builder', 'reviewer', 'writer']);
  assert.equal(existsSync(layoutFile + '.lock'), false);
  // Another process holds the list: the open waits, and gives up after its time.
  writeFileSync(layoutFile + '.lock', JSON.stringify({ pid: process.pid, at: Date.now() }));
  assert.equal(await openAgentPane({ env: inside, layoutFile, group: 'team', agentId: 'late', argv: ['node', 'follow', 'late'], spawnImpl: herdr.spawnImpl, lockWaitMs: 300 }), null);
  // A lock left by a process that is gone does not block anyone.
  writeFileSync(layoutFile + '.lock', JSON.stringify({ pid: 2147483600, at: Date.now() }));
  assert.equal(await open('late'), 'w1:p5');
  assert.equal(existsSync(layoutFile + '.lock'), false);
});

test('herdr panes: a POSIX shell gets POSIX quoting, and herdr not answering gives no pane', async () => {
  const dir = tempDir('factory-herdr-shell-');
  const herdr = standInHerdr({ shell: 'bash' });
  await openAgentPane({ env: inside, layoutFile: join(dir, 'l.json'), group: 'm0', agentId: 'm0-a0', argv: ['/usr/bin/node', 'tail'], spawnImpl: herdr.spawnImpl, platform: 'linux' });
  assert.equal(herdr.of('pane', 'run')[0][3], "'/usr/bin/node' 'tail'");
  const silent = () => { const child = new EventEmitter(); child.stdout = new EventEmitter(); child.kill = () => {}; return child; };
  // A real silent herdr is a running process that keeps Node awake; this stand-in is not, so keep Node awake here.
  const awake = setInterval(() => {}, 1000);
  try { assert.equal(await openAgentPane({ env: inside, layoutFile: join(dir, 'm.json'), group: 'g', agentId: 'a', argv: ['node'], spawnImpl: silent, timeoutMs: 50 }), null); }
  finally { clearInterval(awake); }
});

test('herdr panes: the reporter tells herdr the agent\'s state and look, only when they change, in rising order', async () => {
  const herdr = standInHerdr();
  let now = 1000;
  const reporter = paneReporter({ env: inside, paneId: 'w1:p7', spawnImpl: herdr.spawnImpl, clock: () => now });
  await reporter.state({ state: 'working' });
  await reporter.state({ state: 'working' });
  await reporter.state({ state: 'blocked', message: 'its run failed' });
  const states = herdr.of('pane', 'report-agent');
  assert.equal(states.length, 2);
  assert.deepEqual(states[0].slice(0, 9), ['pane', 'report-agent', 'w1:p7', '--source', 'factory:follow', '--agent', 'factory', '--state', 'working']);
  assert.equal(option(states[1], '--message'), 'its run failed');
  await reporter.look({ name: 'FACTORY · builder', title: 'page: Write the page', working: 'building page', idle: 'waiting · building page', agentToken: 'builder', jobToken: 'building page' });
  const [look] = herdr.of('pane', 'report-metadata');
  assert.equal(option(look, '--display-agent'), 'FACTORY · builder');
  assert.deepEqual(look.filter((_, index) => look[index - 1] === '--state-label'), ['working=building page', 'idle=waiting · building page']);
  assert.deepEqual(look.filter((_, index) => look[index - 1] === '--token'), ['factory_agent=builder', 'factory_job=building page']);
  now = 5000;
  await reporter.release();
  assert.ok(herdr.of('pane', 'report-metadata').at(-1).includes('--clear-display-agent'));
  assert.deepEqual(herdr.of('pane', 'release-agent')[0].slice(0, 7), ['pane', 'release-agent', 'w1:p7', '--source', 'factory:follow', '--agent', 'factory']);
  const numbers = herdr.calls.map(args => Number(option(args, '--seq')));
  assert.deepEqual([...numbers].sort((a, b) => a - b), numbers);
});

test('herdr panes: a state or label herdr did not take is sent again next time', async () => {
  let refusing = true;
  const herdr = standInHerdr({ fail: args => refusing && ['report-agent', 'report-metadata'].includes(args[1]) });
  const reporter = paneReporter({ env: inside, paneId: 'w1:p7', spawnImpl: herdr.spawnImpl });
  const look = { name: 'FACTORY · b', agentToken: 'b' };
  await reporter.state({ state: 'idle' }); await reporter.look(look);
  refusing = false;
  await reporter.state({ state: 'idle' }); await reporter.look(look);
  await reporter.state({ state: 'idle' }); await reporter.look(look);
  assert.equal(herdr.of('pane', 'report-agent').length, 2);
  assert.equal(herdr.of('pane', 'report-metadata').length, 2);
});

test('herdr follow: a background worker\'s state becomes herdr\'s working, idle or needs-you', () => {
  const tasks = [{ taskId: 'page', assignee: 'builder', reviewerId: 'reviewer', status: 'running', problem: 'Write the page' }];
  assert.equal(workerView({ agentId: 'builder', state: 'running' }, tasks).state, 'working');
  assert.equal(workerView({ agentId: 'builder', state: 'running' }, tasks).look.working, 'building page');
  assert.equal(workerView({ agentId: 'builder', state: 'starting' }, tasks).look.working, 'starting');
  const waiting = workerView({ agentId: 'reviewer', state: 'waiting' }, tasks);
  assert.deepEqual([waiting.state, waiting.look.idle, waiting.look.name], ['idle', 'waiting for work', 'FACTORY · reviewer']);
  const finished = workerView({ agentId: 'builder', state: 'exited', reason: 'nothing assigned to it is left open', exitCode: 0 }, []);
  assert.deepEqual([finished.state, finished.look.idle], ['idle', 'finished · nothing assigned to it is left open']);
  assert.deepEqual([workerView({ agentId: 'b', state: 'failed', error: 'Could not start claude' }, []).state, workerView({ agentId: 'b', state: 'failed', error: 'Could not start claude' }, []).message], ['blocked', 'Could not start claude']);
  assert.equal(workerView({ agentId: 'b', state: 'lost' }, []).state, 'blocked');
  assert.equal(workerView(null, [], 'b').look.idle, 'not started yet');
  // A program that crashed or ended with an error, or turns that ran out with work still open, need you.
  const crashed = workerView({ agentId: 'b', state: 'exited', reason: 'the program ended with an error', exitCode: 1 }, []);
  assert.deepEqual([crashed.state, crashed.message], ['blocked', 'the program ended with an error (exit code 1)']);
  assert.equal(workerView({ agentId: 'b', state: 'exited', reason: 'the program ended with an error', exitCode: null }, []).state, 'blocked');
  assert.equal(workerView({ agentId: 'b', state: 'exited', reason: 'it reached its limit of 30 turns', exitCode: 0 }, []).state, 'blocked');
  // Stopped on purpose is not a failure.
  assert.deepEqual([workerView({ agentId: 'b', state: 'exited', reason: 'the program ended with an error', exitCode: 1, stoppedAt: 5 }, []).state], ['idle']);
});

test('herdr follow: a fleet agent\'s turn, failure and work become herdr\'s state and job', () => {
  const snapshot = { workflows: [{ taskId: 'docs', assignee: 'm1-a0', status: 'review', reviewerId: 'm1-a1' }],
    claims: [{ resource: 'task:bug-412', owner: 'm0-a0', status: 'running' }, { resource: 'task:old', owner: 'm0-a1', status: 'merged' }] };
  const working = fleetAgentView({ id: 'm0-a0', machine: 'm0', role: 'worker', nativeRuntime: { turnStatus: 'inProgress' } }, snapshot);
  assert.deepEqual([working.state, working.look.name, working.look.working, working.look.title], ['working', 'FACTORY · m0-a0', 'running bug-412', 'bug-412 (running)']);
  const idle = fleetAgentView({ id: 'm0-a1', machine: 'm0', role: 'worker', nativeRuntime: { turnStatus: 'completed' } }, snapshot);
  assert.deepEqual([idle.state, idle.look.idle, idle.look.title], ['idle', 'idle', 'm0 · worker']);
  assert.equal(fleetActivity({ kind: 'native.turn.started', body: {} }), 'started a turn');
  assert.equal(fleetAgentView({ id: 'm1-a1', machine: 'm1', role: 'worker', nativeRuntime: { turnStatus: 'completed' } }, snapshot).look.jobToken, 'reviewing docs');
  assert.equal(fleetAgentView({ id: 'm1-a0', machine: 'm1', role: 'orchestrator', nativeRuntime: null, status: 'pending' }, snapshot).look.idle, 'starting');
  // The board's own failure shape: { category, errorCode }.
  const failed = fleetAgentView({ id: 'm0-a0', machine: 'm0', role: 'worker', nativeRuntime: { turnStatus: 'failed', failure: { category: 'turn_failed', errorCode: 529 } } }, snapshot);
  assert.deepEqual([failed.state, failed.message], ['blocked', 'its last turn failed (error 529)']);
  // A turn the operator stopped is not a failure; one a restart cut off waits for a message.
  const stopped = fleetAgentView({ id: 'm0-a0', machine: 'm0', role: 'worker', nativeRuntime: { turnStatus: 'interrupted', failure: { category: 'turn_interrupted' }, operatorStopReceipt: { commandId: 'c1' } } }, snapshot);
  assert.deepEqual([stopped.state, stopped.look.idle], ['idle', 'stopped']);
  // The board keeps the latest stop receipt ever: a later turn of the same session that failed still needs you.
  const later = fleetAgentView({ id: 'm0-a0', machine: 'm0', role: 'worker', nativeRuntime: { turnId: 't2', turnStatus: 'failed', failure: { category: 'turn_failed' }, operatorStopReceipt: { commandId: 'c1', turnId: 't1' } } }, snapshot);
  assert.equal(later.state, 'blocked');
  assert.equal(fleetAgentView({ id: 'm0-a0', machine: 'm0', role: 'worker', nativeRuntime: { turnId: 't1', turnStatus: 'interrupted', operatorStopReceipt: { commandId: 'c1', turnId: 't1' } } }, snapshot).look.idle, 'stopped');
  const cut = fleetAgentView({ id: 'm0-a0', machine: 'm0', role: 'worker', nativeRuntime: { turnStatus: 'interrupted', failure: { category: 'turn_interrupted' } } }, snapshot);
  assert.equal(cut.state, 'blocked');
  assert.doesNotMatch(cut.message, /failed/);
  assert.equal(fleetActivity({ kind: 'native.turn.completed', body: { turn: { status: 'interrupted' } } }), 'finished its turn (interrupted)');
  assert.equal(fleetActivity({ kind: 'agent.enrolled', body: { machine: 'm0' } }), 'joined the fleet on m0');
  assert.equal(fleetActivity({ kind: 'native.item.custom', body: { text: 'hello\nthere' } }), 'item.custom: hello there');
  // Seen in a real Docker fleet: the steps read as words, the runtime's own bookkeeping stays out.
  assert.equal(fleetActivity({ kind: 'item/completed', body: { item: { type: 'agentMessage', text: 'Claimed my task.' } } }), 'said: Claimed my task.');
  assert.equal(fleetActivity({ kind: 'item/completed', body: { item: { type: 'toolCall', tool: 'mcp__factory__factory_claim', arguments: { resource: 'task:x' } } } }), 'used mcp__factory__factory_claim');
  assert.equal(fleetActivity({ kind: 'item/completed', body: { item: { type: 'commandExecution', command: 'npm test' } } }), 'ran: npm test');
  assert.equal(fleetActivity({ kind: 'item/completed', body: { item: { type: 'reasoning', text: 'hmm' } } }), null);
  for (const kind of ['thread/tokenUsage/updated', 'thread/status/changed', 'machine.health', 'turn/completed', 'item/stream/delta']) assert.equal(fleetActivity({ kind, body: { status: { type: 'idle' } } }), null, kind);
  assert.equal(fleetActivity({ kind: 'something/else', body: { status: { type: 'idle' } } }), 'something/else');
});

function team(prefix) {
  const dir = tempDir(prefix);
  const database = join(dir, 'team.sqlite');
  new Factory(database).createSwarm({ mission: 'Write a page', agents: [{ id: 'builder' }, { id: 'reviewer', role: 'verifier' }] });
  return { dir, database };
}
const assignPage = database => callLocalWorkflowTool(database, 'factory_assign', { taskId: 'page', assignee: 'builder', problem: 'Write the page', acceptance: 'It reads well',
  verificationPolicy: { mode: 'review-only', reason: 'Judgment.' } }, { actor: 'root', allowedScopes: ['development'] });

test('herdr follow: a worker\'s pane shows its steps and herdr shows its name, state and job', async () => {
  const { dir, database } = team('factory-herdr-follow-');
  await assignPage(database);
  const workers = join(dir, 'team.sqlite.workers'), log = join(workers, 'builder.log');
  mkdirSync(workers, { recursive: true });
  writeFileSync(join(workers, 'builder.json'), JSON.stringify({ agentId: 'builder', role: 'developer', provider: 'claude', cwd: dir, log, runnerPid: process.pid }));
  writeFileSync(join(workers, 'builder.state.json'), JSON.stringify({ state: 'running', runnerPid: process.pid, turns: 1 }));
  writeFileSync(log, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__factory__factory_workflow', input: { action: 'claim' } }] } }) + '\n{"type":"assist');
  const herdr = standInHerdr(), screen = collect();
  await followWorker({ database, agentId: 'builder', env: inside, out: screen.out, once: true, spawnImpl: herdr.spawnImpl });
  const text = screen.lines.join('');
  assert.match(text, /used mcp__factory__factory_workflow claim/);
  assert.match(text, /working \(a turn is running\)/);
  assert.doesNotMatch(text, /assist/, 'a half-written line waits for its end');
  const [state] = herdr.of('pane', 'report-agent');
  assert.deepEqual([state[2], option(state, '--state')], ['w1:p1', 'working']);
  const [look] = herdr.of('pane', 'report-metadata');
  assert.equal(option(look, '--display-agent'), 'FACTORY · builder');
  assert.equal(option(look, '--title'), 'page: Write the page');
  assert.ok(look.includes('working=next: page'));
});

test('herdr follow: a worker started again is read from the start of its new log, and the follower never writes to the board', async () => {
  const { dir, database } = team('factory-herdr-rerun-');
  await assignPage(database);
  const workers = join(dir, 'team.sqlite.workers'), log = join(workers, 'builder.log'), record = join(workers, 'builder.json');
  mkdirSync(workers, { recursive: true });
  const say = words => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: words }] } }) + '\n';
  writeFileSync(record, JSON.stringify({ agentId: 'builder', role: 'developer', provider: 'claude', cwd: dir, log, runnerPid: process.pid, requestedAt: 1 }));
  writeFileSync(join(workers, 'builder.state.json'), JSON.stringify({ state: 'running', runnerPid: process.pid, turns: 1 }));
  writeFileSync(log, say('First run.'));
  // Another connection keeps the board's write-ahead log, so any write by the follower would show in its size.
  const keeper = new DatabaseSync(database);
  keeper.prepare('SELECT count(*) FROM tasks').get();
  const wal = () => existsSync(database + '-wal') ? statSync(database + '-wal').size : 0;
  const before = wal();
  const screen = collect(), stop = new AbortController();
  const following = followWorker({ database, agentId: 'builder', env: {}, out: screen.out, intervalMs: 20, signal: stop.signal });
  for (let tries = 0; tries < 100 && !screen.lines.join('').includes('First run.'); tries++) await sleep(20);
  // Started again: the log is emptied and the new run writes more than the old log held, before the next look.
  writeFileSync(log, JSON.stringify({ type: 'system', subtype: 'init', tools: Array.from({ length: 60 }, (_, index) => `mcp__factory__tool_${index}`) }) + '\n' + say('Starting over.'));
  writeFileSync(record, JSON.stringify({ agentId: 'builder', role: 'developer', provider: 'claude', cwd: dir, log, runnerPid: process.pid, requestedAt: 2 }));
  for (let tries = 0; tries < 100 && !screen.lines.join('').includes('Starting over.'); tries++) await sleep(20);
  await sleep(100);
  stop.abort(); await following;
  const text = screen.lines.join('');
  assert.match(text, /said: Starting over\./);
  assert.doesNotMatch(text, /output:/, 'no broken line from the middle of the new log');
  assert.equal(wal(), before);
  keeper.close();
});

test('herdr follow: workers started from inside herdr get a pane of their own in a team tab', async () => {
  const { dir, database } = team('factory-herdr-start-');
  const herdr = standInHerdr();
  const env = { ...process.env, ...inside, CLAUDECODE: '', FAKE_WORKER_OUT: join(dir, 'started.json') };
  const workers = new LocalWorkers(database, { env, program: spec => ({ command: process.execPath, args: [fake, ...spec.args] }) });
  const started = await workers.start({ agentId: 'builder', cwd: dir, pollMs: 100, herdr: { spawnImpl: herdr.spawnImpl } });
  assert.equal(started.herdrPane, 'w1:p2');
  const [run] = herdr.of('pane', 'run');
  assert.match(run[3], /factory-herdr\.mjs' 'worker' '.*team\.sqlite' 'builder'$/);
  assert.equal(option(herdr.of('tab', 'create')[0], '--label'), 'FACTORY team');
  // The pane list lives apart from the worker records, and only worker records are workers.
  assert.equal(JSON.parse(readFileSync(join(dir, 'team.sqlite.workers', 'herdr', 'layout.json'), 'utf8')).panes.builder, 'w1:p2');
  writeFileSync(join(dir, 'team.sqlite.workers', 'herdr.json'), JSON.stringify({ groups: {}, panes: {} })); // left by release 0.15.0
  assert.deepEqual(workers.list().map(worker => worker.agentId), ['builder']);
  // Not inside herdr, or asked not to: no pane.
  const plain = new LocalWorkers(database, { env: { ...env, HERDR_ENV: '' }, program: spec => ({ command: process.execPath, args: [fake, ...spec.args] }) });
  for (let tries = 0; tries < 100 && ['starting', 'running', 'waiting'].includes(plain.get('builder')?.state); tries++) await sleep(100);
  await workers.stop('builder').catch(() => {});
  const again = await plain.start({ agentId: 'builder', cwd: dir, pollMs: 100 });
  assert.equal(again.herdrPane, undefined);
  await plain.stop('builder').catch(() => {});
});

const fleetFolder = (prefix, { agents, traces = [], status } = {}) => {
  const dir = tempDir(prefix);
  writeFileSync(join(dir, 'fleet.json'), JSON.stringify({ plan: { app: 'demo', runId: 'r1' }, ...(status ? { status } : {}) }));
  if (agents) writeFileSync(join(dir, 'observation.json'), JSON.stringify({ runId: 'r1', observation: { agents, claims: [], workflows: [] } }));
  writeFileSync(join(dir, 'traces.jsonl'), traces.map(event => JSON.stringify(event) + '\n').join(''));
  return dir;
};
const statesOf = herdr => Object.fromEntries(herdr.of('pane', 'report-agent').map(args => [args[2], option(args, '--state')]));
const labelsOf = herdr => Object.fromEntries(herdr.of('pane', 'report-metadata').map(args => [args[2], args.find(arg => String(arg).startsWith('idle='))]));

test('herdr follow: a fleet gets one pane per agent, one tab per machine, and each agent\'s activity in its pane', async () => {
  const dir = tempDir('factory-herdr-fleet-');
  writeFileSync(join(dir, 'fleet.json'), JSON.stringify({ plan: { app: 'demo', runId: 'r1' } }));
  writeFileSync(join(dir, 'observation.json'), JSON.stringify({ runId: 'r1', observation: {
    agents: [{ id: 'm0-a0', machine: 'm0', role: 'orchestrator', nativeRuntime: { turnStatus: 'inProgress' } }, { id: 'm0-a1', machine: 'm0', role: 'worker', nativeRuntime: { turnStatus: 'completed' } },
      { id: 'm1-a0', machine: 'm1', role: 'orchestrator', nativeRuntime: null, status: 'pending' }],
    claims: [{ resource: 'task:bug-412', owner: 'm0-a0', status: 'running' }], workflows: [] } }));
  writeFileSync(join(dir, 'traces.jsonl'), [{ seq: 1, source: 'm0-a0', kind: 'agent.enrolled', body: { machine: 'm0' }, observed: Date.now() },
    { seq: 2, source: 'm0-a0', kind: 'native.turn.started', body: {}, observed: Date.now() }].map(event => JSON.stringify(event)).join('\n') + '\n');
  const herdr = standInHerdr(), screen = collect();
  await followFleet({ directory: dir, env: inside, out: screen.out, once: true, spawnImpl: herdr.spawnImpl });
  assert.deepEqual(herdr.of('tab', 'create').map(args => option(args, '--label')), ['demo · m0', 'demo · m1']);
  assert.equal(herdr.of('pane', 'split').length, 1);
  assert.match(herdr.of('pane', 'run')[0][3], /factory-herdr\.mjs' 'tail' '.*m0-a0\.log'$/);
  assert.deepEqual(herdr.of('pane', 'rename').map(args => args[3]), ['m0-a0', 'm0-a1', 'm1-a0']);
  assert.deepEqual(statesOf(herdr), { 'w1:p2': 'working', 'w1:p3': 'idle', 'w1:p4': 'idle' });
  const first = readFileSync(join(dir, 'herdr', 'm0-a0.log'), 'utf8');
  assert.match(first, /joined the fleet on m0/);
  assert.match(first, /started a turn/);
  assert.match(first, /job: running bug-412/);
  // Started again: the same panes, and nothing written twice.
  const runs = herdr.of('pane', 'run').length;
  await followFleet({ directory: dir, env: inside, out: collect().out, once: true, spawnImpl: herdr.spawnImpl });
  assert.equal(herdr.of('pane', 'run').length, runs);
  assert.equal(readFileSync(join(dir, 'herdr', 'm0-a0.log'), 'utf8'), first);
  await assert.rejects(followFleet({ directory: dir, env: {}, once: true }), /inside a herdr pane/);
});

test('herdr follow: a fleet agent whose pane did not open, or activity read before the first status report, is not lost', async () => {
  const agents = [{ id: 'm0-a0', machine: 'm0', role: 'orchestrator', nativeRuntime: { turnStatus: 'completed' } }, { id: 'm0-a1', machine: 'm0', role: 'worker', nativeRuntime: { turnStatus: 'completed' } }];
  const traces = [{ seq: 1, source: 'm0-a1', kind: 'agent.enrolled', body: { machine: 'm0' } }, { seq: 2, source: 'm0-a1', kind: 'item/completed', body: { item: { type: 'commandExecution', command: 'npm test' } } }];
  // herdr refuses the split for m0-a1's pane in the first pass.
  let refusing = true;
  const dir = fleetFolder('factory-herdr-nopane-', { agents, traces });
  const herdr = standInHerdr({ fail: args => refusing && args[1] === 'split' });
  await followFleet({ directory: dir, env: inside, out: collect().out, once: true, spawnImpl: herdr.spawnImpl });
  assert.match(readFileSync(join(dir, 'herdr', 'm0-a1.log'), 'utf8'), /joined the fleet on m0[\s\S]*ran: npm test/);
  refusing = false;
  await followFleet({ directory: dir, env: inside, out: collect().out, once: true, spawnImpl: herdr.spawnImpl });
  assert.equal(herdr.of('pane', 'run').length, 2);
  // No status report yet: the activity waits for it, instead of being passed over.
  const early = fleetFolder('factory-herdr-early-', { traces });
  await followFleet({ directory: early, env: inside, out: collect().out, once: true, spawnImpl: standInHerdr().spawnImpl });
  writeFileSync(join(early, 'observation.json'), JSON.stringify({ runId: 'r1', observation: { agents, claims: [], workflows: [] } }));
  await followFleet({ directory: early, env: inside, out: collect().out, once: true, spawnImpl: standInHerdr().spawnImpl });
  assert.match(readFileSync(join(early, 'herdr', 'm0-a1.log'), 'utf8'), /ran: npm test/);
});

test('herdr follow: a fleet\'s activity is read in bounded pieces, and a record longer than a piece is passed over', async () => {
  const agents = [{ id: 'm0-a0', machine: 'm0', role: 'orchestrator', nativeRuntime: { turnStatus: 'completed' } }];
  const said = (seq, words) => ({ seq, source: 'm0-a0', kind: 'item/completed', body: { item: { type: 'agentMessage', text: words } } });
  const traces = [said(1, 'one'), said(2, 'x'.repeat(400)), said(3, 'two'), ...Array.from({ length: 20 }, (_, index) => said(4 + index, `step ${index}`))];
  const dir = fleetFolder('factory-herdr-chunks-', { agents, traces });
  await followFleet({ directory: dir, env: inside, out: collect().out, once: true, chunkBytes: 256, spawnImpl: standInHerdr().spawnImpl });
  const log = readFileSync(join(dir, 'herdr', 'm0-a0.log'), 'utf8');
  assert.deepEqual([...log.matchAll(/said: (\S+(?: \d+)?)/g)].map(match => match[1]), ['one', 'two', ...Array.from({ length: 20 }, (_, index) => `step ${index}`)]);
  // The pane's tail reads the same way.
  const screen = collect();
  await tailFile({ file: join(dir, 'traces.jsonl'), out: screen.out, once: true, chunkBytes: 256 });
  assert.equal(screen.lines.length, traces.length - 1);
});

test('herdr follow: a stopped or retired fleet, or one with no news for a while, shows its agents as idle', async () => {
  const agents = [{ id: 'm0-a0', machine: 'm0', role: 'orchestrator', nativeRuntime: { turnStatus: 'inProgress' } }];
  for (const status of ['stopped', 'retired']) {
    const dir = fleetFolder('factory-herdr-ended-', { agents, status });
    const herdr = standInHerdr();
    let asked = 0;
    await followFleet({ directory: dir, env: inside, out: collect().out, once: true, observe: async () => { asked++; }, spawnImpl: herdr.spawnImpl });
    assert.deepEqual(statesOf(herdr), { 'w1:p2': 'idle' });
    assert.equal(labelsOf(herdr)['w1:p2'], `idle=fleet ${status}`);
    assert.equal(asked, 0, 'a stopped fleet is not asked');
  }
  const dir = fleetFolder('factory-herdr-stale-', { agents });
  const old = new Date(Date.now() - 600_000);
  utimesSync(join(dir, 'observation.json'), old, old);
  const herdr = standInHerdr();
  await followFleet({ directory: dir, env: inside, out: collect().out, once: true, spawnImpl: herdr.spawnImpl });
  assert.deepEqual(statesOf(herdr), { 'w1:p2': 'idle' });
  assert.equal(labelsOf(herdr)['w1:p2'], `idle=no news since ${old.toTimeString().slice(0, 5)}`);
});

test('herdr follow: --observe catches up with a fleet whose journal was missing or incomplete when it started', async () => {
  const dir = tempDir('factory-herdr-observe-');
  const journal = () => { try { return JSON.parse(readFileSync(join(dir, 'fleet.json'), 'utf8')); } catch { return null; } };
  let made = 0;
  // Like a fleet object: it reads the journal once, when it is made, and cannot observe without a machine.
  const make = () => { made++; const state = journal(); return { state, disconnect: async () => {}, observe: async () => { if (!state?.machines?.length) throw new Error('Coordinator Machine ownership differs from the original fleet journal.'); return { agents: [] }; } }; };
  const observe = fleetObserver(make);
  await assert.rejects(observe(), /ownership differs/);
  writeFileSync(join(dir, 'fleet.json'), JSON.stringify({ plan: { app: 'demo', runId: 'r1' }, machines: [] }));
  await assert.rejects(observe(), /ownership differs/);
  writeFileSync(join(dir, 'fleet.json'), JSON.stringify({ plan: { app: 'demo', runId: 'r1' }, machines: [{ id: 'm0id' }] }));
  assert.deepEqual(await observe(), { agents: [] });
  assert.deepEqual(await observe(), { agents: [] });
  assert.equal(made, 3, 'a complete fleet object is kept');
  // A fleet object that cannot be made (a missing token) is a message, tried again next time.
  const failing = fleetObserver(() => { throw new Error('No Sprites token.'); });
  await assert.rejects(failing(), /No Sprites token/);
  await failing.disconnect();
});

test('herdr follow: the factory-herdr command explains itself and refuses to work outside herdr', () => {
  const help = spawnSync(process.execPath, [bin, '--help'], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' } });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /fleet <fleet folder>/);
  assert.match(help.stdout, /--flujo-cloud <folder>/);
  const outside = spawnSync(process.execPath, [bin, 'fleet', tempDir('factory-herdr-cli-')], { encoding: 'utf8', env: { ...process.env, HERDR_ENV: '', NODE_NO_WARNINGS: '1' } });
  assert.equal(outside.status, 1);
  assert.match(outside.stderr, /inside a herdr pane/);
  assert.equal(existsSync(join(tempDir('factory-herdr-cli2-'), 'herdr')), false);
  // A mistyped folder is refused, and nothing is made there.
  const typo = join(tempDir('factory-herdr-cli3-'), 'no-such-fleet');
  const missing = spawnSync(process.execPath, [bin, 'fleet', typo], { encoding: 'utf8', env: { ...process.env, ...inside, NODE_NO_WARNINGS: '1' } });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /no fleet folder/);
  assert.equal(existsSync(typo), false);
});

test('herdr follow: factory-herdr fleet --observe cloud takes the flujo-cloud folder from --flujo-cloud', async () => {
  const dir = fleetFolder('factory-herdr-cloud-', {});
  const flujoCloud = tempDir('factory-herdr-flujo-cloud-');
  // A herdr that answers nothing usable: this node itself, which finds no script named "pane".
  const env = { ...process.env, ...inside, HERDR_BIN_PATH: process.execPath, NODE_NO_WARNINGS: '1' };
  delete env.FACTORY_FLUJO_CLOUD_PATH;
  const child = spawn(process.execPath, [bin, 'fleet', dir, '--observe', 'cloud', '--flujo-cloud', flujoCloud, '--every', '1'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', chunk => { out += chunk; });
  child.stderr.on('data', chunk => { out += chunk; });
  try { for (let tries = 0; tries < 200 && !/could not reach the fleet/.test(out); tries++) await sleep(50); }
  finally { child.kill(); await new Promise(done => child.once('close', done)); }
  assert.match(out, /could not reach the fleet/);
  assert.doesNotMatch(out, /Select the absolute installed flujo-cloud directory/);
});

test('herdr follow: the fleet operator\'s feed shows in the fleet pane, each line once', async () => {
  const dir = fleetFolder('factory-herdr-operator-', { agents: [{ id: 'm0-a0', machine: 'm0', role: 'orchestrator', nativeRuntime: { turnStatus: 'completed' } }] });
  mkdirSync(join(dir, 'operator'));
  writeFileSync(join(dir, 'operator', 'feed.jsonl'), [{ at: '2026-12-13T10:00:00Z', type: 'operator.machine_restarted', text: 'm2 had stopped (stopped; last exit code 137); started again.' },
    { at: '2026-12-13T10:01:00Z', type: 'operator.job_done', text: 'Rollout (reasoning effort xhigh): done (3 updated, 3 confirmed, 0 stopped).' }].map(line => JSON.stringify(line) + '\n').join(''));
  const herdr = standInHerdr(), screen = collect();
  await followFleet({ directory: dir, env: inside, out: screen.out, once: true, spawnImpl: herdr.spawnImpl });
  const shown = screen.lines.filter(line => line.includes('operator: '));
  assert.equal(shown.length, 2);
  assert.match(shown[0], /operator: m2 had stopped .* started again\./);
  assert.match(shown[1], /operator: Rollout \(reasoning effort xhigh\): done/);
  const again = collect();
  await followFleet({ directory: dir, env: inside, out: again.out, once: true, spawnImpl: herdr.spawnImpl });
  assert.equal(again.lines.filter(line => line.includes('operator: ')).length, 0);
});
