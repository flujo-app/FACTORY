import { sha256 } from './artifacts.mjs';

// Attempt control for best-of-k runs: how many attempts to start, when to add a wave and when to stop.
// Every function here is pure: the same input always gives the same output, and no output holds a time.

export const BEST_OF_K_RULES = 'best-of-k/2';
export const EFFORT = Object.freeze({
  low:    Object.freeze({ start: 1, max: 1,  wave: 0, writers: 0 }),
  medium: Object.freeze({ start: 4, max: 8,  wave: 4, writers: 2 }),
  high:   Object.freeze({ start: 8, max: 16, wave: 4, writers: 2 }),
  max:    Object.freeze({ start: 8, max: 32, wave: 4, writers: 2 }) });
export const CAP_WITHOUT_STRONG_CHECK = 8;
export const CAP_WITHOUT_EXACT_CHECKER = 16;
const CAP_WITH_EXACT_CHECKER = 32;
// The writer brief names this limit; a harness runs only the first this many tests of a writer's list.
export const WRITER_TEST_LIMIT = 50;
// A plain attempt gets this strategy: no brief, only the agent's own prompt and the task text.
export const PLAIN_STRATEGY = 'repeat';
const GIVE_UP_AFTER = 8;
const EQUAL_SHARES_UNTIL = 30;

const strategy = (id, brief) => Object.freeze({ id, brief });
export const STRATEGIES = Object.freeze([
  strategy('repeat', ''),
  strategy('reproduce-first', 'Before you change code, write a small script or test that shows the asked-for behaviour is missing. Run it as you work and finish only when it shows the behaviour works.'),
  strategy('read-tests-first', 'Start by reading the existing tests closest to the code you will change, and use their style and helpers to check your own work.'),
  strategy('mirror-existing', 'Find the existing feature most like the one asked for and follow its structure, naming and error handling.'),
  strategy('interface-first', 'First write down every public name, input, output and error message the task asks for. Then build them one at a time and check each against the task text.'),
  strategy('edge-cases-first', 'List the edge cases the task names or implies (empty input, negative numbers, limits, wrong types) and handle each one on purpose.'),
  strategy('small-steps', 'Work in small steps. After each change, build and run the nearest tests, and fix any failure before you go on.'),
  strategy('trace-the-flow', 'Follow one example from the task through the code, from the entry point to the result, and change each place it passes.'),
  strategy('minimal-change', 'Make the smallest change that fully does the task. Do not rename or reorganize code the task does not need.'),
  strategy('review-own-diff', 'Before you finish, read your whole diff like a strict reviewer, line by line against the task, and fix what is missing.'),
  strategy('data-first', 'Decide first how the data is stored and where it lives, then write the functions that read and change it.')]);
const BRIEFS = new Map(STRATEGIES.map(entry => [entry.id, entry.brief]));

export const WRITER_BRIEF = 'You write tests only. Read the task below and the current code. Add new test files that '
  + 'use the project\'s own test framework and check the behaviour the task asks for. Each test must fail on '
  + 'the current code and pass once the task is done. Do not change any existing file and do not build the '
  + 'feature. List your tests in `.factory/writer-tests.json` as `{"tests":[{"id":"...","command":"..."}]}`, '
  + 'one shell command per test that exits 0 exactly when the behaviour is right (for example '
  + '`go test -count=1 -run \'^TestName$\' ./pkg` or `python -m pytest path/to/test_file.py::test_name`). '
  + `List at most ${WRITER_TEST_LIMIT} tests; only the first ${WRITER_TEST_LIMIT} are run. Put first the edge `
  + 'cases the task names (such as empty input, limits or the error messages it gives), then the main behaviour. '
  + 'Commit everything when you are done.';

const ACTOR_ID = /^[a-z][a-z0-9_-]{0,31}$/;
const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const STATUSES = new Set(['submitted', 'limit', 'stuck', 'timeout', 'error', 'infra-failed']);

const schemaError = message => Object.assign(new Error(message), { code: 'SWARM_SCHEMA' });
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isCount = value => Number.isSafeInteger(value) && value >= 0;
function fields(value, where, required, optional = []) {
  if (!isObject(value)) throw schemaError(`${where} must be an object.`);
  for (const key of Object.keys(value)) if (!required.includes(key) && !optional.includes(key)) throw schemaError(`${where} has an unknown field "${key}".`);
  for (const key of required) if (!Object.hasOwn(value, key)) throw schemaError(`${where} is missing "${key}".`);
}
function need(ok, message) { if (!ok) throw schemaError(message); }

function readActors(list, where, withStrategy) {
  need(Array.isArray(list), `${where} must be a list.`);
  const seen = new Set();
  return list.map((actor, index) => {
    const at = `${where}[${index}]`;
    fields(actor, at, withStrategy ? ['id', 'strategy', 'wave', 'status', 'restarts'] : ['id', 'status', 'restarts']);
    need(typeof actor.id === 'string' && ACTOR_ID.test(actor.id), `${at}.id is not a valid id.`);
    need(!seen.has(actor.id), `${at}.id "${actor.id}" is used twice.`);
    seen.add(actor.id);
    if (withStrategy) {
      need(typeof actor.strategy === 'string' && ACTOR_ID.test(actor.strategy), `${at}.strategy is not a valid strategy id.`);
      need(isCount(actor.wave), `${at}.wave must be a whole number of 0 or more.`);
    }
    need(STATUSES.has(actor.status), `${at}.status is not a known status.`);
    need(isCount(actor.restarts), `${at}.restarts must be a whole number of 0 or more.`);
    return actor;
  });
}

// The selection comes straight from the picker, so only the fields read here are checked.
function readSelection(selection) {
  if (selection === null) return null;
  need(isObject(selection) && selection.schema === 'factory.swarm.selection/1', 'state.selection must be a factory.swarm.selection/1 object or null.');
  need(['high', 'medium', 'low'].includes(selection.confidence), 'state.selection.confidence must be high, medium or low.');
  need(Array.isArray(selection.ranking) && selection.ranking.every(entry => isObject(entry) && Number.isSafeInteger(entry.tier)
    && typeof entry.passesAll === 'boolean' && ['string', 'number'].includes(typeof entry.group)), 'state.selection.ranking is not a picker ranking.');
  need(Array.isArray(selection.groups), 'state.selection.groups must be a list.');
  const tests = selection.checks?.writerTests;
  need(isObject(tests) && Array.isArray(tests.valid) && Array.isArray(tests.failingOnBase), 'state.selection.checks.writerTests must list valid and failingOnBase tests.');
  need(selection.judge === undefined || isObject(selection.judge), 'state.selection.judge must be an object.');
  return selection;
}

function readState(state) {
  if (!isObject(state)) throw new TypeError('The attempt state must be an object.');
  fields(state, 'state', ['schema', 'taskId', 'attempts', 'writers', 'selection', 'clock'],
    ['effort', 'strongCheck', 'exactChecker', 'seed', 'budget', 'strategyStats', 'pool']);
  need(state.schema === 'factory.swarm.state/1', 'state.schema must be factory.swarm.state/1.');
  need(typeof state.taskId === 'string' && TASK_ID.test(state.taskId), 'state.taskId is not a valid task id.');
  const effort = state.effort ?? 'medium';
  need(Object.hasOwn(EFFORT, effort), 'state.effort must be low, medium, high or max.');
  for (const key of ['strongCheck', 'exactChecker']) need(state[key] === undefined || typeof state[key] === 'boolean', `state.${key} must be true or false.`);
  need(state.seed === undefined || typeof state.seed === 'string' && state.seed.length > 0, 'state.seed must be a non-empty string.');
  const attempts = readActors(state.attempts, 'state.attempts', true);
  const writers = readActors(state.writers, 'state.writers', false);
  const selection = readSelection(state.selection);
  fields(state.clock, 'state.clock', ['nowMs', 'startedMs', 'deadlineMs', 'latestWaveStartMs', 'attemptCapMs']);
  for (const key of Object.keys(state.clock)) need(isCount(state.clock[key]), `state.clock.${key} must be a whole number of milliseconds.`);
  need(state.clock.attemptCapMs > 0, 'state.clock.attemptCapMs must be above 0.');
  const budget = state.budget ?? null;
  if (budget !== null) {
    fields(budget, 'state.budget', ['usdSpent', 'usdLimit']);
    need([budget.usdSpent, budget.usdLimit].every(value => Number.isFinite(value) && value >= 0), 'state.budget values must be numbers of 0 or more.');
  }
  const stats = state.strategyStats ?? null;
  if (stats !== null) readStats(stats, 'state.strategyStats', schemaError);
  const checks = { strongCheck: state.strongCheck === true, exactChecker: state.exactChecker === true };
  const pool = readPool(state.pool ?? null, effort, checks);
  return { effort, ...checks, seed: state.seed ?? state.taskId, attempts, writers, selection, clock: state.clock, budget, stats, pool };
}

// The pool splits the first wave into plain and briefed attempts, so it must fill that wave exactly.
function readPool(pool, effort, { strongCheck, exactChecker }) {
  if (pool === null) return null;
  fields(pool, 'state.pool', ['plain', 'briefed']);
  need(isCount(pool.plain) && isCount(pool.briefed), 'state.pool.plain and state.pool.briefed must be whole numbers of 0 or more.');
  need(pool.plain + pool.briefed >= 1, 'state.pool must ask for at least one attempt.');
  const briefs = STRATEGIES.length - 1;
  need(pool.briefed <= briefs, `state.pool.briefed must be at most ${briefs}, one for each strategy other than ${PLAIN_STRATEGY}.`);
  const size = Math.min(EFFORT[effort].start, attemptCap(effort, { strongCheck, exactChecker }));
  const checks = exactChecker ? 'with an exact checker' : strongCheck ? 'with a strong check' : 'without a strong check';
  need(pool.plain + pool.briefed === size, `state.pool must add up to the first wave's size (${size} at effort ${effort} ${checks}).`);
  return { plain: pool.plain, briefed: pool.briefed };
}

// Plain attempts first, then the kinds take turns; the rest of the larger kind goes at the end.
function poolLayout({ plain, briefed }) {
  const kinds = [];
  for (let index = 0; index < Math.max(plain, briefed); index++) {
    if (index < plain) kinds.push('plain');
    if (index < briefed) kinds.push('briefed');
  }
  return kinds;
}

// An attempt is plain exactly when it has no brief.
const attemptItem = (id, strategyId, brief, wave, capMs) => ({ id, kind: brief === '' ? 'plain' : 'briefed', strategy: strategyId, brief, wave, capMs });

function readStats(stats, where, fail) {
  if (!isObject(stats) || !isCount(stats.tasksDone) || !isObject(stats.uniqueSolves)
    || Object.keys(stats).some(key => key !== 'tasksDone' && key !== 'uniqueSolves')
    || !Object.values(stats.uniqueSolves).every(isCount)) throw fail(`${where} must be {tasksDone, uniqueSolves} with whole numbers.`);
}

/** The attempt cap for one effort level and the checks the caller has. */
export function attemptCap(effort, { strongCheck = false, exactChecker = false } = {}) {
  if (!Object.hasOwn(EFFORT, effort)) throw new TypeError('Effort must be low, medium, high or max.');
  const byCheck = exactChecker ? CAP_WITH_EXACT_CHECKER : strongCheck ? CAP_WITHOUT_EXACT_CHECKER : CAP_WITHOUT_STRONG_CHECK;
  return Math.min(EFFORT[effort].max, byCheck);
}

/** factory.swarm.state/1 -> factory.swarm.decision/1. First matching rule wins; the rules are listed in WORKFLOWS.md, 'Best-of-k attempts'. */
export function nextStep(input) {
  const state = readState(input), { clock } = state, row = EFFORT[state.effort];
  const decide = (action, reason, attempts = [], writers = [], { incomplete = false, handOff = false } = {}) =>
    ({ schema: 'factory.swarm.decision/1', action, reason, attempts, writers, incomplete, handOff });
  const left = clock.deadlineMs - clock.nowMs, capMs = Math.min(clock.attemptCapMs, left);

  if (state.budget && state.budget.usdSpent >= state.budget.usdLimit) return decide('stop', 'budget', [], [], { incomplete: true });
  if (left <= 0) return decide('stop', 'deadline', [], [], { incomplete: true });

  const cap = attemptCap(state.effort, state);
  if (state.attempts.length === 0) {
    const writers = Array.from({ length: row.writers }, (_, index) => ({ id: `w${index + 1}`, brief: WRITER_BRIEF, capMs }));
    if (state.pool) {
      const briefed = pickStrategies({ count: state.pool.briefed, stats: state.stats, seed: state.seed, exclude: [PLAIN_STRATEGY] });
      let next = 0;
      return decide('run', 'start', poolLayout(state.pool).map((kind, index) => {
        const id = kind === 'plain' ? PLAIN_STRATEGY : briefed[next++];
        return attemptItem(`a${index + 1}`, id, BRIEFS.get(id), 1, capMs);
      }), writers);
    }
    const ids = pickStrategies({ count: Math.min(row.start, cap), stats: state.stats, seed: state.seed });
    return decide('run', 'start', ids.map((id, index) => attemptItem(`a${index + 1}`, id, BRIEFS.get(id), 1, capMs)), writers);
  }

  // A machine failure gets one restart under the id `<id>_r1`; it never counts as an attempt.
  const restartable = list => {
    const ids = new Set(list.map(actor => actor.id));
    return list.filter(actor => actor.status === 'infra-failed' && actor.restarts < 1 && !actor.id.endsWith('_r1') && !ids.has(`${actor.id}_r1`))
      .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  };
  const restartAttempts = restartable(state.attempts), restartWriters = restartable(state.writers);
  if (restartAttempts.length || restartWriters.length) return decide('run', 'restart',
    restartAttempts.map(actor => attemptItem(`${actor.id}_r1`, actor.strategy, BRIEFS.get(actor.strategy) ?? '', actor.wave, capMs)),
    restartWriters.map(actor => ({ id: `${actor.id}_r1`, brief: WRITER_BRIEF, capMs })));

  const selection = state.selection;
  const judgeBlocks = selection?.judge?.enabled === true && selection.judge.applied !== true;
  if (selection?.confidence === 'high' && !judgeBlocks) return decide('stop', 'agreement');

  const counted = state.attempts.filter(actor => actor.status !== 'infra-failed');
  const tests = selection?.checks.writerTests;
  if (counted.length >= GIVE_UP_AFTER && !tests?.valid.length && !tests?.failingOnBase.length)
    return decide('stop', 'give-up', [], [], { handOff: state.effort === 'max' });

  const passing = (selection?.ranking ?? []).filter(entry => entry.tier === 0 && entry.passesAll === true && entry.eligible !== false);
  const doubt = passing.length === 0 || new Set(passing.map(entry => entry.group)).size > 1 || selection.confidence === 'low';
  if (!doubt) return decide('stop', 'no-doubt');
  const size = Math.min(row.wave, cap - counted.length);
  if (size <= 0) return decide('stop', 'max-attempts');
  // A pool is the whole run: a slot lost to machine failures stays empty instead of starting a doubt wave.
  if (state.pool) return decide('stop', 'pool-done');
  // Only a spent budget or a passed deadline marks the run incomplete (rules 1 and 2); this is a plain stop.
  if (clock.nowMs > clock.latestWaveStartMs || clock.attemptCapMs > left) return decide('stop', 'no-time');

  // Every counted attempt is passed on, so strategies used least come first once none is unused.
  const used = counted.map(actor => actor.strategy);
  const ids = pickStrategies({ count: size, used, stats: state.stats, seed: state.seed });
  let next = Math.max(0, ...state.attempts.map(actor => Number(/^a(\d+)/.exec(actor.id)?.[1] ?? 0))) + 1;
  const wave = Math.max(0, ...state.attempts.map(actor => actor.wave)) + 1;
  return decide('run', 'doubt', ids.map(id => attemptItem(`a${next++}`, id, BRIEFS.get(id), wave, clock.attemptCapMs)));
}

/**
 * Strategy ids for new attempts: unused first, weighted by past unique solves after 30 tasks, seeded.
 * `used` may name a strategy more than once; once none is unused, the ones used least come first.
 * `exclude` names strategies never to return (unknown ids are ignored); the others keep their order.
 */
export function pickStrategies({ count, used = [], stats = null, seed, floor = 0.07, exclude = [] } = {}) {
  if (!Array.isArray(exclude) || !exclude.every(id => typeof id === 'string')) throw new TypeError('exclude must be a list of strategy ids.');
  const left = STRATEGIES.filter(entry => !exclude.includes(entry.id)).length;
  if (!Number.isSafeInteger(count) || count < 0 || count > left) throw new TypeError(`count must be a whole number from 0 to ${left}.`);
  if (!Array.isArray(used) || !used.every(id => typeof id === 'string')) throw new TypeError('used must be a list of strategy ids.');
  if (typeof seed !== 'string' || seed.length === 0) throw new TypeError('seed must be a non-empty string.');
  if (typeof floor !== 'number' || !(floor >= 0 && floor * STRATEGIES.length <= 1)) throw new TypeError('floor must be between 0 and one share of the strategies.');
  if (stats !== null) readStats(stats, 'stats', message => new TypeError(message));
  const weights = new Map(STRATEGIES.map(entry => [entry.id, 1]));
  if (stats && stats.tasksDone >= EQUAL_SHARES_UNTIL) {
    const solves = id => Object.hasOwn(stats.uniqueSolves, id) ? stats.uniqueSolves[id] : 0;
    const total = STRATEGIES.reduce((sum, entry) => sum + solves(entry.id), 0);
    if (total > 0) for (const { id } of STRATEGIES) weights.set(id, floor + (1 - floor * STRATEGIES.length) * solves(id) / total);
  }
  // Weighted choice without replacement: the smallest -ln(u) / w wins, u taken from a seeded hash.
  const key = id => {
    const u = (parseInt(sha256(`${seed}\0${id}`).slice(0, 13), 16) + 0.5) / 2 ** 52;
    const weight = weights.get(id);
    return weight > 0 ? -Math.log(u) / weight : Infinity;
  };
  const uses = new Map();
  for (const id of used) uses.set(id, (uses.get(id) ?? 0) + 1);
  return STRATEGIES.filter(entry => !exclude.includes(entry.id))
    .map(entry => ({ id: entry.id, uses: uses.get(entry.id) ?? 0, key: key(entry.id) }))
    .sort((a, b) => (a.uses - b.uses) || (a.key - b.key) || (a.id < b.id ? -1 : 1))
    .slice(0, count).map(entry => entry.id);
}

// Turns without a changed file before the no-change rule stops an agent, unless the input names its own limit.
const NO_CHANGE_TURNS = 15;

/** factory.swarm.turns/1 -> factory.swarm.stuck/1. First matching rule wins. */
export function isStuck(input) {
  if (!isObject(input)) throw new TypeError('The turns input must be an object.');
  fields(input, 'turns input', ['turns'], ['schema', 'contextWindow', 'noChangeTurns']);
  need(input.schema === undefined || input.schema === 'factory.swarm.turns/1', 'turns input schema must be factory.swarm.turns/1.');
  const contextWindow = input.contextWindow ?? null;
  need(contextWindow === null || Number.isSafeInteger(contextWindow) && contextWindow > 0, 'contextWindow must be a whole number above 0, or null.');
  const noChange = input.noChangeTurns === undefined ? NO_CHANGE_TURNS : input.noChangeTurns;
  need(Number.isSafeInteger(noChange) && noChange >= 0, 'noChangeTurns must be a whole number of at least 0 (0 turns the no-change rule off).');
  need(Array.isArray(input.turns), 'turns must be a list.');
  input.turns.forEach((turn, index) => {
    fields(turn, `turns[${index}]`, ['command', 'changed', 'promptTokens']);
    need(turn.command === null || typeof turn.command === 'string', `turns[${index}].command must be a string or null.`);
    need(turn.changed === null || typeof turn.changed === 'boolean', `turns[${index}].changed must be true, false or null.`);
    need(turn.promptTokens === null || isCount(turn.promptTokens), `turns[${index}].promptTokens must be a whole number or null.`);
  });
  const turns = input.turns, result = (stuck, rule, detail) => ({ schema: 'factory.swarm.stuck/1', stuck, rule, detail });
  const lastThree = turns.slice(-3).map(turn => turn.command?.trim() ?? '');
  if (lastThree.length === 3 && lastThree[0] !== '' && lastThree.every(command => command === lastThree[0]))
    return result(true, 'same-command', 'The last 3 turns ran the same command.');
  if (noChange > 0 && turns.length >= noChange && turns.slice(-noChange).every(turn => turn.changed === false))
    return result(true, 'no-change', `The last ${noChange} turns changed no file.`);
  const tokens = turns.at(-1)?.promptTokens ?? null;
  if (contextWindow !== null && tokens !== null && tokens * 5 > contextWindow * 4)
    return result(true, 'context-full', `The last prompt used ${tokens} of ${contextWindow} context tokens, more than 80%.`);
  return result(false, null, 'No stuck pattern found.');
}
