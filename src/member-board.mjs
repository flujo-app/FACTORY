import { mailCounts } from './team-messages.mjs';

// An earlier attempt at a planned part, replaced by a later one, is no longer anyone's open work.
const isOpen = task => !['accepted', 'delivered', 'cancelled'].includes(task.status) && !(task.part && !task.part.current);

/**
 * What the board holds for one agent right now: how much is still open for it (its own tasks, and while its lead's
 * job is open, that too), what it can do now (including reading new mail), and a fingerprint that changes with any
 * progress. A local worker's runner and an in-process host both wake an agent from this, and stop it once `open` is 0.
 * It is read as one moment: a hand-in by another process halfway would show a task to review without what to review.
 */
export function memberBoard(workflow, agentId) { return workflow.control.snapshot(() => readMemberBoard(workflow, agentId, readBoard(workflow))); }

/** What every look at a board needs of it, read once for all its agents. */
export function readBoard(workflow) {
  const cells = workflow.db.prepare("SELECT c.id,c.role,c.status,p.id AS leadId,p.role AS leadRole FROM cells c LEFT JOIN cells p ON p.id=c.parent_id ORDER BY c.rowid").all();
  return { tasks: workflow.listTasks(), cells: new Map(cells.map(cell => [cell.id, cell])), mail: mailCounts(workflow.db).mail };
}

/** How many tasks are still open for one agent. */
export function openFor({ tasks, cells }, agentId) {
  // A member of a lead's team stays while the lead's own work is open: the lead hands out its tasks, and any fixes, later.
  const { leadId, leadRole } = cells.get(agentId) ?? {}, inTeam = leadRole === 'coordinator' && leadId !== 'root';
  return tasks.filter(task => isOpen(task) && (task.assignee === agentId || task.reviewerId === agentId)).length
    + (inTeam ? tasks.filter(task => isOpen(task) && task.assignee === leadId).length : 0);
}

export function readMemberBoard(workflow, agentId, board) {
  const { tasks, mail } = board, { unread = 0, latest = null } = mail.get(agentId) ?? {};
  const mine = tasks.filter(task => task.assignee === agentId || task.reviewerId === agentId);
  const actions = [...workflow.nextActions(agentId, tasks), ...(unread ? [{ action: 'read_messages', unread }] : [])];
  return {
    open: openFor(board, agentId),
    actions,
    unread,
    // The actions are part of it, so a lead wakes once all its child tasks are accepted and it can integrate them.
    // So is the latest message: one read and one new is the same number of unread messages, but it is new mail.
    fingerprint: JSON.stringify([mine.map(task => [task.taskId, task.status, task.candidate?.id ?? null, task.review?.candidateId ?? null, task.paused]), actions, latest]),
  };
}

/** The reason an agent is woken, in words it can act on. */
export function wakeReason(actions) {
  return actions.map(item => item.action === 'read_messages'
    ? `${item.unread} unread message${item.unread === 1 ? '' : 's'} (read with factory_inbox)` : `${item.action} ${item.taskId}`).join(', ');
}
