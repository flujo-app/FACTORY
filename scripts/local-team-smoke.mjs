#!/usr/bin/env node
// A real run of the front page's promise, on this computer: a supervisor connected only to FACTORY's MCP
// server creates a team of a builder and a reviewer, assigns one task, starts both as real Claude Code or
// Codex workers, and the task counts as done once the reviewer accepts the builder's work.
//
// The supervisor is this script (default), or with --lead claude a real Claude Code that gets nothing but
// the board and a plain request, as a person would type it.
//
// node scripts/local-team-smoke.mjs --directory <abs empty folder> --evidence <abs file>
//   [--provider claude|codex] [--model <name>] [--lead claude] [--token-file <claude setup-token file>] [--minutes 15]
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { claudeLoginEnvironment } from '../src/model-provider.mjs';
import { workerActivity } from '../src/local-workers.mjs';

const option = (name, fallback) => { const index = process.argv.indexOf(name); return index === -1 ? fallback : process.argv[index + 1]; };
const directory = option('--directory'), evidence = option('--evidence');
const provider = option('--provider', 'claude'), model = option('--model'), tokenFile = option('--token-file'), lead = option('--lead');
const minutes = Number(option('--minutes', '15'));
if (!isAbsolute(directory ?? '') || !isAbsolute(evidence ?? '')) throw new Error('Use --directory <absolute folder> --evidence <absolute file>.');
if (lead !== undefined && lead !== 'claude') throw new Error('--lead supports claude.');
mkdirSync(directory, { recursive: true });
if (readdirSync(directory).length) throw new Error('Use an empty folder.');

const mcp = fileURLToPath(new URL('../bin/factory-mcp.mjs', import.meta.url));
const database = join(directory, 'team.sqlite');
const env = { ...process.env };
if (tokenFile) env.CLAUDE_CODE_OAUTH_TOKEN = readFileSync(tokenFile, 'utf8').trim();
const version = command => spawnSync(command, ['--version'], { encoding: 'utf8', windowsHide: true }).stdout?.trim() ?? null;
const record = { schemaVersion: 1, kind: 'local-team-run', startedAt: new Date().toISOString(), platform: `${process.platform}-${process.arch}`, node: process.version,
  factory: JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version, supervisor: lead ? `${lead} (${version(lead)})` : 'this script, through the MCP tools',
  workerProgram: `${provider} (${version(provider)})`, model: model ?? null, timeline: [] };
const note = (event, details = {}) => { const entry = { at: new Date().toISOString(), event, ...details }; record.timeline.push(entry); console.log(entry.at, event, JSON.stringify(details)); };
const sleep = ms => new Promise(done => setTimeout(done, ms));
const request = `Use FACTORY to get this done: a file named note.md that holds one poem of three lines about working as a team, and nothing else. One builder writes it, one reviewer checks it${provider === 'codex' ? '; start the workers with Codex' : ''}. Wait until the reviewer has accepted it, then show me the poem.`;

let client;
const connect = async () => {
  client = new Client({ name: 'factory-local-team-smoke', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [mcp, database], cwd: directory, env, stderr: 'inherit' }));
};
const call = async (name, args = {}) => {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) throw new Error(`${name}: ${result.content?.[0]?.text}`);
  return JSON.parse(result.content[0].text);
};

/** This script as the supervisor: the same tool calls an agent makes. */
async function scripted() {
  await connect();
  record.supervisorInstructions = client.getInstructions();
  await call('factory_create', { mission: 'Write a short note for the team', agents: [{ id: 'builder', role: 'developer' }, { id: 'reviewer', role: 'verifier' }] });
  const task = await call('factory_assign', { taskId: 'note', assignee: 'builder',
    problem: 'Write a file named note.md in your folder that holds a three-line poem about working as a team. Then hand in note.md.',
    acceptance: 'note.md is handed in and holds exactly one poem of three lines about teamwork, and nothing else.',
    verificationPolicy: { mode: 'review-only', reason: 'Whether a poem fits is a judgment for the reviewer.' } });
  note('assigned', { taskId: task.taskId, assignee: task.assignee, reviewer: task.reviewerId });
  for (const agentId of ['builder', 'reviewer']) {
    const worker = await call('factory_start_worker', { agentId, provider, ...(model ? { model } : {}) });
    note('worker_started', { agentId, state: worker.state, pid: worker.pid, error: worker.error });
    if (!['running', 'waiting', 'exited'].includes(worker.state)) throw new Error(`${agentId} did not start: ${worker.error ?? worker.state}`);
  }
  const deadline = Date.now() + minutes * 60000;
  while (Date.now() < deadline) {
    const now = await call('factory_wait', { seconds: 30 });
    if (now.changed) note('changed', { tasks: now.tasks.map(item => `${item.taskId}:${item.status}`), workers: now.workers.map(item => `${item.agentId}:${item.state}`) });
    if (now.tasks.every(item => item.status === 'accepted') && now.workers.every(item => !['starting', 'running', 'waiting'].includes(item.state))) break;
    if (now.workers.every(item => !['starting', 'running', 'waiting'].includes(item.state))) { note('all_workers_ended'); break; }
  }
}

/** A real Claude Code as the supervisor: it gets the board as its only MCP server and a plain request. */
async function ledByClaude() {
  const log = join(directory, 'lead.log');
  // Like `claude mcp add factory -e CLAUDE_CODE_OAUTH_TOKEN=... -- factory-mcp team.sqlite`: Claude Code does not hand its
  // own login to the servers it starts, so a login for the workers goes into the server's settings.
  const server = { command: process.execPath, args: [mcp, database], ...(env.CLAUDE_CODE_OAUTH_TOKEN ? { env: { CLAUDE_CODE_OAUTH_TOKEN: env.CLAUDE_CODE_OAUTH_TOKEN } } : {}) };
  const config = join(directory, 'lead-mcp.json');
  writeFileSync(config, JSON.stringify({ mcpServers: { factory: server } }), { mode: 0o600 });
  record.leadServerLogin = server.env ? 'CLAUDE_CODE_OAUTH_TOKEN in the server settings' : 'none';
  const args = ['-p', request, '--dangerously-skip-permissions', '--strict-mcp-config', '--output-format', 'stream-json', '--verbose',
    ...(model ? ['--model', model] : []), '--mcp-config', config];
  note('lead_started', { request });
  const code = await new Promise(done => {
    const out = [];
    const child = spawn('claude', args, { cwd: directory, env: claudeLoginEnvironment(env) ?? env, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
    const timer = setTimeout(() => child.kill(), minutes * 60000);
    child.stdout.on('data', chunk => out.push(chunk));
    child.on('exit', exit => { clearTimeout(timer); writeFileSync(log, Buffer.concat(out)); done(exit); });
  });
  const lines = readFileSync(log, 'utf8').split(/\r?\n/).filter(Boolean);
  const steps = workerActivity(lines);
  const result = lines.map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(event => event?.type === 'result').at(-1);
  record.lead = { exitCode: code, steps, toolsUsed: [...new Set(steps.filter(step => step.startsWith('used ')).map(step => step.split(' ')[1]))], answer: result?.result ?? null };
  note('lead_ended', { exitCode: code });
  await connect();
}

try {
  if (lead) await ledByClaude(); else await scripted();
  // Workers end on their own once nothing assigned to them is left open; give them a moment to do so.
  for (let wait = 0; wait < 24; wait++) {
    const { workers } = await call('factory_workers', {});
    if (workers.every(worker => !['starting', 'running', 'waiting'].includes(worker.state))) break;
    await sleep(5000);
  }
  const { tasks } = await call('factory_workflow', { action: 'list' });
  record.tasks = [];
  for (const task of tasks) {
    const entry = { taskId: task.taskId, status: task.status, assignee: task.assignee, reviewerId: task.reviewerId, problem: task.problem, acceptance: task.acceptance,
      candidate: task.candidate && { id: task.candidate.id, round: task.candidate.round, summary: task.candidate.summary },
      review: task.review && { reviewerId: task.review.reviewerId, accepted: task.review.accepted, rationale: task.review.rationale, findings: task.review.findings } };
    if (task.candidate) {
      entry.handedIn = (await call('factory_candidate_files', { candidateId: task.candidate.id })).files;
      if (entry.handedIn.some(file => file.path === 'note.md')) entry.noteText = (await call('factory_candidate_files', { candidateId: task.candidate.id, path: 'note.md' })).text;
    }
    record.tasks.push(entry);
  }
  record.accepted = record.tasks.length > 0 && record.tasks.every(task => task.status === 'accepted' && task.review?.accepted === true
    && task.review.reviewerId === task.reviewerId && task.reviewerId !== task.assignee) && record.tasks.some(task => task.noteText);
} catch (error) {
  record.error = error.message;
  note('error', { message: error.message });
} finally {
  try {
    const { workers } = await call('factory_workers', { lines: 20 });
    for (const worker of workers) if (['starting', 'running', 'waiting'].includes(worker.state)) await call('factory_stop_worker', { agentId: worker.agentId }).catch(() => {});
    record.workers = (await call('factory_workers', { lines: 20 })).workers.map(({ agentId, role, provider: program, state, reason, turns, exitCode, lastSteps }) =>
      ({ agentId, role, provider: program, state, reason: reason ?? null, turns, exitCode, lastSteps }));
  } catch (error) { record.workersError = error.message; }
  record.endedAt = new Date().toISOString();
  record.limits = ['One small task on one computer: it shows the mechanism (one agent builds, a different agent reviews, the board accepts), not the quality of larger work.',
    'Workers ran with full access to this computer and no permission prompts.'];
  writeFileSync(evidence, JSON.stringify(record, null, 2) + '\n');
  await client?.close();
  console.log(record.accepted ? 'ACCEPTED' : 'NOT ACCEPTED', evidence);
  process.exitCode = record.accepted ? 0 : 1;
}
