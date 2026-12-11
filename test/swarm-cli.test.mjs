import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tempDir } from './support/temp-dir.mjs';
import { FILE_LIMIT, LITERAL_LIMIT, SWARM_USAGE, errorCode, readInput, runSwarmCli } from '../src/swarm-cli.mjs';
import { splitPatch } from '../src/workflows/strip.mjs';
import { sha256 } from '../src/workflows/artifacts.mjs';
import { JUDGE_THINK_STOP_LINE, buildJudgeAnswerRequest, buildJudgePrompt, buildJudgeThinkRequest, combineOrders, scoreJudgeAnswer } from '../src/workflows/judge.mjs';

const cliPath = fileURLToPath(new URL('../bin/factory-public.mjs', import.meta.url));
const swarmCliPath = fileURLToPath(new URL('../src/swarm-cli.mjs', import.meta.url));
const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const selectFixture = fileURLToPath(new URL('./fixtures/swarm/select/agreement.candidates.json', import.meta.url));
const root = tempDir('factory-swarm-cli-');
let fileCount = 0;
const file = (name, content) => { const path = join(root, `${++fileCount}-${name}`); writeFileSync(path, content); return path; };

// Temporary git repositories see only their own settings, so Windows and Linux make the same bytes.
const emptyConfig = file('empty.gitconfig', '');
const gitEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: emptyConfig, GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: gitEnv, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 });
function repo(name) {
  const dir = join(root, name);
  mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  for (const [key, value] of [['user.name', 'Swarm CLI'], ['user.email', 'cli@example.invalid'], ['core.autocrlf', 'false'], ['core.safecrlf', 'false']])
    git(dir, 'config', key, value);
  return dir;
}
function put(dir, files) {
  for (const [path, content] of Object.entries(files)) {
    const target = join(dir, ...path.split('/'));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
}

// One base commit; the attempt changes source (with bytes that are not UTF-8), adds a binary file and edits a test.
const work = repo('work');
put(work, { 'src/app.js': 'export const add = (a, b) => a + b;\n', 'test/app.test.js': 'import { add } from "../src/app.js";\nadd(1, 2);\n' });
git(work, 'add', '-A');
git(work, 'commit', '-q', '-m', 'base');
const base = git(work, 'rev-parse', 'HEAD').toString().trim();
const binary = Buffer.alloc(1024, 0).map((_, index) => (index * 37) % 256);
put(work, { 'src/app.js': Buffer.concat([Buffer.from('export const add = (a, b) => a + b;\n// caf'), Buffer.from([0xe9, 0xff, 0x0a])]),
  'src/logo.bin': binary, 'test/app.test.js': 'import { add } from "../src/app.js";\nadd(2, 2);\n' });
git(work, 'add', '-A');
const attemptPatch = git(work, 'diff', '--binary', '--cached', base);
git(work, 'reset', '-q', '--hard', base);
// A reference solution: one new file long enough to count as a whole file.
const solutionLines = Array.from({ length: 14 }, (_, index) => `export function steppedSlice${index}(items, start, stop, step) { return items.filter((_, at) => at >= start && at < stop && (at - start) % step === ${index % 3}); }`);
put(work, { 'src/stepped.js': solutionLines.join('\n') + '\n' });
git(work, 'add', '-A');
const solutionPatch = git(work, 'diff', '--binary', '--cached', base);
git(work, 'reset', '-q', '--hard', base);

const patchFile = file('attempt.patch', attemptPatch), solutionFile = file('solution.patch', solutionPatch);
const instructionFile = file('instruction.md', 'Add `steppedSlice` to src so a list can be cut with a step.\n');

function sink() {
  const chunks = [];
  return { write: chunk => { chunks.push(String(chunk)); return true; }, text: () => chunks.join('') };
}
// Runs the dispatcher in this process; stdin is whatever bytes are given.
async function cli(args, { stdin = [], limits } = {}) {
  const stdout = sink(), stderr = sink();
  const code = await runSwarmCli(args, { stdin: Readable.from(Array.isArray(stdin) ? stdin : [stdin]), stdout, stderr, limits });
  return { code, stdout: stdout.text(), stderr: stderr.text() };
}
// Runs the real command in a new process.
function bin(args, input) {
  return spawnSync(process.execPath, [cliPath, ...args], { input, maxBuffer: 64 << 20, windowsHide: true });
}
const json = text => { const lines = text.split('\n'); assert.equal(lines.length, 2, 'one JSON line'); assert.equal(lines[1], ''); return JSON.parse(lines[0]); };
function failed(result, code) {
  assert.equal(result.code ?? result.status, 1);
  assert.equal(String(result.stdout), '');
  const error = json(String(result.stderr));
  assert.deepEqual(Object.keys(error), ['code', 'message']);
  assert.equal(error.code, code, error.message);
  assert.ok(error.message.length > 0);
  return error;
}
// The same request as @file, as - and as a literal argument prints the same bytes (a repeated seal is read back from the log).
async function threeWays(sub, request) {
  const text = JSON.stringify(request);
  const results = [await cli([sub, '@' + file(`${sub}.json`, text)]), await cli([sub, '-'], { stdin: Buffer.from(text) }), await cli([sub, text])];
  for (const result of results) assert.equal(result.code, 0, result.stderr);
  for (const other of results.slice(1)) assert.equal(other.stdout, results[0].stdout, `${sub}: the same request prints the same bytes`);
  return json(results[0].stdout);
}

test('factory --help lists swarm, and swarm info reports the package version, formats, rules and briefs', () => {
  const help = bin(['--help']);
  assert.equal(help.status, 0);
  // The swarm line of the usage text, exactly.
  assert.ok(String(help.stdout).split('\n').includes('Best-of-k attempts (experimental): factory swarm '
    + '<info|strip|fingerprint|leak-check|select|seal|seal-verify|next|stuck|judge-prompt|judge-request|judge-score|judge-combine> [JSON | @file | -]'),
  String(help.stdout));
  const result = bin(['swarm', 'info']);
  assert.equal(result.status, 0, String(result.stderr));
  const info = json(String(result.stdout));
  assert.equal(info.schema, 'factory.swarm.info/1');
  assert.equal(info.package, packageJson.name);
  assert.equal(info.version, packageJson.version);
  assert.deepEqual(info.rules, { strip: 'strip/2', leak: 'leak/2', select: 'select/2', bestOfK: 'best-of-k/2', judge: 'judge/2' });
  for (const format of ['candidates', 'selection', 'seal', 'seal-check', 'fingerprints', 'fingerprint-result', 'leaks', 'strip', 'state', 'decision', 'turns', 'stuck',
    'judge-prompt', 'judge-request', 'judge-score', 'judge-combine'])
    assert.ok(info.formats.includes(`factory.swarm.${format}/1`), format);
  assert.deepEqual(info.formats, [...info.formats].sort(), 'formats are sorted');
  assert.equal(info.strategies.length, 11);
  assert.deepEqual(info.strategies[0], { id: 'repeat', brief: '' });
  assert.match(info.writerBrief, /^You write tests only\./);
  assert.equal(info.writerTestLimit, 50);
  assert.equal(info.plainStrategy, 'repeat');
  assert.ok(info.strategies.some(strategy => strategy.id === info.plainStrategy), 'the plain strategy is one of the strategies');
  assert.deepEqual(Object.keys(info), ['schema', 'package', 'version', 'formats', 'rules', 'strategies', 'writerBrief', 'writerTestLimit', 'plainStrategy']);
  // The swarm usage text names every sub-command; `swarm --help` prints it as it is.
  const expectedUsage = 'Usage: factory swarm info\n'
    + '       factory swarm <strip|fingerprint|leak-check|select|seal|seal-verify|next|stuck|judge-prompt|judge-request|judge-score|judge-combine> <JSON | @file | ->\n'
    + 'Experimental. The request and result formats are described in WORKFLOWS.md, "Best-of-k attempts (experimental)".\n';
  assert.equal(SWARM_USAGE, expectedUsage);
  const swarmHelp = bin(['swarm', '--help']);
  assert.equal(swarmHelp.status, 0);
  assert.equal(String(swarmHelp.stdout), expectedUsage);
});

test('a swarm call never loads the database or workflow modules', () => {
  const source = readFileSync(cliPath, 'utf8');
  assert.doesNotMatch(source, /^import .*(public-sdk|workflows\/local)/m, 'the old modules are imported only on the old path');
  const swarm = readFileSync(new URL('../src/swarm-cli.mjs', import.meta.url), 'utf8');
  for (const [, path] of swarm.matchAll(/^import .* from '([^']+)';$/gm))
    assert.ok(path.startsWith('node:') || /^\.\/workflows\/(artifacts|strip|leak-guard|select|seal|best-of-k|judge)\.mjs$/.test(path), path);
});

test('strip keeps the bytes of a binary patch and of text that is not UTF-8', async () => {
  const outPath = join(root, 'kept.patch');
  const result = await threeWays('strip', { patchPath: patchFile, outPath });
  assert.equal(result.schema, 'factory.swarm.strip/1');
  assert.deepEqual(result.files.map(entry => [entry.new, entry.class, entry.kept, entry.binary]),
    [['src/app.js', 'source', true, false], ['src/logo.bin', 'source', true, true], ['test/app.test.js', 'test-file', false, false]]);
  assert.equal(result.brokeRule, true);
  const expected = Buffer.concat(splitPatch(attemptPatch).filter(block => block.new.startsWith('src/')).map(block => block.bytes));
  const kept = readFileSync(outPath);
  assert.ok(kept.equals(expected), 'the kept patch holds the source blocks byte for byte');
  assert.deepEqual(result.out, { path: outPath, sha256: sha256(expected), bytes: expected.length });
  assert.ok(!existsSync(outPath + '.next'), 'no .next file stays behind');
  // The kept patch applies on the original code and gives the same files back.
  const check = repo('apply');
  git(check, 'fetch', '-q', work, 'main');
  git(check, 'reset', '-q', '--hard', base);
  git(check, 'apply', '--binary', outPath);
  assert.ok(readFileSync(join(check, 'src', 'logo.bin')).equals(binary));
  assert.equal(readFileSync(join(check, 'src', 'app.js')).at(-2), 0xff);
  // The real command writes the same bytes.
  const viaBin = bin(['swarm', 'strip', '@' + file('strip-bin.json', JSON.stringify({ patchPath: patchFile, outPath: join(root, 'kept-bin.patch'), keep: 'source' }))]);
  assert.equal(viaBin.status, 0, String(viaBin.stderr));
  assert.ok(readFileSync(join(root, 'kept-bin.patch')).equals(expected));
  const tests = await cli(['strip', JSON.stringify({ patchPath: patchFile, outPath: join(root, 'tests.patch'), keep: 'tests' })]);
  assert.equal(tests.code, 0, tests.stderr);
  assert.equal(readFileSync(join(root, 'tests.patch')).length, 0, 'an edit of an existing test is not an added test');
});

test('fingerprint writes the fingerprint file and reports counts only; leak-check reads it', async () => {
  const outPath = join(root, 'fp.json');
  const made = await threeWays('fingerprint', { references: [{ label: 'solution', patchPath: solutionFile }], instructionPath: instructionFile, outPath });
  assert.equal(made.schema, 'factory.swarm.fingerprint-result/1');
  assert.equal(made.outPath, outPath);
  assert.deepEqual(made.references.map(reference => Object.keys(reference)), [['label', 'shingles', 'wholeFiles', 'names']]);
  assert.equal(made.references[0].wholeFiles, 1);
  const stored = JSON.parse(readFileSync(outPath, 'utf8'));
  assert.equal(stored.schema, 'factory.swarm.fingerprints/1');
  assert.equal(stored.references[0].shingles.length, made.references[0].shingles);
  assert.doesNotMatch(readFileSync(outPath, 'utf8'), /steppedSlice/, 'no plain text from the reference');
  const leaks = await threeWays('leak-check', { fingerprintsPath: outPath,
    items: [{ id: 'a1', patchPath: solutionFile }, { id: 'a2', patchPath: patchFile, commands: ['cat /solution/solution.patch'] }] });
  assert.equal(leaks.schema, 'factory.swarm.leaks/1');
  assert.deepEqual(leaks.items.map(item => item.verdict), ['leak', 'suspect']);
  assert.deepEqual(leaks.items[1].processFlags, ['reads-solution', 'binary-not-scanned'], 'the attempt patch holds a binary file');
  failed(await cli(['leak-check', JSON.stringify({ fingerprintsPath: patchFile, items: [] })]), 'SWARM_BAD_JSON');
  failed(await cli(['leak-check', JSON.stringify({ fingerprintsPath: selectFixture, items: [] })]), 'SWARM_SCHEMA');
});

test('fingerprint reads the original project from originalPath: what it already holds is never a fingerprint', async () => {
  // The original project already holds the same code in another file, so the reference adds nothing of its own.
  const originalFile = file('original.txt', `// vendor/stepped.js\n${solutionLines.join('\n')}\n`);
  const outPath = join(root, 'fp-original.json');
  const made = await threeWays('fingerprint', { references: [{ label: 'solution', patchPath: solutionFile }], instructionPath: instructionFile, originalPath: originalFile, outPath });
  assert.deepEqual(made.references, [{ label: 'solution', shingles: 0, wholeFiles: 0, names: 0 }]);
  const leaks = await threeWays('leak-check', { fingerprintsPath: outPath, items: [{ id: 'a1', patchPath: solutionFile }] });
  assert.deepEqual(leaks.items.map(item => item.verdict), ['clean']);
  // An original project that shares nothing changes nothing.
  for (const [name, extra] of [['fp-plain.json', {}], ['fp-unrelated.json', { originalPath: file('unrelated.txt', 'print("hello")\n') }]]) {
    const result = await cli(['fingerprint', JSON.stringify({ references: [{ label: 'solution', patchPath: solutionFile }], instructionPath: instructionFile, ...extra, outPath: join(root, name) })]);
    assert.equal(result.code, 0, result.stderr);
  }
  assert.ok(readFileSync(join(root, 'fp-unrelated.json')).equals(readFileSync(join(root, 'fp-plain.json'))), 'the same fingerprints as without originalPath');
  assert.equal(JSON.parse(readFileSync(join(root, 'fp-plain.json'), 'utf8')).references[0].wholeFiles.length, 1);

  const missing = join(root, 'no-original.txt'), missingOut = join(root, 'fp-missing.json');
  const error = failed(await cli(['fingerprint', JSON.stringify({ references: [{ label: 'solution', patchPath: solutionFile }], originalPath: missing, outPath: missingOut })]), 'SWARM_FILE');
  assert.match(error.message, /no-original\.txt.*ENOENT/);
  assert.ok(!existsSync(missingOut), 'a failed request writes no fingerprint file');
  failed(await cli(['fingerprint', JSON.stringify({ references: [{ label: 'solution', patchPath: solutionFile }], originalPath: root, outPath: missingOut })]), 'SWARM_FILE');
  failed(await cli(['fingerprint', JSON.stringify({ references: [{ label: 'solution', patchPath: solutionFile }], originalPath: 7, outPath: missingOut })]), 'SWARM_BAD_INPUT');
  failed(await cli(['fingerprint', JSON.stringify({ references: [{ label: 'solution', patchPath: solutionFile }], originalText: 'x', outPath: missingOut })]), 'SWARM_SCHEMA');
});

test('select, seal and seal-verify work together', async () => {
  const candidates = JSON.parse(readFileSync(selectFixture, 'utf8'));
  const selection = await threeWays('select', candidates);
  assert.equal(selection.schema, 'factory.swarm.selection/1');
  assert.ok(selection.pick, 'the fixture has a pick');
  const viaBin = bin(['swarm', 'select', '-'], readFileSync(selectFixture));
  assert.equal(viaBin.status, 0, String(viaBin.stderr));
  assert.deepEqual(json(String(viaBin.stdout)), selection);

  const logPath = join(root, 'seal', 'seal.jsonl'), ids = { runId: 'run-1', taskId: candidates.taskId };
  const pick = await threeWays('seal', { logPath, kind: 'pick', ...ids, selection });
  assert.deepEqual(pick.head, { seq: 1, digest: pick.record.digest }, 'the same pick three times is sealed once');
  const commit = await threeWays('seal', { logPath, kind: 'commit', ...ids, body: { pickSeq: 1, pickDigest: pick.record.digest,
    commitId: selection.pick.commitId, treeId: selection.pick.treeId, collectedPatchSha256: selection.pick.patchSha256 } });
  assert.equal(commit.record.seq, 2);
  const abort = await cli(['seal', JSON.stringify({ logPath, kind: 'abort', runId: 'run-2', taskId: candidates.taskId, body: { pickSeq: null, code: 'TEST_ABORT', message: 'Stopped on purpose.' } })]);
  assert.equal(abort.code, 0, abort.stderr);
  failed(await cli(['seal', JSON.stringify({ logPath, kind: 'commit', ...ids, body: { pickSeq: 1, pickDigest: pick.record.digest,
    commitId: selection.pick.commitId, treeId: selection.pick.treeId, collectedPatchSha256: '0'.repeat(64) } })]), 'SWARM_SEAL_DUPLICATE');

  const verified = await threeWays('seal-verify', { logPath, expect: [{ ...ids, patchSha256: selection.pick.patchSha256, head: commit.head }] });
  assert.equal(verified.schema, 'factory.swarm.seal-check/1');
  assert.equal(verified.ok, true);
  assert.equal(verified.count, 3);
  assert.deepEqual(verified.trials.map(trial => [trial.runId, trial.committed, trial.abort]), [['run-1', true, null], ['run-2', false, 'TEST_ABORT']]);
  // A changed byte is found, and the check still exits 0 with ok: false.
  const text = readFileSync(logPath, 'utf8');
  writeFileSync(logPath, text.replace('Stopped on purpose.', 'Stopped on purpose!'));
  const broken = bin(['swarm', 'seal-verify', JSON.stringify({ logPath })]);
  assert.equal(broken.status, 0, String(broken.stderr));
  const check = json(String(broken.stdout));
  assert.equal(check.ok, false);
  assert.equal(check.problems[0].line, 3);
  failed(await cli(['seal', JSON.stringify({ logPath, kind: 'abort', runId: 'run-3', taskId: 'x', body: { pickSeq: null, code: 'X', message: 'x' } })]), 'SWARM_SEAL_BROKEN');
  assert.deepEqual(readdirSync(dirname(logPath)).sort(), ['seal.jsonl'], 'no lock file stays behind');
});

test('next and stuck', async () => {
  const decision = await threeWays('next', { schema: 'factory.swarm.state/1', taskId: 'task-1', effort: 'medium', attempts: [], writers: [], selection: null,
    clock: { nowMs: 600_000, startedMs: 0, deadlineMs: 10_200_000, latestWaveStartMs: 4_500_000, attemptCapMs: 6_000_000 } });
  assert.deepEqual([decision.schema, decision.action, decision.reason, decision.attempts.length, decision.writers.length], ['factory.swarm.decision/1', 'run', 'start', 4, 2]);
  const turn = command => ({ command, changed: true, promptTokens: 100 });
  const stuck = await threeWays('stuck', { schema: 'factory.swarm.turns/1', contextWindow: null, turns: [turn('ls'), turn('ls'), turn('ls')] });
  assert.deepEqual([stuck.schema, stuck.stuck, stuck.rule], ['factory.swarm.stuck/1', true, 'same-command']);
});

test('judge-prompt reads the task and both changes from files and builds the same prompt as the library', async () => {
  // The attempt patch holds a binary file and bytes that are not UTF-8; the task file starts with a byte order mark.
  const taskText = 'Add `steppedSlice` to src so a list can be cut with a step.\n';
  const taskFile = file('judge-task.md', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(taskText)]));
  const forward = await threeWays('judge-prompt', { taskPath: taskFile, firstPatchPath: patchFile, secondPatchPath: solutionFile });
  const library = buildJudgePrompt({ task: taskText, first: { patch: attemptPatch.toString('utf8') }, second: { patch: solutionPatch.toString('utf8') } });
  assert.deepEqual(forward, library);
  assert.equal(forward.schema, 'factory.swarm.judge-prompt/1');
  assert.equal(forward.rules, 'judge/2');
  const user = forward.messages[1].content;
  assert.ok(user.includes('[Binary file src/logo.bin (added): its contents are not shown.]\n'));
  assert.ok(user.includes('+// caf\uFFFD\uFFFD\n'), 'bytes that are not UTF-8 become U+FFFD');
  assert.ok(user.startsWith('The task:\n```\n' + taskText + '```\n'), 'the byte order mark is not part of the task');
  // The other order swaps only the two changes.
  const backward = await threeWays('judge-prompt', { taskPath: taskFile, firstPatchPath: solutionFile, secondPatchPath: patchFile });
  assert.deepEqual(backward, buildJudgePrompt({ task: taskText, first: { patch: solutionPatch.toString('utf8') }, second: { patch: attemptPatch.toString('utf8') } }));
  // maxPatchChars cuts each change with a note; the real command prints the same line.
  const request = { taskPath: taskFile, firstPatchPath: solutionFile, secondPatchPath: patchFile, maxPatchChars: 400 };
  const cut = await threeWays('judge-prompt', request);
  assert.match(cut.messages[1].content, /\[The change is cut here: \d+ more characters in \d+ more lines? are not shown\.\]\n`{3}\n\nChange B:/);
  const viaBin = bin(['swarm', 'judge-prompt', '-'], JSON.stringify(request));
  assert.equal(viaBin.status, 0, String(viaBin.stderr));
  assert.deepEqual(json(String(viaBin.stdout)), cut);

  failed(await cli(['judge-prompt', JSON.stringify({ taskPath: taskFile, firstPatchPath: patchFile })]), 'SWARM_SCHEMA');
  failed(await cli(['judge-prompt', JSON.stringify({ taskPath: taskFile, firstPatchPath: patchFile, secondPatchPath: solutionFile, strategy: 'repeat' })]), 'SWARM_SCHEMA');
  failed(await cli(['judge-prompt', JSON.stringify({ taskPath: taskFile, firstPatchPath: patchFile, secondPatchPath: join(root, 'missing.patch') })]), 'SWARM_FILE');
  failed(await cli(['judge-prompt', JSON.stringify({ taskPath: 7, firstPatchPath: patchFile, secondPatchPath: solutionFile })]), 'SWARM_BAD_INPUT');
  failed(await cli(['judge-prompt', JSON.stringify({ taskPath: taskFile, firstPatchPath: patchFile, secondPatchPath: solutionFile, maxPatchChars: 0 })]), 'SWARM_BAD_INPUT');
  failed(await cli(['judge-prompt', JSON.stringify({ taskPath: file('empty-task.md', '\n'), firstPatchPath: patchFile, secondPatchPath: solutionFile })]), 'SWARM_BAD_INPUT');
  failed(await cli(['judge-prompt', JSON.stringify({ taskPath: taskFile, firstPatchPath: taskFile, secondPatchPath: solutionFile })]), 'SWARM_PATCH_HEADER');
});

// Shared by the judge-prompt, judge-request and judge-combine tests below.
const judgeTaskText = 'Add `steppedSlice` to src so a list can be cut with a step.\n';
const judgeTaskFile = file('judge-task-2.md', judgeTaskText);
const judgeLibrary = extra => buildJudgePrompt({ task: judgeTaskText, first: { patch: attemptPatch.toString('utf8') }, second: { patch: solutionPatch.toString('utf8') }, ...extra });

test('judge-prompt reads the split tests from splitTestsPath and takes thinking, as the library does', async () => {
  const splitTests = [{ id: 'test_step_two', first: 'fail', second: 'pass' }, { id: 'test_empty_list', first: 'pass', second: 'fail' }];
  // A byte order mark in front of the list is allowed, as in every other JSON file the swarm commands read.
  const splitTestsPath = file('split.json', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify(splitTests))]));
  const base = { taskPath: judgeTaskFile, firstPatchPath: patchFile, secondPatchPath: solutionFile };
  const withSplit = await threeWays('judge-prompt', { ...base, splitTestsPath });
  assert.deepEqual(withSplit, judgeLibrary({ splitTests }));
  assert.ok(withSplit.messages[1].content.includes('Tests that split the two changes:\n```\ntest_empty_list: A pass / B fail\ntest_step_two: A fail / B pass\n```\n'));
  assert.match(withSplit.messages[0].content, /Think briefly, then answer with exactly one letter: A or B\.$/);
  // An empty list shows the fixed line; thinking: false gives the one-step prompt; both together work.
  const none = await threeWays('judge-prompt', { ...base, splitTestsPath: file('split-none.json', '[]'), thinking: false });
  assert.deepEqual(none, judgeLibrary({ splitTests: [], thinking: false }));
  assert.ok(none.messages[1].content.includes('No test splits the two changes.\n'));
  assert.equal(none.request.max_tokens, 1);
  assert.deepEqual(await threeWays('judge-prompt', { ...base, thinking: true, maxPatchChars: 300 }), judgeLibrary({ thinking: true, maxPatchChars: 300 }));
  // Without splitTestsPath there is no split block at all.
  assert.ok(!(await threeWays('judge-prompt', base)).messages[1].content.includes('Tests that split'));
  const viaBin = bin(['swarm', 'judge-prompt', '-'], JSON.stringify({ ...base, splitTestsPath, thinking: false }));
  assert.equal(viaBin.status, 0, String(viaBin.stderr));
  assert.deepEqual(json(String(viaBin.stdout)), judgeLibrary({ splitTests, thinking: false }));

  failed(await cli(['judge-prompt', JSON.stringify({ ...base, splitTestsPath: join(root, 'no-split.json') })]), 'SWARM_FILE');
  failed(await cli(['judge-prompt', JSON.stringify({ ...base, splitTestsPath: file('split-bad.json', '[{') })]), 'SWARM_BAD_JSON');
  failed(await cli(['judge-prompt', JSON.stringify({ ...base, splitTestsPath: file('split-object.json', JSON.stringify({ splitTests })) })]), 'SWARM_BAD_INPUT');
  failed(await cli(['judge-prompt', JSON.stringify({ ...base, splitTestsPath: file('split-same.json', JSON.stringify([{ id: 't', first: 'pass', second: 'pass' }])) })]), 'SWARM_SCHEMA');
  failed(await cli(['judge-prompt', JSON.stringify({ ...base, splitTestsPath: file('split-writer.json', JSON.stringify([{ id: 'w1:t', first: 'pass', second: 'fail' }])) })]), 'SWARM_SCHEMA');
  failed(await cli(['judge-prompt', JSON.stringify({ ...base, splitTestsPath: 7 })]), 'SWARM_BAD_INPUT');
  failed(await cli(['judge-prompt', JSON.stringify({ ...base, thinking: 'yes' })]), 'SWARM_BAD_INPUT');
  failed(await cli(['judge-prompt', JSON.stringify({ ...base, splitTests })]), 'SWARM_SCHEMA');
});

test('judge-request builds the thinking step and the answer step from a prompt file', async () => {
  const promptPath = join(root, 'judge-prompt.json'), plainPath = join(root, 'judge-prompt-plain.json');
  writeFileSync(promptPath, (await cli(['judge-prompt', JSON.stringify({ taskPath: judgeTaskFile, firstPatchPath: patchFile, secondPatchPath: solutionFile })])).stdout);
  writeFileSync(plainPath, (await cli(['judge-prompt', JSON.stringify({ taskPath: judgeTaskFile, firstPatchPath: patchFile, secondPatchPath: solutionFile, thinking: false })])).stdout);
  const prompt = judgeLibrary(), plain = judgeLibrary({ thinking: false }), model = 'test-model';

  const think = await threeWays('judge-request', { step: 'think', promptPath, model });
  assert.deepEqual(Object.keys(think), ['schema', 'rules', 'body']);
  assert.deepEqual(think, { schema: 'factory.swarm.judge-request/1', rules: 'judge/2', body: buildJudgeThinkRequest({ prompt, model }) });
  assert.deepEqual(think.body, { model, messages: prompt.messages, chat_template_kwargs: { enable_thinking: true }, max_tokens: 768, temperature: 0, stop: ['</think>'] });
  assert.equal((await threeWays('judge-request', { step: 'think', promptPath, model, thinkTokens: 512 })).body.max_tokens, 512);

  // The answer step: the thought is prefilled, a cut thought gets the stop line, and the model only continues it.
  const thought = 'Change A keeps the step; change B drops it.';
  const answer = await threeWays('judge-request', { step: 'answer', promptPath, model, thought, cut: true });
  assert.deepEqual(answer, { schema: 'factory.swarm.judge-request/1', rules: 'judge/2', body: buildJudgeAnswerRequest({ prompt, model, thought, cut: true }) });
  assert.deepEqual(answer.body.messages.at(-1), { role: 'assistant', content: `<think>\n${thought}\n${JUDGE_THINK_STOP_LINE}\n</think>\n\nAnswer: Change` });
  assert.equal(answer.body.continue_final_message, true);
  assert.equal(answer.body.add_generation_prompt, false);
  assert.deepEqual([answer.body.max_tokens, answer.body.temperature, answer.body.logprobs, answer.body.top_logprobs], [1, 0, true, 20]);
  const spaced = await threeWays('judge-request', { step: 'answer', promptPath, model, thought, answerPrefix: 'Answer: Change ' });
  assert.equal(spaced.body.messages.at(-1).content, `<think>\n${thought}\n</think>\n\nAnswer: Change `);
  const oneStep = await threeWays('judge-request', { step: 'answer', promptPath: plainPath, model, thinking: false });
  assert.deepEqual(oneStep.body, buildJudgeAnswerRequest({ prompt: plain, model, thinking: false }));
  assert.equal(oneStep.body.messages.at(-1).content, 'Answer: Change');
  assert.deepEqual(oneStep.body.chat_template_kwargs, { enable_thinking: false });
  for (const result of [think, answer, spaced, oneStep]) assert.notEqual(result.body.add_generation_prompt, true);
  const viaBin = bin(['swarm', 'judge-request', '-'], JSON.stringify({ step: 'answer', promptPath, model, thought, cut: true }));
  assert.equal(viaBin.status, 0, String(viaBin.stderr));
  assert.deepEqual(json(String(viaBin.stdout)), answer);

  // thinking: true is also taken on the think step (the brief lists every field for both steps); it changes nothing.
  assert.deepEqual(await threeWays('judge-request', { step: 'think', promptPath, model, thinking: true }), think);

  const think1 = { step: 'think', promptPath, model };
  // A missing step is named as missing, even when answer-step fields are given.
  assert.match(failed(await cli(['judge-request', JSON.stringify({ promptPath, model })]), 'SWARM_SCHEMA').message, /needs "step"/);
  assert.match(failed(await cli(['judge-request', JSON.stringify({ promptPath, model, thought })]), 'SWARM_SCHEMA').message, /needs "step"/);
  failed(await cli(['judge-request', JSON.stringify({ step: 'think', promptPath })]), 'SWARM_SCHEMA');
  failed(await cli(['judge-request', JSON.stringify({ step: 'grade', promptPath, model })]), 'SWARM_BAD_INPUT');
  failed(await cli(['judge-request', JSON.stringify({ ...think1, thought })]), 'SWARM_SCHEMA');
  failed(await cli(['judge-request', JSON.stringify({ ...think1, answerPrefix: 'Answer: Change' })]), 'SWARM_SCHEMA');
  failed(await cli(['judge-request', JSON.stringify({ ...think1, thinking: false })]), 'SWARM_SCHEMA');
  failed(await cli(['judge-request', JSON.stringify({ step: 'answer', promptPath, model, thinkTokens: 512 })]), 'SWARM_SCHEMA');
  failed(await cli(['judge-request', JSON.stringify({ ...think1, extra: 1 })]), 'SWARM_SCHEMA');
  failed(await cli(['judge-request', JSON.stringify({ ...think1, thinkTokens: 0 })]), 'SWARM_BAD_INPUT');
  failed(await cli(['judge-request', JSON.stringify({ step: 'answer', promptPath, model, answerPrefix: 'Answer:' })]), 'SWARM_BAD_INPUT');
  failed(await cli(['judge-request', JSON.stringify({ step: 'answer', promptPath, model, thought: 'x</think>y' })]), 'SWARM_BAD_INPUT');
  // A prompt of the other kind, an old or a broken prompt file, or a missing one, is refused.
  failed(await cli(['judge-request', JSON.stringify({ step: 'think', promptPath: plainPath, model })]), 'SWARM_SCHEMA');
  failed(await cli(['judge-request', JSON.stringify({ step: 'answer', promptPath, model, thinking: false })]), 'SWARM_SCHEMA');
  failed(await cli(['judge-request', JSON.stringify({ ...think1, promptPath: file('old-prompt.json', JSON.stringify({ ...prompt, rules: 'judge/1' })) })]), 'SWARM_SCHEMA');
  failed(await cli(['judge-request', JSON.stringify({ ...think1, promptPath: file('bad-prompt.json', '{"schema"') })]), 'SWARM_BAD_JSON');
  failed(await cli(['judge-request', JSON.stringify({ ...think1, promptPath: file('list-prompt.json', '[]') })]), 'SWARM_BAD_INPUT');
  failed(await cli(['judge-request', JSON.stringify({ ...think1, promptPath: join(root, 'no-prompt.json') })]), 'SWARM_FILE');
  failed(await cli(['judge-request', JSON.stringify({ ...think1, promptPath: 7 })]), 'SWARM_BAD_INPUT');
  failed(await cli(['judge-request', JSON.stringify({ ...think1, model: 'two\nlines' })]), 'SWARM_BAD_INPUT');
  failed(await cli(['judge-request', '[]']), 'SWARM_BAD_INPUT');
});

test('judge-combine scores both orders and combines them, so a lean to the first position cancels', async () => {
  // P(A) and P(B) of each answer; pFirst = A / (A + B).
  const answer = (a, b) => ({ topLogprobs: [{ token: 'A', logprob: Math.log(a) }, { token: ' B', logprob: Math.log(b) }, { token: 'The', logprob: Math.log(0.01) }] });
  const expected = (first, second) => {
    const one = scoreJudgeAnswer(first), two = scoreJudgeAnswer(second);
    return { schema: 'factory.swarm.judge-combine/1', rules: 'judge/2', ...combineOrders({ pFirstXFirst: one.pFirst, pFirstYFirst: two.pFirst }),
      ok: one.ok && two.ok, mass: [one.mass, two.mass] };
  };
  // x shown first: A 0.8 (x); y shown first: A 0.3, so B 0.6 (x again). Both orders prefer x.
  const first = answer(0.8, 0.1), second = answer(0.3, 0.6);
  const combined = await threeWays('judge-combine', { first, second });
  assert.deepEqual(Object.keys(combined), ['schema', 'rules', 's', 'pX', 'bias', 'consistent', 'ok', 'mass']);
  assert.deepEqual(combined, expected(first, second));
  assert.equal(combined.consistent, true);
  assert.equal(combined.ok, true);
  assert.deepEqual(combined.mass, [0.9, 0.9]);
  assert.ok(combined.pX > 0.5 && combined.s > 0);
  // Swapping the two orders gives y's view: the score turns, the lean stays.
  const swapped = await threeWays('judge-combine', { first: second, second: first });
  assert.ok(Math.abs(swapped.s + combined.s) < 1e-12 && Math.abs(swapped.bias - combined.bias) < 1e-12);
  // The same answer in both orders is only a lean to the first position: no preference, flagged as not consistent.
  const leaning = await threeWays('judge-combine', { first: answer(0.7, 0.2), second: answer(0.7, 0.2) });
  assert.ok(Math.abs(leaning.s) < 1e-12 && Math.abs(leaning.pX - 0.5) < 1e-12 && leaning.bias > 0);
  assert.equal(leaning.consistent, false);
  // Too little probability on A and B in one order: ok is false, and the masses say which.
  const thin = await threeWays('judge-combine', { first, second: { topLogprobs: [{ token: 'A', logprob: Math.log(0.2) }, { token: 'Sure', logprob: Math.log(0.7) }] } });
  assert.deepEqual([thin.ok, thin.mass], [false, [0.9, 0.2]]);
  assert.ok(Number.isFinite(thin.s), 'an answer with only A is clipped, so the score stays finite');
  const nothing = await threeWays('judge-combine', { first, second: { topLogprobs: [] } });
  assert.deepEqual([nothing.ok, nothing.mass], [false, [0.9, 0]]);
  const viaBin = bin(['swarm', 'judge-combine', JSON.stringify({ first, second })]);
  assert.equal(viaBin.status, 0, String(viaBin.stderr));
  assert.deepEqual(json(String(viaBin.stdout)), combined);

  failed(await cli(['judge-combine', JSON.stringify({ first })]), 'SWARM_SCHEMA');
  failed(await cli(['judge-combine', JSON.stringify({ first, second, pair: 'a1,a2' })]), 'SWARM_SCHEMA');
  failed(await cli(['judge-combine', JSON.stringify({ first: { ...first, attempt: 'a1' }, second })]), 'SWARM_SCHEMA');
  failed(await cli(['judge-combine', JSON.stringify({ first: 'A', second })]), 'SWARM_BAD_INPUT');
  failed(await cli(['judge-combine', JSON.stringify({ first, second: { topLogprobs: 'A' } })]), 'SWARM_BAD_INPUT');
  failed(await cli(['judge-combine', '[]']), 'SWARM_BAD_INPUT');
});

test('judge-score turns the first token\'s top log probabilities into pFirst, mass and ok', async () => {
  const topLogprobs = [{ token: 'A', logprob: Math.log(0.6), bytes: [65] }, { token: ' B', logprob: Math.log(0.3), bytes: [32, 66] }, { token: 'The', logprob: Math.log(0.05) }];
  const score = await threeWays('judge-score', { topLogprobs });
  assert.deepEqual(score, { schema: 'factory.swarm.judge-score/1', rules: 'judge/2', ...scoreJudgeAnswer({ topLogprobs }) });
  assert.deepEqual([score.pFirst, score.mass, score.ok], [0.667, 0.9, true]);
  assert.deepEqual(await threeWays('judge-score', { topLogprobs: [{ token: 'Sure', logprob: -0.01 }] }),
    { schema: 'factory.swarm.judge-score/1', rules: 'judge/2', pFirst: 0.5, mass: 0, ok: false });
  const viaBin = bin(['swarm', 'judge-score', JSON.stringify({ topLogprobs })]);
  assert.equal(viaBin.status, 0, String(viaBin.stderr));
  assert.deepEqual(json(String(viaBin.stdout)), score);
  failed(await cli(['judge-score', '{}']), 'SWARM_SCHEMA');
  failed(await cli(['judge-score', JSON.stringify({ topLogprobs, first: 'a1' })]), 'SWARM_SCHEMA');
  failed(await cli(['judge-score', JSON.stringify({ topLogprobs: 'A' })]), 'SWARM_BAD_INPUT');
  failed(await cli(['judge-score', JSON.stringify({ topLogprobs: [{ token: 'A' }] })]), 'SWARM_BAD_INPUT');
  failed(await cli(['judge-score', '[]']), 'SWARM_BAD_INPUT');
  failed(await cli(['judge-score']), 'SWARM_USAGE');
});

test('a 5 MiB request works through @file and through standard input', () => {
  const turns = [];
  for (let index = 0; turns.length * 100 < 5.5 * 1024 * 1024; index++) turns.push({ command: `npm test -- --run test/area-${index}/a-long-file-name-${index}.test.js`, changed: true, promptTokens: index });
  const text = JSON.stringify({ schema: 'factory.swarm.turns/1', contextWindow: null, turns });
  assert.ok(Buffer.byteLength(text) > 5 * 1024 * 1024);
  for (const result of [bin(['swarm', 'stuck', '@' + file('big.json', text)]), bin(['swarm', 'stuck', '-'], text)]) {
    assert.equal(result.status, 0, String(result.stderr));
    assert.deepEqual(json(String(result.stdout)), { schema: 'factory.swarm.stuck/1', stuck: false, rule: null, detail: 'No stuck pattern found.' });
  }
});

test('size caps: 1 MiB for a literal, the file limit for @file and -', async () => {
  assert.equal(FILE_LIMIT, 256 * 1024 * 1024);
  assert.equal(LITERAL_LIMIT, 1024 * 1024);
  const empty = '{"turns":[]}';
  const atLimit = empty + ' '.repeat(LITERAL_LIMIT - empty.length);
  assert.equal((await cli(['stuck', atLimit])).code, 0);
  failed(await cli(['stuck', atLimit + ' ']), 'SWARM_INPUT_TOO_LARGE');
  // Small limits stand in for 256 MiB, which no test should write.
  const limits = { fileLimit: 16, literalLimit: 8 };
  assert.equal((await readInput('@' + file('sixteen.json', '0123456789abcdef'), limits)).length, 16);
  await assert.rejects(readInput('@' + file('seventeen.json', '0123456789abcdefg'), limits), { code: 'SWARM_INPUT_TOO_LARGE' });
  const chunks = () => [Buffer.from('01234567'), Buffer.from('89abcdef')];
  assert.equal((await readInput('-', { ...limits, stdin: Readable.from(chunks()) })).length, 16);
  await assert.rejects(readInput('-', { ...limits, stdin: Readable.from([...chunks(), Buffer.from('g')]) }), { code: 'SWARM_INPUT_TOO_LARGE' });
  assert.equal((await readInput('12345678', limits)).length, 8);
  await assert.rejects(readInput('123456789', limits), { code: 'SWARM_INPUT_TOO_LARGE' });
  failed(await cli(['stuck', '-'], { stdin: Buffer.from(empty + ' '.repeat(20)), limits }), 'SWARM_INPUT_TOO_LARGE');
});

// A pipe or a device reports no size, so the limit must hold while reading. The read runs in a child process,
// because without the limit it would never end.
test('an endless input (a pipe on Windows, /dev/zero elsewhere) stops at the size limit', async () => {
  let server = null, endless = '/dev/zero';
  if (process.platform === 'win32') {
    endless = `\\\\.\\pipe\\factory-swarm-cli-${process.pid}-${Date.now()}`;
    const serve = "require('node:net').createServer(socket => { const chunk = Buffer.alloc(65536, 120); const more = () => { while (socket.write(chunk)); };"
      + " socket.on('drain', more); socket.on('error', () => {}); more(); }).listen(process.argv[1], () => console.log('ready'));";
    server = spawn(process.execPath, ['-e', serve, endless], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
    await new Promise((resolve, reject) => { server.stdout.once('data', resolve); server.once('error', reject); });
  }
  try {
    const read = `import { readBytes } from ${JSON.stringify(pathToFileURL(swarmCliPath).href)};\n`
      + 'try { readBytes(process.argv[1], 1024 * 1024); console.log("no limit"); } catch (error) { console.log(error.code); }';
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', read, endless], { timeout: 30_000, windowsHide: true });
    assert.equal(String(result.stdout).trim(), 'SWARM_INPUT_TOO_LARGE', `signal ${result.signal}, stderr ${String(result.stderr).slice(0, 300)}`);
  } finally { server?.kill(); }
});

test('errors are one JSON line on stderr with exit code 1', async () => {
  failed(bin(['swarm']), 'SWARM_USAGE');
  failed(bin(['swarm', 'unknown', '{}']), 'SWARM_USAGE');
  failed(bin(['swarm', 'info', '{}']), 'SWARM_USAGE');
  failed(await cli(['select']), 'SWARM_USAGE');
  failed(await cli(['select', '{}', '{}']), 'SWARM_USAGE');
  failed(await cli(['select', '@']), 'SWARM_USAGE');
  failed(bin(['swarm', 'select', '{not json']), 'SWARM_BAD_JSON');
  failed(await cli(['select', '{}']), 'SWARM_SCHEMA');
  failed(await cli(['stuck', '[]']), 'SWARM_BAD_INPUT');
  failed(await cli(['strip', JSON.stringify({ patchPath: patchFile, outPath: join(root, 'x.patch'), keep: 'all' })]), 'SWARM_BAD_INPUT');
  failed(await cli(['strip', JSON.stringify({ patchPath: patchFile })]), 'SWARM_SCHEMA');
  failed(await cli(['strip', JSON.stringify({ patchPath: 7, outPath: join(root, 'x.patch') })]), 'SWARM_BAD_INPUT');
  failed(await cli(['strip', JSON.stringify({ patchPath: patchFile, outPath: join(root, 'x.patch'), extra: 1 })]), 'SWARM_SCHEMA');
  failed(await cli(['strip', '@' + join(root, 'missing.json')]), 'SWARM_FILE');
  failed(await cli(['strip', JSON.stringify({ patchPath: join(root, 'missing.patch'), outPath: join(root, 'x.patch') })]), 'SWARM_FILE');
  failed(await cli(['strip', JSON.stringify({ patchPath: root, outPath: join(root, 'x.patch') })]), 'SWARM_FILE');
  failed(await cli(['strip', JSON.stringify({ patchPath: file('bad.patch', 'hello\ndiff --git a/x b/x\n'), outPath: join(root, 'x.patch') })]), 'SWARM_PATCH_HEADER');
  failed(await cli(['strip', JSON.stringify({ patchPath: patchFile, outPath: join(root, 'no-such-folder', 'x.patch') })]), 'SWARM_FILE');
  assert.ok(!existsSync(join(root, 'x.patch')), 'a failed request writes no output file');
  // A folder in the way of the .next file: the error names the output file, and the folder stays.
  mkdirSync(join(root, 'blocked.patch.next'));
  const blocked = failed(await cli(['strip', JSON.stringify({ patchPath: patchFile, outPath: join(root, 'blocked.patch') })]), 'SWARM_FILE');
  assert.match(blocked.message, /^Cannot use the file ".*blocked\.patch": E[A-Z]+\.$/);
  assert.ok(existsSync(join(root, 'blocked.patch.next')) && !existsSync(join(root, 'blocked.patch')));
  // Codes as documented: SWARM_* as thrown, TypeError as SWARM_BAD_INPUT, file system errors as SWARM_FILE, the rest SWARM_ERROR.
  assert.deepEqual([Object.assign(new Error('x'), { code: 'SWARM_SCHEMA' }), new TypeError('x'), Object.assign(new Error('x'), { code: 'EACCES', syscall: 'open' }),
    new RangeError('x'), Object.assign(new Error('x'), { code: 'OTHER' }), 'text'].map(errorCode),
  ['SWARM_SCHEMA', 'SWARM_BAD_INPUT', 'SWARM_FILE', 'SWARM_ERROR', 'SWARM_ERROR', 'SWARM_ERROR']);
});

test('the database commands still work after the lazy-import change', () => {
  const database = join(root, 'swarm.sqlite');
  const created = bin(['create', database, '@' + file('create.json', JSON.stringify({ mission: 'Build', agents: [{ id: 'builder' }] }))]);
  assert.equal(created.status, 0, String(created.stderr));
  assert.equal(json(String(created.stdout)).cells.length, 2);
  const task = bin(['task', database, '-'], JSON.stringify({ id: 'one', projectId: 'app', branch: 'codex/one', problem: 'Build', acceptance: 'Checks pass', baseline: 'main' }));
  assert.equal(task.status, 0, String(task.stderr));
  const status = bin(['status', database]);
  assert.equal(status.status, 0, String(status.stderr));
  assert.deepEqual(json(String(status.stdout)).tasks.map(entry => entry.id), ['one']);
  const wrong = bin(['nope', database]);
  assert.equal(wrong.status, 1);
  assert.equal(JSON.parse(String(wrong.stderr)).code, 'FACTORY_ERROR');
});
