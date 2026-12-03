import { spawn } from 'node:child_process';

/**
 * herdr (https://herdr.dev) shows coding agents in a sidebar. A program inside a herdr pane may label
 * its pane through herdr's own command line, as herdr's "Add Herdr support to your agent" guide describes.
 * A FACTORY worker uses that to show which agent of the swarm it is and which job it is on.
 * It only changes how the pane looks (display-only metadata): herdr's own Claude Code and Codex
 * support keeps deciding whether the agent is working, waiting or needs you.
 * Outside herdr none of this does anything, and herdr can never slow a worker down or stop it.
 */
const HERDR_VARIABLES = ['HERDR_ENV', 'HERDR_PANE_ID', 'HERDR_BIN_PATH', 'HERDR_SOCKET_PATH'];
const PROGRAMS = ['claude', 'codex'];
/** One fixed reporter name per pane. herdr keeps its own names under `herdr:`. */
export const HERDR_SOURCE = 'factory:worker';
/** The longest herdr accepts for a label lasts a day; every board change renews it. */
const LABEL_LIFETIME_MS = 86_400_000;
const TOKENS = ['factory_agent', 'factory_job'];

/** The herdr pane this process runs in, or null outside herdr. */
export function herdrPane(env = process.env) {
  if (env?.HERDR_ENV !== '1') return null;
  if (!HERDR_VARIABLES.every(name => typeof env[name] === 'string' && env[name].trim())) return null;
  return { paneId: env.HERDR_PANE_ID, bin: env.HERDR_BIN_PATH, environment: Object.fromEntries(HERDR_VARIABLES.map(name => [name, env[name]])) };
}

/**
 * What a worker started in a herdr pane hands its board server, so the server can label that pane:
 * herdr's four settings and which program the worker is. Nothing else of the environment.
 * Undefined outside herdr. Codex gives its servers only a few settings of its own, so these are passed on explicitly.
 */
export function herdrServerEnvironment(env, program) {
  const pane = herdrPane(env);
  if (!pane || !PROGRAMS.includes(program)) return undefined;
  return { ...pane.environment, FACTORY_HERDR_AGENT: program };
}

/** Herdr cuts labels at 80 characters and drops control characters; do it here so nothing surprising is sent. */
const label = value => String(value).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);

/** The job an agent is on, from the board's task list: what it builds, fixes or reviews, else what comes next. */
export function workerJob(tasks, agentId) {
  const open = (tasks ?? []).filter(task => !task.paused);
  const find = (status, field = 'assignee') => open.find(task => task[field] === agentId && task.status === status);
  // What it does now first; work it handed in and that waits for its review last, so it does not read "waiting for work".
  const reviewing = find('review', 'reviewerId');
  const task = find('running') ?? find('revision_required') ?? reviewing ?? find('ready') ?? find('review') ?? find('verification');
  if (!task) return null;
  const doing = task === reviewing ? 'reviewing' : { running: 'building', revision_required: 'fixing', ready: 'next:', review: 'handed in', verification: 'handed in' }[task.status];
  const problem = typeof task.problem === 'string' ? task.problem.split(/\r?\n/).find(line => line.trim()) : undefined;
  return { taskId: task.taskId, status: task.status, phrase: label(`${doing} ${task.taskId}`), title: label(problem ? `${task.taskId}: ${problem}` : task.taskId) };
}

/** herdr command-line options that name the pane after the agent and its job. */
export function herdrLabelArguments(program, { agentId, job }) {
  const args = ['--agent', program, '--display-agent', label(`FACTORY · ${agentId}`), '--token', `factory_agent=${label(agentId)}`];
  if (job) args.push('--title', job.title, '--state-label', `working=${job.phrase}`, '--state-label', `idle=${label(`idle · ${job.phrase}`)}`, '--token', `factory_job=${job.phrase}`);
  else args.push('--clear-title', '--clear-state-labels', '--clear-token', 'factory_job');
  return [...args, '--ttl-ms', String(LABEL_LIFETIME_MS)];
}

/** herdr command-line options that remove everything a FACTORY worker put on its pane. */
export function herdrClearArguments() {
  return ['--clear-display-agent', '--clear-title', '--clear-state-labels', ...TOKENS.flatMap(token => ['--clear-token', token])];
}

/**
 * Labels this process's herdr pane, or null outside herdr or for a program herdr does not know.
 * Each report runs herdr's command in the background with a time limit; failures are ignored.
 * While one report is on its way only the newest waiting one is kept, and every report carries
 * a rising number, so herdr never puts an older label over a newer one.
 */
export function herdrReporter({ env = process.env, program, spawnImpl = spawn, timeoutMs = 3000, clock = Date.now } = {}) {
  const pane = herdrPane(env);
  if (!pane || !PROGRAMS.includes(program)) return null;
  let last = 0, waiting = null, sending = null;
  const sequence = () => (last = Math.max(last + 1, Math.floor(clock()) * 1000));
  const send = args => new Promise(done => {
    let child, timer;
    const finish = () => { clearTimeout(timer); done(); };
    try {
      child = spawnImpl(pane.bin, ['pane', 'report-metadata', pane.paneId, '--source', HERDR_SOURCE, ...args, '--seq', String(sequence())],
        { env: { ...env, ...pane.environment }, stdio: 'ignore', windowsHide: true });
    } catch { done(); return; }
    timer = setTimeout(() => { try { child.kill(); } catch {} done(); }, timeoutMs);
    timer.unref?.();
    child.once('error', finish);
    child.once('exit', finish);
  });
  const drain = async () => {
    while (waiting) { const args = waiting; waiting = null; await send(args); }
    sending = null;
  };
  const queue = args => { waiting = args; sending ??= drain(); return sending; };
  return {
    /** Shows the agent and its job (null when it has none). Resolves once herdr has been told, or gave up. */
    show: ({ agentId, job = null }) => queue(herdrLabelArguments(program, { agentId, job })),
    /** Removes the label, for when the worker ends. */
    clear: () => queue(herdrClearArguments()),
    /** Resolves when nothing is left to send. */
    settled: () => sending ?? Promise.resolve(),
  };
}
