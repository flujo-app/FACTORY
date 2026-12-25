/**
 * Changing a task that is already given out (factory_change_task): its text, its tests, who has it, or whether it is
 * still to be done. The task as it was given out is never overwritten, so retrying the original factory_assign still finds it.
 * Each change is one row of `workflow_task_changes` with the task as it stands after it: the newest row counts, and the
 * earlier texts and tests stay readable (`FactoryWorkflow.taskHistory`).
 *
 * `textRevision` numbers the texts of a task: 0 is the one it was given out with, a new one gets the number of the
 * change that brought it, and a text the task had before gets its number back. So a hand-in belongs to its text for
 * good, and counts whenever the task has that text. `testsRevision` does the same for its tests.
 */
import { contentDigest } from './artifacts.mjs';

/** Core statuses of a task nothing waits for any more: accepted, delivered, or taken back. */
export const NOT_WAITED_FOR = ['verified', 'delivered', 'cancelled'];

const text = (value, name) => {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${name} is the new text; leave it out to keep the one it has.`);
  return value;
};

/** What factory_change_task was asked for, checked. */
export function changeInput({ problem, acceptance, gates, assignee, takenBack, reason } = {}) {
  if ([problem, acceptance, gates, assignee, takenBack].every(value => value === undefined)) throw new TypeError('Say what changes: problem or acceptance (the text), gates (its tests), assignee (who has it, null for nobody) or takenBack.');
  if (gates !== undefined && !Array.isArray(gates)) throw new TypeError('gates are all tests the task has from now on; leave them out to keep the ones it has.');
  if (assignee !== undefined && assignee !== null && typeof assignee !== 'string') throw new TypeError('assignee is an agent id, or null for nobody.');
  if (takenBack !== undefined && typeof takenBack !== 'boolean') throw new TypeError('takenBack is true (no longer to be done) or false (to be done after all).');
  return { problem: text(problem, 'problem'), acceptance: text(acceptance, 'acceptance'), gates: gates && JSON.parse(JSON.stringify(gates)), assignee, takenBack, reason: text(reason, 'reason')?.trim() };
}

/** How a task with these new tests is checked: by them, or without any, for this reason, by its review alone. */
export const policyFor = (gates, reason) => gates.length ? { mode: 'objective' } : { mode: 'review-only', reason };
export const sameTests = (one, other) => contentDigest(one) === contentDigest(other);

/**
 * The numbers of the text and the tests a task has after its change `revision`: those of an earlier change that left it
 * with exactly the same ones, else that revision. `before` is the task as given out and every change so far.
 */
export function revisionsOf(now, before, revision) {
  const text = before.findLast(was => was.problem === now.problem && was.acceptance === now.acceptance);
  const tests = before.findLast(was => sameTests(was.gates, now.gates));
  return { textRevision: text ? text.textRevision : revision, testsRevision: tests ? tests.testsRevision : revision };
}

/**
 * The newest change of every changed task. Works on any connection to the board, also a read-only one, and on boards
 * made before this table existed.
 */
export function latestChanges(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workflow_task_changes'").get()) return new Map();
  return new Map(db.prepare('SELECT task,body,max(revision) FROM workflow_task_changes GROUP BY task').all().map(row => [row.task, JSON.parse(row.body)]));
}

/** A task as given out, with the text and the tests it has now. */
export function asChanged(spec, change) {
  if (!change) return spec;
  const { problem, acceptance, gates, verificationPolicy } = change;
  const context = spec.context && { ...spec.context, ...(spec.context.requirement === spec.problem ? { requirement: problem } : {}), ...(spec.context.acceptance === spec.acceptance ? { acceptance } : {}) };
  return { ...spec, problem, acceptance, ...(gates ? { gates, verificationPolicy } : {}), ...(context ? { context } : {}) };
}

const testsOf = gates => gates.length ? gates.map(({ id, command, args }) => `- ${id}: ${[command, ...args].join(' ')}`).join('\n') : 'None: the review is the check.';
/** Everything the task says now; its tests only when they are part of what changed. */
const both = ({ problem, acceptance, gates, newTests }) => `The task:\n${problem}\n\nDone when:\n${acceptance}${newTests ? `\n\nIts tests:\n${testsOf(gates)}` : ''}`;
const why = reason => reason ? ` Why: ${reason.replace(/[.\s]+$/, '')}.` : '';
const many = ids => ids.length > 1 ? `${ids.slice(0, -1).join(', ')} and ${ids.at(-1)}` : ids[0];

/** What each member is told about a change, in words it can act on. `by` is who changed it. */
export const words = {
  who: by => by === 'root' ? 'The supervisor' : by,
  newText: (by, task, now, reason) => `${words.who(by)} changed the text of ${task.taskId}.${why(reason)} Only this text counts now${task.candidate ? ', and what was handed in for the earlier one is not looked at any more' : ''}.\n\n${both(now)}\n\nCheck what you have against it, go on from there, and hand in with a new submissionId.`,
  newTextToLead: (by, task, now, reason) => `${words.who(by)} changed the text of ${task.taskId}, which ${now.assignee ?? 'nobody'} has.${why(reason)}\n\n${both(now)}`,
  earlierText: (by, task, now, { handIn, stands, reviewed }, reason) => `${words.who(by)} gave ${task.taskId} a text back that it had before.${why(reason)} What was handed in for it, ${handIn.id}, counts again. ${
    stands === 'rejected' ? 'It came back with changes to make: go on from there, and hand in with a new submissionId.' : `${reviewed ? 'The reviewer accepted it, and its tests come next' : 'It is with the reviewer'}: there is nothing to do for you now.`}\n\n${both(now)}`,
  earlierTextToLead: (by, task, now, { handIn }, reason) => `${words.who(by)} gave ${task.taskId}, which ${now.assignee ?? 'nobody'} has, a text back that it had before.${why(reason)} What was handed in for it, ${handIn.id}, counts again.\n\n${both(now)}`,
  reviewAgain: (by, task, { handIn }) => `${words.who(by)} gave ${task.taskId} a text back that it had before, so what was handed in for it counts again: review ${handIn.id}${task.candidate ? `, not ${task.candidate.id}` : ''}.`,
  newTests: (by, task, now, { handIn, stands }, reason) => `${words.who(by)} changed the tests of ${task.taskId}.${why(reason)} The task itself is the same.${handIn ? ` ${handIn.id}, which was handed in, ${stands === 'review' ? 'is checked with these: there is nothing to do for you now' : 'still has changes to make'}.` : ''}\n\nIts tests:\n${testsOf(now.gates)}`,
  nothingToReview: (by, task, what) => `${words.who(by)} ${what.includes('taken_back') ? `took ${task.taskId} back` : `changed the text of ${task.taskId}`} after it was handed in to you. You need not review that hand-in${what.includes('taken_back') ? '' : '; a new one follows'}.`,
  handedOn: (by, task, now, inReview, reason) => `${words.who(by)} ${now.assignee ? `gave ${task.taskId} to ${now.assignee}` : `took ${task.taskId} from you`}.${why(reason)} Stop working on it.${inReview ? ' What you handed in stays with the reviewer.' : ''}`,
  yours: (by, task, now, last, reason) => `${words.who(by)} gave you ${task.taskId}${task.assignee === now.assignee ? ' again' : `, which ${task.assignee ?? 'nobody'} had`}.${why(reason)}\n\n${both(now)}${last ? `\n\nWhat was handed in last is candidate ${last}: read its files with factory_candidate_files and go on from them.` : ''}`,
  handedOnToLead: (by, task, now, reason) => `${words.who(by)} ${now.assignee ? `gave ${task.taskId}${task.assignee && task.assignee !== now.assignee ? ` from ${task.assignee}` : ''} to ${now.assignee}` : `took ${task.taskId} from ${task.assignee}, and nobody has it now. Give it to someone with factory_change_task {taskId:"${task.taskId}", assignee}, or take it back with {taskId:"${task.taskId}", takenBack:true}`}.${why(reason)}`,
  takenBack: (by, task, reason) => `${words.who(by)} took ${task.taskId} back: it is no longer to be done.${why(reason)} Stop working on it.`,
  takenBackToLead: (by, task, freed, reason) => `${words.who(by)} took ${task.taskId} back: it is no longer to be done.${why(reason)}${freed.length ? ` ${many(freed)} no longer ${freed.length > 1 ? 'wait' : 'waits'} for it.` : ''}`,
  goesOnWithout: (by, task, dependent) => `${words.who(by)} took ${task.taskId} back, so ${dependent} no longer waits for it. Do ${dependent} without it.`,
  broughtBack: (by, task, now, reason) => `${words.who(by)} brought ${task.taskId} back: it is to be done after all.${why(reason)}\n\n${both(now)}`,
  madeFrom: (by, task, now) => `${task.taskId} was accepted, and ${by === 'root' ? 'the supervisor' : by} wants it different now: ${now.taskId} is the new task made from it. Its accepted files are candidate ${task.candidate.id}: read them with factory_candidate_files and go on from them.`,
  madeFromToLead: (by, task, now) => `${words.who(by)} wants ${task.taskId} different, which was accepted. ${now.taskId} is the new task made from it, and ${now.assignee} has it.${now.parentTask ? ` ${now.parentTask} waits for it.` : ''}\n\n${both(now)}`,
  cameBackToNobody: task => `${task.taskId} came back from its review with changes to make, and nobody has it. Give it to someone with factory_change_task {taskId:"${task.taskId}", assignee}, or take it back with {taskId:"${task.taskId}", takenBack:true}.`,
  outdated: task => `The text of ${task.taskId} changed while you worked on it, so this hand-in was not taken. Nothing is lost: check your work against the new text, and hand in again with a new submissionId.\n\n${both(task)}`,
};
