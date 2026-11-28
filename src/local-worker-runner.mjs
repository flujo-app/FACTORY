#!/usr/bin/env node
// Runs one local worker with no terminal and reports on it. Started detached by LocalWorkers.start:
// `node local-worker-runner.mjs <state file> <log file>`, with the run as JSON on standard input
// (its environment may hold a model key, so it never goes into a file or onto the command line).
//
// A program run is one turn: `claude -p` and `codex exec` end when the agent stops for now. The runner,
// not the model, then waits for the board: it starts the next turn when the agent has something new to
// do (a review to make, findings to fix) and ends when nothing assigned to the agent is left open.
// Waiting costs no model turns.
import { spawn } from 'node:child_process';
import { appendFileSync, closeSync, openSync, renameSync, writeFileSync } from 'node:fs';
import { FactoryWorkflow } from './workflows/engine.mjs';

const [stateFile, logFile] = process.argv.slice(2);
let report = {};
const save = value => {
  report = { ...report, ...value, runnerPid: process.pid };
  writeFileSync(stateFile + '.next', JSON.stringify(report), { mode: 0o600 });
  renameSync(stateFile + '.next', stateFile);
};
const sleep = ms => new Promise(done => setTimeout(done, ms));

/** What is open for this agent on the board, what it can do now, and a fingerprint that changes with any progress. */
function boardFor(database, agentId) {
  const workflow = new FactoryWorkflow(database);
  try {
    const mine = workflow.listTasks().filter(task => task.assignee === agentId || task.reviewerId === agentId);
    return {
      open: mine.filter(task => !['accepted', 'delivered'].includes(task.status)).length,
      actions: workflow.nextActions(agentId),
      fingerprint: JSON.stringify(mine.map(task => [task.taskId, task.status, task.candidate?.id ?? null, task.review?.candidateId ?? null, task.paused])),
    };
  } finally { workflow.close(); }
}

function turn(spec, prompt) {
  return new Promise(done => {
    const args = [...spec.args];
    if (Number.isSafeInteger(spec.promptIndex)) args[spec.promptIndex] = prompt;
    const log = openSync(logFile, 'a', 0o600);
    let child;
    try { child = spawn(spec.command, args, { cwd: spec.cwd, env: spec.env, stdio: ['ignore', log, log], windowsHide: true }); }
    catch (error) { closeSync(log); done({ error: `Could not start ${spec.command}: ${error.message}` }); return; }
    closeSync(log);
    child.once('error', error => done({ error: `Could not start ${spec.command}: ${error.message}` }));
    child.once('spawn', () => save({ state: 'running', pid: child.pid, startedAt: report.startedAt ?? Date.now() }));
    child.once('exit', (code, signal) => done({ code, signal }));
  });
}

async function main(spec) {
  const { database, agentId, prompt, maxTurns = 30, pollMs = 3000 } = spec;
  for (let turns = 1; ; turns++) {
    const before = database ? boardFor(database, agentId) : null;
    const woken = turns > 1 && before?.actions.length ? before.actions.map(item => `${item.action} ${item.taskId}`).join(', ') : null;
    if (turns > 1) appendFileSync(logFile, JSON.stringify({ type: 'factory.wake', turn: turns, reason: woken ?? 'continue' }) + '\n');
    const ended = await turn(spec, woken ? `${prompt}\n\nYou were woken up because the board has something for you now: ${woken}.` : prompt);
    if (ended.error) return save({ state: 'failed', error: ended.error, turns, endedAt: Date.now() });
    save({ turns, exitCode: ended.code, signal: ended.signal ?? null });
    if (ended.code !== 0 || !database) return save({ state: 'exited', endedAt: Date.now(), reason: ended.code !== 0 ? 'the program ended with an error' : 'its turn ended' });
    let after = boardFor(database, agentId);
    if (!after.open) return save({ state: 'exited', endedAt: Date.now(), reason: 'nothing assigned to it is left open' });
    if (turns >= maxTurns) return save({ state: 'exited', endedAt: Date.now(), reason: `it reached its limit of ${maxTurns} turns` });
    // Progress this turn and more to do: go on at once. Otherwise wait until the board changes.
    if (after.actions.length && after.fingerprint !== before.fingerprint) continue;
    save({ state: 'waiting', pid: null });
    for (;;) {
      await sleep(pollMs);
      const now = boardFor(database, agentId);
      if (!now.open) return save({ state: 'exited', endedAt: Date.now(), reason: 'nothing assigned to it is left open' });
      if (now.actions.length && now.fingerprint !== after.fingerprint) break;
      after = { ...after, open: now.open };
    }
  }
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', () => {
  let spec;
  try { spec = JSON.parse(input); } catch { save({ state: 'failed', error: 'The worker command could not be read.', endedAt: Date.now() }); process.exitCode = 1; return; }
  main(spec).catch(error => { save({ state: 'failed', error: error.message, endedAt: Date.now() }); process.exitCode = 1; });
});
