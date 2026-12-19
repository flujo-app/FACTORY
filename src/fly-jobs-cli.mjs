// `factory fly-jobs`: list, sweep, meter and stop disposable job machines of one app (experimental).
// Every command needs the app and a pattern the app must match; nothing outside that app is ever touched.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { FlyJobMachines, validateFlyPrices, validateJobMachineScope } from './cloud-lite/job-machines.mjs';

export const FLY_JOBS_SCHEMA = 'factory.fly-jobs/1';
export const FLY_JOBS_USAGE = `Usage: factory fly-jobs <ensure-app|list|sweep|stop-all|meter> --app <name> --app-pattern <regex> [options]
  ensure-app   create the app if Fly does not know it (flyctl apps create)
  list         machines and volumes of the app, or of one run with --run
  sweep        delete machines past their deadline and volumes no machine uses (--dry-run only reports)
  stop-all     delete every machine and volume of the app (or of --run); exit 0 only when nothing is left;
               with --check delete nothing: exit 0 when nothing is left, 1 otherwise
  meter        cost so far from a prices file (--prices, format factory.fly-prices/1); needs the run's
               --directory to count machines that are already gone
Options: [--org <org>] [--run <id>] [--all] [--check] [--dry-run] [--older-than-s N] [--prices <file>]
         [--directory <absolute folder for the journal>] [--flujo-cloud <absolute folder>] [--json]
The app pattern is a regular expression that starts with ^ and ends with $ (for example '^tmp-[a-z0-9-]+$');
FACTORY_FLY_JOBS_APP_PATTERN may give it instead of --app-pattern. Exit 2 for usage errors and a refused app.
`;

const COMMANDS = ['ensure-app', 'list', 'sweep', 'stop-all', 'meter'];
const VALUE_FLAGS = new Set(['--app', '--app-pattern', '--org', '--run', '--older-than-s', '--prices', '--directory', '--flujo-cloud']);
const BOOLEAN_FLAGS = new Set(['--all', '--check', '--dry-run', '--json']);

class UsageError extends Error {}

function parse(argv) {
  const [command, ...rest] = argv;
  if (!COMMANDS.includes(command)) throw new UsageError(command ? `Unknown command: ${command}.` : 'A command is required.');
  const options = {};
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i];
    if (VALUE_FLAGS.has(flag)) {
      const value = rest[++i];
      if (value === undefined || value.startsWith('--')) throw new UsageError(`${flag} needs a value.`);
      if (flag in options) throw new UsageError(`${flag} is given twice.`);
      options[flag] = value;
    } else if (BOOLEAN_FLAGS.has(flag)) {
      if (flag in options) throw new UsageError(`${flag} is given twice.`);
      options[flag] = true;
    } else throw new UsageError(`Unknown option: ${flag}.`);
  }
  if (options['--check'] && command !== 'stop-all') throw new UsageError('--check belongs to stop-all.');
  if (options['--dry-run'] && command !== 'sweep') throw new UsageError('--dry-run belongs to sweep.');
  if (options['--older-than-s'] !== undefined && command !== 'sweep') throw new UsageError('--older-than-s belongs to sweep.');
  if (options['--prices'] !== undefined && command !== 'meter') throw new UsageError('--prices belongs to meter.');
  if (command === 'meter' && options['--prices'] === undefined) throw new UsageError('meter needs --prices <file>.');
  if (options['--all'] && options['--run'] !== undefined) throw new UsageError('Use --run or --all, not both.');
  if (options['--older-than-s'] !== undefined && !/^\d{1,9}$/.test(options['--older-than-s'])) throw new UsageError('--older-than-s is a whole number of seconds.');
  for (const flag of ['--directory', '--flujo-cloud']) if (options[flag] !== undefined && !isAbsolute(options[flag])) throw new UsageError(`${flag} must be an absolute folder.`);
  return { command, options };
}

const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

function describe(command, result, { app, org }) {
  if (command === 'ensure-app') return result.created ? `App ${app} created in organization ${org}.` : `App ${app} exists already.`;
  if (command === 'list') {
    return [`${plural(result.machines.length, 'machine')} and ${plural(result.volumes.length, 'volume')}.`,
      ...result.machines.map(m => `machine ${m.id} ${m.name ?? '-'} ${m.state} ${m.region ?? '-'} run=${m.run ?? '-'} job=${m.job ?? '-'} deadline=${m.deadline ?? '-'}`),
      ...result.volumes.map(v => `volume ${v.id} ${v.name ?? '-'} ${v.state} ${v.region ?? '-'} attached=${v.attachedMachineId ?? 'none'}`)].join('\n');
  }
  if (command === 'sweep') {
    return [`Sweep${result.dryRun ? ' (dry run, nothing deleted)' : ''}: ${plural(result.machines.length, 'machine')} past the deadline, ${plural(result.volumes.length, 'orphan volume')}.`,
      ...result.machines.map(m => `machine ${m.id} ${m.name ?? '-'} deadline=${m.deadline}`),
      ...result.volumes.map(v => `volume ${v.id} ${v.name ?? '-'} unused since ${v.detachedSince}`),
      ...result.errors.map(e => `not done: ${e.id}: ${e.message}`)].join('\n');
  }
  if (command === 'stop-all') {
    const { machines, volumes } = result.left, open = result.openCreates;
    const left = machines.length || volumes.length ? `Left: ${plural(machines.length, 'machine')} and ${plural(volumes.length, 'volume')}: ${[...machines, ...volumes].join(' ')}` : open.length ? 'Nothing is listed.' : 'Nothing is left.';
    return [left, ...open.map(c => `still open: the create of ${c.name} asked for at ${c.requestedAt} may still appear; run this again`), ...(result.errors ?? []).map(e => `not done: ${e.id}: ${e.message}`)].join('\n');
  }
  return `${result.usd} USD for ${plural(result.machines.length, 'machine')} and ${plural(result.volumes.length, 'volume')} (from the prices file).${
    result.existingOnly ? ' Only what exists now is counted: machines already gone are in the journal of their run, so give its --directory.' : ''}`;
}

/**
 * Runs `factory fly-jobs ...` and returns the exit code. The second argument may also carry `fetchImpl`,
 * `flyRunner`, `dockerRunner`, `backend`, `clock` and `sleep` (for tests).
 */
export async function runFlyJobsCli(argv, { stdout = process.stdout, stderr = process.stderr, env = process.env, ...inject } = {}) {
  const fail = (code, message, exitCode) => { stderr.write(`${JSON.stringify({ code, message })}\n`); return exitCode; };
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') { stdout.write(FLY_JOBS_USAGE); return 0; }
  let parsed, scope;
  try {
    parsed = parse(argv);
    const appPattern = parsed.options['--app-pattern'] ?? env.FACTORY_FLY_JOBS_APP_PATTERN;
    if (!parsed.options['--app']) throw new UsageError('--app is required.');
    if (!appPattern) throw new UsageError('An app pattern is required: --app-pattern <regex> or FACTORY_FLY_JOBS_APP_PATTERN.');
    scope = validateJobMachineScope({ app: parsed.options['--app'], appPattern, ...(parsed.options['--org'] ? { org: parsed.options['--org'] } : {}),
      ...(parsed.options['--run'] ? { runId: parsed.options['--run'] } : {}) });
  } catch (error) {
    if (error instanceof UsageError || error instanceof TypeError) return fail('FLY_JOBS_USAGE', `${error.message}\n${FLY_JOBS_USAGE}`, 2);
    throw error;
  }
  const { command, options } = parsed;
  let prices;
  if (command === 'meter') {
    try { prices = validateFlyPrices(JSON.parse(readFileSync(resolve(options['--prices']), 'utf8'))); }
    catch (error) { return fail('FLY_JOBS_USAGE', `The prices file could not be used: ${error instanceof SyntaxError ? 'it is not JSON' : error.message}`, 2); }
  }
  const temporary = options['--directory'] ? null : mkdtempSync(join(tmpdir(), 'factory-fly-jobs-'));
  try {
    const jobs = new FlyJobMachines({ directory: options['--directory'] ?? temporary, plan: { app: scope.app, appPattern: scope.appPattern, org: scope.org,
      ...(scope.runId ? { runId: scope.runId } : {}) }, flujoCloudPath: options['--flujo-cloud'], env, ...inject });
    const all = !scope.runId;
    let result, exitCode = 0;
    if (command === 'ensure-app') result = await jobs.ensureApp();
    else if (command === 'list') result = await jobs.list({ all });
    else if (command === 'sweep') {
      result = await jobs.sweep({ all, olderThanS: Number(options['--older-than-s'] ?? 0), dryRun: Boolean(options['--dry-run']) });
      if (result.errors.length) exitCode = 1;
    } else if (command === 'stop-all') {
      result = await jobs.stopAll({ all, check: Boolean(options['--check']) });
      if (!result.ok) exitCode = 1;
    } else {
      await jobs.list({ all: true });
      // A temporary journal knows only what the list just showed, never what was deleted before.
      result = { ...jobs.meter({ prices, all }), existingOnly: Boolean(temporary) };
    }
    stdout.write(`${options['--json'] ? JSON.stringify({ schema: FLY_JOBS_SCHEMA, command, app: scope.app, run: scope.runId, result }) : describe(command, result, scope)}\n`);
    return exitCode;
  } catch (error) {
    if (error instanceof TypeError) return fail('FLY_JOBS_USAGE', error.message, 2);
    return fail(error?.code ?? 'FLY_JOBS_ERROR', error?.message ?? 'fly-jobs failed.', 1);
  } finally {
    if (temporary) rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
