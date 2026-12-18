/**
 * Every table of a control database with its exact columns: the one list for whoever checks a database before using it.
 * A table added in control.mjs is added here too (test/control-tables.test.mjs compares the two).
 */
export const CONTROL_TABLES = Object.freeze({
  cells: 'id,parent_id,depth,role,allocation,spent,status,purpose,heartbeat',
  control: 'id,epoch,status,policy',
  effect_bindings: 'target,effect_key',
  effects: 'key,scope,scope_id,task_id,owner,owner_epoch,control_epoch,kind,request_digest,state,receipt,created,updated',
  events: 'seq,type,subject,details,observed',
  integrations: 'project_id,owner,epoch,token_hash,expires,control_epoch',
  message_reads: 'sender,message_id,recipient,read_at',
  messages: 'sender,message_id,recipient,task_id,attempt,payload,digest,created',
  tasks: 'id,project_id,branch,specification,spec_digest,status,owner,epoch,token_hash,expires,control_epoch,candidate,review',
});
/** Tables a database of an older release lacks until it is opened for a change (message_reads: before 0.17.0). */
const ADDED_LATER = new Set(['message_reads']);

/** Whether a database has exactly the control tables and `others` (names only), and nothing else. It only reads. */
export function hasControlTables(db, others = []) {
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(row => row.name);
  return others.every(name => names.includes(name))
    && Object.keys(CONTROL_TABLES).every(name => names.includes(name) || ADDED_LATER.has(name))
    && names.every(name => others.includes(name) || Object.hasOwn(CONTROL_TABLES, name)
      && db.prepare(`PRAGMA table_info(${name})`).all().map(row => row.name).join(',') === CONTROL_TABLES[name]);
}
