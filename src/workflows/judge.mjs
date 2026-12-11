import { splitPatch } from './strip.mjs';

// The pairwise judge: builds a neutral prompt for two changes to the same task, the two requests that ask the model
// (think briefly, then one answer letter), and turns the model's answer probabilities into the picker's votes. Every
// function here is pure; the caller sends the requests to the model. The prompt holds only the task text, the two
// changes and, when given, the tests that split them (test ids and pass or fail): no attempt ids, writer names,
// strategy names or claims.

export const JUDGE_RULES = 'judge/2';
export const JUDGE_MAX_PATCH_CHARS = 20000;
export const JUDGE_MIN_MASS = 0.5;
export const JUDGE_THINK_TOKENS = 768;
export const JUDGE_SPLIT_TESTS_SHOWN = 30;
// The fixed line that closes a thought cut at its token cap (the line Qwen3 uses for its own thinking budget).
export const JUDGE_THINK_STOP_LINE = 'Considering the limited time by the user, I have to give the solution based on the thinking directly now.';
export const JUDGE_ANSWER_PREFIXES = Object.freeze(['Answer: Change', 'Answer: Change ']);

const MAX_TASK_CHARS = 1024 * 1024, MAX_PATCH_CHARS_LIMIT = 64 * 1024 * 1024, MAX_TOP_LOGPROBS = 1000;
const MAX_SPLIT_TESTS = 10000, MAX_TEST_ID_CHARS = 512, MAX_THOUGHT_CHARS = 1024 * 1024, MAX_THINK_TOKENS = 32768, MAX_MODEL_CHARS = 256;
const ID = /^[a-z][a-z0-9_-]{0,31}$/;   // the picker's attempt ids
// The selection's "<writer>:<test>" form (or an attempt in front). A writer's own test id cannot hold ":", so a real
// test id never matches; a bare id that only looks like an attempt, a writer or a strategy (a1, repeat) is a real
// test id and is allowed.
const ACTOR_PREFIX = /^[aw]\d+(_r\d+)?:/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const CUT_SLACK = 1000;   // a cut goes back to a line end only when that line end is this close to the cap

const SYSTEM_START = 'You compare two proposed changes to the same code project. You see a task and two changes, '
  + 'Change A and Change B, each written as a git diff. The order in which the changes are shown means nothing. '
  + 'Decide which change more likely does the task correctly and passes the project\'s tests. ';
export const JUDGE_SYSTEM = SYSTEM_START + 'Answer with exactly one letter: A or B.';
export const JUDGE_SYSTEM_THINKING = SYSTEM_START + 'Think briefly, then answer with exactly one letter: A or B.';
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
const byText = (x, y) => x < y ? -1 : x > y ? 1 : 0;
const RESULTS = ['pass', 'fail'];

// The lines of the split-test block, without the fence: at most JUDGE_SPLIT_TESTS_SHOWN lines. Tests are sorted by id
// (then by line, so the order of the input never matters). When they do not all fit, the first whole groups of equal
// ids that fit in one line less are shown and a note counts the rest; a group is never cut, so both orders of a pair
// show the same tests (a cut inside a group of opposite results would show a different test in each order). No test
// gives the fixed line. A test id must be the test's own id, not the selection's "<writer>:<test>".
function splitTestLines(splitTests) {
  if (!Array.isArray(splitTests) || splitTests.length > MAX_SPLIT_TESTS) throw new TypeError(`splitTests must be a list of at most ${MAX_SPLIT_TESTS} tests.`);
  const lines = splitTests.map((entry, index) => {
    const where = `splitTests[${index}]`;
    if (!isObject(entry)) throw new TypeError(`${where} must be an object.`);
    const { id, first, second } = fields(entry, where, ['id', 'first', 'second']);
    if (typeof id !== 'string' || id === '' || id.length > MAX_TEST_ID_CHARS || CONTROL.test(id))
      throw new TypeError(`${where}.id must be a test id of 1 to ${MAX_TEST_ID_CHARS} characters on one line.`);
    if (!RESULTS.includes(first) || !RESULTS.includes(second)) throw new TypeError(`${where} needs first and second as pass or fail.`);
    if (ACTOR_PREFIX.test(id)) throw fail('SWARM_SCHEMA', `${where}.id starts with a writer or an attempt; give the test id alone.`);
    if (first === second) throw fail('SWARM_SCHEMA', `${where} does not split the two changes: both ${first}.`);
    return { id, line: `${id}: A ${first} / B ${second}` };
  }).sort((x, y) => byText(x.id, y.id) || byText(x.line, y.line));
  if (!lines.length) return ['No test splits the two changes.'];
  if (lines.length <= JUDGE_SPLIT_TESTS_SHOWN) return lines.map(entry => entry.line);
  let shown = 0;   // the last group end at or before line 29
  for (let end = 1; end < JUDGE_SPLIT_TESTS_SHOWN; end += 1) if (lines[end].id !== lines[end - 1].id) shown = end;
  // At least 31 tests, at most 29 shown: the note always counts two or more.
  return [...lines.slice(0, shown).map(entry => entry.line), `[${lines.length - shown} more tests split the two changes; they are not shown.]`];
}

/**
 * Builds the judge prompt for one order of a pair: factory.swarm.judge-prompt/1. `splitTests` (optional) lists the
 * tests that pass on one change and fail on the other, as {id, first, second} with first and second 'pass' or
 * 'fail' for the change shown first and second. `thinking` (default true) asks the judge to think briefly first;
 * `request` then holds the thinking step's settings (see buildJudgeThinkRequest), else judge/1's one-token request.
 */
export function buildJudgePrompt(input) {
  const { task, first, second, maxPatchChars = JUDGE_MAX_PATCH_CHARS, splitTests, thinking = true } = fields(input, 'The judge prompt request',
    ['task', 'first', 'second'], ['maxPatchChars', 'splitTests', 'thinking']);
  if (typeof task !== 'string' || task.trim() === '' || task.length > MAX_TASK_CHARS) throw new TypeError(`task must be non-empty text of at most ${MAX_TASK_CHARS} characters.`);
  if (typeof thinking !== 'boolean') throw new TypeError('thinking must be true or false.');
  // Only the patch is read from each change, so no id, strategy or result can slip into the prompt.
  const changes = [first, second].map((change, index) => renderJudgePatch(fields(change, index ? 'second' : 'first', ['patch']).patch, maxPatchChars));
  const split = splitTests === undefined ? null : splitTestLines(splitTests).map(line => line + '\n').join('');
  const taskText = task.trimEnd() + '\n';
  // One fence for every block, longer than any run of backticks inside them, so both orders share it.
  const fence = '`'.repeat(Math.max(3, ...[taskText, ...changes, split ?? ''].map(text => longestRun(text) + 1)));
  const user = `The task:\n${fence}\n${taskText}${fence}\n\n`
    + `Change A:\n${fence}diff\n${changes[0]}${fence}\n\n`
    + `Change B:\n${fence}diff\n${changes[1]}${fence}\n\n`
    + (split === null ? '' : `Tests that split the two changes:\n${fence}\n${split}${fence}\n\n`)
    + JUDGE_QUESTION;
  return { schema: 'factory.swarm.judge-prompt/1', rules: JUDGE_RULES,
    messages: [{ role: 'system', content: thinking ? JUDGE_SYSTEM_THINKING : JUDGE_SYSTEM }, { role: 'user', content: user }],
    request: thinking
      ? { max_tokens: JUDGE_THINK_TOKENS, temperature: 0, stop: ['</think>'], chat_template_kwargs: { enable_thinking: true } }
      : { max_tokens: 1, temperature: 0, logprobs: true, top_logprobs: 20, chat_template_kwargs: { enable_thinking: false } } };
}

// A judge/2 prompt of the asked kind (thinking or not), checked before a request is built from it; returns a copy of
// its two messages.
function promptMessages(prompt, thinking) {
  if (!isObject(prompt)) throw new TypeError('prompt must be a judge prompt object.');
  const { schema, rules, messages } = fields(prompt, 'The judge prompt', ['schema', 'rules', 'messages', 'request']);
  if (schema !== 'factory.swarm.judge-prompt/1' || rules !== JUDGE_RULES) throw fail('SWARM_SCHEMA', `The judge prompt must be factory.swarm.judge-prompt/1 under ${JUDGE_RULES}.`);
  const sound = Array.isArray(messages) && messages.length === 2 && messages.every((message, index) => isObject(message)
    && Object.keys(message).length === 2 && message.role === ['system', 'user'][index] && typeof message.content === 'string');
  if (!sound) throw fail('SWARM_SCHEMA', 'The judge prompt must hold one system and one user message.');
  if (messages[0].content !== (thinking ? JUDGE_SYSTEM_THINKING : JUDGE_SYSTEM))
    throw fail('SWARM_SCHEMA', thinking ? 'The judge prompt was built without thinking; build it with thinking for this request.' : 'The judge prompt was built with thinking; build it without thinking for this request.');
  return messages.map(({ role, content }) => ({ role, content }));
}

function modelName(model) {
  if (typeof model !== 'string' || model === '' || model.length > MAX_MODEL_CHARS || CONTROL.test(model))
    throw new TypeError(`model must be a model name of 1 to ${MAX_MODEL_CHARS} characters on one line.`);
  return model;
}

/** Step 1 of a thinking judge: the request body that lets the model think, up to thinkTokens, and stops at the thought's end. */
export function buildJudgeThinkRequest(input) {
  const { prompt, model, thinkTokens = JUDGE_THINK_TOKENS } = fields(input, 'The judge thinking request', ['prompt', 'model'], ['thinkTokens']);
  const messages = promptMessages(prompt, true);
  if (!Number.isSafeInteger(thinkTokens) || thinkTokens < 1 || thinkTokens > MAX_THINK_TOKENS) throw new TypeError(`thinkTokens must be a whole number from 1 to ${MAX_THINK_TOKENS}.`);
  return { model: modelName(model), messages, chat_template_kwargs: { enable_thinking: true }, max_tokens: thinkTokens, temperature: 0, stop: ['</think>'] };
}

/**
 * Step 2 (or the only step without thinking): the request body that continues a prefilled answer, "<think>" + the
 * thought (+ the stop line when the thought was cut at its cap) + "</think>" + the answer prefix, or the prefix alone
 * without thinking, and asks for one token with its top log probabilities. It always continues the last message and
 * never opens a new one, so the next token is the answer letter.
 */
export function buildJudgeAnswerRequest(input) {
  const { prompt, model, thought = '', cut = false, thinking = true, answerPrefix = JUDGE_ANSWER_PREFIXES[0] } = fields(input, 'The judge answer request',
    ['prompt', 'model'], ['thought', 'cut', 'thinking', 'answerPrefix']);
  if (typeof thinking !== 'boolean') throw new TypeError('thinking must be true or false.');
  if (typeof cut !== 'boolean') throw new TypeError('cut must be true or false.');
  if (!JUDGE_ANSWER_PREFIXES.includes(answerPrefix)) throw new TypeError(`answerPrefix must be ${JUDGE_ANSWER_PREFIXES.map(text => JSON.stringify(text)).join(' or ')}.`);
  if (typeof thought !== 'string' || thought.length > MAX_THOUGHT_CHARS) throw new TypeError(`thought must be text of at most ${MAX_THOUGHT_CHARS} characters.`);
  if (thought.includes('</think>')) throw new TypeError('thought must not hold "</think>": it would end the thought early.');
  if (!thinking && (thought !== '' || cut)) throw new TypeError('A thought or a cut needs thinking.');
  const messages = promptMessages(prompt, thinking);
  const content = thinking ? '<think>\n' + thought + (cut ? '\n' + JUDGE_THINK_STOP_LINE : '') + '\n</think>\n\n' + answerPrefix : answerPrefix;
  return { model: modelName(model), messages: [...messages, { role: 'assistant', content }],
    continue_final_message: true, add_generation_prompt: false, max_tokens: 1, temperature: 0, logprobs: true, top_logprobs: 20,
    chat_template_kwargs: { enable_thinking: thinking } };
}

const clip = p => Math.min(0.999, Math.max(0.001, p));
const logit = p => Math.log(p / (1 - p));
function chance(value, name) {
  if (typeof value !== 'number' || !(value >= 0 && value <= 1)) throw new TypeError(`${name} must be a number from 0 to 1.`);
  return clip(value);
}

/**
 * Combines both orders of a pair x, y in log-odds: pFirstXFirst = pFirst with x shown first, pFirstYFirst = pFirst with
 * y shown first. s = (logit p1 - logit p2) / 2 is x's score, pX = sigmoid(s); bias = (logit p1 + logit p2) / 2 is the
 * lean to the change shown first, which cancels out of s. consistent = both orders prefer the same change. Each chance
 * is clipped to [0.001, 0.999] first, so the result is finite at 0 and 1.
 */
export function combineOrders(input) {
  const { pFirstXFirst, pFirstYFirst } = fields(input, 'The two orders', ['pFirstXFirst', 'pFirstYFirst']);
  const l1 = logit(chance(pFirstXFirst, 'pFirstXFirst')), l2 = logit(chance(pFirstYFirst, 'pFirstYFirst'));
  const s = (l1 - l2) / 2;
  return { s, pX: 1 / (1 + Math.exp(-s)), bias: (l1 + l2) / 2, consistent: Math.sign(l1) === -Math.sign(l2) };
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
  return votes.sort((x, y) => byText(x.first, y.first) || byText(x.second, y.second));
}
