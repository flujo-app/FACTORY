// `factory swarm <sub>`: one JSON request in, one JSON line out. Experimental; the formats are versioned.
// Patches stay files of raw bytes and are read and written as Buffers, never as text.
import { closeSync, fstatSync, fsyncSync, openSync, readFileSync, readSync, renameSync, rmSync, writeSync } from 'node:fs';
import { sha256 } from './workflows/artifacts.mjs';
import { STRIP_RULES, stripTestEdits } from './workflows/strip.mjs';
import { LEAK_RULES, checkLeaks, fingerprintReferences } from './workflows/leak-guard.mjs';
import { SELECT_RULE, selectAttempt } from './workflows/select.mjs';
import { appendSeal, verifySealLog } from './workflows/seal.mjs';
import { BEST_OF_K_RULES, PLAIN_STRATEGY, STRATEGIES, WRITER_BRIEF, WRITER_TEST_LIMIT, isStuck, nextStep } from './workflows/best-of-k.mjs';
import { JUDGE_RULES, buildJudgeAnswerRequest, buildJudgePrompt, buildJudgeThinkRequest, combineOrders, scoreJudgeAnswer } from './workflows/judge.mjs';

export const FILE_LIMIT = 256 * 1024 * 1024;
export const LITERAL_LIMIT = 1024 * 1024;
export const SWARM_USAGE = 'Usage: factory swarm info\n'
  + '       factory swarm <strip|fingerprint|leak-check|select|seal|seal-verify|next|stuck|judge-prompt|judge-request|judge-score|judge-combine> <JSON | @file | ->\n'
  + 'Experimental. The request and result formats are described in WORKFLOWS.md, "Best-of-k attempts (experimental)".\n';
const FORMATS = ['factory.swarm.candidates/1', 'factory.swarm.decision/1', 'factory.swarm.fingerprint-result/1', 'factory.swarm.fingerprints/1',
  'factory.swarm.info/1', 'factory.swarm.judge-combine/1', 'factory.swarm.judge-prompt/1', 'factory.swarm.judge-request/1', 'factory.swarm.judge-score/1',
  'factory.swarm.leaks/1', 'factory.swarm.seal-check/1', 'factory.swarm.seal/1', 'factory.swarm.selection/1', 'factory.swarm.state/1', 'factory.swarm.strip/1', 'factory.swarm.stuck/1', 'factory.swarm.turns/1'];

const fail = (code, message) => Object.assign(new Error(message), { code });
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Reads `@file`, `-` (stdin) or a literal argument as bytes, within the size limits. */
export async function readInput(source, { stdin = process.stdin, fileLimit = FILE_LIMIT, literalLimit = LITERAL_LIMIT } = {}) {
  if (typeof source !== 'string') throw fail('SWARM_USAGE', 'Exactly one request argument is required.');
  if (source === '-') {
    const chunks = [];
    let size = 0;
    for await (const chunk of stdin) {
      size += chunk.length;
      if (size > fileLimit) { stdin.destroy?.(); throw tooLarge('Standard input', fileLimit); }
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  }
  if (source.startsWith('@')) {
    if (source.length === 1) throw fail('SWARM_USAGE', 'A file name must follow "@".');
    return readBytes(source.slice(1), fileLimit);
  }
  const bytes = Buffer.from(source, 'utf8');
  if (bytes.length > literalLimit) throw tooLarge('The request argument', literalLimit);
  return bytes;
}

const tooLarge = (what, limit) => fail('SWARM_INPUT_TOO_LARGE', `${what} is larger than ${limit} bytes; pass a bigger request as @file or -.`);
const fileError = (path, error) => fail('SWARM_FILE', `Cannot use the file ${JSON.stringify(path)}: ${error.code ?? error.message}.`);

/** Reads a whole file as bytes; a regular file larger than the limit is refused before it is read. */
export function readBytes(path, limit = FILE_LIMIT) {
  let fd;
  try { fd = openSync(path, 'r'); } catch (error) { throw fileError(path, error); }
  try {
    const info = fstatSync(fd);
    if (info.isDirectory()) throw fail('SWARM_FILE', `Cannot use the file ${JSON.stringify(path)}: it is a folder.`);
    if (info.size > limit) throw tooLarge(`The file ${JSON.stringify(path)}`, limit);
    // Pipes and devices report no size, so the limit is kept while reading: never more than one byte past it.
    const chunks = [];
    let size = 0;
    for (let want = Math.min(info.size, limit) + 1; ; want = Math.min(1024 * 1024, limit + 1 - size)) {
      const chunk = Buffer.allocUnsafe(want), read = readSync(fd, chunk, 0, want, null);
      if (read === 0) break;
      chunks.push(chunk.subarray(0, read));
      size += read;
      if (size > limit) throw tooLarge(`The file ${JSON.stringify(path)}`, limit);
    }
    return chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size);
  } catch (error) {
    throw error.code?.startsWith?.('SWARM_') ? error : fileError(path, error);
  } finally { closeSync(fd); }
}

/** Writes `<path>.next`, flushes it, then renames it over `path`, so a reader never sees half a file. */
export function writeBytes(path, bytes) {
  const next = path + '.next';
  try {
    const fd = openSync(next, 'w', 0o644);
    try {
      // One write may take only part of the bytes (for example on a full disk); the next one then fails.
      for (let at = 0; at < bytes.length;) {
        const wrote = writeSync(fd, bytes, at, bytes.length - at);
        if (wrote <= 0) throw new Error('no bytes were written');
        at += wrote;
      }
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(next, path);
  } catch (error) {
    try { rmSync(next, { force: true }); } catch { /* The first error is the one to report. */ }
    throw fileError(path, error);
  }
}

function parseJson(bytes) {
  let text = bytes.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  try { return JSON.parse(text); } catch (error) { throw fail('SWARM_BAD_JSON', `The request is not valid JSON: ${error.message}`); }
}

// Request objects of the file-based subcommands: unknown fields are refused, like every other swarm input.
function request(value, what, required, optional = []) {
  if (!isObject(value)) throw new TypeError(`The ${what} request must be a JSON object.`);
  for (const key of Object.keys(value)) if (!required.includes(key) && !optional.includes(key)) throw fail('SWARM_SCHEMA', `The ${what} request has an unknown field "${key}".`);
  for (const key of required) if (value[key] === undefined) throw fail('SWARM_SCHEMA', `The ${what} request needs "${key}".`);
  return value;
}
function filePath(value, name) {
  if (typeof value !== 'string' || value === '' || value.length > 4096 || value.includes('\0')) throw new TypeError(`${name} must be a file path.`);
  return value;
}
function list(value, name) {
  if (!Array.isArray(value)) throw new TypeError(`${name} must be a list.`);
  return value;
}

function info() {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  return { schema: 'factory.swarm.info/1', package: 'flujo-factory', version, formats: FORMATS,
    rules: { strip: STRIP_RULES, leak: LEAK_RULES, select: SELECT_RULE.version, bestOfK: BEST_OF_K_RULES, judge: JUDGE_RULES },
    strategies: STRATEGIES.map(({ id, brief }) => ({ id, brief })), writerBrief: WRITER_BRIEF, writerTestLimit: WRITER_TEST_LIMIT, plainStrategy: PLAIN_STRATEGY };
}

function strip(input) {
  const { patchPath, outPath, keep } = request(input, 'strip', ['patchPath', 'outPath'], ['keep']);
  const patch = readBytes(filePath(patchPath, 'patchPath'));
  const { result, kept } = stripTestEdits(patch, keep === undefined ? {} : { keep });
  writeBytes(filePath(outPath, 'outPath'), kept);
  return { ...result, out: { path: outPath, sha256: sha256(kept), bytes: kept.length } };
}

function fingerprint(input) {
  const { references, instructionPath, originalPath, outPath } = request(input, 'fingerprint', ['references', 'outPath'], ['instructionPath', 'originalPath']);
  filePath(outPath, 'outPath');
  const read = list(references, 'references').map((reference, index) => {
    const { label, patchPath } = request(reference, `references[${index}]`, ['label', 'patchPath']);
    return { label, patch: readBytes(filePath(patchPath, `references[${index}].patchPath`)) };
  });
  const instruction = instructionPath === undefined ? '' : readBytes(filePath(instructionPath, 'instructionPath'));
  // The original project as one text file: what it already holds is never a fingerprint.
  const original = originalPath === undefined ? '' : readBytes(filePath(originalPath, 'originalPath'));
  const fingerprints = fingerprintReferences({ references: read, instruction, original });
  writeBytes(outPath, Buffer.from(JSON.stringify(fingerprints) + '\n', 'utf8'));
  return { schema: 'factory.swarm.fingerprint-result/1', outPath, references: fingerprints.references.map(reference =>
    ({ label: reference.label, shingles: reference.shingles.length, wholeFiles: reference.wholeFiles.length, names: reference.names.length })) };
}

function leakCheck(input) {
  const { fingerprintsPath, items } = request(input, 'leak-check', ['fingerprintsPath', 'items']);
  const fingerprints = parseJson(readBytes(filePath(fingerprintsPath, 'fingerprintsPath')));
  return checkLeaks({ fingerprints, items: list(items, 'items').map((item, index) => {
    const { id, patchPath, commands } = request(item, `items[${index}]`, ['id', 'patchPath'], ['commands']);
    return commands === undefined ? { id, patch: readBytes(filePath(patchPath, `items[${index}].patchPath`)) }
      : { id, patch: readBytes(filePath(patchPath, `items[${index}].patchPath`)), commands };
  }) });
}

function seal(input) {
  const fields = request(input, 'seal', ['logPath', 'kind', 'runId', 'taskId'], ['selection', 'body']);
  const { logPath, kind, runId, taskId, selection, body } = fields;
  return appendSeal({ logPath, kind, runId, taskId, ...(selection === undefined ? {} : { selection }), ...(body === undefined ? {} : { body }) });
}

function sealVerify(input) {
  const { logPath, expect } = request(input, 'seal-verify', ['logPath'], ['expect']);
  return verifySealLog(expect === undefined ? { logPath } : { logPath, expect });
}

// Keeps only the fields that are given, so the library's own defaults apply to the rest.
const given = fields => Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));

// The judge prompt reads the task and both changes as UTF-8 text; bytes that are not UTF-8 become U+FFFD.
// splitTestsPath names a JSON file holding the list of tests that split the two changes: [{id, first, second}].
function judgePrompt(input) {
  const { taskPath, firstPatchPath, secondPatchPath, maxPatchChars, splitTestsPath, thinking } = request(input, 'judge-prompt',
    ['taskPath', 'firstPatchPath', 'secondPatchPath'], ['maxPatchChars', 'splitTestsPath', 'thinking']);
  const text = (path, name) => readBytes(filePath(path, name)).toString('utf8');
  const task = text(taskPath, 'taskPath').replace(/^\uFEFF/, '');
  const first = { patch: text(firstPatchPath, 'firstPatchPath') }, second = { patch: text(secondPatchPath, 'secondPatchPath') };
  const splitTests = splitTestsPath === undefined ? undefined : parseJson(readBytes(filePath(splitTestsPath, 'splitTestsPath')));
  return buildJudgePrompt({ task, first, second, ...given({ maxPatchChars, splitTests, thinking }) });
}

// One request body for the model, built from a saved judge prompt: step "think" (the thought; thinking prompts only)
// or step "answer" (one answer token with its top log probabilities). A field of the other step is refused; the
// think step also takes thinking: true (it always thinks), so one set of settings can be passed to both steps' calls.
const JUDGE_STEP_FIELDS = { think: ['thinkTokens', 'thinking'], answer: ['thought', 'cut', 'thinking', 'answerPrefix'] };
function judgeRequest(input) {
  if (!isObject(input)) throw new TypeError('The judge-request request must be a JSON object.');
  const { step } = input;
  if (step === undefined) throw fail('SWARM_SCHEMA', 'The judge-request request needs "step".');
  if (!(typeof step === 'string' && Object.hasOwn(JUDGE_STEP_FIELDS, step))) throw new TypeError('step must be "think" or "answer".');
  const fields = request(input, `judge-request (step ${step})`, ['step', 'promptPath', 'model'], JUDGE_STEP_FIELDS[step]);
  const { promptPath, model, thinkTokens, thought, cut, thinking, answerPrefix } = fields;
  if (step === 'think' && thinking !== undefined && thinking !== true) throw fail('SWARM_SCHEMA', 'The think step always thinks: thinking may only be true.');
  const prompt = parseJson(readBytes(filePath(promptPath, 'promptPath')));
  const body = step === 'think' ? buildJudgeThinkRequest({ prompt, model, ...given({ thinkTokens }) })
    : buildJudgeAnswerRequest({ prompt, model, ...given({ thought, cut, thinking, answerPrefix }) });
  return { schema: 'factory.swarm.judge-request/1', rules: JUDGE_RULES, body };
}

// Both orders of one pair x, y: first = the answer with x shown first, second = the answer with y shown first. s and
// pX are x's score; bias is the lean to the change shown first; ok only when both answers put enough of their
// probability on A or B (mass = P(A) + P(B) of each answer).
function judgeCombine(input) {
  const { first, second } = request(input, 'judge-combine', ['first', 'second']);
  const one = scoreJudgeAnswer(first), two = scoreJudgeAnswer(second);
  return { schema: 'factory.swarm.judge-combine/1', rules: JUDGE_RULES, ...combineOrders({ pFirstXFirst: one.pFirst, pFirstYFirst: two.pFirst }),
    ok: one.ok && two.ok, mass: [one.mass, two.mass] };
}

function judgeScore(input) {
  const { topLogprobs } = request(input, 'judge-score', ['topLogprobs']);
  return { schema: 'factory.swarm.judge-score/1', rules: JUDGE_RULES, ...scoreJudgeAnswer({ topLogprobs }) };
}

const COMMANDS = { info, strip, fingerprint, 'leak-check': leakCheck, select: selectAttempt, seal, 'seal-verify': sealVerify, next: nextStep, stuck: isStuck,
  'judge-prompt': judgePrompt, 'judge-request': judgeRequest, 'judge-score': judgeScore, 'judge-combine': judgeCombine };

/** Error codes on stderr: SWARM_* codes as thrown, TypeError as SWARM_BAD_INPUT, file system errors as SWARM_FILE. */
export function errorCode(error) {
  if (typeof error?.code === 'string' && error.code.startsWith('SWARM_')) return error.code;
  if (error instanceof TypeError) return 'SWARM_BAD_INPUT';
  if (error?.syscall) return 'SWARM_FILE';
  return 'SWARM_ERROR';
}

/** Runs one swarm subcommand and returns the exit code: 0 with one JSON line on stdout, or 1 with {code, message} on stderr. */
export async function runSwarmCli(args, { stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, limits = {} } = {}) {
  try {
    const [sub, source] = args;
    if (sub === '--help' || sub === 'help') { stdout.write(SWARM_USAGE); return 0; }
    if (!Object.hasOwn(COMMANDS, sub ?? '')) throw fail('SWARM_USAGE', SWARM_USAGE.trim());
    if (args.length !== (sub === 'info' ? 1 : 2)) throw fail('SWARM_USAGE', sub === 'info' ? 'swarm info takes no request.' : `swarm ${sub} takes exactly one request: JSON, @file or -.`);
    const input = sub === 'info' ? undefined : parseJson(await readInput(source, { stdin, ...limits }));
    stdout.write(JSON.stringify(COMMANDS[sub](input)) + '\n');
    return 0;
  } catch (error) {
    stderr.write(JSON.stringify({ code: errorCode(error), message: String(error?.message ?? error) }) + '\n');
    return 1;
  }
}
