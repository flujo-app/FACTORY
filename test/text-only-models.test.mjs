import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { codexProviderConfig, codexProviderOverrides, flujoProviderModel, liteWorkerCommand, providerTextOnly } from '../src/public-sdk.mjs';
import { inputRefusal, INPUT_REFUSALS, INPUT_REFUSAL_REASONS, REFUSED_THREAD_RETRY_MS } from '../src/cloud-lite/input-refusal.mjs';
import { canWakeAfterTurn, refusedThreadNote, refusedThreadWait, replaceRefusedThread, resumeRetainedThread, TRANSIENT_MAX_RETRIES, TRANSIENT_RETRY_BASE_MS } from '../src/cloud-lite/runtime.mjs';
import { claudeImageArguments, claudeSessionArguments, claudeSandboxPolicy, IMAGE_READ_RULES } from '../src/cloud-lite/claude-driver.mjs';
import { CloudLiteBoard } from '../src/cloud-lite/board.mjs';
import { validateCloudLitePlan, agentInventory, hash } from '../src/cloud-lite/protocol.mjs';
import { fleetActivity } from '../src/herdr-follow.mjs';
import { tempDir } from './support/temp-dir.mjs';

const endpoint = (extra = {}) => ({ id: 'selfhosted', name: 'Self-hosted model', envKey: 'SELFHOSTED_MODEL_KEY', model: 'qwen4',
  baseUrls: ['https://model-a.example.test/v1'], apis: ['responses', 'chat', 'anthropic'], ...extra });
const TEXT_ONLY = endpoint({ inputModalities: ['text'] }), READS_IMAGES = endpoint({ inputModalities: ['text', 'image'] });
// What vLLM sends back when a text-only server (--language-model-only) gets a request that carries an image (13 Dec 2026).
const VLLM_IMAGE_400 = 'unexpected status 400 Bad Request: {"error":{"message":"At most 0 image(s) may be provided in one prompt.","type":"BadRequestError","param":"image","code":400}}';

test('a provider is text only when it says so; unknown is not text only', () => {
  assert.equal(providerTextOnly(TEXT_ONLY), true);
  assert.equal(providerTextOnly(READS_IMAGES), false);
  assert.equal(providerTextOnly(endpoint()), false, 'left out: not known, so nothing is turned off');
  assert.equal(providerTextOnly(undefined), false, 'a subscription login has no provider');
});

test('Codex on a text-only model has no image viewer; a model that reads images keeps it', () => {
  assert.match(codexProviderConfig(TEXT_ONLY), /\[features\][^[]*view_image = false/);
  assert.ok(codexProviderOverrides(TEXT_ONLY).includes('features.view_image=false'), 'local lite workers get the same setting');
  for (const provider of [READS_IMAGES, endpoint()]) {
    assert.doesNotMatch(codexProviderConfig(provider), /view_image/);
    assert.ok(!codexProviderOverrides(provider).some(entry => entry.includes('view_image')));
  }
});

test('FLUJO is told what the model reads; Claude Code may not Read pictures or PDFs for a text-only model', () => {
  assert.deepEqual(flujoProviderModel(TEXT_ONLY, { key: 'private-key-1' }).inputModalities, ['text']);
  assert.deepEqual(flujoProviderModel(READS_IMAGES, { key: 'private-key-1' }).inputModalities, ['text', 'image']);
  assert.equal(flujoProviderModel(endpoint(), { key: 'private-key-1' }).inputModalities, undefined);

  assert.deepEqual(claudeImageArguments(), []);
  const [flag, rules] = claudeImageArguments({ imageInput: false });
  assert.equal(flag, '--disallowedTools');
  assert.deepEqual(rules.split(','), IMAGE_READ_RULES);
  for (const rule of ['Read(//**/*.png)', 'Read(//**/*.JPG)', 'Read(//**/*.webp)', 'Read(//**/*.pdf)']) assert.ok(IMAGE_READ_RULES.includes(rule), rule);
  // The driver puts these before every turn's own arguments; the variadic flag ends at the next option.
  const turn = claudeSessionArguments({ threadId: '01a1390d-1da9-76a1-0a6e-af0c060ec3a4', policy: claudeSandboxPolicy({}), boardTools: true });
  assert.equal(turn[0], '-p');

  const local = liteWorkerCommand({ provider: 'claude', prompt: 'Hello', modelProvider: TEXT_ONLY, providerKey: 'private-key-1', database: 'board.sqlite', agentId: 'w1', env: {} });
  assert.equal(local.args[local.args.indexOf('--disallowedTools') + 1], IMAGE_READ_RULES.join(','));
  const reads = liteWorkerCommand({ provider: 'claude', prompt: 'Hello', modelProvider: READS_IMAGES, providerKey: 'private-key-1', database: 'board.sqlite', agentId: 'w1', env: {} });
  assert.ok(!reads.args.includes('--disallowedTools'));
});

test('a refused thread is told apart from a passing fault', () => {
  assert.deepEqual(INPUT_REFUSALS, ['image_input', 'context_too_long']);
  // Codex: the message, sometimes with an HTTP status in codexErrorInfo.
  assert.equal(inputRefusal({ message: VLLM_IMAGE_400, codexErrorInfo: 'other' }), 'image_input');
  assert.equal(inputRefusal({ message: 'At most 0 image(s) may be provided in one prompt.', codexErrorInfo: { responseStreamConnectionFailed: { httpStatusCode: 400 } } }), 'image_input');
  assert.equal(inputRefusal({ message: 'stream failed', codexErrorInfo: 'contextWindowExceeded' }), 'context_too_long');
  assert.equal(inputRefusal({ message: "400 This model's maximum context length is 262144 tokens. However, you requested 270001 tokens.", codexErrorInfo: 'badRequest' }), 'context_too_long');
  // Claude Code and FLUJO: the HTTP status as code and the error text.
  assert.equal(inputRefusal({ code: 400, message: 'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"This model does not support image input."}}' }), 'image_input');
  assert.equal(inputRefusal({ code: 400, message: 'API Error: 400 prompt is too long: 270001 tokens > 262144 maximum' }), 'context_too_long');
  assert.equal(inputRefusal({ code: 413, message: 'Input is too long for requested model.' }), 'context_too_long');
  // Not refusals: a passing fault, a wrong setting, a request never refused, an error with no words.
  assert.equal(inputRefusal({ code: 429, message: 'Too many requests' }), null);
  assert.equal(inputRefusal({ code: 503, message: 'At most 0 image(s) may be provided in one prompt.' }), null, 'only a refused request counts');
  assert.equal(inputRefusal({ code: 400, message: 'Unsupported value: reasoning effort "max"' }), null, 'a wrong setting is not cured by a fresh thread');
  assert.equal(inputRefusal({ message: 'I could not open the image you mentioned', codexErrorInfo: 'other' }), null);
  assert.equal(inputRefusal({ code: 400 }), null);
  assert.equal(inputRefusal({}), null); assert.equal(inputRefusal(null), null); assert.equal(inputRefusal('400 image'), null);
});

test('a refused thread is kept aside and the agent gets a fresh one with the same settings', async () => {
  const root = tempDir('factory-text-only-'), sessionFile = join(root, 'm0-a2.session.json');
  writeFileSync(sessionFile, JSON.stringify({ threadId: 'held-image-2', agentId: 'm0-a2' }));
  const original = readFileSync(sessionFile), recorded = [], requests = [];
  const rpc = { request: async (method, params) => { requests.push({ method, params }); return { thread: { id: 'fresh-2', status: { type: 'idle' } } }; } };
  const params = { model: 'qwen4', cwd: root, approvalPolicy: 'never', developerInstructions: 'You are m0-a2.' };
  const result = await replaceRefusedThread({ rpc, sessionFile, agentId: 'm0-a2', threadId: 'held-image-2', cause: 'image_input', params,
    record: (kind, body) => recorded.push({ kind, body }) });
  assert.equal(result.thread.id, 'fresh-2');
  assert.deepEqual(requests, [{ method: 'thread/start', params }]);
  assert.deepEqual(JSON.parse(readFileSync(sessionFile)), { threadId: 'fresh-2', agentId: 'm0-a2' }, 'the fresh thread is the session from now on');
  const preserved = join(root, `m0-a2.session.json.${hash(original)}.unavailable`);
  assert.deepEqual(recorded, [{ kind: 'agent.session_unavailable', body: { previousThreadId: 'held-image-2', preserved, cause: 'image_input', reason: INPUT_REFUSAL_REASONS.image_input } }]);
  assert.deepEqual(readFileSync(preserved), original, 'the old session is kept aside byte for byte');
  assert.match(INPUT_REFUSAL_REASONS.image_input, /reads text only/);
  // A restarted machine resumes the fresh thread, not the refused one.
  const resumed = await resumeRetainedThread({ rpc: { request: async (_method, { threadId }) => ({ thread: { id: threadId } }) }, sessionFile,
    params: { threadId: JSON.parse(readFileSync(sessionFile)).threadId }, record: () => assert.fail('nothing to record') });
  assert.equal(resumed.result.thread.id, 'fresh-2');
  await assert.rejects(replaceRefusedThread({ rpc, sessionFile, agentId: 'm0-a2', threadId: 'fresh-2', cause: 'rate_limit', params, record: () => {} }), /Unknown refusal/);
});

test('the fresh thread starts with a plain note, and a thread refused again at once waits before the next one', () => {
  assert.match(refusedThreadNote('held-image-2', 'image_input'), /refused your previous thread held-image-2: it held an image, and the model reads text only\. Do not open images/);
  assert.match(refusedThreadNote('long-3', 'context_too_long'), /grew longer than the model can read/);
  for (const cause of INPUT_REFUSALS) assert.match(refusedThreadNote('t', cause), /Reconcile your existing FACTORY claims/);
  assert.equal(REFUSED_THREAD_RETRY_MS, 10 * 60000);
  assert.equal(refusedThreadWait(undefined, 1000), 0, 'the first fresh thread comes at once');
  assert.equal(refusedThreadWait(1000, 1000 + 60000), REFUSED_THREAD_RETRY_MS - 60000);
  assert.equal(refusedThreadWait(1000, 1000 + REFUSED_THREAD_RETRY_MS + 1), 0, 'the wait ends by itself');
});

test('the fleet feed says in plain words why an agent got a fresh session', () => {
  assert.equal(fleetActivity({ kind: 'agent.session_unavailable', body: { cause: 'image_input' } }), 'the model refused its session for holding an image; it starts a fresh one');
  assert.equal(fleetActivity({ kind: 'agent.session_unavailable', body: { cause: 'context_too_long' } }), 'the model refused its session for being too long; it starts a fresh one');
  assert.equal(fleetActivity({ kind: 'agent.session_unavailable', body: { cause: 'no_rollout' } }), 'its session is not available');
  assert.match(fleetActivity({ kind: 'agent.session_replacement_waiting', body: {} }), /fresh one follows in a few minutes/);
});

test('the runtime gives a refused thread a fresh one and never resumes it', () => {
  const runtime = readFileSync(new URL('../src/cloud-lite/runtime.mjs', import.meta.url), 'utf8');
  assert.match(runtime, /const refused = status === 'failed' \? inputRefusal\(turn\.error\) : null;/);
  assert.match(runtime, /if \(refused && threadAgents\.has\(threadId\)\) onRefusedThread\(/);
  assert.match(runtime, /onRefusedThread = scheduleReplacement;/);
  assert.match(runtime, /await replaceRefusedThread\(\{ rpc, sessionFile: setup\.sessionFile,/);
  // The board must see the refused turn before the agent's session changes.
  assert.ok(runtime.indexOf('await trace.flush();') < runtime.indexOf('await replaceRefusedThread('));
  assert.match(runtime, /args: claudeImageArguments\(\{ imageInput: !providerTextOnly\(plan\.modelProvider\) \}\)/);
});

const policy = { mode: 'review-only', reason: 'The reviewer reads it.' };
const THREAD = '01a1390d-1da9-76a1-0a6e-af0c060ec3a4', FRESH = '01a1390d-1da9-76a1-0a6e-af0c060ec3b5', TURN = n => `01a1390e-1da9-76a1-0a6e-af0c060ec3a${n}`;

test('cloud board: an agent whose thread is refused is broken, not idle, and its tasks with stop rules are released at once', async t => {
  const plan = validateCloudLitePlan({ runId: 'refused-test', app: 'refused-test', goal: 'Write a guide', machines: 1, agentsPerMachine: 4, workflow: 'verified-v1' });
  const credentials = Object.fromEntries(agentInventory(plan).map(agent => [agent.id, `private-token-${agent.id}`]));
  const board = new CloudLiteBoard(join(tempDir('factory-text-only-board-'), 'board.sqlite'), { plan, credentials, operatorToken: 'private-operator-token' });
  t.after(() => board.close());
  const operator = board.authenticate('private-operator-token'), builder = board.authenticate(credentials['m0-a1']);
  const task = { problem: 'Write the guide', acceptance: 'Two sections', verificationPolicy: policy };
  board.call(operator, 'factory_assign', { taskId: 'limited', assignee: 'm0-a1', ...task, maxIdleTurns: 40, releaseTo: 'supervisor' });
  board.call(operator, 'factory_assign', { taskId: 'unlimited', assignee: 'm0-a1', ...task });
  board.registerSession('m0-a1', THREAD);
  const agent = () => board.inventory().find(item => item.id === 'm0-a1');

  // An ordinary failed turn is a turn like any other: counted, not broken.
  board.trace(builder, [{ seq: 1, kind: 'native.turn.started', body: { threadId: THREAD, turn: { id: TURN(1) } } },
    { seq: 2, kind: 'native.turn.completed', body: { threadId: THREAD, turn: { id: TURN(1), status: 'failed', error: { code: 503 } } } }]);
  assert.equal(agent().nativeRuntime.broken, undefined);
  assert.equal(board.workflow.getTask('limited').limitState.idleTurns, 1);

  // Codex's raw notification and the runtime's own record of the same refused turn both arrive; the first one counts.
  board.trace(builder, [{ seq: 3, kind: 'native.turn.started', body: { threadId: THREAD, turn: { id: TURN(2) } } },
    { seq: 4, kind: 'turn/completed', body: { threadId: THREAD, turn: { id: TURN(2), status: 'failed', error: { message: VLLM_IMAGE_400, codexErrorInfo: 'other' } } } },
    { seq: 5, kind: 'native.turn.completed', body: { threadId: THREAD, turn: { id: TURN(2), status: 'failed', error: { refused: 'image_input' } } } }]);
  const broken = agent().nativeRuntime;
  assert.equal(broken.broken.cause, 'image_input');
  assert.match(broken.broken.reason, /holds an image and the model reads text only/);
  assert.deepEqual(broken.failure, { category: 'turn_failed', refused: 'image_input' });
  const limited = board.workflow.getTask('limited');
  assert.equal(limited.status, 'paused', 'released at once, 1 turn into a limit of 40');
  assert.deepEqual(limited.releases.map(release => [release.rule, release.from, release.to]), [['broken', 'm0-a1', 'supervisor']]);
  assert.match(limited.releases[0].reason, /^m0-a1 is broken: the model refused its thread/);
  assert.equal(board.workflow.getTask('unlimited').assignee, 'm0-a1', 'a task without stop rules stays: nobody asked for it to move');
  assert.equal(board.snapshot().workflows.find(item => item.taskId === 'limited').releases.length, 1, 'the second record releases nothing more');

  // The fresh thread is the agent's session: it is no longer broken.
  board.registerSession('m0-a1', FRESH);
  board.trace(builder, [{ seq: 6, kind: 'native.thread.started', body: { threadId: FRESH, threadStatus: 'idle' } }]);
  assert.equal(agent().nativeRuntime.broken, undefined);
  assert.equal(agent().nativeRuntime.threadId, FRESH);
});

test('a board without stop rules shows a broken agent and moves none of its tasks', async t => {
  const plan = validateCloudLitePlan({ runId: 'refused-plain', app: 'refused-plain', goal: 'Write a guide', machines: 1, agentsPerMachine: 4, workflow: 'verified-v1' });
  const credentials = Object.fromEntries(agentInventory(plan).map(agent => [agent.id, `private-token-${agent.id}`]));
  const board = new CloudLiteBoard(join(tempDir('factory-text-only-plain-'), 'board.sqlite'), { plan, credentials, operatorToken: 'private-operator-token' });
  t.after(() => board.close());
  const operator = board.authenticate('private-operator-token'), builder = board.authenticate(credentials['m0-a2']);
  board.call(operator, 'factory_assign', { taskId: 'plain', assignee: 'm0-a2', problem: 'Write', acceptance: 'One page', verificationPolicy: policy });
  board.registerSession('m0-a2', THREAD);
  board.trace(builder, [{ seq: 1, kind: 'native.turn.started', body: { threadId: THREAD, turn: { id: TURN(1) } } },
    { seq: 2, kind: 'native.turn.completed', body: { threadId: THREAD, turn: { id: TURN(1), status: 'failed', error: { code: 400, message: 'prompt is too long: 270001 tokens > 262144 maximum' } } } }]);
  assert.equal(board.inventory().find(item => item.id === 'm0-a2').nativeRuntime.broken.cause, 'context_too_long');
  assert.equal(board.workflow.getTask('plain').assignee, 'm0-a2');
  assert.deepEqual(board.workflow.releaseBroken('m0-a2', { reason: 'm0-a2 is broken' }), { agentId: 'm0-a2', released: [] });
  assert.throws(() => board.workflow.releaseBroken('m0-a2', {}), /reason says in short words/);
});

test('canWakeAfterTurn wakes transiently failed turns after backoff, and never wakes refused or stopped turns', () => {
  const now = 100_000;
  assert.deepEqual(canWakeAfterTurn({ status: 'completed', stopped: false }, { now, hasWork: true }), { wake: true, reason: 'work' });
  assert.equal(canWakeAfterTurn({ status: 'inProgress', stopped: false }, { now, hasWork: true }).wake, false);
  assert.equal(canWakeAfterTurn({ status: 'failed', refused: 'image_input', stopped: false, failures: 1, retryAfter: 0 }, { now, hasWork: true }).wake, false);
  assert.equal(canWakeAfterTurn({ status: 'failed', stopped: true, failures: 1, retryAfter: 0 }, { now, hasWork: true }).wake, false);
  // Transient failure waits until retryAfter, then retries automatically (even without new work) or wakes on new work.
  assert.deepEqual(canWakeAfterTurn({ status: 'failed', stopped: false, failures: 1, retryAfter: now + TRANSIENT_RETRY_BASE_MS }, { now, hasWork: true }), { wake: false, reason: 'backoff' });
  assert.deepEqual(canWakeAfterTurn({ status: 'failed', stopped: false, failures: 1, retryAfter: now }, { now, hasWork: true }), { wake: true, reason: 'work_after_failure' });
  assert.deepEqual(canWakeAfterTurn({ status: 'failed', stopped: false, failures: 1, retryAfter: now }, { now, hasWork: false }), { wake: true, reason: 'transient_retry' });
  // Stops automatic transient retries after TRANSIENT_MAX_RETRIES consecutive failures.
  assert.equal(canWakeAfterTurn({ status: 'failed', stopped: false, failures: TRANSIENT_MAX_RETRIES + 1, retryAfter: 0 }, { now, hasWork: false }).wake, false);
});

test('fleetActivity reports unresolved and rejected workflow wakes honestly instead of claiming woken up', () => {
  assert.equal(fleetActivity({ kind: 'workflow.wake.pending', body: { status: 'dispatched' } }), 'waiting to wake up for new work');
  assert.match(fleetActivity({ kind: 'workflow.wake.pending', body: { status: 'unknown' } }), /unresolved/);
  assert.match(fleetActivity({ kind: 'workflow.wake.pending', body: { status: 'rejected' } }), /rejected/);
});
