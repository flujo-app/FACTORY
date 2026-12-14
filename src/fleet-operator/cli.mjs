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
  resize <fleet folder> --machines <n>  grows the fleet, or parks its highest machines (m0 always stays).
  clear <fleet folder> --machine <mN>   a machine reported as failing is started again when it stops.
  pause-intake | resume-intake <fleet folder>
  view <fleet folder> [--id <name>]  what a screen shows of the fleet (machines, agents, board, messages, feed) as JSON.
  present --fleet <name>=<fleet folder> [--fleet ...] [--token-file <file>] [--port 4344]
                                      serves those views read-only on 127.0.0.1 for FLUJO's Waves view (bearer token
                                      from the file or FACTORY_VIEWER_TOKEN; GET /v1/fleets, /v1/fleets/<name>).
Requests go to the operator that runs the fleet; it takes them in its next round.
`;

function options(args) {
  const values = {}, rest = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg.startsWith('--')) { const [name, inline] = arg.slice(2).split('='); values[name] = inline ?? (args[index + 1]?.startsWith('--') || args[index + 1] === undefined ? true : args[++index]); }
    else rest.push(arg);
  }
  return { values, rest };
}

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
    } else if (command === 'resize') request = { kind: 'resize', machines: Number(values.machines) };
    else if (command === 'clear') request = { kind: 'clear', machine: values.machine };
    else if (command === 'pause-intake' || command === 'resume-intake') request = { kind: command };
    else throw new Error(OPERATOR_USAGE.trim());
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
    } else if (['--token-file', '--port'].includes(name) && typeof value === 'string') settings[name.slice(2)] = value;
    else throw new Error(OPERATOR_USAGE.trim());
  }
  for (const fleet of fleets) if (!existsSync(join(fleet.directory, 'fleet.json'))) throw new Error(`No fleet.json in ${fleet.directory} (fleet ${fleet.id}).`);
  const token = await loadViewerToken({ tokenFile: settings['token-file'] && resolve(settings['token-file']) });
  const server = await startFleetPresentationServer({ fleets, token, port: settings.port === undefined ? 4344 : Number(settings.port) });
  const address = server.address();
  out.write(`${JSON.stringify({ listening: { host: address.address, port: address.port }, fleets: fleets.map(fleet => fleet.id), scope: 'cloud-lite-fleets', capabilities: { fleets: true, commands: false } })}\n`);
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
