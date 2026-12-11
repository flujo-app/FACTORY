import { contentDigest, sha256 } from './artifacts.mjs';

// The picker: one pure function ranks the attempts at one task and picks one whole attempt.
// Scores are whole numbers in thousandths, so the output is the same on every Node version and platform.
export const SELECT_RULE = Object.freeze({
  version: 'select/2',
  weights: Object.freeze({ writer: 10, oldPass: 1, newFailure: 5, newFailureCap: 4, behaviour: 10 }),
  nearTie: 0.5, judgeTop: 4, judgeMinMargin: 0.1,
  tieOrder: Object.freeze(['rankValue', 'groupSize', 'patchBytes', 'tieHash']) });

const TIER_STEP = 100 * 1000;   // 100 points between tiers, more than any score can make up
const ID = /^[a-z][a-z0-9_-]{0,31}$/, TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const SHA256 = /^[0-9a-f]{64}$/, GIT_ID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
const STATUS = ['submitted', 'limit', 'stuck', 'timeout', 'error', 'infra-failed'], LEAK = ['clean', 'suspect', 'leak', 'not-run'];
const OUTCOME = ['pass', 'fail', 'skip'], BEHAVIOUR = ['same', 'different', 'not-run'];

const schemaError = message => Object.assign(new Error(message), { code: 'SWARM_SCHEMA' });
const need = (ok, message) => { if (!ok) throw schemaError(message); };
const matches = (value, pattern) => typeof value === 'string' && pattern.test(value);
const isTestId = value => typeof value === 'string' && value.length <= 512;
const byText = (x, y) => x < y ? -1 : x > y ? 1 : 0;

function record(value, where) {
  need(value !== null && typeof value === 'object' && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value)), `${where} must be an object.`);
  return value;
}
// Unknown fields are refused everywhere, so a grade or a self-report cannot slip into the picker.
function fields(value, where, required, optional = []) {
  record(value, where);
  for (const key of Object.keys(value)) need(required.includes(key) || optional.includes(key), `${where} has an unknown field: ${key}.`);
  for (const key of required) need(Object.hasOwn(value, key), `${where} is missing the field ${key}.`);
  return value;
}
function list(value, where) { need(Array.isArray(value), `${where} must be a list.`); return value; }
function runs(value, where, withResults) {
  list(value, where).forEach((run, index) => {
    const at = `${where}[${index}]`;
    fields(run, at, withResults ? ['exitCode', 'timedOut', 'wallMs', 'results'] : ['exitCode', 'timedOut', 'wallMs']);
    need(run.exitCode === null || Number.isSafeInteger(run.exitCode), `${at}.exitCode must be a whole number or null.`);
    need(typeof run.timedOut === 'boolean', `${at}.timedOut must be true or false.`);
    need(Number.isSafeInteger(run.wallMs) && run.wallMs >= 0, `${at}.wallMs must be a whole number of milliseconds.`);
    if (!withResults || run.results === null) return;
    for (const [id, outcome] of Object.entries(record(run.results, `${at}.results`)))
      need(isTestId(id) && OUTCOME.includes(outcome), `${at}.results needs test ids of at most 512 characters with pass, fail or skip.`);
  });
}
function writerRuns(value, where, writerIds) {
  for (const [id, rounds] of Object.entries(record(value, where))) {
    need(writerIds.has(id), `${where} names an unknown writer: ${id}.`);
    runs(rounds, `${where}.${id}`, true);
  }
}

function validate(c) {
  if (c === null || typeof c !== 'object' || Array.isArray(c)) throw new TypeError('selectAttempt needs a candidates object.');
  need(c.schema === 'factory.swarm.candidates/1', 'The input must have the schema factory.swarm.candidates/1.');
  fields(c, 'candidates', ['schema', 'taskId', 'base', 'writers', 'attempts'], ['seed', 'limitsHit', 'judge']);
  need(matches(c.taskId, TASK_ID), 'candidates.taskId is not a valid task id.');
  if (Object.hasOwn(c, 'seed')) need(typeof c.seed === 'string' && c.seed.length <= 512, 'candidates.seed must be text of at most 512 characters.');
  if (Object.hasOwn(c, 'limitsHit')) need(typeof c.limitsHit === 'boolean', 'candidates.limitsHit must be true or false.');
  const writerIds = new Set();
  list(c.writers, 'candidates.writers').forEach((writer, index) => {
    const where = `candidates.writers[${index}]`;
    fields(writer, where, ['id', 'leak', 'tests']);
    need(matches(writer.id, ID) && !writerIds.has(writer.id), `${where}.id must be a new id such as w1.`);
    writerIds.add(writer.id);
    need(LEAK.includes(writer.leak), `${where}.leak must be one of ${LEAK.join(', ')}.`);
    const tests = list(writer.tests, `${where}.tests`);
    need(tests.every(isTestId) && new Set(tests).size === tests.length, `${where}.tests must be different test ids of at most 512 characters.`);
  });
  const base = fields(c.base, 'candidates.base', ['build', 'oldTests', 'writerTests']);
  if (base.build !== null) runs(base.build, 'candidates.base.build', false);
  if (base.oldTests !== null) runs(base.oldTests, 'candidates.base.oldTests', true);
  writerRuns(base.writerTests, 'candidates.base.writerTests', writerIds);
  const attemptIds = new Set();
  list(c.attempts, 'candidates.attempts').forEach((attempt, index) => {
    const where = `candidates.attempts[${index}]`;
    fields(attempt, where, ['id', 'strategy', 'wave', 'status', 'patch', 'brokeRule', 'leak', 'applies', 'build', 'oldTests', 'writerTests'], ['behaviour']);
    need(matches(attempt.id, ID) && !attemptIds.has(attempt.id), `${where}.id must be a new id such as a1.`);
    attemptIds.add(attempt.id);
    need(typeof attempt.strategy === 'string' && attempt.strategy.length >= 1 && attempt.strategy.length <= 64, `${where}.strategy must be a label of 1 to 64 characters.`);
    need(Number.isSafeInteger(attempt.wave) && attempt.wave >= 0, `${where}.wave must be a whole number.`);
    need(STATUS.includes(attempt.status), `${where}.status must be one of ${STATUS.join(', ')}.`);
    if (attempt.patch !== null) {
      const patch = fields(attempt.patch, `${where}.patch`, ['sha256', 'bytes', 'treeId', 'commitId']);
      need(matches(patch.sha256, SHA256) && Number.isSafeInteger(patch.bytes) && patch.bytes >= 0 && matches(patch.treeId, GIT_ID)
        && matches(patch.commitId, GIT_ID), `${where}.patch needs a sha256, a byte count and git tree and commit ids.`);
    }
    need(typeof attempt.brokeRule === 'boolean' && typeof attempt.applies === 'boolean', `${where}.brokeRule and applies must be true or false.`);
    need(LEAK.includes(attempt.leak), `${where}.leak must be one of ${LEAK.join(', ')}.`);
    if (attempt.build !== null) runs([attempt.build], `${where}.build`, false);
    if (attempt.oldTests !== null) runs(attempt.oldTests, `${where}.oldTests`, true);
    writerRuns(attempt.writerTests, `${where}.writerTests`, writerIds);
    if (Object.hasOwn(attempt, 'behaviour')) {
      const behaviour = fields(attempt.behaviour, `${where}.behaviour`, ['outcome', 'cases', 'differing']);
      need(BEHAVIOUR.includes(behaviour.outcome) && [behaviour.cases, behaviour.differing].every(n => Number.isSafeInteger(n) && n >= 0)
        && behaviour.differing <= behaviour.cases, `${where}.behaviour needs an outcome (same, different or not-run) and whole-number counts, differing at most cases.`);
    }
  });
  if (!Object.hasOwn(c, 'judge')) return;
  fields(c.judge, 'candidates.judge', ['enabled'], ['votes']);
  need(typeof c.judge.enabled === 'boolean', 'candidates.judge.enabled must be true or false.');
  if (!Object.hasOwn(c.judge, 'votes')) return;
  const pairs = new Set();
  list(c.judge.votes, 'candidates.judge.votes').forEach((vote, index) => {
    const where = `candidates.judge.votes[${index}]`;
    fields(vote, where, ['first', 'second', 'pFirst']);
    need(attemptIds.has(vote.first) && attemptIds.has(vote.second) && vote.first !== vote.second, `${where} must name two different attempts.`);
    need(Number.isFinite(vote.pFirst) && vote.pFirst >= 0 && vote.pFirst <= 1, `${where}.pFirst must be a number from 0 to 1.`);
    need(!pairs.has(vote.first + '\0' + vote.second), `${where} repeats a vote for the same pair in the same order.`);
    pairs.add(vote.first + '\0' + vote.second);
  });
}

const outcome = (run, id) => run.results !== null && Object.hasOwn(run.results, id) ? run.results[id] : 'missing';
const passes = (run, id) => outcome(run, id) === 'pass';
const roundsOf = (map, writerId) => Object.hasOwn(map, writerId) ? map[writerId] : [];
// One writer test over its rounds: 'pass' or 'fail' when 3 or more rounds all give it, 'mixed' when a pass and
// a fail disagree, 'missing' when a round or its result is missing. Missing proves nothing: on an attempt it
// counts as not passed, on the original code it is not a failure.
function roundsResult(rounds, test) {
  const seen = rounds.map(run => outcome(run, test));
  if (seen.includes('pass') && seen.includes('fail')) return 'mixed';
  return rounds.length >= 3 && seen.every(result => result === seen[0]) && ['pass', 'fail'].includes(seen[0]) ? seen[0] : 'missing';
}
const ran = run => run.exitCode === 0 && !run.timedOut;

/** Ranks the attempts of one task and picks one whole attempt: factory.swarm.candidates/1 -> factory.swarm.selection/1. */
export function selectAttempt(candidates) {
  validate(candidates);
  const c = candidates, { weights } = SELECT_RULE, seed = c.seed ?? c.taskId;

  // 1. Sanity. Excluded attempts stay in the ranking and are never picked. 2. Stripping was done before.
  const rows = [...c.attempts].sort((x, y) => byText(x.id, y.id)).map(a => ({ a, id: a.id, tieHash: sha256(seed + '\0' + a.id),
    excluded: a.leak === 'leak' ? 'leak' : a.patch === null ? 'no-patch' : a.patch.bytes === 0 ? 'empty' : !a.applies ? 'does-not-apply' : null }));
  const eligible = rows.filter(r => !r.excluded);

  // 3. Build: active when the base needs no proof or both base runs worked.
  const baseBuild = c.base.build, buildActive = baseBuild !== null && (baseBuild.length === 0 || baseBuild.length >= 2 && baseBuild.every(ran));
  for (const r of rows) r.builds = !buildActive || (r.a.build !== null && ran(r.a.build));

  // 4. Old tests: stable = passes in every base run. A new failure fails in every run the attempt has; a missing test fails.
  const baseOld = c.base.oldTests, skipped = reason => ({ status: 'skipped', stable: [], reason });
  let old;
  if (baseOld === null) old = skipped('There is no old-test command.');
  else if (baseOld.length < 2 || baseOld.some(run => run.results === null)) old = skipped('The old tests did not give two readable reports on the original code.');
  else {
    const stable = Object.keys(baseOld[0].results).filter(id => baseOld.every(run => passes(run, id))).sort(byText);
    old = stable.length ? { status: 'active', stable } : skipped('No old test passes in both runs on the original code.');
  }
  for (const r of rows) {
    const attemptRuns = r.a.oldTests ?? [];
    r.failedOld = new Set(old.stable.filter(id => attemptRuns.every(run => !passes(run, id))));
  }

  // 5. Writer tests: fail 3 of 3 on base, stable on every eligible building attempt, passed by at least one of them.
  const building = eligible.filter(r => r.builds), failingOnBase = [], valid = [], dropped = [];
  for (const writer of c.writers) for (const test of writer.tests) {
    const id = `${writer.id}:${test}`, drop = reason => dropped.push({ id, reason });
    if (writer.leak === 'leak') { drop(`Its writer ${writer.id} was flagged for copying hidden material.`); continue; }
    const onBase = roundsOf(c.base.writerTests, writer.id);
    if (onBase.length < 3) { drop('It did not run 3 times on the original code.'); continue; }
    const baseResult = roundsResult(onBase, test);
    if (baseResult !== 'fail') {
      drop({ pass: 'It passes on the original code.', mixed: 'It is flaky on the original code.' }[baseResult] ?? 'It did not give a result in every round on the original code.');
      continue;
    }
    failingOnBase.push(id);
    const results = building.map(r => [r.id, roundsResult(roundsOf(r.a.writerTests, writer.id), test)]);
    const unstable = results.filter(([, result]) => result === 'mixed').map(([attemptId]) => attemptId);
    if (unstable.length) { drop(`It is unstable on ${unstable.join(', ')}.`); continue; }
    const k = results.filter(([, result]) => result === 'pass').length, n = results.length;
    if (k === 0) { drop('No attempt that builds passes it.'); continue; }
    valid.push({ id, writer: writer.id, test, weight: 1000 + Math.round(4000 * k * (n - k) / (n * n)) });   // w = 1 + 4p(1-p)
  }
  valid.sort((x, y) => byText(x.id, y.id)); failingOnBase.sort(byText); dropped.sort((x, y) => byText(x.id, y.id));
  const totalWeight = valid.reduce((sum, t) => sum + t.weight, 0);

  // 6. Behaviour, 7. score and tier.
  for (const r of rows) {
    r.writerPass = valid.map(t => roundsResult(roundsOf(r.a.writerTests, t.writer), t.test) === 'pass');
    const passedWeight = valid.reduce((sum, t, index) => sum + (r.writerPass[index] ? t.weight : 0), 0);
    r.writerShare = totalWeight ? Math.round(1000 * passedWeight / totalWeight) : 0;
    r.newFailures = r.failedOld.size;
    const stable = old.stable.length, oldPassShare = stable ? Math.round(1000 * (stable - r.newFailures) / stable) : 0;
    r.different = r.a.behaviour?.outcome === 'different';
    r.score = weights.writer * r.writerShare + weights.oldPass * oldPassShare
      - 1000 * weights.newFailure * Math.min(r.newFailures, weights.newFailureCap) - 1000 * weights.behaviour * (r.different ? 1 : 0);
    r.tier = (r.a.brokeRule ? 2 : 0) + (r.builds ? 0 : 1);
    r.rankValue = r.score - TIER_STEP * r.tier;
    r.passesAll = !r.excluded && r.builds && r.newFailures === 0 && valid.length >= 1 && r.writerPass.every(Boolean) && !r.different;
  }

  // 8. Groups: the same pass/fail signature over valid writer tests, old tests some attempt broke, and behaviour.
  const splitOld = old.stable.filter(id => eligible.some(r => r.failedOld.has(id)));
  const sizes = new Map();
  for (const r of eligible) {
    r.signature = contentDigest({ writer: r.writerPass, old: splitOld.map(id => !r.failedOld.has(id)), behaviour: r.a.behaviour?.outcome ?? 'not-run' });
    sizes.set(r.signature, (sizes.get(r.signature) ?? 0) + 1);
  }
  for (const r of rows) r.groupSize = r.excluded ? 0 : sizes.get(r.signature);

  // 10. Order: rank value, then group size, then the smaller change (fewer bytes in the stripped patch), then the
  // seeded hash. Never input order. Eligible attempts always have a patch.
  const order = [...eligible].sort((x, y) => y.rankValue - x.rankValue || y.groupSize - x.groupSize
    || x.a.patch.bytes - y.a.patch.bytes || byText(x.tieHash, y.tieHash));
  // The tie log describes this order, before any judge re-ordering: every neighbour pair with equal rank value and
  // the first key after the rank value that tells them apart.
  const tieKey = (x, y) => x.groupSize !== y.groupSize ? 'group-size' : x.a.patch.bytes !== y.a.patch.bytes ? 'smaller-change' : 'seeded-hash';
  const tiePairs = [];
  for (let index = 0; index + 1 < order.length; index++) {
    const [above, below] = [order[index], order[index + 1]];
    if (above.rankValue === below.rankValue) tiePairs.push({ above, below, decidedBy: tieKey(above, below) });
  }
  for (const { above, below, decidedBy } of tiePairs) {
    above.tieLine = {
      'group-size': `It ties with ${below.id} on score and has the larger group (${above.groupSize} against ${below.groupSize}).`,
      'smaller-change': `It ties with ${below.id} on score and group size and has the smaller change (${above.a.patch.bytes} bytes against ${below.a.patch.bytes}).`,
      'seeded-hash': `It ties with ${below.id} on score, group size and change size; the seeded tie-break puts it first.`,
    }[decidedBy];
  }

  // 9. Judge (off unless enabled): re-orders the near-tie block only with every vote in both orders and a clear margin.
  const judgeOn = c.judge?.enabled === true, judge = { enabled: judgeOn, applied: false, margin: null }, needsJudge = [];
  let block = [], kept = false;
  if (judgeOn && order.length) {
    block = order.filter(r => r.tier === order[0].tier && order[0].rankValue - r.rankValue <= Math.round(SELECT_RULE.nearTie * 1000))
      .slice(0, SELECT_RULE.judgeTop);
    const votes = new Map((c.judge.votes ?? []).map(v => [v.first + '\0' + v.second, Math.round(v.pFirst * 1000)]));
    const vote = (x, y) => votes.get(x.id + '\0' + y.id);
    for (const x of block) for (const y of block) if (x !== y && vote(x, y) === undefined) needsJudge.push([x.id, y.id]);
    needsJudge.sort((p, q) => byText(p[0], q[0]) || byText(p[1], q[1]));
    if (block.length >= 2 && needsJudge.length === 0) {
      for (const x of block) x.judgeScore = Math.round(block.reduce((sum, y) => y === x ? sum : sum + vote(x, y) + 1000 - vote(y, x), 0) / (2 * (block.length - 1)));
      const judged = [...block].sort((x, y) => y.judgeScore - x.judgeScore || block.indexOf(x) - block.indexOf(y));
      judge.margin = judged[0].judgeScore - judged[1].judgeScore;
      if (judge.margin >= Math.round(SELECT_RULE.judgeMinMargin * 1000)) {
        judge.applied = true;
        kept = judged[0].signature === block[0].signature;   // the judge's choice stays in the group the tests chose
        order.splice(0, block.length, ...judged);
        judged.forEach((r, index) => { r.judgePlace = index + 1; });
      }
    }
  }

  const groupIds = new Map(), groups = [];
  for (const r of order) {
    if (!groupIds.has(r.signature)) {
      groupIds.set(r.signature, `g${groupIds.size + 1}`);
      const members = order.filter(m => m.signature === r.signature);
      groups.push({ id: groupIds.get(r.signature), members: members.map(m => m.id), passesAll: members.every(m => m.passesAll) });
    }
    r.group = groupIds.get(r.signature);
  }
  const excluded = rows.filter(r => r.excluded).sort((x, y) => y.rankValue - x.rankValue || byText(x.tieHash, y.tieHash));
  for (const r of excluded) r.group = 'excluded';

  // Pick one whole attempt. Confidence: high needs 2+ passing tier-0 members from 2+ strategies in the pick's group.
  const [pick = null, runnerUp = null] = order;
  const fallback = pick !== null && !(pick.tier === 0 && pick.passesAll);
  let confidence = 'low';
  if (pick && !fallback) {
    const mates = order.filter(r => r.group === pick.group && r.tier === 0 && r.passesAll);
    const clear = mates.length >= 2 && new Set(mates.map(r => r.a.strategy)).size >= 2 && (!judgeOn || judge.applied && kept);
    confidence = clear ? 'high' : 'medium';
  }

  // What put the pick first. A tie-break against a runner-up of another behaviour group caps confidence at medium.
  let decidedBy = null, tieBreak = null;
  if (pick && !runnerUp) decidedBy = 'only-candidate';
  else if (pick && judge.applied) decidedBy = 'judge';
  else if (pick && pick.rankValue !== runnerUp.rankValue) decidedBy = pick.rankValue - runnerUp.rankValue >= TIER_STEP ? 'tier' : 'score';
  else if (pick) {
    decidedBy = tieKey(pick, runnerUp);
    const both = value => [value(pick), value(runnerUp)];
    tieBreak = { pick: pick.id, runnerUp: runnerUp.id, decidedBy, sameGroup: pick.signature === runnerUp.signature,
      groupSize: both(r => r.groupSize), patchBytes: both(r => r.a.patch.bytes), tieHash: both(r => r.tieHash) };
  }
  if (tieBreak && !tieBreak.sameGroup && ['smaller-change', 'seeded-hash'].includes(decidedBy) && confidence !== 'low') {
    confidence = 'medium';
    pick.capLine = 'Confidence is at most medium because a tie-break chose between attempts that behave differently on the checks.';
  }
  const tieSet = pick ? order.filter(r => r.rankValue === pick.rankValue && r.groupSize === pick.groupSize
    && r.a.patch.bytes === pick.a.patch.bytes).map(r => r.id).sort(byText) : [];
  const passingStrategies = [...new Set(order.filter(r => r.tier === 0 && r.passesAll).map(r => r.a.strategy))].sort(byText);

  const reasons = r => {
    const out = [], a = r.a, n = r.newFailures, passed = r.writerPass.filter(Boolean).length;
    if (a.leak === 'leak') out.push('Excluded: the leak check found copied hidden material.');
    if (a.patch === null) out.push('Excluded: it has no committed change.');
    else if (a.patch.bytes === 0) out.push('Excluded: its committed change is empty.');
    else if (!a.applies) out.push('Excluded: its change does not apply to the original code.');
    if (a.brokeRule) out.push('It changed existing tests, test settings or CI files, so it ranks below attempts that did not.');
    if (buildActive) out.push(r.builds ? 'It builds.' : 'It does not build.');
    if (old.status === 'active') out.push(n ? `It breaks ${n} old test${n === 1 ? ' that passes' : 's that pass'} on the original code.` : 'It keeps every old test that passes on the original code.');
    out.push(valid.length ? `It passes ${passed} of ${valid.length} valid writer tests.` : 'There is no valid writer test to check it with.');
    if (r.different) out.push(`It behaves differently on ${a.behaviour.differing} of ${a.behaviour.cases} compared cases.`);
    if (r.tieLine) out.push(r.tieLine);
    if (r.judgePlace) out.push(`The judge put it in place ${r.judgePlace} of the ${block.length} closest attempts.`);
    if (r.capLine) out.push(r.capLine);
    return out;
  };
  const entry = r => ({ id: r.id, eligible: !r.excluded, ...(r.excluded ? { excludedBecause: r.excluded } : {}),
    tier: r.tier, score: r.score, rankValue: r.rankValue, passesAll: r.passesAll, newFailures: r.newFailures, writerShare: r.writerShare,
    group: r.group, groupSize: r.groupSize, patchBytes: r.a.patch?.bytes ?? null, tieHash: r.tieHash, reasons: reasons(r) });

  const selection = {
    schema: 'factory.swarm.selection/1', taskId: c.taskId,
    rule: { ...SELECT_RULE, weights: { ...SELECT_RULE.weights }, tieOrder: [...SELECT_RULE.tieOrder] },
    pick: pick && { id: pick.id, patchSha256: pick.a.patch.sha256, patchBytes: pick.a.patch.bytes, treeId: pick.a.patch.treeId, commitId: pick.a.patch.commitId },
    runnerUp: runnerUp && { id: runnerUp.id, patchSha256: runnerUp.a.patch.sha256 },
    margin: runnerUp ? pick.rankValue - runnerUp.rankValue : null,   // below 0 only when the judge re-ordered
    decidedBy, tieSet,
    ties: tiePairs.map(({ above, below, decidedBy: key }) => ({ above: above.id, below: below.id, decidedBy: key })), tieBreak,
    confidence, fallback, incomplete: c.limitsHit === true,
    checks: {
      build: buildActive ? 'active' : 'skipped',
      oldTests: { status: old.status, stable: old.stable.length, ...(old.reason ? { reason: old.reason } : {}) },
      writerTests: { failingOnBase, valid: valid.map(t => t.id), dropped } },
    ranking: [...order, ...excluded].map(entry), groups, passingStrategies, judge, needsJudge };
  return { ...selection, inputDigest: contentDigest(c), decisionDigest: contentDigest(selection) };
}
