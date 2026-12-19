import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { FactoryControl } from '../src/control.mjs';
import { CONTROL_TABLES, hasControlTables } from '../src/control-tables.mjs';
import { refuseMixedModelStepSchema, requireModelStepSchema } from '../src/model-step-contract.mjs';
import { initializeOriginalModelStepSchema } from '../src/original-model-step-journal.mjs';
import { tempDir } from './support/temp-dir.mjs';

const database = () => join(tempDir('factory-control-tables-'), 'control.sqlite');
function control(t) { const value = new FactoryControl(database()); t.after(() => value.close()); return value; }

test('the list of control tables is what a new database has, table by table and column by column', t => {
  const { db } = control(t);
  const made = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(row => row.name);
  assert.deepEqual(Object.fromEntries(made.sort().map(name => [name, db.prepare(`PRAGMA table_info(${name})`).all().map(row => row.name).join(',')])), { ...CONTROL_TABLES });
});

test('a database made before message read marks is accepted; anything else unexpected is refused', () => {
  for (const [accepted, change] of [
    [true, ''],
    [true, 'DROP TABLE message_reads'],
    [false, 'DROP TABLE message_reads; CREATE TABLE message_reads(sender,message_id,recipient)'],
    [false, 'ALTER TABLE message_reads ADD COLUMN more'],
    [false, 'ALTER TABLE tasks ADD COLUMN more'],
    [false, 'DROP TABLE messages'],
    [false, 'CREATE TABLE more(id)'],
  ]) {
    const value = new FactoryControl(database());
    try { if (change) value.db.exec(change); assert.equal(hasControlTables(value.db), accepted, change); } finally { value.close(); }
  }
  const empty = new DatabaseSync(':memory:');
  try { assert.equal(hasControlTables(empty), false); } finally { empty.close(); }
});

test('the model-step journal takes a database with and without message read marks, and refuses any other table', t => {
  const value = control(t);
  value.initialize({ mission: 'Journal', budgetCents: 0, maxDepth: 1, maxWorkers: 1 });
  value.pause();
  assert.equal(initializeOriginalModelStepSchema(value).schemaVersion, 3);
  requireModelStepSchema(value);
  value.db.exec('ALTER TABLE message_reads RENAME TO other');
  assert.throws(() => requireModelStepSchema(value), { code: 'MODEL_STEP_SCHEMA_REQUIRED' });
  value.db.exec('DROP TABLE other');
  requireModelStepSchema(value);
  value.db.exec('CREATE TABLE message_reads(sender,message_id)');
  assert.throws(() => refuseMixedModelStepSchema(value, 3), { code: 'MODEL_STEP_SCHEMA_REQUIRED' });
});
