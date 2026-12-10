import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { SELECT_RULE, selectAttempt } from '../src/workflows/select.mjs';
import { contentDigest, sha256 } from '../src/workflows/artifacts.mjs';

const fixtures = fileURLToPath(new URL('./fixtures/swarm/select/', import.meta.url));
const ok = { exitCode: 0, timedOut: false, wallMs: 5 };
const broken = { exitCode: 1, timedOut: false, wallMs: 5 };
const report = results => ({ exitCode: 0, timedOut: false, wallMs: 9, results });
// Writer-test rounds: the same results in every round, or one result object per round.
const rounds = (results, count = 3) => Array.from({ length: count }, (_, index) =>
  ({ exitCode: null, timedOut: false, wallMs: 3, results: Array.isArray(results) ? results[index] : results }));
const writes = results => ({ w1: rounds(results) });
const STABLE = { 'pkg/TestA': 'pass', 'pkg/TestB': 'pass' };

// One attempt that builds, keeps both stable old tests and passes both writer tests.
function cand(id, overrides = {}) {
  return { id, strategy: 'repeat', wave: 1, status: 'submitted',
    patch: { sha256: sha256(`patch ${id}`), bytes: 120, treeId: sha256(`tree ${id}`).slice(0, 40), commitId: sha256(`commit ${id}`).slice(0, 40) },
    brokeRule: false, leak: 'clean', applies: true, build: ok, oldTests: [report({ ...STABLE })], writerTests: writes({ t1: 'pass', t2: 'pass' }), ...overrides };
}
// The original code builds, passes TestA and TestB twice (TestFlaky once) and fails both writer tests 3 of 3 times.
// A deep copy, so a test that changes its input never changes another test's.
function input(attempts, overrides = {}, base = {}) {
  return structuredClone({ schema: 'factory.swarm.candidates/1', taskId: 'demo-task',
    base: { build: [ok, ok], oldTests: [report({ ...STABLE, 'pkg/TestFlaky': 'pass' }), report({ ...STABLE, 'pkg/TestFlaky': 'fail' })],
      writerTests: writes({ t1: 'fail', t2: 'fail' }), ...base },
    writers: [{ id: 'w1', leak: 'clean', tests: ['t1', 't2'] }], attempts, ...overrides });
}
const ids = selection => selection.ranking.map(entry => entry.id);
const row = (selection, id) => selection.ranking.find(entry => entry.id === id);
const byHash = seed => (x, y) => sha256(`${seed}\0${x}`) < sha256(`${seed}\0${y}`) ? -1 : 1;
const withoutInputDigest = ({ inputDigest, ...rest }) => rest;
// A small seeded random source, so the shuffles are the same on every run.
function seeded(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = Math.imul(state ^ state >>> 15, state | 1);
    t ^= t + Math.imul(t ^ t >>> 7, t | 61);
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
function shuffle(items, random) {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; }
  return out;
}
const reorderKeys = (value, random) => Object.fromEntries(shuffle(Object.entries(value), random));
// Votes from a judge that prefers `favourite` (pFirst `strong` when it comes first, `weak` when it comes second), and 0.5 otherwise.
function votesFor(members, favourite, strong = 0.9, weak = 0.1) {
  const votes = [];
  for (const first of members) for (const second of members) if (first !== second)
    votes.push({ first, second, pFirst: first === favourite ? strong : second === favourite ? weak : 0.5 });
  return votes;
}

test('step 1 (sanity): attempts without a usable change or with a leak stay in the ranking and are never picked', () => {
  const selection = selectAttempt(input([
    cand('a1', { patch: null, applies: false }), cand('a2', { patch: { ...cand('a2').patch, bytes: 0 } }), cand('a3', { applies: false }),
    cand('a4', { leak: 'leak' }), cand('a5', { leak: 'suspect', writerTests: writes({ t1: 'pass', t2: 'fail' }) })]));
  assert.equal(selection.pick.id, 'a5', 'a suspect verdict is only recorded');
  assert.equal(ids(selection)[0], 'a5', 'excluded attempts come after every eligible one');
  assert.deepEqual(Object.fromEntries(selection.ranking.map(entry => [entry.id, entry.excludedBecause ?? null])),
    { a1: 'no-patch', a2: 'empty', a3: 'does-not-apply', a4: 'leak', a5: null });
  for (const id of ['a1', 'a2', 'a3', 'a4']) {
    const entry = row(selection, id);
    assert.deepEqual([entry.eligible, entry.passesAll, entry.group, entry.groupSize], [false, false, 'excluded', 0]);
    assert.match(entry.reasons[0], /^Excluded: /);
  }
  assert.equal(row(selection, 'a4').reasons[0], 'Excluded: the leak check found copied hidden material.');
  assert.deepEqual(selection.groups.map(group => group.members), [['a5']], 'excluded attempts form no group');
  assert.deepEqual(selection.checks.writerTests.valid, ['w1:t1'], 'excluded attempts never make a writer test valid');
});

test('step 2 (strip): a broken rule moves an attempt two tiers down and leaves its score alone', () => {
  const keeps = selectAttempt(input([cand('a1'), cand('a2', { writerTests: writes({ t1: 'pass', t2: 'fail' }) })]));
  const breaks = selectAttempt(input([cand('a1', { brokeRule: true }), cand('a2', { writerTests: writes({ t1: 'pass', t2: 'fail' }) })]));
  assert.deepEqual([row(breaks, 'a1').tier, row(breaks, 'a1').score], [2, row(keeps, 'a1').score]);
  assert.equal(row(breaks, 'a1').rankValue, row(breaks, 'a1').score - 200000);
  assert.deepEqual([keeps.pick.id, breaks.pick.id], ['a1', 'a2']);
  assert.match(row(breaks, 'a1').reasons.join(' '), /changed existing tests, test settings or CI files/);
});

test('a rule-breaker loses to every attempt that kept the rules, unless all of them broke rules', () => {
  const mixed = selectAttempt(input([cand('a1', { brokeRule: true }),
    cand('a2', { writerTests: writes({ t1: 'pass', t2: 'fail' }), oldTests: [report({ 'pkg/TestA': 'pass' })] }), cand('a3', { build: broken })]));
  assert.deepEqual(ids(mixed), ['a2', 'a3', 'a1'], 'even a rule-keeper that does not build ranks above a rule-breaker');
  assert.deepEqual(['a1', 'a2', 'a3'].map(id => row(mixed, id).tier), [2, 0, 1]);
  assert.ok(row(mixed, 'a1').score > row(mixed, 'a2').score);
  const all = selectAttempt(input([cand('a1', { brokeRule: true }), cand('a2', { brokeRule: true, writerTests: writes({ t1: 'pass', t2: 'fail' }) })]));
  assert.equal(all.pick.id, 'a1', 'when all broke rules the best of them still goes out');
  assert.deepEqual([all.fallback, all.confidence, all.passingStrategies], [true, 'low', []]);
});

test('step 3 (build): the check is active when the original code needs no proof or built twice, and skipped otherwise', () => {
  const attempts = () => [cand('a1'), cand('a2', { build: broken }), cand('a3', { build: { ...ok, timedOut: true } }), cand('a4', { build: null })];
  const tiers = selection => ['a1', 'a2', 'a3', 'a4'].map(id => row(selection, id).tier);
  for (const build of [[ok, ok], []]) {
    const active = selectAttempt(input(attempts(), {}, { build }));
    assert.equal(active.checks.build, 'active');
    assert.deepEqual(tiers(active), [0, 1, 1, 1], 'exit 0 without a timeout is the only proof that an attempt builds');
    assert.equal(row(active, 'a2').reasons.includes('It does not build.'), true);
  }
  for (const build of [null, [ok, broken], [ok], [{ ...ok, timedOut: true }, ok]]) {
    const skipped = selectAttempt(input(attempts(), {}, { build }));
    assert.equal(skipped.checks.build, 'skipped');
    assert.deepEqual(tiers(skipped), [0, 0, 0, 0], 'a build command that fails on the original code proves nothing');
  }
});

test('step 4 (old tests): stable tests pass in both base runs, a new failure costs 5 points, and the step is skipped without two readable reports', () => {
  const selection = selectAttempt(input([cand('a1'), cand('a2', { oldTests: [report({ 'pkg/TestA': 'pass', 'pkg/TestB': 'fail', 'pkg/TestFlaky': 'fail' })] })]));
  assert.deepEqual(selection.checks.oldTests, { status: 'active', stable: 2 });
  assert.deepEqual([row(selection, 'a1').newFailures, row(selection, 'a2').newFailures], [0, 1], 'TestFlaky failed once on base, so it is not stable');
  assert.equal(row(selection, 'a2').score, 10 * 1000 + 500 - 5000);
  assert.ok(row(selection, 'a2').reasons.includes('It breaks 1 old test that passes on the original code.'));
  const skippedBy = [
    [null, 'There is no old-test command.'],
    [[report(STABLE)], 'The old tests did not give two readable reports on the original code.'],
    [[report(STABLE), report(null)], 'The old tests did not give two readable reports on the original code.'],
    [[report({ 'pkg/TestA': 'pass' }), report({ 'pkg/TestA': 'fail' })], 'No old test passes in both runs on the original code.']];
  for (const [oldTests, reason] of skippedBy) {
    const skipped = selectAttempt(input([cand('a1', { oldTests: null })], {}, { oldTests }));
    assert.deepEqual(skipped.checks.oldTests, { status: 'skipped', stable: 0, reason });
    assert.deepEqual([row(skipped, 'a1').newFailures, row(skipped, 'a1').score], [0, 10000], 'a skipped step neither costs nor gives points');
  }
});

test('a new old-test failure needs every run of the attempt to fail it; a second run that passes clears it', () => {
  const twice = (first, second) => [report(first), report(second)];
  const selection = selectAttempt(input([
    cand('a1', { oldTests: twice({ 'pkg/TestA': 'fail', 'pkg/TestB': 'pass' }, { 'pkg/TestA': 'pass', 'pkg/TestB': 'pass' }) }),
    cand('a2', { oldTests: twice({ 'pkg/TestA': 'fail', 'pkg/TestB': 'pass' }, { 'pkg/TestA': 'fail', 'pkg/TestB': 'pass' }) }),
    cand('a3', { oldTests: twice({ 'pkg/TestA': 'fail', 'pkg/TestB': 'pass' }, { 'pkg/TestA': 'skip', 'pkg/TestB': 'pass' }) }),
    cand('a4', { oldTests: [report({ 'pkg/TestA': 'fail', 'pkg/TestB': 'pass' })] })]));
  assert.deepEqual(['a1', 'a2', 'a3', 'a4'].map(id => row(selection, id).newFailures), [0, 1, 1, 1],
    'a skip is not a pass, and a single run that fails is not cleared by a run that never happened');
});

test('a missing test counts as failed, for old tests and writer tests', () => {
  const selection = selectAttempt(input([
    cand('a1', { oldTests: [report({ 'pkg/TestA': 'pass' })] }), cand('a2', { oldTests: null }), cand('a3', { oldTests: [report(null)] }),
    cand('a4', { oldTests: [] }), cand('a5', { writerTests: writes({ t1: 'pass' }) }), cand('a6', { writerTests: {} }),
    cand('a7', { writerTests: { w1: rounds({ t1: 'pass', t2: 'pass' }, 2) } }), cand('a8')]));
  assert.deepEqual(['a1', 'a2', 'a3', 'a4', 'a8'].map(id => row(selection, id).newFailures), [1, 2, 2, 2, 0]);
  assert.deepEqual(['a5', 'a6', 'a7', 'a8'].map(id => row(selection, id).passesAll), [false, false, false, true],
    'a missing result, a missing writer and fewer than 3 rounds never count as a pass');
  assert.deepEqual(['a6', 'a7', 'a8'].map(id => row(selection, id).writerShare), [0, 0, 1000]);
  assert.ok(row(selection, 'a5').writerShare > 0 && row(selection, 'a5').writerShare < 1000, 'a5 passes t1 but not the missing t2');
});

// Writer w1: t1 valid, t2 passes on base, t3 flaky on base, t4 unstable on a2, t5 passed by nobody, t6 passed only by a3, which does not build.
function writerCase() {
  const result = (t1, t2, t3, t4, t5, t6) => ({ t1, t2, t3, t4, t5, t6 });
  return input([
    cand('a1', { writerTests: writes(result('pass', 'pass', 'pass', 'pass', 'fail', 'fail')) }),
    cand('a2', { writerTests: { w1: rounds([result('pass', 'pass', 'pass', 'pass', 'fail', 'fail'), result('pass', 'pass', 'pass', 'fail', 'fail', 'fail'),
      result('pass', 'pass', 'pass', 'pass', 'fail', 'fail')]) } }),
    cand('a3', { build: broken, writerTests: { w1: rounds([result('pass', 'pass', 'pass', 'pass', 'fail', 'pass'), result('fail', 'pass', 'pass', 'pass', 'fail', 'pass'),
      result('pass', 'pass', 'pass', 'pass', 'fail', 'pass')]) } })], {
    writers: [{ id: 'w1', leak: 'clean', tests: ['t1', 't2', 't3', 't4', 't5', 't6'] }, { id: 'w2', leak: 'leak', tests: ['t1'] },
      { id: 'w3', leak: 'clean', tests: ['t1'] }] }, {
    writerTests: {
      w1: rounds([result('fail', 'pass', 'pass', 'fail', 'fail', 'fail'), result('fail', 'pass', 'fail', 'fail', 'fail', 'fail'),
        result('fail', 'pass', 'fail', 'fail', 'fail', 'fail')]),
      w2: rounds({ t1: 'fail' }), w3: rounds({ t1: 'fail' }, 2) } });
}

test('step 5 (writer tests): a test counts only when it fails 3 of 3 on base, is stable on every building attempt and passes on one', () => {
  const selection = selectAttempt(writerCase());
  assert.deepEqual(selection.checks.writerTests.failingOnBase, ['w1:t1', 'w1:t4', 'w1:t5', 'w1:t6']);
  assert.deepEqual(selection.checks.writerTests.valid, ['w1:t1'], 'a3 is unstable on t1, but a3 does not build, so it does not count');
  assert.deepEqual(['a1', 'a2', 'a3'].map(id => row(selection, id).writerShare), [1000, 1000, 0]);
  assert.deepEqual(['a1', 'a2'].map(id => row(selection, id).passesAll), [true, true]);
});

test('flaky base tests and unstable attempt tests are dropped with plain reasons', () => {
  assert.deepEqual(selectAttempt(writerCase()).checks.writerTests.dropped, [
    { id: 'w1:t2', reason: 'It passes on the original code.' },
    { id: 'w1:t3', reason: 'It is flaky on the original code.' },
    { id: 'w1:t4', reason: 'It is unstable on a2.' },
    { id: 'w1:t5', reason: 'No attempt that builds passes it.' },
    { id: 'w1:t6', reason: 'No attempt that builds passes it.' },
    { id: 'w2:t1', reason: 'Its writer w2 was flagged for copying hidden material.' },
    { id: 'w3:t1', reason: 'It did not run 3 times on the original code.' }]);
});

test('a writer test fails on the original code only with an explicit fail in every base round', () => {
  // t1 fails 3 of 3 times; t2 has no result in any round; t3 is skipped; t4 has no result in round 3; w2's report could not be read at all.
  const selection = selectAttempt(input([cand('a1', { writerTests: { w1: rounds({ t1: 'pass', t2: 'pass', t3: 'pass', t4: 'pass' }), w2: rounds({ u1: 'pass' }) } })], {
    writers: [{ id: 'w1', leak: 'clean', tests: ['t1', 't2', 't3', 't4'] }, { id: 'w2', leak: 'clean', tests: ['u1'] }] }, {
    writerTests: { w1: rounds([{ t1: 'fail', t3: 'skip', t4: 'fail' }, { t1: 'fail', t3: 'skip', t4: 'fail' }, { t1: 'fail', t3: 'skip' }]), w2: rounds(null) } }));
  assert.deepEqual(selection.checks.writerTests.failingOnBase, ['w1:t1']);
  assert.deepEqual(selection.checks.writerTests.valid, ['w1:t1']);
  const noResult = 'It did not give a result in every round on the original code.';
  assert.deepEqual(selection.checks.writerTests.dropped, ['w1:t2', 'w1:t3', 'w1:t4', 'w2:u1'].map(id => ({ id, reason: noResult })));
  // A mix of explicit results is still flaky, even when a round is missing too.
  const flaky = selectAttempt(input([cand('a1')], {}, { writerTests: { w1: rounds([{ t1: 'fail', t2: 'fail' }, { t1: 'pass', t2: 'fail' }, { t2: 'fail' }]) } }));
  assert.deepEqual(flaky.checks.writerTests.dropped, [{ id: 'w1:t1', reason: 'It is flaky on the original code.' }]);
});

test('a missing round or result on an attempt gives that attempt no credit, but does not make the test unstable', () => {
  const both = { t1: 'pass', t2: 'pass' };
  const selection = selectAttempt(input([cand('a1'), cand('a2', { writerTests: { w1: rounds([both, null, both]) } }),
    cand('a3', { writerTests: { w1: rounds([both, { t1: 'pass' }, both]) } }), cand('a4', { writerTests: { w1: rounds([both, { t1: 'pass', t2: 'skip' }, both]) } })]));
  assert.deepEqual(selection.checks.writerTests.valid, ['w1:t1', 'w1:t2']);
  assert.deepEqual(selection.checks.writerTests.dropped, []);
  assert.deepEqual(['a1', 'a2', 'a3', 'a4'].map(id => row(selection, id).writerShare), [1000, 0, 500, 500]);
  assert.deepEqual(['a1', 'a2', 'a3', 'a4'].map(id => row(selection, id).passesAll), [true, false, false, false]);
  // An explicit pass and an explicit fail on one attempt still drop the test.
  const unstable = selectAttempt(input([cand('a1'), cand('a2', { writerTests: { w1: rounds([both, { t1: 'fail', t2: 'pass' }, both]) } })]));
  assert.deepEqual(unstable.checks.writerTests.dropped, [{ id: 'w1:t1', reason: 'It is unstable on a2.' }]);
});

test('split weights: a test that splits the attempts counts up to twice, w = 1 + 4p(1-p)', () => {
  const pass = (...tests) => writes(Object.fromEntries(tests.map(t => [t, 'pass'])));
  const selection = selectAttempt(input([cand('a1', { writerTests: pass('t1', 't2', 't3') }), cand('a2', { writerTests: pass('t1', 't2') }),
    cand('a3', { writerTests: pass('t2') }), cand('a4', { writerTests: pass('t2') })],
  { writers: [{ id: 'w1', leak: 'clean', tests: ['t1', 't2', 't3'] }] }, { writerTests: writes({ t1: 'fail', t2: 'fail', t3: 'fail' }) }));
  // t1: p = 1/2 -> 2; t2: p = 1 -> 1; t3: p = 1/4 -> 1.75; total 4.75.
  assert.deepEqual(['a1', 'a2', 'a3', 'a4'].map(id => row(selection, id).writerShare), [1000, Math.round(3000000 / 4750), Math.round(1000000 / 4750), 211]);
  assert.deepEqual(['a1', 'a2', 'a3'].map(id => row(selection, id).score), [11000, 6320 + 1000, 2110 + 1000]);
});

test('step 6 (same behaviour): a different behaviour costs 10 points and blocks passesAll', () => {
  const selection = selectAttempt(input([cand('a1', { behaviour: { outcome: 'different', cases: 50, differing: 3 } }),
    cand('a2', { behaviour: { outcome: 'same', cases: 50, differing: 0 } }), cand('a3'), cand('a4', { behaviour: { outcome: 'not-run', cases: 0, differing: 0 } })]));
  assert.deepEqual(['a1', 'a2', 'a3', 'a4'].map(id => row(selection, id).score), [1000, 11000, 11000, 11000]);
  assert.deepEqual(['a1', 'a2', 'a3'].map(id => row(selection, id).passesAll), [false, true, true]);
  assert.ok(row(selection, 'a1').reasons.includes('It behaves differently on 3 of 50 compared cases.'));
  assert.notEqual(row(selection, 'a2').group, row(selection, 'a3').group, 'the behaviour outcome is part of the group signature');
  assert.equal(row(selection, 'a3').group, row(selection, 'a4').group, 'no behaviour check is the same as not-run');
});

test('step 7 (score and tier): whole thousandths, new failures capped at 4, 100 points between tiers', () => {
  const six = Object.fromEntries([1, 2, 3, 4, 5, 6].map(n => [`pkg/T${n}`, 'pass']));
  const selection = selectAttempt(input([cand('a1', { oldTests: [report(six)] }),
    cand('a2', { oldTests: [report({ ...six, 'pkg/T1': 'fail', 'pkg/T2': 'fail', 'pkg/T3': 'fail', 'pkg/T4': 'fail', 'pkg/T5': 'fail' })] }),
    cand('a3', { oldTests: [report(six)], brokeRule: true, build: broken, writerTests: writes({ t1: 'pass', t2: 'fail' }) })],
  {}, { oldTests: [report(six), report(six)] }));
  const a1 = row(selection, 'a1'), a2 = row(selection, 'a2'), a3 = row(selection, 'a3');
  assert.deepEqual([a1.score, a1.tier, a1.rankValue], [11000, 0, 11000]);
  assert.deepEqual([a2.newFailures, a2.score], [5, 10000 + Math.round(1000 / 6) - 20000], 'only 4 new failures cost points, the share still counts all 5');
  // a3 builds nothing, so only a1 and a2 decide which writer tests are valid: both pass t1 and t2 (p = 1, weight 1 each).
  assert.deepEqual([a3.writerShare, a3.score, a3.tier, a3.rankValue], [500, 5000 + 1000, 3, 6000 - 300000]);
  for (const entry of selection.ranking) for (const key of ['score', 'rankValue', 'writerShare', 'newFailures', 'tier'])
    assert.ok(Number.isSafeInteger(entry[key]), `${entry.id}.${key} is a whole number`);
  assert.ok(Number.isSafeInteger(selection.margin));
  assert.deepEqual(selection.rule, { version: 'select/1', weights: { writer: 10, oldPass: 1, newFailure: 5, newFailureCap: 4, behaviour: 10 },
    nearTie: 0.5, judgeTop: 4, judgeMinMargin: 0.1 });
  assert.ok(Object.isFrozen(SELECT_RULE) && Object.isFrozen(SELECT_RULE.weights));
});

test('step 8 (groups): equal pass/fail signatures over valid writer tests, broken old tests and behaviour form one group', () => {
  const selection = selectAttempt(input([cand('a1'), cand('a2', { strategy: 'small-steps' }),
    cand('a3', { oldTests: [report({ 'pkg/TestA': 'fail', 'pkg/TestB': 'pass' })] }), cand('a4', { oldTests: [report({ 'pkg/TestA': 'fail', 'pkg/TestB': 'pass' })] }),
    cand('a5', { writerTests: writes({ t1: 'pass', t2: 'fail' }) })]));
  const group = id => row(selection, id).group;
  assert.equal(group('a1'), group('a2'));
  assert.equal(group('a3'), group('a4'));
  assert.equal(new Set(['a1', 'a3', 'a5'].map(group)).size, 3);
  assert.deepEqual(selection.groups, [
    { id: 'g1', members: [...ids(selection).filter(id => ['a1', 'a2'].includes(id))], passesAll: true },
    { id: 'g2', members: [...ids(selection).filter(id => ['a3', 'a4'].includes(id))], passesAll: false },
    { id: 'g3', members: ['a5'], passesAll: false }]);
  assert.deepEqual(['a1', 'a3', 'a5'].map(id => row(selection, id).groupSize), [2, 2, 1]);
});

test('groups only break ties: a larger group never beats a higher score, but wins an equal one', () => {
  const higher = selectAttempt(input([cand('a1', { writerTests: writes({ t1: 'pass', t2: 'pass' }) }),
    ...['a2', 'a3', 'a4'].map(id => cand(id, { writerTests: writes({ t1: 'pass', t2: 'fail' }) }))]));
  assert.equal(higher.pick.id, 'a1');
  assert.deepEqual([row(higher, 'a1').groupSize, row(higher, 'a2').groupSize], [1, 3]);
  // b1 and b2 pass t1 only, b3 passes t2 only: p = 2/3 and 1/3 give equal weights, so all three score the same.
  const tied = input([cand('b1', { writerTests: writes({ t1: 'pass', t2: 'fail' }) }), cand('b2', { writerTests: writes({ t1: 'pass', t2: 'fail' }) }),
    cand('b3', { writerTests: writes({ t1: 'fail', t2: 'pass' }) })]);
  for (let n = 0; n < 10; n++) {
    const selection = selectAttempt({ ...tied, seed: `groups-${n}` });
    assert.equal(new Set(selection.ranking.map(entry => entry.score)).size, 1);
    assert.equal(ids(selection)[2], 'b3', 'the larger group wins the tie whatever the seed');
    assert.deepEqual(ids(selection).slice(0, 2), ['b1', 'b2'].sort(byHash(`groups-${n}`)));
  }
});

test('step 9 (judge off): no judge, or a disabled one, changes nothing and asks for nothing', () => {
  const attempts = [cand('a1'), cand('a2', { strategy: 'small-steps' }), cand('a3', { strategy: 'data-first' })];
  const none = selectAttempt(input(attempts));
  const disabled = selectAttempt(input(attempts, { judge: { enabled: false, votes: votesFor(['a1', 'a2', 'a3'], 'a3') } }));
  for (const selection of [none, disabled]) {
    assert.deepEqual(selection.judge, { enabled: false, applied: false, margin: null });
    assert.deepEqual(selection.needsJudge, []);
  }
  assert.deepEqual(withoutInputDigest(disabled), withoutInputDigest(none));
  assert.equal(none.confidence, 'high');
  const alone = selectAttempt(input([cand('a1'), cand('a2', { writerTests: writes({ t1: 'pass', t2: 'fail' }) })], { judge: { enabled: true } }));
  assert.deepEqual([alone.judge, alone.needsJudge, alone.pick.id], [{ enabled: true, applied: false, margin: null }, [], 'a1'],
    'with no attempt close to the best there is nothing to judge');
});

// j1 and j2 pass everything in one group; j3 passes everything with a checked behaviour (its own group); j4 is far behind.
function judgeCase(judge) {
  return input([cand('j1'), cand('j2', { strategy: 'small-steps' }), cand('j3', { strategy: 'data-first', behaviour: { outcome: 'same', cases: 20, differing: 0 } }),
    cand('j4', { strategy: 'mirror-existing', writerTests: writes({ t1: 'pass', t2: 'fail' }) })], { judge });
}

test('step 9 (judge on): complete votes in both orders re-order the near-tie block when the margin is clear', () => {
  const plain = selectAttempt(judgeCase({ enabled: false }));
  const [first, second] = ids(plain);
  assert.deepEqual(new Set([first, second]), new Set(['j1', 'j2']));
  assert.deepEqual(ids(plain).slice(2), ['j3', 'j4'], 'the larger group comes first among equal scores');
  const toOtherGroup = selectAttempt(judgeCase({ enabled: true, votes: votesFor(['j1', 'j2', 'j3'], 'j3') }));
  assert.deepEqual(toOtherGroup.judge, { enabled: true, applied: true, margin: 600 }, 'judge scores 0.9 against 0.3');
  assert.deepEqual(ids(toOtherGroup), ['j3', first, second, 'j4'], 'j4 is outside the block and keeps its place');
  assert.equal(toOtherGroup.confidence, 'medium', 'the judge left the group the tests chose');
  assert.ok(row(toOtherGroup, 'j3').reasons.includes('The judge put it in place 1 of the 3 closest attempts.'));
  assert.equal(toOtherGroup.margin, 0, 'the margin is still the rank-value gap');
  const withinGroup = selectAttempt(judgeCase({ enabled: true, votes: votesFor(['j1', 'j2', 'j3'], second) }));
  assert.deepEqual([withinGroup.pick.id, withinGroup.judge.applied, withinGroup.confidence], [second, true, 'high'],
    'the judge picked another member of the same group, so the tests and the judge agree');
});

test('step 9 (judge on): missing votes list the pairs still needed and change nothing', () => {
  const off = selectAttempt(judgeCase({ enabled: false }));
  const empty = selectAttempt(judgeCase({ enabled: true }));
  assert.deepEqual(empty.needsJudge, [['j1', 'j2'], ['j1', 'j3'], ['j2', 'j1'], ['j2', 'j3'], ['j3', 'j1'], ['j3', 'j2']]);
  assert.deepEqual(empty.judge, { enabled: true, applied: false, margin: null });
  assert.deepEqual([empty.ranking, empty.pick, empty.margin], [off.ranking, off.pick, off.margin]);
  assert.deepEqual([off.confidence, empty.confidence], ['high', 'medium'], 'high confidence needs the judge to have applied');
  const partial = selectAttempt(judgeCase({ enabled: true, votes: votesFor(['j1', 'j2', 'j3'], 'j3').filter(v => !(v.first === 'j2' && v.second === 'j3')) }));
  assert.deepEqual(partial.needsJudge, [['j2', 'j3']]);
  assert.deepEqual([partial.ranking, partial.judge.applied], [off.ranking, false]);
});

test('step 9 (judge on): votes that disagree between the two orders, or a margin below 0.1, change nothing', () => {
  const off = selectAttempt(judgeCase({ enabled: false }));
  const members = ['j1', 'j2', 'j3'];
  const positionBias = members.flatMap(first => members.filter(second => second !== first).map(second => ({ first, second, pFirst: 0.9 })));
  const biased = selectAttempt(judgeCase({ enabled: true, votes: positionBias }));
  assert.deepEqual([biased.judge, biased.ranking], [{ enabled: true, applied: false, margin: 0 }, off.ranking], 'a judge that always prefers the first shown says nothing');
  const slight = selectAttempt(judgeCase({ enabled: true, votes: votesFor(members, 'j3', 0.6, 0.5) }));
  assert.deepEqual([slight.judge, slight.ranking, slight.confidence], [{ enabled: true, applied: false, margin: 75 }, off.ranking, 'medium'],
    'judge scores 0.55 against 0.475');
});

test('step 10 (order and pick): rank value, then group size, then the seeded hash; one whole attempt goes out', () => {
  const attempts = [cand('a1'), cand('a2', { strategy: 'small-steps' }), cand('a3', { writerTests: writes({ t1: 'pass', t2: 'fail' }) }), cand('a4', { build: broken })];
  const selection = selectAttempt(input(attempts));
  const values = selection.ranking.map(entry => entry.rankValue);
  assert.deepEqual(values, [...values].sort((x, y) => y - x));
  assert.deepEqual(ids(selection), [...['a1', 'a2'].sort(byHash('demo-task')), 'a3', 'a4'], 'the seed defaults to the task id');
  const chosen = attempts.find(a => a.id === selection.pick.id);
  assert.deepEqual(selection.pick, { id: chosen.id, patchSha256: chosen.patch.sha256, patchBytes: chosen.patch.bytes, treeId: chosen.patch.treeId, commitId: chosen.patch.commitId });
  assert.deepEqual(selection.runnerUp, { id: ids(selection)[1], patchSha256: attempts.find(a => a.id === ids(selection)[1]).patch.sha256 });
  assert.deepEqual([selection.margin, selection.fallback, selection.confidence], [0, false, 'high']);
  assert.deepEqual(selection.passingStrategies, ['repeat', 'small-steps']);
  assert.deepEqual(withoutInputDigest(selectAttempt(input([...attempts].reverse()))), withoutInputDigest(selection), 'input order never decides');
});

test('the same output for 20 shuffles of the input', () => {
  const base = input([cand('a1'), cand('a2', { strategy: 'small-steps' }), cand('a3', { strategy: 'data-first', behaviour: { outcome: 'same', cases: 9, differing: 0 } }),
    cand('a4', { writerTests: { w1: rounds({ t1: 'pass', t2: 'fail' }), w2: rounds({ u1: 'pass' }) } }), cand('a5', { leak: 'leak' }), cand('a6', { build: broken }),
    cand('a7', { oldTests: [report({ 'pkg/TestA': 'fail', 'pkg/TestB': 'pass' }), report({ 'pkg/TestA': 'fail', 'pkg/TestB': 'pass' })] })], {
    writers: [{ id: 'w1', leak: 'clean', tests: ['t1', 't2'] }, { id: 'w2', leak: 'clean', tests: ['u1', 'u2'] }],
    judge: { enabled: true, votes: votesFor(['a1', 'a2', 'a3'], 'a3', 0.8, 0.3) } }, {
    writerTests: { w1: rounds({ t1: 'fail', t2: 'fail' }), w2: rounds({ u1: 'fail', u2: 'pass' }) } });
  for (const attempt of base.attempts) if (!attempt.writerTests.w2) attempt.writerTests.w2 = rounds({ u1: 'pass' });
  const expected = selectAttempt(base);
  assert.equal(expected.judge.applied, true);
  for (let n = 0; n < 20; n++) {
    const random = seeded(n + 1), copy = structuredClone(base);
    copy.attempts = shuffle(copy.attempts, random);
    copy.writers = shuffle(copy.writers, random).map(writer => ({ ...writer, tests: shuffle(writer.tests, random) }));
    copy.judge.votes = shuffle(copy.judge.votes, random);
    copy.base.oldTests = copy.base.oldTests.map(run => ({ ...run, results: reorderKeys(run.results, random) }));
    const selection = selectAttempt(copy);
    assert.deepEqual(withoutInputDigest(selection), withoutInputDigest(expected), `shuffle ${n}`);
  }
});

test('tie-break by seed: equal attempts are ordered by sha256(seed + NUL + id), never by input order', () => {
  const twins = input([cand('a1'), cand('a2'), cand('a3')]);
  const picks = new Set();
  for (let n = 0; n < 20; n++) {
    const seed = `seed-${n}`, expected = ['a1', 'a2', 'a3'].sort(byHash(seed));
    const selection = selectAttempt({ ...twins, seed });
    assert.deepEqual(ids(selection), expected);
    assert.equal(row(selection, 'a2').tieHash, sha256(`${seed}\0a2`));
    assert.deepEqual(ids(selectAttempt({ ...twins, seed, attempts: [...twins.attempts].reverse() })), expected);
    picks.add(selection.pick.id);
  }
  assert.equal(picks.size, 3, 'every attempt wins for some seed');
});

test('renaming strategies never changes the ranking', () => {
  const original = input([cand('a1', { strategy: 'repeat' }), cand('a2', { strategy: 'small-steps' }), cand('a3', { strategy: 'repeat', writerTests: writes({ t1: 'pass', t2: 'fail' }) }),
    cand('a4', { strategy: 'minimal-change', build: broken }), cand('a5', { strategy: 'data-first' })]);
  const names = { repeat: 'zz-last', 'small-steps': 'aa-first', 'minimal-change': 'mm-middle', 'data-first': 'a' };
  const renamed = structuredClone(original);
  for (const attempt of renamed.attempts) attempt.strategy = names[attempt.strategy];
  const before = selectAttempt(original), after = selectAttempt(renamed);
  for (const key of ['ranking', 'groups', 'pick', 'runnerUp', 'margin', 'confidence', 'fallback']) assert.deepEqual(after[key], before[key], key);
  assert.deepEqual(after.passingStrategies, before.passingStrategies.map(name => names[name]).sort());
});

test('nothing builds: the best attempt of tier 1 goes out as a fallback with low confidence', () => {
  const selection = selectAttempt(input([cand('a1', { build: broken }), cand('a2', { build: broken, oldTests: [report({ 'pkg/TestA': 'fail', 'pkg/TestB': 'pass' })] }),
    cand('a3', { build: { ...ok, timedOut: true }, strategy: 'small-steps' })], { limitsHit: true }));
  assert.equal(selection.pick.id, ['a1', 'a3'].sort(byHash('demo-task'))[0]);
  assert.deepEqual(selection.ranking.map(entry => entry.tier), [1, 1, 1]);
  assert.deepEqual([selection.fallback, selection.confidence, selection.incomplete], [true, 'low', true]);
  assert.deepEqual(selection.checks.writerTests.valid, []);
});

test('all excluded: nothing is picked', () => {
  for (const attempts of [[cand('a1', { leak: 'leak' }), cand('a2', { patch: null })], []]) {
    const selection = selectAttempt(input(attempts));
    assert.deepEqual([selection.pick, selection.runnerUp, selection.margin, selection.fallback, selection.confidence], [null, null, null, false, 'low']);
    assert.deepEqual([selection.groups, selection.passingStrategies], [[], []]);
    assert.ok(selection.ranking.every(entry => !entry.eligible));
  }
});

test('zero valid writer tests: no attempt passes everything and confidence is never high', () => {
  const noWriters = selectAttempt(input([cand('a1', { writerTests: {} }), cand('a2', { strategy: 'small-steps', writerTests: {} })], { writers: [] }, { writerTests: {} }));
  const allDropped = selectAttempt(input([cand('a1'), cand('a2', { strategy: 'small-steps' })], {}, { writerTests: writes({ t1: 'pass', t2: 'pass' }) }));
  for (const selection of [noWriters, allDropped]) {
    assert.deepEqual(selection.checks.writerTests.valid, []);
    assert.ok(selection.ranking.every(entry => entry.passesAll === false));
    assert.deepEqual([selection.fallback, selection.confidence, selection.passingStrategies], [true, 'low', []]);
    assert.equal(row(selection, 'a1').groupSize, 2, 'the two attempts still agree with each other');
  }
  assert.ok(row(noWriters, 'a1').reasons.includes('There is no valid writer test to check it with.'));
});

test('decisionDigest is stable, free of times and durations, and covers the whole decision', () => {
  const candidates = judgeCase({ enabled: true, votes: votesFor(['j1', 'j2', 'j3'], 'j3') });
  const selection = selectAttempt(candidates);
  const { inputDigest, decisionDigest, ...decision } = selection;
  assert.equal(decisionDigest, contentDigest(decision));
  assert.equal(inputDigest, contentDigest(candidates));
  assert.deepEqual(selectAttempt(structuredClone(candidates)), selection);
  const slower = JSON.parse(JSON.stringify(candidates).replace(/"wallMs":\d+/g, '"wallMs":987654'));
  const again = selectAttempt(slower);
  assert.equal(again.decisionDigest, decisionDigest, 'durations never reach the decision');
  assert.notEqual(again.inputDigest, inputDigest);
  assert.doesNotMatch(JSON.stringify(decision), /wallMs|\d{4}-\d\d-\d\dT\d\d:|"[A-Za-z]*(At|Ms|Time)"/);
  const reseeded = selectAttempt({ ...candidates, seed: 'another-seed' });
  assert.notEqual(reseeded.decisionDigest, decisionDigest, 'the seed is part of the decision through the tie hashes');
});

test('strict input: unknown fields anywhere, grades and self-reports are refused with SWARM_SCHEMA', () => {
  const changes = [
    c => { c.grade = 1; }, c => { c.base.reward = 1; }, c => { c.base.build[0].stdout = 'ok'; }, c => { c.base.oldTests[0].passed = 2; },
    c => { c.base.writerTests.w1[0].reward = 1; }, c => { c.writers[0].selfReport = 'all good'; }, c => { c.attempts[0].selfReport = 'done'; },
    c => { c.attempts[0].grade = 1; }, c => { c.attempts[0].patch.path = 'x.patch'; }, c => { c.attempts[0].build.note = 'fine'; },
    c => { c.attempts[0].oldTests[0].extra = 1; }, c => { c.attempts[0].writerTests.w1[1].reward = 1; },
    c => { c.attempts[0].behaviour = { outcome: 'same', cases: 1, differing: 0, grade: 1 }; },
    c => { c.judge = { enabled: true, model: 'x' }; }, c => { c.judge = { enabled: true, votes: [{ first: 'a1', second: 'a2', pFirst: 0.5, why: 'x' }] }; },
    c => { c.attempts[0].writerTests.w9 = []; }, c => { c.base.writerTests.w9 = []; }];
  for (const [index, change] of changes.entries()) {
    const candidates = input([cand('a1'), cand('a2')]);
    change(candidates);
    assert.throws(() => selectAttempt(candidates), error => error.code === 'SWARM_SCHEMA' && /unknown (field|writer)/.test(error.message), `change ${index}`);
  }
  assert.throws(() => selectAttempt({ ...input([cand('a1')]), grade: 1 }), { code: 'SWARM_SCHEMA', message: 'candidates has an unknown field: grade.' });
});

test('strict input: wrong schemas, values and duplicates are refused; a non-object is a TypeError', () => {
  const bad = [
    c => { c.schema = 'factory.swarm.candidates/2'; }, c => { c.schema = 'factory.swarm.selection/1'; }, c => { delete c.schema; },
    c => { c.taskId = ' spaced'; }, c => { c.seed = 7; }, c => { c.seed = undefined; }, c => { c.limitsHit = 'yes'; }, c => { delete c.writers; },
    c => { c.attempts[1].id = 'a1'; }, c => { c.attempts[0].id = 'A1'; }, c => { c.attempts[0].status = 'done'; }, c => { c.attempts[0].leak = 'maybe'; },
    c => { c.attempts[0].patch.sha256 = 'ABC'; }, c => { c.attempts[0].patch.sha256 = [sha256('x')]; }, c => { c.attempts[0].patch.bytes = -1; },
    c => { c.attempts[0].patch.treeId = 'tree'; }, c => { c.attempts[0].wave = 1.5; }, c => { c.attempts[0].strategy = ''; },
    c => { c.attempts[0].brokeRule = 'no'; }, c => { c.attempts[0].oldTests[0].results['pkg/TestA'] = 'passed'; },
    c => { c.attempts[0].oldTests[0].wallMs = -1; }, c => { c.attempts[0].build.exitCode = '0'; }, c => { c.attempts[0].oldTests = {}; },
    c => { c.attempts[0].behaviour = { outcome: 'odd', cases: 1, differing: 0 }; }, c => { c.attempts[0].behaviour = { outcome: 'different', cases: 2, differing: 3 }; },
    c => { c.writers.push({ id: 'w1', leak: 'clean', tests: [] }); },
    c => { c.writers[0].tests = ['t1', 't1']; }, c => { c.writers[0].tests = ['x'.repeat(513)]; },
    c => { c.judge = { enabled: 'yes' }; }, c => { c.judge = { enabled: true, votes: [{ first: 'a1', second: 'a9', pFirst: 0.5 }] }; },
    c => { c.judge = { enabled: true, votes: [{ first: 'a1', second: 'a1', pFirst: 0.5 }] }; },
    c => { c.judge = { enabled: true, votes: [{ first: 'a1', second: 'a2', pFirst: 1.5 }] }; },
    c => { c.judge = { enabled: true, votes: [{ first: 'a1', second: 'a2', pFirst: 0.5 }, { first: 'a1', second: 'a2', pFirst: 0.6 }] }; },
    c => { c.base = Object.assign(Object.create({ inherited: true }), c.base); }];
  for (const [index, change] of bad.entries()) {
    const candidates = input([cand('a1'), cand('a2')]);
    change(candidates);
    assert.throws(() => selectAttempt(candidates), { code: 'SWARM_SCHEMA' }, `change ${index}`);
  }
  for (const value of [null, undefined, 'candidates', [], 7]) assert.throws(() => selectAttempt(value), TypeError);
});

test('hand-made fixtures give their stored results and decisionDigest', () => {
  const names = readdirSync(fixtures).filter(name => name.endsWith('.candidates.json')).sort();
  assert.ok(names.length >= 4);
  for (const name of names) {
    const candidates = JSON.parse(readFileSync(fixtures + name, 'utf8'));
    const expected = JSON.parse(readFileSync(fixtures + name.replace('.candidates.json', '.expected.json'), 'utf8'));
    const selection = selectAttempt(candidates);
    const actual = { ...selection, pick: selection.pick?.id ?? null, runnerUp: selection.runnerUp?.id ?? null, order: ids(selection) };
    for (const [key, value] of Object.entries(expected)) assert.deepEqual(actual[key], value, `${name}: ${key}`);
  }
});

// Picker inputs recorded by the first passing dry run (two DeepSWE tasks through Pier, a repeat of
// task 1 and a single-attempt run). Each must still give the decision that was sealed for it.
// Task 1 and its repeat differ in timings only, so they must share one decision fingerprint.
test('recorded dry-run inputs give the decision that was sealed for them', () => {
  const folder = fixtures + 'recorded/';
  const names = readdirSync(folder).filter(name => name.endsWith('.candidates.json.gz')).sort();
  assert.ok(names.length >= 4);
  for (const name of names) {
    const candidates = JSON.parse(gunzipSync(readFileSync(folder + name)).toString('utf8'));
    const expected = JSON.parse(readFileSync(folder + name.replace('.candidates.json.gz', '.expected.json'), 'utf8'));
    const selection = selectAttempt(candidates);
    assert.equal(selection.decisionDigest, expected.decisionDigest, `${name}: decisionDigest`);
    assert.equal(selection.pick?.id ?? null, expected.pick, `${name}: pick`);
    for (const key of ['confidence', 'fallback', 'incomplete']) assert.equal(selection[key], expected[key], `${name}: ${key}`);
  }
  const digest = name => JSON.parse(readFileSync(folder + name, 'utf8')).decisionDigest;
  assert.equal(digest('task1.expected.json'), digest('task1-repeat.expected.json'));
});
