import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs, { readFileSync, writeFileSync, appendFileSync, existsSync, readdirSync, utimesSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir } from './support/temp-dir.mjs';
import { appendSeal, verifySealLog } from '../src/workflows/seal.mjs';
import { SELECT_RULE, selectAttempt } from '../src/workflows/select.mjs';
import { STRIP_RULES } from '../src/workflows/strip.mjs';
import { LEAK_RULES } from '../src/workflows/leak-guard.mjs';
import { BEST_OF_K_RULES } from '../src/workflows/best-of-k.mjs';
import { canonical, contentDigest } from '../src/workflows/artifacts.mjs';

const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const appender = fileURLToPath(new URL('./support/seal-appender.mjs', import.meta.url));
const hex = digit => digit.repeat(64), git = digit => digit.repeat(40);

// A select/2 selection by default; rule 'select/1' gives one with the select/1 fields only.
function selection({ taskId = 'task-1', id = 'a1', sha = hex('1'), passingStrategies = ['plain'], margin = 1500, none = false, rule = 'select/2' } = {}) {
  const weights = { writer: 10, oldPass: 1, newFailure: 5, newFailureCap: 4, behaviour: 10 };
  const value = {
    schema: 'factory.swarm.selection/1', taskId,
    rule: rule === 'select/1' ? { version: 'select/1', weights, nearTie: 0.5, judgeTop: 4, judgeMinMargin: 0.1 }
      : { version: rule, weights, nearTie: 0.5, judgeTop: 4, judgeMinMargin: 0.1, tieOrder: ['rankValue', 'groupSize', 'patchBytes', 'tieHash'] },
    pick: none ? null : { id, patchSha256: sha, patchBytes: 120, treeId: git('a'), commitId: git('b') },
    runnerUp: none ? null : { id: 'a2', patchSha256: hex('2') },
    margin: none ? null : margin,
    ...(rule === 'select/1' ? {} : { decidedBy: none ? null : 'score', tieSet: none ? [] : [id], ties: [], tieBreak: null }),
    confidence: none ? 'low' : 'high', fallback: false, incomplete: false,
    checks: { build: 'active', oldTests: { status: 'active', stable: 3 }, writerTests: { failingOnBase: ['t1'], valid: ['t1'], dropped: [] } },
    ranking: none ? [] : [
      { id, eligible: true, tier: 0, score: 11000, rankValue: 11000, passesAll: true, newFailures: 0, writerShare: 1000, group: 'g1', groupSize: 1, tieHash: hex('3'), reasons: ['Passes every check.'] },
      { id: 'a2', eligible: true, tier: 0, score: 9500, rankValue: 9500, passesAll: false, newFailures: 0, writerShare: 850, group: 'g2', groupSize: 1, tieHash: hex('4'), reasons: ['Fails one writer test.'] }],
    groups: [], passingStrategies, judge: { enabled: false, applied: false, margin: null }, needsJudge: [], inputDigest: hex('9'),
  };
  const { inputDigest, ...decision } = value;
  return { ...value, decisionDigest: contentDigest(decision) };
}
const commitBody = (pick, sha = hex('1')) => ({ pickSeq: pick.seq, pickDigest: pick.digest, commitId: git('b'), treeId: git('a'), collectedPatchSha256: sha });
const seal = (logPath, kind, runId, extra) => appendSeal({ logPath, kind, runId, taskId: 'task-1', now: new Date('2026-01-02T03:04:05.000Z'), ...extra });
const lines = logPath => readFileSync(logPath, 'utf8').split('\n').slice(0, -1);
const code = expected => error => error.code === expected;
const abortBody = { pickSeq: null, code: 'X', message: '' };
// A selection changed by hand, with its decisionDigest made to fit again.
function redigest(value) {
  const { inputDigest, decisionDigest, ...decision } = value;
  return { ...value, decisionDigest: contentDigest(decision) };
}
// Writes records as a log whose chain is sound again: seq, prev and digest recomputed.
function writeChain(logPath, records) {
  let prev = null;
  writeFileSync(logPath, records.map((record, index) => {
    const { digest, ...rest } = { ...record, seq: index + 1, prev };
    prev = contentDigest(rest);
    return canonical({ ...rest, digest: prev }) + '\n';
  }).join(''));
}
// Where a pid means something, as seal.mjs writes it into a lock: on Linux the host name and the process-id space.
const space = process.platform === 'linux' ? hostname() + '/' + fs.readlinkSync('/proc/self/ns/pid') : hostname();
const lockText = (pid, at = new Date()) => JSON.stringify({ pid, host: space, at: at.toISOString() });
const deadPid = () => spawnSync(process.execPath, ['-e', ''], { windowsHide: true }).pid;

function threeTrials() {
  const logPath = join(tempDir('factory-seal-'), 'seals.jsonl');
  const pick = seal(logPath, 'pick', 'run-1', { selection: selection() }).record;
  seal(logPath, 'commit', 'run-1', { body: commitBody(pick) });
  const second = seal(logPath, 'pick', 'run-2', { selection: selection({ id: 'a3', sha: hex('5') }) }).record;
  seal(logPath, 'abort', 'run-2', { body: { pickSeq: second.seq, code: 'COMMIT_PATCH_MISMATCH', message: 'Collected bytes differ.' } });
  seal(logPath, 'abort', 'run-3', { body: { pickSeq: null, code: 'NO_ATTEMPTS', message: 'Every attempt failed.' } });
  return logPath;
}

test('pick, commit and abort records form one canonical hash chain', () => {
  const logPath = join(tempDir('factory-seal-'), 'nested', 'seals.jsonl');
  const picked = seal(logPath, 'pick', 'run-1', { selection: selection() });
  assert.deepEqual(picked.head, { seq: 1, digest: picked.record.digest });
  const { record } = picked;
  assert.equal(record.schema, 'factory.swarm.seal/1');
  assert.equal(record.prev, null);
  assert.equal(record.sealedAt, '2026-01-02T03:04:05.000Z');
  const { digest, ...rest } = record;
  assert.equal(digest, contentDigest(rest));
  assert.deepEqual(record.body, {
    decisionDigest: selection().decisionDigest, inputDigest: hex('9'),
    rules: { strip: 'strip/2', leak: 'leak/2', select: 'select/2', bestOfK: BEST_OF_K_RULES }, factory: { version },
    pick: selection().pick, runnerUp: selection().runnerUp, margin: 1500, confidence: 'high', fallback: false, incomplete: false,
    reasons: { pick: ['Passes every check.'], runnerUp: ['Fails one writer test.'] }, passingStrategies: ['plain'] });
  // The pick names the rule versions that the modules really use.
  assert.deepEqual(record.body.rules, { strip: STRIP_RULES, leak: LEAK_RULES, select: SELECT_RULE.version, bestOfK: BEST_OF_K_RULES });
  const committed = seal(logPath, 'commit', 'run-1', { body: commitBody(record) });
  assert.equal(committed.record.seq, 2);
  assert.equal(committed.record.prev, record.digest);
  const bytes = readFileSync(logPath);
  assert.equal(bytes.toString('utf8'), canonical(record) + '\n' + canonical(committed.record) + '\n');
  assert.ok(!bytes.includes('\r') && bytes[0] === 0x7b);
  assert.equal(existsSync(logPath + '.lock'), false);
});

test('a sound log verifies and lists each trial', () => {
  const logPath = threeTrials();
  const check = verifySealLog({ logPath });
  assert.equal(check.schema, 'factory.swarm.seal-check/1');
  assert.equal(check.ok, true);
  assert.equal(check.count, 5);
  assert.deepEqual(check.problems, []);
  assert.equal(check.head.seq, 5);
  const [one, two, three] = check.trials;
  assert.deepEqual({ ...one, pick: { ...one.pick, digest: 'x' } }, { runId: 'run-1', taskId: 'task-1', pick: { seq: 1, digest: 'x', patchSha256: hex('1') }, committed: true, abort: null });
  assert.equal(two.committed, false);
  assert.equal(two.abort, 'COMMIT_PATCH_MISMATCH');
  assert.deepEqual(three, { runId: 'run-3', taskId: 'task-1', pick: null, committed: false, abort: 'NO_ATTEMPTS' });
  const matched = verifySealLog({ logPath, expect: [{ runId: 'run-1', taskId: 'task-1', patchSha256: hex('1'), head: { seq: 2, digest: JSON.parse(lines(logPath)[1]).digest } }] });
  assert.equal(matched.ok, true);
  assert.deepEqual(matched.matches, [{ runId: 'run-1', taskId: 'task-1', ok: true }]);
  const wrong = verifySealLog({ logPath, expect: [{ runId: 'run-1', taskId: 'task-1', patchSha256: hex('7') }, { runId: 'run-9', taskId: 'task-1' }] });
  assert.equal(wrong.ok, false);
  assert.deepEqual(wrong.matches.map(match => match.ok), [false, false]);
  const missing = verifySealLog({ logPath: join(tempDir('factory-seal-'), 'none.jsonl') });
  assert.deepEqual([missing.ok, missing.count, missing.head], [true, 0, null]);
});

test('a changed byte, a removed line, reordered lines, CR line ends and a torn last line are found', () => {
  const logPath = threeTrials(), original = lines(logPath);
  const write = list => writeFileSync(logPath, list.map(line => line + '\n').join(''));
  const problems = () => verifySealLog({ logPath }).problems;

  write(original.map((line, index) => index === 1 ? line.replace('"treeId":"aaaa', '"treeId":"aaab') : line));
  assert.ok(problems().some(item => item.line === 2 && /digest/.test(item.problem)));

  write(original.filter((_, index) => index !== 2));
  assert.ok(problems().some(item => item.line === 3 && /seq|point/.test(item.problem)));

  write([original[0], original[2], original[1], ...original.slice(3)]);
  assert.ok(problems().some(item => item.line === 2));

  writeFileSync(logPath, original.map(line => line + '\r\n').join(''));
  assert.ok(problems().some(item => /canonical/.test(item.problem)));

  writeFileSync(logPath, '﻿' + original.map(line => line + '\n').join(''));
  assert.equal(verifySealLog({ logPath }).ok, false);

  write(original);
  appendFileSync(logPath, original[4].slice(0, 30));
  const torn = verifySealLog({ logPath });
  assert.equal(torn.ok, false);
  assert.deepEqual(torn.problems, [{ line: 6, problem: 'The last line is torn: it has no line end.' }]);
  assert.equal(torn.count, 5);
});

test('a cut tail is found against an anchored head', () => {
  const logPath = threeTrials(), original = lines(logPath);
  const head = { seq: 5, digest: JSON.parse(original[4]).digest };
  writeFileSync(logPath, original.slice(0, 3).map(line => line + '\n').join(''));
  assert.equal(verifySealLog({ logPath }).ok, true, 'a cut at a line end keeps the chain intact');
  const check = verifySealLog({ logPath, expect: [{ runId: 'run-1', taskId: 'task-1', head }] });
  assert.equal(check.ok, false);
  assert.match(check.matches[0].problem, /cut or changed/);
});

test('a broken log is never extended', () => {
  const logPath = threeTrials(), original = lines(logPath);
  writeFileSync(logPath, original.slice(1).map(line => line + '\n').join(''));
  const before = readFileSync(logPath);
  assert.throws(() => seal(logPath, 'abort', 'run-4', { body: { pickSeq: null, code: 'X', message: '' } }), code('SWARM_SEAL_BROKEN'));
  writeFileSync(logPath, original.map(line => line + '\n').join('') + '{"schema"');
  assert.throws(() => seal(logPath, 'abort', 'run-4', { body: { pickSeq: null, code: 'X', message: '' } }), code('SWARM_SEAL_BROKEN'));
  writeFileSync(logPath, before);
  assert.throws(() => seal(logPath, 'pick', 'run-4', { selection: selection() }), code('SWARM_SEAL_BROKEN'));
  assert.deepEqual(readFileSync(logPath), before);
  assert.equal(existsSync(logPath + '.lock'), false);
});

test('one pick per trial: the same decision returns the existing record, another fails', () => {
  const logPath = join(tempDir('factory-seal-'), 'seals.jsonl');
  const first = seal(logPath, 'pick', 'run-1', { selection: selection() });
  const again = appendSeal({ logPath, kind: 'pick', runId: 'run-1', taskId: 'task-1', selection: selection(), now: new Date('2027-01-01T00:00:00Z') });
  assert.deepEqual(again, first);
  // The retry gives the record with the same key order, so printing it gives the same bytes.
  assert.equal(JSON.stringify(again), JSON.stringify(first));
  assert.equal(JSON.stringify(first.record), canonical(first.record));
  assert.throws(() => seal(logPath, 'pick', 'run-1', { selection: selection({ id: 'a2', sha: hex('2') }) }), code('SWARM_SEAL_DUPLICATE'));
  seal(logPath, 'abort', 'run-2', { body: { pickSeq: null, code: 'NO_ATTEMPTS', message: '' } });
  // A later retry gives the same record bytes; head is the last record of the log by then.
  const later = seal(logPath, 'pick', 'run-1', { selection: selection() });
  assert.equal(JSON.stringify(later.record), JSON.stringify(first.record));
  assert.deepEqual([later.head, first.head.seq], [verifySealLog({ logPath }).head, 1]);
  assert.equal(later.head.seq, 2);
  assert.throws(() => seal(logPath, 'pick', 'run-2', { selection: selection() }), code('SWARM_SEAL_DUPLICATE'));
  assert.equal(seal(logPath, 'pick', 'run-3', { selection: selection({ none: true }) }).record.body.pick, null);
  assert.equal(verifySealLog({ logPath }).count, 3);
});

test('a commit must name the pick and carry its patch; one commit or abort per pick', () => {
  const logPath = join(tempDir('factory-seal-'), 'seals.jsonl');
  const abortBody = { pickSeq: null, code: 'X', message: '' };
  assert.throws(() => seal(logPath, 'commit', 'run-1', { body: commitBody({ seq: 1, digest: hex('0') }) }), code('SWARM_SEAL_MISMATCH'));
  const pick = seal(logPath, 'pick', 'run-1', { selection: selection() }).record;
  assert.throws(() => seal(logPath, 'commit', 'run-1', { body: commitBody(pick, hex('7')) }), code('SWARM_SEAL_MISMATCH'));
  assert.throws(() => seal(logPath, 'commit', 'run-1', { body: { ...commitBody(pick), commitId: git('c') } }), code('SWARM_SEAL_MISMATCH'));
  assert.throws(() => seal(logPath, 'commit', 'run-1', { body: { ...commitBody(pick), pickDigest: hex('0') } }), code('SWARM_SEAL_MISMATCH'));
  assert.throws(() => seal(logPath, 'abort', 'run-1', { body: abortBody }), code('SWARM_SEAL_MISMATCH'));
  const committed = seal(logPath, 'commit', 'run-1', { body: commitBody(pick) });
  assert.equal(JSON.stringify(seal(logPath, 'commit', 'run-1', { body: commitBody(pick) })), JSON.stringify(committed));
  assert.throws(() => seal(logPath, 'abort', 'run-1', { body: { ...abortBody, pickSeq: pick.seq } }), code('SWARM_SEAL_DUPLICATE'));
  const empty = seal(logPath, 'pick', 'run-2', { selection: selection({ none: true }) }).record;
  assert.throws(() => seal(logPath, 'commit', 'run-2', { body: { ...commitBody(empty) } }), code('SWARM_SEAL_MISMATCH'));
  assert.equal(verifySealLog({ logPath }).ok, true);
});

test('bad arguments and changed selections are refused', () => {
  const logPath = join(tempDir('factory-seal-'), 'seals.jsonl');
  assert.throws(() => appendSeal({ logPath, kind: 'note', runId: 'r', taskId: 't' }), TypeError);
  assert.throws(() => appendSeal({ logPath, kind: 'pick', runId: '-bad', taskId: 't', selection: selection() }), TypeError);
  assert.throws(() => appendSeal({ kind: 'pick', runId: 'r', taskId: 't' }), TypeError);
  assert.throws(() => seal(logPath, 'abort', 'run-1', { body: { pickSeq: null, code: 'X' } }), TypeError);
  assert.throws(() => seal(logPath, 'abort', 'run-1', { body: { pickSeq: null, code: 'X', message: '', extra: 1 } }), TypeError);
  assert.throws(() => verifySealLog({ logPath, expect: [{ runId: 'r', taskId: 't', grade: 1 }] }), TypeError);
  assert.throws(() => seal(logPath, 'pick', 'run-1', { selection: { ...selection(), schema: 'factory.swarm.selection/2' } }), code('SWARM_SCHEMA'));
  assert.throws(() => seal(logPath, 'pick', 'run-1', { selection: { ...selection(), confidence: 'medium' } }), code('SWARM_SEAL_MISMATCH'));
  assert.throws(() => seal(logPath, 'pick', 'run-1', { selection: selection({ taskId: 'task-2' }) }), code('SWARM_SEAL_MISMATCH'));
  assert.throws(() => seal(logPath, 'pick', 'run-1', { selection: selection({ margin: 1.5 }) }), code('SWARM_SCHEMA'));
  assert.equal(existsSync(logPath), false);
});

const runAppender = (logPath, prefix, count) => new Promise((done, failed) => {
  const child = spawn(process.execPath, [appender, logPath, prefix, String(count)], { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.on('error', failed);
  child.on('close', exitCode => exitCode === 0 ? done() : failed(new Error(`appender ${prefix} exited ${exitCode}: ${stderr}`)));
});

test('three processes that find the same stale lock move it aside once and keep one intact chain', async () => {
  const directory = tempDir('factory-seal-'), logPath = join(directory, 'seals.jsonl');
  writeFileSync(logPath + '.lock', lockText(deadPid()));
  await Promise.all(['one', 'two', 'three'].map(prefix => runAppender(logPath, prefix, 10)));
  const check = verifySealLog({ logPath });
  assert.deepEqual([check.ok, check.count], [true, 30], JSON.stringify(check.problems));
  assert.deepEqual(readdirSync(directory).filter(name => name !== 'seals.jsonl').map(name => name.replace(/stale-.*/, 'stale-')), ['seals.jsonl.lock.stale-']);
});

test('two processes appending 20 records each keep one intact chain', async () => {
  const logPath = join(tempDir('factory-seal-'), 'seals.jsonl');
  const run = prefix => runAppender(logPath, prefix, 20);
  await Promise.all([run('left'), run('right')]);
  const check = verifySealLog({ logPath });
  assert.equal(check.ok, true, JSON.stringify(check.problems));
  assert.equal(check.count, 40);
  const records = lines(logPath).map(line => JSON.parse(line));
  assert.equal(new Set(records.map(record => record.seq)).size, 40);
  assert.equal(new Set(records.map(record => record.runId)).size, 40);
  assert.equal(existsSync(logPath + '.lock'), false);
});

test('a lock left by a dead process or older than 10 minutes is moved aside', () => {
  const directory = tempDir('factory-seal-'), logPath = join(directory, 'seals.jsonl'), lockPath = logPath + '.lock';
  const dead = spawnSync(process.execPath, ['-e', ''], { windowsHide: true }).pid;
  writeFileSync(lockPath, lockText(dead));
  const started = Date.now();
  seal(logPath, 'abort', 'run-1', { body: { pickSeq: null, code: 'X', message: '' } });
  assert.ok(Date.now() - started < 5000);
  assert.equal(existsSync(lockPath), false);
  assert.equal(readdirSync(directory).filter(name => name.startsWith('seals.jsonl.lock.stale-')).length, 1);
  writeFileSync(lockPath, lockText(process.pid, new Date(Date.now() - 11 * 60 * 1000)));
  seal(logPath, 'abort', 'run-2', { body: { pickSeq: null, code: 'X', message: '' } });
  assert.equal(readdirSync(directory).filter(name => name.startsWith('seals.jsonl.lock.stale-')).length, 2);
  // Two more stale locks moved aside in the same millisecond (the clock is frozen) must keep distinct names.
  const realNow = Date.now, frozen = realNow();
  Date.now = () => frozen;
  try {
    for (const run of ['run-3', 'run-4']) {
      writeFileSync(lockPath, lockText(dead));
      seal(logPath, 'abort', run, { body: { pickSeq: null, code: 'X', message: '' } });
    }
  } finally { Date.now = realNow; }
  assert.equal(readdirSync(directory).filter(name => name.startsWith('seals.jsonl.lock.stale-')).length, 4);
  assert.equal(verifySealLog({ logPath }).count, 4);
});

test('a fresh lock held by a live process times out', () => {
  const logPath = join(tempDir('factory-seal-'), 'seals.jsonl'), lockPath = logPath + '.lock';
  const held = lockText(process.pid);
  writeFileSync(lockPath, held);
  const started = Date.now();
  assert.throws(() => seal(logPath, 'abort', 'run-1', { body: { pickSeq: null, code: 'X', message: '' }, lockTimeoutMs: 300 }), code('SWARM_SEAL_LOCKED'));
  assert.ok(Date.now() - started >= 290);
  assert.equal(readFileSync(lockPath, 'utf8'), held);
  assert.equal(existsSync(logPath), false);
});

test('values of the wrong type never reach the log, and forged records with them are found', () => {
  const logPath = join(tempDir('factory-seal-'), 'seals.jsonl');
  for (const runId of [123, ['run-1']]) assert.throws(() => seal(logPath, 'abort', runId, { body: abortBody }), TypeError);
  assert.throws(() => appendSeal({ logPath, kind: 'abort', runId: 'run-1', taskId: 7, body: abortBody }), TypeError);
  assert.throws(() => seal(logPath, 'abort', 'run-1', { body: { ...abortBody, pickSeq: '1' } }), TypeError);
  for (const kind of ['constructor', 'toString', '__proto__']) assert.throws(() => seal(logPath, kind, 'run-1', { body: abortBody }), { name: 'TypeError', message: 'kind must be pick, commit or abort.' });
  assert.throws(() => seal(logPath, 'abort', 'run-1', { body: abortBody, now: new Date('+010000-01-01T00:00:00Z') }), TypeError, 'a time the log could not read back');
  const picked = selection();
  assert.throws(() => seal(logPath, 'pick', 'run-1', { selection: redigest({ ...picked, pick: { ...picked.pick, patchSha256: [hex('1')] } }) }), code('SWARM_SCHEMA'));
  assert.throws(() => seal(logPath, 'pick', 'run-1', { selection: redigest({ ...picked, pick: { ...picked.pick, treeId: [git('a')] } }) }), code('SWARM_SCHEMA'));
  assert.throws(() => seal(logPath, 'pick', 'run-1', { selection: redigest({ ...picked, inputDigest: [hex('9')] }) }), code('SWARM_SCHEMA'));
  assert.throws(() => verifySealLog({ logPath, expect: [{ runId: 1, taskId: 'task-1' }] }), TypeError);
  assert.throws(() => verifySealLog({ logPath, expect: [{ runId: 'run-1', taskId: 'task-1', patchSha256: [hex('1')] }] }), TypeError);
  assert.equal(existsSync(logPath), false);

  const sound = threeTrials(), records = lines(sound).map(line => JSON.parse(line));
  const forgeries = [
    [0, record => { record.body.decisionDigest = [record.body.decisionDigest]; }], [0, record => { record.body.pick.patchSha256 = [hex('1')]; }],
    [1, record => { record.body.collectedPatchSha256 = [hex('1')]; }], [4, record => { record.runId = 123; }], [4, record => { record.taskId = ['task-1']; }],
    [2, record => { record.sealedAt = 'yesterday'; }], [2, record => { record.sealedAt = '2026-01-02T03:04:05+01:00'; }],
    [3, record => { record.kind = 'constructor'; }], [3, record => { record.kind = 'toString'; }],
    [0, record => { record.body.rules = LEAK_RULES; }], [0, record => { delete record.body.rules.bestOfK; }], [0, record => { record.body.rules.judge = 'judge/1'; }],
    [0, record => { record.body.rules.leak = 2; }], [0, record => { record.body.rules.leak = 'strip/1'; }], [0, record => { record.body.rules.leak = 'leak/0'; }],
    [0, record => { record.body.rules.select = ['select/1']; }], [0, record => { record.body.rules.bestOfK = 'best-of-k/one'; }]];
  for (const [index, change] of forgeries) {
    const forged = structuredClone(records);
    change(forged[index]);
    writeChain(sound, forged);
    const check = verifySealLog({ logPath: sound });
    assert.equal(check.ok, false, `forgery of line ${index + 1}: ${change}`);
    assert.ok(check.problems.some(item => item.line === index + 1), `forgery of line ${index + 1}: ${change}`);
  }
  writeChain(sound, records);
  assert.equal(verifySealLog({ logPath: sound }).ok, true, 'the rebuilt chain itself is sound');
});

test('a log whose older picks name older rule versions still verifies and takes new records', () => {
  const logPath = threeTrials(), records = lines(logPath).map(line => JSON.parse(line));
  // The first pick was sealed by a release that used leak/1; another names later versions of every rule.
  records[0].body.rules = { strip: 'strip/1', leak: 'leak/1', select: 'select/1', bestOfK: 'best-of-k/1' };
  records[2].body.rules = { strip: 'strip/12', leak: 'leak/3', select: 'select/2', bestOfK: 'best-of-k/4' };
  writeChain(logPath, records);
  // The commit names the digest of its pick, which changed with the pick.
  records[1].body.pickDigest = JSON.parse(lines(logPath)[0]).digest;
  writeChain(logPath, records);
  const check = verifySealLog({ logPath, expect: [{ runId: 'run-1', taskId: 'task-1', patchSha256: hex('1') }] });
  assert.deepEqual([check.ok, check.problems, check.count], [true, [], 5]);
  const next = seal(logPath, 'pick', 'run-4', { selection: selection({ id: 'a4', sha: hex('6') }) });
  assert.equal(next.record.seq, 6);
  assert.deepEqual(next.record.body.rules, { strip: STRIP_RULES, leak: 'leak/2', select: SELECT_RULE.version, bestOfK: BEST_OF_K_RULES });
  assert.equal(verifySealLog({ logPath }).ok, true);
});

test('a real picker output seals as it is', () => {
  const candidates = JSON.parse(readFileSync(new URL('./fixtures/swarm/select/agreement.candidates.json', import.meta.url), 'utf8'));
  const picked = selectAttempt(candidates), logPath = join(tempDir('factory-seal-'), 'seals.jsonl');
  const { record } = appendSeal({ logPath, kind: 'pick', runId: 'run-1', taskId: candidates.taskId, selection: picked });
  assert.deepEqual([record.body.decisionDigest, record.body.inputDigest, record.body.pick, record.body.passingStrategies],
    [picked.decisionDigest, picked.inputDigest, picked.pick, picked.passingStrategies]);
  assert.equal(verifySealLog({ logPath, expect: [{ runId: 'run-1', taskId: candidates.taskId, patchSha256: picked.pick.patchSha256 }] }).ok, true);
});

test('a selection with an unknown field is refused', () => {
  const logPath = join(tempDir('factory-seal-'), 'seals.jsonl');
  for (const extra of [{ reward: 1 }, { grade: 'pass' }]) assert.throws(() => seal(logPath, 'pick', 'run-1', { selection: redigest({ ...selection(), ...extra }) }), code('SWARM_SCHEMA'));
  const { judge, ...withoutJudge } = selection();
  assert.throws(() => seal(logPath, 'pick', 'run-1', { selection: redigest(withoutJudge) }), code('SWARM_SCHEMA'));
  assert.equal(existsSync(logPath), false);
});

test('a stale lock that another writer replaced after it was read is never moved aside', () => {
  const directory = tempDir('factory-seal-'), logPath = join(directory, 'seals.jsonl'), lockPath = logPath + '.lock';
  const dead = deadPid(), live = lockText(process.pid), moved = [];
  writeFileSync(lockPath, lockText(dead));
  // Just after this writer read the dead lock, another writer moves it aside and takes a fresh lock.
  const realKill = process.kill, realRename = fs.renameSync;
  process.kill = function (pid, signal) {
    if (pid === dead) { process.kill = realKill; writeFileSync(lockPath, live); }
    return realKill.call(process, pid, signal);
  };
  fs.renameSync = (from, to) => { moved.push(readFileSync(from, 'utf8')); return realRename(from, to); };
  syncBuiltinESMExports();
  try {
    assert.throws(() => seal(logPath, 'abort', 'run-1', { body: abortBody, lockTimeoutMs: 300 }), code('SWARM_SEAL_LOCKED'));
  } finally {
    process.kill = realKill; fs.renameSync = realRename;
    syncBuiltinESMExports();
  }
  assert.deepEqual(moved, [], 'the other writer\'s live lock was moved');
  assert.equal(readFileSync(lockPath, 'utf8'), live);
  assert.deepEqual(readdirSync(directory), ['seals.jsonl.lock']);
});

test('a writer that lost its lock while it was paused does not append', () => {
  const directory = tempDir('factory-seal-'), logPath = join(directory, 'seals.jsonl'), lockPath = logPath + '.lock';
  seal(logPath, 'abort', 'run-1', { body: abortBody });
  const before = readFileSync(logPath), other = lockText(process.pid, new Date(Date.now() + 1000));
  // Just before the append, another writer treats this writer's lock as stale and takes its own.
  const realOpen = fs.openSync;
  fs.openSync = (path, flags, ...rest) => {
    if (path === logPath && flags === 'a') { fs.openSync = realOpen; syncBuiltinESMExports(); writeFileSync(lockPath, other); }
    return realOpen(path, flags, ...rest);
  };
  syncBuiltinESMExports();
  try {
    assert.throws(() => seal(logPath, 'abort', 'run-2', { body: abortBody }), code('SWARM_SEAL_LOCKED'));
  } finally {
    fs.openSync = realOpen;
    syncBuiltinESMExports();
  }
  assert.deepEqual(readFileSync(logPath), before, 'nothing was appended');
  assert.equal(readFileSync(lockPath, 'utf8'), other, 'the other writer keeps its lock');
});

test('a lock names its process space too, so a container that shares the host name never judges it by pid', () => {
  // On Linux, containers with host networking share the host name but not their process ids.
  const directory = tempDir('factory-seal-'), logPath = join(directory, 'seals.jsonl'), lockPath = logPath + '.lock';
  let held;
  const realOpen = fs.openSync;
  fs.openSync = (path, flags, ...rest) => {
    if (path === logPath && flags === 'a') { fs.openSync = realOpen; syncBuiltinESMExports(); held = JSON.parse(readFileSync(lockPath, 'utf8')); }
    return realOpen(path, flags, ...rest);
  };
  syncBuiltinESMExports();
  try { seal(logPath, 'abort', 'run-1', { body: abortBody }); } finally { fs.openSync = realOpen; syncBuiltinESMExports(); }
  assert.deepEqual([held.pid, held.host], [process.pid, space]);
  const foreign = JSON.stringify({ pid: deadPid(), host: `${hostname()}/pid:[1]`, at: new Date().toISOString() });
  writeFileSync(lockPath, foreign);
  assert.throws(() => seal(logPath, 'abort', 'run-2', { body: abortBody, lockTimeoutMs: 300 }), code('SWARM_SEAL_LOCKED'));
  assert.equal(readFileSync(lockPath, 'utf8'), foreign);
});

test('only one writer at a time moves a stale lock aside, and a guard left by a crash expires', () => {
  const directory = tempDir('factory-seal-'), logPath = join(directory, 'seals.jsonl'), lockPath = logPath + '.lock', guardPath = lockPath + '.break';
  const stale = lockText(deadPid());
  writeFileSync(lockPath, stale);
  writeFileSync(guardPath, '');
  assert.throws(() => seal(logPath, 'abort', 'run-1', { body: abortBody, lockTimeoutMs: 300 }), code('SWARM_SEAL_LOCKED'), 'another writer is moving it');
  assert.equal(readFileSync(lockPath, 'utf8'), stale);
  const old = new Date(Date.now() - 11 * 60 * 1000);
  utimesSync(guardPath, old, old);
  seal(logPath, 'abort', 'run-1', { body: abortBody });
  assert.deepEqual(readdirSync(directory).filter(name => !name.startsWith('seals.jsonl.lock.stale-')), ['seals.jsonl']);
  assert.equal(verifySealLog({ logPath }).count, 1);
});

test('strategy statistics come only from pick records', () => {
  const logPath = join(tempDir('factory-seal-'), 'seals.jsonl');
  const strategies = [['plain'], ['plain'], ['plain', 'repeat'], [], ['tests-first']];
  strategies.forEach((passingStrategies, index) => seal(logPath, 'pick', `run-${index}`, { selection: selection({ passingStrategies }) }));
  seal(logPath, 'abort', 'run-9', { body: { pickSeq: null, code: 'X', message: '' } });
  assert.deepEqual(verifySealLog({ logPath }).strategyStats, { tasksDone: 5, uniqueSolves: { plain: 2, 'tests-first': 1 } });
});

test('seal keys follow the rule version: a select/2 selection needs decidedBy, tieSet, ties and tieBreak', () => {
  const logPath = join(tempDir('factory-seal-'), 'seals.jsonl');
  for (const key of ['decidedBy', 'tieSet', 'ties', 'tieBreak']) {
    const { [key]: dropped, ...rest } = selection();
    assert.throws(() => seal(logPath, 'pick', 'run-1', { selection: redigest(rest) }), error => error.code === 'SWARM_SCHEMA' && error.message.includes(key), key);
  }
  assert.equal(existsSync(logPath), false);
  const { record } = seal(logPath, 'pick', 'run-1', { selection: selection() });
  assert.equal(record.body.rules.select, 'select/2');
  // The sealed pick body is the same for both versions; the tie shows in the reasons and the decisionDigest.
  assert.deepEqual(Object.keys(record.body).sort(), ['confidence', 'decisionDigest', 'factory', 'fallback', 'incomplete', 'inputDigest', 'margin',
    'passingStrategies', 'pick', 'reasons', 'rules', 'runnerUp']);
});

test('a select/1 selection with its own keys still seals and names select/1; select/2 fields on it are refused', () => {
  const logPath = join(tempDir('factory-seal-'), 'seals.jsonl');
  const old = selection({ rule: 'select/1' });
  assert.equal(Object.hasOwn(old, 'ties'), false);
  const { record } = seal(logPath, 'pick', 'run-1', { selection: old });
  assert.deepEqual(record.body.rules, { strip: STRIP_RULES, leak: LEAK_RULES, select: 'select/1', bestOfK: BEST_OF_K_RULES }, 'the pick names the picker rule it was made with');
  assert.throws(() => seal(logPath, 'pick', 'run-2', { selection: redigest({ ...selection({ rule: 'select/1' }), ties: [], tieBreak: null }) }), code('SWARM_SCHEMA'));
  assert.equal(verifySealLog({ logPath }).ok, true);
});

test('an unknown picker rule version is refused', () => {
  const logPath = join(tempDir('factory-seal-'), 'seals.jsonl');
  for (const version of ['select/3', 'select/0', 'pick/2', '', 2]) {
    const changed = selection({ rule: 'select/2' });
    assert.throws(() => seal(logPath, 'pick', 'run-1', { selection: redigest({ ...changed, rule: { ...changed.rule, version } }) }), code('SWARM_SCHEMA'), String(version));
  }
  // The same versions on a selection with exactly the select/1 fields: only 'select/1' itself may use that list.
  for (const version of ['select/3', 'select/0', 'pick/1', '', 1, undefined]) {
    const old = selection({ rule: 'select/1' }), { version: _, ...rest } = old.rule;
    const rule = version === undefined ? rest : { ...rest, version };
    assert.throws(() => seal(logPath, 'pick', 'run-1', { selection: redigest({ ...old, rule }) }), code('SWARM_SCHEMA'), `select/1 fields, ${String(version)}`);
  }
  for (const rule of [null, 'select/2', ['select/2']]) assert.throws(() => seal(logPath, 'pick', 'run-1', { selection: redigest({ ...selection(), rule }) }), code('SWARM_SCHEMA'));
  const { rule, ...noRule } = selection();
  assert.throws(() => seal(logPath, 'pick', 'run-1', { selection: redigest(noRule) }), code('SWARM_SCHEMA'));
  assert.equal(existsSync(logPath), false);
});

test('a log mixing select/1 and select/2 picks verifies and takes new records', () => {
  const logPath = join(tempDir('factory-seal-'), 'seals.jsonl');
  const first = seal(logPath, 'pick', 'run-1', { selection: selection({ rule: 'select/1' }) }).record;
  seal(logPath, 'commit', 'run-1', { body: commitBody(first) });
  const second = seal(logPath, 'pick', 'run-2', { selection: selection({ id: 'a3', sha: hex('5') }) }).record;
  seal(logPath, 'commit', 'run-2', { body: commitBody(second, hex('5')) });
  const real = selectAttempt(JSON.parse(readFileSync(new URL('./fixtures/swarm/select/cross-group-tie.candidates.json', import.meta.url), 'utf8')));
  const third = appendSeal({ logPath, kind: 'pick', runId: 'run-3', taskId: real.taskId, selection: real }).record;
  assert.equal(third.body.reasons.pick.at(-1), 'Confidence is at most medium because a tie-break chose between attempts that behave differently on the checks.');
  assert.ok(third.body.reasons.pick.some(line => line.startsWith('It ties with a3 on score and group size and has the smaller change')));
  const check = verifySealLog({ logPath, expect: [{ runId: 'run-1', taskId: 'task-1', patchSha256: hex('1') }, { runId: 'run-2', taskId: 'task-1', patchSha256: hex('5') },
    { runId: 'run-3', taskId: real.taskId, patchSha256: real.pick.patchSha256 }] });
  assert.deepEqual([check.ok, check.problems, check.count], [true, [], 5]);
  assert.deepEqual(lines(logPath).map(line => JSON.parse(line)).filter(item => item.kind === 'pick').map(item => item.body.rules.select), ['select/1', 'select/2', 'select/2']);
});
