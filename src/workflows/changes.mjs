/**
 * Changing a task that is already given out (factory_change_task): its text, who has it, or whether it is still to be
 * done. The task as it was given out is never overwritten, so retrying the original factory_assign still finds it.
 * Each change is one row of `workflow_task_changes` with the task as it stands after it: the newest row counts, and the
 * earlier texts stay readable (`FactoryWorkflow.taskHistory`).
 */

/** Core statuses of a task nothing waits for any more: accepted, delivered, or taken back. */
export const NOT_WAITED_FOR = ['verified', 'delivered', 'cancelled'];

const text = (value, name) => {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${name} is the new text; leave it out to keep the one it has.`);
  return value;
};

/** What factory_change_task was asked for, checked. */
export function changeInput({ problem, acceptance, assignee, takenBack, reason } = {}) {
  if ([problem, acceptance, assignee, takenBack].every(value => value === undefined)) throw new TypeError('Say what changes: problem or acceptance (the text), assignee (who has it, null for nobody) or takenBack.');
  if (assignee !== undefined && assignee !== null && typeof assignee !== 'string') throw new TypeError('assignee is an agent id, or null for nobody.');
  if (takenBack !== undefined && typeof takenBack !== 'boolean') throw new TypeError('takenBack is true (no longer to be done) or false (to be done after all).');
  return { problem: text(problem, 'problem'), acceptance: text(acceptance, 'acceptance'), assignee, takenBack, reason: text(reason, 'reason')?.trim() };
}

/**
 * The newest change of every changed task. Works on any connection to the board, also a read-only one, and on boards
 * made before this table existed.
 */
export function latestChanges(db) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workflow_task_changes'").get()) return new Map();
  return new Map(db.prepare('SELECT task,body,max(revision) FROM workflow_task_changes GROUP BY task').all().map(row => [row.task, JSON.parse(row.body)]));
}

/** A task as given out, with the text it has now. */
export function withCurrentText(spec, change) {
  if (!change?.textRevision) return spec;
  const { problem, acceptance } = change;
  const context = spec.context && { ...spec.context, ...(spec.context.requirement === spec.problem ? { requirement: problem } : {}), ...(spec.context.acceptance === spec.acceptance ? { acceptance } : {}) };
  return { ...spec, problem, acceptance, ...(context ? { context } : {}) };
}

const both = ({ problem, acceptance }) => `The task:\n${problem}\n\nDone when:\n${acceptance}`;
const why = reason => reason ? ` Why: ${reason.replace(/[.\s]+$/, '')}.` : '';
const many = ids => ids.length > 1 ? `${ids.slice(0, -1).join(', ')} and ${ids.at(-1)}` : ids[0];

/** What each member is told about a change, in words it can act on. `by` is who changed it. */
export const words = {
  who: by => by === 'root' ? 'The supervisor' : by,
  newText: (by, task, now, reason) => `${words.who(by)} changed the text of ${task.taskId}.${why(reason)} Only this text counts now${task.candidate ? ', and what was handed in for the earlier one is not looked at any more' : ''}.\n\n${both(now)}\n\nCheck what you have against it, go on from there, and hand in with a new submissionId.`,
  newTextToLead: (by, task, now, reason) => `${words.who(by)} changed the text of ${task.taskId}, which ${now.assignee ?? 'nobody'} has.${why(reason)}\n\n${both(now)}`,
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
