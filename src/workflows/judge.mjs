import { splitPatch } from './strip.mjs';

// The pairwise judge: builds a neutral prompt for two changes to the same task and turns the model's answer
// probabilities into the picker's votes. Every function here is pure; the caller sends the prompt to the model.
// The prompt holds only the task text and the two changes: no attempt ids, strategy names, claims or test results.

export const JUDGE_RULES = 'judge/1';
export const JUDGE_MAX_PATCH_CHARS = 120000;
export const JUDGE_MIN_MASS = 0.5;

const MAX_TASK_CHARS = 1024 * 1024, MAX_PATCH_CHARS_LIMIT = 64 * 1024 * 1024, MAX_TOP_LOGPROBS = 1000;
const ID = /^[a-z][a-z0-9_-]{0,31}$/;   // the picker's attempt ids
const CUT_SLACK = 1000;   // a cut goes back to a line end only when that line end is this close to the cap

export const JUDGE_SYSTEM = 'You compare two proposed changes to the same code project. You see a task and two changes, '
  + 'Change A and Change B, each written as a git diff. The order in which the changes are shown means nothing. '
  + 'Decide which change more likely does the task correctly and passes the project\'s tests. '
  + 'Answer with exactly one letter: A or B.';
export const JUDGE_QUESTION = 'Which change more likely does the task correctly and passes the project\'s tests? '
  + 'Answer with one letter, A or B.';

const fail = (code, message) => Object.assign(new Error(message), { code });
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function fields(value, what, required, optional = []) {
  if (!isObject(value)) throw new TypeError(`${what} must be an object.`);
  for (const key of Object.keys(value)) if (!required.includes(key) && !optional.includes(key)) throw fail('SWARM_SCHEMA', `${what} has an unknown field "${key}".`);
  for (const key of required) if (value[key] === undefined) throw fail('SWARM_SCHEMA', `${what} needs "${key}".`);
  return value;
}

// A binary block becomes one line; text blocks stay as they are. The patch must be a git patch (or empty).
function renderBlocks(patch) {
  const blocks = splitPatch(Buffer.from(patch, 'utf8'));
  if (!blocks.length) return '[This change is empty.]\n';
  return blocks.map(block => {
    if (!block.binary) {
      const text = block.bytes.toString('utf8');
      return text.endsWith('\n') ? text : text + '\n';
    }
    const path = block.old !== null && block.new !== null && block.old !== block.new ? `${block.old} -> ${block.new}` : block.new ?? block.old;
    return `[Binary file ${path} (${block.status}): its contents are not shown.]\n`;
  }).join('');
}

// A text longer than the cap is cut at the last line end within the cap, or at the cap itself when that line end
// lies more than CUT_SLACK characters back (a very long line), and a marked note says how much is left out.
function cut(text, max) {
  if (text.length <= max) return text;
  const lineEnd = text.lastIndexOf('\n', max - 1), atLine = lineEnd !== -1 && max - (lineEnd + 1) <= CUT_SLACK;
  let at = atLine ? lineEnd + 1 : max;
  const code = text.charCodeAt(at - 1);
  if (!atLine && code >= 0xd800 && code <= 0xdbff) at -= 1;   // never split a surrogate pair
  const rest = text.slice(at), lines = rest.split('\n').length - (rest.endsWith('\n') ? 1 : 0);
  return (atLine ? text.slice(0, at) : text.slice(0, at) + '\n')
    + `[The change is cut here: ${rest.length} more characters in ${lines} more line${lines === 1 ? '' : 's'} are not shown.]\n`;
}

/** The change as the judge sees it: binary blocks as one-line placeholders, cut with a note past maxPatchChars. */
export function renderJudgePatch(patch, maxPatchChars = JUDGE_MAX_PATCH_CHARS) {
  if (typeof patch !== 'string') throw new TypeError('A patch must be text.');
  if (!Number.isSafeInteger(maxPatchChars) || maxPatchChars < 1 || maxPatchChars > MAX_PATCH_CHARS_LIMIT)
    throw new TypeError(`maxPatchChars must be a whole number from 1 to ${MAX_PATCH_CHARS_LIMIT}.`);
  return cut(renderBlocks(patch), maxPatchChars);
}

const longestRun = text => { let most = 0; for (const [run] of text.matchAll(/`+/g)) most = Math.max(most, run.length); return most; };

/** Builds the judge prompt for one order of a pair: factory.swarm.judge-prompt/1. */
export function buildJudgePrompt(input) {
  const { task, first, second, maxPatchChars = JUDGE_MAX_PATCH_CHARS } = fields(input, 'The judge prompt request', ['task', 'first', 'second'], ['maxPatchChars']);
  if (typeof task !== 'string' || task.trim() === '' || task.length > MAX_TASK_CHARS) throw new TypeError(`task must be non-empty text of at most ${MAX_TASK_CHARS} characters.`);
  // Only the patch is read from each change, so no id, strategy or result can slip into the prompt.
  const changes = [first, second].map((change, index) => renderJudgePatch(fields(change, index ? 'second' : 'first', ['patch']).patch, maxPatchChars));
  const taskText = task.trimEnd() + '\n';
  // One fence for all three blocks, longer than any run of backticks inside them, so both orders share it.
  const fence = '`'.repeat(Math.max(3, longestRun(taskText) + 1, ...changes.map(text => longestRun(text) + 1)));
  const user = `The task:\n${fence}\n${taskText}${fence}\n\n`
    + `Change A:\n${fence}diff\n${changes[0]}${fence}\n\n`
    + `Change B:\n${fence}diff\n${changes[1]}${fence}\n\n`
    + JUDGE_QUESTION;
  return { schema: 'factory.swarm.judge-prompt/1', rules: JUDGE_RULES,
    messages: [{ role: 'system', content: JUDGE_SYSTEM }, { role: 'user', content: user }],
    request: { max_tokens: 1, temperature: 0, logprobs: true, top_logprobs: 20, chat_template_kwargs: { enable_thinking: false } } };
}

const thousandths = value => Math.round(value * 1000) / 1000;
// "A", " A", "A." and "A)" all count as A; anything else counts for neither. A leading "Ġ" (byte-level BPE) or "▁"
// (SentencePiece) is the raw tokenizer's mark for a space, for servers that return raw pieces instead of text.
function letter(token) {
  let text = token.trim().replace(/^[Ġ▁]/, '').trim();
  if (text.endsWith('.') || text.endsWith(')')) text = text.slice(0, -1);
  return text === 'A' || text === 'B' ? text : null;
}

/** Scores the first answer token: pFirst = P(A) / (P(A) + P(B)) in thousandths, mass = P(A) + P(B), ok when mass >= 0.5. */
export function scoreJudgeAnswer(input) {
  const { topLogprobs } = fields(input, 'The judge answer', ['topLogprobs']);
  if (!Array.isArray(topLogprobs) || topLogprobs.length > MAX_TOP_LOGPROBS) throw new TypeError(`topLogprobs must be a list of at most ${MAX_TOP_LOGPROBS} entries.`);
  const p = { A: 0, B: 0 };
  topLogprobs.forEach((entry, index) => {
    if (!isObject(entry) || typeof entry.token !== 'string' || typeof entry.logprob !== 'number' || Number.isNaN(entry.logprob) || entry.logprob === Infinity)
      throw new TypeError(`topLogprobs[${index}] must have a text token and a logprob number.`);
    const which = letter(entry.token);
    if (which) p[which] += Math.min(1, Math.exp(entry.logprob));
  });
  const mass = thousandths(Math.min(1, p.A + p.B));
  if (p.A + p.B === 0) return { pFirst: 0.5, mass: 0, ok: false };
  return { pFirst: thousandths(p.A / (p.A + p.B)), mass, ok: mass >= JUDGE_MIN_MASS };
}

/**
 * Turns scored pairs into the picker's votes: [{first, second, topLogprobs}] -> [{first, second, pFirst}].
 * An answer that is not ok (too little of its probability on A or B) gives no vote, so the picker lists that
 * pair under needsJudge and does not apply the judge. Votes are sorted by first, then second.
 */
export function judgeVotes(pairs) {
  if (!Array.isArray(pairs)) throw new TypeError('judgeVotes needs a list of pairs.');
  const seen = new Set(), votes = [];
  pairs.forEach((pair, index) => {
    const { first, second, topLogprobs } = fields(pair, `pairs[${index}]`, ['first', 'second', 'topLogprobs']);
    if (![first, second].every(id => typeof id === 'string' && ID.test(id)) || first === second) throw fail('SWARM_SCHEMA', `pairs[${index}] must name two different attempts.`);
    const key = first + '\0' + second;
    if (seen.has(key)) throw fail('SWARM_SCHEMA', `pairs[${index}] repeats the pair ${first}, ${second} in the same order.`);
    seen.add(key);
    const score = scoreJudgeAnswer({ topLogprobs });
    if (score.ok) votes.push({ first, second, pFirst: score.pFirst });
  });
  const byText = (x, y) => x < y ? -1 : x > y ? 1 : 0;
  return votes.sort((x, y) => byText(x.first, y.first) || byText(x.second, y.second));
}
