// A model can refuse a thread for what it carries rather than for a passing fault: a text-only server refuses every
// request that holds an image, and any server refuses a conversation longer than its context. Every later turn of that
// thread carries the same input and is refused the same way, so retrying never helps: the agent needs a fresh thread.

/** The reasons a model refuses a thread for good. */
export const INPUT_REFUSALS = Object.freeze(['image_input', 'context_too_long']);

/** How soon the same agent may get another fresh thread after one, so a refusal that follows it cannot spin. */
export const REFUSED_THREAD_RETRY_MS = 10 * 60000;

// vLLM: "At most 0 image(s) may be provided in one prompt."; others say the model does not support images or vision.
const IMAGE_REFUSAL = /at most 0 image|image(?:\(s\)|s)?\b[^.]{0,80}\b(?:not (?:be )?(?:supported|allowed|accepted)|unsupported|may not be provided)|(?:does not|doesn't|do not|cannot|can't|not) (?:support|accept|read|process|take)\b[^.]{0,40}\b(?:image|vision|multimodal|multi-modal)|(?:not a multimodal|text[- ]only) model|image input is not supported/i;
const CONTEXT_REFUSAL = /context[_ ]length[_ ]exceeded|maximum context length|context (?:length|window)\b[^.]{0,60}\b(?:exceed|too long|limit)|(?:exceeds|longer than|more than) the (?:model'?s? )?(?:maximum |max )?(?:context|input) (?:length|window|limit)|prompt is too long|input is too long|too many (?:input )?tokens/i;

const httpStatus = info => {
  if (!info || typeof info !== 'object') return undefined;
  for (const value of Object.values(info)) if (Number.isSafeInteger(value?.httpStatusCode)) return value.httpStatusCode;
  return undefined;
};

/**
 * Whether a failed turn's error says the model refused the thread's input for good: `image_input`, `context_too_long`,
 * or null for anything else (a passing fault, a rate limit, a wrong setting), which a fresh thread would not cure.
 * It reads a Codex turn error (`message`, `codexErrorInfo`, `additionalDetails`) and the drivers' `{ code, message }`.
 * A refusal needs both a known wording and a request that was refused (HTTP 400, 413 or 422), so a long
 * conversation that merely mentions images never counts.
 */
export function inputRefusal(error) {
  if (!error || typeof error !== 'object') return null;
  const info = error.codexErrorInfo;
  if (info === 'contextWindowExceeded') return 'context_too_long';
  const text = [error.message, error.additionalDetails].filter(value => typeof value === 'string').join('\n').slice(0, 8000);
  if (!text) return null;
  const status = Number.isSafeInteger(error.code) ? error.code : httpStatus(info);
  const refused = [400, 413, 422].includes(status) || info === 'badRequest' || /\b(?:400|413|422)\b|bad request|invalid_request/i.test(text);
  if (!refused) return null;
  if (IMAGE_REFUSAL.test(text)) return 'image_input';
  if (CONTEXT_REFUSAL.test(text)) return 'context_too_long';
  return null;
}

/** What the agent and the board are told when a refused thread is set aside, in plain words. */
export const INPUT_REFUSAL_REASONS = Object.freeze({
  image_input: 'The model refused this thread because it holds an image, and the model reads text only. Every later turn would be refused the same way, so this agent starts a fresh thread. Original board claims and repository state remain; reconcile before continuing.',
  context_too_long: 'The model refused this thread because it has grown longer than the model can read. Every later turn would be refused the same way, so this agent starts a fresh thread. Original board claims and repository state remain; reconcile before continuing.',
});

/** A short safe excerpt of a driver's error text for its turn error (the full text stays in the worker program's own log). */
export const errorExcerpt = value => typeof value === 'string' && value.trim() ? value.trim().slice(0, 2000) : undefined;
