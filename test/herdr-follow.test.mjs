import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Factory, LocalWorkers, followFleet, followWorker, fleetActivity, fleetAgentView, workerView } from '../src/public-sdk.mjs';
import { openAgentPane, paneReporter, shellCommand } from '../src/herdr-panes.mjs';
import { callLocalWorkflowTool } from '../src/workflows/local.mjs';
import { tempDir } from './support/temp-dir.mjs';

const bin = fileURLToPath(new URL('../bin/factory-herdr.mjs', import.meta.url));
const fake = fileURLToPath(new URL('./fixtures/fake-worker.mjs', import.meta.url));
const inside = { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p1', HERDR_BIN_PATH: '/opt/herdr', HERDR_SOCKET_PATH: '/run/herdr.sock' };
const option = (args, name) => args[args.indexOf(name) + 1];
const sleep = ms => new Promise(done => setTimeout(done, ms));

/** A stand-in herdr server: answers the CLI calls FACTORY makes, with herdr's JSON shapes, and records them. */
function standInHerdr({ shell = 'pwsh.exe' } = {}) {
  const calls = [], panes = new Set(['w1:p1']);
  let next = 2;
  const answer = args => {
    const [noun, verb, target] = args;
    if (noun === 'pane' && verb === 'get') return panes.has(target) ? { result: { pane: { pane_id: target, workspace_id: 'w1' }, type: 'pane_info' } } : { error: { code: 'pane_not_found', message: 'no such pane' }, exit: 1 };
    if (noun === 'tab' && verb === 'create') { const id = `w1:p${next++}`; panes.add(id); return { result: { tab: { tab_id: `w1:t${next}` }, root_pane: { pane_id: id } } }; }
    if (noun === 'pane' && verb === 'split') { const id = `w1:p${next++}`; panes.add(id); return { result: { pane: { pane_id: id } } }; }
    if (noun === 'pane' && verb === 'process-info') return { result: { process_info: { shell_pid: 10, processes: [{ pid: 10, name: shell, argv: [shell] }] } } };
    return { result: { type: 'ok' } };
  };
  const spawnImpl = (command, args) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter(); child.kill = () => {};
    calls.push(args);
    const reply = answer(args);
    setImmediate(() => { child.stdout.emit('data', JSON.stringify(reply)); child.emit('close', reply.exit ?? 0); });
    return child;
  };
  const of = (noun, verb) => calls.filter(args => args[0] === noun && args[1] === verb);
  return { calls, panes, spawnImpl, of };
}
const collect = () => { const lines = []; return { lines, out: { write: text => { lines.push(text); } } }; };

test('herdr panes: a command is quoted for the pane\'s own shell', () => {
  const argv = ['C:\\Program Files\\nodejs\\node.exe', 'C:\\FACTORY\\bin\\factory-herdr.mjs', 'worker', "D:\\team's board.sqlite", 'builder'];
  assert.equal(shellCommand(argv, 'pwsh.exe'), "& 'C:\\Program Files\\nodejs\\node.exe' 'C:\\FACTORY\\bin\\factory-herdr.mjs' 'worker' 'D:\\team''s board.sqlite' 'builder'");
  assert.equal(shellCommand(argv, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe').slice(0, 2), '& ');
  assert.equal(shellCommand(argv, 'cmd.exe'), '"C:\\Program Files\\nodejs\\node.exe" C:\\FACTORY\\bin\\factory-herdr.mjs worker "D:\\team\'s board.sqlite" builder');
  assert.equal(shellCommand(['/usr/bin/node', "/srv/it's.mjs"], '-zsh'), "'/usr/bin/node' '/srv/it'\\''s.mjs'");
  assert.equal(shellCommand(['/usr/bin/node'], '/usr/bin/fish'), "'/usr/bin/node'");
  // A shell herdr did not name: PowerShell on Windows, POSIX elsewhere.
  assert.equal(shellCommand(['node'], null, 'win32'), "& 'node'");
  assert.equal(shellCommand(['node'], null, 'linux'), "'node'");
});

test('herdr panes: one tab per group, then one split pane per agent; a live pane is kept', async () => {
  const dir = tempDir('factory-herdr-panes-');
  const layoutFile = join(dir, 'layout.json');
  const herdr = standInHerdr();
  const open = agentId => openAgentPane({ env: inside, layoutFile, group: 'team', groupLabel: 'FACTORY team', agentId, cwd: dir, argv: ['node', 'follow', agentId], spawnImpl: herdr.spawnImpl });
  assert.equal(await open('builder'), 'w1:p2');
  const [tab] = herdr.of('tab', 'create');
  assert.deepEqual(tab.slice(0, 7), ['tab', 'create', '--workspace', 'w1', '--label', 'FACTORY team', '--no-focus']);
  assert.equal(option(tab, '--cwd'), dir);
  assert.deepEqual(herdr.of('pane', 'run')[0], ['pane', 'run', 'w1:p2', "& 'node' 'follow' 'builder'"]);
  assert.equal(await open('reviewer'), 'w1:p3');
  assert.equal(await open('writer'), 'w1:p4');
  assert.deepEqual(herdr.of('pane', 'split').map(args => [args[2], option(args, '--direction')]), [['w1:p2', 'right'], ['w1:p3', 'down']]);
  // Asked again while its pane lives: same pane, nothing started twice.
  assert.equal(await open('builder'), 'w1:p2');
  assert.equal(herdr.of('pane', 'run').length, 3);
  // Its pane was closed: a new one, split from the group's last living pane.
  herdr.panes.delete('w1:p2');
  assert.equal(await open('builder'), 'w1:p5');
  assert.equal(herdr.of('pane', 'split').at(-1)[2], 'w1:p4');
  const layout = JSON.parse(readFileSync(layoutFile, 'utf8'));
  assert.deepEqual(layout.groups.team.panes, ['w1:p3', 'w1:p4', 'w1:p5']);
  assert.equal(layout.panes.builder, 'w1:p5');
  // Outside herdr nothing happens.
  assert.equal(await openAgentPane({ env: {}, layoutFile, group: 'team', agentId: 'x', argv: ['node'] }), null);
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

test('herdr follow: a background worker\'s state becomes herdr\'s working, idle or needs-you', () => {
  const tasks = [{ taskId: 'page', assignee: 'builder', reviewerId: 'reviewer', status: 'running', problem: 'Write the page' }];
  assert.equal(workerView({ agentId: 'builder', state: 'running' }, tasks).state, 'working');
  assert.equal(workerView({ agentId: 'builder', state: 'running' }, tasks).look.working, 'building page');
  assert.equal(workerView({ agentId: 'builder', state: 'starting' }, tasks).look.working, 'starting');
  const waiting = workerView({ agentId: 'reviewer', state: 'waiting' }, tasks);
  assert.deepEqual([waiting.state, waiting.look.idle, waiting.look.name], ['idle', 'waiting for work', 'FACTORY · reviewer']);
  assert.equal(workerView({ agentId: 'builder', state: 'exited', reason: 'nothing assigned to it is left open' }, []).look.idle, 'finished · nothing assigned to it is left open');
  assert.deepEqual([workerView({ agentId: 'b', state: 'failed', error: 'Could not start claude' }, []).state, workerView({ agentId: 'b', state: 'failed', error: 'Could not start claude' }, []).message], ['blocked', 'Could not start claude']);
  assert.equal(workerView({ agentId: 'b', state: 'lost' }, []).state, 'blocked');
  assert.equal(workerView(null, [], 'b').look.idle, 'not started yet');
});

test('herdr follow: a fleet agent\'s turn, failure and work become herdr\'s state and job', () => {
  const snapshot = { workflows: [{ taskId: 'docs', assignee: 'm1-a0', status: 'review', reviewerId: 'm1-a1' }],
    claims: [{ resource: 'task:bug-412', owner: 'm0-a0', status: 'running' }, { resource: 'task:old', owner: 'm0-a1', status: 'merged' }] };
  const working = fleetAgentView({ id: 'm0-a0', machine: 'm0', role: 'worker', nativeRuntime: { turnStatus: 'inProgress' } }, snapshot);
  assert.deepEqual([working.state, working.look.name, working.look.working, working.look.title], ['working', 'FACTORY · m0-a0', 'running bug-412', 'bug-412 (running)']);
  const idle = fleetAgentView({ id: 'm0-a1', machine: 'm0', role: 'worker', nativeRuntime: { turnStatus: 'completed' } }, snapshot);
  assert.deepEqual([idle.state, idle.look.idle, idle.look.title], ['idle', 'idle', 'm0 · worker']);
  assert.equal(fleetAgentView({ id: 'm1-a1', machine: 'm1', role: 'worker', nativeRuntime: { turnStatus: 'completed' } }, snapshot).look.jobToken, 'reviewing docs');
  assert.equal(fleetAgentView({ id: 'm1-a0', machine: 'm1', role: 'orchestrator', nativeRuntime: null, status: 'pending' }, snapshot).look.idle, 'starting');
  const failed = fleetAgentView({ id: 'm0-a0', machine: 'm0', role: 'worker', nativeRuntime: { turnStatus: 'failed', failure: { message: 'model unreachable' } } }, snapshot);
  assert.deepEqual([failed.state, failed.message], ['blocked', 'model unreachable']);
  assert.equal(fleetActivity({ kind: 'native.turn.started', body: {} }), 'started a turn');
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

test('herdr follow: a worker\'s pane shows its steps and herdr shows its name, state and job', async () => {
  const { dir, database } = team('factory-herdr-follow-');
  await callLocalWorkflowTool(database, 'factory_assign', { taskId: 'page', assignee: 'builder', problem: 'Write the page', acceptance: 'It reads well',
    verificationPolicy: { mode: 'review-only', reason: 'Judgment.' } }, { actor: 'root', allowedScopes: ['development'] });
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
  assert.equal(JSON.parse(readFileSync(join(dir, 'team.sqlite.workers', 'herdr.json'), 'utf8')).panes.builder, 'w1:p2');
  // Not inside herdr, or asked not to: no pane.
  const plain = new LocalWorkers(database, { env: { ...env, HERDR_ENV: '' }, program: spec => ({ command: process.execPath, args: [fake, ...spec.args] }) });
  for (let tries = 0; tries < 100 && ['starting', 'running', 'waiting'].includes(plain.get('builder')?.state); tries++) await sleep(100);
  await workers.stop('builder').catch(() => {});
  const again = await plain.start({ agentId: 'builder', cwd: dir, pollMs: 100 });
  assert.equal(again.herdrPane, undefined);
  await plain.stop('builder').catch(() => {});
});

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
  const states = Object.fromEntries(herdr.of('pane', 'report-agent').map(args => [args[2], option(args, '--state')]));
  assert.deepEqual(states, { 'w1:p2': 'working', 'w1:p3': 'idle', 'w1:p4': 'idle' });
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

test('herdr follow: the factory-herdr command explains itself and refuses to work outside herdr', () => {
  const help = spawnSync(process.execPath, [bin, '--help'], { encoding: 'utf8', env: { ...process.env, NODE_NO_WARNINGS: '1' } });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /fleet <fleet folder>/);
  const outside = spawnSync(process.execPath, [bin, 'fleet', tempDir('factory-herdr-cli-')], { encoding: 'utf8', env: { ...process.env, HERDR_ENV: '', NODE_NO_WARNINGS: '1' } });
  assert.equal(outside.status, 1);
  assert.match(outside.stderr, /inside a herdr pane/);
  assert.equal(existsSync(join(tempDir('factory-herdr-cli2-'), 'herdr')), false);
});
