import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/** The last lines of every worker's log and its latest report, for a failure's message. */
export function workerLogs(database, lines = 15) {
  const folder = `${database}.workers`;
  let names = [];
  try { names = readdirSync(folder).filter(name => name.endsWith('.log') || name.endsWith('.state.json')).sort(); } catch { return '(no worker logs)'; }
  return names.map(name => {
    let text; try { text = readFileSync(join(folder, name), 'utf8'); } catch (error) { text = `(${error.message})`; }
    return `--- ${name}\n${text.trim().split(/\r?\n/).slice(-lines).map(line => line.slice(0, 600)).join('\n')}`;
  }).join('\n');
}

/**
 * Watches a team work until `done(look)`: `look()` gives what the board shows now. A busy computer only makes a team
 * slow, so time alone is no failure: it fails when nothing on the board changed for `quietMs`, or after `overallMs` as
 * the last stop, and then says what the workers did last. `changes` picks what counts as a change.
 */
export async function watchTeam({ database, look, done, changes = value => value, quietMs = 120000, overallMs = 900000 }) {
  const started = Date.now();
  let seen, at = started;
  for (;;) {
    let now;
    try { now = await look(); }
    catch (error) { throw new Error(`${error.message}\n${workerLogs(database)}`, { cause: error }); }
    if (done(now)) return now;
    const state = JSON.stringify(changes(now));
    if (state !== seen) { seen = state; at = Date.now(); }
    const quiet = Date.now() - at, total = Date.now() - started;
    if (quiet < quietMs && total < overallMs) continue;
    throw new Error(`The team did not finish: ${quiet < quietMs ? `still at work after ${Math.round(total / 1000)} s` : `nothing changed for ${Math.round(quiet / 1000)} s`}.\n${JSON.stringify(now)}\n${workerLogs(database)}`);
  }
}
