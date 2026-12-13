import { unreadCounts } from './team-messages.mjs';

// An earlier attempt at a planned part, replaced by a later one, is no longer anyone's open work.
const isOpen = task => !['accepted', 'delivered'].includes(task.status) && !(task.part && !task.part.current);

/**
 * What the board holds for one agent right now: how much is still open for it (its own tasks, and while its lead's
 * job is open, that too), what it can do now (including reading new mail), and a fingerprint that changes with any
 * progress. A local worker's runner and an in-process host both wake an agent from this, and stop it once `open` is 0.
 */
export function memberBoard(workflow, agentId) {
  const tasks = workflow.listTasks();
  const mine = tasks.filter(task => task.assignee === agentId || task.reviewerId === agentId);
  // A member of a lead's team stays while the lead's own work is open: the lead hands out its tasks, and any fixes, later.
  const lead = workflow.db.prepare('SELECT p.id, p.role FROM cells c JOIN cells p ON p.id = c.parent_id WHERE c.id = ?').get(agentId);
  const team = lead?.role === 'coordinator' && lead.id !== 'root' ? tasks.filter(task => task.assignee === lead.id && isOpen(task)) : [];
  const unread = unreadCounts(workflow.db)[agentId] ?? 0;
  const actions = [...workflow.nextActions(agentId, tasks), ...(unread ? [{ action: 'read_messages', unread }] : [])];
  return {
    open: mine.filter(isOpen).length + team.length,
    actions,
    unread,
    // The actions are part of it, so a lead wakes once all its child tasks are accepted and it can integrate them.
    fingerprint: JSON.stringify([mine.map(task => [task.taskId, task.status, task.candidate?.id ?? null, task.review?.candidateId ?? null, task.paused]), actions]),
  };
}

/** The reason an agent is woken, in words it can act on. */
export function wakeReason(actions) {
  return actions.map(item => item.action === 'read_messages'
    ? `${item.unread} unread message${item.unread === 1 ? '' : 's'} (read with factory_inbox)` : `${item.action} ${item.taskId}`).join(', ');
}
