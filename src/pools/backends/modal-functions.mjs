// Pool backend: a deployed Modal Function. Modal already starts containers for each request and
// stops them when idle, so this backend steers the two things Modal leaves to us:
//   - scaleTo(n) sets the warm floor (min_containers = n): replicas kept running ahead of demand;
//   - setCeiling(m) sets max_containers: the most Modal may start (the money ceiling).
// observe() reads Modal's live counts (runners, backlog, running inputs).
//
// Every replica reported is ready; Modal does not tell starting containers apart, and it serves
// requests on demand anyway (servesOnDemand), so a caller may admit work up to its plan, not only
// up to what is already warm.

import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { checkPoolName, summarize } from '../pool.mjs';

const HELPER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'modal_pool.py');
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Runs the Python helper; returns its JSON. */
export function modalHelper({ python = process.env.MODAL_PYTHON || 'python3', env = process.env, timeoutMs = 120_000 } = {}) {
  return (argv) => new Promise((resolve, reject) => {
    execFile(python, ['-I', HELPER, ...argv], { env, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) { reject(new Error(`modal helper ${argv[0]} failed: ${String(stderr || error.message).trim().split('\n').slice(-3).join(' | ')}`)); return; }
      const line = stdout.trim().split('\n').filter(text => text.startsWith('{')).pop();
      try { resolve(JSON.parse(line)); } catch { reject(new Error(`modal helper ${argv[0]} printed no JSON`)); }
    });
  });
}

/**
 * options: { pool, app, appPattern (RegExp, required), function, environment, helper (from
 *            modalHelper(); injectable for tests), scaledownS }
 */
export function modalFunctionsBackend(options) {
  const pool = checkPoolName(options.pool);
  const { app, appPattern } = options;
  if (!(appPattern instanceof RegExp)) throw new TypeError('appPattern is required: the apps this pool may use.');
  if (!NAME.test(app ?? '') || !appPattern.test(app)) throw new TypeError(`App ${app} is not allowed by appPattern.`);
  if (!NAME.test(options.function ?? '')) throw new TypeError('function is required (the deployed Modal Function name).');
  const helper = options.helper ?? modalHelper(options);
  let floor = null; // the warm floor set last; null until this process has set one
  const base = ['--app', app, '--function', options.function, ...(options.environment ? ['--environment', options.environment] : [])];

  async function observe() {
    const stats = await helper(['observe', ...base]);
    const replicas = Array.from({ length: stats.runners }, (_, i) => ({ id: `${app}/${options.function}#${i}`, state: 'ready', where: 'modal' }));
    return { ...summarize(replicas), warmFloor: floor, backlog: stats.backlog, runningInputs: stats.runningInputs };
  }

  return {
    kind: 'modal-functions',
    servesOnDemand: true,
    describe: () => ({ kind: 'modal-functions', pool, app, function: options.function }),
    observe,
    async scaleTo(n) {
      if (!Number.isSafeInteger(n) || n < 0) throw new TypeError('scaleTo needs a whole number of at least 0.');
      const args = ['scale', ...base, '--min', String(n)];
      if (options.scaledownS !== undefined) args.push('--scaledown', String(options.scaledownS));
      const applied = await helper(args);
      floor = n;
      return { ...(await observe()), settings: applied.settings };
    },
    async setCeiling(max) {
      if (!Number.isSafeInteger(max) || max < 1) throw new TypeError('A Modal ceiling is a whole number of at least 1 (zero would block).');
      return (await helper(['scale', ...base, '--max', String(max)])).settings;
    },
    async retire() {
      await helper(['scale', ...base, '--min', '0']);
      floor = 0;
      return { removed: [], warmFloor: 0 };
    },
  };
}
