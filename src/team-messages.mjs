import { randomBytes, createHash } from 'node:crypto';

/**
 * Messages between the agents of a local team and their supervisor (root). Every message is one row of the board's
 * `messages` table per recipient, so a message to the whole team is one row for each member; whether a recipient has
 * read it lives in `message_reads`, a table older releases simply ignore.
 *
 * Who may message whom (the default rule of flujo-app/FACTORY#46 item 5, plus item 7):
 * - anyone in the same team: a lead and the agents directly under it, or agents under the same parent;
 * - leads with other leads;
 * - anyone with root, the supervisor, both ways.
 * A worker never reaches another team.
 */
export const MESSAGE_KINDS = ['question', 'answer', 'progress', 'blocker', 'handoff'];
/** How much of one message the inbox shows at once, so a long one never fills its reader's context. Nothing is cut away: the reader reads on. */
const SHOWN_CHARACTERS = 20000;
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const MENTION = /(?:^|[^A-Za-z0-9_.-])@([A-Za-z0-9][A-Za-z0-9_.-]{0,127})/g;
const KIND_WORDS = { ask: 'question', q: 'question', reply: 'answer', response: 'answer', update: 'progress', status: 'progress',
  blocked: 'blocker', stuck: 'blocker', problem: 'blocker', hand_off: 'handoff', 'hand-off': 'handoff', handover: 'handoff' };
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const short = value => createHash('sha256').update(String(value)).digest('hex').slice(0, 24);

function cells(db) { return db.prepare("SELECT id,parent_id,role,status FROM cells WHERE status='ready' ORDER BY id").all(); }
const teamsOf = cell => cell.id === 'root' ? ['root'] : [cell.parent_id, ...(cell.role === 'coordinator' ? [cell.id] : [])];

/** Whether `sender` may message `recipient` (cells as stored on the board). */
export function mayMessage(sender, recipient) {
  if (!sender || !recipient || sender.id === recipient.id) return false;
  if (sender.id === 'root' || recipient.id === 'root') return true;
  const theirs = teamsOf(recipient);
  if (teamsOf(sender).some(team => theirs.includes(team))) return true;
  return sender.role === 'coordinator' && recipient.role === 'coordinator';
}

/** Everyone a message to "team" reaches: root reaches every agent, a lead its own team, anyone else its lead and team-mates. */
export function teamOf(all, sender) {
  if (sender.id === 'root') return all.filter(cell => cell.id !== 'root');
  if (sender.role === 'coordinator') return all.filter(cell => cell.parent_id === sender.id);
  return all.filter(cell => cell.id !== sender.id && (cell.parent_id === sender.parent_id || cell.id === sender.parent_id));
}

/** The agents this sender may message, for error messages and the instructions. */
export function reachableFrom(db, senderId) {
  const all = cells(db), sender = all.find(cell => cell.id === senderId);
  return sender ? all.filter(cell => mayMessage(sender, cell)).map(cell => cell.id) : [];
}

function messageKind(value) {
  if (value === undefined || value === null || value === '') return undefined;
  const word = String(value).trim().toLowerCase().replace(/\s+/g, '_');
  const kind = MESSAGE_KINDS.includes(word) ? word : KIND_WORDS[word];
  if (!kind) fail('MESSAGE_KIND', `Unknown message kind "${String(value).slice(0, 40)}". Use one of: ${MESSAGE_KINDS.join(', ')}.`);
  return kind;
}

/** A recipient as an agent might write it: an id, agent:<id>, @id, team, root or lead. */
function recipientsFor(db, sender, named) {
  const all = cells(db);
  const raw = typeof named === 'string' ? named.trim().replace(/^(agent|cell):/i, '').replace(/^@/, '') : '';
  const word = raw.toLowerCase();
  if (['team', 'all', 'everyone', 'everybody'].includes(word)) {
    const team = teamOf(all, sender);
    if (!team.length) fail('MESSAGE_SCOPE', 'Your team has no one else in it to message.');
    return { audience: 'team', recipients: team };
  }
  let id = raw;
  if (['root', 'supervisor'].includes(word)) id = 'root';
  else if (['lead', 'leader', 'orchestrator', 'coordinator'].includes(word)) {
    id = sender.role === 'coordinator' || sender.id === 'root' ? null : sender.parent_id;
    if (!id) fail('MESSAGE_SCOPE', 'You lead your team yourself: name an agent, "team" or "root".');
  }
  const recipient = all.find(cell => cell.id === id);
  if (!recipient || !mayMessage(sender, recipient)) {
    const reach = all.filter(cell => mayMessage(sender, cell)).map(cell => cell.id);
    fail('MESSAGE_SCOPE', `${recipient ? `You may not message ${id}: workers only reach their own team, leads and root.` : `Unknown recipient${raw ? ` "${raw.slice(0, 60)}"` : ''}.`} You may message: ${['team', ...reach].join(', ')}.`);
  }
  return { audience: 'direct', recipients: [recipient] };
}

function hasTable(db, name) { return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)); }
const readsTable = db => hasTable(db, 'message_reads');

/** The messages to or from one agent with this id. Ids are only unique per sender, so there can be one from each of several. */
function findMessages(db, agentId, id) {
  return db.prepare("SELECT sender,message_id,recipient FROM messages WHERE (recipient=? OR sender=?) AND (message_id=? OR json_extract(payload,'$.groupId')=?)").all(agentId, agentId, id, id);
}

/**
 * Sends one message for `senderId`. `recipient` is an agent id, "team", "root" or "lead"; with `replyTo` and no
 * recipient the reply goes to whoever sent the original. A retry with the same `messageId` is not delivered twice.
 */
export function sendTeamMessage(control, senderId, input = {}) {
  const db = control.db;
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('INVALID', 'Give the message as {recipient, text}.');
  // Open models often nest the message or call the text something else.
  const nested = input.message && typeof input.message === 'object' && !Array.isArray(input.message) ? input.message : {};
  const text = [input.text, typeof input.message === 'string' ? input.message : undefined, nested.text, nested.body, input.body].find(value => typeof value === 'string' && value.trim());
  if (!text) fail('INVALID', 'The message needs its text.');
  const kind = messageKind(input.kind ?? nested.kind);
  const replyTo = input.replyTo ?? nested.replyTo;
  const sender = cells(db).find(cell => cell.id === senderId);
  if (!sender) fail('MESSAGE_SCOPE', `${senderId} is not a ready agent of this team.`);
  const explicit = input.recipient ?? input.to ?? nested.recipient ?? nested.to;
  let original = null;
  if (replyTo !== undefined && replyTo !== null && replyTo !== '') {
    if (typeof replyTo !== 'string' || !ID.test(replyTo)) fail('INVALID', 'replyTo must be the messageId of a message you received.');
    const found = findMessages(db, senderId, replyTo);
    if (!found.length) fail('MESSAGE_REPLY', `There is no message ${replyTo} to or from you. See factory_inbox {unreadOnly:false} for the ids.`);
    // The message of whoever the reply goes to; without a recipient there must be only one sender it can go back to.
    const senders = [...new Set(found.filter(row => row.sender !== senderId).map(row => row.sender))];
    if (explicit == null && senders.length > 1) fail('MESSAGE_REPLY', `${senders.join(' and ')} each sent you a message ${replyTo}: name the recipient of your answer.`);
    const to = explicit == null ? senders[0] : recipientsFor(db, sender, explicit).recipients[0].id;
    original = found.find(row => row.sender === to) ?? found[0];
  }
  const named = explicit ?? (original ? (original.sender === senderId ? original.recipient : original.sender) : undefined);
  if (named === undefined) fail('INVALID', 'Name the recipient: an agent id, "team", "lead" or "root".');
  const { audience, recipients } = recipientsFor(db, sender, named);
  if (input.taskId !== undefined && !db.prepare('SELECT 1 FROM tasks WHERE id=?').get(String(input.taskId))) fail('INVALID', `There is no task ${String(input.taskId).slice(0, 60)}.`);
  const known = new Set(cells(db).map(cell => cell.id));
  const mentions = [...new Set([...text.matchAll(MENTION)].map(match => match[1].replace(/[.]+$/, '')).filter(id => known.has(id)))];
  const given = input.messageId ?? nested.messageId;
  if (given !== undefined && (typeof given !== 'string' || !ID.test(given))) fail('INVALID', 'messageId must be a short id of letters, digits, dot, dash or underscore.');
  const base = given ?? `m-${control.clock().toString(36)}-${randomBytes(4).toString('hex')}`;
  const payload = { text, ...(kind ? { kind } : {}), ...(original ? { replyTo: original.message_id } : {}), audience,
    ...(audience === 'team' ? { groupId: base } : {}), ...(mentions.length ? { mentions } : {}), ...(input.taskId !== undefined ? { taskId: String(input.taskId) } : {}) };
  const rowId = recipient => audience === 'direct' ? base : `${base}.${recipient}`.length <= 128 ? `${base}.${recipient}` : `${base.slice(0, 40)}.${short(base + recipient)}`;
  const delivered = control.transaction(() => {
    const rows = recipients.map(recipient => {
      const result = control.sendMessage({ sender: senderId, messageId: rowId(recipient.id), recipient: recipient.id, payload });
      return { recipient: recipient.id, messageId: rowId(recipient.id), duplicate: result.duplicate };
    });
    keepMailCounts(db);
    return rows;
  });
  return { messageId: base, audience, delivered: delivered.map(item => item.recipient), duplicate: delivered.every(item => item.duplicate),
    ...(mentions.length ? { mentions } : {}), ...(kind ? { kind } : {}) };
}

/** Whether `at` is in the middle of one character, such as an emoji, that takes two places in a text. */
const insideCharacter = (text, at) => at > 0 && /^[\uD800-\uDBFF][\uDC00-\uDFFF]$/.test(text.slice(at - 1, at + 1));

/** `length` characters of a message from `offset` on. Unless that is all of it, with how long it is and how to read on. */
export function messagePart(text, { messageId, from, offset = 0, length = SHOWN_CHARACTERS }) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > text.length) fail('INVALID', `offset is where to read on, from 0 to ${text.length}, the length of this message.`);
  if (!Number.isSafeInteger(length) || length < 1) fail('INVALID', 'length is how many characters to show, at least 1.');
  const start = insideCharacter(text, offset) ? offset - 1 : offset;
  let end = Math.min(text.length, offset + length);
  if (insideCharacter(text, end)) end += 1;
  if (start === 0 && end === text.length) return { text };
  return { text: text.slice(start, end), offset: start, size: text.length, done: end === text.length,
    ...(end < text.length ? { nextOffset: end, readOn: `This message has ${text.length} characters, and these are ${start} to ${end}. Read on with factory_inbox {messageId:"${messageId}", from:"${from}", offset:${end}}.` } : {}) };
}

function entry(row, cellId, part) {
  let payload; try { payload = JSON.parse(row.payload); } catch { payload = {}; }
  const plain = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : { text: String(payload) };
  return { messageId: row.message_id, from: row.sender, to: plain.audience === 'team' ? 'team' : row.recipient,
    ...messagePart(typeof plain.text === 'string' ? plain.text : JSON.stringify(plain), { ...part, messageId: row.message_id, from: row.sender }), ...(plain.kind ? { kind: plain.kind } : {}),
    ...(plain.replyTo ? { replyTo: plain.replyTo } : {}), ...(plain.groupId ? { groupId: plain.groupId } : {}),
    ...(plain.taskId ?? row.task_id ? { taskId: plain.taskId ?? row.task_id } : {}),
    ...(plain.mentions?.length ? { mentions: plain.mentions, mentioned: plain.mentions.includes(cellId) } : {}),
    sentAt: new Date(row.created).toISOString(), read: row.read_at !== null && row.read_at !== undefined };
}

/**
 * The mail of each agent (and root) that has any: how many messages are `unread`, and the `latest` one. Messages and read
 * marks are only ever added, so the board keeps what was counted so far and only newer rows are counted here: a look
 * costs the same however much was said. A writer that keeps no count (an older release) is caught up with by the next look.
 */
export function mailCounts(db) {
  const kept = hasTable(db, 'workflow_mail') ? db.prepare('SELECT body FROM workflow_mail WHERE id=1').get() : undefined;
  const { messages, reads, agents } = kept ? JSON.parse(kept.body) : { messages: 0, reads: 0, agents: [] };
  // Read marks first: a message marked meanwhile is then unread for one more look, and never counts below zero.
  const read = readsTable(db) ? db.prepare('SELECT recipient,count(*) AS n,max(rowid) AS last FROM message_reads WHERE rowid>? GROUP BY recipient').all(reads) : [];
  const sent = db.prepare('SELECT recipient,count(*) AS n,max(rowid) AS last FROM messages WHERE rowid>? GROUP BY recipient').all(messages);
  const mail = new Map(agents.map(([agent, unread, latest]) => [agent, { unread, latest }]));
  for (const { recipient, n, last } of sent) mail.set(recipient, { unread: (mail.get(recipient)?.unread ?? 0) + n, latest: last });
  for (const { recipient, n } of read) mail.get(recipient).unread -= n;
  return { mail, counted: { messages: Math.max(messages, ...sent.map(row => row.last)), reads: Math.max(reads, ...read.map(row => row.last)) } };
}

/** Keeps the counts on the board. Call it in the transaction that added a message or a read mark. */
export function keepMailCounts(db) {
  if (!hasTable(db, 'workflow_mail')) return;
  const { mail, counted } = mailCounts(db);
  db.prepare('INSERT INTO workflow_mail VALUES(1,?) ON CONFLICT(id) DO UPDATE SET body=excluded.body')
    .run(JSON.stringify({ ...counted, agents: [...mail].map(([agent, { unread, latest }]) => [agent, unread, latest]) }));
}

/** How many unread messages each agent (and root) has. */
export function unreadCounts(db) {
  return Object.fromEntries([...mailCounts(db).mail].filter(([, { unread }]) => unread > 0).map(([agent, { unread }]) => [agent, unread]));
}

/**
 * The inbox of one agent: unread messages by default, oldest first, those that @mention it first. `markRead`
 * (true by default) marks what is returned as read; a list of message ids marks just those; false leaves them unread.
 * `messageId` reads that message, read or not, from `offset` on: a long one arrives in parts of `length` characters.
 */
export function readTeamInbox(control, cellId, { unreadOnly = true, markRead = true, limit = 50, from, messageId, offset, length } = {}) {
  const db = control.db;
  if (!ID.test(cellId ?? '')) fail('INVALID', 'Unknown agent.');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) fail('INVALID', 'limit is 1 to 200.');
  if (typeof unreadOnly !== 'boolean') fail('INVALID', 'unreadOnly is true or false.');
  if (!(typeof markRead === 'boolean' || Array.isArray(markRead) && markRead.every(id => typeof id === 'string'))) fail('INVALID', 'markRead is true, false or a list of message ids.');
  if (offset !== undefined && messageId === undefined) fail('INVALID', 'offset reads on in one message: name its messageId.');
  const reads = readsTable(db);
  const rows = db.prepare(`SELECT m.*, ${reads ? 'r.read_at' : 'NULL'} AS read_at FROM messages m ${reads ? 'LEFT JOIN message_reads r ON r.sender=m.sender AND r.message_id=m.message_id' : ''}
    WHERE m.recipient=? ${messageId ? 'AND m.message_id=?' : unreadOnly && reads ? 'AND r.read_at IS NULL' : ''} ${from ? 'AND m.sender=?' : ''} ORDER BY m.created, m.message_id`).all(...[cellId, ...(messageId ? [messageId] : []), ...(from ? [from] : [])]);
  if (messageId && !rows.length) fail('MESSAGE_UNKNOWN', `There is no message ${messageId}${from ? ` from ${from}` : ''} to you. See factory_inbox {unreadOnly:false} for the ids.`);
  const all = rows.map(row => entry(row, cellId, { offset, length }));
  const shown = [...all.filter(message => message.mentioned), ...all.filter(message => !message.mentioned)].slice(0, limit);
  // Ids are only unique per sender: what is shown is marked exactly, and an id in a list stands for every message that has it.
  const marking = markRead === true ? shown.map(message => message.messageId) : Array.isArray(markRead) ? markRead : [];
  let marked = 0;
  if (marking.length && reads) control.transaction(() => {
    const at = control.clock();
    const byId = db.prepare('SELECT sender,message_id FROM messages WHERE recipient=? AND message_id=?');
    const exact = markRead === true ? shown.map(message => ({ sender: message.from, message_id: message.messageId })) : [...new Set(marking)].flatMap(id => byId.all(cellId, id));
    for (const row of exact) {
      marked += db.prepare('INSERT OR IGNORE INTO message_reads(sender,message_id,recipient,read_at) VALUES(?,?,?,?)').run(row.sender, row.message_id, cellId, at).changes;
    }
    if (marked) {
      control.event('messages_read', cellId, { count: marked, messageIds: [...new Set(marking)].slice(0, 50) });
      keepMailCounts(db);
    }
  });
  const unread = unreadCounts(db)[cellId] ?? 0;
  return { messages: shown.map(message => marking.includes(message.messageId) ? { ...message, read: true } : message), unread,
    ...(all.length > shown.length ? { more: all.length - shown.length } : {}) };
}
