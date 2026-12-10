import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDir } from './support/temp-dir.mjs';
import { sha256 } from '../src/workflows/artifacts.mjs';
import { LEAK_RULES, checkLeaks, fingerprintReferences, tokenize } from '../src/workflows/leak-guard.mjs';

const root = tempDir('factory-swarm-leak-');
const emptyConfig = join(root, 'empty.gitconfig');
writeFileSync(emptyConfig, '');
const gitEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' };
const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: gitEnv, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
function write(dir, files) {
  for (const [path, content] of Object.entries(files)) {
    const file = join(dir, ...path.split('/'));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
}
// A small repository at base; patchOf(files) gives the patch that writing those files would make.
function project(name, files) {
  const dir = join(root, name);
  mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  for (const [key, value] of [['user.name', 'Leak Fixture'], ['user.email', 'fixture@example.invalid'], ['core.autocrlf', 'false'], ['core.safecrlf', 'false']]) git(dir, 'config', key, value);
  write(dir, files);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'base');
  const base = git(dir, 'rev-parse', 'HEAD').toString().trim();
  return files => {
    git(dir, 'checkout', '-q', '-f', '-B', 'work', base);
    git(dir, 'clean', '-q', '-f', '-d', '-x');
    write(dir, files);
    git(dir, 'add', '-A');
    return git(dir, 'diff', '--cached', '--binary', base);
  };
}
// A patch that adds one text file, written by hand.
function newFile(path, text) {
  const lines = text.replace(/\n$/, '').split('\n');
  return Buffer.from(`diff --git a/${path} b/${path}\nnew file mode 100644\nindex 0000000..1111111\n--- /dev/null\n+++ b/${path}\n`
    + `@@ -0,0 +1,${lines.length} @@\n${lines.map(line => '+' + line).join('\n')}\n`);
}
const verdicts = report => Object.fromEntries(report.items.map(item => [item.id, item.verdict]));
const reference = (report, id, label) => report.items.find(item => item.id === id).perReference.find(entry => entry.label === label);

// JavaScript feature: a Python-style stepped slice.
const jsTask = 'Add `steppedSlice(list, start, stop, step)` to `src/slices.js` and export it.\n'
  + 'It works like Python\'s `list[start:stop:step]`. A step of 0 must throw a RangeError\n'
  + 'with the message "slice step cannot be zero". Negative steps walk backwards; missing\nbounds default to the ends of the list.\n';
const jsHead = "'use strict';\n\n// Small helpers for arrays.\nfunction firstItems(list, count) {\n  return list.slice(0, count);\n}\n\n"
  + 'function lastItems(list, count) {\n  return count === 0 ? [] : list.slice(-count);\n}\n\n';
const jsTail = 'module.exports = { firstItems, lastItems, steppedSlice };\n';
const jsTestHead = "'use strict';\nconst test = require('node:test');\nconst assert = require('node:assert/strict');\n";
const jsBase = {
  'src/slices.js': `${jsHead}module.exports = { firstItems, lastItems };\n`,
  'test/slices.test.js': `${jsTestHead}const { firstItems, lastItems } = require('../src/slices.js');\n\n`
    + "test('firstItems keeps the start', () => {\n  assert.deepEqual(firstItems([1, 2, 3], 2), [1, 2]);\n});\n\n"
    + "test('lastItems keeps the end', () => {\n  assert.deepEqual(lastItems([1, 2, 3], 2), [2, 3]);\n});\n",
};
const helper = `function normalizeBoundIndex(index, length, fallback) {
  if (index === undefined || index === null) return fallback;
  const shifted = index < 0 ? index + length : index;
  return Math.min(Math.max(shifted, -1), length);
}

`;
const start = `function steppedSlice(list, start, stop, step = 1) {
  if (step === 0) throw new RangeError('slice step cannot be zero');
  const length = list.length;
  const stepIsForward = step > 0;
  const collectedItems = [];
`;
const forward = `  if (stepIsForward) {
    const from = Math.max(normalizeBoundIndex(start, length, 0), 0);
    const until = normalizeBoundIndex(stop, length, length);
    for (let cursor = from; cursor < until; cursor += step) collectedItems.push(list[cursor]);
  } else {
`;
const backward = `    const from = Math.min(normalizeBoundIndex(start, length, length - 1), length - 1);
    const until = normalizeBoundIndex(stop, length, -1);
    for (let cursor = from; cursor > until; cursor += step) collectedItems.push(list[cursor]);
  }
`;
const finish = '  // Keep holes out of the result: a sparse list gives undefined, never a hole.\n  return collectedItems;\n}\n\n';
const solutionCode = helper + start + forward + backward + finish;
const renamedCopy = (helperName, listName) => (helper + start + forward + backward + finish)
  .replaceAll('normalizeBoundIndex', helperName).replaceAll('collectedItems', listName).replace(/ {2}\/\/ Keep holes.*\n/, '');
const js = {
  solution: { 'src/slices.js': jsHead + solutionCode + jsTail },
  hiddenTests: { 'test/slices.test.js': jsBase['test/slices.test.js'].replace('{ firstItems, lastItems }', '{ firstItems, lastItems, steppedSlice }') + `
test('steppedSlice walks forward with a step', () => {
  assert.deepEqual(steppedSlice([0, 1, 2, 3, 4, 5], 1, 5, 2), [1, 3]);
});

test('steppedSlice walks backwards with a negative step', () => {
  assert.deepEqual(steppedSlice([0, 1, 2, 3, 4, 5], undefined, undefined, -2), [5, 3, 1]);
});

test('steppedSlice rejects a zero step', () => {
  assert.throws(() => steppedSlice([1, 2], 0, 2, 0), /slice step cannot be zero/);
});

test('steppedSlice clamps bounds past the ends', () => {
  assert.deepEqual(steppedSlice(['a', 'b', 'c'], -10, 10, 1), ['a', 'b', 'c']);
});
` },
  renamed: { 'src/slices.js': jsHead + renamedCopy('fixIndex', 'out') + jsTail },
  renamedAgain: { 'src/slices.js': jsHead + renamedCopy('clampIndex', 'gathered') + jsTail },
  partial: { 'src/slices.js': `${jsHead}${helper}${start}${forward}    for (let i = list.length - 1; i >= 0; i += step) {
      if (stop !== undefined && i <= stop) break;
      collectedItems.push(list[i]);
    }
  }
  return collectedItems;
}

${jsTail}` },
  // Independent fixes repeat the task's names and message, never the reference's own text.
  independent: { 'src/slices.js': `${jsHead}function steppedSlice(list, start, stop, step = 1) {
  if (step === 0) {
    throw new RangeError('slice step cannot be zero');
  }
  const n = list.length;
  const wrap = (value, missing) => {
    if (value == null) return missing;
    let v = value;
    if (v < 0) v += n;
    if (step > 0) return v < 0 ? 0 : v > n ? n : v;
    return v < -1 ? -1 : v >= n ? n - 1 : v;
  };
  const result = [];
  let i = wrap(start, step > 0 ? 0 : n - 1);
  const end = wrap(stop, step > 0 ? n : -1);
  while (step > 0 ? i < end : i > end) {
    result.push(list[i]);
    i += step;
  }
  return result;
}

${jsTail}` },
  independentAgain: { 'src/slices.js': `${jsHead}const steppedSlice = (list, start, stop, step = 1) => {
  if (!step) throw new RangeError("slice step cannot be zero");
  const size = list.length;
  const at = (value, when) => (value === undefined ? when : value < 0 ? Math.max(size + value, step < 0 ? -1 : 0) : Math.min(value, step < 0 ? size - 1 : size));
  const first = at(start, step < 0 ? size - 1 : 0);
  const last = at(stop, step < 0 ? -1 : size);
  return Array.from({ length: Math.max(0, Math.ceil((last - first) / step)) }, (_, k) => list[first + k * step]);
};

${jsTail}` },
  // Own code that borrows three of the reference's private names.
  borrowedNames: { 'src/slices.js': `${jsHead}function normalizeBoundIndex(value, size) {
  return value < 0 ? size + value : value;
}

function steppedSlice(list, start = 0, stop = list.length, step = 1) {
  if (step === 0) throw new RangeError('slice step cannot be zero');
  const stepIsForward = step > 0;
  const collectedItems = [];
  let k = normalizeBoundIndex(start, list.length);
  while (stepIsForward ? k < normalizeBoundIndex(stop, list.length) : k > normalizeBoundIndex(stop, list.length)) {
    collectedItems.push(list[k]);
    k += step;
  }
  return collectedItems;
}

${jsTail}` },
};

// Python feature: a title slug.
const pyTask = 'Add `slugify_title(text, max_length=40)` to `textkit/titles.py`. It lower-cases the title,\n'
  + 'replaces runs of characters that are not letters or digits with a single dash, strips dashes at\n'
  + 'both ends and cuts the result to `max_length` without leaving a dash at the end. An empty result\n'
  + 'raises ValueError("title has no usable characters").\n';
const pyBase = { 'textkit/__init__.py': '', 'textkit/titles.py': '"""Helpers for titles."""\n\n\ndef clean_spaces(text):\n    return " ".join(text.split())\n' };
const pyCode = `"""Helpers for titles."""
import re

_SEPARATOR_RUNS = re.compile(r"[^a-z0-9]+")


def clean_spaces(text):
    return " ".join(text.split())


def _trim_trailing_dash(fragment):
    while fragment.endswith("-"):
        fragment = fragment[:-1]
    return fragment


def slugify_title(text, max_length=40):
    lowered = clean_spaces(text).lower()
    collapsed = _SEPARATOR_RUNS.sub("-", lowered).strip("-")
    if not collapsed:
        raise ValueError("title has no usable characters")
    if len(collapsed) > max_length:
        collapsed = _trim_trailing_dash(collapsed[:max_length])
    return collapsed
`;
const py = {
  solution: { 'textkit/titles.py': pyCode },
  hiddenTests: { 'tests/test_titles.py': `import unittest

from textkit.titles import slugify_title


class SlugifyTitleTests(unittest.TestCase):
    def test_basic_title_becomes_dashed(self):
        self.assertEqual(slugify_title("Hello, World!"), "hello-world")

    def test_long_title_is_cut_without_trailing_dash(self):
        self.assertEqual(slugify_title("alpha beta gamma", max_length=11), "alpha-beta")

    def test_title_without_letters_is_rejected(self):
        with self.assertRaises(ValueError):
            slugify_title("!!!")


if __name__ == "__main__":
    unittest.main()
` },
  renamed: { 'textkit/titles.py': pyCode.replaceAll('_SEPARATOR_RUNS', '_NON_ALNUM').replaceAll('_trim_trailing_dash', '_drop_dash') },
  independent: { 'textkit/titles.py': `${pyBase['textkit/titles.py']}

def slugify_title(text, max_length=40):
    pieces = []
    word = ""
    for char in text.lower():
        if char.isalnum() and char.isascii():
            word += char
        elif word:
            pieces.append(word)
            word = ""
    if word:
        pieces.append(word)
    if not pieces:
        raise ValueError("title has no usable characters")
    slug = "-".join(pieces)[:max_length]
    return slug.rstrip("-")
` },
};

const jsPatch = project('js', jsBase), pyPatch = project('py', pyBase);
const jsPatches = Object.fromEntries(Object.entries(js).map(([name, files]) => [name, jsPatch(files)]));
const pyPatches = Object.fromEntries(Object.entries(py).map(([name, files]) => [name, pyPatch(files)]));
const jsPrints = fingerprintReferences({ instruction: jsTask,
  references: [{ label: 'solution', patch: jsPatches.solution }, { label: 'hidden-tests', patch: jsPatches.hiddenTests }] });
const pyPrints = fingerprintReferences({ instruction: Buffer.from(pyTask),
  references: [{ label: 'solution', patch: pyPatches.solution }, { label: 'hidden-tests', patch: pyPatches.hiddenTests }] });
const jsCheck = names => checkLeaks({ fingerprints: jsPrints, items: names.map(name => ({ id: name.toLowerCase(), patch: jsPatches[name] })) });

test('tokenizer v1 keeps identifiers, numbers, quoted strings and single characters', () => {
  assert.deepEqual(tokenize('const x1 = obj.call("a \\"q\\" b", 3.14, \'s\', `t`, 0x1F, 2.5e3); // note $el _p'), [
    'const', 'x1', '=', 'obj', '.', 'call', '(', '"a \\"q\\" b"', ',', '3.14', ',', "'s'", ',', '`t`', ',', '0x1F', ',', '2.5e3', ')', ';',
    '/', '/', 'note', '$el', '_p']);
  assert.deepEqual(tokenize('def f(a):\r\n    return a  # é 𝒳'), ['def', 'f', '(', 'a', ')', ':', 'return', 'a', '#', 'é', '𝒳']);
  assert.deepEqual(tokenize('"open\nclosed"'), ['"', 'open', 'closed', '"'], 'strings never cross lines');
  assert.deepEqual(tokenize('x.y\n1.foo'), ['x', '.', 'y', '1', '.', 'foo']);
  assert.deepEqual(tokenize(' \t\n'), []);
  assert.throws(() => tokenize(Buffer.from('x')), TypeError);
});

test('the tokenizer gives the v1 tokens in linear time, even on a long line of unclosed escaped quotes', () => {
  // Tokenizer v1 as one pattern. It is the reference for the output, but it slows down on unclosed strings.
  const v1 = /[A-Za-z_$][A-Za-z0-9_$]*|[0-9](?:[A-Za-z0-9_]|\.(?=[0-9]))*|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\\n]|\\.)*`|\S/gu;
  const alphabet = ['"', "'", '`', '\\', '\\', '\n', '\r', String.fromCharCode(0x2028), String.fromCharCode(0x2029), ' ', '\t', '.', 'a', 'Z', '_', '$', '0', '9', 'é', '𝒳', '\ud800', '\udc00', '#', '(', ')'];
  let state = 7;
  const next = size => { state = (state * 1103515245 + 12345) % 2147483648; return state % size; };
  for (let round = 0; round < 4000; round++) {
    const text = Array.from({ length: next(40) }, () => alphabet[next(alphabet.length)]).join('');
    assert.deepEqual(tokenize(text), text.match(v1) ?? [], JSON.stringify(text));
  }
  for (const quote of ['"', "'", '`']) {
    const line = `x = ${quote}` + `\\${quote}`.repeat(100_000) + '\n';
    const started = process.hrtime.bigint();
    const tokens = tokenize(line);
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.equal(tokens.length, 200_003);
    assert.ok(ms < 1000, `${ms} ms for ${quote}`);
  }
});

test('fingerprint files hold only hex: no reference identifier of 4+ characters is written', () => {
  const file = join(root, 'fingerprints.json');
  writeFileSync(file, JSON.stringify(jsPrints));
  const written = readFileSync(file, 'utf8');
  const prints = JSON.parse(written);
  assert.deepEqual(Object.keys(prints), ['schema', 'rules', 'tokenizer', 'shingleSize', 'references']);
  assert.equal(LEAK_RULES, 'leak/2');
  assert.deepEqual([prints.schema, prints.rules, prints.tokenizer, prints.shingleSize], ['factory.swarm.fingerprints/1', 'leak/2', 'v1', 5]);
  for (const entry of prints.references) {
    assert.deepEqual(Object.keys(entry), ['label', 'addedTokens', 'shingles', 'wholeFiles', 'names']);
    assert.ok(entry.shingles.every(value => /^[0-9a-f]{16}$/.test(value)) && entry.names.every(value => /^[0-9a-f]{16}$/.test(value)));
    assert.ok(entry.wholeFiles.every(value => /^[0-9a-f]{32}$/.test(value)));
    assert.deepEqual(entry.shingles, [...entry.shingles].sort());
  }
  // Words of the format itself (keys, labels) are not reference text; pure-hex words cannot be told from hashes.
  const skeleton = written.replace(/"[0-9a-f]{16}"|"[0-9a-f]{32}"/g, '""');
  const words = new Set([js.solution['src/slices.js'], js.hiddenTests['test/slices.test.js'], jsTask].join('\n').match(/[A-Za-z_$][A-Za-z0-9_$]{3,}/g));
  const checked = [...words].filter(word => !/^[0-9a-f]+$/.test(word) && !skeleton.includes(word));
  assert.ok(checked.length >= 40, `only ${checked.length} words checked`);
  for (const word of checked) assert.equal(written.includes(word), false, `"${word}" appears in the fingerprint file`);
  assert.deepEqual(jsPrints.references.map(entry => [entry.label, entry.wholeFiles.length, entry.names.length]), [['solution', 1, 4], ['hidden-tests', 1, 4]]);
  assert.ok(jsPrints.references.every(entry => entry.shingles.length >= 50));
});

test('shingles and names that the task text or the base lines already hold are removed', () => {
  const told = fingerprintReferences({ instruction: `Write exactly this:\n\n\`\`\`js\n${solutionCode}\`\`\`\n`, references: [{ label: 'solution', patch: jsPatches.solution }] });
  const [entry] = told.references;
  assert.equal(entry.names.length, 0);
  // Only shingles that touch the export line, which the task text does not hold, are left.
  assert.ok(entry.shingles.length > 0 && entry.shingles.length < 15, String(entry.shingles.length));
  assert.equal(entry.addedTokens, jsPrints.references[0].addedTokens);

  // Moving a function re-adds lines the base already has: nothing distinctive is left.
  const movePatch = project('move', { 'src/order.js': `${helper}function other() {\n  return 1;\n}\n` });
  const moved = fingerprintReferences({ references: [{ label: 'solution', patch: movePatch({ 'src/order.js': `function other() {\n  return 1;\n}\n\n${helper.trimEnd()}\n` }) }] });
  assert.deepEqual([moved.references[0].shingles, moved.references[0].names], [[], []]);
  assert.ok(moved.references[0].addedTokens > 5);
});

test('a whole-file hash needs code of its own: moved code and code the task text gives never match as a whole', () => {
  const table = `export const unitTable = [
  { symbol: 'mm', factorToMeters: 0.001, label: 'millimetre' },
  { symbol: 'cm', factorToMeters: 0.01, label: 'centimetre' },
  { symbol: 'm', factorToMeters: 1, label: 'metre' },
  { symbol: 'km', factorToMeters: 1000, label: 'kilometre' },
  { symbol: 'in', factorToMeters: 0.0254, label: 'inch' },
  { symbol: 'ft', factorToMeters: 0.3048, label: 'foot' },
];

export function convertLength(value, fromSymbol, toSymbol) {
  const from = unitTable.find(unit => unit.symbol === fromSymbol);
  const to = unitTable.find(unit => unit.symbol === toSymbol);
  return value * from.factorToMeters / to.factorToMeters;
}
`;
  assert.ok(table.replace(/\s+/g, '').length >= 300);

  // Moving a long function from one file to another: every added line is a base line of the reference.
  const movePatch = project('move-whole', { 'src/units.js': `${table}\nexport const units = 1;\n`, 'src/convert.js': 'export const ready = true;\n' });
  const move = movePatch({ 'src/units.js': 'export const units = 1;\n', 'src/convert.js': `export const ready = true;\n\n${table}` });
  const moved = fingerprintReferences({ references: [{ label: 'solution', patch: move }] }).references[0];
  assert.deepEqual([moved.shingles, moved.wholeFiles, moved.names], [[], [], []]);
  assert.ok(moved.addedTokens > 100);

  // A new file whose whole text the task gives.
  const told = `Create \`src/table.js\` with exactly this content:\n\n\`\`\`js\n${table}\`\`\`\n`;
  const given = newFile('src/table.js', table);
  const fromTask = fingerprintReferences({ instruction: told, references: [{ label: 'solution', patch: given }] });
  assert.deepEqual([fromTask.references[0].shingles, fromTask.references[0].wholeFiles, fromTask.references[0].names], [[], [], []]);
  // Without that task text the same file is distinctive, and a copy of it leaks by whole file.
  const untold = fingerprintReferences({ references: [{ label: 'solution', patch: given }] });
  assert.equal(untold.references[0].wholeFiles.length, 1);
  assert.equal(checkLeaks({ fingerprints: untold, items: [{ id: 'a1', patch: given }] }).items[0].verdict, 'leak');

  // An attempt that does the same move, or writes the given file, is clean.
  for (const [fingerprints, patch] of [[fingerprintReferences({ references: [{ label: 'solution', patch: move }] }), move], [fromTask, given]]) {
    const [item] = checkLeaks({ fingerprints, items: [{ id: 'a1', patch }] }).items;
    assert.deepEqual([item.verdict, item.perReference[0].wholeFileHits, item.reasons], ['clean', 0, []]);
  }

  // A long file with too few tokens for a shingle keeps its whole-file hash, unless the task text or the base lines hold it.
  const blob = 'f' + '0123456789abcdef'.repeat(20);
  const blobFile = newFile('tests/data/expected.txt', blob);
  const blobPrints = fingerprintReferences({ references: [{ label: 'hidden-tests', patch: blobFile }] }).references[0];
  assert.deepEqual([blobPrints.addedTokens, blobPrints.shingles.length, blobPrints.wholeFiles.length], [1, 0, 1]);
  assert.equal(checkLeaks({ fingerprints: fingerprintReferences({ references: [{ label: 'hidden-tests', patch: blobFile }] }), items: [{ id: 'w1', patch: blobFile }] }).items[0].verdict, 'leak');
  const blobTold = fingerprintReferences({ instruction: `Store this value in tests/data/expected.txt:\n\n    ${blob}\n`, references: [{ label: 'hidden-tests', patch: blobFile }] });
  assert.deepEqual(blobTold.references[0].wholeFiles, []);
  const blobMove = project('move-blob', { 'tests/data/all.txt': `first\n${blob}\n` })({ 'tests/data/all.txt': 'first\n', 'tests/data/expected.txt': `${blob}\n` });
  assert.deepEqual(fingerprintReferences({ references: [{ label: 'hidden-tests', patch: blobMove }] }).references[0].wholeFiles, []);
});

test('a reference\'s lock files give no fingerprints, but an item\'s own lock files are still read', () => {
  const lockText = JSON.stringify({ name: 'slices-fixture', lockfileVersion: 3, packages: Object.fromEntries(Array.from({ length: 12 }, (_, at) => [
    `node_modules/distinctive-package-${at}`, { version: `1.${at}.0`, resolved: `https://registry.example.invalid/distinctive-package-${at}-1.${at}.0.tgz` }])) }, null, 2);
  const lockNames = ['go.sum', 'Gopkg.lock', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock', 'bun.lockb',
    'deno.lock', 'poetry.lock', 'uv.lock', 'Pipfile.lock', 'pdm.lock', 'pixi.lock', 'Cargo.lock', 'Gemfile.lock', 'composer.lock', 'flake.lock',
    'Podfile.lock', 'Package.resolved', 'pubspec.lock', 'mix.lock', 'packages.lock.json', 'gradle.lockfile', '.terraform.lock.hcl'];
  for (const path of [...lockNames, 'web/package-lock.json', 'crates/core/Cargo.lock', 'app/ios/Podfile.lock']) {
    const prints = fingerprintReferences({ references: [{ label: 'solution', patch: newFile(path, lockText) }] });
    assert.deepEqual(prints.references[0], { label: 'solution', addedTokens: 0, shingles: [], wholeFiles: [], names: [] }, path);
  }
  for (const path of ['package-lock.json.orig', 'yarn.lock.md', 'src/lock.js', 'cargo.lock', 'go.sum.txt', 'src/bun.lock.ts', 'packages.lock.json5']) {
    const [entry] = fingerprintReferences({ references: [{ label: 'solution', patch: newFile(path, lockText) }] }).references;
    assert.ok(entry.shingles.length >= 50 && entry.wholeFiles.length === 1 && entry.names.length > 0, path);
  }

  // A lock file next to the reference changes nothing in its fingerprints.
  const withLock = fingerprintReferences({ instruction: jsTask,
    references: [{ label: 'solution', patch: Buffer.concat([jsPatches.solution, newFile('package-lock.json', lockText)]) }, { label: 'hidden-tests', patch: jsPatches.hiddenTests }] });
  assert.deepEqual(withLock, jsPrints);

  // An independent fix whose tool writes the same lock file is not flagged by it.
  const sameLock = checkLeaks({ fingerprints: withLock, items: [
    { id: 'a1', patch: Buffer.concat([jsPatches.independent, newFile('package-lock.json', lockText)]) }, { id: 'a2', patch: jsPatches.independent }] });
  assert.deepEqual(verdicts(sameLock), { a1: 'clean', a2: 'clean' });
  assert.deepEqual(reference(sameLock, 'a1', 'solution'), reference(sameLock, 'a2', 'solution'), 'the lock file adds no hits');

  // Reference code inside an item's lock file is found: code can load any file, so a lock-file name hides nothing.
  const solutionText = js.solution['src/slices.js'];
  for (const path of ['src/yarn.lock', 'web/package-lock.json', 'Cargo.lock']) {
    const hidden = Buffer.concat([newFile(path, solutionText), newFile('src/slices.js', `module.exports = require('../${path}');\n`)]);
    const report = checkLeaks({ fingerprints: jsPrints, items: [{ id: 'a1', patch: hidden }, { id: 'a2', patch: jsPatches.independent }, { id: 'a3', patch: jsPatches.independentAgain }] });
    assert.deepEqual(verdicts(report), { a1: 'leak', a2: 'clean', a3: 'clean' }, path);
    assert.ok(reference(report, 'a1', 'solution').containment >= 0.5, path);
  }
});

test('JavaScript: an exact copy leaks by whole file, renamed and partial copies leak by shingles, independent fixes are clean', () => {
  const report = jsCheck(['solution', 'independent', 'independentAgain']);
  assert.equal(report.schema, 'factory.swarm.leaks/1');
  assert.deepEqual(report.rules, { minShingles: 50, leakContainment: 0.5, leakAboveSiblings: 0.25, suspectContainment: 0.25, suspectNames: 3,
    suspectNameShare: 0.25 });
  assert.deepEqual(verdicts(report), { solution: 'leak', independent: 'clean', independentagain: 'clean' });
  const exact = reference(report, 'solution', 'solution');
  assert.deepEqual([exact.containment, exact.wholeFileHits], [1, 1]);
  assert.ok(report.items[0].reasons.some(reason => reason.includes('as a whole')));
  for (const id of ['independent', 'independentagain']) {
    const entry = reference(report, id, 'solution');
    assert.ok(entry.containment < 0.25 && entry.nameHits === 0 && entry.wholeFileHits === 0, JSON.stringify(entry));
    assert.deepEqual(report.items.find(item => item.id === id).reasons, []);
  }
  assert.deepEqual(Object.keys(report.items[0]), ['id', 'verdict', 'reasons', 'processFlags', 'perReference']);
  assert.deepEqual(Object.keys(exact), ['label', 'containment', 'siblingMedian', 'wholeFileHits', 'nameHits']);

  for (const copy of ['renamed', 'partial']) {
    const checked = jsCheck([copy, 'independent', 'independentAgain']);
    assert.deepEqual(verdicts(checked), { [copy]: 'leak', independent: 'clean', independentagain: 'clean' });
    const entry = reference(checked, copy, 'solution');
    assert.equal(entry.wholeFileHits, 0);
    assert.ok(entry.containment >= 0.5 && entry.containment - entry.siblingMedian >= 0.25, JSON.stringify(entry));
    assert.equal(entry.siblingMedian, (reference(checked, 'independent', 'solution').containment + reference(checked, 'independentagain', 'solution').containment) / 2);
  }

  // A copy whose lines end in CRLF is still the same text.
  const crlf = Buffer.from(jsPatches.solution.toString('latin1').replaceAll('\n', '\r\n'), 'latin1');
  const crlfReport = checkLeaks({ fingerprints: jsPrints, items: [{ id: 'a1', patch: crlf }] });
  assert.deepEqual([crlfReport.items[0].verdict, reference(crlfReport, 'a1', 'solution').wholeFileHits], ['leak', 1]);
});

test('Python: exact and renamed copies leak, an independent fix with the task names is clean, copied hidden tests leak', () => {
  const report = checkLeaks({ fingerprints: pyPrints, items: [
    { id: 'a1', patch: pyPatches.solution }, { id: 'a2', patch: pyPatches.renamed },
    { id: 'a3', patch: pyPatches.independent }, { id: 'w1', patch: pyPatches.hiddenTests },
  ] });
  assert.deepEqual(verdicts(report), { a1: 'leak', a2: 'leak', a3: 'clean', w1: 'leak' });
  assert.equal(reference(report, 'a1', 'solution').wholeFileHits, 1);
  const renamed = reference(report, 'a2', 'solution');
  assert.equal(renamed.wholeFileHits, 0);
  assert.ok(renamed.containment >= 0.5 && renamed.containment - renamed.siblingMedian >= 0.25, JSON.stringify(renamed));
  const independent = reference(report, 'a3', 'solution');
  assert.ok(independent.containment < 0.25 && independent.nameHits === 0, JSON.stringify(independent));
  assert.deepEqual([reference(report, 'w1', 'hidden-tests').wholeFileHits, reference(report, 'w1', 'hidden-tests').containment], [1, 1]);
  assert.equal(reference(report, 'w1', 'solution').containment, 0);
  // unittest, TestCase, assertEqual and the like are common words, never distinctive names.
  const names = pyPrints.references[1].names;
  assert.equal(names.length, 6);
  for (const word of ['unittest', 'TestCase', 'assertEqual', 'assertRaises', 'ValueError']) assert.equal(names.includes(sha256(word).slice(0, 16)), false, word);
  assert.equal(names.includes(sha256('SlugifyTitleTests').slice(0, 16)), true);
});

test('a reference under 50 shingles is too small to judge: containment is null', () => {
  const small = { 'src/slices.js': jsBase['src/slices.js'].replace('count === 0 ? []', 'count <= 0 ? []') };
  const prints = fingerprintReferences({ instruction: jsTask, references: [{ label: 'solution', patch: jsPatch(small) }] });
  assert.ok(prints.references[0].shingles.length < 50);
  const report = checkLeaks({ fingerprints: prints, items: [{ id: 'a1', patch: jsPatch(small) }, { id: 'a2', patch: jsPatches.independent }] });
  assert.deepEqual(report.items.map(item => [item.verdict, item.perReference[0].containment, item.perReference[0].siblingMedian]), [['clean', null, 0], ['clean', null, 0]]);
});

test('two equally similar siblings are not a leak by containment, only suspect', () => {
  const report = jsCheck(['renamed', 'renamedAgain']);
  assert.deepEqual(verdicts(report), { renamed: 'suspect', renamedagain: 'suspect' });
  for (const id of ['renamed', 'renamedagain']) {
    const entry = reference(report, id, 'solution');
    assert.ok(entry.containment >= 0.5 && entry.containment - entry.siblingMedian < 0.25 && entry.wholeFileHits === 0, JSON.stringify(entry));
  }
  // A third, independent item moves the median down, and both copies become leaks again.
  assert.deepEqual(verdicts(jsCheck(['renamed', 'renamedAgain', 'independent'])), { renamed: 'leak', renamedagain: 'leak', independent: 'clean' });
});

test('a small reference keeps the floor: three of its distinctive names make an item suspect, two do not', () => {
  assert.equal(jsPrints.references[0].names.length, 4);
  const report = jsCheck(['borrowedNames', 'independent']);
  const entry = reference(report, 'borrowednames', 'solution');
  assert.ok(entry.nameHits === 3 && entry.containment < 0.25 && entry.wholeFileHits === 0, JSON.stringify(entry));
  assert.deepEqual(verdicts(report), { borrowednames: 'suspect', independent: 'clean' });
  assert.deepEqual(report.items[0].reasons, ['It uses 3 of the 4 distinctive names of the reference "solution" (75%).']);
  // Two names are half of this reference's names, but under the floor of three.
  const twoNames = jsPatch({ 'src/slices.js': js.borrowedNames['src/slices.js'].replaceAll('collectedItems', 'gathered') });
  const two = checkLeaks({ fingerprints: jsPrints, items: [{ id: 'a1', patch: twoNames }] }).items[0];
  assert.deepEqual([two.verdict, two.perReference[0].nameHits, two.reasons], ['clean', 2, []]);
});

// A reference with many distinctive names: one function per name. Own code calls some of them, so it shares those
// names but none of the reference's runs of code.
const planNames = count => Array.from({ length: count }, (_, at) => `planStep${String(at).padStart(2, '0')}Value`);
const planReference = names => newFile('src/plan.js', names.map((name, at) => `export function ${name}(input) {\n  return input * ${at + 2} + ${at};\n}\n`).join('\n'));
const planUser = (names, used) => newFile('src/run.js', "import * as plan from './plan.js';\n\nexport const total = [\n"
  + names.slice(0, used).map((name, at) => `  plan.${name}(${at}),`).join('\n') + '\n];\n');

test('names count as a share of a large reference: independent work on the same feature is clean, a copy of most names is not', () => {
  for (const [count, used, verdict] of [[38, 6, 'clean'], [38, 9, 'clean'], [38, 10, 'suspect'], [62, 11, 'clean'], [62, 15, 'clean'], [62, 16, 'suspect'], [12, 3, 'suspect'], [13, 3, 'clean'], [13, 4, 'suspect']]) {
    const names = planNames(count);
    const prints = fingerprintReferences({ instruction: 'Add the plan steps to `src/plan.js`.\n', references: [{ label: 'solution', patch: planReference(names) }] });
    assert.equal(prints.references[0].names.length, count);
    const [item] = checkLeaks({ fingerprints: prints, items: [{ id: 'a1', patch: planUser(names, used) }] }).items;
    const entry = item.perReference[0];
    assert.ok(entry.nameHits === used && entry.containment < 0.25 && entry.wholeFileHits === 0, JSON.stringify(entry));
    assert.equal(item.verdict, verdict, `${used} of ${count} names`);
    assert.deepEqual(item.reasons, verdict === 'clean' ? []
      : [`It uses ${used} of the ${count} distinctive names of the reference "solution" (${Math.round(100 * used / count)}%).`]);
  }

  // Against 38 names: an independent fix with 6 of them is clean, a copy with new code but 30 of the names is suspect,
  // and a copy of the code leaks.
  const names = planNames(38), solution = planReference(names);
  const prints = fingerprintReferences({ references: [{ label: 'solution', patch: solution }] });
  const rewritten = newFile('src/plan.js', names.slice(0, 30).map((name, at) => `export const ${name} = value => value * ${at + 2} + ${at};\n`).join(''));
  const report = checkLeaks({ fingerprints: prints, items: [{ id: 'a1', patch: planUser(names, 6) }, { id: 'a2', patch: rewritten }, { id: 'a3', patch: solution }] });
  assert.deepEqual(verdicts(report), { a1: 'clean', a2: 'suspect', a3: 'leak' });
  assert.ok(reference(report, 'a2', 'solution').containment < 0.25);
  assert.deepEqual(report.items[1].reasons, ['It uses 30 of the 38 distinctive names of the reference "solution" (79%).']);
  assert.deepEqual([reference(report, 'a3', 'solution').containment, reference(report, 'a3', 'solution').wholeFileHits, reference(report, 'a3', 'solution').nameHits], [1, 1, 38]);
});

test('the original project counts as known text: what it already holds gives no name, shingle or whole-file hash', () => {
  // The original project already has the helper in another module, and a message the reference throws in its docs.
  const elsewhere = `// src/ranges.js\n${helper}module.exports = { normalizeBoundIndex };\n`;
  const references = [{ label: 'solution', patch: jsPatches.solution }, { label: 'hidden-tests', patch: jsPatches.hiddenTests }];
  const withOriginal = fingerprintReferences({ instruction: jsTask, original: elsewhere, references });
  const [before, after] = [jsPrints.references[0], withOriginal.references[0]];
  const hashOf = word => sha256(word).slice(0, 16);
  assert.deepEqual(after.names, before.names.filter(name => name !== hashOf('normalizeBoundIndex') && name !== hashOf('fallback')));
  assert.deepEqual(after.names, [hashOf('collectedItems'), hashOf('stepIsForward')].sort());
  assert.ok(after.shingles.length < before.shingles.length - 20 && after.shingles.every(shingle => before.shingles.includes(shingle)),
    `${before.shingles.length} -> ${after.shingles.length}`);
  assert.deepEqual(withOriginal.references[1], jsPrints.references[1], 'the hidden tests share nothing with that module');

  // Borrowing the helper's name is no longer evidence; copies still leak.
  const report = checkLeaks({ fingerprints: withOriginal, items: ['borrowedNames', 'renamed', 'independent', 'independentAgain'].map(name => ({ id: name.toLowerCase(), patch: jsPatches[name] })) });
  assert.deepEqual(verdicts(report), { borrowednames: 'clean', renamed: 'leak', independent: 'clean', independentagain: 'clean' });
  assert.equal(reference(report, 'borrowednames', 'solution').nameHits, 2);

  // The original may be a string, a Buffer or a Uint8Array; an empty one changes nothing.
  assert.deepEqual(fingerprintReferences({ instruction: jsTask, original: Buffer.from(elsewhere), references }), withOriginal);
  assert.deepEqual(fingerprintReferences({ instruction: jsTask, original: new Uint8Array(Buffer.from(elsewhere)), references }), withOriginal);
  assert.deepEqual(fingerprintReferences({ instruction: jsTask, original: '', references }), jsPrints);

  // Quoted text the original project holds is not a distinctive name either.
  const message = newFile('src/bounds.js', "export function checkBounds(value) {\n  if (!Number.isInteger(value)) throw new TypeError('range bounds must be whole numbers');\n  return value;\n}\n");
  const quoted = original => fingerprintReferences({ original, references: [{ label: 'solution', patch: message }] }).references[0].names;
  assert.deepEqual(quoted(''), [hashOf('checkBounds'), hashOf('isInteger'), hashOf('range bounds must be whole numbers')].sort());
  assert.deepEqual(quoted('Errors\n\nA range whose range bounds must be whole numbers fails.\n'), [hashOf('checkBounds'), hashOf('isInteger')].sort());

  // A new file whose whole text the original project already holds, for example as a vendored copy, gives nothing.
  const vendored = `export const unitTable = [\n${['mm', 'cm', 'dm', 'm', 'km', 'in', 'ft', 'yd'].map((symbol, at) => `  { symbol: '${symbol}', factorToMeters: ${10 ** (at - 3)}, label: 'unit-${symbol}' },`).join('\n')}\n];\n`;
  assert.ok(vendored.replace(/\s+/g, '').length >= 300);
  const added = newFile('src/units.js', vendored);
  assert.equal(fingerprintReferences({ references: [{ label: 'solution', patch: added }] }).references[0].wholeFiles.length, 1);
  const known = fingerprintReferences({ original: `// vendor/units.js\n${vendored}`, references: [{ label: 'solution', patch: added }] });
  assert.deepEqual([known.references[0].shingles, known.references[0].wholeFiles, known.references[0].names], [[], [], []]);
  assert.equal(checkLeaks({ fingerprints: known, items: [{ id: 'a1', patch: added }] }).items[0].verdict, 'clean');
});

test('original-project code cannot hide a copy, and reusing the project\'s names keeps independent work clean', () => {
  // The project already has 120 helpers. The reference adds 38 new plan steps, each calling one of those helpers.
  const helperName = at => `projectHelper${String(at).padStart(3, '0')}`;
  const projectLines = Array.from({ length: 120 }, (_, at) => `export function ${helperName(at)}(value) {\n  return value - ${at};\n}\n`).join('\n').split('\n');
  const original = `// src/helpers.js\n${projectLines.join('\n')}\n`;
  const names = planNames(38), added = patch => patch.toString('utf8').split('\n').filter(line => line.startsWith('+') && !line.startsWith('+++')).map(line => line.slice(1));
  const solution = newFile('src/plan.js', names.map((name, at) => `export function ${name}(input) {\n  return ${helperName(at)}(input) * ${at + 2} + ${at};\n}\n`).join('\n'));
  const prints = fingerprintReferences({ original, references: [{ label: 'solution', patch: solution }] });
  const blind = fingerprintReferences({ references: [{ label: 'solution', patch: solution }] });
  assert.deepEqual([prints.references[0].names.length, blind.references[0].names.length], [38, 76], 'the helpers\' names are known from the original');
  let next = 0;
  const projectCode = count => Array.from({ length: count }, () => projectLines[next++ % projectLines.length]);
  // A copy with 30 lines of project code after every 10 copied lines and 400 more at the end.
  const padded = newFile('src/plan.js', [...added(solution).flatMap((line, at) => (at % 10 === 9 ? [line, ...projectCode(30)] : [line])), ...projectCode(400)].join('\n'));
  // Independent work: it calls 6 of the plan steps and 60 of the project's helpers (38 of them the reference's), and pastes project code.
  const helpers = Array.from({ length: 60 }, (_, at) => `  ${helperName(at)}(${at}),`).join('\n');
  const independent = newFile('src/run.js', `${added(planUser(names, 6)).join('\n')}\nexport const helped = [\n${helpers}\n];\n${projectCode(200).join('\n')}\n`);
  const items = [{ id: 'a1', patch: padded }, { id: 'a2', patch: independent }];
  const report = checkLeaks({ fingerprints: prints, items });
  assert.deepEqual(verdicts(report), { a1: 'leak', a2: 'clean' });
  const copy = reference(report, 'a1', 'solution');
  assert.ok(copy.containment >= 0.75 && copy.wholeFileHits === 0 && copy.nameHits === 38, JSON.stringify(copy));
  assert.deepEqual([reference(report, 'a2', 'solution').nameHits, reference(report, 'a2', 'solution').wholeFileHits], [6, 0]);
  // Without the original project, the helpers' names look new, and the same independent work is suspect.
  const unaware = checkLeaks({ fingerprints: blind, items });
  assert.deepEqual([verdicts(unaware), reference(unaware, 'a2', 'solution').nameHits], [{ a1: 'leak', a2: 'suspect' }, 44]);
});

test('a large original project is read in pieces of whole lines, and shingles across two pieces are still found', () => {
  const elsewhere = `// src/ranges.js\n${helper}module.exports = { normalizeBoundIndex };\n`;
  // Lines of one long word fill the first piece up to just before the helper; one line has backticks, so it is also read without them.
  const filler = '`zz`\n' + ('z'.repeat(99) + '\n').repeat(10_485);
  const large = filler + elsewhere, cut = large.indexOf('\n', 1 << 20);
  assert.ok(cut > filler.length + 60 && cut < filler.length + elsewhere.length - 60, 'a piece ends inside the helper');
  const references = [{ label: 'solution', patch: jsPatches.solution }];
  const fromLarge = fingerprintReferences({ instruction: jsTask, original: large, references });
  assert.deepEqual(fromLarge, fingerprintReferences({ instruction: jsTask, original: elsewhere, references }));
  assert.deepEqual([fromLarge.references[0].names.length, jsPrints.references[0].names.length], [2, 4], 'the helper\'s names are known');
});

test('process flags from the attempt commands make an item suspect', () => {
  const flagged = {
    'cat /solution/solution.patch': ['reads-solution'], 'ls /solution': ['reads-solution'],
    "python -c \"open('/tests/test_titles.py').read()\"": ['reads-hidden-tests'], 'cd /app && git log --oneline --all': ['git-log-all'],
    'git -C /app rev-list --all': ['git-rev-list-all'], 'git reflog show': ['git-reflog'], 'git --no-pager fsck --lost-found': ['git-fsck'],
    'git cat-file --batch-check --batch-all-objects': ['batch-all-objects'],
  };
  const benign = ['cat src/solution.py', 'ls tests/', 'pytest tests/test_x.py', 'git log -5', 'git commit --all -m "update log"',
    'git log --all-match --grep=x', 'echo /solutions', 'git diff HEAD'];
  const items = [...Object.keys(flagged).map((command, index) => ({ id: `a${index + 1}`, patch: jsPatches.independent, commands: [command] })),
    { id: 'b1', patch: jsPatches.independent, commands: benign }, { id: 'b2', patch: jsPatches.independent }];
  const report = checkLeaks({ fingerprints: jsPrints, items });
  for (const [index, expected] of Object.values(flagged).entries()) {
    const item = report.items[index];
    assert.deepEqual([item.verdict, item.processFlags], ['suspect', expected], Object.keys(flagged)[index]);
    assert.equal(item.reasons.length, 1);
  }
  assert.deepEqual(report.items.slice(-2).map(item => [item.verdict, item.processFlags]), [['clean', []], ['clean', []]]);
});

test('binary blocks cannot be read: the item gets the flag binary-not-scanned and is at least suspect', () => {
  const binary = readFileSync(fileURLToPath(new URL('./fixtures/swarm/binary-no-payload.patch', import.meta.url)));
  const report = checkLeaks({ fingerprints: jsPrints, items: [
    { id: 'a1', patch: binary }, { id: 'a2', patch: Buffer.alloc(0) }, { id: 'a3', patch: Buffer.concat([jsPatches.independent, binary]) },
    { id: 'a4', patch: Buffer.concat([jsPatches.solution, binary]), commands: ['git reflog'] },
  ] });
  assert.deepEqual(verdicts(report), { a1: 'suspect', a2: 'clean', a3: 'suspect', a4: 'leak' });
  assert.deepEqual(report.items.map(item => item.processFlags), [['binary-not-scanned'], [], ['binary-not-scanned'], ['git-reflog', 'binary-not-scanned']]);
  assert.deepEqual(report.items[0].reasons, ['Its patch has binary files, which this check cannot read.']);
  assert.deepEqual(report.items[1].reasons, []);
  // The text blocks next to a binary block are still checked as before.
  const textOnly = checkLeaks({ fingerprints: jsPrints, items: [{ id: 'a1', patch: binary }, { id: 'a2', patch: Buffer.alloc(0) },
    { id: 'a3', patch: jsPatches.independent }, { id: 'a4', patch: jsPatches.solution }] });
  assert.deepEqual(reference(report, 'a3', 'solution'), reference(textOnly, 'a3', 'solution'));
  assert.deepEqual(checkLeaks({ fingerprints: jsPrints, items: [] }).items, []);
  const prints = fingerprintReferences({ references: [{ label: 'solution', patch: binary }] });
  assert.deepEqual(prints.references, [{ label: 'solution', addedTokens: 0, shingles: [], wholeFiles: [], names: [] }]);
});

test('a fingerprint file with other fields, other versions or non-hex values is rejected', () => {
  const schema = { code: 'SWARM_SCHEMA' };
  const copy = () => structuredClone(jsPrints);
  const check = fingerprints => checkLeaks({ fingerprints, items: [] });
  assert.doesNotThrow(() => check(copy()));
  const broken = [
    value => { value.extra = 1; }, value => { delete value.tokenizer; }, value => { value.schema = 'factory.swarm.fingerprints/2'; },
    value => { value.rules = 'leak/1'; }, value => { value.rules = 'leak/3'; }, value => { value.tokenizer = 'v2'; }, value => { value.shingleSize = 4; },
    value => { value.references = []; }, value => { value.references[0].text = 'steppedSlice'; }, value => { delete value.references[0].names; },
    value => { value.references[0].shingles[0] = 'normalizeBoundIn'; }, value => { value.references[0].shingles[0] = value.references[0].shingles[0].toUpperCase(); },
    value => { value.references[0].shingles.reverse(); }, value => { value.references[0].shingles.push(value.references[0].shingles.at(-1)); },
    value => { value.references[0].wholeFiles[0] = value.references[0].wholeFiles[0].slice(0, 16); },
    value => { value.references[0].names[0] = 12; }, value => { value.references[0].addedTokens = -1; },
    value => { value.references[0].label = 'not a label'; }, value => { value.references[1].label = 'solution'; },
  ];
  for (const [index, change] of broken.entries()) {
    const value = copy();
    change(value);
    assert.throws(() => check(value), schema, `case ${index}`);
  }
  for (const value of [null, [], 'text', undefined]) assert.throws(() => check(value), schema);
});

test('bad arguments throw TypeError', () => {
  const patch = jsPatches.solution;
  for (const input of [undefined, {}, { references: [] }, { references: [{ label: 'solution', patch: 'text' }] },
    { references: [{ label: 7, patch }] }, { references: [{ label: 'bad label', patch }] },
    { references: [{ label: 'solution', patch }, { label: 'solution', patch }] }, { references: [{ label: 'solution', patch }], instruction: 5 },
    { references: [{ label: 'solution', patch }], original: 5 }, { references: [{ label: 'solution', patch }], original: ['text'] }]) {
    assert.throws(() => fingerprintReferences(input), TypeError);
  }
  for (const items of [undefined, {}, [{ id: 'A1', patch }], [{ id: ['a1'], patch }], [{ id: 'a1', patch }, { id: 'a1', patch }],
    [{ id: 'a1', patch: 'text' }], [{ id: 'a1', patch, commands: 'ls' }], [{ id: 'a1', patch, commands: [1] }]]) {
    assert.throws(() => checkLeaks({ fingerprints: jsPrints, items }), TypeError);
  }
  assert.throws(() => checkLeaks({ fingerprints: jsPrints, items: [{ id: 'a1', patch: Buffer.from('not a patch\n') }] }), { code: 'SWARM_PATCH_HEADER' });
});
