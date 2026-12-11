import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { liteWorkerCommand, requireReadyAgent, workerIdentity } from './lite-worker.mjs';
import { replaceFile } from './cloud-lite/replace-file.mjs';

const RUNNER = fileURLToPath(new URL('./local-worker-runner.mjs', import.meta.url));
export const LOCAL_WORKER_PROVIDERS = ['claude', 'codex'];

/**
 * The job-board part of every worker's instructions. It is always kept (flujo-app/FACTORY#46 item 4): a supervisor's or
 * host app's own text is added after it, or replaces only the role part, never this.
 */
export function jobBoardGuide({ agentId }) {
  return [
    `You are ${agentId}, one agent of a FACTORY team. The factory_* tools are your job board, and they already know who you are: everything you claim, hand in, review or send goes under the name ${agentId}.`,
    'Start with factory_workflow {action:"next"} to see what is yours to do now, and do all of it. When nothing is left for you to do right now, end your turn: do not wait or poll. You are woken up when the board has something new for you (work, a review, findings to fix, or a message), and your run ends when nothing assigned to you (or to your team\'s lead) is left open.',
    'Talk to your team with factory_message: recipient is an agent id, "team" for everyone in your team, "lead" for your lead or "root" for the supervisor; give a kind (question, answer, progress, blocker or handoff) and replyTo when you answer a message. Write @name in a team message to point it at someone. Read what was sent to you with factory_inbox: it returns new messages and marks them read. You may message your own team, your lead and root; leads may also message other leads.',
    'A task given out with a checklist: report its progress with factory_task_progress as you go, sending the whole list each time (pending, in_progress, done or cancelled). Items still open are shown to the reviewer when you hand in.',
    'Keep secrets and keys out of everything you hand in or send.',
  ].join('\n\n');
}

/** The role part of a worker's built-in instructions: how a builder, a reviewer or a lead uses the board. */
export function roleGuide(role) {
  return {
    verifier: 'You are the reviewer. When something is handed in for you to review, read it with factory_workflow {action:"packet"} and factory_candidate_files, check it against the task\'s acceptance text, and record your verdict with factory_review (accepted, rationale, and a finding for each unmet requirement). Never accept your own work, and do not fix the work yourself: describe what is missing.',
    coordinator: 'You lead your own part of the team. Claim your assigned task with factory_workflow {action:"claim", taskId}, then split it into child tasks with factory_assign, one per team member (your team\'s reviewer is chosen for you). Give every child task parentTask set to your task\'s id, and assign all of them now: use dependencies when one must wait for another. Then end your turn. You are woken with "integrate" once every child task is accepted: read their accepted files with factory_candidate_files, put them together in this folder, and hand in your task with factory_submit_workspace (the paths, a new submissionId, a short summary). If the review asks for changes, fix them yourself or assign more child tasks, and hand in again listing each finding you fixed in resolvedFindings.',
  }[role] ?? 'You build. Claim your assigned task with factory_workflow {action:"claim", taskId}, do the work in this folder, then hand it in with factory_submit_workspace (the paths you made or changed, a new submissionId, a short summary). If the review asks for changes, make them and hand in again with a new submissionId, listing each finding you fixed in resolvedFindings.';
}

/**
 * The built-in instructions of a local worker: the job-board part, then its role, then the supervisor's own text.
 * `rolePrompt` replaces the role part only; the job-board part always stays.
 */
export function localWorkerPrompt({ agentId, role, instructions, rolePrompt }) {
  return [
    jobBoardGuide({ agentId }),
    rolePrompt ?? roleGuide(role),
    ...(instructions ? ['Instructions from the supervisor:', instructions] : []),
  ].join('\n\n');
}

const alive = pid => {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
};
const readJson = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
const writeJson = (file, value) => { writeFileSync(file + '.next', JSON.stringify(value), { mode: 0o600 }); replaceFile(file + '.next', file); };
const clip = (text, size = 300) => { const flat = String(text).replace(/\s+/g, ' ').trim(); return flat.length > size ? flat.slice(0, size - 1) + '…' : flat; };

/** Turns the JSON lines of `claude -p --output-format stream-json` or `codex exec --json` into short readable steps. */
export function workerActivity(lines) {
  const steps = [];
  for (const line of lines) {
    let event; try { event = JSON.parse(line); } catch { if (line.trim()) steps.push('output: ' + clip(line)); continue; }
    if (event.type === 'assistant') for (const part of event.message?.content ?? []) {
      if (part.type === 'text' && part.text?.trim()) steps.push('said: ' + clip(part.text));
      if (part.type === 'tool_use') steps.push('used ' + part.name + (part.input?.command ? ': ' + clip(part.input.command, 160) : part.input?.action ? ' ' + part.input.action : ''));
    }
    else if (event.type === 'result') steps.push((event.is_error ? 'ended with an error: ' : 'finished: ') + clip(event.result ?? event.subtype ?? ''));
    else if (event.type === 'item.completed') {
      const item = event.item ?? {};
      if (item.type === 'agent_message') steps.push('said: ' + clip(item.text ?? ''));
      else if (item.type === 'command_execution') steps.push('ran: ' + clip(item.command ?? '', 160) + (item.exit_code === undefined ? '' : ` (exit ${item.exit_code})`));
      else if (item.type === 'mcp_tool_call') steps.push('used ' + (item.tool ?? 'a tool') + (item.arguments?.action ? ' ' + item.arguments.action : ''));
      else if (item.type === 'file_change') steps.push('changed files');
      else if (item.type === 'error') steps.push('error: ' + clip(item.message ?? ''));
    }
    else if (event.type === 'turn.completed') steps.push('finished its turn');
    else if (event.type === 'factory.wake') steps.push('woke up: ' + clip(event.reason ?? ''));
    else if (event.type === 'turn.failed' || event.type === 'error') steps.push('ended with an error: ' + clip(event.error?.message ?? event.message ?? ''));
  }
  return steps;
}

function tail(file, bytes = 256 * 1024) {
  if (!existsSync(file)) return [];
  const size = statSync(file).size, start = Math.max(0, size - bytes), length = size - start;
  const buffer = Buffer.alloc(length), fd = openSync(file, 'r');
  try { readSync(fd, buffer, 0, length, start); } finally { closeSync(fd); }
  const lines = buffer.toString('utf8').split(/\r?\n/);
  if (start > 0) lines.shift();
  return lines.filter(Boolean);
}

/**
 * Workers the supervisor starts on this computer with no terminal: one Claude Code (`claude -p`) or Codex
 * (`codex exec`) run per agent, in the background, bound to that agent. They keep running when the
 * supervisor's own connection ends. Records live beside the board in `<board>.workers/`.
 */
export class LocalWorkers {
  constructor(database, { spawnImpl = spawn, program, clock = Date.now, env = process.env, platform = process.platform } = {}) {
    if (typeof database !== 'string' || !database.trim()) throw new TypeError('database path is required');
    this.database = resolve(database);
    this.directory = join(dirname(this.database), basename(this.database) + '.workers');
    Object.assign(this, { spawnImpl, program, clock, env, platform });
  }

  #files(agentId) { workerIdentity(agentId); return { record: join(this.directory, agentId + '.json'), state: join(this.directory, agentId + '.state.json'), log: join(this.directory, agentId + '.log') }; }

  /**
   * Starts one agent of the swarm. Resolves once the program is running, or with why it could not start.
   * When this process runs inside a herdr pane, the worker also gets a pane of its own in a "FACTORY team" tab,
   * which follows what it does and shows it in herdr's sidebar (`herdrPane` in the result); `herdr: false` skips that
   * (an object instead is passed on to the pane opener, for tests).
   */
  async start({ herdr = true, ...options } = {}) {
    const worker = await this.#start(options);
    // A worker that already finished or failed gets its pane too: it shows what happened.
    if (!herdr || !worker) return worker;
    const { showWorkerInHerdr } = await import('./herdr-follow.mjs');
    const paneId = await showWorkerInHerdr({ database: this.database, agentId: worker.agentId, cwd: worker.cwd, env: this.env, ...(typeof herdr === 'object' ? herdr : {}) });
    return paneId ? { ...worker, herdrPane: paneId } : worker;
  }

  async #start({ agentId, provider = 'claude', instructions, prompt, cwd = process.cwd(), model, modelProvider, providerKey, providerIndex, maxTurns = 30, pollMs = 3000, waitMs = 10000, nudgeMs } = {}) {
    if (!Number.isSafeInteger(maxTurns) || maxTurns < 1 || !Number.isSafeInteger(pollMs) || pollMs < 50) throw new TypeError('maxTurns and pollMs must be positive whole numbers.');
    if (!LOCAL_WORKER_PROVIDERS.includes(provider)) throw new TypeError('provider must be claude or codex');
    if (instructions !== undefined && (typeof instructions !== 'string' || !instructions.trim())) throw new TypeError('instructions must be text');
    if (typeof cwd !== 'string' || !isAbsolute(cwd) || !existsSync(cwd) || !statSync(cwd).isDirectory()) throw new TypeError('cwd must be an existing folder, as an absolute path.');
    const cell = requireReadyAgent(this.database, agentId);
    const files = this.#files(agentId);
    const current = this.get(agentId);
    if (['starting', 'running', 'waiting'].includes(current?.state)) throw new Error(`${agentId} is already running (process ${current.pid ?? current.runnerPid}). Stop it first.`);
    // A whole prompt of the caller's own still starts with the job-board part.
    const text = prompt !== undefined ? `${jobBoardGuide({ agentId })}\n\n${prompt}` : localWorkerPrompt({ agentId, role: cell.role, instructions });
    const spec = liteWorkerCommand({ provider, database: this.database, agentId, prompt: text, cwd, model, modelProvider, providerKey, providerIndex, env: this.env, headless: true });
    const run = this.program ? { ...spec, ...this.program(spec) } : spec;
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    for (const file of [files.state, files.state + '.next']) if (existsSync(file)) writeFileSync(file, '');
    writeFileSync(files.log, '', { mode: 0o600 });
    const record = { agentId, role: cell.role, provider, model: model ?? null, cwd, log: files.log, requestedAt: this.clock(), selfHosted: Boolean(modelProvider) };
    const runner = this.spawnImpl(process.execPath, [RUNNER, files.state, files.log], { detached: true, stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true, cwd });
    record.runnerPid = runner.pid;
    writeJson(files.record, record);
    runner.stdin.end(JSON.stringify({ command: run.command, args: run.args ?? [], promptIndex: (run.args ?? []).indexOf(text), prompt: text, cwd: run.cwd, env: run.env ?? this.env,
      database: this.database, agentId, maxTurns, pollMs, ...(nudgeMs ? { nudgeMs } : {}) }));
    runner.unref?.();
    const deadline = this.clock() + waitMs;
    for (;;) {
      const now = this.get(agentId);
      if (now.state !== 'starting' || this.clock() >= deadline) return now;
      await new Promise(done => setTimeout(done, 100));
    }
  }

  /**
   * One worker as it is now: starting, running (a turn is in progress), waiting (for something new on the board),
   * exited (with the reason), failed, stopped, or lost (ended without a report).
   */
  get(agentId) {
    const files = this.#files(agentId);
    const record = readJson(files.record);
    if (!record) return null;
    const state = readJson(files.state) ?? {};
    let status;
    if (['exited', 'failed'].includes(state.state)) status = state.state;
    else if (record.stoppedAt) status = 'stopped';
    else if (alive(state.runnerPid ?? record.runnerPid)) status = ['running', 'waiting'].includes(state.state) ? state.state : 'starting';
    else status = 'lost';
    return { ...record, state: status, pid: state.pid ?? null, startedAt: state.startedAt ?? null, endedAt: state.endedAt ?? record.stoppedAt ?? null,
      exitCode: state.exitCode ?? null, turns: state.turns ?? 0, ...(state.reason ? { reason: state.reason } : {}), ...(state.error ? { error: state.error } : {}) };
  }

  /**
   * Every worker started from this board, with the last few things each did. Only worker records count: any other
   * file in the folder (such as the herdr pane list release 0.15.0 kept there as herdr.json) is left out.
   */
  list({ agentId, lines = 8 } = {}) {
    if (!existsSync(this.directory)) return [];
    if (agentId) workerIdentity(agentId);
    const ids = agentId ? [agentId] : readdirSync(this.directory).filter(name => name.endsWith('.json') && !name.endsWith('.state.json')).map(name => name.slice(0, -5));
    const record = id => { try { const worker = this.get(id); return worker?.agentId === id ? worker : null; } catch { return null; } };
    return ids.map(record).filter(Boolean).map(worker => ({ ...worker, lastSteps: workerActivity(tail(worker.log)).slice(-Math.max(1, Math.min(lines, 50))) }));
  }

  /** Stops a worker and everything it started. A worker that already ended is left as it is. */
  async stop(agentId, { graceMs = 3000 } = {}) {
    const worker = this.get(agentId);
    if (!worker) throw new Error(`No worker was started for ${agentId}.`);
    if (!['starting', 'running', 'waiting'].includes(worker.state)) return worker;
    const record = readJson(this.#files(agentId).record);
    writeJson(this.#files(agentId).record, { ...record, stoppedAt: this.clock() });
    const pid = worker.runnerPid;
    if (this.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    else {
      try { process.kill(-pid, 'SIGTERM'); } catch {}
      const until = Date.now() + graceMs;
      while (alive(pid) && Date.now() < until) await new Promise(done => setTimeout(done, 100));
      try { process.kill(-pid, 'SIGKILL'); } catch {}
    }
    return this.get(agentId);
  }
}
