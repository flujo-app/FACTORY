#!/usr/bin/env node
// Runs one local worker with no terminal and reports on it. Started detached by LocalWorkers.start:
// `node local-worker-runner.mjs <state file> <log file>`, with the run as JSON on standard input
// (its environment may hold a model key, so it never goes into a file or onto the command line).
//
// A program run is one turn: `claude -p` and `codex exec` end when the agent stops for now. The runner,
// not the model, then waits for the board: it starts the next turn when the agent has something new to
// do (a review to make, findings to fix, child work to integrate) and ends when nothing assigned to the
// agent, or to the lead of its team, is left open. Waiting costs no model turns.
import { spawn } from 'node:child_process';
import { appendFileSync, closeSync, openSync, writeFileSync } from 'node:fs';
import { FactoryWorkflow } from './workflows/engine.mjs';
import { replaceFile } from './cloud-lite/replace-file.mjs';

const [stateFile, logFile] = process.argv.slice(2);
let report = {};
const save = value => {
  report = { ...report, ...value, runnerPid: process.pid };
  writeFileSync(stateFile + '.next', JSON.stringify(report), { mode: 0o600 });
  // LocalWorkers and the herdr follower read this file: on Windows a read at the wrong moment blocks a plain rename.
  replaceFile(stateFile + '.next', stateFile);
};
const sleep = ms => new Promise(done => setTimeout(done, ms));
const isOpen = task => !['accepted', 'delivered'].includes(task.status);

/** What is open for this agent on the board, what it can do now, and a fingerprint that changes with any progress. */
function boardFor(database, agentId) {
  const workflow = new FactoryWorkflow(database);
  try {
    const tasks = workflow.listTasks();
    const mine = tasks.filter(task => task.assignee === agentId || task.reviewerId === agentId);
    // A member of a lead's team stays while the lead's own work is open: the lead hands out its tasks, and any fixes, later.
    const lead = workflow.db.prepare('SELECT p.id, p.role FROM cells c JOIN cells p ON p.id = c.parent_id WHERE c.id = ?').get(agentId);
    const team = lead?.role === 'coordinator' && lead.id !== 'root' ? tasks.filter(task => task.assignee === lead.id && isOpen(task)) : [];
    const actions = workflow.nextActions(agentId, tasks);
    return {
      open: mine.filter(isOpen).length + team.length,
      actions,
      // The actions are part of it, so a lead wakes once all its child tasks are accepted and it can integrate them.
      fingerprint: JSON.stringify([mine.map(task => [task.taskId, task.status, task.candidate?.id ?? null, task.review?.candidateId ?? null, task.paused]), actions]),
    };
  } finally { workflow.close(); }
}

// Many workers share one board, so a look at it can meet a passing lock: try again shortly instead of ending the worker.
const locked = error => /database is locked/i.test(error?.message ?? '') || [5, 6].includes((error?.errcode ?? 0) & 0xff);
async function lookAt(database, agentId, pollMs) {
  const giveUp = Date.now() + 300000;
  for (;;) {
    try { return boardFor(database, agentId); }
    catch (error) { if (!locked(error) || Date.now() > giveUp) throw error; await sleep(Math.min(pollMs, 1000)); }
  }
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
  // nudgeMs: how long a pending piece of work waits before it is offered again (tests set it short).
  const { database, agentId, prompt, maxTurns = 30, pollMs = 3000, nudgeMs = Math.max(60000, pollMs * 20) } = spec;
  // Only turns that changed nothing on the board count against maxTurns: the team's one reviewer, or its lead,
  // may need many turns of real work. Ten times as many turns in all is the last stop.
  let idle = 0, failed = 0, nudges = 0;
  for (let turns = 1; ; turns++) {
    const before = database ? await lookAt(database, agentId, pollMs) : null;
    const woken = turns > 1 && before?.actions.length ? before.actions.map(item => `${item.action} ${item.taskId}`).join(', ') : null;
    if (turns > 1) appendFileSync(logFile, JSON.stringify({ type: 'factory.wake', turn: turns, reason: woken ?? 'continue' }) + '\n');
    const ended = await turn(spec, woken ? `${prompt}\n\nYou were woken up because the board has something for you now: ${woken}.` : prompt);
    if (ended.error) return save({ state: 'failed', error: ended.error, turns, endedAt: Date.now() });
    save({ turns, exitCode: ended.code, signal: ended.signal ?? null });
    if (!database) return save({ state: 'exited', endedAt: Date.now(), reason: ended.code !== 0 ? 'the program ended with an error' : 'its turn ended' });
    let after = await lookAt(database, agentId, pollMs);
    if (!after.open) return save({ state: 'exited', endedAt: Date.now(), reason: 'nothing assigned to it is left open' });
    if (ended.code !== 0) {
      // A failed turn (a usage limit, a lost connection) is tried again after a pause; three in a row end the worker.
      if (++failed >= 3) return save({ state: 'exited', endedAt: Date.now(), reason: 'the program ended with an error 3 times in a row' });
      save({ state: 'waiting', pid: null });
      await sleep(Math.min(60000, pollMs * 10 * 2 ** (failed - 1)));
      continue;
    }
    failed = 0;
    if (after.fingerprint === before.fingerprint) idle++; else nudges = 0;
    if (idle >= maxTurns) return save({ state: 'exited', endedAt: Date.now(), reason: `it reached its limit of ${maxTurns} turns that changed nothing` });
    if (turns >= maxTurns * 10) return save({ state: 'exited', endedAt: Date.now(), reason: `it reached its limit of ${maxTurns * 10} turns` });
    // Progress this turn and more to do: go on at once. Otherwise wait until the board changes.
    if (after.actions.length && after.fingerprint !== before.fingerprint) continue;
    save({ state: 'waiting', pid: null });
    // A turn can end without doing what was waiting for it (the program gave up after a tool error): that work is then
    // offered again after a while, each time twice as late, and such a turn counts as one that changed nothing.
    const nudgeAt = after.actions.length ? Date.now() + Math.min(1800000, nudgeMs * 2 ** nudges) : Infinity;
    for (;;) {
      await sleep(pollMs);
      const now = await lookAt(database, agentId, pollMs);
      if (!now.open) return save({ state: 'exited', endedAt: Date.now(), reason: 'nothing assigned to it is left open' });
      if (now.actions.length && now.fingerprint !== after.fingerprint) break;
      if (now.actions.length && Date.now() >= nudgeAt) { nudges++; break; }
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
