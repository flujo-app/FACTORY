import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { FactoryControl, FactoryLocalFleet, conversationEffectKey, conversationMessageKey, conversationCancelKey } from '../src/public-sdk.mjs';
import { createFlujoWorkspaceAdapter } from '../src/adapters/flujo-workspace.mjs';

test('expanded plan adds a child and conversations while old work runs under one fleet limit', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'factory-local-scale-'));
  try {
    let entered, finish, active = 0, peak = 0;
    const firstStarted = new Promise(resolve => { entered = resolve; });
    const releaseFirst = new Promise(resolve => { finish = resolve; });
    const calls = [], provisions = [];
    const fleet = new FactoryLocalFleet(path.join(directory, 'control.sqlite'), {
      capabilities: { adapter: 'flujo-workspace' },
      async provision(input) { provisions.push(input.app); return { worker: input.app, state: 'ready' }; },
      async call(worker, input) {
        calls.push([worker,input.conversationId]); peak = Math.max(peak, ++active);
        if (input.conversationId === 'old-conversation') { entered(); await releaseFirst; }
        else await new Promise(resolve => setTimeout(resolve, 20));
        active--;
        return { body: input.conversationId, contentType: 'text/plain' };
      },
      async retire() { throw new Error('unused'); },
    });
    const parent = { id: 'parent', app: 'worker-parent', budgetCents: 0, purpose: 'Parent',
      provisionInput: { app: 'worker-parent' }, conversations: [{ id: 'old',
        input: { conversationId: 'old-conversation', request: { flowName: 'Work', prompt: 'Start' } },
        outputPath: path.join(directory, 'old.txt') }] };
    const base = { mission: 'Expand a live swarm', budgetCents: 0, projectId: 'swarm', baseline: 'source',
      workers: [parent] };
    const options = { workerConcurrency: 2, conversationConcurrency: 2 };
    const first = fleet.run(base, options);
    await firstStarted;
    const child = { id: 'child', parentId: 'parent', app: 'worker-child', budgetCents: 0, purpose: 'Child',
      provisionInput: { app: 'worker-child' }, conversations: [0,1].map(index => ({ id: `new-${index}`,
        input: { conversationId: `new-conversation-${index}`, request: { flowName: 'Work', prompt: 'New' } },
        outputPath: path.join(directory, `new-${index}.txt`) })) };
    const expanded = { ...base, workers: [parent,child] };
    await assert.rejects(fleet.scale(expanded, { ...options, conversationConcurrency: 3 }), TypeError);
    const scaled = await fleet.scale(expanded, options);
    assert.deepEqual(scaled.conversations.map(item => item.status), ['running','completed','completed']);
    assert.equal(peak, 2);
    assert.deepEqual(provisions, ['worker-parent','worker-child']);
    finish();
    assert.deepEqual((await first).conversations.map(item => item.status), ['completed']);
    assert.deepEqual(calls, [['worker-parent','old-conversation'],
      ['worker-child','new-conversation-0'],['worker-child','new-conversation-1']]);
    const replay = await fleet.run(expanded, options);
    assert.equal(replay.conversations.every(item => item.replayed), true);
    assert.equal(calls.length, 3);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('a restarted fleet recovers completed FLUJO output without resending the call', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'factory-local-recover-'));
  try {
    let calls = 0, observations = 0, observedStatus = 'running';
    const adapter = { capabilities: { adapter: 'flujo-workspace' },
      async provision(input) { return { worker: input.app, state: 'ready' }; },
      async call() { calls++; throw new Error('transport lost after FLUJO started'); },
      async observeCompleted(_worker, { conversationId }) { observations++;
        return { conversationId, status: observedStatus, output: 'recovered answer' }; },
      async retire() { throw new Error('unused'); },
    };
    const database = path.join(directory, 'control.sqlite');
    const plan = { mission: 'Recover the original conversation', budgetCents: 0,
      projectId: 'swarm', baseline: 'source', workers: [{ id: 'lead', app: 'worker-lead',
        budgetCents: 0, purpose: 'Lead', provisionInput: { app: 'worker-lead' },
        conversations: [{ id: 'job-one', input: { conversationId: 'conversation-one',
          request: { flowName: 'Work', prompt: 'Start' } }, outputPath: path.join(directory, 'output.txt') }] }] };
    const first = new FactoryLocalFleet(database, adapter);
    assert.equal((await first.run(plan)).conversations[0].status, 'held');
    const restarted = new FactoryLocalFleet(database, adapter);
    await assert.rejects(restarted.reconcileCompleted(plan, { jobId: 'job-one' }),
      { code: 'CONVERSATION_EVIDENCE' });
    const pending = new FactoryControl(database);
    assert.equal(pending.effect(conversationEffectKey('worker-lead','conversation-one')).state, 'unknown');
    pending.close();
    observedStatus = 'completed';
    await writeFile(path.join(directory, 'output.txt'), 'conflicting answer');
    await assert.rejects(restarted.reconcileCompleted(plan, { jobId: 'job-one' }), { code: 'OUTPUT' });
    await rm(path.join(directory, 'output.txt'));
    assert.equal((await restarted.reconcileCompleted(plan, { jobId: 'job-one' })).status, 'completed');
    assert.equal(await readFile(path.join(directory, 'output.txt'), 'utf8'), 'recovered answer');
    assert.equal((await restarted.reconcileCompleted(plan, { jobId: 'job-one' })).status, 'completed');
    assert.equal(observations, 3);
    assert.equal((await restarted.run(plan)).conversations[0].replayed, true);
    assert.equal(calls, 1);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('local fleet retains one cancellation request while original FLUJO call resolves', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'factory-local-cancel-'));
  try {
    let started, finish, requests = 0, observations = 0, observedStatus = 'running';
    const entered = new Promise(resolve => { started = resolve; });
    const released = new Promise(resolve => { finish = resolve; });
    const fleet = new FactoryLocalFleet(path.join(directory, 'control.sqlite'), {
      capabilities: { adapter: 'flujo-workspace' },
      async provision(input) { return { worker: input.app, state: 'ready' }; },
      async call() { started(); await released; throw new Error('FLUJO stopped'); },
      async cancel() { requests++; return { state: 'requested' }; },
      async observeCancelled(_worker, { conversationId }) { observations++; return { conversationId,
        status: observedStatus, classification: observedStatus === 'error' ? 'cancelled' : 'running',
        failureCategory: observedStatus === 'error' ? 'user_cancelled' : undefined }; },
      async retire() { throw new Error('unused'); },
    });
    const plan = { mission: 'Stop FLUJO conversation', budgetCents: 0, projectId: 'swarm', baseline: 'source',
      workers: [{ id: 'lead', app: 'worker-lead', budgetCents: 0, purpose: 'Lead',
        provisionInput: { app: 'worker-lead' }, conversations: [{ id: 'job-one',
          input: { conversationId: 'conversation-one', request: { flowName: 'Work', prompt: 'Start' } },
          outputPath: path.join(directory, 'output.txt') }] }] };
    const running = fleet.run(plan);
    await entered;
    const first = await fleet.cancel({ jobId: 'job-one' });
    const repeat = await fleet.cancel({ jobId: 'job-one' });
    assert.equal(first.effect.key, conversationCancelKey('worker-lead', 'conversation-one'));
    assert.equal(first.effect.receipt.state, 'requested');
    assert.equal(repeat.dispatched, false);
    assert.equal(requests, 1);
    finish();
    assert.equal((await running).conversations[0].status, 'held');
    const control = new FactoryControl(fleet.database);
    assert.equal(control.effect(first.effect.key).state, 'succeeded');
    assert.equal(control.task('run-job-one').status, 'running');
    control.close();
    await assert.rejects(fleet.reconcileCancelled(plan, { jobId: 'job-one' }), { code: 'CONVERSATION_EVIDENCE' });
    observedStatus = 'error';
    assert.equal((await fleet.reconcileCancelled(plan, { jobId: 'job-one' })).status, 'cancelled');
    assert.equal((await fleet.reconcileCancelled(plan, { jobId: 'job-one' })).status, 'cancelled');
    assert.equal(observations, 2);
    const closed = new FactoryControl(fleet.database);
    assert.equal(closed.task('run-job-one').status, 'cancelled');
    assert.equal(closed.effect(conversationEffectKey('worker-lead', 'conversation-one')).state, 'cancelled');
    closed.close();
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('local fleet records mid-run FLUJO steering once and closes after acknowledgement', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'factory-local-steer-'));
  try {
    let started, finish;
    const entered = new Promise(resolve => { started = resolve; });
    const released = new Promise(resolve => { finish = resolve; });
    const messages = [];
    const fleet = new FactoryLocalFleet(path.join(directory, 'control.sqlite'), {
      capabilities: { adapter: 'flujo-workspace' },
      async provision(input) { return { worker: input.app, state: 'ready' }; },
      async call() { started(); await released; return { body: 'answer', contentType: 'text/plain' }; },
      async message(worker, input) { messages.push([worker, input]); return { messageId: input.messageId, state: 'queued' }; },
      async retire() { throw new Error('unused'); },
    });
    const plan = { mission: 'Steer one FLUJO conversation', budgetCents: 0, projectId: 'swarm', baseline: 'source',
      workers: [{ id: 'lead', app: 'worker-lead', budgetCents: 0, purpose: 'Lead',
        provisionInput: { app: 'worker-lead' }, conversations: [{ id: 'job-one',
          input: { conversationId: 'conversation-one', request: { flowName: 'Work', prompt: 'Start' } },
          outputPath: path.join(directory, 'output.txt') }] }] };
    const running = fleet.run(plan);
    await entered;
    const messageId = 'b37a3330-3e88-44e5-8888-a9f5e782ade6';
    const first = await fleet.message({ jobId: 'job-one', messageId, content: 'Change direction' });
    const second = await fleet.message({ jobId: 'job-one', messageId, content: 'Change direction' });
    assert.equal(first.dispatched, true);
    assert.equal(second.dispatched, false);
    assert.equal(messages.length, 1);
    assert.equal(first.effect.receipt.state, 'queued');
    assert.equal(first.effect.key, conversationMessageKey('worker-lead', 'conversation-one', messageId));
    finish();
    assert.equal((await running).conversations[0].status, 'completed');
    const control = new FactoryControl(fleet.database);
    assert.equal(control.effect(first.effect.key).state, 'succeeded');
    control.close();
    await assert.rejects(fleet.message({ jobId: 'job-one', messageId, content: 'Late' }), { code: 'NOT_RUNNING' });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('uncertain steering remains a held effect and prevents conversation closure', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'factory-local-steer-unknown-'));
  try {
    let started, finish, submissions = 0;
    const entered = new Promise(resolve => { started = resolve; });
    const released = new Promise(resolve => { finish = resolve; });
    const fleet = new FactoryLocalFleet(path.join(directory, 'control.sqlite'), {
      capabilities: { adapter: 'flujo-workspace' },
      async provision(input) { return { worker: input.app, state: 'ready' }; },
      async call() { started(); await released; throw new Error('FLUJO stopped'); },
      async message() { submissions++; throw new Error('connection lost after submission'); },
      async cancel() { return { state: 'requested' }; },
      async observeCancelled(_worker, { conversationId }) { return { conversationId,
        status: 'error', classification: 'cancelled', failureCategory: 'user_cancelled' }; },
      async retire() { throw new Error('unused'); },
    });
    const plan = { mission: 'Retain uncertain steering', budgetCents: 0, projectId: 'swarm', baseline: 'source',
      workers: [{ id: 'lead', app: 'worker-lead', budgetCents: 0, purpose: 'Lead',
        provisionInput: { app: 'worker-lead' }, conversations: [{ id: 'job-one',
          input: { conversationId: 'conversation-one', request: { flowName: 'Work', prompt: 'Start' } },
          outputPath: path.join(directory, 'output.txt') }] }] };
    const running = fleet.run(plan);
    await entered;
    const intent = { jobId: 'job-one', messageId: '19d5e734-5dfd-48aa-a78f-fc655610b363', content: 'Steer' };
    assert.equal((await fleet.message(intent)).effect.state, 'unknown');
    assert.equal((await fleet.message(intent)).dispatched, false);
    assert.equal(submissions, 1);
    assert.equal((await fleet.cancel({ jobId: 'job-one' })).effect.receipt.state, 'requested');
    await assert.rejects(fleet.message({ ...intent, messageId: '4ca31387-0b80-4807-aefe-f4d18d26dcbe' }),
      { code: 'UNRECONCILED' });
    finish();
    assert.equal((await running).conversations[0].status, 'held');
    const control = new FactoryControl(fleet.database);
    assert.equal(control.task('run-job-one').status, 'running');
    assert.equal(control.effect(conversationMessageKey('worker-lead', 'conversation-one', intent.messageId)).state, 'unknown');
    control.close();
    await assert.rejects(fleet.reconcileCancelled(plan, { jobId: 'job-one' }), { code: 'UNRECONCILED' });
    const retained = new FactoryControl(fleet.database);
    assert.equal(retained.effect(conversationEffectKey('worker-lead','conversation-one')).state, 'unknown');
    retained.close();
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('local fleet renews leases while provisioning and running long FLUJO calls', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'factory-local-renew-'));
  try {
    let entered;
    const runningCall = new Promise(resolve => { entered = resolve; });
    const fleet = new FactoryLocalFleet(path.join(directory, 'control.sqlite'), {
      capabilities: { adapter: 'flujo-workspace' },
      async provision(input) { await new Promise(resolve => setTimeout(resolve, 2300));
        return { worker: input.app, state: 'ready' }; },
      async call() { entered(); await new Promise(resolve => setTimeout(resolve, 2600));
        return { body: 'answer', contentType: 'text/plain' }; },
      async message(_worker, input) { return { messageId: input.messageId, state: 'queued' }; },
      async retire() { throw new Error('unused'); },
    }, { leaseTtlMs: 2000, renewEveryMs: 100 });
    const plan = { mission: 'Long FLUJO conversation', budgetCents: 0, projectId: 'swarm', baseline: 'source',
      workers: [{ id: 'lead', app: 'worker-lead', budgetCents: 0, purpose: 'Lead',
        provisionInput: { app: 'worker-lead' }, conversations: [{ id: 'job-one',
          input: { conversationId: 'conversation-one', request: { flowName: 'Work', prompt: 'Start' } },
          outputPath: path.join(directory, 'output.txt') }] }] };
    const resultPromise = fleet.run(plan);
    await Promise.race([runningCall, resultPromise]);
    await new Promise(resolve => setTimeout(resolve, 2200));
    assert.equal((await fleet.message({ jobId: 'job-one',
      messageId: '13a6e3bb-c5e7-4c7d-a521-e6a7a6c9e1eb', content: 'Keep going' })).effect.state, 'succeeded');
    const result = await resultPromise;
    assert.deepEqual(result.launches.map(item => item.status), ['completed']);
    assert.deepEqual(result.conversations.map(item => item.status), ['completed']);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('local fleet provisions recursively, closes exact conversations and replays from one ledger', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'factory-local-fleet-'));
  try {
    const database = path.join(directory, 'control.sqlite');
    const calls = { provision: [], conversation: [] };
    const adapter = { capabilities: { adapter: 'flujo-workspace' },
      async provision(input) { calls.provision.push(input.app); return { app: input.app, worker: input.app, state: 'ready' }; },
      async call(app, input) { calls.conversation.push([app,input.conversationId]);
        return { body: input.conversationId, contentType: 'text/plain' }; },
      async retire() { throw new Error('unused'); },
    };
    const fleet = new FactoryLocalFleet(database, adapter);
    const plan = { mission: 'Run two FLUJO teams', budgetCents: 100, projectId: 'swarm', baseline: 'source-revision',
      workers: [
        { id: 'parent', app: 'worker-parent', budgetCents: 70, purpose: 'Lead team',
          provisionInput: { app: 'worker-parent', flowSpecs: [{ name: 'swarm_team' }] },
          conversations: [{ id: 'lead', input: { conversationId: 'lead-conversation',
            request: { flowName: 'swarm_team', prompt: 'Lead' } }, outputPath: path.join(directory, 'lead.txt') }] },
        { id: 'child', parentId: 'parent', app: 'worker-child', budgetCents: 40, purpose: 'Child team',
          provisionInput: { app: 'worker-child', flowSpecs: [{ name: 'swarm_team' }] },
          conversations: [{ id: 'child-lead', input: { conversationId: 'child-conversation',
            request: { flowName: 'swarm_team', prompt: 'Child' } }, outputPath: path.join(directory, 'child.txt') }] },
      ] };
    const first = await fleet.run(plan);
    assert.deepEqual(first.launches.map(result => result.status), ['completed','completed']);
    assert.deepEqual(first.conversations.map(result => result.status), ['completed','completed']);
    assert.equal(first.skippedConversations, 0);
    assert.equal(await readFile(path.join(directory, 'child.txt'), 'utf8'), 'child-conversation');
    const control = new FactoryControl(database);
    assert.equal(control.status().tasks.every(task => task.status === 'completed'), true);
    assert.equal(control.status().effects.length, 4);
    control.close();
    const replay = await fleet.run(plan);
    assert.equal(replay.conversations.every(result => result.replayed), true);
    assert.deepEqual(calls.provision, ['worker-parent','worker-child']);
    assert.deepEqual(calls.conversation, [['worker-parent','lead-conversation'],['worker-child','child-conversation']]);
    await writeFile(path.join(directory, 'lead.txt'), 'changed');
    const changed = await fleet.run(plan);
    assert.equal(changed.conversations[0].code, 'OUTPUT');
    assert.deepEqual(calls.conversation, [['worker-parent','lead-conversation'],['worker-child','child-conversation']]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('local fleet rejects overallocated and cyclic plans before creating state', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'factory-local-plan-'));
  try {
    const database = path.join(directory, 'control.sqlite');
    const fleet = new FactoryLocalFleet(database, { capabilities: { adapter: 'flujo-workspace' },
      provision() {}, call() {}, retire() {} });
    const worker = { id: 'one', app: 'worker-one', budgetCents: 2, purpose: 'Worker',
      provisionInput: { app: 'worker-one' }, conversations: [] };
    const plan = { mission: 'Invalid', budgetCents: 1, projectId: 'swarm', baseline: 'source', workers: [worker] };
    assert.throws(() => fleet.prepare(plan), /allocations exceed/);
    assert.throws(() => fleet.prepare({ ...plan, budgetCents: 2,
      workers: [{ ...worker, parentId: 'one' }] }), /cycle/);
    assert.throws(() => fleet.prepare({ ...plan, budgetCents: 2,
      workers: [{ ...worker, conversations: [
        { id: 'first', input: { conversationId: 'same' }, outputPath: path.join(directory, 'same.txt') },
        { id: 'second', input: { conversationId: 'same' }, outputPath: path.join(directory, 'second.txt') },
      ] }] }), /distinct/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('one FACTORY local plan coordinates ten workers and one hundred retained calls', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'factory-local-hundred-'));
  try {
    const database = path.join(directory, 'control.sqlite');
    let provisions = 0, conversations = 0, active = 0, peak = 0;
    const fleet = new FactoryLocalFleet(database, { capabilities: { adapter: 'flujo-workspace' },
      async provision(input) { provisions++; return { app: input.app, worker: input.app, state: 'ready' }; },
      async call(_worker, input) { conversations++; peak = Math.max(peak, ++active);
        await new Promise(resolve => setTimeout(resolve, 2)); active--;
        return { body: input.conversationId, contentType: 'text/plain' }; },
      async retire() { throw new Error('unused'); },
    });
    const plan = { mission: 'Hundred local conversations', budgetCents: 0,
      projectId: 'swarm', baseline: 'reviewed-source',
      workers: Array.from({ length: 10 }, (_, workerIndex) => ({
        id: `team-${workerIndex}`, app: `worker-team-${workerIndex}`,
        budgetCents: 0, purpose: 'Local FLUJO team', provisionInput: { app: `worker-team-${workerIndex}` },
        conversations: Array.from({ length: 10 }, (_, jobIndex) => ({
          id: `team-${workerIndex}-job-${jobIndex}`,
          input: { conversationId: `conversation-${workerIndex}-${jobIndex}`,
            request: { flowName: 'Work', prompt: 'Do work' } },
          outputPath: path.join(directory, `output-${workerIndex}-${jobIndex}.txt`),
        })),
      })) };
    const result = await fleet.run(plan, { workerConcurrency: 5, conversationConcurrency: 20 });
    assert.equal(result.launches.filter(item => item.status === 'completed').length, 10);
    assert.equal(result.conversations.filter(item => item.status === 'completed').length, 100);
    assert.equal(peak, 20);
    const replay = await fleet.run(plan);
    assert.equal(replay.conversations.every(item => item.replayed), true);
    assert.equal(provisions, 10);
    assert.equal(conversations, 100);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('fleet retires children first and fences retirement during a running call', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'factory-local-retire-'));
  try {
    let started, finish;
    const entered = new Promise(resolve => { started = resolve; });
    const release = new Promise(resolve => { finish = resolve; });
    const retirements = [];
    const fleet = new FactoryLocalFleet(path.join(directory, 'control.sqlite'), {
      capabilities: { adapter: 'flujo-workspace' },
      async provision(input) { return { app: input.app, worker: input.app, state: 'ready' }; },
      async call(_worker, input) {
        if (input.conversationId === 'child-conversation') { started(); await release; }
        return { body: input.conversationId, contentType: 'text/plain' };
      },
      async retire(app) { retirements.push(app); return { app, worker: app, state: 'destroyed' }; },
    });
    const plan = { mission: 'Retire a local hierarchy', budgetCents: 0, projectId: 'swarm', baseline: 'source',
      workers: [
        { id: 'parent', app: 'worker-parent', budgetCents: 0, purpose: 'Parent',
          provisionInput: { app: 'worker-parent' }, conversations: [] },
        { id: 'child', parentId: 'parent', app: 'worker-child', budgetCents: 0, purpose: 'Child',
          provisionInput: { app: 'worker-child' }, conversations: [{ id: 'child-job',
            input: { conversationId: 'child-conversation', request: { flowName: 'Work', prompt: 'Run' } },
            outputPath: path.join(directory, 'child.txt') }] },
      ] };
    const running = fleet.run(plan);
    await entered;
    await assert.rejects(fleet.retire(plan), { code: 'BUSY' });
    await assert.rejects(fleet.engine.retireWorker({ app: 'worker-child' }), { code: 'UNRECONCILED' });
    finish();
    assert.equal((await running).conversations[0].status, 'completed');
    const retired = await fleet.retire(plan);
    assert.deepEqual(retired.workers.map(worker => [worker.workerId,worker.status]),
      [['child','retired'],['parent','retired']]);
    assert.deepEqual(retirements, ['worker-child','worker-parent']);
    assert.equal((await fleet.retire(plan)).workers.every(worker => worker.replayed), true);
    assert.deepEqual(retirements, ['worker-child','worker-parent']);
    assert.equal((await fleet.run(plan)).skippedConversations, 1);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('fleet reconciles one unknown local retirement from exact absence evidence', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'factory-local-retire-reconcile-'));
  try {
    let retireCalls = 0, observations = 0;
    const fleet = new FactoryLocalFleet(path.join(directory, 'control.sqlite'), {
      capabilities: { adapter: 'flujo-workspace' },
      async provision(input) { return { app: input.app, worker: input.app, state: 'ready' }; },
      async call() { throw new Error('unused'); },
      async retire() { retireCalls++; throw new Error('response lost'); },
      async observeRetired(app) { observations++; return { app, worker: app, state: 'destroyed' }; },
    });
    const plan = { mission: 'Reconcile retirement', budgetCents: 0, projectId: 'swarm', baseline: 'source',
      workers: [{ id: 'lead', app: 'worker-lead', budgetCents: 0, purpose: 'Lead',
        provisionInput: { app: 'worker-lead' }, conversations: [] }] };
    assert.equal((await fleet.run(plan)).launches[0].status, 'completed');
    assert.equal((await fleet.retire(plan)).workers[0].status, 'held');
    assert.equal((await fleet.reconcileRetired(plan, { workerId: 'lead' })).effect.state, 'succeeded');
    assert.equal((await fleet.retire(plan)).workers[0].status, 'retired');
    assert.equal(retireCalls, 1);
    assert.equal(observations, 1);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('trusted local absence closes a provision-bound cell once and rejects another origin', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'factory-local-cell-close-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const workspaces = new Set();
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
    const route = new URL(request.url, 'http://127.0.0.1').pathname;
    let payload = {};
    if (route === '/api/workspaces' && request.method === 'GET')
      payload = { workspaces: [...workspaces].map(name => ({ name })) };
    else if (route === '/api/workspaces' && request.method === 'POST') workspaces.add(body.name);
    else if (route === '/api/workspaces' && request.method === 'DELETE') workspaces.delete(body.name);
    else if (route === '/api/flow' && request.method === 'GET') payload = [];
    else if (route === '/api/mcp/servers') payload = { servers: [] };
    else if (route === '/api/flow/compile') {
      response.statusCode = 201; payload = { flow: { id: 'flow-one', name: body.spec.name } };
    }
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify(payload));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const database = path.join(directory, 'control.sqlite');
  const plan = { mission: 'Close a local worker', budgetCents: 5, projectId: 'swarm', baseline: 'source',
    workers: [{ id: 'lead', app: 'worker-lead', budgetCents: 5, purpose: 'Lead',
      provisionInput: { app: 'worker-lead', flowSpec: { name: 'Work' } }, conversations: [] }] };
  const fleet = new FactoryLocalFleet(database, createFlujoWorkspaceAdapter({ origin }));
  assert.equal((await fleet.run(plan)).launches[0].status, 'completed');
  assert.equal((await fleet.retire(plan)).workers[0].status, 'retired');
  assert.equal(workspaces.size, 0);
  const wrongOrigin = new FactoryLocalFleet(database,
    createFlujoWorkspaceAdapter({ origin: `http://127.0.0.1:${server.address().port + 1}` }));
  await assert.rejects(wrongOrigin.closeRetired(plan, { workerId: 'lead' }),
    { code: 'PROVIDER_RETIREMENT_BINDING' });
  const forged = new FactoryLocalFleet(database, createFlujoWorkspaceAdapter({ origin,
    clientFactory: () => ({ async confirmWorkspaceAbsent() { return true; } }) }));
  await assert.rejects(forged.closeRetired(plan, { workerId: 'lead' }),
    { code: 'PROVIDER_RETIREMENT_INPUT' });
  workspaces.add('swarm-worker-lead');
  await assert.rejects(fleet.closeRetired(plan, { workerId: 'lead' }),
    { code: 'PROVIDER_RETIREMENT_PRESENT' });
  workspaces.delete('swarm-worker-lead');
  const closed = await fleet.closeRetired(plan, { workerId: 'lead' });
  assert.equal(closed.cell.status, 'retired');
  assert.equal(closed.cell.resourceEvidence.resourceScope,
    'local-flujo-workspace-absent-after-continuous-observation');
  assert.equal((await fleet.closeRetired(plan, { workerId: 'lead' })).replayed, true);
  const control = new FactoryControl(database);
  try { assert.equal(control.db.prepare('SELECT status FROM cells WHERE id=?').get('lead').status, 'retired'); }
  finally { control.close(); }
});

/** One worker with one conversation, and an adapter that counts the outside work. */
function cutOffFixture(directory, during = () => {}) {
  const database = path.join(directory, 'control.sqlite'), counts = { provision: 0, call: 0, retire: 0 };
  const adapter = { capabilities: { adapter: 'flujo-workspace' },
    async provision(input) { counts.provision++; await during('provision'); return { worker: input.app, state: 'ready' }; },
    async call() { counts.call++; await during('call'); return { body: 'the answer', contentType: 'text/plain' }; },
    async retire(app) { counts.retire++; return { worker: app, state: 'destroyed' }; } };
  const input = { conversationId: 'conversation-one', request: { flowName: 'Work', prompt: 'Start' } }, outputPath = path.join(directory, 'answer.txt');
  const plan = { mission: 'Go on after a cut', budgetCents: 0, projectId: 'swarm', baseline: 'source', workers: [{ id: 'lead', app: 'worker-lead',
    budgetCents: 0, purpose: 'Lead', provisionInput: { app: 'worker-lead' }, conversations: [{ id: 'job-one', input, outputPath }] }] };
  return { database, counts, adapter, plan, input, outputPath, fleet: () => new FactoryLocalFleet(database, adapter, { renewEveryMs: 20 }) };
}

for (const step of ['provision', 'call']) test(`a pause during a ${step} leaves nothing stuck: the next run closes the job on its recorded success`, async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'factory-local-pause-'));
  try {
    const admin = operation => { const control = new FactoryControl(f.database); try { return control[operation](); } finally { control.close(); } };
    let paused = false;
    const f = cutOffFixture(directory, async now => { if (now === step && !paused) { paused = true; admin('pause'); await new Promise(resolve => setTimeout(resolve, 50)); } });
    const cut = await f.fleet().run(f.plan);
    assert.equal((step === 'provision' ? cut.launches : cut.conversations)[0].code, 'PAUSED');
    admin('resume');
    const resumed = await f.fleet().run(f.plan);
    assert.equal(resumed.conversations[0]?.status, 'completed', JSON.stringify(resumed));
    assert.equal((await f.fleet().retire(f.plan)).workers[0].status, 'retired');
    assert.deepEqual(f.counts, { provision: 1, call: 1, retire: 1 }, 'no outside work ran twice');
    assert.equal(await readFile(f.outputPath, 'utf8'), 'the answer');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('a crash after the outside work succeeded leaves nothing stuck, and only that very success closes the job', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'factory-local-crash-'));
  try {
    const f = cutOffFixture(directory), fleet = f.fleet();
    const board = operation => { const control = new FactoryControl(f.database); try { return operation(control); } finally { control.close(); } };
    const expire = taskId => board(control => control.db.prepare('UPDATE tasks SET expires=0 WHERE id=?').run(taskId));
    const worker = f.plan.workers[0];
    fleet.prepare(f.plan);
    // The process dies once the worker is recorded as provisioned, before it closes the task.
    let lease = board(control => control.claimTask('launch-lead', 'root', 60000));
    await fleet.engine.provisionWorker({ lease, cellId: 'lead', app: worker.app, purpose: worker.purpose, input: worker.provisionInput });
    assert.equal((await fleet.run(f.plan)).launches[0].code, 'BUSY', 'a run that may still be at work keeps its task');
    expire('launch-lead');
    // A success of other work under the same key never closes the task, and no new attempt is spent on it.
    const real = board(control => control.effect('provision-lead').request_digest);
    const digestTo = value => board(control => control.db.prepare("UPDATE effects SET request_digest=? WHERE key='provision-lead'").run(value));
    digestTo('0'.repeat(64));
    assert.equal((await fleet.run(f.plan)).launches[0].code, 'CONFLICT');
    assert.deepEqual(board(control => [control.task('launch-lead').status, control.task('launch-lead').epoch]), ['running', 1]);
    digestTo(real);
    // The same for the conversation: a first run provisions, then the process dies right after the answer was recorded.
    const launched = await fleet.run({ ...f.plan, workers: [{ ...worker, conversations: [] }] });
    assert.deepEqual([launched.launches[0].status, launched.launches[0].replayed], ['ready', true]);
    lease = board(control => control.claimTask('run-job-one', 'lead', 60000));
    await fleet.engine.callWorker({ lease, worker: worker.app, input: f.input, outputPath: f.outputPath });
    expire('run-job-one');
    await writeFile(f.outputPath, 'changed');
    assert.equal((await fleet.run(f.plan)).conversations[0].status, 'held', 'a changed answer is not what succeeded');
    await writeFile(f.outputPath, 'the answer');
    assert.deepEqual((await fleet.run(f.plan)).conversations[0], { conversationId: 'conversation-one', status: 'completed', replayed: true });
    assert.equal((await fleet.retire(f.plan)).workers[0].status, 'retired');
    assert.deepEqual(f.counts, { provision: 1, call: 1, retire: 1 });
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('a missing output folder is refused before the call is made, and the job runs once the folder is there', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'factory-local-folder-'));
  try {
    const f = cutOffFixture(directory), folder = path.join(directory, 'results'), outputPath = path.join(folder, 'answer.txt');
    const worker = f.plan.workers[0], plan = { ...f.plan, workers: [{ ...worker, conversations: [{ id: 'job-one', input: f.input, outputPath }] }] };
    const fleet = f.fleet();
    assert.deepEqual((await fleet.run(plan)).conversations, [{ conversationId: 'conversation-one', status: 'held', code: 'OUTPUT_FOLDER' }]);
    assert.equal(f.counts.call, 0);
    await mkdir(folder);
    assert.equal((await fleet.run(plan)).conversations[0].status, 'completed', 'at once: the refused job held no claim');
    assert.equal(f.counts.call, 1);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
