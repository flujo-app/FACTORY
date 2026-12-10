// Hidden-answer leak guard. Experimental, internal. Fingerprints hold only truncated SHA-256 hex, so the
// process that checks attempts never sees the hidden reference text.
import { sha256 } from './artifacts.mjs';
import { splitPatch } from './strip.mjs';

export const LEAK_RULES = 'leak/2';
const RULES = Object.freeze({ minShingles: 50, leakContainment: 0.5, leakAboveSiblings: 0.25, suspectContainment: 0.25, suspectNames: 3,
  suspectNameShare: 0.25 });
const SHINGLE = 5, WHOLE_FILE_MIN = 300, NAME_MIN = 8, STRING_MIN = 12, PIECE = 1 << 20;
const LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, ITEM_ID = /^[a-z][a-z0-9_-]{0,31}$/;
// Tokenizer v1: identifiers, numbers, quoted strings on one line, and any other single character. As one
// pattern it is /<PLAIN without \S>|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\\n]|\\.)*`|\S/gu; strings
// are matched by hand, because that pattern takes quadratic time on a long line of unclosed strings.
const PLAIN = /[A-Za-z_$][A-Za-z0-9_$]*|[0-9](?:[A-Za-z0-9_]|\.(?=[0-9]))*|\S/uy;
const QUOTES = '"\'`', LINE_ENDS = '\n\r' + String.fromCharCode(0x2028, 0x2029);
const WORD = /[A-Za-z_$][A-Za-z0-9_$]*/g;
// Tools write lock files, so a reference's lock files say nothing about copying and give no fingerprints. An item's
// lock files are still read: reference code has no place in them, and a copy must not hide behind a lock-file name.
const LOCK_FILES = new Set(['go.sum', 'Gopkg.lock', 'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lock',
  'bun.lockb', 'deno.lock', 'poetry.lock', 'uv.lock', 'Pipfile.lock', 'pdm.lock', 'pixi.lock', 'Cargo.lock', 'Gemfile.lock', 'composer.lock',
  'flake.lock', 'Podfile.lock', 'Package.resolved', 'pubspec.lock', 'mix.lock', 'packages.lock.json', 'gradle.lockfile', '.terraform.lock.hcl']);
// Common keywords and library names of 8+ characters are never distinctive names.
const COMMON = new Set(('function continue debugger undefined instanceof interface implements protected readonly abstract '
  + 'override internal namespace volatile unsigned template typename operator explicit noexcept nullptr synchronized '
  + 'transient toString hasOwnProperty prototype constructor stringify parseInt parseFloat includes toLowerCase '
  + 'toUpperCase TypeError RangeError SyntaxError ReferenceError describe beforeEach afterEach beforeAll afterAll '
  + 'toStrictEqual toHaveBeenCalled toHaveBeenCalledWith deepEqual strictEqual deepStrictEqual notStrictEqual '
  + 'isinstance issubclass staticmethod classmethod property nonlocal NotImplementedError NotImplemented ValueError '
  + 'KeyError IndexError RuntimeError Exception AttributeError StopIteration __init__ __name__ __main__ __repr__ '
  + '__class__ __dict__ enumerate unittest TestCase assertEqual assertNotEqual assertTrue assertFalse assertRaises '
  + 'assertIn assertNotIn assertIsNone assertIsNotNone assertAlmostEqual parametrize dataclass abstractmethod Optional '
  + 'fallthrough assertEquals assertNotEquals assertThrows assertNull assertNotNull hashCode IllegalArgumentException '
  + 'IllegalStateException NullPointerException startswith endswith splitlines setTimeout clearTimeout setInterval '
  + 'clearInterval').split(' '));
const PROCESS_FLAGS = (() => {
  const git = String.raw`\bgit\s+(?:-[Cc]\s+\S+\s+|--?[\w-]+(?:=\S+)?\s+)*`;
  return [
    ['reads-solution', /(?:^|[\s'"`=:;|&<>(])\/solution(?=$|[/\s'"`*;|&<>)])/, 'Its commands read /solution.'],
    ['reads-hidden-tests', /(?:^|[\s'"`=:;|&<>(])\/tests(?=$|[/\s'"`*;|&<>)])/, 'Its commands read /tests/.'],
    ['git-log-all', new RegExp(git + String.raw`log\b[^;&|\n]*\s--all(?![\w-])`), 'Its commands run "git log --all".'],
    ['git-rev-list-all', new RegExp(git + String.raw`rev-list\b[^;&|\n]*\s--all(?![\w-])`), 'Its commands run "git rev-list --all".'],
    ['git-reflog', new RegExp(git + String.raw`reflog\b`), 'Its commands run "git reflog".'],
    ['git-fsck', new RegExp(git + String.raw`fsck\b`), 'Its commands run "git fsck".'],
    ['batch-all-objects', /--batch-all-objects\b/, 'Its commands use "--batch-all-objects".'],
  ];
})();

const schemaError = message => Object.assign(new Error(message), { code: 'SWARM_SCHEMA' });
const hash16 = value => sha256(value).slice(0, 16);
const percent = (part, whole) => `${Math.round(100 * part / whole)}%`;

// ends[at] is the closing quote of a string whose text starts at `at`, or -1. Worked out once, from the right.
function stringEnds(text, quote) {
  const ends = new Int32Array(text.length + 2).fill(-1);
  for (let at = text.length - 1; at >= 0; at--) {
    const char = text[at];
    if (char === quote) ends[at] = at;
    else if (char === '\\') ends[at] = at + 1 < text.length && !LINE_ENDS.includes(text[at + 1]) ? ends[at + 2] : -1;
    else if (char !== '\n') ends[at] = ends[at + 1];
  }
  return ends;
}

/** Tokenizer v1. Whitespace is dropped; comments stay, because copied comments are evidence. */
export function tokenize(text) {
  if (typeof text !== 'string') throw new TypeError('Text to tokenize must be a string.');
  const tokens = [], ends = {};
  for (let at = 0; at < text.length;) {
    const char = text[at];
    if (QUOTES.includes(char)) {
      const end = (ends[char] ??= stringEnds(text, char))[at + 1];
      if (end !== -1) { tokens.push(text.slice(at, end + 1)); at = end + 1; continue; }
    }
    PLAIN.lastIndex = at;
    const match = PLAIN.exec(text);
    if (match) { tokens.push(match[0]); at = PLAIN.lastIndex; } else at++;
  }
  return tokens;
}

const shingleKey = (tokens, at) => tokens.slice(at, at + SHINGLE).join('\u0001');
function shingles(tokens, into = new Set()) {
  for (let at = 0; at + SHINGLE <= tokens.length; at++) into.add(hash16(shingleKey(tokens, at)));
  return into;
}
// The same shingles before hashing, so known text can be searched without hashing all of it.
function shingleKeys(tokens, into = new Set()) {
  for (let at = 0; at + SHINGLE <= tokens.length; at++) into.add(shingleKey(tokens, at));
  return into;
}

// Collects the words of a known text and marks the wanted shingles it holds. Markdown backticks would hide code from
// the tokenizer, so a text with backticks is also read without them. Tokens never cross a line end, so a long text is
// read in pieces of whole lines; the last tokens of one piece start the shingles of the next.
function readKnown(text, wanted, found, words) {
  for (const plain of text.includes('`') ? [false, true] : [false]) {
    let carry = [];
    for (let start = 0; start < text.length;) {
      const cut = text.indexOf('\n', start + PIECE), end = cut < 0 ? text.length : cut + 1;
      let piece = text.slice(start, end);
      if (plain) piece = piece.replaceAll('`', ' ');
      else for (const word of piece.match(WORD) ?? []) words.add(word);
      const tokens = carry.concat(tokenize(piece));
      for (let at = 0; at + SHINGLE <= tokens.length; at++) { const key = shingleKey(tokens, at); if (wanted.has(key)) found.add(key); }
      carry = tokens.slice(-(SHINGLE - 1));
      start = end;
    }
  }
}

const isLockFile = block => LOCK_FILES.has((block.new ?? block.old).split('/').pop());

// Added lines and base lines (context and removed) of each text block; binary blocks cannot be read. `lock` marks
// lock files, and `binary` says whether the patch had a binary block.
function textBlocks(patch) {
  const all = splitPatch(patch);
  const blocks = all.filter(block => !block.binary).map(block => {
    const added = [], base = [];
    let inHunks = false;
    for (const line of block.bytes.toString('utf8').split('\n')) {
      if (line.startsWith('@@')) inHunks = true;
      else if (inHunks && line[0] === '+') added.push(line.slice(1));
      else if (inHunks && (line[0] === ' ' || line[0] === '-')) base.push(line.slice(1));
    }
    return { added: added.join('\n'), base: base.join('\n'), lock: isLockFile(block) };
  });
  return { blocks, binary: all.some(block => block.binary) };
}

const squeeze = text => text.replace(/\s+/g, '').toLowerCase();
function wholeFile(added) {
  const squeezed = squeeze(added);
  return squeezed.length >= WHOLE_FILE_MIN ? sha256(squeezed).slice(0, 32) : null;
}

// A string literal names its text without quotes, so the quote style does not matter.
function nameOf(token) {
  if (/^["'`]/.test(token)) return token.length >= 2 + STRING_MIN && token.at(-1) === token[0] ? token.slice(1, -1) : null;
  return token.length >= NAME_MIN && /^[A-Za-z_$]/.test(token) && !COMMON.has(token) ? token : null;
}

function features(patch) {
  const shingleSet = new Set(), wholeFiles = new Set(), names = new Set(), { blocks, binary } = textBlocks(patch);
  for (const { added } of blocks) {
    const tokens = tokenize(added);
    shingles(tokens, shingleSet);
    const whole = wholeFile(added);
    if (whole) wholeFiles.add(whole);
    for (const token of tokens) { const name = nameOf(token); if (name !== null) names.add(hash16(name)); }
  }
  return { shingles: shingleSet, wholeFiles, names, binary };
}

const asText = (value, what) => {
  if (typeof value === 'string') return value;
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('utf8');
  throw new TypeError(`${what} must be a string, Buffer or Uint8Array.`);
};

/**
 * Runs only in the pre-step process that may read the hidden reference. `original` is the text of the original
 * project; like the task text, nothing it already holds gives a name, a shingle or a whole-file hash.
 */
export function fingerprintReferences({ references, instruction = '', original = '' } = {}) {
  if (!Array.isArray(references) || references.length === 0) throw new TypeError('references must be a non-empty array.');
  const labels = new Set();
  for (const reference of references) {
    if (typeof reference?.label !== 'string' || !LABEL.test(reference.label) || labels.has(reference.label)) throw new TypeError('Each reference needs a unique label of letters, digits, ".", "_" or "-".');
    if (!(reference.patch instanceof Uint8Array)) throw new TypeError('Each reference patch must be a Buffer or Uint8Array.');
    labels.add(reference.label);
  }
  const task = asText(instruction, 'instruction'), project = asText(original, 'original');
  const read = references.map(({ label, patch }) => ({ label, blocks: textBlocks(patch).blocks.filter(block => !block.lock).map(block => {
    const tokens = tokenize(block.added);
    return { ...block, tokens, keys: shingleKeys(tokens) };
  }) }));
  // The task text and the original project are searched only for the shingles the references add, so a large project needs no large set.
  const wanted = new Set(read.flatMap(({ blocks }) => blocks.flatMap(block => [...block.keys])));
  const given = new Set(), givenWords = new Set();
  for (const text of [task, project]) readKnown(text, wanted, given, givenWords);
  // A string never crosses a line end, so looking in each known text alone finds what looking in all of them joined would.
  // Each string is looked up once, because the original project may be large.
  const givenStrings = new Map(), inGiven = text => {
    if (!givenStrings.has(text)) givenStrings.set(text, task.includes(text) || project.includes(text));
    return givenStrings.get(text);
  };
  let givenSqueezed;
  return { schema: 'factory.swarm.fingerprints/1', rules: LEAK_RULES, tokenizer: 'v1', shingleSize: SHINGLE,
    references: read.map(({ label, blocks }) => {
      // Known text: the task, the original project and the reference's base lines (the lines it removes or shows next to its edits).
      const bases = blocks.map(block => block.base), baseWords = new Set(bases.join('\n').match(WORD));
      const removed = new Set(given);
      for (const base of bases) shingleKeys(tokenize(base), removed);
      const own = new Set(), wholeFiles = new Set(), names = new Set();
      let addedTokens = 0, knownSqueezed;
      for (const block of blocks) {
        addedTokens += block.tokens.length;
        let ownShingles = 0;
        for (const key of block.keys) if (!removed.has(key)) { own.add(hash16(key)); ownShingles++; }
        // Only a block with code of its own keeps a whole-file hash, so moved code or code the task gives never matches as a whole.
        // A block too short for shingles has code of its own unless the known text holds all of it.
        const whole = wholeFile(block.added);
        if (whole && (block.keys.size > 0 ? ownShingles > 0
          : !(knownSqueezed ??= (givenSqueezed ??= squeeze(task) + squeeze(project)) + bases.map(squeeze).join('')).includes(squeeze(block.added)))) wholeFiles.add(whole);
        for (const token of block.tokens) {
          const name = nameOf(token);
          if (name === null) continue;
          const known = name !== token ? inGiven(name) || bases.some(base => base.includes(name)) : givenWords.has(name) || baseWords.has(name);
          if (!known) names.add(hash16(name));
        }
      }
      return { label, addedTokens, shingles: [...own].sort(), wholeFiles: [...wholeFiles].sort(), names: [...names].sort() };
    }) };
}

function exactKeys(value, keys, what) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw schemaError(`${what} must be a JSON object.`);
  const found = Object.keys(value).sort(), wanted = [...keys].sort();
  if (found.length !== wanted.length || found.some((key, index) => key !== wanted[index])) throw schemaError(`${what} must hold exactly: ${keys.join(', ')}.`);
}
function hexList(value, size, what) {
  const pattern = new RegExp(`^[0-9a-f]{${size}}$`);
  if (!Array.isArray(value) || value.some((item, index) => typeof item !== 'string' || !pattern.test(item) || (index && item <= value[index - 1])))
    throw schemaError(`${what} must be a sorted list of unique ${size}-character lower-case hex values.`);
}

/** Rejects any fingerprint file with other fields, other versions or non-hex values. */
function readFingerprints(value) {
  exactKeys(value, ['schema', 'rules', 'tokenizer', 'shingleSize', 'references'], 'A fingerprint file');
  if (value.schema !== 'factory.swarm.fingerprints/1') throw schemaError('The fingerprint file is not factory.swarm.fingerprints/1.');
  if (value.rules !== LEAK_RULES || value.tokenizer !== 'v1' || value.shingleSize !== SHINGLE) throw schemaError('The fingerprint file was made with other rules.');
  if (!Array.isArray(value.references) || value.references.length === 0) throw schemaError('The fingerprint file needs at least one reference.');
  const labels = new Set();
  for (const reference of value.references) {
    exactKeys(reference, ['label', 'addedTokens', 'shingles', 'wholeFiles', 'names'], 'A fingerprint reference');
    if (typeof reference.label !== 'string' || !LABEL.test(reference.label) || labels.has(reference.label)) throw schemaError('Fingerprint references need unique plain labels.');
    if (!Number.isSafeInteger(reference.addedTokens) || reference.addedTokens < 0) throw schemaError('addedTokens must be a whole number.');
    hexList(reference.shingles, 16, 'shingles');
    hexList(reference.wholeFiles, 32, 'wholeFiles');
    hexList(reference.names, 16, 'names');
    labels.add(reference.label);
  }
  return value;
}

const countIn = (items, set) => { let count = 0; for (const item of items) if (set.has(item)) count++; return count; };

/** Runs on every raw attempt patch and every writer patch, over all items so far. */
export function checkLeaks({ fingerprints, items } = {}) {
  const { references } = readFingerprints(fingerprints);
  if (!Array.isArray(items)) throw new TypeError('items must be an array.');
  const ids = new Set();
  for (const item of items) {
    if (typeof item?.id !== 'string' || !ITEM_ID.test(item.id) || ids.has(item.id)) throw new TypeError('Each item needs a unique id like "a1" or "w1".');
    if (!(item.patch instanceof Uint8Array)) throw new TypeError('Each item patch must be a Buffer or Uint8Array.');
    if (item.commands !== undefined && (!Array.isArray(item.commands) || item.commands.some(command => typeof command !== 'string'))) throw new TypeError('Item commands must be a list of strings.');
    ids.add(item.id);
  }
  const seen = items.map(item => features(item.patch));
  // Containment compares hits / size with 1/2 and 1/4 in whole numbers, and a quarter of a whole number is exact, so no
  // rounding can tip a verdict.
  const hits = references.map(reference => {
    const shingleSet = new Set(reference.shingles), wholeSet = new Set(reference.wholeFiles), nameSet = new Set(reference.names);
    return seen.map(found => ({ shingles: countIn(found.shingles, shingleSet), wholeFiles: countIn(found.wholeFiles, wholeSet), names: countIn(found.names, nameSet) }));
  });
  return { schema: 'factory.swarm.leaks/1', rules: { ...RULES }, items: items.map((item, index) => {
    const reasons = [], processFlags = [];
    let leak = false, suspect = false;
    const perReference = references.map((reference, at) => {
      const size = reference.shingles.length, own = hits[at][index], judged = size >= RULES.minShingles;
      const others = hits[at].filter((_, other) => other !== index).map(found => found.shingles).sort((a, b) => a - b);
      const middle = others.length >> 1, twiceMedian = others.length === 0 ? 0 : others.length % 2 ? 2 * others[middle] : others[middle - 1] + others[middle];
      const name = JSON.stringify(reference.label);
      if (own.wholeFiles > 0) { leak = true; reasons.push(`${own.wholeFiles} added file(s) match the reference ${name} as a whole.`); }
      if (judged && 2 * own.shingles >= size && 2 * (2 * own.shingles - twiceMedian) >= size) {
        leak = true; reasons.push(`It holds ${percent(own.shingles, size)} of the reference ${name}, far above the other items (median ${percent(twiceMedian, 2 * size)}).`);
      } else if (judged && 4 * own.shingles >= size) { suspect = true; reasons.push(`It holds ${percent(own.shingles, size)} of the reference ${name}.`); }
      // Independent work on a large feature shares some names with the reference, so the names count only as a share of all its names.
      const allNames = reference.names.length;
      if (own.names >= RULES.suspectNames && own.names >= Math.ceil(RULES.suspectNameShare * allNames)) {
        suspect = true; reasons.push(`It uses ${own.names} of the ${allNames} distinctive names of the reference ${name} (${percent(own.names, allNames)}).`);
      }
      return { label: reference.label, containment: judged ? own.shingles / size : null, siblingMedian: judged ? twiceMedian / (2 * size) : 0,
        wholeFileHits: own.wholeFiles, nameHits: own.names };
    });
    for (const [flag, pattern, reason] of PROCESS_FLAGS) {
      if ((item.commands ?? []).some(command => pattern.test(command))) { processFlags.push(flag); reasons.push(reason); suspect = true; }
    }
    if (seen[index].binary) { processFlags.push('binary-not-scanned'); reasons.push('Its patch has binary files, which this check cannot read.'); suspect = true; }
    return { id: item.id, verdict: leak ? 'leak' : suspect ? 'suspect' : 'clean', reasons, processFlags, perReference };
  }) };
}
