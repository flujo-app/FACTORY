import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createFleetOperator, readFleetOperatorStatus, requestFleetOperator } from './operator.mjs';
import { readFleetView } from './view.mjs';
import { startFleetPresentationServer } from './present.mjs';
import { loadViewerToken } from '../presentation.mjs';

export const OPERATOR_USAGE = `Usage: factory operator <command> ...
  run <config.mjs>                    runs the operator until Ctrl+C. The module's default export is its options
                                      (or a function returning them): { fleet, keys, bundlePath, intake, planFile, ... }.
  status <fleet folder> [--json]      the operator's latest status.
  rollout <fleet folder> [--bundle <tarball>] [--effort <effort>] [--endpoint <url>[,<url>...]]
                                      rolls a new SDK bundle, reasoning effort or model endpoint through every machine.
  resize <fleet folder> --machines <n>  grows the fleet (to at most 100 machines), or parks its highest machines (m0 always stays).
  clear <fleet folder> --machine <mN>   a machine reported as failing is started again when it stops.
  pause-intake | resume-intake <fleet folder>
  pause <fleet folder> --why <reason>  stops every machine (after a running job); requests and light rounds go on.
  resume <fleet folder>               starts the machines of a paused fleet again.
  set-goal <fleet folder> --text <goal>  the fleet's goal from now on; every team lead is told.
  set-priority <fleet folder> --issues <n>[,<n>...]  the issues the intake hands out first ("--issues none" clears it).
  cancel-task <fleet folder> --task <task id>   cancels a piece of the intake (it waits for a person).
  retry-task <fleet folder> --task <task id> [--fresh-team]  sends a piece round again, with a fresh team if asked.
  view <fleet folder> [--id <name>]  what a screen shows of the fleet (machines, agents, board, messages, feed) as JSON.
  present --fleet <name>=<fleet folder> [--fleet ...] [--token-file <file>] [--control-token-file <file>] [--port 4344]
                                      serves those views on 127.0.0.1 for FLUJO's Waves view (bearer token from the
                                      file or FACTORY_VIEWER_TOKEN; GET /v1/fleets, /v1/fleets/<name>). With a control
                                      token file (its own token) also POST /v1/fleets/<name>/requests and
                                      GET /v1/fleets/<name>/requests/<id>: see FLEET_OPERATOR.md.
Every request may say who sends it (--by <name>, shown in the feed). Requests go to the operator that runs the
fleet; it takes them in its next round.
`;

function options(args) {
  const values = {}, rest = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg.startsWith('--')) { const [, name, inline] = /^([^=]*)(?:=(.*))?$/s.exec(arg.slice(2)); values[name] = inline ?? (args[index + 1]?.startsWith('--') || args[index + 1] === undefined ? true : args[++index]); }
    else rest.push(arg);
  }
  return { values, rest };
}

/** `--fresh-team`, or with a value: true or false. Anything else is refused when the request is checked. */
const freshTeamOf = value => value === undefined || value === 'false' ? false : value === 'true' ? true : value;

/** `factory operator ...`. Returns the exit code. */
export async function runOperatorCli(argv, { out = process.stdout, err = process.stderr, signal } = {}) {
  const [command, ...args] = argv;
  const { values, rest } = options(args);
  try {
    if (!command || command === '--help' || command === 'help') { out.write(OPERATOR_USAGE); return 0; }
    if (command === 'run') {
      if (!rest[0]) throw new Error(OPERATOR_USAGE.trim());
      const loaded = (await import(pathToFileURL(resolve(rest[0])).href)).default;
      const config = typeof loaded === 'function' ? await loaded() : loaded;
      const operator = createFleetOperator({ log: line => out.write(line + '\n'), ...config });
      const controller = new AbortController();
      const stop = () => controller.abort();
      process.once('SIGINT', stop); process.once('SIGTERM', stop);
      signal?.addEventListener('abort', stop, { once: true });
      try { await operator.run({ signal: controller.signal }); } finally { process.off('SIGINT', stop); process.off('SIGTERM', stop); }
      return 0;
    }
    if (command === 'present') return await present(args, { out, signal });
    const directory = rest[0] && resolve(rest[0]);
    if (!directory || !existsSync(join(directory, 'fleet.json'))) throw new Error(`Give the fleet folder (the one with fleet.json).\n${OPERATOR_USAGE}`);
    if (command === 'status') {
      const status = readFleetOperatorStatus(directory);
      if (!status) { out.write('No status yet: the operator has not finished a round for this fleet.\n'); return 1; }
      out.write(values.json ? JSON.stringify(status, null, 2) + '\n' : plainStatus(status));
      return 0;
    }
    if (command === 'view') {
      out.write(JSON.stringify(readFleetView(directory, { fleetId: typeof values.id === 'string' ? values.id : 'fleet' }), null, 2) + '\n');
      return 0;
    }
    let request;
    if (command === 'rollout') {
      const changes = {};
      if (typeof values.effort === 'string') changes.reasoningEffort = values.effort;
      if (typeof values.endpoint === 'string') {
        const plan = JSON.parse(readFileSync(join(directory, 'fleet.json'), 'utf8')).plan;
        if (!plan.modelProvider) throw new Error('This fleet has no model provider whose endpoint could change.');
        changes.modelProvider = { ...plan.modelProvider, baseUrls: values.endpoint.split(',').map(value => value.trim()).filter(Boolean) };
      }
      const bundlePath = typeof values.bundle === 'string' ? resolve(values.bundle) : undefined;
      if (bundlePath && !isAbsolute(bundlePath)) throw new Error('Give the bundle as a path.');
      request = { kind: 'rollout', bundlePath, changes };
    } else if (command === 'resize') {
      // `--machines` alone (no number) is a mistake, not 1 machine.
      if (typeof values.machines !== 'string' || !/^\s*\d+\s*$/.test(values.machines)) throw new Error('Give how many machines should work: --machines <n>.');
      request = { kind: 'resize', machines: Number(values.machines) };
    }
    else if (command === 'clear') request = { kind: 'clear', machine: values.machine };
    else if (['pause-intake', 'resume-intake', 'resume'].includes(command)) request = { kind: command };
    else if (command === 'pause') request = { kind: 'pause', why: values.why };
    else if (command === 'set-goal') request = { kind: 'set-goal', text: values.text };
    else if (command === 'set-priority') {
      const list = typeof values.issues === 'string' ? values.issues : '';
      request = { kind: 'set-priority', issues: list === 'none' ? [] : list.split(',').map(value => value.trim().replace(/^#/, '')).filter(Boolean).map(Number) };
    } else if (command === 'cancel-task') request = { kind: 'cancel-task', taskId: values.task };
    else if (command === 'retry-task') request = { kind: 'retry-task', taskId: values.task, freshTeam: freshTeamOf(values['fresh-team']) };
    else throw new Error(OPERATOR_USAGE.trim());
    if (typeof values.by === 'string') request.by = values.by;
    const id = requestFleetOperator(directory, request);
    out.write(`Request ${id} filed; the operator takes it in its next round (factory operator status ${rest[0]}).\n`);
    return 0;
  } catch (error) {
    err.write(`${error.message}\n`);
    return 1;
  }
}

/** `factory operator present`: runs until Ctrl+C (or `signal`). Fleets are repeated `--fleet name=folder`. */
async function present(args, { out, signal }) {
  const fleets = [], settings = {};
  for (let index = 0; index < args.length; index++) {
    const name = args[index], value = args[++index];
    if (name === '--fleet' && typeof value === 'string' && value.includes('=')) {
      const [id, folder] = value.split(/=(.*)/s, 2);
      fleets.push({ id, directory: resolve(folder) });
    } else if (['--token-file', '--control-token-file', '--port'].includes(name) && typeof value === 'string') settings[name.slice(2)] = value;
    else throw new Error(OPERATOR_USAGE.trim());
  }
  for (const fleet of fleets) if (!existsSync(join(fleet.directory, 'fleet.json'))) throw new Error(`No fleet.json in ${fleet.directory} (fleet ${fleet.id}).`);
  const token = await loadViewerToken({ tokenFile: settings['token-file'] && resolve(settings['token-file']) });
  // The control token comes only from its own private file (checked like the viewer token's file).
  const controlToken = settings['control-token-file'] ? await loadViewerToken({ tokenFile: resolve(settings['control-token-file']) }) : undefined;
  const server = await startFleetPresentationServer({ fleets, token, controlToken, port: settings.port === undefined ? 4344 : Number(settings.port) });
  const address = server.address();
  out.write(`${JSON.stringify({ listening: { host: address.address, port: address.port }, fleets: fleets.map(fleet => fleet.id), scope: 'cloud-lite-fleets', capabilities: { fleets: true, commands: Boolean(controlToken) } })}\n`);
  await new Promise(done => {
    const stop = () => { server.close(done); server.closeIdleConnections(); };
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
    signal?.addEventListener('abort', stop, { once: true });
  });
  return 0;
}

/** The status in a few plain lines. */
export function plainStatus(status) {
  const f = status.fleet, lines = [`Fleet ${f.app} (run ${f.runId}): ${f.machines} machines × ${f.agentsPerMachine} agents, ${f.model}, reasoning effort ${f.reasoningEffort}. Status at ${status.at}.`];
  if (status.paused) lines.push(`PAUSED since ${status.paused.since}${status.paused.by ? ` by ${status.paused.by}` : ''}: ${status.paused.why}${status.paused.stopped ? ' (machines stopped)' : ' (machines stopping)'}${status.paused.resuming ? '; resuming' : ''}.`);
  if (status.goal) lines.push(`Goal (set ${status.goal.setAt}${status.goal.by ? ` by ${status.goal.by}` : ''}, told to ${status.goal.told} lead(s)): ${status.goal.text.slice(0, 200)}`);
  if (status.priority?.length) lines.push(`Priority: ${status.priority.map(n => `#${n}`).join(', ')} first.`);
  if (status.agents) lines.push(`Agents: ${status.agents.total} on the board, ${status.agents.working} working, ${status.agents.broken} broken, ${status.agents.starting} starting.`);
  for (const machine of status.machines) {
    const notes = [machine.bundle !== 'current' && `bundle ${machine.bundle}`, machine.restarts && `${machine.restarts} restart(s)`,
      machine.failing && `FAILING: ${machine.failing.reason}`, machine.parked && (machine.parked.draining ? 'parking (draining)' : 'parked')].filter(Boolean);
    lines.push(`  ${machine.name.padEnd(4)} ${machine.state}${notes.length ? ` · ${notes.join(' · ')}` : ''}`);
  }
  if (status.job) lines.push(`Job: ${status.job.kind} ${status.job.status} (try ${status.job.attempts})${status.job.inFlight ? `, now on ${status.job.inFlight}` : ''}.`);
  for (const job of status.jobs) lines.push(`Waiting: ${job.kind} ${job.status}${job.lastError ? ` (${job.lastError})` : ''}.`);
  if (status.intake) lines.push(`Intake: ${status.intake.paused ? `paused (${status.intake.paused})` : 'running'}, ${status.intake.queue ?? '?'} waiting, ${status.intake.active} in progress.`);
  for (const problem of status.problems) lines.push(`Problem: ${problem}`);
  return lines.join('\n') + '\n';
}
