import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Factory } from '../src/public-sdk.mjs';
import { tempDir } from './support/temp-dir.mjs';

const mcp = fileURLToPath(new URL('../bin/factory-mcp.mjs', import.meta.url));
// The gate passes only when the handed-in page says hello.
const gate = { id: 'says-hello', command: '$node', args: ['-e', "if(!require('fs').readFileSync('index.html','utf8').includes('hello'))process.exit(1)"], adapter: 'exit-code', scope: 'development' };

// The default layout: the board and the builder's work share one folder, so that folder holds more than the handed-in files.
async function team(t, prefix) {
  const dir = tempDir(prefix), database = join(dir, 'team.sqlite');
  // Each agent's own board server runs in the shared folder, as a started worker's does.
  new Factory(database).createSwarm({ mission: 'Write a page', agents: [{ id: 'builder' }, { id: 'reviewer', role: 'verifier' }] });
  const connect = async (...actor) => {
    const client = new Client({ name: `gates-${actor[1] ?? 'root'}`, version: '1.0.0' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [mcp, database, ...actor], cwd: dir }));
    t.after(() => client.close());
    const call = async (name, args) => {
      const reply = await client.callTool({ name, arguments: args });
      if (reply.isError) throw new Error(reply.content[0].text);
      return JSON.parse(reply.content[0].text);
    };
    return Object.assign(call, { instructions: client.getInstructions() });
  };
  return { dir, root: await connect(), builder: await connect('--actor', 'builder'), reviewer: await connect('--actor', 'reviewer') };
}
async function handIn({ dir, root, builder, reviewer }, page, submissionId) {
  writeFileSync(join(dir, 'index.html'), page);
  await builder('factory_submit_workspace', { taskId: 'page', submissionId, paths: ['index.html'], summary: 'The page.' });
  await reviewer('factory_review', { candidateId: submissionId, accepted: true, rationale: 'Reads well.' });
  return (await root('factory_workflow', { action: 'get', taskId: 'page' })).status;
}

test('objective gates: root runs a gate on handed-in files without a cwd and the task is accepted', async t => {
  const f = await team(t, 'factory-objective-gates-pass-');
  assert.match(f.root.instructions, /factory_verification \{action:'run', candidateId, gateId\}/, 'the supervisor is told to run the gates');
  await f.root('factory_assign', { taskId: 'page', assignee: 'builder', problem: 'Write the page', acceptance: 'It says hello', verificationPolicy: { mode: 'objective' }, gates: [gate] });
  assert.equal(await handIn(f, '<p>hello</p>', 'page-1'), 'verification');
  assert.equal((await f.builder('factory_workflow', { action: 'next' })).actions.length, 0, 'no worker can move the task on');
  await assert.rejects(f.builder('factory_verification', { action: 'run', candidateId: 'page-1', gateId: 'says-hello' }), /trusted supervisor/);
  const run = await f.root('factory_verification', { action: 'run', candidateId: 'page-1', gateId: 'says-hello' });
  assert.equal(run.status, 'completed');
  assert.equal(run.result.outcome, 'passed', run.result.reason);
  assert.equal(run.runId, 'page-1-says-hello');
  assert.ok(existsSync(join(f.dir, 'workflow-runs', 'page-1-says-hello', 'candidate', 'index.html')), 'the gate ran on a fresh copy of the handed-in files');
  assert.equal((await f.root('factory_workflow', { action: 'get', taskId: 'page' })).status, 'accepted');
  const again = await f.root('factory_verification', { action: 'run', candidateId: 'page-1', gateId: 'says-hello' });
  assert.deepEqual([again.status, again.result.runId], ['completed', 'page-1-says-hello'], 'asking again picks up the first run');
});

test('objective gates: a failing gate sends the work back to its builder', async t => {
  const f = await team(t, 'factory-objective-gates-fail-');
  await f.root('factory_assign', { taskId: 'page', assignee: 'builder', problem: 'Write the page', acceptance: 'It says hello', verificationPolicy: { mode: 'objective' }, gates: [gate] });
  assert.equal(await handIn(f, '<p>goodbye</p>', 'page-1'), 'verification');
  const run = await f.root('factory_verification', { action: 'run', candidateId: 'page-1', gateId: 'says-hello' });
  assert.deepEqual([run.status, run.result.outcome], ['completed', 'failed']);
  assert.equal((await f.root('factory_workflow', { action: 'get', taskId: 'page' })).status, 'revision_required');
  assert.ok((await f.builder('factory_workflow', { action: 'next' })).actions.length > 0, 'the builder has work again');
});
