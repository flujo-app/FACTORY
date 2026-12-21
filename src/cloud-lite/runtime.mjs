import { mkdirSync, readFileSync, writeFileSync, existsSync, copyFileSync, constants, createWriteStream, renameSync, rmSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, fork } from 'node:child_process';
import { promisify } from 'node:util';
import { freemem, totalmem, loadavg } from 'node:os';
import { CodexRpc, isRequestTimeout } from './rpc.mjs';
import { ClaudeSessionDriver, claudeCommandWrapper, claudeEnvironment, claudeImageArguments } from './claude-driver.mjs';
import { FlujoProgram, FlujoSessionDriver, FLUJO_WORKER_PORT, FLUJO_WORKER_SERVERS, flujoEnvironment } from './flujo-driver.mjs';
import { startCloudLiteCoordinator } from './server.mjs';
import { CloudLiteTrace } from './trace.mjs';
import { NativeOperatorStop } from './operator-stop.mjs';
import { NativeWorkflowWake } from './workflow-wake.mjs';
import { hash } from './protocol.mjs';
import { codexProviderConfig, flujoProviderModel, providerTextOnly } from '../model-provider.mjs';
import { resolveMcpServers } from './mcp-servers.mjs';
import { INPUT_REFUSAL_REASONS, REFUSED_THREAD_RETRY_MS, inputRefusal } from './input-refusal.mjs';

const threadStatuses = new Set(['active','idle','archived','notLoaded','systemError','notFound']);
const turnStatuses = new Set(['inProgress','completed','interrupted','failed']);

function nativeThreadStatus(value) { return threadStatuses.has(value) ? value : 'unknown'; }
function nativeTurnStatus(value) { return turnStatuses.has(value) ? value : 'unknown'; }
export const TRANSIENT_RETRY_BASE_MS = 15000;
export const TRANSIENT_RETRY_MAX_MS = 120000;
export const TRANSIENT_MAX_RETRIES = 5;
const transientRetryAfter = (failures, now) => now + Math.min(TRANSIENT_RETRY_MAX_MS, TRANSIENT_RETRY_BASE_MS * 2 ** (failures - 1));
/**
 * Whether an idle thread should wake in the monitor loop. Completed threads wake on new work;
 * threads that failed transiently (e.g. cold GPU 502/503, network timeout, rate limit — not an
 * input refusal and not stopped) back off and wake again instead of staying wedged forever.
 */
export function canWakeAfterTurn(state, { now = Date.now(), hasWork = false, maxRetries = TRANSIENT_MAX_RETRIES } = {}) {
  if (!state || state.stopped) return { wake: false, reason: null };
  if (state.status === 'completed') return hasWork ? { wake: true, reason: 'work' } : { wake: false, reason: null };
  if (state.status === 'failed' && !state.refused) {
    if (now < (state.retryAfter ?? 0)) return { wake: false, reason: 'backoff' };
    if (hasWork) return { wake: true, reason: 'work_after_failure' };
    if ((state.failures ?? 1) <= maxRetries) return { wake: true, reason: 'transient_retry' };
  }
  return { wake: false, reason: null };
}
export function nativeStopTurn(turns, terminalTurns, threadId) {
  const id = turns.get(threadId) ?? terminalTurns.get(threadId)?.id;
  if (!id) return null;
  const terminal = terminalTurns.get(threadId);
  return { id, status: terminal?.id === id ? terminal.status : 'inProgress' };
}
export function isCurrentNativeTurn(turns, threadId, notificationTurnId) {
  const current = turns.get(threadId);
  return !notificationTurnId || !current || notificationTurnId === current;
}
/**
 * The last turn the board recorded for a thread that was just resumed. A restarted runtime has forgotten
 * it, yet a stop command names the turn the board shows, so the runtime must know it again. A turn the
 * board still shows running while the thread is idle ended with the old process: it is closed as interrupted.
 */
export function resumedNativeTurn(known, threadId, threadStatus) {
  if (!known || known.threadId !== threadId || !known.turnId || threadStatus === 'active') return null;
  if (['completed', 'interrupted', 'failed'].includes(known.turnStatus)) return { id: known.turnId, status: known.turnStatus, closed: false };
  return known.turnStatus === 'inProgress' ? { id: known.turnId, status: 'interrupted', closed: true } : null;
}
/**
 * The last turn of a resumed thread that is working, as the worker program reads it back (a FLUJO run outlives its
 * runtime). A running one must be known here, or a message would try to start a second turn and a stop could not name it.
 * Without a readback of turns, the turn the board shows running is the one; nothing else is assumed.
 */
export function adoptedNativeTurn(known, threadId, thread) {
  if (thread?.status?.type !== 'active') return null;
  const last = thread.turns?.at(-1);
  if (last?.id) return { id: last.id, status: nativeTurnStatus(last.status) };
  return known?.threadId === threadId && known.turnId && known.turnStatus === 'inProgress' ? { id: known.turnId, status: 'inProgress' } : null;
}
/**
 * How long one agent's thread/resume may take. Reading a retained rollout is local work, but it can be slow;
 * every other request keeps the ordinary limit.
 */
export const THREAD_RESUME_TIMEOUT_MS = 120000;
/**
 * Resumes one agent's retained thread. When the worker program confirms that the thread has no persisted
 * history, or the resume does not answer in time, the session file is kept aside, `agent.session_unavailable`
 * is recorded and `unavailable` is returned: the caller starts a fresh thread for this agent only, and the
 * machine's other agents go on. A resume that timed out may still finish inside the worker program later; the
 * transport drops that late answer, so the agent is never bound to the old thread. Any other failure still throws.
 */
export async function resumeRetainedThread({ rpc, sessionFile, params, record, timeoutMs = THREAD_RESUME_TIMEOUT_MS }) {
  const { threadId } = params; let cause, reason;
  try { return { result: await rpc.request('thread/resume', params, timeoutMs) }; }
  catch (error) {
    if (error.code === -32600 && error.message === `no rollout found for thread id ${threadId}`) {
      cause = 'no_rollout';
      reason = 'The worker program confirmed that the prepared thread has no persisted history. Original board claims and repository state remain; reconcile before continuing.';
    } else if (isRequestTimeout(error)) {
      cause = 'resume_timeout';
      reason = `The worker program did not finish resuming the prepared thread within ${timeoutMs / 1000} seconds, so this agent starts a fresh thread. Original board claims and repository state remain; reconcile before continuing.`;
    } else throw error;
  }
  const preserved = setSessionAside(sessionFile);
  record('agent.session_unavailable', { previousThreadId: threadId, preserved, cause, reason });
  return { unavailable: { threadId, cause } };
}
/** Keeps an agent's session file aside, byte for byte, under a name that carries its hash; returns that name. */
export function setSessionAside(sessionFile) {
  const preserved = `${sessionFile}.${hash(readFileSync(sessionFile))}.unavailable`;
  try { copyFileSync(sessionFile, preserved, constants.COPYFILE_EXCL); } catch (copyError) { if (copyError.code !== 'EEXIST') throw copyError; }
  return preserved;
}
/** Starts an agent's native thread and records it as the agent's session, durably, before anything uses it. */
export async function startAgentThread({ rpc, sessionFile, agentId, params }) {
  const result = await rpc.request('thread/start', params);
  const fd = await open(sessionFile, 'w', 0o600);
  try { await fd.writeFile(JSON.stringify({ threadId: result.thread.id, agentId })); await fd.sync(); } finally { await fd.close(); }
  return result;
}
/**
 * Gives one agent a fresh thread after the model refused its current one for what it carries (an image a text-only
 * model cannot read, or more context than it takes; see input-refusal.mjs). As when a resume fails: the old session file
 * is kept aside, `agent.session_unavailable` is recorded with the cause and a plain reason, and a fresh thread becomes
 * the agent's session. The board keeps the agent's claims, inbox and tasks; only the conversation is new.
 */
export async function replaceRefusedThread({ rpc, sessionFile, agentId, threadId, cause, record, params }) {
  const reason = INPUT_REFUSAL_REASONS[cause];
  if (!reason) throw new TypeError(`Unknown refusal ${cause}.`);
  const preserved = setSessionAside(sessionFile);
  record('agent.session_unavailable', { previousThreadId: threadId, preserved, cause, reason });
  return startAgentThread({ rpc, sessionFile, agentId, params });
}
/** What an agent reads first on the fresh thread that replaced a refused one. */
export function refusedThreadNote(previousThreadId, cause) {
  const why = cause === 'image_input'
    ? 'held an image, and the model reads text only. Do not open images, screenshots or PDFs as pictures: work from file names, sizes and text you can extract with command line tools, and ask a teammate whose model reads images when you need a picture judged'
    : 'grew longer than the model can read. Keep command output short: read files in parts and filter long logs';
  return `The model refused your previous thread ${previousThreadId}: it ${why}. You continue on a fresh thread. Reconcile your existing FACTORY claims, inbox, checkout and GitHub state before continuing; do not replay previous delivery operations.\n`;
}
/** How long to wait before an agent's next fresh thread, so a thread refused again at once cannot spin (0: now). */
export const refusedThreadWait = (lastReplaced, now = Date.now(), interval = REFUSED_THREAD_RETRY_MS) => lastReplaced === undefined ? 0 : Math.max(0, lastReplaced + interval - now);
export async function finalizeNativeStopCommand({ prove, publish, flush, acknowledge, isRevoked, markStopped }) {
  await prove();
  if (isRevoked()) return false;
  publish();
  await flush();
  if (isRevoked()) return false;
  const result = await acknowledge();
  if (!result?.acknowledged || isRevoked()) return false;
  markStopped();
  return true;
}
/**
 * What differs between worker programs. Everything else (the board, operator commands, stop receipts,
 * traces, evidence and workflows) is shared code that talks to a driver through one contract.
 */
const WORKER_PROGRAMS = {
  codex: {
    home: '/data/codex', sessions: '/data/codex/sessions', exitTrace: 'codex.exit',
    prepare: ({ plan, index, home, providerMode }) => writeFileSync(join(home, 'config.toml'), providerMode ? providerConfigToml(plan, index)
      : 'cli_auth_credentials_store="ephemeral"\nforced_login_method="chatgpt"\n', { mode: 0o600 }),
    driver: ({ plan, home, githubToken, deployKey, providerKey, providerMode, repositoryDirectory, onStderr, refreshAuth }) => new CodexRpc({
      env: codexEnvironment({ plan, home, githubToken, deployKey, providerKey }), cwd: repositoryDirectory, onStderr,
      onRequest: async (method, params) => {
        if (method === 'account/chatgptAuthTokens/refresh' && !providerMode) return refreshAuth();
        throw new Error(`Unexpected Codex host request: ${method}`);
      } }),
    login: true,
    version: ({ run }) => run('codex', ['--version']),
  },
  claude: {
    home: '/data/claude', sessions: '/data/claude/projects', exitTrace: 'codex.exit', resumeNeedsSettings: true,
    prepare: ({ providerMode }) => writeFileSync(CLAUDE_COMMAND_WRAPPER, claudeCommandWrapper({ provider: providerMode }), { mode: 0o700 }),
    // Server settings carry the board credential and MCP keys: they stay out of /data/factory, which evidence collects.
    driver: ({ plan, index, home, githubToken, deployKey, providerKey, onStderr, getLiveAuth }) => new ClaudeSessionDriver({ args: claudeImageArguments({ imageInput: !providerTextOnly(plan.modelProvider) }), configDirectory: home, stateDirectory: '/data/factory', privateDirectory: '/data/factory-private', fixedModel: plan.modelProvider?.model, partialMessages: plan.traceDeltas === true, onStderr,
      // Read for every turn, so a refreshed subscription token reaches the next process.
      environment: () => claudeEnvironment({ plan, index, home, commandWrapper: CLAUDE_COMMAND_WRAPPER, githubToken, deployKey, providerKey, oauthToken: getLiveAuth()?.accessToken }) }),
    version: ({ run }) => run('claude', ['--version']),
  },
  flujo: {
    home: '/data/flujo', sessions: '/data/flujo/workspaces', exitTrace: 'flujo.exit', resumeNeedsSettings: true,
    // Conversations are the evidence. Keys, copied tool servers and browser data stay out of it.
    sessionsExclude: ['encryption_key.json', 'models.json', 'mcp_servers.json', 'mcp-servers', 'browser-profile', 'bash-utils', 'screenshots', 'recordings', 'snapshots', '.runtime-locks', 'node_modules'],
    sessionFields: agent => ({ agentRole: agent.role }),
    prepare: () => { mkdirSync('/data/results', { recursive: true, mode: 0o700 }); },
    driver: ({ plan, index, home, providerKey, onStderr }) => {
      const port = Number(process.env.FACTORY_FLUJO_PORT ?? FLUJO_WORKER_PORT);
      const extra = process.env.NODE_EXTRA_CA_CERTS ? { NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS } : {};
      const { teamConcurrency: concurrency, agentTurns, leadTurns, specialists, servers = FLUJO_WORKER_SERVERS } = plan.flujo ?? {};
      return new FlujoSessionDriver({ program: new FlujoProgram({ port, environment: () => flujoEnvironment({ home, port, extra }), onOutput: rotatingLog('/data/factory/flujo.log') }),
        stateDirectory: '/data/factory', privateDirectory: '/data/factory-private', servers, partialMessages: plan.traceDeltas === true, onStderr,
        team: { concurrency, agentTurns, leadTurns, specialists, roots: ['/data/results'] },
        modelRecord: model => flujoProviderModel(plan.modelProvider, { index, key: providerKey, model }) });
    },
    version: ({ rpc }) => rpc.version(),
  },
};
const CLAUDE_COMMAND_WRAPPER = '/data/factory/claude-command-env.sh';

/** FLUJO logs freely, so its log keeps only the newest two parts. */
function rotatingLog(file, partBytes = 32 * 1024 * 1024) {
  let stream = createWriteStream(file, { flags: 'a', mode: 0o600 }), bytes = 0;
  return text => {
    if (bytes >= partBytes) { stream.end(); renameSync(file, `${file}.1`); stream = createWriteStream(file, { flags: 'a', mode: 0o600 }); bytes = 0; }
    bytes += Buffer.byteLength(text); stream.write(text);
  };
}

export async function runCloudLiteMachine(config) {
  const { plan, index, credentials, operatorToken, initialAuth = {}, githubToken, evidenceTokens, providerKey, deployKey, mcpSecrets = {} } = config;
  // Optional: a self-hosted model provider instead of the subscription login, read-only
  // deploy-key repository access, a prepare hook for agent workspaces, operator-driven turns.
  const providerMode = Boolean(plan.modelProvider);
  const programName = plan.workerProgram ?? 'codex';
  const program = WORKER_PROGRAMS[programName];
  const evidenceRoots = { sessionsPath: program.sessions, ...(program.sessionsExclude ? { sessionsExclude: program.sessionsExclude } : {}) };
  const operatorSupervised = plan.supervision === 'operator';
  const extraSecrets = [providerKey, deployKey, ...Object.values(mcpSecrets)].filter(value => typeof value === 'string' && value.length >= 8);
  mkdirSync('/data/factory', { recursive: true, mode: 0o700 });
  // Earlier versions kept the repository's private key here, where evidence collects everything.
  rmSync('/data/factory/deploy_key', { force: true });
  let coordinator, evidenceProcess, evidenceSealing=false, evidenceFinal=false, deadlineRequested=false, sealRequested=false;
  const stopIds=new Map();
  const boardPort = Number(process.env.FACTORY_BOARD_PORT ?? 4200);
  if (index === 0) coordinator = await startCloudLiteCoordinator({ database: '/data/factory/control.sqlite', plan, credentials, operatorToken, auth: initialAuth, githubToken, port: boardPort });
  const retainedEvidence=existsSync('/data/factory-evidence/state.json')?JSON.parse(readFileSync('/data/factory-evidence/state.json')):null;
  const sealedCheckpoint=retainedEvidence?.receipt?.checkpoint?.final?retainedEvidence.receipt.checkpoint:retainedEvidence?.pending?.final?retainedEvidence.pending:null;
  if(sealedCheckpoint){
    if(!retainedEvidence.receipt?.checkpoint.final){
      const child=fork(fileURLToPath(new URL('./evidence-worker.mjs',import.meta.url)),[],{stdio:['ignore','ignore','ignore','ipc'],windowsHide:true});
      child.on('error',()=>{});
      child.send({action:'start',runId:plan.runId,machineId:`m${index}`,url:plan.collection.url,token:evidenceTokens?.[`m${index}`],intervalMs:plan.collection.intervalMs??60000,sessions:sealedCheckpoint.sessions,...evidenceRoots});
      child.send({action:'finalize',sessions:sealedCheckpoint.sessions});
    }
    return {sealed:true,stop:async()=>coordinator?.close()};
  }
  const boardMachine = process.env.FACTORY_BOARD_MACHINE_ID;
  // A provider without a private network (Sprites) gives worker machines the board's public https address instead.
  const boardOrigin = process.env.FACTORY_BOARD_ORIGIN;
  if (boardOrigin !== undefined && !/^https:\/\/[^/?#]+$/.test(boardOrigin)) throw new Error('FACTORY_BOARD_ORIGIN must be an https origin.');
  const boardUrl = index === 0 ? `http://127.0.0.1:${boardPort}` : boardOrigin ?? (boardMachine
    ? `http://${boardMachine}.vm.${plan.app}.internal:${boardPort}` : `https://${plan.app}.fly.dev`);
  const machine = `m${index}`; const rootId = `${machine}-a0`; const rootToken = credentials[rootId];
  const request = async (route, body, token = rootToken) => {
    // These control reads/checkpoints and stable-id commands are replay safe.
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await fetch(boardUrl + route, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(30000) });
        if (!response.ok) throw Object.assign(new Error(`Coordinator ${route} returned ${response.status}.`), { status: response.status });
        return response.json();
      } catch (error) {
        if (attempt >= 4 || error.status && error.status < 500) throw error;
        await new Promise(resolve => setTimeout(resolve, 1000 * (attempt + 1)));
      }
    }
  };
  let bootstrap;
  for (;;) { try { bootstrap = await request('/bootstrap', {}); break; } catch { await new Promise(resolve => setTimeout(resolve, 3000)); } }
  if(bootstrap.sealRequested){
    const sessions=bootstrap.agents.map(agent=>{
      const native=agent.nativeRuntime,receipt=native?.operatorStopReceipt;
      if(!receipt || receipt.threadId!==native.threadId)throw new Error('Sealed run has incomplete native stop evidence.');
      return{agentId:agent.id,threadId:receipt.threadId,stopId:receipt.commandId};
    });
    const child=fork(fileURLToPath(new URL('./evidence-worker.mjs',import.meta.url)),[],{stdio:['ignore','ignore','ignore','ipc'],windowsHide:true});child.on('error',()=>{});
    child.send({action:'start',runId:plan.runId,machineId:machine,url:plan.collection.url,token:evidenceTokens?.[machine],intervalMs:plan.collection.intervalMs??60000,sessions,...evidenceRoots});
    child.send({action:'finalize',sessions});return{sealed:true,stop:async()=>coordinator?.close()};
  }
  if(plan.shutdown && Date.now()>=Date.parse(plan.shutdown.deadlineUtc))throw new Error('Work deadline has passed; preserve existing evidence and reconcile shutdown without restarting agents.');
  const repositoryDirectory = plan.repository ? '/data/repository' : '/data/workspace';
  if(!plan.repository)mkdirSync(repositoryDirectory,{recursive:true,mode:0o700});
  const gitEnv = { ...process.env, GH_TOKEN: githubToken, GIT_TERMINAL_PROMPT: '0' };
  delete gitEnv.FACTORY_CLOUD_BOOTSTRAP_B64;
  if (deployKey) {
    // Read-only repository access: an SSH deploy key and GitHub's published host key. The key stays out of evidence.
    mkdirSync('/data/factory-private', { recursive: true, mode: 0o700 });
    writeFileSync('/data/factory-private/deploy_key', deployKey.endsWith('\n') ? deployKey : deployKey + '\n', { mode: 0o600 });
    writeFileSync('/data/factory/known_hosts', GITHUB_KNOWN_HOSTS, { mode: 0o600 });
    gitEnv.GIT_SSH_COMMAND = 'ssh -i /data/factory-private/deploy_key -o IdentitiesOnly=yes -o UserKnownHostsFile=/data/factory/known_hosts -o StrictHostKeyChecking=yes';
    delete gitEnv.GH_TOKEN;
  }
  const cloneUrl = repository => deployKey ? `git@github.com:${repository}.git` : `https://github.com/${repository}.git`;
  const execute = promisify(execFile);
  const run = async (command, args, cwd) => {
    try { return (await execute(command, args, { cwd, env: gitEnv, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })).stdout; }
    catch (error) { throw new Error(`${command} failed (${error.code}).`); }
  };
  // A completed prepare hook may remove repository metadata on purpose; a restarted
  // machine then reuses the prepared workspaces instead of cloning again.
  const preparedFile = '/data/factory/prepare-result.json';
  const alreadyPrepared = Boolean(plan.prepare) && existsSync(preparedFile);
  if (plan.repository && !alreadyPrepared && !existsSync(join(repositoryDirectory, '.git'))) await run('git', ['clone', cloneUrl(plan.repository), repositoryDirectory]);
  if (plan.repositoryRevision && !alreadyPrepared) {
    await run('git', ['fetch', 'origin', plan.repositoryRevision], repositoryDirectory);
    const pinned = (await run('git', ['rev-parse', `${plan.repositoryRevision}^{commit}`], repositoryDirectory)).trim();
    if (pinned !== plan.repositoryRevision) throw new Error('Repository snapshot identity mismatch.');
  }
  if(plan.repository && !alreadyPrepared){
    await run('git', ['config', 'user.name', 'FACTORY swarm'], repositoryDirectory);
    await run('git', ['config', 'user.email', 'flujo.com.co@gmail.com'], repositoryDirectory);
    if (githubToken && !deployKey) await run('gh', ['auth', 'setup-git'], repositoryDirectory);
    // Agents that work in prepared folders (no per-agent worktree) need the pinned source checked out.
    if (plan.prepare && plan.repositoryRevision) await run('git', ['checkout', '--detach', '--force', plan.repositoryRevision], repositoryDirectory);
  }
  // The prepare hook builds each agent's workspace from the pinned source once per machine.
  let prepared = alreadyPrepared ? JSON.parse(readFileSync(preparedFile, 'utf8')) : null;
  if (plan.prepare && !prepared) {
    prepared = await runPrepareHook({ plan, index, repositoryDirectory, env: gitEnv });
    writeFileSync(preparedFile, JSON.stringify(prepared), { mode: 0o600 });
  }
  const home = program.home; mkdirSync(home, { recursive: true, mode: 0o700 });
  // A fresh native harness has only the explicitly configured FACTORY MCP server.
  program.prepare({ plan, index, home, providerMode });
  const traces = new Map();
  const workflowWakes = new Map();
  for (const agent of bootstrap.agents) {
    const position = await request('/trace-position', {}, agent.token);
    traces.set(agent.id, new CloudLiteTrace({ file: `/data/factory/${agent.id}.jsonl`, url: boardUrl, token: agent.token, remoteSequence: position.sequence,
      secrets: [githubToken, initialAuth.accessToken, operatorToken, ...extraSecrets, ...Object.values(credentials),...Object.values(evidenceTokens??{})] }));
  }
  const rootTrace = traces.get(rootId); const threadAgents = new Map(); const states = new Map(); const turns = new Map(); const terminalTurns = new Map(); const transientFailures = new Map(); const inboxVersions = new Map(); const workflowVersions = new Map(); const consumedVersions = new Map(); const stoppedThreads = new Set(); const stoppingThreads = new Set(); const revokedStopCommands = new Set(); const pendingStopCommands = new Map(); const unfinishedStops = new Map(); const inboxReads = new Map(); const stopControllers = new Map(); const retiredThreads = new Map(); let onRefusedThread = () => {}; let stopping = false; let stopPromise; let timer; let monitoring; let liveAuth = bootstrap.auth;
  const refreshAuth = async () => {
    const auth = await request('/auth', { refresh: true, previousTokenHash: hash(liveAuth.accessToken) });
    if (auth.chatgptAccountId !== initialAuth.chatgptAccountId) throw new Error('Subscription identity changed.');
    for (const trace of traces.values()) trace.secrets.push(auth.accessToken);
    liveAuth = auth;
    return auth;
  };
  const rpc = program.driver({ plan, index, home, githubToken, deployKey, providerKey, providerMode, repositoryDirectory, refreshAuth, getLiveAuth: () => liveAuth,
    onStderr: text => rootTrace.record(`${programName}.stderr`, { text }) });
  if (!providerMode) rpc.on('authFailed', () => { void refreshAuth().catch(error => rootTrace.record('auth.refresh_pending', { message: error.message })); });
  rpc.on('notification', value => {
    const threadId = value.params?.threadId ?? value.params?.thread?.id;
    // A thread set aside after a refusal still reports to its agent's trace.
    const agent = threadAgents.get(threadId) ?? retiredThreads.get(threadId) ?? rootId;
    // Streaming deltas are most notifications and carry no state; item/completed has the content.
    if (plan.traceDeltas === true || !isStreamingDelta(value.method)) traces.get(agent).record(value.method, value.params ?? {});
    if (value.method === 'thread/started' || value.method === 'thread/resumed'
      || value.method === 'thread/status/changed' && value.params?.status?.type === 'active') stopControllers.get(threadId)?.invalidateReceipts();
    const turn = value.params?.turn ?? {};
    const turnId = turn.id ?? turns.get(threadId);
    if (value.method === 'turn/started') {
      consumedVersions.set(threadId, { inboxVersion: inboxVersions.get(threadId) ?? 0, workflowVersion: workflowVersions.get(threadId) ?? 0 });
      states.delete(threadId);
      terminalTurns.delete(threadId);
      turns.set(threadId, turnId);
      stopControllers.get(threadId)?.observeTurnStarted({ threadId, turnId });
      if (threadId) traces.get(agent).record('native.turn.started', { threadId, turn: { ...(turnId ? { id: turnId } : {}), status: 'inProgress' } });
    }
    if (value.method === 'turn/completed') {
      if (!isCurrentNativeTurn(turns, threadId, turnId)) return;
      const status = nativeTurnStatus(turn.status);
      terminalTurns.set(threadId, { id: turnId, status });
      // A thread the model refused for what it carries (an image, too much context) would be refused on every later turn.
      const refused = status === 'failed' ? inputRefusal(turn.error) : null;
      const now = Date.now();
      const effectiveStatus = stoppedThreads.has(threadId) ? 'stopped' : status;
      if (effectiveStatus === 'completed') transientFailures.delete(threadId);
      const failures = effectiveStatus === 'failed' && !refused ? (transientFailures.get(threadId) ?? 0) + 1 : 0;
      if (failures) transientFailures.set(threadId, failures);
      // What arrived after the turn began is still new: the agent may have ended it without seeing that.
      states.set(threadId, { status: effectiveStatus, completed: now, turnId, ...(consumedVersions.get(threadId) ?? { inboxVersion: 0, workflowVersion: 0 }),
        ...(refused ? { refused } : {}), ...(failures ? { failures, retryAfter: transientRetryAfter(failures, now) } : {}) });
      if (threadId) {
        const errorCode = turn.error?.code;
        traces.get(agent).record('native.turn.completed', { threadId, turn: { ...(turnId ? { id: turnId } : {}), status,
          ...((status === 'failed' || status === 'interrupted')
            ? { error: { ...(Number.isSafeInteger(errorCode) && Math.abs(errorCode) <= 1000000 ? { code: errorCode } : {}), ...(refused ? { refused } : {}) } } : {}) } });
      }
      stopControllers.get(threadId)?.observeTerminal({ threadId, turnId, status });
      if (refused && threadAgents.has(threadId)) onRefusedThread(threadAgents.get(threadId), threadId, refused);
    }
  });
  rpc.on('exit', result => { rootTrace.record(program.exitTrace, result); void stop(); });
  timer = setInterval(async () => {
    for (const [id, trace] of traces) {
      try { await trace.flush(); } catch (error) { rootTrace.record('trace.delivery_pending', { agent: id, message: error.message }); }
    }
  }, 1000);
  await rpc.initialize();
  // A self-hosted provider authenticates with its key; no subscription login is involved.
  if (!providerMode && program.login) await rpc.request('account/login/start', { type: 'chatgptAuthTokens', ...bootstrap.auth });
  rootTrace.record('machine.ready', { machine, node: process.version, [programName]: await program.version({ run, rpc }), configuration: { cpuKind: plan.cpuKind, cpus: plan.cpus, memoryMb: plan.memoryMb, diskGb: plan.diskGb }, agents: bootstrap.agents.map(x => ({ id: x.id, role: x.role })) });
  const proxy = fileURLToPath(new URL('../../bin/factory-cloud-mcp.mjs', import.meta.url));
  // Each agent's thread settings, kept so a refused thread can be replaced with the same ones.
  const setups = new Map(); const replacing = new Set(); const lastReplaced = new Map(); const bootRetries = new Set();
  const startParams = setup => ({ model: setup.agent.role === 'orchestrator' ? plan.model : plan.subagentModel, cwd: setup.directory, approvalPolicy: 'never', sandbox: setup.sandbox, config: setup.configOverride,
    developerInstructions: setup.instructions, serviceName: `factory.${plan.runId}.${setup.agent.id}`, historyMode: 'legacy', ...program.sessionFields?.(setup.agent) });
  const enrol = async (agent, threadId) => {
    threadAgents.set(threadId, agent.id);
    if(plan.workflow)workflowWakes.set(threadId,new NativeWorkflowWake({rpc,threadId,file:`/data/factory/${agent.id}.${threadId}.wake.json`,effort:plan.reasoningEffort,onEvent:body=>traces.get(agent.id).record('workflow.wake.pending',body)}));
    stopControllers.set(threadId, new NativeOperatorStop({ rpc, threadId,
      getTurn: () => nativeStopTurn(turns, terminalTurns, threadId),
      trace: (kind, body) => traces.get(agent.id).record(kind, body), flush: () => traces.get(agent.id).flush() }));
    await request('/operator/session', { agent: agent.id, session: threadId }, operatorToken);
    traces.get(agent.id).record('agent.enrolled', { threadId, agentId: agent.id, machine, parentId: agent.id === rootId ? null : rootId });
  };
  /**
   * Starts a turn on an idle thread. A start that fails leaves the thread failed with a back-off, like a turn that failed
   * transiently, and keeps its text: the monitor loop tries it again instead of forgetting the agent.
   */
  const startTurn = async (threadId, input, state) => {
    const before = turns.get(threadId); states.delete(threadId);
    try { await rpc.request('turn/start', { threadId, input: [{ type: 'text', text: input }], effort: plan.reasoningEffort }); }
    catch (error) {
      // Unless the turn began after all, and its own notifications tell the rest.
      if (!states.has(threadId) && turns.get(threadId) === before) {
        const failures = (transientFailures.get(threadId) ?? 0) + 1, now = Date.now(); transientFailures.set(threadId, failures);
        states.set(threadId, { ...state, status: 'failed', completed: now, input, failures, retryAfter: transientRetryAfter(failures, now) });
      }
      throw error;
    }
  };
  const firstTurn = async (agent, threadId, { recovering, note = '' }) => {
    const workflowNote = plan.workflow ? `\nYour team has exactly one independent reviewer: ${machine}-a${plan.agentsPerMachine-1}. Other workers produce deliverables. Orchestrators use factory_assign to retain the original goal/acceptance as a parent task and delegate child tasks; the SDK selects your reviewer. Choose task-appropriate executable gates or explicitly explain a review-only policy when objective checks do not apply. The orchestrator integrates accepted child outputs and submits the parent deliverable. Use factory_submit_workspace with selected relative paths, a stable submissionId and a summary; the SDK freezes files, transfers chunks and renews the claim. No Git metadata is required. Reviewers inspect the frozen packet and artifacts, then use factory_review; never edit the candidate or approve their own work. Semantic review, executable checks and delivery permission are separate. Revise rejected candidates. Continue useful unblocked work while checks are unavailable. Read your inbox/next actions and finish idle turns; the SDK wakes you on relevant events.\n` : '';
    const input = note + workflowNote + (agent.role === 'orchestrator' ? plan.goal : `Work under ${rootId} toward this goal. Check inbox and shared ownership first:\n${plan.goal}`);
    if(plan.workflow){
      const state={status:'completed',completed:Date.now(),inboxVersion:0,workflowVersion:0};
      states.set(threadId,state);
      // Recovery is a new wake after the last turn, not a repeat of the first one, which was delivered already.
      const wakes=workflowWakes.get(threadId);
      let wake;
      try{wake=await wakes.wake({trigger:recovering?`recover:${wakes.intent?.turnId??turns.get(threadId)??'none'}`:'initial',input,initial:!recovering});}
      catch(error){
        // As a start that failed: the thread is failed with a back-off, and the monitor loop wakes it again.
        if(states.get(threadId)===state){
          const failures=(transientFailures.get(threadId)??0)+1,now=Date.now();transientFailures.set(threadId,failures);
          states.set(threadId,{...state,status:'failed',completed:now,failures,retryAfter:transientRetryAfter(failures,now)});
        }
        throw error;
      }
      if(wake.status!=='delivered')traces.get(agent.id).record('workflow.wake.pending',{threadId,status:wake.status});
    }else await startTurn(threadId, input, { inboxVersion: 0 });
  };
  /**
   * The model refused an agent's thread for what it carries (an image, or too much context): every later turn would be
   * refused the same way. The agent gets a fresh thread with the same settings and its board work intact. A thread
   * refused again soon after waits REFUSED_THREAD_RETRY_MS first; a replacement that fails is tried again after that.
   */
  const scheduleReplacement = (agentId, threadId, cause) => {
    if (replacing.has(agentId) || stopping || evidenceSealing) return;
    replacing.add(agentId);
    const wait = refusedThreadWait(lastReplaced.get(agentId));
    if (wait) traces.get(agentId).record('agent.session_replacement_waiting', { threadId, cause, waitMs: wait });
    setTimeout(() => { void replaceThread(agentId, threadId, cause); }, wait);
  };
  onRefusedThread = scheduleReplacement;
  const replaceThread = async (agentId, threadId, cause) => {
    const setup = setups.get(agentId), trace = traces.get(agentId);
    if (stopping || evidenceSealing || threadAgents.get(threadId) !== agentId) { replacing.delete(agentId); return; }
    // From here the old thread takes no more operator messages; they wait on the board for the fresh one.
    threadAgents.delete(threadId); retiredThreads.set(threadId, agentId); lastReplaced.set(agentId, Date.now());
    let result;
    try {
      // The board must see the refused turn on the old thread before the agent's session changes.
      try { await trace.flush(); } catch (error) { rootTrace.record('trace.delivery_pending', { agent: agentId, message: error.message }); }
      result = await replaceRefusedThread({ rpc, sessionFile: setup.sessionFile, agentId, threadId, cause, record: (kind, body) => trace.record(kind, body), params: startParams(setup) });
      for (const map of [states, turns, terminalTurns, transientFailures, stopControllers, workflowWakes, inboxVersions, workflowVersions, consumedVersions, pendingStopCommands, unfinishedStops, inboxReads]) map.delete(threadId);
      stoppedThreads.delete(threadId); stoppingThreads.delete(threadId);
      const fresh = result.thread.id;
      await enrol(setup.agent, fresh);
      const status = result.thread?.status?.type;
      trace.record('native.thread.started', { threadId: fresh, ...(status ? { threadStatus: nativeThreadStatus(status) } : {}) });
      replacing.delete(agentId);
      if (!operatorSupervised) await firstTurn(setup.agent, fresh, { recovering: false, note: refusedThreadNote(threadId, cause) });
    } catch (error) {
      trace.record('agent.session_replacement_pending', { threadId, cause, message: error.message });
      replacing.delete(agentId);
      // No fresh thread yet: the agent keeps its old one for now and is tried again later.
      if (!result) { retiredThreads.delete(threadId); threadAgents.set(threadId, agentId); scheduleReplacement(agentId, threadId, cause); }
    }
  };
  for (const agent of bootstrap.agents) {
    // With a prepare hook, each agent works in the folder the hook prepared for its slot.
    const slot = prepared?.agents?.[Number(agent.id.split('-a')[1])];
    const directory = slot?.cwd ?? join('/data/worktrees', agent.id); mkdirSync('/data/worktrees', { recursive: true });
    if (!existsSync(directory)) {
      if(plan.repository && !slot)await run('git', ['worktree', 'add', '--detach', directory, plan.repositoryRevision ?? 'HEAD'], repositoryDirectory);
      else mkdirSync(directory,{recursive:true,mode:0o700});
    }
    const sessionFile = `/data/factory/${agent.id}.session.json`;
    const { sandbox, config: configOverride } = nativeAgentConfig({ plan, slot, directory, mcpSecrets,
      board: boardServer({ proxy, url: boardUrl, token: agent.token, plan }) });
    // The job-board part is always kept; agentInstructions, or a seat's own text from a prepare hook, replace only the role part.
    const jobBoard = `You are ${agent.id}, ${agent.role}, on machine ${machine}. Your orchestrator is ${rootId}. Team: ${bootstrap.agents.map(x => x.id).join(', ')}.\nUse FACTORY identity/status/claim/message/inbox/checkpoint tools. Claim a stable task:<name> before work (issue:/pr: are available for repository work). One team owns each item. Orchestrators coordinate across teams; workers communicate within their team.`;
    const instructions = `${jobBoard}\n` + (slot?.instructions ?? plan.agentInstructions ?? `${agent.role === 'orchestrator' ? 'Actively decompose and complete the original goal. Delegate useful work, resolve dependencies, and integrate the outputs into one coherent final deliverable. Keep unmet acceptance requirements open.' : 'Produce or independently review your assigned deliverable and report evidence and remaining requirements.'}\nRetain native tools. Respect task-specific instructions and validation/publication policy. Work can be research, analysis, documents, data, operations or software; do not invent a repository or software checks for unrelated tasks. Save deliverables under your workspace or /data/results. Record progress and evidence. Credentials must never enter deliverables, messages or traces.\nThe original user goal follows unchanged.`);
    const setup = { agent, directory, sessionFile, sandbox, configOverride, instructions }; setups.set(agent.id, setup);
    await bootAgent(setup, {});
  }
  /**
   * Gives one agent its thread at boot, enrols it and starts its first turn. `progress` keeps the steps already done. A step
   * that fails (the worker program refuses or does not answer, the board cannot be reached) costs only this agent a wait: it
   * is tried again from that step after the back-off of a failed turn, and the machine's other agents go on. Uncaught, such
   * an error ended the runtime, with every agent on the machine and, on m0, the board.
   */
  async function bootAgent(setup, progress) {
    try { await bootSteps(setup, progress); }
    catch (error) {
      if (stopping || evidenceSealing) return;
      const failures = progress.failures = (progress.failures ?? 0) + 1, waitMs = transientRetryAfter(failures, 0);
      traces.get(setup.agent.id).record('agent.start_pending', { message: error.message, failures, waitMs });
      const retry = setTimeout(() => { bootRetries.delete(retry); if (!stopping && !evidenceSealing) void bootAgent(setup, progress); }, waitMs);
      bootRetries.add(retry);
    }
  }
  async function bootSteps(setup, progress) {
    const { agent, directory, sessionFile, sandbox, configOverride, instructions } = setup;
    if (!progress.result) {
      progress.recovering ??= existsSync(sessionFile);
      if (progress.recovering) {
        const retained = JSON.parse(readFileSync(sessionFile));
        // A thread that cannot be resumed (no history, or no answer in time) costs only this agent its old thread.
        const resumed = await resumeRetainedThread({ rpc, sessionFile, record: (kind, body) => traces.get(agent.id).record(kind, body),
          params: { threadId: retained.threadId, cwd: directory, config: configOverride, approvalPolicy: 'never', sandbox,
            // A driver without a long-lived native session needs these again after a restart.
            ...(program.resumeNeedsSettings ? { model: agent.role === 'orchestrator' ? plan.model : plan.subagentModel, developerInstructions: instructions } : {}), ...program.sessionFields?.(agent) } });
        if (resumed.unavailable) { progress.unavailable = resumed.unavailable; progress.recovering = false; }
        else progress.result = resumed.result;
      }
      progress.result ??= await startAgentThread({ rpc, sessionFile, agentId: agent.id, params: startParams(setup) });
    }
    const { result, recovering, unavailable } = progress;
    const threadId = result.thread.id;
    if (!progress.enrolled) { await enrol(agent, threadId); progress.enrolled = true; }
    // Recovery observes existing live work; it never replays a retained running turn.
    const current = recovering ? await rpc.request('thread/read', { threadId, includeTurns: result.thread?.status?.type === 'active' }) : null;
    const observedThreadStatus = current?.thread?.status?.type ?? result.thread?.status?.type;
    const threadEvent = recovering ? 'thread.resumed' : 'thread.started';
    traces.get(agent.id).record('native.' + threadEvent, { threadId,
      ...(observedThreadStatus ? { threadStatus: nativeThreadStatus(observedThreadStatus) } : {}) });
    // A turn the old process never finished is closed on the board, or a later stop could not name its target.
    if (result.recoveredTurn) {
      turns.set(threadId, result.recoveredTurn.id);
      terminalTurns.set(threadId, result.recoveredTurn);
      traces.get(agent.id).record('native.turn.completed', { threadId, turn: result.recoveredTurn });
    } else if (current?.thread?.status?.type === 'active') {
      const adopted = adoptedNativeTurn(agent.nativeRuntime, threadId, current.thread);
      if (adopted) turns.set(threadId, adopted.id);
      // Only what the run started still works, not the run itself.
      if (adopted && adopted.status !== 'inProgress') {
        terminalTurns.set(threadId, adopted);
        states.set(threadId, { status: adopted.status, completed: Date.now(), inboxVersion: 0 });
      }
    } else if (recovering) {
      const known = resumedNativeTurn(agent.nativeRuntime, threadId, observedThreadStatus);
      if (known) {
        turns.set(threadId, known.id);
        terminalTurns.set(threadId, { id: known.id, status: known.status });
        // As after a live turn end: the next operator message starts a new turn.
        states.set(threadId, { status: known.status, completed: Date.now(), inboxVersion: 0 });
        if (known.closed) traces.get(agent.id).record('native.turn.completed', { threadId, turn: { id: known.id, status: known.status } });
      }
    }
    // Operator-supervised agents start idle; every turn comes from a durable operator message.
    if (!operatorSupervised && current?.thread.status?.type !== 'active') {
      const recoveryNote = unavailable ? `The prior prepared session ${unavailable.threadId} ${unavailable.cause === 'resume_timeout' ? 'could not be resumed in time, so you continue on a fresh thread' : 'has no persisted rollout'}. Reconcile your existing FACTORY claims, inbox, checkout and GitHub state before continuing; do not replay previous delivery operations.\n` : '';
      // A first turn that fails leaves the thread failed with a back-off: the monitor loop tries it again, as any start it makes.
      try { await firstTurn(agent, threadId, { recovering, note: recoveryNote }); }
      catch (error) { rootTrace.record('continuation.failed', { threadId, message: error.message }); }
    }
  }
  let monitoringBusy = false;
  const evidenceSessions=()=>[...threadAgents].map(([threadId,agentId])=>({threadId,agentId,...(stopIds.has(threadId)?{stopId:stopIds.get(threadId)}:{})}));
  const launchCollector=()=>{
    if(!plan.collection || evidenceFinal || evidenceProcess?.connected)return;
    evidenceProcess=fork(fileURLToPath(new URL('./evidence-worker.mjs',import.meta.url)),[],{stdio:['ignore','ignore','ignore','ipc'],windowsHide:true});
    evidenceProcess.on('error',()=>{});
    evidenceProcess.on('message',message=>{
      if(message.type==='evidence.final')evidenceFinal=true;
      writeFileSync('/data/factory-evidence-status.json',JSON.stringify({at:new Date().toISOString(),...message}),{mode:0o600});
    });
    evidenceProcess.send({action:'start',runId:plan.runId,machineId:machine,url:plan.collection.url,token:evidenceTokens?.[machine],intervalMs:plan.collection.intervalMs??60000,sessions:evidenceSessions(),...evidenceRoots});
  };
  launchCollector();
  monitoring = setInterval(async () => {
    if (monitoringBusy) return; monitoringBusy = true;
    try {
    if(!evidenceSealing)rootTrace.record('machine.health', { uptime: process.uptime(), freeMemory: freemem(), totalMemory: totalmem(), load: loadavg(), process: process.memoryUsage(),
      disk: (await run('df', ['-B1', '/data'])).trim(), processes: (await run('ps', ['-eo', 'pid,ppid,rss,pcpu,comm'])).trim() });
    if(plan.shutdown && Date.now()>=Date.parse(plan.shutdown.deadlineUtc) && !deadlineRequested){
      let asked=true;
      for(const [threadId,agentId]of threadAgents){
        try{await request('/operator/command',{id:`deadline-${plan.runId}-${agentId}`,recipient:agentId,action:'stop',expectedThreadId:threadId},operatorToken);}
        // One the board refuses (for example because the run is sealed already) is asked again later and holds up nothing else.
        catch(error){if(!error.status)throw error;asked=false;rootTrace.record('deadline.stop_pending',{agent:agentId,message:error.message});}
      }
      deadlineRequested=asked;
    }
    for (const [threadId, agentId] of threadAgents) {
      const agent = bootstrap.agents.find(x => x.id === agentId);
      const polled = Date.now();
      const incoming = await request('/commands', {}, agent.token);
      if(incoming.sealRequested)sealRequested=true;
      inboxVersions.set(threadId, incoming.inboxVersion ?? 0);
      workflowVersions.set(threadId, incoming.workflowVersion ?? 0);
      inboxReads.set(threadId, { version: incoming.inboxSeen ?? 0, polled });
      // The board no longer lists a stop it acknowledged, but when that answer was lost the stop still has to be finished here.
      const commands = !incoming.commands.length && unfinishedStops.has(threadId) ? [unfinishedStops.get(threadId)] : incoming.commands;
      try {
      for (const command of commands) {
        if (command.action === 'stop') {
          if (revokedStopCommands.has(command.id)) continue;
          stoppingThreads.add(threadId);
          // One stop at a time for an agent. One that failed is tried again in the next round, until it is proven or revoked.
          if (!pendingStopCommands.has(threadId)) {
            pendingStopCommands.set(threadId, command.id); unfinishedStops.set(threadId, command);
            void (async () => {
              const completed = await finalizeNativeStopCommand({
                prove: () => stopControllers.get(threadId).stop(command.id, {
                  expectedThreadId: command.expectedThreadId, expectedTurnId: command.expectedTurnId,
                }),
                publish: () => traces.get(agentId).record('supervisor.command', { id: command.id, action: 'stop' }),
                flush: () => traces.get(agentId).flush(),
                acknowledge: async () => {
                  const answer = await request('/commands', { acknowledge: command.id }, agent.token);
                  if (answer?.cancelled) revokedStopCommands.add(command.id);
                  return answer;
                },
                isRevoked: () => revokedStopCommands.has(command.id),
                markStopped: () => {
                  stoppedThreads.add(threadId);
                  stopIds.set(threadId,command.id);
                  states.set(threadId, { status: 'stopped', completed: Date.now(), inboxVersion: inboxVersions.get(threadId) ?? 0 });
                },
              });
              if (!completed && !revokedStopCommands.has(command.id)) throw new Error('The board did not accept the proof of this stop.');
              if (unfinishedStops.get(threadId)?.id === command.id) unfinishedStops.delete(threadId);
            })().catch(() => {
              // The next try proves the stop anew.
              stopControllers.get(threadId)?.invalidateReceipts();
              rootTrace.record('operator.stop.failed', { agent: agentId, commandId: command.id, category: 'native_stop_unconfirmed' });
              void rootTrace.flush().catch(() => {});
            }).finally(() => { if (pendingStopCommands.get(threadId) === command.id) pendingStopCommands.delete(threadId); });
          }
          continue;
        } else if (command.action === 'message') {
          if(evidenceSealing)throw new Error('Final evidence is sealed; start a new run to resume work.');
          const unproven = unfinishedStops.get(threadId);
          if (unproven) { revokedStopCommands.add(unproven.id); unfinishedStops.delete(threadId); }
          stopControllers.get(threadId)?.invalidateReceipts();
          stoppingThreads.delete(threadId);
          stoppedThreads.delete(threadId);
          stopIds.delete(threadId);
          const turnId = turns.get(threadId);
          const input = [{ type: 'text', text: command.message }];
          if (turnId && states.get(threadId)?.status !== 'completed') {
            try { await rpc.request('turn/steer', { threadId, expectedTurnId: turnId, input }); }
            catch (error) {
              if (error.message !== 'no active turn to steer') throw error;
              const current = await rpc.request('thread/read', { threadId, includeTurns: false });
              if (current.thread.status?.type === 'active') throw error;
              await rpc.request('turn/start', { threadId, input, effort: plan.reasoningEffort });
            }
          } else await rpc.request('turn/start', { threadId, input, effort: plan.reasoningEffort });
        }
        traces.get(agentId).record('supervisor.command', { id: command.id, action: command.action });
        await request('/commands', { acknowledge: command.id }, agent.token);
      }
      // The command stays on the board and is tried again; the machine's other agents go on.
      } catch (error) { rootTrace.record('monitor.pending', { agent: agentId, message: error.message }); }
    }
    if(plan.collection && (sealRequested || deadlineRequested) && stoppedThreads.size===threadAgents.size){
      evidenceSealing=true;launchCollector();
      if(!evidenceFinal && evidenceProcess?.connected){for(const trace of traces.values())await trace.flush();evidenceProcess.send({action:'finalize',sessions:evidenceSessions()});}
    }else launchCollector();
    for (const [threadId, state] of states) {
      const agentId = threadAgents.get(threadId);
      if (operatorSupervised || stopping || evidenceSealing || stoppingThreads.has(threadId) || replacing.has(agentId)) continue;
      // Mail the agent read during its turn is not new (asked of the board after the turn ended, or it is too early to say).
      const read = plan.workflow ? null : inboxReads.get(threadId);
      const newMail = (inboxVersions.get(threadId) ?? 0) > Math.max(state.inboxVersion, read?.version ?? 0) && (!read || read.polled >= state.completed);
      const newWorkflowEvent = plan.workflow && (workflowVersions.get(threadId) ?? 0) > (state.workflowVersion ?? 0);
      const pendingWorkflowWake = plan.workflow && ['unknown','rejected'].includes(workflowWakes.get(threadId)?.intent?.status);
      const leaderFollowup = !plan.workflow && agentId === rootId && Date.now() - state.completed >= 120000;
      const hasWork = Boolean(newMail || leaderFollowup || newWorkflowEvent || pendingWorkflowWake);
      const decision = canWakeAfterTurn(state, { now: Date.now(), hasWork });
      if (!decision.wake) continue;
      try {
        // Named after the turn that failed: a count starts again after every success and would repeat an earlier trigger.
        const retryTag = decision.reason === 'transient_retry' || decision.reason === 'work_after_failure' ? `:retry-${state.turnId ?? state.failures}` : '';
        if(plan.workflow){
          const wakes=workflowWakes.get(threadId);
          // What a refused start was to tell the agent, its goal above all, has not reached it: that goes out again.
          const wake=await wakes.wake({trigger:`${inboxVersions.get(threadId)??0}:${workflowVersions.get(threadId)??0}${retryTag}`,
            input: wakes.intent?.status === 'rejected' ? wakes.intent.input : decision.reason === 'transient_retry'
              ? 'Your previous turn ended with a transient error. Check incremental workflow events and inbox, continue your assigned work without duplicating completed steps, and finish the turn when waiting.'
              : 'New FACTORY work is available. Read incremental workflow events and inbox, take the next assigned action, and finish the turn when waiting. Preserve original candidate and delivery identities.'});
          if(wake.status==='delivered'&&states.get(threadId)===state)states.delete(threadId);
        }else await startTurn(threadId, state.input ?? 'Continue the active goal. Check the FACTORY inbox and current claims, report useful progress and evidence, and take the next available action. Coordinate with your orchestrator and avoid duplicate work.', state);
      }
      catch (error) { rootTrace.record('continuation.failed', { threadId, message: error.message }); }
    }
    } catch (error) { rootTrace.record('monitor.pending', { message: error.message }); }
    finally { monitoringBusy = false; }
  }, plan.monitorIntervalMs ?? 15000);
  function stop() { return stopPromise ??= (async () => {
    stopping = true; clearInterval(timer); clearInterval(monitoring); for (const retry of bootRetries) clearTimeout(retry);
    for (const threadId of threadAgents.keys()) { try { const turnId = turns.get(threadId); if (turnId) await rpc.request('turn/interrupt', { threadId, turnId }, 10000); } catch { /* Retained native state remains authoritative. */ } }
    for (const trace of traces.values()) { try { await trace.flush(); } catch { /* Durable outboxes are retained on the volume. */ } }
    rpc.close(); await coordinator?.close();
    if(evidenceProcess?.connected)evidenceProcess.disconnect();
  })(); }
  process.once('SIGTERM', () => void stop()); process.once('SIGINT', () => void stop());
  return { rpc, traces, stop, threadAgents };
}

// GitHub's published SSH host key (https://api.github.com/meta, ssh_keys).
const GITHUB_KNOWN_HOSTS = 'github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl\n';

/** Token-by-token notifications; their content also arrives in item/completed. */
export function isStreamingDelta(method) {
  return typeof method === 'string' && (/[dD]elta$/.test(method) || method === 'account/rateLimits/updated');
}

/** The Codex app-server environment. A provider key reaches only this process. */
export function codexEnvironment({ plan, home, githubToken, deployKey, providerKey, path = process.env.PATH }) {
  return { PATH: path, HOME: '/data', CODEX_HOME: home, GIT_TERMINAL_PROMPT: '0',
    ...(githubToken && !deployKey ? { GH_TOKEN: githubToken } : {}),
    ...(plan.modelProvider ? { [plan.modelProvider.envKey]: providerKey } : {}) };
}

/**
 * Sandbox and per-thread configuration override for one native agent session. The plan's extra MCP
 * servers come after the board, with their keys filled in; the board's name stays reserved.
 */
/** Each agent's board server. It learns the fleet's workflow profile, so a baseline fleet lists only the tools it can use. */
export function boardServer({ proxy, url, token, plan, command = process.execPath }) {
  return { command, args: [proxy], env: { FACTORY_BOARD_URL: url, FACTORY_BOARD_TOKEN: token, FACTORY_WORKFLOW_PROFILE: plan.workflow ?? 'baseline' } };
}

export function nativeAgentConfig({ plan, slot, directory, board, mcpSecrets }) {
  const sandbox = plan.sandbox ?? 'danger-full-access';
  const servers = { ...resolveMcpServers(plan.mcpServers, mcpSecrets),
    ...(plan.boardTools === false ? {} : { factory: { ...board, env: { ...board.env, FACTORY_WORKTREE: directory }, required: true } }) };
  const config = {
    ...(Object.keys(servers).length ? { mcp_servers: servers } : {}),
    'features.apps': false, 'features.plugins': false, 'features.multi_agent': false,
    'model_reasoning_effort': plan.reasoningEffort,
    // Agent commands may write only their workspace and the listed roots, with no network.
    ...(sandbox === 'workspace-write' ? { 'sandbox_workspace_write.writable_roots': slot?.writableRoots ?? [], 'sandbox_workspace_write.network_access': false } : {}),
  };
  return { sandbox, config };
}

/** Codex configuration for the plan's self-hosted provider on machine `index`. */
export function providerConfigToml(plan, index) {
  return codexProviderConfig(plan.modelProvider, { index, model: plan.model, reasoningEffort: plan.reasoningEffort });
}

/**
 * Runs the plan's prepare command once per machine. It must be idempotent: a machine that
 * restarts before recording the result runs it again. It receives FACTORY_MACHINE_INDEX and
 * FACTORY_PREPARE_SPEC (a JSON file) and prints one JSON line
 * { agents: [{ cwd, writableRoots?, instructions? }, ...] } indexed by agent slot (a0, a1, ...).
 */
export async function runPrepareHook({ plan, index, repositoryDirectory, env, stateDirectory = '/data/factory' }) {
  const specFile = join(stateDirectory, 'prepare-spec.json');
  const logFile = join(stateDirectory, 'prepare.log');
  writeFileSync(specFile, JSON.stringify(plan.prepare.spec ?? {}), { mode: 0o600 });
  const [command, ...args] = plan.prepare.argv;
  const childEnv = { PATH: env.PATH, HOME: '/data', FACTORY_MACHINE_INDEX: String(index), FACTORY_PREPARE_SPEC: specFile,
    ...(env.GIT_SSH_COMMAND ? { GIT_SSH_COMMAND: env.GIT_SSH_COMMAND } : {}),
    ...(env.SystemRoot ? { SystemRoot: env.SystemRoot } : {}) };
  let stdout = '', stderr = '';
  try {
    ({ stdout, stderr } = await promisify(execFile)(command, args, { cwd: repositoryDirectory, env: childEnv, encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024, timeout: plan.prepare.timeoutMs ?? 30 * 60000 }));
  } catch (error) {
    writeFileSync(logFile, `${error.stdout ?? ''}\n--- stderr ---\n${error.stderr ?? ''}\n--- error ---\n${error.message}\n`, { mode: 0o600 });
    throw new Error(`Prepare hook failed (${error.code ?? 'error'}); see ${logFile}.`);
  }
  writeFileSync(logFile, `${stdout}\n--- stderr ---\n${stderr}\n`, { mode: 0o600 });
  const line = stdout.trim().split('\n').reverse().find(value => value.trim().startsWith('{'));
  let result = null;
  try { result = line ? JSON.parse(line) : null; } catch { result = null; }
  const absolute = value => typeof value === 'string' && value.startsWith('/');
  if (!Array.isArray(result?.agents) || result.agents.length !== plan.agentsPerMachine
    || result.agents.some(agent => !absolute(agent?.cwd)
      || agent.writableRoots !== undefined && (!Array.isArray(agent.writableRoots) || !agent.writableRoots.every(absolute))
      || agent.instructions !== undefined && (typeof agent.instructions !== 'string' || !agent.instructions.trim()))) {
    throw new Error('Prepare hook must print one JSON line with an absolute cwd for every agent slot.');
  }
  return result;
}
