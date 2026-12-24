/**
 * Plan a large task in small parts on the team board (flujo-app/FACTORY#31). A lead or the supervisor calls
 * factory_plan_parts with the parts of one parent task: each one concrete point with its own acceptance and the test
 * that proves it, and the parts it builds on. The board then
 *
 * - orders the parts by what they build on (waves) and refuses circles;
 * - keeps a ledger of the parts (src/work-parts/ledger.mjs, in the board's own database), so a part that fails is
 *   tried again alone, by a builder who has not tried it yet, and nothing finished is done again;
 * - gives a part to a builder only once everything it builds on is accepted, so each builder gets one small, ready task;
 * - marks a finished part for a new check when a part it built on comes out different later (incremental re-checks,
 *   early cutoff when the result is the same), and adds a last part that checks all parts together;
 * - shares one budget between the parts: minutes of work (each attempt may use its share of what is left, with what
 *   the parts being worked on hold set aside first; the share is the attempt's time limit) and a number of attempts.
 *
 * The parent's owner integrates once every part is finished; its hand-in is reviewed as a whole, as before.
 */
import { dependencyWaves } from '../work-parts/partition.mjs';
import { STATUS_WORDS } from '../work-parts/ledger.mjs';
import { budgetState } from '../work-parts/budget.mjs';
import { MAX_TASK_MINUTES, MAX_IDLE_TURNS } from './limits.mjs';

export const PART_ID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,39}$/;
export const TOGETHER = 'together';
export const PLAN_DEFAULTS = { maxAttempts: 3, maxRejections: 3, minPartMinutes: 10, maxPartChars: 1500, finalCheck: true };
const LIMITS = { parts: 50, builders: 50, title: 120, acceptance: 1000, test: 470, instructions: 8000, points: 6 };
const DEFAULT_POLICY = { mode: 'review-only', reason: 'The reviewer reads the part and runs the test it names.' };
const given = value => value !== undefined && value !== null;
const whole = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const text = value => typeof value === 'string' ? value.trim() : '';
const short = (value, length) => value.length > length ? `${value.slice(0, length - 1)}…` : value;

/** How many list items a text has ("- ", "* ", "1. ", "- [ ] "): one part is one point, not a list of them. */
export function listItems(value) { return value.split('\n').filter(line => /^\s*(?:[-*+]|\d+[.)])\s+\S/.test(line)).length; }

const OPTIONS = [['maxAttempts', 1, 10], ['maxRejections', 1, 20], ['minPartMinutes', 1, 600], ['maxPartChars', 300, 6000], ['maxParallel', 1, LIMITS.parts],
  ['partMinutes', 1, MAX_TASK_MINUTES], ['maxIdleTurns', 1, MAX_IDLE_TURNS]];
export const PART_DEFAULT_KEYS = [...OPTIONS.map(([key]) => key), 'finalCheck', 'budget'];

/** The plan options given (limits, budget), checked: only the ones given, with what is wrong added to `problems`. */
function planOptions(input, problems) {
  const options = {};
  for (const [key, min, max] of OPTIONS) {
    if (!given(input[key])) continue;
    if (!whole(input[key], min, max)) problems.push(`${key} is a whole number from ${min} to ${max}.`);
    else options[key] = input[key];
  }
  if (given(input.finalCheck)) { if (typeof input.finalCheck !== 'boolean') problems.push('finalCheck is true or false.'); else options.finalCheck = input.finalCheck; }
  if (given(input.budget)) {
    const budget = {};
    if (typeof input.budget !== 'object' || Array.isArray(input.budget)) problems.push('budget is {minutes, attempts}.');
    else {
      for (const [key, max] of [['minutes', MAX_TASK_MINUTES * 10], ['attempts', 1000]]) {
        if (!given(input.budget[key])) continue;
        if (!whole(input.budget[key], 1, max)) problems.push(`budget.${key} is a whole number from 1 to ${max}.`);
        else budget[key] = input.budget[key];
      }
      for (const key of Object.keys(input.budget)) if (!['minutes', 'attempts'].includes(key)) problems.push(`budget has minutes and attempts, not ${key}.`);
    }
    options.budget = budget;
  }
  return options;
}

/**
 * The plan options the supervisor gives with a task (factory_assign partDefaults), checked: a plan of that task uses
 * them, so the lead only lists the parts. Undefined when none are given, so the task keeps its identity.
 */
export function partDefaultsInput(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`partDefaults is an object of plan options: ${PART_DEFAULT_KEYS.join(', ')}.`);
  const problems = [];
  for (const key of Object.keys(value)) if (!PART_DEFAULT_KEYS.includes(key)) problems.push(`${key} is not a plan option (${PART_DEFAULT_KEYS.join(', ')}).`);
  const options = planOptions(value, problems);
  if (problems.length) throw new TypeError(`partDefaults needs changes: ${problems.join(' ')}`);
  return Object.keys(options).length ? options : undefined;
}

/** Where the supervisor's defaults and the planner both give a limit, the stricter one holds. */
function stricter(defaults = {}, own = {}) {
  const merged = { ...defaults, ...own };
  for (const [key] of OPTIONS) if (given(defaults[key]) && given(own[key])) merged[key] = key === 'minPartMinutes' ? Math.max(defaults[key], own[key]) : Math.min(defaults[key], own[key]);
  if (given(defaults.finalCheck) && given(own.finalCheck)) merged.finalCheck = defaults.finalCheck || own.finalCheck;
  if (defaults.budget && own.budget) {
    merged.budget = { ...defaults.budget, ...own.budget };
    for (const key of ['minutes', 'attempts']) if (given(defaults.budget[key]) && given(own.budget[key])) merged.budget[key] = Math.min(defaults.budget[key], own.budget[key]);
  }
  return merged;
}

/**
 * The plan as given, checked. Every problem found is named in one message, in plain words, so whoever splits the job
 * can fix all of them at once. `checkGates` is the board's own gate check; `partDefaults` and `partInstructions` come
 * with the parent task from the supervisor.
 */
export function partPlanInput(input, { checkGates = () => {}, partInstructions, partDefaults } = {}) {
  if (!input || typeof input !== 'object') throw new TypeError('Give the plan: parentTask and its parts.');
  const problems = [];
  const { budget = {}, ...chosen } = stricter(partDefaults, planOptions(input, problems));
  const options = { ...PLAN_DEFAULTS, ...chosen };
  const instructions = given(input.instructions) ? text(input.instructions) : text(partInstructions ?? '');
  if (instructions.length > LIMITS.instructions) problems.push(`instructions are at most ${LIMITS.instructions} characters.`);
  let builders;
  if (given(input.builders)) {
    if (!Array.isArray(input.builders) || !input.builders.length || input.builders.length > LIMITS.builders || input.builders.some(id => typeof id !== 'string') || new Set(input.builders).size !== input.builders.length)
      problems.push(`builders is a list of 1 to ${LIMITS.builders} different agent ids.`);
    else builders = [...input.builders];
  }
  let verificationPolicy = DEFAULT_POLICY;
  if (given(input.verificationPolicy)) {
    const policy = input.verificationPolicy;
    if (policy?.mode !== 'review-only' || !text(policy.reason)) problems.push('verificationPolicy for parts without gates is {mode: "review-only", reason}; give a part its own gates for objective checks.');
    else verificationPolicy = { mode: 'review-only', reason: text(policy.reason) };
  }
  const parts = Array.isArray(input.parts) ? input.parts : [];
  if (parts.length < 2 || parts.length > LIMITS.parts) problems.push(`A plan has 2 to ${LIMITS.parts} parts${parts.length === 1 ? '; give one small job to a builder directly with factory_assign' : ''}.`);
  const seen = new Set();
  const clean = parts.map((part, index) => {
    const name = typeof part?.id === 'string' && part.id ? `Part ${part.id}` : `Part ${index + 1}`;
    if (!part || typeof part !== 'object') { problems.push(`${name} is not an object.`); return null; }
    const id = part.id;
    if (typeof id !== 'string' || !PART_ID.test(id)) problems.push(`${name} needs an id of 1 to 40 letters, digits, '_' or '-'.`);
    else if (seen.has(id)) problems.push(`Two parts are called ${id}; give each its own id.`);
    else if (id === TOGETHER && options.finalCheck) problems.push(`"${TOGETHER}" is the name of the last check of all parts together; call this part something else.`);
    seen.add(id);
    const title = text(part.title), problem = text(part.problem), acceptance = text(part.acceptance), test = text(part.test);
    if (!title) problems.push(`${name} needs a title.`); else if (title.length > LIMITS.title) problems.push(`${name}: keep its title under ${LIMITS.title} characters.`);
    if (!problem) problems.push(`${name} needs a problem: what to build, in a few sentences.`);
    else if (problem.length > options.maxPartChars) problems.push(`${name} is too long (${problem.length} characters, at most ${options.maxPartChars}). One part is one concrete point; split it further.`);
    else if (listItems(problem) > LIMITS.points) problems.push(`${name} lists ${listItems(problem)} points. One part is one concrete point; make a part of each.`);
    if (!acceptance) problems.push(`${name} needs its acceptance: when is it done?`); else if (acceptance.length > LIMITS.acceptance) problems.push(`${name}: keep its acceptance under ${LIMITS.acceptance} characters.`);
    if (!test) problems.push(`${name} needs a test: the test that proves it is done (file and what it checks, or the command).`);
    else if (test.length > LIMITS.test) problems.push(`${name}: say its test in under ${LIMITS.test} characters.`);
    const dependsOn = given(part.dependsOn) ? part.dependsOn : [];
    if (!Array.isArray(dependsOn) || dependsOn.some(dep => typeof dep !== 'string')) problems.push(`${name}: dependsOn is a list of part ids.`);
    let checklist;
    if (given(part.checklist)) {
      if (!Array.isArray(part.checklist) || !part.checklist.length || part.checklist.length > 10 || part.checklist.some(item => typeof item !== 'string' || !item.trim()))
        problems.push(`${name}: checklist is a list of 1 to 10 short items.`);
      else checklist = part.checklist.map(item => item.trim());
    }
    let gates;
    if (given(part.gates)) {
      try { checkGates(part.gates); if (!part.gates.length) throw new TypeError('give at least one gate, or none at all'); gates = part.gates; }
      catch (error) { problems.push(`${name}: ${error.message}`); }
    }
    return { id, title, problem, acceptance, test, dependsOn: Array.isArray(dependsOn) ? [...new Set(dependsOn)] : [], ...(checklist ? { checklist } : {}), ...(gates ? { gates } : {}) };
  }).filter(Boolean);
  if (!problems.length) {
    const order = dependencyWaves(clean);
    for (const { id, needs } of order.unknown) problems.push(`Part ${id} builds on ${needs}, which is not a part of this plan.`);
    for (const ids of order.cycles) problems.push(ids.length === 1 ? `Part ${ids[0]} builds on itself.` : `Parts ${ids.join(', ')} build on each other in a circle; make them one part, or say which comes first.`);
  }
  if (problems.length) throw new TypeError(`The plan needs changes: ${problems.join(' ')}`);
  const plan = clean.map(part => ({ ...part }));
  if (options.finalCheck) plan.push({ id: TOGETHER, title: 'All parts together', together: true, dependsOn: clean.map(part => part.id),
    problem: '', acceptance: 'Every part\'s own test passes with all parts in place, and nothing a part needs from another is missing.',
    test: 'Every test the parts name, run together on all parts in place.' });
  return { parts: plan, options, budget, builders, instructions, verificationPolicy };
}

/** What a candidate is, for re-checks: the same files give the same digest, whatever the hand-in was called. */
export function candidateDigest(candidate) {
  return candidate?.source?.kind === 'workspace' ? candidate.source.snapshot : candidate?.source?.tree ?? candidate?.manifestRef ?? null;
}

/** The task id of an attempt: <parent>.<part> for the first, <parent>.<part>.a<n> after it; always a valid id. */
export function attemptTaskId(parent, part, attempt, digest) {
  const suffix = `.${part}${attempt > 1 ? `.a${attempt}` : ''}`;
  return parent.length + suffix.length <= 128 ? `${parent}${suffix}` : `${parent.slice(0, 128 - suffix.length - 9)}~${digest.slice(0, 8)}${suffix}`;
}

/**
 * The problem text of one attempt of one part: the point itself, when it is done, its test, what it builds on, why an
 * earlier attempt ended, and the rules every part follows. Short and concrete, so a small model can finish it.
 * `changed` is the text the part was given later instead (factory_change_task); later attempts keep it.
 */
export function partProblem({ parent, part, plan, attempt, why, builtOn, previous, staleBecause, together, changed }) {
  const lines = changed ? [changed.problem] : [`Part "${part.id}" of ${parent}: ${part.title}`, ''];
  if (!changed && part.together) {
    lines.push('Every part of this job is accepted. Put all of them together and check them as one:');
    for (const item of together) lines.push(`- ${item.id} (${item.title}): done when ${short(item.acceptance, 300)} Test: ${short(item.test, 200)} Accepted work: candidate ${item.candidateId} (task ${item.taskId}).`);
    lines.push('', 'Apply or copy every part\'s accepted work into one place, run every test the parts name together, and fix only what breaks when the parts come together. Hand in the combined result.');
  } else if (!changed) lines.push(part.problem);
  if (!changed) lines.push('', `Done when: ${part.acceptance}`, `Test that proves it: ${part.test}`);
  if (builtOn.length && (changed || !part.together)) {
    lines.push('', 'This part builds on accepted parts; read their files with factory_candidate_files:');
    for (const dep of builtOn) lines.push(`- ${dep.id} (${dep.title}): candidate ${dep.candidateId} (task ${dep.taskId})`);
  }
  if (staleBecause?.length && previous) lines.push('', `A new check: ${staleBecause.join(', ')} changed after this part was accepted. Its last accepted work is candidate ${previous.candidateId} (task ${previous.taskId}): start from it, check that this part still meets "Done when" and its test passes with the new work, and fix only what the change broke. If nothing needs to change, hand in the same files unchanged.`);
  else if (attempt > 1 && why) lines.push('', `Attempt ${attempt}. Why this part is done again: ${why.replace(/[.\s]+$/, '')}. Start from this text; do not wait for whoever had it before.`);
  if (changed) return lines.join('\n');
  lines.push('', `This is one small part of a larger job: do only this part, completely, with its test, and hand it in. The whole job, if you need it: factory_workflow {action:"get", taskId:"${parent}"}.`);
  if (plan.instructions) lines.push('', 'How to work (every part of this job):', plan.instructions);
  return lines.join('\n');
}

/** The checklist of an attempt: the part's own, or four steps its owner ticks off, which count as progress. */
export function partChecklist(part) {
  return part.checklist ?? (part.together
    ? ['Put every accepted part in one place', 'Ran every part\'s test together', 'Fixed what broke when the parts came together', 'Handed in the combined result']
    : ['Read the part and the work it builds on', 'Built this part only', `Test written and passing: ${part.test}`, 'Handed in']);
}

/** A SQLite store for a PartLedger: the plan and one row per part, written inside the board's transactions. */
export function boardLedgerStore(db, parent) {
  const parse = row => row ? JSON.parse(row.body) : null;
  return {
    readPlan: () => parse(db.prepare('SELECT body FROM workflow_part_plans WHERE parent=?').get(parent)),
    writePlan: plan => db.prepare('INSERT INTO workflow_part_plans VALUES(?,?) ON CONFLICT(parent) DO UPDATE SET body=excluded.body').run(parent, JSON.stringify(plan)),
    readPart: id => parse(db.prepare('SELECT body FROM workflow_parts WHERE parent=? AND part=?').get(parent, id)),
    writePart: state => db.prepare('INSERT INTO workflow_parts VALUES(?,?,?) ON CONFLICT(parent,part) DO UPDATE SET body=excluded.body').run(parent, state.id, JSON.stringify(state)),
  };
}

/** The plan as the lead, the supervisor and the observatory read it. */
export function planSummary(ledger, attempts) {
  const plan = ledger.plan, totals = ledger.totals(), used = ledger.parts().reduce((sum, state) => sum + state.attempt, 0);
  const limits = plan.budget.minutes ? { minutes: plan.budget.minutes } : {};
  const budget = { ...budgetState(limits, totals), ...(plan.budget.attempts ? { attempts: { limit: plan.budget.attempts, used, left: Math.max(0, plan.budget.attempts - used) } } : {}) };
  return { parentTask: plan.parentTask, status: plan.state.status, ...(plan.state.reason ? { reason: plan.state.reason } : {}), counts: ledger.counts(),
    budget, spent: { minutes: Math.round((totals.spent.minutes ?? 0) * 100) / 100, attempts: used },
    parts: ledger.parts().map(state => {
      const part = ledger.planned(state.id), current = attempts.get(state.id);
      return { id: state.id, title: part.title, wave: part.wave, dependsOn: part.dependsOn, status: state.status, words: STATUS_WORDS[state.status], attempt: state.attempt,
        ...(current ? { taskId: current.taskId, assignee: current.assignee, ...(current.candidateId ? { candidateId: current.candidateId } : {}) } : {}),
        ...(state.why ? { why: state.why } : {}), ...(state.staleBecause?.length && state.status === 'needs-check' ? { staleBecause: state.staleBecause } : {}) };
    }) };
}
