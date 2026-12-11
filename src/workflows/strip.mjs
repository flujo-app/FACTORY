// Splits a git patch into one block per file and drops edits to test files. Experimental, internal.
// The JavaScript side never runs git; the caller proves the result with `git apply`.
export const STRIP_RULES = 'strip/2';

const DIFF = Buffer.from('diff --git ');
const NEXT_DIFF = Buffer.from('\ndiff --git ');
const RANK = { source: 0, 'test-file': 1, 'writer-manifest': 2, 'runner-config': 3, 'build-server': 4 };
const TEST_DIRS = new Set(['test', 'tests', 'testing', '__tests__', '__test__', 'spec', 'specs', 'e2e', 'testdata', '__snapshots__', '__mocks__']);
// .NET test projects such as Foo.Tests, Foo.Bar.Test or Foo.UnitTests (case-sensitive, so Foo.Contest stays source).
const TEST_PROJECT = /^.+\.[A-Za-z]*Tests?$/;
const TEST_NAMES = [/^test_.*\.py$/, /^.*_tests?\.py$/, /^tests\.py$/, /^.*_test\.go$/, /^.*\.(test|spec)\.[cm]?[jt]sx?$/, /^.+\.cy\.[cm]?[jt]sx?$/,
  /^.*_(spec|test)\.rb$/, /^.+Tests?\.(java|kt|cs|swift)$/, /^[A-Z][A-Za-z0-9]*[a-z0-9]IT\.java$/, /^(run[-_])?tests?\.(sh|bash|ps1|cmd|bat)$/];
const RUNNER_NAMES = [/^(conftest\.py|pytest\.ini|tox\.ini|noxfile\.py|\.coveragerc|\.rspec)$/, /^\.(mocharc|nycrc)(\..+)?$/,
  /^phpunit\.xml(\.dist)?$/, /^(jest|vitest|karma|playwright|cypress|ava|wdio)\.(config|conf)\..+$/, /^vitest\.workspace\..+$/];
const BUILD_DIRS = new Set(['.github', '.circleci', '.buildkite']);
const BUILD_NAMES = new Set(['.gitlab-ci.yml', '.travis.yml', 'azure-pipelines.yml', 'Jenkinsfile']);
const SHARED_NAMES = /^(pyproject\.toml|setup\.cfg|package\.json|Cargo\.toml|Makefile|build\.gradle.*|pom\.xml)$/;
const TEST_SETTINGS = /\[tool[.:]pytest|\[pytest\]|addopts|testpaths|"(jest|vitest|mocha|ava|c8|nyc)"\s*:|"test[^"]*"\s*:|\[dev-dependencies\]/;
const HEADER = /^(old mode|new mode|deleted file mode|new file mode|similarity index|dissimilarity index|index|rename from|rename to|copy from|copy to) (.+)$/;
const HEADER_VALUE = { 'old mode': /^[0-7]{6}$/, 'new mode': /^[0-7]{6}$/, 'deleted file mode': /^[0-7]{6}$/, 'new file mode': /^[0-7]{6}$/,
  'similarity index': /^\d{1,3}%$/, 'dissimilarity index': /^\d{1,3}%$/, index: /^[0-9a-f]+\.\.[0-9a-f]+( [0-7]{6})?$/ };
const ESCAPES = { a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', '"': '"' };

const fail = (code, message) => Object.assign(new Error(message), { code });
const headerError = message => fail('SWARM_PATCH_HEADER', message);
const utf8 = latin1 => Buffer.from(latin1, 'latin1').toString('utf8');

function asBytes(patch) {
  if (Buffer.isBuffer(patch)) return patch;
  if (patch instanceof Uint8Array) return Buffer.from(patch.buffer, patch.byteOffset, patch.byteLength);
  throw new TypeError('A patch must be a Buffer or Uint8Array.');
}

/** Blocks start at line starts holding `diff --git `; joining the blocks gives the input back. */
export function splitPatch(patch) {
  const bytes = asBytes(patch), starts = [];
  if (bytes.subarray(0, DIFF.length).equals(DIFF)) starts.push(0);
  for (let at = bytes.indexOf(NEXT_DIFF); at !== -1; at = bytes.indexOf(NEXT_DIFF, at + 1)) starts.push(at + 1);
  if (bytes.length && starts[0] !== 0) throw headerError('The patch has text before its first "diff --git" line.');
  const blocks = starts.map((start, index) => readBlock(bytes.subarray(start, starts[index + 1] ?? bytes.length)));
  if (!Buffer.concat(blocks.map(block => block.bytes)).equals(bytes)) throw fail('SWARM_PATCH_ROUNDTRIP', 'Joining the split patch did not give back the same bytes.');
  return blocks;
}

// Header lines are read as latin1 so every byte stays one character; paths become UTF-8 at the end.
function readBlock(bytes) {
  const lines = [];
  let content = null;
  for (let at = 0; at < bytes.length;) {
    const end = bytes.indexOf(0x0a, at), stop = end === -1 ? bytes.length : end;
    let line = bytes.toString('latin1', at, stop);
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (lines.length && !HEADER.test(line)) { content = line; break; }
    lines.push(line);
    at = stop + 1;
  }
  const rest = lines[0].slice(DIFF.length), head = {};
  for (const line of lines.slice(1)) {
    const [, key, value] = HEADER.exec(line);
    if (Object.hasOwn(head, key)) throw headerError(`A block repeats its "${key}" line.`);
    if (HEADER_VALUE[key] && !HEADER_VALUE[key].test(value)) throw headerError(`A block has a "${key}" line that cannot be read.`);
    head[key] = value;
  }
  const has = key => Object.hasOwn(head, key);
  const binary = content !== null && (content.startsWith('Binary files ') || content === 'GIT binary patch');
  if (content !== null && !binary && !content.startsWith('--- ')) throw headerError('A block has a header line that cannot be read.');
  const moved = ['rename', 'copy'].filter(kind => has(`${kind} from`) || has(`${kind} to`));
  if (moved.length > 1 || moved.some(kind => !has(`${kind} from`) || !has(`${kind} to`))
    || has('new file mode') + has('deleted file mode') + moved.length > 1 || has('old mode') !== has('new mode')
    || (has('old mode') && (has('new file mode') || has('deleted file mode')))) throw headerError('A block has header lines that do not fit together.');
  let oldPath, newPath;
  if (moved.length) [oldPath, newPath] = [pathLine(head[`${moved[0]} from`]), pathLine(head[`${moved[0]} to`])];
  else {
    const [a, b] = gitLinePaths(rest);
    if (!a.startsWith('a/') || !b.startsWith('b/') || a.slice(2) !== b.slice(2) || a.length < 3) throw headerError('A "diff --git" line cannot be read.');
    oldPath = newPath = a.slice(2);
  }
  const status = moved[0] === 'rename' ? 'renamed' : moved[0] === 'copy' ? 'copied' : has('new file mode') ? 'added'
    : has('deleted file mode') ? 'deleted' : has('old mode') && content === null ? 'mode' : 'modified';
  if (content === null && status === 'modified') throw headerError('A block holds no change.');
  return { bytes, old: status === 'added' ? null : utf8(oldPath), new: status === 'deleted' ? null : utf8(newPath), status, binary };
}

// Unquoted `a/P b/P` names the same path twice, so P.length = (rest.length - 5) / 2.
function gitLinePaths(rest) {
  if (rest.startsWith('"')) {
    const first = unquote(rest, 0);
    if (rest[first.end] !== ' ' || rest[first.end + 1] !== '"') throw headerError('A "diff --git" line cannot be read.');
    const second = unquote(rest, first.end + 1);
    if (second.end !== rest.length) throw headerError('A "diff --git" line cannot be read.');
    return [first.value, second.value];
  }
  const size = (rest.length - 5) / 2, name = rest.slice(2, 2 + size);
  if (!Number.isInteger(size) || rest !== `a/${name} b/${name}`) throw headerError('A "diff --git" line cannot be read.');
  return [`a/${name}`, `b/${name}`];
}

function pathLine(value) {
  if (!value.startsWith('"')) return value;
  const quoted = unquote(value, 0);
  if (quoted.end !== value.length || quoted.value === '') throw headerError('A quoted path cannot be read.');
  return quoted.value;
}

// git's C-style quoting: \a \b \f \n \r \t \v \\ \" and three octal digits per byte.
function unquote(text, start) {
  let value = '';
  for (let at = start + 1; at < text.length; at++) {
    const char = text[at];
    if (char === '"') return { value, end: at + 1 };
    if (char !== '\\') { value += char; continue; }
    const next = text[++at];
    if (Object.hasOwn(ESCAPES, next ?? '')) value += ESCAPES[next];
    else if (/^[0-3][0-7]{2}$/.test(text.slice(at, at + 3))) { value += String.fromCharCode(parseInt(text.slice(at, at + 3), 8)); at += 2; }
    else throw headerError('A quoted path has an escape that cannot be read.');
  }
  throw headerError('A quoted path has no closing quote.');
}

/** Whole path segments only, so `src/attestation.py`, `latest/x.go` and `contest.py` stay source. */
export function classifyPath(path) {
  if (typeof path !== 'string' || path === '') throw new TypeError('A path must be a non-empty string.');
  if (path === '.factory/writer-tests.json') return 'writer-manifest';
  const dirs = path.split('/'), name = dirs.pop();
  if (dirs.some(dir => BUILD_DIRS.has(dir)) || BUILD_NAMES.has(name)) return 'build-server';
  if (RUNNER_NAMES.some(pattern => pattern.test(name))) return 'runner-config';
  if (dirs.some(dir => TEST_DIRS.has(dir.toLowerCase()) || TEST_PROJECT.test(dir)) || TEST_NAMES.some(pattern => pattern.test(name))) return 'test-file';
  return 'source';
}

// A block takes the strongest class of its paths. A copy does not change its old file, so only the new path counts.
const blockClass = block => (block.status === 'copied' ? [block.new] : [block.old, block.new].filter(path => path !== null))
  .map(classifyPath).reduce((strongest, value) => RANK[value] > RANK[strongest] ? value : strongest, 'source');

// Changed lines come after the first `@@`; inside hunks every line starts with ' ', '+', '-' or '\'.
function touchesTestSettings(block) {
  if (block.binary || ![block.old, block.new].some(path => path !== null && SHARED_NAMES.test(path.split('/').pop()))) return false;
  const lines = block.bytes.toString('utf8').split('\n'), first = lines.findIndex(line => line.startsWith('@@'));
  return first !== -1 && lines.slice(first).some(line => (line[0] === '+' || line[0] === '-') && TEST_SETTINGS.test(line));
}

// Header lines are the lines after `diff --git ` up to the first line that is not a header line.
function hasModePair(bytes) {
  const lines = bytes.toString('latin1').split('\n');
  for (let at = 1; at < lines.length; at++) {
    const line = lines[at].endsWith('\r') ? lines[at].slice(0, -1) : lines[at];
    if (!HEADER.test(line)) return false;
    if (line.startsWith('old mode ')) return true;
  }
  return false;
}

/**
 * Counts the added and removed lines of one file block: `{added, removed}`, or null for a binary block. Takes a block
 * from splitPatch or the bytes of exactly one block. Lines are read as latin1, so every comparison is byte exact.
 * Every hunk line after the first `@@` starts with ' ', '+', '-' or '\'; an empty line is context. The first
 * character alone decides, so `---x` is a removed line and `+--- y` an added one.
 * Newline exception: a run whose removed lines are exactly one line R followed by `\ No newline at end of file`, and
 * whose added lines begin with the same line R without that note, only adds the missing final newline: that pair
 * counts as neither removed nor added. In a file with Windows line ends that first added line is R plus a CR (git
 * keeps the CR in the line), which counts the same way, unless R itself already ends with a CR.
 */
export function countLines(block) {
  let found = block;
  if (Buffer.isBuffer(block) || block instanceof Uint8Array) {
    const blocks = splitPatch(block);
    if (blocks.length !== 1) throw new TypeError('countLines takes exactly one file block.');
    found = blocks[0];
  }
  if (found === null || typeof found !== 'object' || !Buffer.isBuffer(found.bytes) || typeof found.binary !== 'boolean')
    throw new TypeError('countLines takes a block from splitPatch or the bytes of one file block.');
  if (found.binary) return null;
  const lines = found.bytes.toString('latin1').split('\n');
  let added = 0, removed = 0, minus = [], plus = [], last = null;
  const close = () => {
    const r = minus.length === 1 && minus[0].noted ? minus[0].text : null;
    const exception = r !== null && plus.length >= 1 && !plus[0].noted
      && (plus[0].text === r || !r.endsWith('\r') && plus[0].text === r + '\r');
    removed += exception ? 0 : minus.length;
    added += exception ? plus.length - 1 : plus.length;
    minus = []; plus = []; last = null;
  };
  for (let at = lines.findIndex(line => line.startsWith('@@')); at !== -1 && at < lines.length; at++) {
    const line = lines[at], first = line[0];
    if (first === '-') {
      if (plus.length) close();
      minus.push(last = { text: line.slice(1), noted: false });
    } else if (first === '+') plus.push(last = { text: line.slice(1), noted: false });
    else if (first === '\\') { if (last) last.noted = true; }
    else close();   // context, an empty line or the next '@@'
  }
  close();
  return { added, removed };
}

// strip/2 for attempts: a dropped block breaks the rule when it touches runner or CI settings at all, or takes away
// or changes something of an existing test file. New test files and lines added to existing ones do not count.
function attemptBreak(block, kind) {
  if (kind === 'runner-config' || kind === 'build-server') return kind;
  if (block.status === 'added' || block.status === 'copied') return null;
  if (block.status === 'deleted') return 'deleted-test';
  if (block.status === 'renamed') return 'renamed-test';
  if (block.status === 'mode' || hasModePair(block.bytes)) return 'test-mode-change';
  if (block.binary) return 'binary-test-change';
  return countLines(block).removed > 0 ? 'removed-or-changed-test-lines' : null;
}

// Writers keep the strip/1 rule: any dropped change to an existing file, and any runner or CI change, breaks it.
function writerBreak(block, kind) {
  if (kind === 'runner-config' || kind === 'build-server') return kind;
  // A copy leaves its old file as it was.
  return block.old !== null && block.status !== 'copied' ? 'changed-existing-file' : null;
}

/** keep 'source' (attempts) keeps source blocks; keep 'tests' (writers) keeps only new tests (added or copied) and the writer manifest. */
export function stripTestEdits(patch, { keep = 'source' } = {}) {
  if (keep !== 'source' && keep !== 'tests') throw new TypeError('keep must be "source" or "tests".');
  const files = [], kept = [];
  let sharedSettings = false;
  for (const block of splitPatch(patch)) {
    const kind = blockClass(block);
    const keepIt = keep === 'source' ? kind === 'source'
      : (block.status === 'added' || block.status === 'copied') && (kind === 'test-file' || kind === 'writer-manifest');
    if (keepIt) { kept.push(block.bytes); sharedSettings ||= touchesTestSettings(block); }
    const why = keepIt ? null : keep === 'source' ? attemptBreak(block, kind) : writerBreak(block, kind);
    const lines = block.status === 'mode' ? null : countLines(block);
    files.push({ old: block.old, new: block.new, status: block.status, binary: block.binary, class: kind, kept: keepIt,
      lines, breaks: why !== null, why });
  }
  return { result: { schema: 'factory.swarm.strip/1', rules: STRIP_RULES, keep, files, brokeRule: files.some(file => file.breaks),
    flags: sharedSettings ? ['test-settings-in-shared-file'] : [] }, kept: Buffer.concat(kept) };
}
