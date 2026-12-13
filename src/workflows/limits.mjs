/**
 * Stop rules for long tasks on the team board (flujo-app/FACTORY#25), all optional and off by default:
 *
 * - `maxTaskMinutes`, a time limit: a task with no accepted hand-in this many minutes after it was given to its owner
 *   (and could start) is taken from that owner.
 * - `maxIdleTurns`, a no-progress limit: after this many turns of its owner in a row with no hand-in, no new child task
 *   and no further checklist item done, the task is taken from that owner.
 * - `releaseTo`, where such a task goes: 'lead' (default), 'supervisor' or a list of agent ids tried in order.
 *
 * Progress is what the board itself can see. "No changed file" (the `no-change` rule of `factory swarm stuck`) is not
 * enough here: a review, a check that the work is already done or a piece of research reads code for many turns and
 * changes nothing, yet is healthy; and an agent can change files every turn without getting closer to a hand-in.
 */
export const RELEASE_TARGETS = ['lead', 'supervisor'];
export const MAX_TASK_MINUTES = 43200; // 30 days
export const MAX_IDLE_TURNS = 10000;
const AGENT = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

const given = value => value !== undefined && value !== null;

/** The limits a task is assigned with, checked; only the fields given, so a task without limits keeps its identity. */
export function taskLimits({ maxTaskMinutes, maxIdleTurns, releaseTo } = {}) {
  const limits = {};
  if (given(maxTaskMinutes)) {
    if (!Number.isSafeInteger(maxTaskMinutes) || maxTaskMinutes < 1 || maxTaskMinutes > MAX_TASK_MINUTES) throw new TypeError(`maxTaskMinutes is a whole number of minutes from 1 to ${MAX_TASK_MINUTES} (30 days).`);
    limits.maxTaskMinutes = maxTaskMinutes;
  }
  if (given(maxIdleTurns)) {
    if (!Number.isSafeInteger(maxIdleTurns) || maxIdleTurns < 1 || maxIdleTurns > MAX_IDLE_TURNS) throw new TypeError(`maxIdleTurns is a whole number of turns from 1 to ${MAX_IDLE_TURNS}.`);
    limits.maxIdleTurns = maxIdleTurns;
  }
  if (given(releaseTo)) {
    if (!limits.maxTaskMinutes && !limits.maxIdleTurns) throw new TypeError('releaseTo says where a task goes when a limit stops it: give maxTaskMinutes or maxIdleTurns too.');
    if (RELEASE_TARGETS.includes(releaseTo)) limits.releaseTo = releaseTo;
    else if (Array.isArray(releaseTo) && releaseTo.length >= 1 && releaseTo.length <= 20 && releaseTo.every(agent => typeof agent === 'string' && AGENT.test(agent))
      && new Set(releaseTo).size === releaseTo.length) limits.releaseTo = [...releaseTo];
    else throw new TypeError("releaseTo is 'lead', 'supervisor' or a list of 1 to 20 different agent ids, tried in order.");
  }
  return limits;
}

export const hasLimits = task => Boolean(task?.maxTaskMinutes || task?.maxIdleTurns);

/** "3 hours", "90 minutes", "1 day": a limit in the words a person would use. */
export function minutesInWords(minutes) {
  const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
  if (minutes % 1440 === 0) return plural(minutes / 1440, 'day');
  if (minutes % 60 === 0) return plural(minutes / 60, 'hour');
  return plural(minutes, 'minute');
}

/**
 * Who owns a task now: a task a limit took from its owner names its new owner (and that team's reviewer) here, while
 * its stored body keeps the original assignment, so retrying the original factory_assign still finds the same task.
 * Works on any connection to the board, also a read-only one, and on boards made before this table existed.
 */
export function currentOwners(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workflow_owners'").get()) return new Map();
  return new Map(db.prepare('SELECT task,body FROM workflow_owners').all().map(row => [row.task, JSON.parse(row.body)]));
}
export function currentOwner(db, taskId) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workflow_owners'").get()) return null;
  const row = db.prepare('SELECT body FROM workflow_owners WHERE task=?').get(taskId);
  return row ? JSON.parse(row.body) : null;
}
