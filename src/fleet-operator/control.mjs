import { validateOperatorRequest } from './operator.mjs';

/**
 * The control door's request bodies (flujo-app/FACTORY#160): what an app such as FLUJO's Waves view may ask the
 * operator of a fleet to do, each field checked before anything is filed. Every body is `{ kind, by, ...fields }`,
 * with an optional `requestId` (3 to 64 lower-case letters, digits or dashes) that makes sending it twice harmless.
 * A rollout over the door changes the reasoning effort or the model endpoints only: a new SDK bundle is a file on
 * the operator's computer and stays with the CLI.
 */
export const CONTROL_FIELDS = Object.freeze({
  pause: { why: true },
  resume: {},
  resize: { machines: true },
  rollout: { reasoningEffort: false, endpoints: false },
  clear: { machine: true },
  'pause-intake': {},
  'resume-intake': {},
  'set-goal': { text: true },
  'set-priority': { issues: true },
  'cancel-task': { taskId: true },
  'retry-task': { taskId: true, freshTeam: false },
});
export const CONTROL_KINDS = Object.freeze(Object.keys(CONTROL_FIELDS));

export class ControlRequestError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
const refuse = (code, message) => { throw new ControlRequestError(code, message); };

function endpoint(value) {
  let url;
  try { url = new URL(value); } catch { refuse('INVALID_FIELD', 'endpoints are https addresses of the same served model.'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || value.length > 300) refuse('INVALID_FIELD', 'endpoints are https addresses without credentials, query or fragment.');
  return value;
}

/** The operator request for one control body, given the fleet's plan (from its fleet.json). Throws ControlRequestError. */
export function controlRequest(body, { plan } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) refuse('INVALID_REQUEST', 'The body is a JSON object: { kind, by, ... }.');
  const { kind, by, requestId, ...fields } = body;
  if (typeof kind !== 'string' || !Object.hasOwn(CONTROL_FIELDS, kind)) refuse('UNKNOWN_KIND', `kind is one of: ${CONTROL_KINDS.join(', ')}.`);
  if (typeof by !== 'string') refuse('MISSING_FIELD', 'by names who sends the request (shown in the fleet\'s feed).');
  if (requestId !== undefined && (typeof requestId !== 'string' || !/^[a-z0-9-]{3,64}$/.test(requestId))) refuse('INVALID_FIELD', 'requestId is 3 to 64 lower-case letters, digits or dashes.');
  const allowed = CONTROL_FIELDS[kind];
  const unknown = Object.keys(fields).filter(name => !Object.hasOwn(allowed, name));
  if (unknown.length) refuse('UNKNOWN_FIELD', `A ${kind} request takes ${Object.keys(allowed).join(', ') || 'no other fields'}; not ${unknown.join(', ')}.`);
  const missing = Object.entries(allowed).filter(([name, required]) => required && fields[name] === undefined).map(([name]) => name);
  if (missing.length) refuse('MISSING_FIELD', `A ${kind} request needs ${missing.join(', ')}.`);
  let request = { kind, by, ...(requestId ? { id: requestId } : {}) };
  if (kind === 'rollout') {
    const changes = {};
    if (fields.reasoningEffort !== undefined) {
      if (typeof fields.reasoningEffort !== 'string' || !/^[a-z]{1,20}$/.test(fields.reasoningEffort)) refuse('INVALID_FIELD', 'reasoningEffort is one short lower-case word, such as high or xhigh.');
      const efforts = plan?.modelProvider?.efforts;
      if (Array.isArray(efforts) && !efforts.includes(fields.reasoningEffort)) refuse('INVALID_FIELD', `This fleet's model takes the reasoning efforts ${efforts.join(', ')}.`);
      changes.reasoningEffort = fields.reasoningEffort;
    }
    if (fields.endpoints !== undefined) {
      if (!plan?.modelProvider) refuse('INVALID_FIELD', 'This fleet has no model provider whose endpoint could change.');
      if (!Array.isArray(fields.endpoints) || !fields.endpoints.length || fields.endpoints.length > 8 || fields.endpoints.some(value => typeof value !== 'string')) refuse('INVALID_FIELD', 'endpoints is a list of 1 to 8 https addresses.');
      changes.modelProvider = { ...plan.modelProvider, baseUrls: [...new Set(fields.endpoints.map(endpoint))] };
    }
    if (!Object.keys(changes).length) refuse('MISSING_FIELD', 'A rollout over the control door names a reasoningEffort, endpoints, or both.');
    request.changes = changes;
  } else request = { ...request, ...fields };
  try { return validateOperatorRequest(request); }
  catch (error) { return refuse('INVALID_FIELD', error.message); }
}
