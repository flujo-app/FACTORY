import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { operatorDirectory } from './operator.mjs';

/**
 * What one cloud-lite fleet looks like right now, for a screen that watches it (flujo-app/FACTORY#155): its machines,
 * its agents as team members (role, state, current task), the board's tasks in four columns with checklist progress,
 * the agents' latest messages and the operator's feed. It only reads the files the fleet and its operator already
 * write in the fleet folder (fleet.json, observation.json, traces.jsonl, operator/status.json, operator/feed.jsonl);
 * it never calls the machines, so a fleet at rest is shown at rest, with the board as it was last seen.
 */

export const FLEET_VIEW_SCHEMA = 1;
export const FLEET_COLUMNS = Object.freeze(['todo', 'doing', 'review', 'done']);
// The same four columns as a FLUJO Ultrateam card (FLUJO docs/features/ultrateam.md).
const COLUMN = { ready: 'todo', waiting_dependency: 'todo', paused: 'todo', running: 'doing', revision_required: 'doing',
  review: 'review', verification: 'review', accepted: 'done', delivered: 'done' };
const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const DEFAULTS = Object.freeze({ messages: 40, doneTasks: 20, feedLines: 30, traceTailBytes: 32_000_000, noteLength: 240, textLength: 1200 });
const cache = new Map();

const clip = (value, length) => typeof value === 'string' ? (value.length > length ? `${value.slice(0, length - 1)}…` : value) : null;
const iso = ms => Number.isFinite(ms) ? new Date(ms).toISOString() : null;

/** JSON file read once per change (size and time): observation.json is several megabytes on a busy fleet. */
function cachedJson(file) {
  let stat;
  try { stat = statSync(file); } catch { return null; }
  const key = `${stat.size}:${stat.mtimeMs}`, hit = cache.get(file);
  if (hit?.key === key) return hit.value;
  let value = null;
  try { value = JSON.parse(readFileSync(file, 'utf8')); } catch { value = hit?.value ?? null; }
  cache.set(file, { key, value });
  return value;
}

/** The last `bytes` of a file as whole lines (the first, cut line is dropped). */
function tailLines(file, bytes) {
  let stat;
  try { stat = statSync(file); } catch { return []; }
  const key = `${stat.size}:${stat.mtimeMs}:${bytes}`, hit = cache.get(file);
  if (hit?.key === key) return hit.value;
  const length = Math.min(stat.size, bytes), buffer = Buffer.alloc(length), fd = openSync(file, 'r');
  try { readSync(fd, buffer, 0, length, stat.size - length); } finally { closeSync(fd); }
  const lines = buffer.toString('utf8').split('\n');
  if (length < stat.size) lines.shift();
  const value = lines.filter(Boolean);
  cache.set(file, { key, value });
  return value;
}

/**
 * The latest messages in a growing trace file, read incrementally: the first call reads the last `bytes`, later
 * calls only what was appended since (at most `bytes` of it). A file that got shorter is read again from its tail.
 */
function recentMessages(file, bytes, keep) {
  let stat;
  try { stat = statSync(file); } catch { return []; }
  const key = `messages:${file}`, hit = cache.get(key);
  if (hit && hit.size === stat.size) return hit.messages;
  const from = hit && hit.size < stat.size ? Math.max(hit.size, stat.size - bytes) : Math.max(0, stat.size - bytes);
  const length = stat.size - from, buffer = Buffer.alloc(length), fd = openSync(file, 'r');
  try { readSync(fd, buffer, 0, length, from); } finally { closeSync(fd); }
  const text = buffer.toString('utf8'), lastBreak = text.lastIndexOf('\n');
  // Only whole lines: a line still being written is read next time.
  const lines = text.slice(0, lastBreak + 1).split('\n');
  if (from > 0 && from !== hit?.size) lines.shift();
  const messages = from === hit?.size ? [...hit.messages] : [], seen = new Set(messages.map(message => message.messageId));
  for (const line of lines) {
    if (!line.includes('factory_message')) continue;
    const message = messageOf(parse(line));
    if (!message || seen.has(message.messageId)) continue;
    seen.add(message.messageId);
    messages.push(message);
  }
  const kept = messages.slice(-keep);
  cache.set(key, { size: from + lastBreak + 1, messages: kept });
  return kept;
}

function parse(line) { try { return JSON.parse(line); } catch { return null; } }

/** A message an agent sent with factory_message, from a finished tool call in the fleet's trace. */
function messageOf(event) {
  const item = event?.body?.item;
  if (event?.kind !== 'item/completed' || item?.type !== 'mcpToolCall' || item.tool !== 'factory_message') return null;
  if (item.error || (item.status && item.status !== 'completed')) return null;
  const args = item.arguments ?? {}, nested = args.message && typeof args.message === 'object' ? args.message : {};
  const to = args.recipient ?? nested.recipient ?? nested.to;
  const text = typeof args.message === 'string' ? args.message : typeof nested.text === 'string' ? nested.text : null;
  if (typeof event.source !== 'string' || typeof to !== 'string' || !text) return null;
  const at = event.observed ?? item.startedAtMs;
  return { messageId: typeof args.messageId === 'string' ? args.messageId.slice(0, 128) : `${event.source}-${event.seq}`,
    from: event.source, to: to.slice(0, 128), text, at: iso(at), ...(typeof nested.kind === 'string' ? { kind: nested.kind.slice(0, 32) } : {}) };
}

/** Who an agent is in its machine's team: the orchestrator leads, the agent named as reviewer reviews, the rest build. */
function roleOf(agent, reviewers) {
  if (agent.role === 'orchestrator') return 'lead';
  return reviewers.has(agent.id) ? 'reviewer' : 'builder';
}

/** Overall: working (a machine is up), resting (all down, the operator watches for work), or not reporting. */
function fleetState({ machines, operatorFresh, journal }) {
  if (!operatorFresh) return 'not-reporting';
  if (machines.some(machine => machine.state === 'started')) return 'working';
  if (machines.some(machine => ['starting', 'created', 'replacing'].includes(machine.state))) return 'starting';
  if (journal?.status === 'retired') return 'retired';
  return 'resting';
}

/**
 * The view of the fleet in `directory`. `fleetId` names it on the screen; `now` and the limits are for tests.
 * Returns plain data; nothing in it is a secret (no keys, tokens, prompts or endpoint addresses).
 */
export function readFleetView(directory, { fleetId, now = Date.now(), ...limits } = {}) {
  const cfg = { ...DEFAULTS, ...limits };
  if (typeof fleetId !== 'string' || !ID.test(fleetId)) throw new TypeError('fleetId names the fleet (letters, digits, . _ -).');
  const journal = cachedJson(join(directory, 'fleet.json'));
  if (!journal?.plan) throw Object.assign(new Error('No fleet journal (fleet.json) in this folder.'), { code: 'FLEET_UNAVAILABLE' });
  const plan = journal.plan;
  const status = cachedJson(join(operatorDirectory(directory), 'status.json'));
  const retained = cachedJson(join(directory, 'observation.json'));
  const observation = retained?.runId === plan.runId ? retained.observation : null;
  const intervalMs = status?.operator?.intervalMs ?? 60_000;
  const statusAt = Date.parse(status?.at ?? '');
  const operatorFresh = Number.isFinite(statusAt) && now - statusAt <= Math.max(3 * intervalMs, 5 * 60_000);

  const machines = (status?.machines ?? journal.machines?.map((machine, index) => ({ name: `m${index}`, state: 'unknown' })) ?? [])
    .map(machine => ({ name: machine.name, state: machine.state ?? 'unknown', bundle: machine.bundle ?? 'unknown',
      agents: machine.agents ?? 0, restarts: machine.restarts ?? 0,
      ...(machine.failing ? { failing: true } : {}), ...(machine.parked ? { parked: true } : {}) }));
  const up = new Set(machines.filter(machine => machine.state === 'started').map(machine => machine.name));

  const workflows = Array.isArray(observation?.workflows) ? observation.workflows : [];
  const reviewers = new Set(workflows.map(task => task.reviewerId).filter(Boolean));
  const tasks = workflows.map(task => ({
    taskId: task.taskId, title: clip(String(task.problem ?? '').split('\n')[0], 200) ?? '', assignee: task.assignee ?? null,
    reviewer: task.reviewerId ?? null, status: task.status, column: COLUMN[task.status] ?? 'todo',
    ...(task.parentTask ? { parentTask: task.parentTask } : {}),
    ...(task.checklist?.summary ? { checklist: task.checklist.summary, checklistDone: task.checklist.done ?? 0, checklistTotal: task.checklist.total ?? 0 } : {}),
    ...(task.candidate?.round ? { round: task.candidate.round } : {}),
    updatedAt: iso(Math.max(task.checklist?.updatedAt ?? 0, task.candidate?.submittedAt ?? 0) || NaN),
  }));
  const counts = Object.fromEntries(FLEET_COLUMNS.map(column => [column, tasks.filter(task => task.column === column).length]));
  const open = tasks.filter(task => task.column !== 'done');
  const done = tasks.filter(task => task.column === 'done').sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? '')).slice(0, cfg.doneTasks);

  // What each agent works on: the task it holds the lease of, else its open task (as builder, then as reviewer).
  const current = agent => (workflows.find(task => task.lease?.owner === agent.id && task.status === 'running')
    ?? workflows.find(task => task.assignee === agent.id && ['running', 'revision_required'].includes(task.status))
    ?? workflows.find(task => task.reviewerId === agent.id && ['review', 'verification'].includes(task.status)))?.taskId ?? null;
  const members = (observation?.agents ?? []).map(agent => {
    const native = agent.nativeRuntime;
    // A stopped machine's agents sleep, whatever the board said when it was last seen.
    const state = !up.has(agent.machine) ? 'asleep' : native?.broken ? 'broken' : !native ? 'starting'
      : native.turnStatus === 'inProgress' ? 'working' : 'waiting';
    return { name: agent.id, machine: agent.machine, role: roleOf(agent, reviewers), state, task: current(agent),
      note: clip(agent.status, cfg.noteLength), updatedAt: iso(Math.max(agent.updated ?? 0, native?.updated ?? 0) || NaN),
      ...(native?.broken?.reason ? { problem: clip(native.broken.reason, 200) } : {}) };
  });

  const messages = recentMessages(join(directory, 'traces.jsonl'), cfg.traceTailBytes, Math.max(cfg.messages, 200))
    .map(message => ({ ...message, text: clip(message.text, cfg.textLength) }));
  const feed = tailLines(join(operatorDirectory(directory), 'feed.jsonl'), 200_000).map(parse).filter(line => line?.text)
    .slice(-cfg.feedLines).map(line => ({ at: line.at, type: line.type, text: clip(line.text, 400) }));

  const working = members.filter(member => member.state === 'working').length;
  return {
    schemaVersion: FLEET_VIEW_SCHEMA, fleetId, observedAt: iso(now),
    state: fleetState({ machines, operatorFresh, journal }),
    fleet: { app: plan.app ?? null, runId: plan.runId ?? null, status: journal.status ?? null, machines: plan.machines ?? machines.length,
      agentsPerMachine: plan.agentsPerMachine ?? null, model: plan.model ?? null, reasoningEffort: plan.reasoningEffort ?? null,
      goal: clip(plan.goal, 400) },
    operator: { reporting: operatorFresh, lastRoundAt: status?.at ?? null, intervalMs,
      problems: (status?.problems ?? []).map(problem => clip(String(problem), 300)), job: status?.job ? clip(status.job.kind ?? 'job', 40) : null },
    intake: status?.intake ? { queue: status.intake.queue ?? null, active: status.intake.active ?? 0, paused: status.intake.paused ?? false,
      byStatus: status.intake.byStatus ?? {} } : null,
    boardSeenAt: status?.agents?.observedAt ?? (observation ? iso(statSync(join(directory, 'observation.json')).mtimeMs) : null),
    machines,
    members, working,
    board: { counts, total: tasks.length, tasks: [...open, ...done] },
    messages: messages.slice(-cfg.messages),
    feed,
  };
}
