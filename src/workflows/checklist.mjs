/**
 * A task's checklist: short items (for example the parts of "what counts as done") that its owner ticks off. The
 * owner sends the whole list each time, as with FLUJO's todo tool, Claude Code's task tools and Codex's plan tool.
 */
export const CHECKLIST_STATUSES = ['pending', 'in_progress', 'done', 'cancelled'];
export const CHECKLIST_ITEM_LIMIT = 100;
const ITEM_TEXT_LIMIT = 500;
const WORDS = { todo: 'pending', open: 'pending', not_started: 'pending', waiting: 'pending', new: 'pending',
  inprogress: 'in_progress', in_progress: 'in_progress', doing: 'in_progress', active: 'in_progress', working: 'in_progress', started: 'in_progress', wip: 'in_progress',
  complete: 'done', completed: 'done', finished: 'done', resolved: 'done', closed: 'done', checked: 'done', ok: 'done',
  canceled: 'cancelled', dropped: 'cancelled', skipped: 'cancelled', removed: 'cancelled', abandoned: 'cancelled', wont_do: 'cancelled' };
const key = text => text.trim().replace(/\s+/g, ' ').toLowerCase();

export function checklistStatus(value) {
  const word = typeof value === 'string' ? value.trim().toLowerCase().replace(/[\s-]+/g, '_') : '';
  const status = CHECKLIST_STATUSES.includes(word) ? word : WORDS[word];
  if (!status) throw new TypeError(`Invalid checklist status${word ? ` "${String(value).slice(0, 40)}"` : ''}. Use one of: ${CHECKLIST_STATUSES.join(', ')}.`);
  return status;
}

function itemText(value) {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError('Each checklist item needs its text.');
  const text = value.trim().replace(/\s+/g, ' ');
  if (text.length > ITEM_TEXT_LIMIT) throw new TypeError(`Keep each checklist item under ${ITEM_TEXT_LIMIT} characters.`);
  return text;
}

/** The items a task is assigned with: unique short texts. */
export function assignedChecklist(items) {
  if (items === undefined || items === null) return undefined;
  if (!Array.isArray(items)) throw new TypeError('checklist is a list of short texts.');
  const texts = items.map(item => itemText(typeof item === 'object' && item ? item.content ?? item.text : item));
  if (texts.length > CHECKLIST_ITEM_LIMIT) throw new TypeError(`A checklist has at most ${CHECKLIST_ITEM_LIMIT} items; split the task instead.`);
  if (new Set(texts.map(key)).size !== texts.length) throw new TypeError('Checklist items must differ from each other.');
  return texts.length ? texts : undefined;
}

/**
 * The owner's new list. Items given out with the task that the owner left out are kept with their last status
 * rather than lost, and named in `kept`, so the reviewer still sees them.
 */
export function updatedChecklist(assigned = [], previous = [], items) {
  if (!Array.isArray(items) || !items.length) throw new TypeError('items is the whole checklist: a list of {content, status}.');
  if (items.length > CHECKLIST_ITEM_LIMIT) throw new TypeError(`A checklist has at most ${CHECKLIST_ITEM_LIMIT} items.`);
  const next = [], seen = new Set();
  for (const item of items) {
    const content = itemText(typeof item === 'string' ? item : item?.content ?? item?.text);
    if (seen.has(key(content))) continue;
    seen.add(key(content));
    next.push({ content, status: checklistStatus(typeof item === 'string' ? 'pending' : item?.status ?? 'pending') });
  }
  const kept = [];
  for (const content of assigned) {
    if (seen.has(key(content))) continue;
    kept.push(content);
    next.push({ content, status: previous.find(item => key(item.content) === key(content))?.status ?? 'pending' });
  }
  if (next.length > CHECKLIST_ITEM_LIMIT) throw new TypeError(`A checklist has at most ${CHECKLIST_ITEM_LIMIT} items.`);
  return { items: next, kept };
}

/** "3 of 5 done": cancelled items do not count, open items are the pending and in-progress ones. */
export function checklistSummary(items) {
  const counted = items.filter(item => item.status !== 'cancelled');
  const done = counted.filter(item => item.status === 'done').length, cancelled = items.length - counted.length;
  return { items, done, total: counted.length, open: counted.filter(item => item.status !== 'done').map(item => item.content),
    summary: `${done} of ${counted.length} done${cancelled ? `, ${cancelled} cancelled` : ''}` };
}
