import { existsSync, watch } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { FactoryWorkflow } from './workflows/engine.mjs';
import { LocalWorkers } from './local-workers.mjs';

const REVIEW = new Set(['review_recorded', 'candidate_accepted', 'revision_required', 'verification_started', 'verification_recorded', 'verification_reconciled']);
const CONTROL = ['message_recorded', 'messages_read', 'paused', 'resumed'];
const PAGE = 500;
const iso = ms => new Date(ms).toISOString();
const inOrder = events => events.sort((a, b) => a.order - b.order).map(({ order, ...event }) => event);
/** Whether an error only says that another process holds the board for a moment. */
export const locked = error => /database is (locked|busy)/i.test(error?.message ?? '') || [5, 6].includes((error?.errcode ?? 0) & 0xff);

/**
 * Changes on one local board as they happen: task, review, message and worker events, for live screens and for waking
 * agents. It is driven by the board itself, not by a timer the host runs: writes made in this process call `poke()`,
 * and writes by other processes (outside workers started with factory_start_worker) are seen through the file system.
 * The file changes before a write shows, so while somebody still writes it looks again, until all of it was seen.
 * A slow check (every `safetyMs`) only catches a change the file system failed to report.
 *
 * `after`: a cursor from an earlier batch to continue from it, 0 for every event so far, or nothing for new events only.
 */
export class TeamFeed {
  #database; #listeners = new Set(); #watchers = new Map(); #timer = null; #safety = null; #workflow = null;
  #cursor; #stream; #workers = new Map(); #safetyMs; #closed = false; #shared; #changed = false;

  /** `workflow`: read through this open board instead of one of its own; whoever opened it closes it. */
  constructor(database, { after, safetyMs = 15000, workflow: shared } = {}) {
    this.#database = database;
    this.#shared = shared;
    this.#safetyMs = safetyMs;
    const workflow = this.#open();
    this.#stream = workflow.db.prepare('SELECT stream FROM workflow_meta WHERE id=1').get().stream;
    if (after === undefined) this.#cursor = this.#heads(workflow);
    else if (after === 0) this.#cursor = { w: 0, c: 0 };
    else {
      let cursor;
      try { if (typeof after !== 'string' || !after.startsWith('tf1:')) throw new Error(); cursor = JSON.parse(Buffer.from(after.slice(4), 'base64url').toString()); }
      catch { throw new TypeError('Use a cursor this feed returned.'); }
      if (cursor.s !== this.#stream || !Number.isSafeInteger(cursor.w) || !Number.isSafeInteger(cursor.c)) throw new Error('This cursor belongs to another board.');
      this.#cursor = { w: cursor.w, c: cursor.c };
    }
    for (const worker of this.#workerStates()) this.#workers.set(worker.agentId, this.#workerKey(worker));
  }

  get cursor() { return 'tf1:' + Buffer.from(JSON.stringify({ s: this.#stream, ...this.#cursor })).toString('base64url'); }

  #open() { return this.#shared ?? (this.#workflow ??= new FactoryWorkflow(this.#database)); }

  /** The board this feed keeps open, for others to read. */
  get workflow() { return this.#open(); }
  #heads(workflow) {
    return { w: workflow.db.prepare('SELECT COALESCE(max(seq),0) AS n FROM workflow_events').get().n,
      c: workflow.db.prepare('SELECT COALESCE(max(seq),0) AS n FROM events').get().n };
  }
  #workerStates() { try { return new LocalWorkers(this.#database).list({ lines: 1 }); } catch { return []; } }
  #workerKey(worker) { return JSON.stringify([worker.state, worker.turns, worker.reason ?? null, worker.error ?? null]); }

  /** Calls `listener({events, cursor})` with every new batch. Returns a function that stops it. */
  subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('listener must be a function');
    if (this.#closed) throw new Error('This feed is closed.');
    this.#listeners.add(listener);
    this.#watch();
    return () => { this.#listeners.delete(listener); if (!this.#listeners.size) this.#unwatch(); };
  }

  /** Something may have changed: look soon. Many pokes in a row cause one look. */
  poke() { this.#changed = true; this.#lookSoon(); }
  #lookSoon() {
    if (this.#closed || this.#timer) return;
    this.#timer = setTimeout(() => { this.#timer = null; this.#emit(); }, 15);
  }

  /** Reads what is new since the cursor without waiting, and moves the cursor past it. */
  pull() { return this.#read({ workers: true }); }
  #read({ workers }) {
    const workflow = this.#open(), db = workflow.db;
    const heads = this.#heads(workflow);
    const taskRows = db.prepare('SELECT * FROM workflow_events WHERE seq>? AND seq<=? ORDER BY seq LIMIT ?').all(this.#cursor.w, heads.w, PAGE);
    const controlRows = db.prepare(`SELECT * FROM events WHERE seq>? AND seq<=? AND type IN (${CONTROL.map(() => '?').join(',')}) ORDER BY seq LIMIT ?`).all(this.#cursor.c, heads.c, ...CONTROL, PAGE);
    const events = this.#eventsOf(db, taskRows, controlRows);
    this.#cursor = { w: taskRows.length === PAGE ? taskRows.at(-1).seq : heads.w, c: controlRows.length === PAGE ? controlRows.at(-1).seq : heads.c };
    const now = Date.now();
    if (workers) for (const worker of this.#workerStates()) {
      const key = this.#workerKey(worker);
      if (this.#workers.get(worker.agentId) === key) continue;
      this.#workers.set(worker.agentId, key);
      events.push({ topic: 'worker', type: 'worker_state', agentId: worker.agentId, state: worker.state, turns: worker.turns,
        ...(worker.reason ? { reason: worker.reason } : {}), ...(worker.error ? { error: worker.error } : {}), at: iso(now), order: now });
    }
    return { events: inOrder(events), cursor: this.cursor, more: taskRows.length === PAGE || controlRows.length === PAGE };
  }

  /** The newest `count` events, read from the end, and moves the cursor to now. */
  newest(count) {
    const workflow = this.#open(), db = workflow.db;
    const heads = this.#heads(workflow);
    const taskRows = db.prepare('SELECT * FROM workflow_events WHERE seq<=? ORDER BY seq DESC LIMIT ?').all(heads.w, count);
    const controlRows = db.prepare(`SELECT * FROM events WHERE seq<=? AND type IN (${CONTROL.map(() => '?').join(',')}) ORDER BY seq DESC LIMIT ?`).all(heads.c, ...CONTROL, count);
    this.#cursor = heads;
    return { events: inOrder(this.#eventsOf(db, taskRows.reverse(), controlRows.reverse())).slice(-count), cursor: this.cursor, more: false };
  }

  #eventsOf(db, taskRows, controlRows) {
    const events = [];
    for (const row of taskRows) events.push({ topic: REVIEW.has(row.type) ? 'review' : 'task', type: row.type, taskId: row.task, agentId: row.actor,
      details: JSON.parse(row.body), at: iso(row.observed), order: row.observed });
    for (const row of controlRows) {
      const details = JSON.parse(row.details);
      if (row.type === 'message_recorded') {
        const message = db.prepare('SELECT * FROM messages WHERE sender=? AND message_id=?').get(details.sender, row.subject);
        let payload = {}; try { payload = JSON.parse(message?.payload ?? '{}'); } catch {}
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) payload = { text: String(payload) };
        events.push({ topic: 'message', type: 'message_sent', messageId: row.subject, from: details.sender, to: details.recipient,
          audience: payload.audience ?? 'direct', text: typeof payload.text === 'string' ? payload.text : JSON.stringify(payload),
          ...(payload.kind ? { kind: payload.kind } : {}), ...(payload.replyTo ? { replyTo: payload.replyTo } : {}), ...(payload.groupId ? { groupId: payload.groupId } : {}),
          ...(payload.mentions?.length ? { mentions: payload.mentions } : {}), ...(payload.taskId ?? details.taskId ? { taskId: payload.taskId ?? details.taskId } : {}),
          at: iso(row.observed), order: row.observed });
      } else if (row.type === 'messages_read') events.push({ topic: 'message', type: 'messages_read', agentId: row.subject, count: details.count, messageIds: details.messageIds ?? [], at: iso(row.observed), order: row.observed });
      else events.push({ topic: 'team', type: row.type, at: iso(row.observed), order: row.observed });
    }
    return events;
  }

  #emit() {
    if (this.#closed || !this.#listeners.size) return;
    let batch, unfinished;
    const workers = this.#changed;
    this.#changed = false;
    try { unfinished = this.#open().control.beingWritten(); batch = this.#read({ workers }); }
    catch (error) {
      // Another writer holds the board for a moment, or its disk gives an error: look again instead of losing the change.
      // Whoever reads or writes the board itself is told what is wrong.
      setTimeout(() => this.poke(), locked(error) ? 200 : 2000).unref();
      return;
    }
    this.#watchWorkers();
    if (batch.events.length) for (const listener of [...this.#listeners]) {
      try { listener(batch); } catch { /* One listener's failure must not keep the others from their changes. */ }
    }
    if (batch.more || unfinished) this.#lookSoon();
  }

  #watchOne(key, path, filter) {
    if (this.#watchers.has(key) || !existsSync(path)) return;
    try {
      const watcher = watch(path, (event, name) => { if (!filter || !name || filter(String(name))) this.poke(); });
      // A watcher that fails (too many watches, a network drive) leaves the slow check, made faster, to find changes.
      watcher.on('error', () => { watcher.close(); this.#watchers.delete(key); this.#safetyEvery(2000); });
      // While anyone listens, the watch keeps the process alive, as a server does; unsubscribing or close() lets it end.
      this.#watchers.set(key, watcher);
    } catch { this.#safetyEvery(2000); }
  }
  #watchWorkers() { if (this.#listeners.size) this.#watchOne('workers', join(dirname(this.#database), basename(this.#database) + '.workers')); }
  #watch() {
    // What was being written before anybody listened changes no file any more once it shows.
    if (!this.#watchers.size) this.poke();
    const name = basename(this.#database);
    // The board's own file, its write-ahead log and its workers' folder all live next to it.
    this.#watchOne('board', dirname(this.#database), file => file.startsWith(name));
    this.#watchWorkers();
    if (!this.#safety) this.#safetyEvery(this.#safetyMs);
  }
  #safetyEvery(ms) {
    if (this.#safety?.ms <= ms) return;
    clearInterval(this.#safety?.timer);
    const timer = setInterval(() => this.poke(), ms);
    this.#safety = { ms, timer };
  }
  #unwatch() {
    for (const watcher of this.#watchers.values()) watcher.close();
    this.#watchers.clear();
    clearInterval(this.#safety?.timer); this.#safety = null;
  }
  close() {
    this.#closed = true;
    this.#listeners.clear();
    this.#unwatch();
    clearTimeout(this.#timer);
    this.#workflow?.close(); this.#workflow = null;
  }
}
