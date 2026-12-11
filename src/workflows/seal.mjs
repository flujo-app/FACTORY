import { openSync, writeSync, fsyncSync, fstatSync, closeSync, readFileSync, readlinkSync, renameSync, unlinkSync, statSync, mkdirSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, resolve } from 'node:path';
import { canonical, contentDigest } from './artifacts.mjs';
import { STRIP_RULES } from './strip.mjs';
import { LEAK_RULES } from './leak-guard.mjs';
import { SELECT_RULE } from './select.mjs';
import { BEST_OF_K_RULES } from './best-of-k.mjs';

let staleMoves = 0;

// The seal log: one hash-chained JSON record per line (pick, commit, abort), checked in full before every append.
const SCHEMA = 'factory.swarm.seal/1';
const RECORD_KEYS = ['body', 'digest', 'kind', 'prev', 'runId', 'schema', 'sealedAt', 'seq', 'taskId'];
const BODY_KEYS = {
  pick: ['confidence', 'decisionDigest', 'factory', 'fallback', 'incomplete', 'inputDigest', 'margin', 'passingStrategies', 'pick', 'reasons', 'rules', 'runnerUp'],
  commit: ['collectedPatchSha256', 'commitId', 'pickDigest', 'pickSeq', 'treeId'],
  abort: ['code', 'message', 'pickSeq'],
};
// A pick names the rule versions really in use. A log stays readable when a later release moves a version on, so the
// check takes any version of each rule.
const RULES = Object.freeze({ strip: STRIP_RULES, leak: LEAK_RULES, select: SELECT_RULE.version, bestOfK: BEST_OF_K_RULES });
const RULE_NAMES = Object.freeze({ strip: 'strip', leak: 'leak', select: 'select', bestOfK: 'best-of-k' });
const isRules = value => hasKeys(value, Object.keys(RULE_NAMES))
  && Object.entries(RULE_NAMES).every(([key, name]) => typeof value[key] === 'string' && new RegExp(`^${name}/[1-9][0-9]{0,5}$`).test(value[key]));
// The fields of a factory.swarm.selection/1 object, by the picker rule that made it. select/2 adds the tie log.
export const SELECTION_KEYS_V1 = Object.freeze(['checks', 'confidence', 'decisionDigest', 'fallback', 'groups', 'incomplete', 'inputDigest', 'judge', 'margin',
  'needsJudge', 'passingStrategies', 'pick', 'ranking', 'rule', 'runnerUp', 'schema', 'taskId']);
export const SELECTION_KEYS_V2 = Object.freeze([...SELECTION_KEYS_V1, 'decidedBy', 'tieSet', 'ties', 'tieBreak']);
const SELECTION_KEYS = Object.freeze({ 'select/1': SELECTION_KEYS_V1, 'select/2': SELECTION_KEYS_V2 });
const STALE_LOCK_MS = 10 * 60 * 1000, LOCK_RETRY_MS = 100;
let factoryVersion, lockSpace;

const fail = (code, message) => Object.assign(new Error(message), { code });
// Only strings pass: RegExp.test would turn 123 or ['run-1'] into text that matches.
const pattern = regex => value => typeof value === 'string' && regex.test(value);
const isId = pattern(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/), isHex = pattern(/^[0-9a-f]{64}$/), isGitId = pattern(/^[0-9a-f]{40}([0-9a-f]{24})?$/);
const isTime = value => pattern(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)(value) && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasKeys = (value, keys) => isObject(value) && canonical(Object.keys(value).sort()) === canonical([...keys].sort());
const isText = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max;
const isCount = value => Number.isSafeInteger(value) && value >= 0;
const isStrings = value => Array.isArray(value) && value.every(item => typeof item === 'string');
const pickRef = value => value === null || hasKeys(value, ['commitId', 'id', 'patchBytes', 'patchSha256', 'treeId'])
  && isText(value.id, 200) && isHex(value.patchSha256) && isCount(value.patchBytes) && isGitId(value.treeId) && isGitId(value.commitId);
const runnerUpRef = value => value === null || hasKeys(value, ['id', 'patchSha256']) && isText(value.id, 200) && isHex(value.patchSha256);
// Windows reports EPERM or EBUSY for a lock file that another process is deleting or holds open at this moment.
const busy = error => ['EEXIST', 'ENOENT'].includes(error.code) || process.platform === 'win32' && ['EPERM', 'EBUSY'].includes(error.code);
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function bodyProblem(kind, body) {
  if (!Object.hasOwn(BODY_KEYS, kind) || !hasKeys(body, BODY_KEYS[kind])) return 'The record body does not have the fields of its kind.';
  if (kind === 'pick') {
    const ok = isHex(body.decisionDigest) && isHex(body.inputDigest) && isRules(body.rules)
      && hasKeys(body.factory, ['version']) && isText(body.factory.version, 100) && pickRef(body.pick) && runnerUpRef(body.runnerUp)
      && (body.margin === null || Number.isSafeInteger(body.margin)) && ['high', 'medium', 'low'].includes(body.confidence)
      && typeof body.fallback === 'boolean' && typeof body.incomplete === 'boolean'
      && hasKeys(body.reasons, ['pick', 'runnerUp']) && isStrings(body.reasons.pick) && isStrings(body.reasons.runnerUp) && isStrings(body.passingStrategies);
    return ok ? null : 'The pick body has a field of the wrong type.';
  }
  if (kind === 'commit') return Number.isSafeInteger(body.pickSeq) && body.pickSeq > 0 && isHex(body.pickDigest) && isGitId(body.commitId)
    && isGitId(body.treeId) && isHex(body.collectedPatchSha256) ? null : 'The commit body has a field of the wrong type.';
  return (body.pickSeq === null || Number.isSafeInteger(body.pickSeq) && body.pickSeq > 0) && isText(body.code, 100) && typeof body.message === 'string'
    && body.message.length <= 4000 ? null : 'The abort body has a field of the wrong type.';
}

// Applies one record to the per-trial state; returns { code, problem } when it breaks a trial rule.
function applyRecord(trials, record) {
  const key = record.runId + '\0' + record.taskId, body = record.body;
  let trial = trials.get(key);
  if (!trial) trials.set(key, trial = { runId: record.runId, taskId: record.taskId, pick: null, close: null });
  if (record.kind === 'pick') {
    if (trial.pick) return { code: 'SWARM_SEAL_DUPLICATE', problem: 'This trial already has a pick.' };
    if (trial.close) return { code: 'SWARM_SEAL_DUPLICATE', problem: 'This trial was already closed.' };
    trial.pick = record; return null;
  }
  if (trial.close) return { code: 'SWARM_SEAL_DUPLICATE', problem: 'This trial already has a commit or abort.' };
  const pick = trial.pick;
  if (record.kind === 'commit') {
    if (!pick || pick.seq !== body.pickSeq || pick.digest !== body.pickDigest) return { code: 'SWARM_SEAL_MISMATCH', problem: 'The commit does not name the pick of this trial.' };
    const chosen = pick.body.pick;
    if (!chosen) return { code: 'SWARM_SEAL_MISMATCH', problem: 'The pick of this trial chose nothing, so nothing can be committed.' };
    if (chosen.patchSha256 !== body.collectedPatchSha256 || chosen.commitId !== body.commitId || chosen.treeId !== body.treeId)
      return { code: 'SWARM_SEAL_MISMATCH', problem: 'The committed change is not the picked one.' };
  } else if (body.pickSeq === null ? pick : !pick || pick.seq !== body.pickSeq) {
    return { code: 'SWARM_SEAL_MISMATCH', problem: 'The abort does not name the pick of this trial.' };
  }
  trial.close = record; return null;
}

function readLog(logPath) {
  let bytes;
  try { bytes = readFileSync(logPath); } catch (error) { if (error.code === 'ENOENT') bytes = Buffer.alloc(0); else throw error; }
  const records = [], problems = [], trials = new Map();
  let start = 0, line = 0, prev = null;
  while (start < bytes.length) {
    const end = bytes.indexOf(0x0a, start);
    line++;
    if (end < 0) { problems.push({ line, problem: 'The last line is torn: it has no line end.' }); break; }
    const raw = bytes.subarray(start, end + 1), text = raw.subarray(0, -1).toString('utf8');
    start = end + 1;
    let record;
    try { record = JSON.parse(text); } catch { problems.push({ line, problem: 'The line is not JSON.' }); continue; }
    if (!hasKeys(record, RECORD_KEYS) || record.schema !== SCHEMA || !Object.hasOwn(BODY_KEYS, record.kind) || !isId(record.runId) || !isId(record.taskId)
      || !isTime(record.sealedAt) || !isHex(record.digest)) { problems.push({ line, problem: 'The line is not a seal record.' }); continue; }
    if (!Buffer.from(canonical(record) + '\n', 'utf8').equals(raw)) problems.push({ line, problem: 'The line is not in canonical form.' });
    const { digest, ...rest } = record;
    if (contentDigest(rest) !== digest) problems.push({ line, problem: 'The record digest does not match its content.' });
    if (record.seq !== line) problems.push({ line, problem: `The record has seq ${JSON.stringify(record.seq)} instead of ${line}.` });
    if (record.prev !== prev) problems.push({ line, problem: 'The record does not point to the record before it.' });
    prev = digest;
    const bad = bodyProblem(record.kind, record.body) ?? applyRecord(trials, record)?.problem;
    if (bad) problems.push({ line, problem: bad });
    records.push(record);
  }
  return { records, problems, trials, size: bytes.length, head: records.length ? { seq: records.at(-1).seq, digest: records.at(-1).digest } : null };
}

/** Checks the whole seal log and, for each `expect` entry, that the trial is sealed with that patch and the anchored head is still there. */
export function verifySealLog({ logPath, expect = [] } = {}) {
  if (!isText(logPath, 4096)) throw new TypeError('logPath must be a file path.');
  if (!Array.isArray(expect) || !expect.every(item => isObject(item) && Object.keys(item).every(key => ['runId', 'taskId', 'patchSha256', 'head'].includes(key))
    && isId(item.runId) && isId(item.taskId) && (item.patchSha256 === undefined || item.patchSha256 === null || isHex(item.patchSha256))
    && (item.head === undefined || hasKeys(item.head, ['digest', 'seq']) && Number.isSafeInteger(item.head.seq) && item.head.seq > 0 && isHex(item.head.digest))))
    throw new TypeError('expect must be a list of {runId, taskId, patchSha256?, head?} entries.');
  const log = readLog(resolve(logPath));
  const trials = [...log.trials.values()].map(trial => ({ runId: trial.runId, taskId: trial.taskId,
    pick: trial.pick && { seq: trial.pick.seq, digest: trial.pick.digest, patchSha256: trial.pick.body.pick?.patchSha256 ?? null },
    committed: trial.close?.kind === 'commit', abort: trial.close?.kind === 'abort' ? trial.close.body.code : null }));
  const matches = expect.map(({ runId, taskId, patchSha256, head }) => {
    const trial = trials.find(item => item.runId === runId && item.taskId === taskId);
    let problem;
    if (!trial) problem = 'The log has no record for this trial.';
    else if (patchSha256 !== undefined && (trial.pick?.patchSha256 ?? null) !== patchSha256) problem = 'The sealed patch is not the expected one.';
    else if (head && log.records[head.seq - 1]?.digest !== head.digest) problem = `The log no longer holds record ${head.seq} with the anchored digest; it was cut or changed.`;
    return problem ? { runId, taskId, ok: false, problem } : { runId, taskId, ok: true };
  });
  const uniqueSolves = {};
  const picks = log.records.filter(record => record.kind === 'pick');
  for (const record of picks) {
    const strategies = record.body?.passingStrategies;
    if (Array.isArray(strategies) && strategies.length === 1 && typeof strategies[0] === 'string') uniqueSolves[strategies[0]] = (uniqueSolves[strategies[0]] ?? 0) + 1;
  }
  return { schema: 'factory.swarm.seal-check/1', ok: log.problems.length === 0 && matches.every(match => match.ok), count: log.records.length,
    head: log.head, problems: log.problems, trials, matches, strategyStats: { tasksDone: picks.length, uniqueSolves } };
}

function pickBody(selection, taskId) {
  if (!isObject(selection) || selection.schema !== 'factory.swarm.selection/1') throw fail('SWARM_SCHEMA', 'A pick seal needs a factory.swarm.selection/1 object.');
  const version = isObject(selection.rule) ? selection.rule.version : undefined;
  if (typeof version !== 'string' || !Object.hasOwn(SELECTION_KEYS, version))
    throw fail('SWARM_SCHEMA', `A pick seal needs a selection made by a known picker rule (${Object.keys(SELECTION_KEYS).join(' or ')}).`);
  const keys = SELECTION_KEYS[version];
  if (!hasKeys(selection, keys)) throw fail('SWARM_SCHEMA', `A ${version} selection has exactly the fields ${keys.join(', ')}.`);
  if (selection.taskId !== taskId) throw fail('SWARM_SEAL_MISMATCH', 'The selection belongs to another task.');
  const { inputDigest, decisionDigest, ...decision } = selection;
  if (!isHex(decisionDigest) || contentDigest(decision) !== decisionDigest) throw fail('SWARM_SEAL_MISMATCH', 'The selection does not match its decisionDigest.');
  const ranking = Array.isArray(selection.ranking) ? selection.ranking : [];
  const reasonsOf = ref => (ref && ranking.find(entry => entry?.id === ref.id)?.reasons) ?? [];
  factoryVersion ??= JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
  // The pick names the picker rule the selection was made with; the other rules are the ones this release uses.
  const body = { decisionDigest, inputDigest, rules: { ...RULES, select: version }, factory: { version: factoryVersion },
    pick: selection.pick, runnerUp: selection.runnerUp, margin: selection.margin, confidence: selection.confidence,
    fallback: selection.fallback, incomplete: selection.incomplete,
    reasons: { pick: reasonsOf(selection.pick), runnerUp: reasonsOf(selection.runnerUp) }, passingStrategies: selection.passingStrategies };
  if (bodyProblem('pick', body)) throw fail('SWARM_SCHEMA', 'The selection has a field of the wrong type for a pick seal.');
  return body;
}

function lockHolder(lockPath) {
  try {
    const text = readFileSync(lockPath, 'utf8');
    let owner; try { owner = JSON.parse(text); } catch { owner = null; }
    return { text, owner, ageMs: Date.now() - statSync(lockPath).mtimeMs };
  } catch (error) { if (busy(error)) return null; throw error; }
}

// Where a lock's pid means something: the host name, and on Linux the process-id space too, because containers with
// host networking share the host name but not their process ids.
function thisSpace() {
  if (lockSpace === undefined) {
    lockSpace = hostname();
    if (process.platform === 'linux') try { lockSpace += '/' + readlinkSync('/proc/self/ns/pid'); } catch { /* no namespace link: the host name alone */ }
  }
  return lockSpace;
}

function isStale({ owner, ageMs }, staleLockMs) {
  const at = Date.parse(owner?.at);
  if ((Number.isFinite(at) ? Date.now() - at : ageMs) > staleLockMs) return true;
  if (owner?.host !== thisSpace() || !Number.isSafeInteger(owner?.pid) || owner.pid <= 0) return false;
  try { process.kill(owner.pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; }
}

// Moves a stale lock aside. Only the writer holding `<lock>.break` may do this, and it reads the lock again under
// that guard, so a lock that another writer took after the stale one was read is never moved.
function moveStaleLock(lockPath, staleText, staleLockMs) {
  const guardPath = lockPath + '.break';
  try { closeSync(openSync(guardPath, 'wx', 0o600)); } catch (error) {
    if (!busy(error)) throw error;
    // The guard is held only for a moment; one older than a stale lock was left by a crash.
    try { if (Date.now() - statSync(guardPath).mtimeMs > staleLockMs) unlinkSync(guardPath); } catch (inner) { if (!busy(inner)) throw inner; }
    return false;
  }
  try {
    if (lockHolder(lockPath)?.text !== staleText) return false;
    // The counter keeps two locks moved aside in the same millisecond from overwriting each other.
    renameSync(lockPath, `${lockPath}.stale-${Date.now()}-${process.pid}-${++staleMoves}`);
    return true;
  } catch (error) { if (busy(error)) return false; throw error; } finally {
    try { unlinkSync(guardPath); } catch (error) { if (!busy(error)) throw error; }
  }
}

function acquireLock(lockPath, timeoutMs, staleLockMs) {
  const text = JSON.stringify({ pid: process.pid, host: thisSpace(), at: new Date().toISOString() });
  const deadline = Date.now() + timeoutMs;
  let recovered = false;
  for (;;) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try { writeSync(fd, text); } finally { closeSync(fd); }
      return text;
    } catch (error) { if (!busy(error)) throw error; }
    const holder = lockHolder(lockPath);
    if (holder && !recovered && isStale(holder, staleLockMs) && moveStaleLock(lockPath, holder.text, staleLockMs)) { recovered = true; continue; }
    if (Date.now() >= deadline) throw fail('SWARM_SEAL_LOCKED', `The seal log is locked by another writer (${lockPath}).`);
    sleep(holder ? LOCK_RETRY_MS : 5);   // no holder: the lock was just released
  }
}

function holdsLock(lockPath, text) {
  try { return readFileSync(lockPath, 'utf8') === text; } catch (error) { if (busy(error)) return false; throw error; }
}

function releaseLock(lockPath, text) {
  try { if (holdsLock(lockPath, text)) unlinkSync(lockPath); } catch (error) { if (!busy(error)) throw error; }
}

/**
 * Appends one pick, commit or abort record. A pick takes its fields from a factory.swarm.selection/1 object;
 * a commit or abort takes `body`. Sealing the same pick, commit or abort again returns the existing record.
 */
export function appendSeal({ logPath, kind, runId, taskId, selection, body, now = new Date(), lockTimeoutMs = 30_000, staleLockMs = STALE_LOCK_MS } = {}) {
  if (!isText(logPath, 4096)) throw new TypeError('logPath must be a file path.');
  if (!Object.hasOwn(BODY_KEYS, kind)) throw new TypeError('kind must be pick, commit or abort.');
  if (!isId(runId) || !isId(taskId)) throw new TypeError('runId and taskId must be valid ids.');
  if (!(now instanceof Date) || Number.isNaN(now.getTime()) || !isTime(now.toISOString())) throw new TypeError('now must be a valid Date between the years 0 and 9999.');
  if (!isCount(lockTimeoutMs) || !isCount(staleLockMs)) throw new TypeError('lockTimeoutMs and staleLockMs must be whole milliseconds.');
  if (kind === 'pick') {
    if (body !== undefined) throw new TypeError('A pick seal takes a selection, not a body.');
    body = pickBody(selection, taskId);
  } else {
    if (selection !== undefined) throw new TypeError('A commit or abort seal takes a body, not a selection.');
    if (bodyProblem(kind, body)) throw new TypeError(`The ${kind} body must be {${BODY_KEYS[kind].join(', ')}} with valid values.`);
    body = JSON.parse(canonical(body));
  }
  const path = resolve(logPath), lockPath = path + '.lock';
  mkdirSync(dirname(path), { recursive: true });
  const lock = acquireLock(lockPath, lockTimeoutMs, staleLockMs);
  try {
    const log = readLog(path);
    if (log.problems.length) throw fail('SWARM_SEAL_BROKEN', `The seal log is broken at line ${log.problems[0].line}: ${log.problems[0].problem}`);
    const trial = log.trials.get(runId + '\0' + taskId);
    const earlier = kind === 'pick' ? trial?.pick : trial?.close;
    // Both returns give the record in canonical key order, so a retry prints the same bytes as the first call.
    if (earlier && earlier.kind === kind && (kind === 'pick' ? earlier.body.decisionDigest === body.decisionDigest : canonical(earlier.body) === canonical(body)))
      return { record: JSON.parse(canonical(earlier)), head: log.head };
    const rest = { schema: SCHEMA, seq: log.records.length + 1, prev: log.head?.digest ?? null, kind, runId, taskId, sealedAt: now.toISOString(), body };
    const record = { ...rest, digest: contentDigest(rest) };
    const broken = applyRecord(log.trials, record);
    if (broken) throw fail(broken.code, broken.problem);
    const bytes = Buffer.from(canonical(record) + '\n', 'utf8');
    const fd = openSync(path, 'a', 0o600);
    try {
      // A writer paused past the stale time may have lost its lock, and the log may have grown since it was read.
      if (!holdsLock(lockPath, lock) || fstatSync(fd).size !== log.size) throw fail('SWARM_SEAL_LOCKED', 'This writer lost the seal lock before it could append.');
      if (writeSync(fd, bytes) !== bytes.length) throw fail('SWARM_SEAL_BROKEN', 'The seal record was only partly written.');
      fsyncSync(fd);
    } finally { closeSync(fd); }
    if (process.platform === 'linux') { const dir = openSync(dirname(path), 'r'); try { fsyncSync(dir); } finally { closeSync(dir); } }
    return { record: JSON.parse(canonical(record)), head: { seq: record.seq, digest: record.digest } };
  } finally { releaseLock(lockPath, lock); }
}
