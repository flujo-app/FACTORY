import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyProviderEnvironment, claudeLoginEnvironment, claudeProviderEnvironment, codexProviderOverrides, flujoProviderModel, providerTextOnly, validateModelProvider } from './model-provider.mjs';
import { claudeImageArguments } from './cloud-lite/claude-driver.mjs';
import { FlujoProgram, FlujoSessionDriver, FLUJO_WORKER_PORT } from './cloud-lite/flujo-driver.mjs';
import { FactoryControl } from './control.mjs';
import { herdrReporter, herdrServerEnvironment } from './herdr.mjs';

const mcp = fileURLToPath(new URL('../bin/factory-mcp.mjs', import.meta.url));
const AGENT_ID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

/**
 * Every worker is one agent of the swarm, fixed when it starts: its board connection is launched
 * with `--actor <agentId>`, so the model cannot claim, hand in or review under another name.
 * `root` is the supervisor (the person or agent running the swarm), never a worker.
 */
export function workerIdentity(agentId) {
  if (typeof agentId !== 'string' || !AGENT_ID.test(agentId) || agentId === 'root')
    throw new TypeError('Give the worker its agentId: the id of one agent in the swarm. A worker cannot be root.');
  return agentId;
}

/** Refuses to start a worker for an agent the swarm does not have, or one that is not ready. */
export function requireReadyAgent(database, agentId) {
  workerIdentity(agentId);
  const path = resolve(database);
  if (!existsSync(path)) throw new Error(`There is no swarm at ${path} yet. Create the swarm first.`);
  const control = new FactoryControl(path);
  try {
    const cell = control.db.prepare('SELECT id,role,status FROM cells WHERE id=?').get(agentId);
    if (!cell) throw new Error(`The swarm has no agent "${agentId}". Add it first.`);
    if (cell.status !== 'ready') throw new Error(`Agent "${agentId}" is ${cell.status}, not ready.`);
    return cell;
  } finally { control.close(); }
}

/**
 * Build a normal provider CLI command with its native tools and only FACTORY's MCP server.
 * With `modelProvider` (and its `providerKey`) the program talks to a self-hosted model
 * instead of its vendor login: Codex through the Responses API, Claude Code through the
 * Anthropic Messages API, FLUJO through a stored model record. `providerIndex` picks one of
 * several endpoints. For FLUJO this is the command that starts its server. `agentId` is required.
 * `headless` builds a run with no terminal for Codex or Claude Code (`codex exec`, `claude -p`):
 * it needs a prompt and prints its progress as JSON lines. `model` picks the program's model.
 * An interactive session started inside a herdr pane hands its board server herdr's settings,
 * so the server can show the agent's name and job in herdr's sidebar (see herdr.mjs).
 */
export function liteWorkerCommand({ provider, database, prompt, agentId, cwd = process.cwd(), modelProvider, providerKey, providerIndex = 0, env = process.env, port = FLUJO_WORKER_PORT, dataDirectory, headless = false, model } = {}) {
  if (!['codex', 'claude', 'flujo'].includes(provider)) throw new TypeError('provider must be codex, claude or flujo');
  if (typeof database !== 'string' || !database.trim()) throw new TypeError('database path is required');
  if (prompt !== undefined && (typeof prompt !== 'string' || !prompt.trim())) throw new TypeError('prompt must be nonempty');
  if (headless && provider === 'flujo') throw new TypeError('A FLUJO worker has no terminal anyway: use startFlujoLiteWorker.');
  if (headless && prompt === undefined) throw new TypeError('A worker with no terminal needs its prompt.');
  if (model !== undefined && (typeof model !== 'string' || !/^[\w.:/@[\]-]{1,128}$/.test(model))) throw new TypeError('model must be a model name.');
  const db = resolve(database);
  workerIdentity(agentId);
  if (modelProvider !== undefined) {
    validateModelProvider(modelProvider);
    if (typeof providerKey !== 'string' || providerKey.length < 8) throw new TypeError('A model provider needs its API key.');
    if (!Number.isSafeInteger(providerIndex) || providerIndex < 0) throw new TypeError('providerIndex must be a nonnegative integer.');
  }
  const server = { command: process.execPath, args: [mcp, db, '--actor', agentId] };
  if (provider === 'flujo') return {
    command: 'flujo', cwd, server, args: ['--no-open', '--port', String(port)],
    // Its own data folder, so a worker never touches the settings of a FLUJO someone uses by hand.
    env: { ...env, FLUJO_DATA_DIR: dataDirectory ?? resolve(homedir(), '.factory', 'lite-flujo', 'data'), FLUJO_PORT: String(port) },
  };
  // Only a session in a terminal can sit in a herdr pane; a background worker must never label the pane it was started from.
  const herdr = headless ? undefined : herdrServerEnvironment(env, provider);
  if (provider === 'claude') {
    const environment = modelProvider ? applyProviderEnvironment(env, claudeProviderEnvironment(modelProvider, { index: providerIndex, key: providerKey, inherited: env })) : claudeLoginEnvironment(env);
    // The prompt goes first: --mcp-config takes several values and would read a prompt after it as a file.
    return {
      command: 'claude', cwd, ...(environment ? { env: environment } : {}),
      args: [...(headless ? ['-p'] : []), ...(prompt === undefined ? [] : [prompt]), '--dangerously-skip-permissions', '--strict-mcp-config',
        ...(headless ? ['--output-format', 'stream-json', '--verbose'] : []), ...(model ? ['--model', model] : []),
        ...claudeImageArguments({ imageInput: !providerTextOnly(modelProvider) }),
        '--mcp-config', JSON.stringify({ mcpServers: { factory: herdr ? { ...server, env: herdr } : server } })],
    };
  }
  const toml = value => JSON.stringify(value);
  const serverEnvironment = herdr ? `,env={${Object.entries(herdr).map(([name, value]) => `${name}=${toml(value)}`).join(',')}}` : '';
  const config = `mcp_servers={factory={command=${toml(server.command)},args=[${server.args.map(toml).join(',')}]${serverEnvironment}}}`;
  // A provider gets its own Codex home, so no vendor login or earlier settings apply. A run with no terminal
  // cannot ask for a login: it uses the normal Codex login but none of the person's Codex settings.
  const home = modelProvider ? resolve(homedir(), '.factory', `lite-codex-${modelProvider.id}`) : headless ? undefined : resolve(homedir(), '.factory', 'lite-codex');
  return { command: 'codex', cwd, env: { ...env, ...(home ? { CODEX_HOME: home } : {}), ...(modelProvider ? { [modelProvider.envKey]: providerKey } : {}) },
    args: [...(headless ? ['exec', '--sandbox', 'danger-full-access', '--config', 'approval_policy="never"', '--skip-git-repo-check', '--json', ...(modelProvider ? [] : ['--ignore-user-config'])]
      : ['--sandbox', 'danger-full-access', '--ask-for-approval', 'never']),
    '--config', config,
    ...(modelProvider ? codexProviderOverrides(modelProvider, { index: providerIndex }).flatMap(entry => ['--config', entry]) : []),
    ...(model ? ['--model', model] : []),
    ...(prompt === undefined ? [] : [prompt])] };
}

/** Where an agent's FLUJO conversation is kept: a folder per board, as two boards may each have an agent of the same name. */
function flujoStateDirectory(database, agentId) {
  const path = realpathSync.native(resolve(database));
  const board = createHash('sha256').update(process.platform === 'win32' ? path.toLowerCase() : path).digest('hex').slice(0, 16);
  return resolve(homedir(), '.factory', 'lite-flujo', `${agentId}@${board}`);
}

/**
 * A FLUJO worker on this computer: attaches to `origin`, or starts its own FLUJO server, then installs
 * one workspace with the generic team template and the board. The agent keeps its conversation across runs on the same board.
 * When it cannot get ready, the FLUJO it started is stopped again.
 */
export async function startFlujoLiteWorker({ origin, token, prompt, modelProvider, providerKey, providerIndex = 0, flujoModel, model, teamConcurrency, agentRole = 'orchestrator', servers, stateDirectory, developerInstructions, driverFactory = settings => new FlujoSessionDriver(settings), programFactory = settings => new FlujoProgram(settings), ...options } = {}) {
  const spec = liteWorkerCommand({ ...options, provider: 'flujo', prompt, modelProvider, providerKey, providerIndex });
  if (!modelProvider && !flujoModel) throw new TypeError('A FLUJO worker needs a modelProvider or a flujoModel record.');
  requireReadyAgent(options.database, options.agentId);
  const state = stateDirectory ?? flujoStateDirectory(options.database, options.agentId);
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const program = origin ? undefined : programFactory({ port: Number(spec.env.FLUJO_PORT), environment: () => spec.env });
  const driver = driverFactory({ origin, token, program, stateDirectory: state, servers, team: { ...(teamConcurrency ? { concurrency: teamConcurrency } : {}) },
    modelRecord: name => flujoModel ?? flujoProviderModel(modelProvider, { index: providerIndex, key: providerKey, model: model ?? name }) });
  try { return await openFlujoWorker({ driver, program, state, spec, prompt, model, agentRole, developerInstructions }); }
  catch (error) { driver.close(); await program?.stop(); throw error; }
}

async function openFlujoWorker({ driver, program, state, spec, prompt, model, agentRole, developerInstructions }) {
  await driver.initialize();
  const settings = { cwd: spec.cwd, model, sandbox: 'danger-full-access', agentRole, developerInstructions, config: { mcp_servers: { factory: spec.server } } };
  const sessionFile = join(state, 'session.json');
  let opened;
  if (existsSync(sessionFile)) {
    try { opened = await driver.request('thread/resume', { ...settings, threadId: JSON.parse(readFileSync(sessionFile, 'utf8')).threadId }); }
    catch (error) { if (error.code !== -32600) throw error; }
  }
  opened ??= await driver.request('thread/start', settings);
  const threadId = opened.thread.id;
  writeFileSync(sessionFile, JSON.stringify({ threadId }), { mode: 0o600 });
  const conversation = text => [{ type: 'text', text }];
  const worker = { origin: driver.origin, workspace: driver.thread(threadId).workspace, threadId, driver, child: program?.child ?? null,
    /** Starts a turn, or joins the one that is running. */
    send: async text => {
      const running = driver.thread(threadId).turn;
      if (!running) return driver.request('turn/start', { threadId, input: conversation(text) });
      return driver.request('turn/steer', { threadId, expectedTurnId: running.id, input: conversation(text) });
    },
    /** Resolves when the current turn has ended, with its final status. */
    settled: () => new Promise(accept => {
      const last = driver.thread(threadId);
      if (!last.turn) { accept(last.lastTurn); return; }
      const listen = note => { if (note.method === 'turn/completed' && note.params.threadId === threadId) { driver.off('notification', listen); accept(note.params.turn); } };
      driver.on('notification', listen);
    }),
    stop: async () => {
      const running = driver.thread(threadId).turn;
      if (running) await driver.request('turn/interrupt', { threadId, turnId: running.id }).catch(() => {});
      driver.close();
      await program?.stop();
    } };
  if (prompt !== undefined) await worker.send(prompt);
  return worker;
}

/**
 * Launch an interactive native CLI session for one agent of the swarm and return its ChildProcess.
 * FLUJO has no such session: it returns a promise of its worker handle.
 * Inside a herdr pane the session's board server labels the pane; when the session ends, the label goes too.
 * `herdrSpawn` replaces how herdr's command is run (for tests).
 */
export function startLiteWorker({ stdio = 'inherit', spawnImpl = spawn, herdrSpawn, ...options } = {}) {
  if (options.provider === 'flujo') return startFlujoLiteWorker(options);
  const spec = liteWorkerCommand({ ...options, headless: false });
  requireReadyAgent(options.database, options.agentId);
  if (spec.env?.CODEX_HOME) mkdirSync(spec.env.CODEX_HOME, { recursive: true, mode: 0o700 });
  const child = spawnImpl(spec.command, spec.args, { cwd: spec.cwd, env: spec.env, stdio });
  const herdr = herdrReporter({ env: options.env ?? process.env, program: options.provider, spawnImpl: herdrSpawn });
  if (herdr) child.once('exit', () => { void herdr.clear(); });
  return child;
}
