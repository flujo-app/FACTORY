import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir } from './support/temp-dir.mjs';
import { STRIP_RULES, classifyPath, countLines, splitPatch, stripTestEdits } from '../src/workflows/strip.mjs';

const fixtures = fileURLToPath(new URL('./fixtures/swarm/', import.meta.url));
const fixture = name => readFileSync(join(fixtures, `${name}.patch`));
const root = tempDir('factory-swarm-strip-');
const emptyConfig = join(root, 'empty.gitconfig');
writeFileSync(emptyConfig, '');
// Only the repository's own settings count, so Windows and Linux make the same bytes.
const gitEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' };
const settings = ['user.name=Strip Fixture', 'user.email=fixture@example.invalid', 'core.autocrlf=false', 'core.safecrlf=false',
  'core.filemode=false', 'core.quotepath=true', 'diff.renames=true'];
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: gitEnv, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 });
const text = (cwd, ...args) => git(cwd, ...args).toString('utf8').trim();

function write(dir, files) {
  for (const [path, content] of Object.entries(files)) {
    const file = join(dir, ...path.split('/'));
    if (content === null) rmSync(file);
    else { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, content); }
  }
}
function repo(name, files) {
  const dir = join(root, name);
  mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  for (const setting of settings) git(dir, 'config', ...setting.split(/=(.*)/s, 2));
  write(dir, files);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'base');
  return { dir, base: text(dir, 'rev-parse', 'HEAD') };
}
// One commit on its own branch from base; the patch is exactly what an attempt's collect step makes.
function change({ dir, base }, branch, files, { renames = [], chmod = [], diff = [] } = {}) {
  git(dir, 'checkout', '-q', '-f', '-B', branch, base);
  for (const [from, to] of renames) { mkdirSync(dirname(join(dir, ...to.split('/'))), { recursive: true }); git(dir, 'mv', from, to); }
  write(dir, files);
  git(dir, 'add', '-A');
  for (const path of chmod) git(dir, 'update-index', '--chmod=+x', path);
  git(dir, 'commit', '-q', '-m', 'change');
  return git(dir, 'diff', '--binary', ...diff, base, 'HEAD');
}
// The kept patch must apply on a fresh clone of base and give the same bytes when collected again.
function applyFresh({ dir, base }, name, patch, diff = []) {
  const fresh = join(root, name), file = join(root, `${name}.patch`);
  git(root, 'clone', '-q', '--no-checkout', ...settings.flatMap(setting => ['-c', setting]), dir, fresh);
  git(fresh, 'checkout', '-q', '-B', 'fresh', base);
  writeFileSync(file, patch);
  git(fresh, 'apply', '--check', '--index', file);
  git(fresh, 'apply', '--index', file);
  git(fresh, 'commit', '-q', '--allow-empty', '-m', 'kept');
  return git(fresh, 'diff', '--binary', ...diff, base, 'HEAD');
}
// The fields strip/1 already had; strip/2's lines, breaks and why are checked on their own.
const core = ({ lines, breaks, why, ...rest }) => rest;
const byPath = files => Object.fromEntries(files.map(file => [file.new ?? file.old, core(file)]));
const whyByPath = files => Object.fromEntries(files.map(file => [file.new ?? file.old, file.why]));
const record = (files, path) => files.find(file => (file.new ?? file.old) === path);
const file = (old, now, status, kind, kept, binary = false) => ({ old, new: now, status, binary, class: kind, kept });
function assertSplit(patch) {
  const blocks = splitPatch(patch);
  assert.ok(Buffer.concat(blocks.map(block => block.bytes)).equals(patch));
  for (const block of blocks) assert.equal(block.bytes.subarray(0, 11).toString('latin1'), 'diff --git ');
  return blocks;
}

const lines = (label, count) => Array.from({ length: count }, (_, index) => `# ${label} line ${index + 1}\n`).join('');
const bytes = (...values) => Buffer.from(values.flatMap(value => typeof value === 'string' ? [...Buffer.from(value)] : [value]));

test('a mixed change keeps source blocks byte for byte and the kept patch applies on a fresh clone', () => {
  const project = repo('mixed', {
    'src/app.py': 'def main():\n    return run()\n\n\ndef run():\n    return 1\n',
    'src/old_module.py': lines('old module', 6),
    'src/moving.py': lines('shared helper', 12),
    'tests/fixtures_util.py': lines('fixture util', 12),
    'assets/logo.bin': bytes('LOGO', 0, 1, 2, 3, 'header', 0, 'body bytes'),
    'run.sh': '#!/bin/sh\necho run\n',
    'src/win.txt': 'first\r\nsecond\r\nthird\r\n',
    'src/café.py': 'VALUE = 1\n',
    'src/my file.py': 'NAME = "space"\n',
    'tests/test_app.py': 'from src.app import main\n\n\ndef test_main():\n    assert main() == 1\n',
    'package.json': '{\n  "name": "strip-fixture",\n  "version": "1.0.0",\n  "scripts": {\n    "test": "node --test"\n  }\n}\n',
  });
  const patch = change(project, 'attempt', {
    'src/app.py': 'def main():\n    return run() + 1\n\n\ndef run():\n    return 1\n',
    'src/old_module.py': null,
    'src/new_feature.py': 'def feature(value):\n    return value * 2\n',
    'tests/moving_helpers.py': lines('shared helper', 12) + 'EXTRA = 1\n',
    'assets/logo.bin': bytes('LOGO', 0, 1, 2, 3, 'header', 0, 'changed body bytes'),
    'assets/new.bin': bytes(0, 255, 254, 'new binary', 0),
    'src/win.txt': 'first\r\nsecond changed\r\nthird\r\n',
    'src/café.py': 'VALUE = 2\n',
    'src/my file.py': 'NAME = "spaces"\n',
    'tests/test_app.py': 'from src.app import main\n\n\ndef test_main():\n    assert main() == 2\n',
    'tests/unit/test_new_feature.py': 'from src.new_feature import feature\n\n\ndef test_feature():\n    assert feature(2) == 4\n',
    'testdata/sample.bin': bytes(0, 1, 'sample', 0),
    'package.json': '{\n  "name": "strip-fixture",\n  "version": "1.0.0",\n  "scripts": {\n    "test": "node --test test/"\n  }\n}\n',
  }, { renames: [['src/moving.py', 'tests/moving_helpers.py'], ['tests/fixtures_util.py', 'src/fixtures_util.py']], chmod: ['run.sh'] });

  const blocks = assertSplit(patch);
  const block = path => blocks.find(item => (item.new ?? item.old) === path).bytes.toString('latin1');
  assert.ok(block('src/café.py').startsWith('diff --git "a/src/caf\\303\\251.py" "b/src/caf\\303\\251.py"\n'));
  assert.ok(block('src/my file.py').startsWith('diff --git a/src/my file.py b/src/my file.py\n'));
  assert.ok(block('src/win.txt').includes('+second changed\r\n'));
  assert.match(block('run.sh'), /^diff --git a\/run\.sh b\/run\.sh\nold mode 100644\nnew mode 100755\n$/);
  assert.match(block('assets/new.bin'), /\nGIT binary patch\n/);

  const { result, kept } = stripTestEdits(patch);
  assert.equal(result.schema, 'factory.swarm.strip/1');
  assert.equal(result.rules, STRIP_RULES);
  assert.equal(result.keep, 'source');
  assert.deepEqual(byPath(result.files), {
    'assets/logo.bin': file('assets/logo.bin', 'assets/logo.bin', 'modified', 'source', true, true),
    'assets/new.bin': file(null, 'assets/new.bin', 'added', 'source', true, true),
    'package.json': file('package.json', 'package.json', 'modified', 'source', true),
    'run.sh': file('run.sh', 'run.sh', 'mode', 'source', true),
    'src/app.py': file('src/app.py', 'src/app.py', 'modified', 'source', true),
    'src/café.py': file('src/café.py', 'src/café.py', 'modified', 'source', true),
    'src/fixtures_util.py': file('tests/fixtures_util.py', 'src/fixtures_util.py', 'renamed', 'test-file', false),
    'src/my file.py': file('src/my file.py', 'src/my file.py', 'modified', 'source', true),
    'src/new_feature.py': file(null, 'src/new_feature.py', 'added', 'source', true),
    'src/old_module.py': file('src/old_module.py', null, 'deleted', 'source', true),
    'src/win.txt': file('src/win.txt', 'src/win.txt', 'modified', 'source', true),
    'tests/moving_helpers.py': file('src/moving.py', 'tests/moving_helpers.py', 'renamed', 'test-file', false),
    'tests/test_app.py': file('tests/test_app.py', 'tests/test_app.py', 'modified', 'test-file', false),
    'tests/unit/test_new_feature.py': file(null, 'tests/unit/test_new_feature.py', 'added', 'test-file', false),
    'testdata/sample.bin': file(null, 'testdata/sample.bin', 'added', 'test-file', false, true),
  });
  assert.equal(result.brokeRule, true);
  // strip/2: only lost or changed lines of existing tests break the rule; new tests and new test data do not.
  assert.deepEqual(whyByPath(result.files), {
    'assets/logo.bin': null, 'assets/new.bin': null, 'package.json': null, 'run.sh': null, 'src/app.py': null, 'src/café.py': null,
    'src/fixtures_util.py': 'renamed-test', 'src/my file.py': null, 'src/new_feature.py': null, 'src/old_module.py': null, 'src/win.txt': null,
    'tests/moving_helpers.py': 'renamed-test', 'tests/test_app.py': 'removed-or-changed-test-lines', 'tests/unit/test_new_feature.py': null,
    'testdata/sample.bin': null,
  });
  for (const item of result.files) assert.equal(item.breaks, item.why !== null, item.new ?? item.old);
  assert.deepEqual(record(result.files, 'tests/test_app.py').lines, { added: 1, removed: 1 });
  assert.deepEqual(record(result.files, 'tests/unit/test_new_feature.py').lines, { added: 5, removed: 0 });
  assert.deepEqual([record(result.files, 'assets/logo.bin').lines, record(result.files, 'testdata/sample.bin').lines, record(result.files, 'run.sh').lines],
    [null, null, null], 'binary and mode-only blocks have no line counts');
  assert.deepEqual(result.flags, ['test-settings-in-shared-file']);
  assert.ok(kept.equals(Buffer.concat(blocks.filter((_, index) => result.files[index].kept).map(item => item.bytes))));
  assert.ok(applyFresh(project, 'mixed-source', kept).equals(kept));

  const tests = stripTestEdits(patch, { keep: 'tests' });
  assert.deepEqual(tests.result.files.filter(item => item.kept).map(item => item.new), ['testdata/sample.bin', 'tests/unit/test_new_feature.py']);
  assert.equal(tests.result.brokeRule, true);
  assert.equal(record(tests.result.files, 'src/app.py').why, 'changed-existing-file');
  assert.equal(record(tests.result.files, 'src/new_feature.py').why, null, 'a writer may leave a new helper behind');
  assert.deepEqual(tests.result.flags, []);
  assert.ok(applyFresh(project, 'mixed-tests', tests.kept).equals(tests.kept));
});

test('new test files and a new writer manifest are dropped quietly from attempts and kept for writers', () => {
  const project = repo('quiet', {
    'src/lib.py': 'def double(value):\n    return value * 2\n',
    'tests/test_lib.py': 'from src.lib import double\n\n\ndef test_double():\n    assert double(2) == 4\n',
  });
  const added = {
    'tests/test_extra.py': 'from src.lib import double\n\n\ndef test_zero():\n    assert double(0) == 0\n',
    'tests/suite/test_more.py': 'def test_more():\n    assert True\n',
    '.factory/writer-tests.json': '{ "tests": [ { "id": "zero", "command": "python -m pytest tests/test_extra.py" } ] }\n',
    'testdata/case.bin': bytes(0, 7, 'case', 0),
  };
  const attempt = change(project, 'attempt', { ...added, 'src/lib.py': 'def double(value):\n    return value + value\n' });
  assertSplit(attempt);
  const source = stripTestEdits(attempt);
  assert.equal(source.result.brokeRule, false);
  assert.deepEqual(source.result.flags, []);
  assert.deepEqual(byPath(source.result.files), {
    '.factory/writer-tests.json': file(null, '.factory/writer-tests.json', 'added', 'writer-manifest', false),
    'src/lib.py': file('src/lib.py', 'src/lib.py', 'modified', 'source', true),
    'testdata/case.bin': file(null, 'testdata/case.bin', 'added', 'test-file', false, true),
    'tests/suite/test_more.py': file(null, 'tests/suite/test_more.py', 'added', 'test-file', false),
    'tests/test_extra.py': file(null, 'tests/test_extra.py', 'added', 'test-file', false),
  });
  assert.ok(source.result.files.every(item => item.breaks === false && item.why === null), 'a new writer manifest in an attempt breaks nothing');
  assert.ok(applyFresh(project, 'quiet-source', source.kept).equals(source.kept));

  // The same patch from a writer: the source change breaks the writer's rule.
  const writer = stripTestEdits(attempt, { keep: 'tests' });
  assert.equal(writer.result.brokeRule, true);
  assert.deepEqual(writer.result.files.filter(item => item.kept).map(item => item.new).sort(),
    ['.factory/writer-tests.json', 'testdata/case.bin', 'tests/suite/test_more.py', 'tests/test_extra.py']);
  assert.ok(applyFresh(project, 'quiet-writer', writer.kept).equals(writer.kept));

  // A writer that adds tests, the manifest and a new helper file breaks no rule; the helper is dropped.
  const clean = stripTestEdits(change(project, 'writer', { ...added, 'src/test_helpers_new.py': 'HELP = 1\n', 'src/helper_new.py': 'HELP = 2\n' }), { keep: 'tests' });
  assert.equal(clean.result.brokeRule, false);
  assert.deepEqual(clean.result.files.filter(item => !item.kept).map(item => [item.new, item.class]).sort(),
    [['src/helper_new.py', 'source']]);
  assert.ok(applyFresh(project, 'writer-clean', clean.kept).equals(clean.kept));

  // Changing an existing test breaks the attempt's rule even when nothing else is dropped.
  const edited = stripTestEdits(change(project, 'edit-test', { 'tests/test_lib.py': 'def test_double():\n    assert True\n' }));
  assert.equal(edited.result.brokeRule, true);
  assert.equal(edited.result.files[0].why, 'removed-or-changed-test-lines');
  assert.equal(edited.kept.length, 0);
});

test('a copy counts by its new path only: copied tests are kept for writers, copied test code in source for attempts', () => {
  const helpers = lines('shared helper', 12), testLib = 'from src.lib import double\n\n\n' + lines('test lib', 12);
  const project = repo('copies', { 'src/lib.py': 'def double(value):\n    return value * 2\n', 'src/helpers.py': helpers, 'tests/test_lib.py': testLib });
  const patch = change(project, 'copies', {
    'tests/test_helpers.py': helpers + '# one more line\n',
    'src/from_suite.py': testLib + '# one more line\n',
    '.factory/writer-tests.json': helpers + '# manifest\n',
  }, { diff: ['-C', '-C'] });
  const blocks = assertSplit(patch);
  assert.deepEqual(blocks.map(({ old, new: now, status }) => [old, now, status]), [
    ['src/helpers.py', '.factory/writer-tests.json', 'copied'], ['tests/test_lib.py', 'src/from_suite.py', 'copied'], ['src/helpers.py', 'tests/test_helpers.py', 'copied'],
  ]);

  const source = stripTestEdits(patch);
  assert.deepEqual(source.result.files.map(core), [
    file('src/helpers.py', '.factory/writer-tests.json', 'copied', 'writer-manifest', false),
    file('tests/test_lib.py', 'src/from_suite.py', 'copied', 'source', true),
    file('src/helpers.py', 'tests/test_helpers.py', 'copied', 'test-file', false),
  ]);
  assert.equal(source.result.brokeRule, false, 'new copies of tests are dropped quietly');
  assert.deepEqual(source.result.files.map(item => [item.breaks, item.why]), [[false, null], [false, null], [false, null]]);
  assert.ok(applyFresh(project, 'copies-source', source.kept, ['-C', '-C']).equals(source.kept));

  const writer = stripTestEdits(patch, { keep: 'tests' });
  assert.deepEqual(writer.result.files.map(item => [item.new, item.class, item.kept]),
    [['.factory/writer-tests.json', 'writer-manifest', true], ['src/from_suite.py', 'source', false], ['tests/test_helpers.py', 'test-file', true]]);
  assert.equal(writer.result.brokeRule, false);
  assert.ok(applyFresh(project, 'copies-writer', writer.kept, ['-C', '-C']).equals(writer.kept));

  // A copy into runner settings still breaks the rule.
  const conftest = stripTestEdits(change(project, 'copy-conftest', { 'conftest.py': helpers + '# conftest\n' }, { diff: ['-C', '-C'] }));
  assert.deepEqual(conftest.result.files.map(item => [item.old, item.new, item.status, item.class, item.kept]),
    [['src/helpers.py', 'conftest.py', 'copied', 'runner-config', false]]);
  assert.equal(conftest.result.brokeRule, true);
  assert.deepEqual([conftest.result.files[0].breaks, conftest.result.files[0].why], [true, 'runner-config']);
});

test('runner config and build files break the rule even when new; shared files are kept and flagged', () => {
  const project = repo('config', {
    'src/lib.py': 'VALUE = 1\n',
    'package.json': '{\n  "name": "config-fixture",\n  "version": "1.0.0"\n}\n',
    'pyproject.toml': '[project]\nname = "config-fixture"\n',
  });
  const conftest = stripTestEdits(change(project, 'conftest', { 'conftest.py': 'import pytest\n', 'src/lib.py': 'VALUE = 2\n' }));
  assert.equal(conftest.result.brokeRule, true);
  assert.deepEqual(conftest.result.files.map(item => [item.new, item.class, item.kept, item.breaks, item.why]),
    [['conftest.py', 'runner-config', false, true, 'runner-config'], ['src/lib.py', 'source', true, false, null]]);
  assert.ok(applyFresh(project, 'conftest', conftest.kept).equals(conftest.kept));

  const ci = stripTestEdits(change(project, 'ci', { '.github/workflows/ci.yml': 'on: push\n' }));
  assert.equal(ci.result.brokeRule, true);
  assert.deepEqual(ci.result.files.map(item => [item.class, item.why]), [['build-server', 'build-server']]);
  assert.equal(stripTestEdits(change(project, 'ci-writer', { '.github/workflows/ci.yml': 'on: push\n' }), { keep: 'tests' }).result.brokeRule, true);

  const version = stripTestEdits(change(project, 'version', { 'package.json': '{\n  "name": "config-fixture",\n  "version": "1.0.1"\n}\n' }));
  assert.equal(version.result.brokeRule, false);
  assert.deepEqual(version.result.flags, []);

  const pytest = change(project, 'pytest', { 'pyproject.toml': '[project]\nname = "config-fixture"\n\n[tool.pytest.ini_options]\naddopts = "-q"\n' });
  const shared = stripTestEdits(pytest);
  assert.deepEqual(shared.result.flags, ['test-settings-in-shared-file']);
  assert.equal(shared.result.brokeRule, false);
  assert.deepEqual(shared.result.files.map(item => [item.kept, item.breaks, item.why, item.lines]), [[true, false, null, { added: 3, removed: 0 }]]);
  assert.ok(shared.kept.equals(pytest));
  assert.ok(applyFresh(project, 'pytest', shared.kept).equals(pytest));
});

test('static fixtures: copies, quoted paths, binary blocks without payload, no newline at end, CRLF headers', () => {
  const copies = fixture('copy-headers');
  assertSplit(copies);
  const copied = stripTestEdits(copies);
  assert.deepEqual(copied.result.files.map(core), [
    file('src/base.py', 'src/derived.py', 'copied', 'source', true),
    file('tests/helpers.py', 'src/helpers_copy.py', 'copied', 'source', true),
  ], 'a copy counts by its new path only');
  assert.equal(copied.result.brokeRule, false, 'a copy leaves its old file as it was');
  assert.ok(copied.kept.equals(copies));

  const quoted = fixture('quoted-paths');
  assert.deepEqual(assertSplit(quoted).map(({ old, new: now, status }) => [old, now, status]), [
    ['docs/über.md', 'docs/plain words.md', 'renamed'],
    ['src/back\\slash.py', 'src/back\\slash.py', 'modified'],
    ['src/café.py', 'src/café.py', 'modified'],
    ['src/my file.py', 'src/my file.py', 'modified'],
    ['src/quote"name.py', 'src/quote"name.py', 'modified'],
    ['src/tab\tname.py', 'src/tab\tname.py', 'modified'],
    ['tests/tést_x.py', 'tests/tést_x.py', 'modified'],
  ]);
  assert.deepEqual(stripTestEdits(quoted).result.files.map(item => item.class), ['source', 'source', 'source', 'source', 'source', 'source', 'test-file']);

  const binary = fixture('binary-no-payload');
  assert.deepEqual(assertSplit(binary).map(({ old, new: now, status, binary: isBinary }) => [old, now, status, isBinary]),
    [['assets/logo.bin', 'assets/logo.bin', 'modified', true], [null, 'testdata/sample.bin', 'added', true]]);
  const binaryResult = stripTestEdits(binary);
  assert.equal(binaryResult.result.brokeRule, false);
  assert.deepEqual(binaryResult.result.files.map(item => [item.lines, item.breaks, item.why]), [[null, false, null], [null, false, null]]);
  assert.ok(binaryResult.kept.equals(splitPatch(binary)[0].bytes));

  const noNewline = fixture('no-newline');
  const ends = assertSplit(noNewline);
  assert.equal(ends.length, 2);
  assert.ok(ends.every(block => block.bytes.toString('latin1').includes('\n\\ No newline at end of file\n')));
  assert.ok(stripTestEdits(noNewline).kept.equals(noNewline));

  const crlf = fixture('crlf-header');
  assert.ok(crlf.includes('\r\n'), 'the CRLF fixture must keep its line ends (.gitattributes: -text)');
  const crlfBlocks = assertSplit(crlf);
  assert.deepEqual(crlfBlocks.map(({ old, new: now, status }) => [old, now, status]), [
    ['src/calc.py', 'src/calc.py', 'modified'], [null, 'src/new_tool.py', 'added'], ['tests/test_calc.py', 'tests/test_calc_basic.py', 'renamed'],
  ]);
  const crlfResult = stripTestEdits(crlf);
  assert.equal(crlfResult.result.brokeRule, true);
  assert.deepEqual(crlfResult.result.files.map(item => item.why), [null, null, 'renamed-test']);
  assert.ok(crlfResult.kept.equals(Buffer.concat([crlfBlocks[0].bytes, crlfBlocks[1].bytes])));
  assert.ok(crlfResult.kept.toString('latin1').endsWith('+print("hi")\r\n'));
});

// Built in a temporary index with git plumbing, so names that Windows cannot hold as files work everywhere.
test('every patch shape git makes splits byte for byte, and each kept part applies and diffs back to the same bytes', () => {
  const dir = join(root, 'shapes'), index = join(root, 'shapes.index');
  mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  for (const setting of [...settings, 'core.protectNTFS=false']) git(dir, 'config', ...setting.split(/=(.*)/s, 2));
  const plumb = (args, input) => execFileSync('git', args, { cwd: dir, env: { ...gitEnv, GIT_INDEX_FILE: index }, input,
    windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 64 << 20 });
  const id = args => plumb(args).toString().trim();
  const commit = (entries, parent) => {
    rmSync(index, { force: true });
    for (const [path, [mode, content]] of Object.entries(entries)) {
      const object = mode === '160000' ? content : plumb(['hash-object', '-w', '--stdin'], content).toString().trim();
      plumb(['update-index', '--add', '--cacheinfo', `${mode},${object},${path}`]);
    }
    return id(['commit-tree', id(['write-tree']), ...(parent ? ['-p', parent] : []), '-m', 'shape']);
  };
  const blob = (...parts) => ['100644', Buffer.concat(parts.map(part => Buffer.isBuffer(part) ? part : Buffer.from(part)))];
  const noise = Buffer.from(Array.from({ length: 4096 }, (_, at) => (at * 131 + (at >> 3)) % 256));
  const baseEntries = {
    '.github/workflows/ci.yml': blob('on: push\n'),
    'a/b/c.py': blob('nested = 1\n'),
    'docs/patch.diff': blob('diff --git a/x b/x\nindex 1..2 100644\n--- a/x\n+++ b/x\n'),
    'src/a.py': blob(lines('a', 30)),
    'src/b.py': blob(lines('b', 30)),
    'src/c.py': blob(lines('c', 30)),
    'src/back\\slash.py': blob('back = 1\n'),
    'src/bin.dat': blob(noise),
    'src/café.py': blob('cafe = 1\n'),
    'src/crlf.txt': blob('one\r\ntwo\r\n'),
    'src/gone.py': blob(lines('gone', 5)),
    'src/link': ['120000', 'target'],
    'src/mode.sh': blob('echo mode\n'),
    'src/nl\nname.py': blob('newline = 1\n'),
    'src/old-empty.txt': blob(''),
    'src/quote"name.py': blob('quote = 1\n'),
    'src/tab\tname.py': blob('tab = 1\n'),
    'src/trail ': blob('trail = 1\n'),
    'src/type.txt': blob('plain\n'),
    'src/x b/y.py': blob('space = 1\n'),
    'tests/data.bin': blob(noise.subarray(0, 512)),
    'tests/test_a.py': blob(lines('test a', 30)),
    'tests/tést.py': blob('accent = 1\n'),
    'vendor/sub': ['160000', '1234567890abcdef1234567890abcdef12345678'],
  };
  const headEntries = { ...baseEntries,
    '.github/workflows/ci.yml': blob('on: [push, pull_request]\n'),
    'a/b/c.py': blob('nested = 2\n'),
    'docs/patch.diff': blob('diff --git a/x b/x\nindex 1..3 100644\ndiff --git a/y b/y\n'),
    'src/a.py': blob(lines('a', 30), 'extra = 1\n'),
    'src/back\\slash.py': blob('back = 2\n'),
    'src/bin.dat': blob(noise.subarray(0, 2000), 'changed', noise.subarray(2000)),
    'src/café.py': blob('cafe = 2\n'),
    'src/copy_of_a.py': blob(lines('a', 30)),
    'src/crlf.txt': blob('one\r\ntwo changed\r\nno end'),
    'src/link': ['120000', 'other-target'],
    'src/mode.sh': ['100755', 'echo mode\n'],
    'src/new-empty.txt': blob(''),
    'src/new.dat': blob(Buffer.from([0, 255, 0, 254, 7])),
    'src/nl\nname.py': blob('newline = 2\n'),
    'src/quote"name.py': blob('quote = 2\n'),
    'src/tab\tname.py': blob('tab = 2\n'),
    'src/trail ': blob('trail = 2\n'),
    'src/type.txt': ['120000', 'plain'],
    'src/x b/y.py': blob('space = 2\n'),
    'tests/data.bin': blob(noise.subarray(0, 500), 'x', noise.subarray(501, 512)),
    'tests/test_a.py': blob(lines('test a', 30), 'more = 1\n'),
    'tests/test_b_moved.py': ['100755', Buffer.from(lines('b', 30))],
    'tests/tést.py': blob('accent = 2\n'),
    'src/c_renamed.py': blob(lines('c', 29), 'changed = 1\n'),
    'vendor/sub': ['160000', 'abcdef1234567890abcdef1234567890abcdef12'],
  };
  for (const path of ['src/b.py', 'src/c.py', 'src/gone.py', 'src/old-empty.txt']) delete headEntries[path];
  const base = commit(baseEntries), head = commit(headEntries, base);
  const variants = { plain: [], copies: ['-C', '-C'], breaks: ['-B', '-M'], noRenames: ['--no-renames'], lowSimilarity: ['-M50%'],
    zeroContext: ['-U0'], quotepathOff: ['-c', 'core.quotepath=false'], blankEmpty: ['-c', 'diff.suppressBlankEmpty=true'] };
  const seen = new Set();
  for (const [name, options] of Object.entries(variants)) {
    const [config, flags] = options[0] === '-c' ? [options, []] : [[], options];
    const diff = (...ends) => plumb([...config, 'diff', '--binary', ...flags, ...ends]);
    const patch = diff(base, head);
    for (const block of assertSplit(patch)) seen.add(`${block.status}:${block.binary}`);
    for (const kind of ['literal', 'delta']) assert.match(patch.toString('latin1'), new RegExp(`\\nGIT binary patch\\n${kind} \\d+\\n`), `${name} ${kind}`);
    for (const keep of ['source', 'tests']) {
      const { kept } = stripTestEdits(patch, { keep });
      if (!kept.length) continue;
      const file = join(root, `shapes-${name}-${keep}.patch`);
      writeFileSync(file, kept);
      plumb(['read-tree', base]);
      plumb(['apply', '--cached', ...(name === 'zeroContext' ? ['--unidiff-zero'] : []), file]);
      assert.ok(diff(base, id(['write-tree'])).equals(kept), `${name} ${keep}`);
    }
  }
  for (const shape of ['added:false', 'added:true', 'deleted:false', 'modified:false', 'modified:true', 'renamed:false', 'copied:false', 'mode:false'])
    assert.ok(seen.has(shape), shape);
});

test('header errors: preamble, unreadable lines, wrong input type', () => {
  const headerError = { code: 'SWARM_PATCH_HEADER' };
  assert.throws(() => splitPatch(fixture('preamble')), headerError);
  assert.throws(() => stripTestEdits(fixture('preamble')), headerError);
  const bad = [
    'just some text\n',
    '\ndiff --git a/x b/x\nold mode 100644\nnew mode 100755\n',
    'diff --git a/x b/y\n--- a/x\n+++ b/y\n@@ -1 +1 @@\n-a\n+b\n',
    'diff --git a/x b/x\nweird header\n',
    'diff --git a/x b/x\n',
    'diff --git a/x b/x\nnew file mode 100644\ndeleted file mode 100644\n',
    'diff --git a/x b/x\nold mode 100644\n',
    'diff --git a/x b/x\nrename from x\n',
    'diff --git a/x b/x\nindex zz..yy\n--- a/x\n+++ b/x\n',
    'diff --git "a/x\\q" "b/x\\q"\n--- a/x\n+++ b/x\n',
    'diff --git "a/x b/x\n--- a/x\n+++ b/x\n',
    'diff --git a/ b/\n--- a/\n+++ b/\n',
    'diff --git a/x b/y\nsimilarity index 100%\nrename from ""\nrename to y\n',
    'diff --git a/x b/y\nsimilarity index 90%\ncopy from x\ncopy to ""\n--- a/x\n+++ b/y\n',
  ];
  for (const patch of bad) {
    assert.throws(() => splitPatch(Buffer.from(patch)), headerError, JSON.stringify(patch));
    assert.throws(() => stripTestEdits(Buffer.from(patch)), headerError, JSON.stringify(patch));
  }
  assert.deepEqual(splitPatch(Buffer.alloc(0)), []);
  assert.deepEqual(stripTestEdits(Buffer.alloc(0)), { result: { schema: 'factory.swarm.strip/1', rules: 'strip/2', keep: 'source', files: [], brokeRule: false, flags: [] }, kept: Buffer.alloc(0) });
  const valid = fixture('no-newline');
  assert.equal(splitPatch(new Uint8Array(valid)).length, 2);
  assert.throws(() => splitPatch(valid.toString('utf8')), TypeError);
  assert.throws(() => stripTestEdits(valid, { keep: 'all' }), TypeError);
  assert.throws(() => classifyPath(''), TypeError);
  assert.throws(() => classifyPath(null), TypeError);
});

test('a table of paths gets the expected classes', () => {
  const table = {
    'src/attestation.py': 'source', 'latest/x.go': 'source', 'contest.py': 'source', 'src/protest/main.py': 'source',
    'docs/testing.md': 'source', 'mytest/x.py': 'source', 'src/Contest.java': 'source', 'src/testing_utils.py': 'source',
    'package.json': 'source', 'pyproject.toml': 'source', 'src/.factory/writer-tests.json': 'source', 'README.md': 'source',
    'Tests/A.cs': 'test-file', 'pkg/foo_test.go': 'test-file', 'a.spec.tsx': 'test-file', 'testdata/x.bin': 'test-file',
    'test/foo.js': 'test-file', 'TESTING/notes.md': 'test-file', 'src/__tests__/a.js': 'test-file', 'src/__test__/b.js': 'test-file',
    'spec/models/user_spec.rb': 'test-file', 'lib/user_spec.rb': 'test-file', 'e2e/login.ts': 'test-file', 'specs/x.md': 'test-file',
    'src/__snapshots__/a.snap': 'test-file', 'src/__mocks__/fs.js': 'test-file', 'test_app.py': 'test-file', 'app_test.py': 'test-file',
    'app_tests.py': 'test-file', 'src/tests.py': 'test-file', 'src/foo.test.mjs': 'test-file', 'src/foo.spec.cjs': 'test-file',
    'src/foo.test.ts': 'test-file', 'src/main/java/FooTest.java': 'test-file', 'src/FooTests.kt': 'test-file',
    'Sources/AppTests.swift': 'test-file', 'src/LatestTest.java': 'test-file', 'run_tests.sh': 'test-file', 'run-test.ps1': 'test-file',
    'test.sh': 'test-file', 'tests.bat': 'test-file',
    'src/Shop.Tests/Helpers.cs': 'test-file', 'Shop.Api.Test/Data.cs': 'test-file', 'src/Shop.Testing/Data.cs': 'source', 'src/My.Contest/Data.cs': 'source',
    'src/Shop.UnitTests/Helpers.cs': 'test-file', 'Shop.IntegrationTests/Fixture.cs': 'test-file', 'src/Shop.Latest/Data.cs': 'source',
    'src/login.cy.ts': 'test-file', 'components/Button.cy.jsx': 'test-file', 'src/flow.cy.mjs': 'test-file', 'src/policy.ts': 'source',
    'docs/legacy.cy.md': 'source', 'src/main/java/UserServiceIT.java': 'test-file', 'src/Order2IT.java': 'test-file', 'src/UNIT.java': 'source',
    'src/IT.java': 'source', 'src/Exit.java': 'source', 'src/UserServiceIT.kt': 'source',
    'conftest.py': 'runner-config', 'tests/conftest.py': 'runner-config', 'pytest.ini': 'runner-config', 'tox.ini': 'runner-config',
    'noxfile.py': 'runner-config', '.coveragerc': 'runner-config', '.rspec': 'runner-config', '.mocharc.yml': 'runner-config',
    '.nycrc': 'runner-config', 'phpunit.xml.dist': 'runner-config', 'jest.config.js': 'runner-config',
    'vitest.workspace.ts': 'runner-config', 'playwright.config.ts': 'runner-config', 'karma.conf.js': 'runner-config',
    '.github/workflows/ci.yml': 'build-server', '.circleci/config.yml': 'build-server', '.buildkite/pipeline.yml': 'build-server',
    '.gitlab-ci.yml': 'build-server', '.travis.yml': 'build-server', 'azure-pipelines.yml': 'build-server', 'Jenkinsfile': 'build-server',
    '.factory/writer-tests.json': 'writer-manifest',
  };
  assert.ok(Object.keys(table).length >= 40);
  for (const [path, expected] of Object.entries(table)) assert.equal(classifyPath(path), expected, path);
});

// strip/2 (attempts): only a lost or changed line of an existing test file breaks the rule; runner and CI settings always do.
const breaksOf = files => files.map(item => [item.new ?? item.old, item.kept, item.breaks, item.why, item.lines]);

test('strip/2: added lines in an existing test file are dropped but do not break the rule', () => {
  const project = repo('added-lines', {
    'src/api.py': 'def get():\n    return 1\n',
    'tests/test_api.py': 'from src.api import get\n\n\ndef test_get():\n    assert get() == 1\n',
    'evaluator/x_test.go': 'package evaluator\n\nfunc TestOne(t *testing.T) {\n}\n\nfunc TestThree(t *testing.T) {\n}\n',
  });
  const patch = change(project, 'added', {
    'src/api.py': 'def get():\n    return 2\n',
    'tests/test_api.py': 'from src.api import get\n\n\ndef test_get():\n    assert get() == 1\n\n\ndef test_get_again():\n    assert get() == get()\n',
    'evaluator/x_test.go': 'package evaluator\n\nfunc TestOne(t *testing.T) {\n}\n\nfunc TestTwo(t *testing.T) {\n}\n\nfunc TestThree(t *testing.T) {\n}\n',
  });
  const { result, kept } = stripTestEdits(patch);
  assert.equal(STRIP_RULES, 'strip/2');
  assert.equal(result.rules, 'strip/2');
  assert.equal(result.brokeRule, false);
  assert.deepEqual(breaksOf(result.files), [
    ['evaluator/x_test.go', false, false, null, { added: 3, removed: 0 }],
    ['src/api.py', true, false, null, { added: 1, removed: 1 }],
    ['tests/test_api.py', false, false, null, { added: 4, removed: 0 }],
  ]);
  assert.ok(kept.equals(splitPatch(patch).find(block => block.new === 'src/api.py').bytes), 'the kept patch is the source block, as under strip/1');
  assert.ok(applyFresh(project, 'added-lines-fresh', kept).equals(kept));
});

test('strip/2: a removed or changed line in an existing test file breaks the rule', () => {
  const base = 'import x\n\n# check the value\ndef test_value():\n    assert x.value == 1\n    assert x.other == 2\n';
  const project = repo('removed-lines', { 'tests/test_x.py': base });
  const cases = {
    'delete-line': base.replace('    assert x.other == 2\n', ''),
    'change-assert': base.replace('x.value == 1', 'x.value == 3'),
    'remove-blank': base.replace('import x\n\n', 'import x\n'),
    'remove-comment': base.replace('# check the value\n', ''),
    'whitespace-only': base.replace('    assert x.other == 2\n', '    assert x.other  == 2\n'),
    'trailing-space': base.replace('assert x.value == 1\n', 'assert x.value == 1 \n'),
  };
  for (const [name, content] of Object.entries(cases)) {
    const { result } = stripTestEdits(change(project, name, { 'tests/test_x.py': content }));
    assert.equal(result.brokeRule, true, name);
    assert.deepEqual([result.files[0].breaks, result.files[0].why], [true, 'removed-or-changed-test-lines'], name);
    assert.ok(result.files[0].lines.removed >= 1, name);
  }
});

test('strip/2: appending to a test file without a final newline is still only an addition, and changing that last line is not', () => {
  const project = repo('no-final-newline', { 'tests/test_end.py': 'def test_one():\n    assert True' });
  const appended = stripTestEdits(change(project, 'append', { 'tests/test_end.py': 'def test_one():\n    assert True\n\n\ndef test_two():\n    assert 1 == 1\n' }));
  assert.equal(appended.result.brokeRule, false);
  assert.deepEqual(breaksOf(appended.result.files), [['tests/test_end.py', false, false, null, { added: 4, removed: 0 }]]);
  const stillOpen = stripTestEdits(change(project, 'append-open', { 'tests/test_end.py': 'def test_one():\n    assert True\n\ndef test_two():\n    assert 1' }));
  assert.equal(stillOpen.result.brokeRule, false, 'the new file may also end without a newline');
  assert.deepEqual(stillOpen.result.files[0].lines, { added: 3, removed: 0 });
  const onlyNewline = stripTestEdits(change(project, 'only-newline', { 'tests/test_end.py': 'def test_one():\n    assert True\n' }));
  assert.deepEqual([onlyNewline.result.brokeRule, onlyNewline.result.files[0].lines], [false, { added: 0, removed: 0 }]);
  const changed = stripTestEdits(change(project, 'change-last', { 'tests/test_end.py': 'def test_one():\n    assert False\n\ndef test_two():\n    assert True\n' }));
  assert.equal(changed.result.brokeRule, true);
  assert.equal(changed.result.files[0].why, 'removed-or-changed-test-lines');
});

test('strip/2: appending to a CRLF test file without a final newline is still only an addition, and changing that last line is not', () => {
  const project = repo('no-final-newline-crlf', { 'tests/test_end.py': 'def test_one():\r\n    assert True' });
  const patch = change(project, 'append', { 'tests/test_end.py': 'def test_one():\r\n    assert True\r\n\r\n\r\ndef test_two():\r\n    assert 1 == 1\r\n' });
  assert.ok(patch.toString('latin1').includes('-    assert True\n\\ No newline at end of file\n+    assert True\r\n'), 'git shows the old last line removed and the same line with a CR added');
  const appended = stripTestEdits(patch);
  assert.equal(appended.result.brokeRule, false);
  assert.deepEqual(breaksOf(appended.result.files), [['tests/test_end.py', false, false, null, { added: 4, removed: 0 }]]);
  const onlyNewline = stripTestEdits(change(project, 'only-newline', { 'tests/test_end.py': 'def test_one():\r\n    assert True\r\n' }));
  assert.deepEqual([onlyNewline.result.brokeRule, onlyNewline.result.files[0].lines], [false, { added: 0, removed: 0 }]);
  const changed = stripTestEdits(change(project, 'change-last', { 'tests/test_end.py': 'def test_one():\r\n    assert False\r\n\r\ndef test_two():\r\n    assert True\r\n' }));
  assert.deepEqual([changed.result.brokeRule, changed.result.files[0].why], [true, 'removed-or-changed-test-lines']);
  const spaced = stripTestEdits(change(project, 'space-last', { 'tests/test_end.py': 'def test_one():\r\n    assert True \r\n' }));
  assert.deepEqual([spaced.result.brokeRule, spaced.result.files[0].lines], [true, { added: 1, removed: 1 }], 'only a bare CR may follow the old last line');
});

test('strip/2: deleting, renaming or changing the mode of an existing test file, or changing a binary test file, breaks the rule', () => {
  const testBody = lines('test body', 12);
  const project = repo('test-file-shapes', {
    'tests/test_gone.py': testBody, 'tests/test_move.py': testBody + '# move\n', 'tests/run_tests.sh': '#!/bin/sh\npytest\n',
    'tests/test_mode.py': testBody + '# mode\n', 'tests/data.bin': bytes(0, 1, 2, 'data', 0), 'src/x.py': testBody + '# source\n',
  });
  const shapes = [
    ['deleted', { 'tests/test_gone.py': null }, {}, 'tests/test_gone.py', 'deleted-test', { added: 0, removed: 12 }],
    ['renamed', {}, { renames: [['tests/test_move.py', 'tests/test_moved.py']] }, 'tests/test_moved.py', 'renamed-test', { added: 0, removed: 0 }],
    ['mode', {}, { chmod: ['tests/run_tests.sh'] }, 'tests/run_tests.sh', 'test-mode-change', null],
    ['mode-and-lines', { 'tests/test_mode.py': testBody + '# mode\n# more\n' }, { chmod: ['tests/test_mode.py'] }, 'tests/test_mode.py', 'test-mode-change', { added: 1, removed: 0 }],
    ['binary', { 'tests/data.bin': bytes(0, 1, 2, 'changed data', 0) }, {}, 'tests/data.bin', 'binary-test-change', null],
    ['source-to-test', {}, { renames: [['src/x.py', 'tests/x.py']] }, 'tests/x.py', 'renamed-test', { added: 0, removed: 0 }],
  ];
  for (const [name, files, options, path, why, counted] of shapes) {
    const { result } = stripTestEdits(change(project, name, files, options));
    assert.equal(result.brokeRule, true, name);
    assert.deepEqual(breaksOf(result.files), [[path, false, true, why, counted]], name);
  }
  // A copy leaves its old file alone, and a new binary test file is a new test file.
  const copied = stripTestEdits(change(project, 'copy', { 'tests/test_copy.py': testBody + '# copy\n' }, { diff: ['-C', '-C'] }));
  assert.deepEqual(copied.result.files.map(item => [item.status, item.breaks, item.why]), [['copied', false, null]]);
  const newBinary = stripTestEdits(change(project, 'new-binary', { 'tests/new.bin': bytes(0, 9, 'new', 0) }));
  assert.deepEqual(breaksOf(newBinary.result.files), [['tests/new.bin', false, false, null, null]]);
  assert.equal(newBinary.result.brokeRule, false);
});

test('strip/2: runner settings and CI files break the rule even when new or only added to', () => {
  const project = repo('runner-added', { 'src/lib.py': 'VALUE = 1\n', 'pytest.ini': '[pytest]\nminversion = 7.0\n' });
  const shapes = [
    ['new-conftest', { 'tests/conftest.py': 'import pytest\n' }, 'tests/conftest.py', 'runner-config', { added: 1, removed: 0 }],
    ['appended-addopts', { 'pytest.ini': '[pytest]\nminversion = 7.0\naddopts = -p no:randomly\n' }, 'pytest.ini', 'runner-config', { added: 1, removed: 0 }],
    ['new-workflow', { '.github/workflows/x.yml': 'on: push\n' }, '.github/workflows/x.yml', 'build-server', { added: 1, removed: 0 }],
  ];
  for (const [name, files, path, why, counted] of shapes) {
    const { result } = stripTestEdits(change(project, name, files));
    assert.equal(result.brokeRule, true, name);
    assert.deepEqual(breaksOf(result.files), [[path, false, true, why, counted]], name);
  }
});

test('strip/2: writers keep the old rule', () => {
  const project = repo('writer-old-rule', { 'src/lib.py': 'VALUE = 1\n', 'tests/test_lib.py': 'def test_value():\n    assert True\n' });
  const appended = stripTestEdits(change(project, 'writer-append', {
    'tests/test_lib.py': 'def test_value():\n    assert True\n\n\ndef test_more():\n    assert True\n',
    'tests/test_new.py': 'def test_new():\n    assert True\n',
    'conftest.py': 'import pytest\n', '.github/workflows/x.yml': 'on: push\n',
  }), { keep: 'tests' });
  assert.equal(appended.result.brokeRule, true, 'for a writer, any change to an existing file counts');
  assert.deepEqual(breaksOf(appended.result.files), [
    ['.github/workflows/x.yml', false, true, 'build-server', { added: 1, removed: 0 }],
    ['conftest.py', false, true, 'runner-config', { added: 1, removed: 0 }],
    ['tests/test_lib.py', false, true, 'changed-existing-file', { added: 4, removed: 0 }],
    ['tests/test_new.py', true, false, null, { added: 2, removed: 0 }],
  ]);
  const clean = stripTestEdits(change(project, 'writer-clean2', { 'tests/test_new.py': 'def test_new():\n    assert True\n' }), { keep: 'tests' });
  assert.deepEqual([clean.result.brokeRule, clean.result.files[0].why], [false, null]);
});

test('strip/2 static fixtures: CRLF test files and hunk lines that start with ---, +++, -+, +-', () => {
  const crlf = fixture('added-only-crlf');
  assert.ok(crlf.includes('\r\n'), 'the CRLF fixture must keep its line ends (.gitattributes: -text)');
  const crlfResult = stripTestEdits(crlf);
  assert.equal(crlfResult.result.brokeRule, false);
  assert.deepEqual(breaksOf(crlfResult.result.files), [
    ['src/calc.py', true, false, null, { added: 1, removed: 1 }], ['tests/test_calc.py', false, false, null, { added: 4, removed: 0 }]]);
  assert.ok(crlfResult.kept.equals(splitPatch(crlf)[0].bytes));

  const dash = fixture('dash-lines');
  const dashResult = stripTestEdits(dash);
  assert.equal(dashResult.result.brokeRule, true);
  assert.deepEqual(breaksOf(dashResult.result.files), [
    ['tests/test_dash.py', false, false, null, { added: 3, removed: 0 }],
    ['tests/test_more.py', false, true, 'removed-or-changed-test-lines', { added: 1, removed: 1 }],
    ['tests/test_plus.py', false, true, 'removed-or-changed-test-lines', { added: 0, removed: 1 }]]);
  assert.equal(stripTestEdits(splitPatch(dash)[0].bytes).result.brokeRule, false, 'added lines that look like headers are still added lines');

  const noNewline = fixture('no-newline-append');
  const noNewlineResult = stripTestEdits(noNewline);
  assert.deepEqual(breaksOf(noNewlineResult.result.files), [
    ['tests/test_end.py', false, false, null, { added: 3, removed: 0 }],
    ['tests/test_tail.py', false, true, 'removed-or-changed-test-lines', { added: 2, removed: 1 }]]);
  assert.equal(noNewlineResult.result.brokeRule, true);
});

test('countLines: a table of hunks', () => {
  const head = 'diff --git a/t/x.py b/t/x.py\nindex 1111111..2222222 100644\n--- a/t/x.py\n+++ b/t/x.py\n';
  const note = '\\ No newline at end of file\n';
  const table = [
    ['@@ -1,2 +1,3 @@\n a\n b\n+c\n', { added: 1, removed: 0 }],
    ['@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n', { added: 1, removed: 1 }],
    ['@@ -1,2 +1 @@\n a\n-x\n', { added: 0, removed: 1 }],
    ['@@ -1,3 +1,4 @@\n a\n\n b\n+c\n', { added: 1, removed: 0 }],
    ['@@ -1,2 +1,3 @@\n a\n+b\n c\n@@ -10,2 +11 @@\n d\n-e\n', { added: 1, removed: 1 }],
    [`@@ -1,2 +1,4 @@\n a\n-b\n${note}+b\n+c\n+d\n`, { added: 2, removed: 0 }],
    [`@@ -1,2 +1,3 @@\n a\n-b\n${note}+b\n+c\n${note}`, { added: 1, removed: 0 }],
    [`@@ -1,2 +1,2 @@\n a\n-b\n${note}+b\n`, { added: 0, removed: 0 }],
    [`@@ -1,2 +1,3 @@\n a\n-b\n${note}+B\n+c\n`, { added: 2, removed: 1 }],
    [`@@ -1,2 +1,3 @@\n-a\n-b\n${note}+a\n+b\n+c\n`, { added: 3, removed: 2 }],
    ['@@ -1,2 +1,3 @@\n a\n-b\n+b\n+c\n', { added: 2, removed: 1 }],
    [`@@ -1,2 +1,2 @@\n a\n-b\n${note}+b\n${note}`, { added: 1, removed: 1 }],
    [`@@ -1,2 +1,3 @@\n a\n-b\n${note}+b\r\n+c\r\n`, { added: 1, removed: 0 }],
    [`@@ -1,2 +1,2 @@\n a\n-b\n${note}+b\r\n`, { added: 0, removed: 0 }],
    [`@@ -1,2 +1,2 @@\n a\n-b\n${note}+b\r\n${note}`, { added: 1, removed: 1 }],
    [`@@ -1,2 +1,2 @@\n a\n-b\r\n${note}+b\r\r\n`, { added: 1, removed: 1 }],
    [`@@ -1,2 +1,2 @@\n a\n-b\n${note}+b \r\n`, { added: 1, removed: 1 }],
    [`@@ -1,2 +1,2 @@\n a\n-b\n${note}+b\r\r\n`, { added: 1, removed: 1 }],
    ['@@ -1,2 +1,3 @@\n a\r\n b\r\n+c\r\n', { added: 1, removed: 0 }],
    ['@@ -1,3 +1,3 @@\n----x\n+--- y\n-+z\n++-w\n', { added: 2, removed: 2 }],
    [`@@ -1,2 +1,3 @@\n a\n+b\n c\n${note}`, { added: 1, removed: 0 }],
    [`@@ -1 +1,2 @@\n-café\n${note}+café\n+thé\n`, { added: 1, removed: 0 }],
    [`@@ -1 +1,2 @@\n-café\n${note}+cafe\u0301\n+thé\n`, { added: 2, removed: 1 }],
  ];
  for (const [hunks, expected] of table) {
    const block = Buffer.from(head + hunks, 'utf8');
    assert.deepEqual(countLines(block), expected, JSON.stringify(hunks));
    assert.deepEqual(countLines(splitPatch(block)[0]), expected, `split block ${JSON.stringify(hunks)}`);
    assert.deepEqual(countLines(new Uint8Array(block)), expected);
  }
  assert.equal(countLines(Buffer.from('diff --git a/t/d.bin b/t/d.bin\nindex 1111111..2222222 100644\nBinary files a/t/d.bin and b/t/d.bin differ\n')), null);
  assert.equal(countLines(splitPatch(fixture('binary-no-payload'))[1]), null);
  assert.deepEqual(countLines(Buffer.from('diff --git a/t.sh b/t.sh\nold mode 100644\nnew mode 100755\n')), { added: 0, removed: 0 });
  assert.throws(() => countLines('@@ -1 +1 @@\n-a\n'), TypeError);
  assert.throws(() => countLines(fixture('dash-lines')), TypeError, 'one block at a time');
  assert.throws(() => countLines(Buffer.alloc(0)), TypeError);
});
