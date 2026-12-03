import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Factory } from '../src/public-sdk.mjs';
import { gateRunId } from '../src/workflows/local.mjs';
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
  const runId = gateRunId('page-1', 'says-hello');
  assert.equal(run.runId, runId);
  assert.match(runId, /^page-1-says-hello-[0-9a-f]{12}$/, 'the default run name is readable and unambiguous');
  assert.notEqual(gateRunId('page-1-says', 'hello'), runId, 'different ids never share a run');
  const folder = join(f.dir, 'workflow-runs', runId);
  assert.ok(existsSync(join(folder, 'request.json')), 'the run is recorded next to the board');
  assert.ok(!existsSync(join(folder, 'candidate')), 'the copy of the handed-in files is removed once the run has its result');
  assert.equal((await f.root('factory_workflow', { action: 'get', taskId: 'page' })).status, 'accepted');
  const again = await f.root('factory_verification', { action: 'run', candidateId: 'page-1', gateId: 'says-hello' });
  assert.deepEqual([again.status, again.result.runId], ['completed', runId], 'asking again picks up the first run');
  assert.ok(!existsSync(join(folder, 'candidate')), 'asking again leaves no copy behind');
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

test('objective gates: a hand-in never carries the board\'s own files, and a gate sees only the handed-in files', async t => {
  const f = await team(t, 'factory-objective-gates-own-folders-');
  // The gate passes only when it was given exactly the work: the page, and the work's own folder that happens to
  // share its name with one of the board's.
  const exactly = 'index.html,src,src/workflow-runs,src/workflow-runs/list.js';
  const alone = { id: 'only-the-work', command: '$node', args: ['-e', `const p=require('path');const all=require('fs').readdirSync('.',{recursive:true}).map(x=>x.split(p.sep).join('/')).sort().join();if(all!=='${exactly}'){console.error(all);process.exit(1)}`], adapter: 'exit-code', scope: 'development' };
  await f.root('factory_assign', { taskId: 'page', assignee: 'builder', problem: 'Write the page', acceptance: 'It says hello', verificationPolicy: { mode: 'objective' }, gates: [gate, alone] });
  // The shared folder holds the board, old gate runs, other hand-ins and worker logs next to the work.
  mkdirSync(join(f.dir, 'workflow-runs', 'old-run', 'candidate'), { recursive: true });
  writeFileSync(join(f.dir, 'workflow-runs', 'old-run', 'candidate', 'index.html'), '<p>old</p>');
  mkdirSync(join(f.dir, 'candidate-captures', 'someone'), { recursive: true });
  writeFileSync(join(f.dir, 'candidate-captures', 'someone', 'note.json'), '{}');
  mkdirSync(join(f.dir, 'team.sqlite.workers'), { recursive: true });
  writeFileSync(join(f.dir, 'team.sqlite.workers', 'builder.log'), 'log');
  mkdirSync(join(f.dir, 'src', 'workflow-runs'), { recursive: true });
  writeFileSync(join(f.dir, 'src', 'workflow-runs', 'list.js'), 'export const runs = [];');
  writeFileSync(join(f.dir, 'index.html'), '<p>hello</p>');
  // The whole folder is handed in, while the board is open in three processes.
  await f.builder('factory_submit_workspace', { taskId: 'page', submissionId: 'page-1', paths: ['.'], summary: 'The page.' });
  await f.reviewer('factory_review', { candidateId: 'page-1', accepted: true, rationale: 'Reads well.' });
  for (const gateId of ['says-hello', 'only-the-work']) {
    const run = await f.root('factory_verification', { action: 'run', candidateId: 'page-1', gateId });
    assert.equal(run.result.outcome, 'passed', `${gateId}: ${run.result.reason}`);
  }
  assert.equal((await f.root('factory_workflow', { action: 'get', taskId: 'page' })).status, 'accepted');
});

test('objective gates: a check that is refused, or only started, leaves no copy of the handed-in files behind', async t => {
  const f = await team(t, 'factory-objective-gates-refused-');
  const live = { ...gate, id: 'live-check', scope: 'live' };
  await f.root('factory_assign', { taskId: 'page', assignee: 'builder', problem: 'Write the page', acceptance: 'It says hello', verificationPolicy: { mode: 'objective' }, gates: [gate, live] });
  assert.equal(await handIn(f, '<p>hello</p>', 'page-1'), 'verification');
  const runs = join(f.dir, 'workflow-runs');
  // The supervisor may not run a live check: refused, and no copy is left in the shared folder.
  await assert.rejects(f.root('factory_verification', { action: 'run', candidateId: 'page-1', gateId: 'live-check' }), /authorization/);
  assert.ok(!existsSync(join(runs, gateRunId('page-1', 'live-check'), 'candidate')), 'no copy is left after a refusal');
  // A leftover copy someone changed is never trusted: the next attempt copies the handed-in files afresh.
  const id = gateRunId('page-1', 'says-hello');
  mkdirSync(join(runs, id, 'candidate'), { recursive: true });
  writeFileSync(join(runs, id, 'candidate', 'index.html'), '<p>changed</p>');
  mkdirSync(join(runs, id, 'candidate.123.456'), { recursive: true });
  let state = await f.root('factory_verification', { action: 'start', candidateId: 'page-1', gateId: 'says-hello' });
  for (let i = 0; i < 300 && state.status !== 'completed'; i++) {
    await new Promise(done => setTimeout(done, 100));
    state = await f.root('factory_verification', { action: 'reconcile', candidateId: 'page-1', gateId: 'says-hello' });
  }
  assert.deepEqual([state.status, state.result.outcome], ['completed', 'passed']);
  assert.deepEqual(readdirSync(join(runs, id)).filter(name => name.startsWith('candidate') || ['s', 'h', 'hooks'].includes(name)), [], 'every copy is gone once the result is in');
  // Asking to start it again picks up the result and makes no new copy.
  assert.equal((await f.root('factory_verification', { action: 'start', candidateId: 'page-1', gateId: 'says-hello' })).status, 'completed');
  assert.ok(!existsSync(join(runs, id, 'candidate')));
});
