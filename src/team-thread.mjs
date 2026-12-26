import { parentPort } from 'node:worker_threads';
import { FactoryTeam } from './team-host.mjs';

/** The other side of team-beside.mjs: the boards themselves, in a thread of their own. */
const boards = new Map(), aborts = new Map();

function boardOf({ key, database, options }) {
  if (!boards.has(key)) boards.set(key, { team: new FactoryTeam(database, { ...options, keepOpen: true }), members: new Map() });
  return boards.get(key);
}

/** One handle per agent does for every call. Only a wait has one of its own: it remembers what its caller was woken for. */
function memberOf({ team, members }, { id, options, waiter }) {
  const key = JSON.stringify([id, options, waiter]);
  if (!members.has(key)) members.set(key, team.member(id, options));
  return members.get(key);
}

/** Runs what goes on until it is done or its caller has enough of it. */
async function untilStopped(id, run) {
  const abort = new AbortController();
  aborts.set(id, abort);
  try { return await run(abort.signal); } finally { aborts.delete(id); }
}

/** Tells one batch after the other: what happened after `after`, or from now on. The first one says where "now" is. */
async function follow(team, id, after, signal) {
  const tell = batch => parentPort.postMessage({ id, batch });
  const start = after ?? team.events({ last: 0 }).cursor;
  tell({ events: [], cursor: start });
  for await (const batch of team.changes({ after: start, signal })) tell(batch);
}

function answer({ id, board: given, agent, method, args }) {
  const board = boardOf(given);
  if (method === 'follow') return untilStopped(id, signal => follow(board.team, id, args[0], signal));
  if (!agent) return board.team[method](...args);
  const member = memberOf(board, agent);
  if (method === 'about') return { role: member.role, cwd: member.cwd, tools: member.tools, instructions: member.instructions };
  return method === 'waitForWork' ? untilStopped(id, signal => member.waitForWork({ ...args[0], signal })) : member[method](...args);
}

/** One call after the other in the order they came. Only a look at the whole team, which is quick, never waits behind what many agents write. */
const LOOKS = new Set(['overview', 'events']), looks = [], calls = [];
parentPort.on('message', message => {
  if (!looks.length && !calls.length) setImmediate(next);
  (LOOKS.has(message.method) ? looks : calls).push(message);
});

function next() {
  handle(looks.shift() ?? calls.shift());
  if (looks.length || calls.length) setImmediate(next);
}

async function handle(message) {
  if (message.stop) { aborts.get(message.stop)?.abort(); return; }
  try {
    if (message.close) { boards.get(message.close)?.team.close(); boards.delete(message.close); }
    parentPort.postMessage({ id: message.id, value: message.close ? undefined : await answer(message) });
  } catch (error) { parentPort.postMessage({ id: message.id, error: { message: error?.message ?? String(error), code: error?.code } }); }
}
