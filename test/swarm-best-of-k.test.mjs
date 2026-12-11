import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BEST_OF_K_RULES, EFFORT, CAP_WITHOUT_STRONG_CHECK, CAP_WITHOUT_EXACT_CHECKER, STRATEGIES, WRITER_BRIEF,
  attemptCap, nextStep, pickStrategies, isStuck,
} from '../src/workflows/best-of-k.mjs';

const MIN = 60_000;
const brief = id => STRATEGIES.find(entry => entry.id === id).brief;

// A picker output with only the parts attempt control reads, plus a few it ignores.
function selection({ confidence = 'medium', passing = [], groups = null, valid = ['t1'], failingOnBase = ['t1'], judge } = {}) {
  const ranking = passing.map((id, index) => ({ id, eligible: true, tier: 0, score: 1000, passesAll: true,
    group: groups ? groups[index] : 'g1', reasons: [] }));
  ranking.push({ id: 'zz', eligible: true, tier: 2, score: 10, passesAll: false, group: 'g9', reasons: [] });
  return { schema: 'factory.swarm.selection/1', taskId: 'task-1', confidence, ranking,
    groups: [...new Set(ranking.map(entry => entry.group))].map(id => ({ id, members: [], passesAll: false })),
    checks: { build: 'active', oldTests: { status: 'active', stable: 3 }, writerTests: { failingOnBase, valid, dropped: [] } },
    judge: judge ?? { enabled: false, applied: false, margin: null }, pick: null, fallback: false, incomplete: false };
}
function attempts(count, { status = 'submitted', wave = 1, from = 1 } = {}) {
  return Array.from({ length: count }, (_, index) => ({ id: `a${from + index}`, strategy: STRATEGIES[(from + index - 1) % STRATEGIES.length].id,
    wave, status, restarts: 0 }));
}
function state(overrides = {}) {
  return { schema: 'factory.swarm.state/1', taskId: 'task-1', effort: 'medium', attempts: [], writers: [], selection: null,
    clock: { nowMs: 10 * MIN, startedMs: 0, deadlineMs: 170 * MIN, latestWaveStartMs: 75 * MIN, attemptCapMs: 100 * MIN },
    ...overrides };
}
const doubtState = overrides => state({ attempts: attempts(4), selection: selection({ confidence: 'low' }), ...overrides });

test('effort table, caps and rule name match the design', () => {
  assert.equal(BEST_OF_K_RULES, 'best-of-k/1');
  assert.deepEqual(JSON.parse(JSON.stringify(EFFORT)), {
    low: { start: 1, max: 1, wave: 0, writers: 0 }, medium: { start: 4, max: 8, wave: 4, writers: 2 },
    high: { start: 8, max: 16, wave: 4, writers: 2 }, max: { start: 8, max: 32, wave: 4, writers: 2 } });
  assert.ok(Object.isFrozen(EFFORT) && Object.isFrozen(EFFORT.high));
  assert.equal(CAP_WITHOUT_STRONG_CHECK, 8);
  assert.equal(CAP_WITHOUT_EXACT_CHECKER, 16);
  assert.equal(STRATEGIES.length, 11);
  assert.deepEqual(STRATEGIES[0], { id: 'repeat', brief: '' });
  assert.equal(new Set(STRATEGIES.map(entry => entry.id)).size, 11);
  for (const { id, brief: text } of STRATEGIES.slice(1)) {
    assert.match(id, /^[a-z][a-z0-9-]+$/);
    const sentences = text.split(/(?<=\.)\s+/);
    assert.ok(sentences.length >= 1 && sentences.length <= 2, `${id} has one or two sentences`);
  }
  assert.match(WRITER_BRIEF, /^You write tests only\./);
  assert.match(WRITER_BRIEF, /\.factory\/writer-tests\.json/);
  assert.throws(() => { STRATEGIES.push({ id: 'x', brief: '' }); }, TypeError);
});

test('start runs the effort row with seeded strategies and writers', () => {
  const decision = nextStep(state());
  assert.equal(decision.schema, 'factory.swarm.decision/1');
  assert.equal(decision.action, 'run');
  assert.equal(decision.reason, 'start');
  assert.deepEqual(decision.attempts.map(entry => entry.id), ['a1', 'a2', 'a3', 'a4']);
  assert.deepEqual(decision.attempts.map(entry => entry.strategy), pickStrategies({ count: 4, seed: 'task-1' }));
  for (const entry of decision.attempts) {
    assert.deepEqual(Object.keys(entry).sort(), ['brief', 'capMs', 'id', 'strategy', 'wave']);
    assert.equal(entry.brief, brief(entry.strategy));
    assert.equal(entry.wave, 1);
    assert.equal(entry.capMs, 100 * MIN);
  }
  assert.deepEqual(decision.writers, [{ id: 'w1', brief: WRITER_BRIEF, capMs: 100 * MIN }, { id: 'w2', brief: WRITER_BRIEF, capMs: 100 * MIN }]);
  assert.equal(decision.incomplete, false);
  assert.equal(decision.handOff, false);
  assert.equal(nextStep(state({ effort: 'high' })).attempts.length, 8);
  assert.equal(nextStep(state({ effort: undefined })).attempts.length, 4, 'medium is the default');
  const low = nextStep(state({ effort: 'low' }));
  assert.equal(low.attempts.length, 1);
  assert.equal(low.writers.length, 0);
  // A seed changes the strategy order, never the count; the cap never cuts past the remaining time.
  assert.deepEqual(nextStep(state({ seed: 's2' })).attempts.map(entry => entry.strategy), pickStrategies({ count: 4, seed: 's2' }));
  const late = nextStep(state({ clock: { ...state().clock, nowMs: 140 * MIN } }));
  assert.ok(late.attempts.every(entry => entry.capMs === 30 * MIN));
});

test('a machine failure is restarted once, not twice, and is not counted', () => {
  const failed = attempts(4);
  failed[2] = { ...failed[2], status: 'infra-failed' };
  const writers = [{ id: 'w1', status: 'submitted', restarts: 0 }, { id: 'w2', status: 'infra-failed', restarts: 0 }];
  const first = nextStep(state({ attempts: failed, writers }));
  assert.equal(first.action, 'run');
  assert.equal(first.reason, 'restart');
  assert.deepEqual(first.attempts, [{ id: 'a3_r1', strategy: failed[2].strategy, brief: brief(failed[2].strategy), wave: 1, capMs: 100 * MIN }]);
  assert.deepEqual(first.writers, [{ id: 'w2_r1', brief: WRITER_BRIEF, capMs: 100 * MIN }]);

  // The restart failed the same way: no second restart, with or without the restarts count set.
  for (const restarts of [0, 1]) {
    const again = [...failed, { id: 'a3_r1', strategy: failed[2].strategy, wave: 1, status: 'infra-failed', restarts }];
    const writersAgain = [...writers, { id: 'w2_r1', status: 'infra-failed', restarts }];
    const decision = nextStep(state({ attempts: again, writers: writersAgain, selection: selection({ confidence: 'low' }) }));
    assert.notEqual(decision.reason, 'restart');
  }
  assert.notEqual(nextStep(state({ attempts: [{ ...failed[2], restarts: 1 }, ...attempts(3, { from: 4 })], selection: selection({ confidence: 'low' }) })).reason, 'restart');

  // Not counted: 8 attempts, one of them a machine failure, leave room for one more attempt.
  const eight = attempts(8, { wave: 1 });
  eight[0] = { ...eight[0], status: 'infra-failed', restarts: 1 };
  const doubt = nextStep(state({ attempts: eight, selection: selection({ confidence: 'low' }) }));
  assert.equal(doubt.reason, 'doubt');
  assert.equal(doubt.attempts.length, 1);
  assert.equal(doubt.attempts[0].id, 'a9');
  // Its strategy stays unused, so it comes back first in the next wave.
  const usedAfter = eight.slice(1).map(entry => entry.strategy);
  assert.equal(doubt.attempts[0].strategy, pickStrategies({ count: 1, used: usedAfter, seed: 'task-1' })[0]);
  assert.ok(!usedAfter.includes(doubt.attempts[0].strategy));
});

test('agreement stops only at high confidence, and a judge without a clear margin blocks it', () => {
  const four = attempts(4);
  const high = nextStep(state({ attempts: four, selection: selection({ confidence: 'high', passing: ['a1', 'a2'] }) }));
  assert.deepEqual(high, { schema: 'factory.swarm.decision/1', action: 'stop', reason: 'agreement', attempts: [], writers: [], incomplete: false, handOff: false });
  assert.equal(nextStep(state({ attempts: four, selection: selection({ confidence: 'medium', passing: ['a1', 'a2'] }) })).reason, 'no-doubt');
  assert.equal(nextStep(state({ attempts: four, selection: selection({ confidence: 'low', passing: ['a1', 'a2'] }) })).reason, 'doubt');
  const judged = { confidence: 'high', passing: ['a1', 'a2'] };
  assert.equal(nextStep(state({ attempts: four, selection: selection({ ...judged, judge: { enabled: true, applied: true, margin: 200 } }) })).reason, 'agreement');
  assert.notEqual(nextStep(state({ attempts: four, selection: selection({ ...judged, judge: { enabled: true, applied: false, margin: null } }) })).reason, 'agreement');
});

test('give up at 8 attempts without any valid or failing test, and hand off at max', () => {
  const none = selection({ confidence: 'low', valid: [], failingOnBase: [] });
  const medium = nextStep(state({ attempts: attempts(8), selection: none }));
  assert.equal(medium.action, 'stop');
  assert.equal(medium.reason, 'give-up');
  assert.equal(medium.handOff, false);
  const max = nextStep(state({ effort: 'max', strongCheck: true, attempts: attempts(8), selection: none }));
  assert.equal(max.reason, 'give-up');
  assert.equal(max.handOff, true);
  assert.equal(nextStep(state({ effort: 'max', attempts: attempts(7), selection: none })).reason, 'doubt', 'not before 8');
  // A test that fails on base, or a valid test, keeps the run going.
  assert.notEqual(nextStep(state({ effort: 'max', strongCheck: true, attempts: attempts(8), selection: selection({ confidence: 'low', valid: [], failingOnBase: ['t1'] }) })).reason, 'give-up');
  assert.notEqual(nextStep(state({ effort: 'max', strongCheck: true, attempts: attempts(8), selection: selection({ confidence: 'low', valid: ['t1'], failingOnBase: [] }) })).reason, 'give-up');
});

test('doubt adds a wave of 4 with unused strategies and the plain task text only', () => {
  const first = nextStep(state());
  const done = first.attempts.map(entry => ({ id: entry.id, strategy: entry.strategy, wave: 1, status: 'submitted', restarts: 0 }));
  for (const why of [selection({ confidence: 'low', passing: ['a1'] }), selection({ confidence: 'medium' }),
    selection({ confidence: 'medium', passing: ['a1', 'a2'], groups: ['g1', 'g2'] })]) {
    const decision = nextStep(state({ attempts: done, selection: why }));
    assert.equal(decision.action, 'run');
    assert.equal(decision.reason, 'doubt');
    assert.deepEqual(decision.attempts.map(entry => entry.id), ['a5', 'a6', 'a7', 'a8']);
    assert.deepEqual(decision.writers, []);
    const usedBefore = new Set(done.map(entry => entry.strategy));
    for (const entry of decision.attempts) {
      assert.ok(!usedBefore.has(entry.strategy), `${entry.strategy} was not used before`);
      assert.deepEqual(Object.keys(entry).sort(), ['brief', 'capMs', 'id', 'strategy', 'wave']);
      assert.equal(entry.brief, brief(entry.strategy), 'only the strategy brief, no hints from earlier attempts');
      assert.equal(entry.wave, 2);
      assert.equal(entry.capMs, 100 * MIN);
    }
    assert.equal(new Set(decision.attempts.map(entry => entry.strategy)).size, 4);
  }
  // No doubt: one passing group at medium confidence.
  assert.equal(nextStep(state({ attempts: done, selection: selection({ passing: ['a1', 'a2'] }) })).reason, 'no-doubt');
  // When every strategy has been used, the wave still fills up.
  const many = attempts(11, { wave: 1 });
  const capped = nextStep(state({ effort: 'max', exactChecker: true, attempts: many, selection: selection({ confidence: 'low' }) }));
  assert.equal(capped.attempts.length, 4);
});

test('caps: 8 at every level without a strong check, 16 with one, 32 only at max with an exact checker', () => {
  const expected = {
    none:   { low: 1, medium: 8, high: 8, max: 8 },
    strong: { low: 1, medium: 8, high: 16, max: 16 },
    exact:  { low: 1, medium: 8, high: 16, max: 32 },
  };
  const checks = { none: {}, strong: { strongCheck: true }, exact: { exactChecker: true } };
  for (const [kind, levels] of Object.entries(expected)) {
    for (const [effort, cap] of Object.entries(levels)) {
      assert.equal(attemptCap(effort, checks[kind]), cap, `${effort} with ${kind}`);
      // Drive nextStep to the cap: below it doubt runs, at it the run stops.
      if (effort !== 'low') {
        const below = nextStep(state({ effort, ...checks[kind], attempts: attempts(cap - 1, { status: 'submitted' }), selection: selection({ confidence: 'low' }) }));
        assert.equal(below.reason, 'doubt', `${effort} with ${kind} below the cap`);
        assert.equal(below.attempts.length, 1);
        const at = nextStep(state({ effort, ...checks[kind], attempts: attempts(cap), selection: selection({ confidence: 'low' }) }));
        assert.equal(at.reason, 'max-attempts', `${effort} with ${kind} at the cap`);
      }
    }
  }
  assert.equal(nextStep(state({ effort: 'low', attempts: attempts(1), selection: selection({ confidence: 'low' }) })).reason, 'max-attempts');
  assert.equal(nextStep(state({ effort: 'low', attempts: attempts(1), selection: null })).reason, 'max-attempts');
  assert.equal(attemptCap('max', { strongCheck: true, exactChecker: true }), 32);
  assert.throws(() => attemptCap('huge'), TypeError);
});

test('a new wave starts only before the wave start limit and when one attempt cap still fits', () => {
  const base = { ...doubtState().clock, deadlineMs: 180 * MIN };
  assert.equal(nextStep(doubtState({ clock: { ...base, nowMs: 75 * MIN } })).reason, 'doubt', 'exactly at the limit');
  const late = nextStep(doubtState({ clock: { ...base, nowMs: 75 * MIN + 1 } }));
  assert.equal(late.action, 'stop');
  assert.equal(late.reason, 'no-time');
  // Only a spent budget or a passed deadline marks the run incomplete; no-time is a plain stop.
  assert.equal(late.incomplete, false);
  assert.equal(nextStep(doubtState({ clock: { ...base, nowMs: 70 * MIN, deadlineMs: 170 * MIN } })).reason, 'doubt');
  const tight = nextStep(doubtState({ clock: { ...base, nowMs: 70 * MIN, deadlineMs: 170 * MIN - 1 } }));
  assert.deepEqual([tight.reason, tight.incomplete], ['no-time', false]);
});

test('later waves spread over the strategies used least, so no strategy gets most of 32 attempts', () => {
  const lowSelection = selection({ confidence: 'low' });
  let done = [];
  for (let round = 0; round < 20; round++) {
    const decision = nextStep(state({ effort: 'max', exactChecker: true, attempts: done, selection: done.length ? lowSelection : null,
      clock: { nowMs: 0, startedMs: 0, deadlineMs: 1000 * MIN, latestWaveStartMs: 1000 * MIN, attemptCapMs: 10 * MIN } }));
    if (decision.action === 'stop') { assert.equal(decision.reason, 'max-attempts'); break; }
    done = [...done, ...decision.attempts.map(entry => ({ id: entry.id, strategy: entry.strategy, wave: entry.wave, status: 'submitted', restarts: 0 }))];
  }
  assert.equal(done.length, 32);
  const counts = new Map(STRATEGIES.map(entry => [entry.id, 0]));
  for (const entry of done) counts.set(entry.strategy, counts.get(entry.strategy) + 1);
  const values = [...counts.values()];
  assert.ok(Math.max(...values) - Math.min(...values) <= 1, `uneven spread ${JSON.stringify(Object.fromEntries(counts))}`);
  // pickStrategies counts repeats in `used`: never-used first, then the ones used least, each group in seeded order.
  const order = pickStrategies({ count: 11, seed: 'task-1' });
  const used = [...order, order[0], order[1], order[1]];
  assert.deepEqual(pickStrategies({ count: 11, used, seed: 'task-1' }), [...order.slice(2), order[0], order[1]]);
  assert.deepEqual(pickStrategies({ count: 2, used: [order[5], order[5]], seed: 'task-1' }), order.filter(id => id !== order[5]).slice(0, 2));
});

test('budget and deadline stop the run and mark it incomplete', () => {
  const stopped = (decision, reason) => assert.deepEqual(decision,
    { schema: 'factory.swarm.decision/1', action: 'stop', reason, attempts: [], writers: [], incomplete: true, handOff: false });
  stopped(nextStep(state({ budget: { usdSpent: 5, usdLimit: 5 } })), 'budget');
  stopped(nextStep(doubtState({ budget: { usdSpent: 6.5, usdLimit: 5 } })), 'budget');
  assert.equal(nextStep(state({ budget: { usdSpent: 4.99, usdLimit: 5 } })).reason, 'start');
  assert.equal(nextStep(state({ budget: null })).reason, 'start');
  stopped(nextStep(state({ clock: { ...state().clock, nowMs: 170 * MIN } })), 'deadline');
  stopped(nextStep(doubtState({ clock: { ...state().clock, nowMs: 200 * MIN } })), 'deadline');
  // Budget comes first.
  stopped(nextStep(state({ budget: { usdSpent: 9, usdLimit: 1 }, clock: { ...state().clock, nowMs: 200 * MIN } })), 'budget');
});

test('decisions hold no times and repeat exactly for the same state', () => {
  const input = doubtState();
  const first = nextStep(input), second = nextStep(structuredClone(input));
  assert.deepEqual(first, second);
  const text = JSON.stringify(first);
  for (const word of ['nowMs', 'startedMs', 'deadlineMs', 'latestWaveStartMs']) assert.ok(!text.includes(word), `no ${word}`);
  assert.deepEqual(Object.keys(first).sort(), ['action', 'attempts', 'handOff', 'incomplete', 'reason', 'schema', 'writers']);
  // The clock moving within the limits changes nothing.
  assert.deepEqual(nextStep(doubtState({ clock: { ...input.clock, nowMs: input.clock.nowMs + 1000 } })), first);
});

test('the state is checked strictly; the embedded selection only for the fields read', () => {
  const schema = fn => assert.throws(fn, error => error.code === 'SWARM_SCHEMA' && !(error instanceof TypeError));
  assert.throws(() => nextStep(null), TypeError);
  assert.throws(() => nextStep([]), TypeError);
  schema(() => nextStep(state({ grade: 1 })));
  schema(() => nextStep(state({ schema: 'factory.swarm.state/2' })));
  schema(() => nextStep(state({ effort: 'extreme' })));
  schema(() => nextStep(state({ taskId: '' })));
  schema(() => nextStep(state({ attempts: [{ ...attempts(1)[0], reward: 1 }] })));
  schema(() => nextStep(state({ attempts: [...attempts(1), ...attempts(1)] })));
  schema(() => nextStep(state({ attempts: [{ ...attempts(1)[0], status: 'running' }] })));
  schema(() => nextStep(state({ writers: [{ id: 'w1', status: 'submitted' }] })));
  schema(() => nextStep(state({ clock: { ...state().clock, extra: 1 } })));
  schema(() => nextStep(state({ clock: { ...state().clock, nowMs: -1 } })));
  schema(() => nextStep(state({ budget: { usdSpent: 1 } })));
  schema(() => nextStep(state({ strategyStats: { tasksDone: 1, uniqueSolves: { repeat: -1 } } })));
  schema(() => nextStep(state({ strongCheck: 'yes' })));
  schema(() => nextStep(state({ selection: { schema: 'factory.swarm.candidates/1' } })));
  schema(() => nextStep(state({ attempts: attempts(4), selection: { ...selection(), confidence: 'certain' } })));
  const { checks, ...noChecks } = selection();
  schema(() => nextStep(state({ attempts: attempts(4), selection: noChecks })));
  // Fields the picker adds and attempt control does not read are accepted.
  assert.equal(nextStep(state({ attempts: attempts(4), selection: { ...selection({ passing: ['a1'] }), needsJudge: [], extraPickerField: true } })).reason, 'no-doubt');
});

test('pickStrategies gives equal shares before 30 tasks', () => {
  const counts = new Map(STRATEGIES.map(entry => [entry.id, 0]));
  const firstFour = new Map(STRATEGIES.map(entry => [entry.id, 0]));
  for (let seed = 0; seed < 1000; seed++) {
    const [first] = pickStrategies({ count: 1, seed: `seed-${seed}`, stats: { tasksDone: 29, uniqueSolves: { 'small-steps': 50 } } });
    counts.set(first, counts.get(first) + 1);
    for (const id of pickStrategies({ count: 4, seed: `seed-${seed}` })) firstFour.set(id, firstFour.get(id) + 1);
  }
  // Expected 1000/11 = 91 per strategy (standard deviation about 9) and 4000/11 = 364 among the first four.
  for (const [id, count] of counts) assert.ok(count >= 55 && count <= 130, `${id} picked ${count} times`);
  for (const [id, count] of firstFour) assert.ok(count >= 300 && count <= 430, `${id} among the first four ${count} times`);
  assert.ok(counts.get('repeat') > 0, 'repeat is in the pool');
});

test('pickStrategies weights by unique solves after 30 tasks, never below the floor', () => {
  const stats = { tasksDone: 30, uniqueSolves: { 'small-steps': 6, 'minimal-change': 2, retired: 4 } };
  const counts = new Map(STRATEGIES.map(entry => [entry.id, 0]));
  for (let seed = 0; seed < 1000; seed++) {
    const [first] = pickStrategies({ count: 1, seed: `seed-${seed}`, stats });
    counts.set(first, counts.get(first) + 1);
  }
  // Weights: floor 0.07; small-steps 0.07 + 0.23 * 6/8 = 0.2425; minimal-change 0.07 + 0.23 * 2/8 = 0.1275.
  // Only known strategies count towards the sum, so the weights add up to 1.
  assert.ok(counts.get('small-steps') >= 190 && counts.get('small-steps') <= 300, `small-steps ${counts.get('small-steps')}`);
  assert.ok(counts.get('minimal-change') >= 90 && counts.get('minimal-change') <= 170, `minimal-change ${counts.get('minimal-change')}`);
  for (const id of STRATEGIES.map(entry => entry.id).filter(id => !['small-steps', 'minimal-change'].includes(id)))
    assert.ok(counts.get(id) >= 40 && counts.get(id) <= 105, `${id} keeps its floor share (${counts.get(id)})`);
  // No solves yet: equal again.
  assert.deepEqual(pickStrategies({ count: 11, seed: 'x', stats: { tasksDone: 40, uniqueSolves: {} } }), pickStrategies({ count: 11, seed: 'x' }));
  // A zero floor can leave a strategy out of the weighting, but it still comes last, never lost.
  const zero = pickStrategies({ count: 11, seed: 'x', floor: 0, stats: { tasksDone: 40, uniqueSolves: { repeat: 1 } } });
  assert.equal(zero[0], 'repeat');
  assert.equal(zero.length, 11);
});

test('pickStrategies puts unused strategies first, keeps repeat in the pool and is deterministic', () => {
  const all = pickStrategies({ count: 11, seed: 'task-1' });
  assert.deepEqual([...all].sort(), STRATEGIES.map(entry => entry.id).sort());
  assert.ok(all.includes('repeat'));
  assert.deepEqual(pickStrategies({ count: 11, seed: 'task-1' }), all);
  assert.notDeepEqual(pickStrategies({ count: 11, seed: 'task-2' }), all);
  const used = all.slice(0, 8);
  const next = pickStrategies({ count: 5, used, seed: 'task-1' });
  assert.deepEqual(next.slice(0, 3).sort(), all.slice(8).sort());
  assert.ok(used.includes(next[3]) && used.includes(next[4]));
  assert.deepEqual(pickStrategies({ count: 0, seed: 's' }), []);
  // Used ids that are not strategies change nothing.
  assert.deepEqual(pickStrategies({ count: 4, used: ['old-name'], seed: 'task-1' }), all.slice(0, 4));
  for (const bad of [{ count: 12, seed: 's' }, { count: -1, seed: 's' }, { count: 1.5, seed: 's' }, { count: 1 }, { count: 1, seed: '' },
    { count: 1, seed: 's', used: 'repeat' }, { count: 1, seed: 's', floor: 0.2 }, { count: 1, seed: 's', floor: -0.1 },
    { count: 1, seed: 's', stats: { tasksDone: 1 } }]) assert.throws(() => pickStrategies(bad), TypeError);
});

test('isStuck finds the same command three times', () => {
  const turn = (command, changed = true, promptTokens = 1000) => ({ command, changed, promptTokens });
  const stuck = isStuck({ schema: 'factory.swarm.turns/1', contextWindow: null,
    turns: [turn('ls'), turn('go test ./parser'), turn('  go test ./parser'), turn('go test ./parser\n')] });
  assert.deepEqual(stuck, { schema: 'factory.swarm.stuck/1', stuck: true, rule: 'same-command', detail: 'The last 3 turns ran the same command.' });
  assert.equal(isStuck({ turns: [turn('a'), turn('a'), turn('b')] }).stuck, false);
  assert.equal(isStuck({ turns: [turn('a'), turn('a')] }).stuck, false, 'two turns are not enough');
  assert.equal(isStuck({ turns: [turn(null), turn(null), turn(null)] }).stuck, false, 'no command is not a repeat');
  assert.equal(isStuck({ turns: [turn(' '), turn(''), turn('')] }).stuck, false);
});

test('isStuck finds 15 turns without a change', () => {
  const quiet = Array.from({ length: 15 }, (_, index) => ({ command: `cat file${index}`, changed: false, promptTokens: null }));
  assert.equal(isStuck({ turns: quiet }).rule, 'no-change');
  assert.equal(isStuck({ turns: quiet.slice(1) }).stuck, false, '14 turns are not enough');
  assert.equal(isStuck({ turns: [...quiet.slice(1), { command: 'x', changed: true, promptTokens: null }] }).stuck, false);
  assert.equal(isStuck({ turns: [...quiet.slice(0, 14), { command: 'x', changed: null, promptTokens: null }] }).stuck, false, 'unknown is not unchanged');
  assert.equal(isStuck({ turns: [{ command: 'x', changed: true, promptTokens: null }, ...quiet] }).rule, 'no-change', 'only the last 15 count');
});

test('isStuck takes another no-change limit, and 0 turns that rule off', () => {
  // Real agents read code for many turns before their first edit and run tests for many turns after their last.
  const quiet = count => Array.from({ length: count }, (_, index) => ({ command: `cat file${index}`, changed: false, promptTokens: null }));
  assert.equal(isStuck({ turns: quiet(15), noChangeTurns: 40 }).stuck, false, '15 quiet turns are fine under a limit of 40');
  assert.deepEqual(isStuck({ turns: quiet(40), noChangeTurns: 40 }),
    { schema: 'factory.swarm.stuck/1', stuck: true, rule: 'no-change', detail: 'The last 40 turns changed no file.' });
  assert.equal(isStuck({ turns: quiet(39), noChangeTurns: 40 }).stuck, false);
  assert.equal(isStuck({ turns: quiet(500), noChangeTurns: 0 }).stuck, false, '0 turns the rule off');
  assert.equal(isStuck({ turns: quiet(15), noChangeTurns: undefined }).rule, 'no-change', 'the default stays 15');
  const repeat = [...quiet(5), { command: 'go test', changed: false, promptTokens: null }, { command: 'go test', changed: false, promptTokens: null },
    { command: 'go test', changed: false, promptTokens: null }];
  assert.equal(isStuck({ turns: repeat, noChangeTurns: 0 }).rule, 'same-command', 'the other rules still apply');
  for (const bad of [-1, 1.5, '15', null, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => isStuck({ turns: [], noChangeTurns: bad }), /noChangeTurns/);
  }
});

test('isStuck finds a nearly full context window', () => {
  const turns = tokens => [{ command: 'a', changed: true, promptTokens: 10 }, { command: 'b', changed: true, promptTokens: tokens }];
  const full = isStuck({ contextWindow: 100_000, turns: turns(80_001) });
  assert.equal(full.stuck, true);
  assert.equal(full.rule, 'context-full');
  assert.match(full.detail, /80001 of 100000/);
  assert.equal(isStuck({ contextWindow: 100_000, turns: turns(80_000) }).stuck, false, 'exactly 80% is fine');
  assert.equal(isStuck({ contextWindow: null, turns: turns(10_000_000) }).stuck, false, 'off without a window');
  assert.equal(isStuck({ contextWindow: 100_000, turns: turns(null) }).stuck, false);
  assert.deepEqual(isStuck({ turns: [] }), { schema: 'factory.swarm.stuck/1', stuck: false, rule: null, detail: 'No stuck pattern found.' });
  // First match wins: the same command beats a full window.
  assert.equal(isStuck({ contextWindow: 10, turns: [{ command: 'a', changed: false, promptTokens: 1 }, { command: 'a', changed: false, promptTokens: 1 }, { command: 'a', changed: false, promptTokens: 9 }] }).rule, 'same-command');
});

test('isStuck checks its input', () => {
  const schema = fn => assert.throws(fn, error => error.code === 'SWARM_SCHEMA');
  assert.throws(() => isStuck(null), TypeError);
  schema(() => isStuck({ turns: 'x' }));
  schema(() => isStuck({ turns: [], extra: 1 }));
  schema(() => isStuck({ schema: 'factory.swarm.turns/2', turns: [] }));
  schema(() => isStuck({ turns: [], contextWindow: 0 }));
  schema(() => isStuck({ turns: [{ command: 'a', changed: true }] }));
  schema(() => isStuck({ turns: [{ command: 'a', changed: 'yes', promptTokens: null }] }));
  schema(() => isStuck({ turns: [{ command: 1, changed: true, promptTokens: null }] }));
  schema(() => isStuck({ turns: [{ command: 'a', changed: true, promptTokens: -1 }] }));
  schema(() => isStuck({ turns: [{ command: 'a', changed: true, promptTokens: null, exitCode: 0 }] }));
});
