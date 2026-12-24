// Where each part of a large job stands (flujo-app/FACTORY#31, taken from Greenswarm's engines/lib/parts/store.mjs).
// One small record per part, each written on its own and atomically: after a power cut each record is the old one or the
// new one, so a finished part is never redone and a half-finished one goes on from its last finished stage.
//
//   status: planned | running | done | needs-check | failed | dropped (no longer wanted: nothing waits for it)
//   stage (while running): the last finished stage of the plan's `stages`, or null
//   inputs: { key: digest } of everything the part read when it started (other parts' outputs, files, objects)
//   changed (while running): { key: digest } of the inputs that were delivered in another version since it started
//   output: the digest of what the part delivered
//
// Re-checks are incremental: a part whose recorded input has another digest now needs a new check; a delivery with the
// same digest changes nothing (early cutoff). Nothing here knows what a part contains.
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { replaceFile } from '../cloud-lite/replace-file.mjs';
import { contentDigest } from '../workflows/artifacts.mjs';
import { dependencyWaves } from './partition.mjs';

export const PART_STATUSES = ['planned', 'running', 'done', 'needs-check', 'failed', 'dropped'];
export const STATUS_WORDS = { planned: 'not started', running: 'being worked on', done: 'finished', 'needs-check': 'finished, needs a new check', failed: 'did not finish', dropped: 'taken back' };
const NOT_WAITED_FOR = ['done', 'dropped'];
const ID = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const partId = (value) => { if (typeof value !== 'string' || !ID.test(value)) throw new TypeError(`A part id is 1 to 128 letters, digits, '.', '_' or '-' (got ${JSON.stringify(value)?.slice(0, 60)}).`); return value; };
const amounts = (value, name) => {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${name} is an object of amounts, for example { usd: 1.5 }.`);
  for (const [kind, amount] of Object.entries(value)) if (!Number.isFinite(amount) || amount < 0) throw new TypeError(`${name}.${kind} is a number of at least 0.`);
  return { ...value };
};
const add = (a, b) => { const sum = { ...a }; for (const [kind, amount] of Object.entries(b)) sum[kind] = (sum[kind] ?? 0) + amount; return sum; };

/** Writes `file` so that it is the old or the new text after a power cut, never half of each. */
export function writeFileAtomic(file, text) {
  const temporary = `${file}.${process.pid}.next`, fd = openSync(temporary, 'w');
  try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  replaceFile(temporary, file);
}
const readJson = (file) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };

/** A ledger in a folder: plan.json and parts/<id>.json, each written atomically. */
export function fileLedgerStore(directory) {
  mkdirSync(join(directory, 'parts'), { recursive: true });
  return {
    readPlan: () => readJson(join(directory, 'plan.json')),
    writePlan: (plan) => writeFileAtomic(join(directory, 'plan.json'), `${JSON.stringify(plan, null, 1)}\n`),
    readPart: (id) => readJson(join(directory, 'parts', `${partId(id)}.json`)),
    writePart: (state) => writeFileAtomic(join(directory, 'parts', `${partId(state.id)}.json`), `${JSON.stringify(state)}\n`),
  };
}

/** A ledger in memory, for tests and short jobs. */
export function memoryLedgerStore() {
  let plan = null;
  const parts = new Map();
  const copy = (value) => (value === null || value === undefined ? null : JSON.parse(JSON.stringify(value)));
  return {
    readPlan: () => copy(plan),
    writePlan: (value) => { plan = copy(value); },
    readPart: (id) => copy(parts.get(id)),
    writePart: (state) => { parts.set(state.id, copy(state)); },
  };
}

/**
 * The parts of one large job and where each stands. `store` keeps the records (fileLedgerStore, memoryLedgerStore, or
 * any object with readPlan/writePlan/readPart/writePart, for example rows of a database inside its transaction).
 */
export class PartLedger {
  #store;
  #plan;
  constructor(store) {
    this.#store = store;
    this.#plan = store.readPlan();
    if (!this.#plan) throw new Error('This ledger has no plan yet: make one with PartLedger.create.');
  }

  /**
   * Writes a new plan: parts [{ id, dependsOn?: [ids], wave? }] plus anything else the caller keeps with it.
   * Without waves they are worked out from dependsOn (parts in a circle share a wave). Making the same plan again
   * returns the ledger as it stands; a different plan is refused once a part has started, unless `replace` is given
   * while none has.
   */
  static create(store, plan, { replace = false, clock = Date.now } = {}) {
    if (!plan || !Array.isArray(plan.parts) || !plan.parts.length) throw new TypeError('A plan needs at least one part.');
    const stages = plan.stages ?? [];
    if (!Array.isArray(stages) || stages.some((stage) => typeof stage !== 'string' || !stage) || new Set(stages).size !== stages.length) throw new TypeError('stages is a list of different names.');
    const parts = plan.parts.map((part) => ({ ...part, id: partId(part?.id), dependsOn: [...new Set(part.dependsOn ?? [])] }));
    if (new Set(parts.map((part) => part.id)).size !== parts.length) throw new TypeError('Every part needs its own id.');
    const order = dependencyWaves(parts);
    if (order.unknown.length) throw new TypeError(`Part ${order.unknown[0].id} needs ${order.unknown[0].needs}, which is not in the plan.`);
    for (const part of parts) {
      if (part.wave === undefined) part.wave = order.wave.get(part.id);
      else if (!Number.isSafeInteger(part.wave) || part.wave < 1) throw new TypeError(`The wave of part ${part.id} is a whole number from 1.`);
    }
    const body = { ...plan, stages, parts };
    const digest = contentDigest(body);
    const old = store.readPlan();
    if (old) {
      if (old.digest === digest) return new PartLedger(store);
      const ledger = new PartLedger(store);
      if (!replace || ledger.parts().some((state) => state.status !== 'planned' || state.attempt > 0)) throw new Error('This job already has another plan, and a plan never changes once a part has started.');
    }
    // Windows and macOS keep parts/Readme.json and parts/readme.json in one file. Only a new plan is refused for it.
    const lower = new Map();
    for (const { id } of parts) {
      const other = lower.get(id.toLowerCase());
      if (other) throw new TypeError(`Part ids ${other} and ${id} differ only in upper and lower case; give them different names.`);
      lower.set(id.toLowerCase(), id);
    }
    store.writePlan({ ...body, digest, createdAt: clock() });
    for (const part of parts) store.writePart(PartLedger.fresh(part.id));
    return new PartLedger(store);
  }
  static fresh(id) { return { id, status: 'planned', attempt: 0, stage: null, inputs: {}, output: null, spent: {}, reserved: {}, history: [] }; }

  get plan() { return this.#plan; }
  /** Changes what the caller keeps with the plan (for example a budget); the parts and their order never change. */
  updatePlan(patch) {
    for (const key of ['parts', 'stages', 'digest', 'createdAt']) if (key in patch) throw new TypeError(`${key} of a plan never changes.`);
    this.#plan = { ...this.#plan, ...patch };
    this.#store.writePlan(this.#plan);
    return this.#plan;
  }
  /** The parts in the order they run: by wave, then as planned. */
  ids() { return this.#plan.parts.map((part, i) => [part, i]).sort((a, b) => a[0].wave - b[0].wave || a[1] - b[1]).map(([part]) => part.id); }
  planned(id) {
    const part = this.#plan.parts.find((p) => p.id === id);
    if (!part) throw new Error(`There is no part ${id} in this plan.`);
    return part;
  }
  part(id) { this.planned(id); return this.#store.readPart(id) ?? PartLedger.fresh(id); }
  parts() { return this.ids().map((id) => this.part(id)); }
  #write(state, at) { const next = { ...state, updatedAt: at }; this.#store.writePart(next); return next; }

  /** A part starts an attempt: what it reads now is recorded, and what it may spend is held for it. */
  start(id, { inputs = {}, reserve = {}, at = Date.now(), note } = {}) {
    const state = this.part(id);
    if (!['planned', 'needs-check', 'failed'].includes(state.status)) throw new Error(`Part ${id} is ${STATUS_WORDS[state.status]}; it cannot start again now.`);
    if (typeof inputs !== 'object' || Array.isArray(inputs) || Object.values(inputs).some((digest) => typeof digest !== 'string' || !digest)) throw new TypeError('inputs maps what the part reads to its digest.');
    const { changed: _, ...kept } = state;
    return this.#write({ ...kept, status: 'running', attempt: state.attempt + 1, stage: null, inputs: { ...inputs }, reserved: amounts(reserve, 'reserve'),
      startedAt: at, why: note ?? (state.status === 'needs-check' ? 'a new check' : state.status === 'failed' ? 'another try' : null) }, at);
  }
  /** The part finished `stage` (one of the plan's stages, in order); after a restart it goes on from the next one. */
  stage(id, stage, { at = Date.now() } = {}) {
    const state = this.part(id), stages = this.#plan.stages, at_ = stages.indexOf(stage);
    if (state.status !== 'running') throw new Error(`Part ${id} is ${STATUS_WORDS[state.status]}, not being worked on.`);
    if (at_ < 0) throw new TypeError(`${stage} is not a stage of this plan (${stages.join(', ') || 'it has none'}).`);
    if (state.stage !== null && stages.indexOf(state.stage) >= at_) throw new Error(`Part ${id} already finished ${state.stage}.`);
    return this.#write({ ...state, stage }, at);
  }
  /** The stage a running part goes on with, or null when it finished every stage. */
  nextStage(id) {
    const state = this.part(id), stages = this.#plan.stages;
    return stages[state.stage === null ? 0 : stages.indexOf(state.stage) + 1] ?? null;
  }
  /**
   * The part delivered `output`. What it spent is counted, what was held for it is let go. If something it read changed
   * while it worked, it needs a new check at once; every finished part that read another version of it needs one too.
   * Returns { state, stale: [ids that now need a new check] }.
   */
  finish(id, { output, spent = {}, at = Date.now() } = {}) {
    if (typeof output !== 'string' || !output) throw new TypeError('output is the digest of what the part delivered.');
    const { changed: delivered = {}, ...state } = this.part(id);
    if (state.status !== 'running') throw new Error(`Part ${id} is ${STATUS_WORDS[state.status]}; only a part being worked on can finish.`);
    const changed = Object.entries(state.inputs).filter(([key, digest]) => (this.#current(key) ?? delivered[key] ?? digest) !== digest).map(([key]) => key);
    const cost = amounts(spent, 'spent');
    const done = this.#write({ ...state, status: changed.length ? 'needs-check' : 'done', stage: null, output, spent: add(state.spent, cost), reserved: {}, finishedAt: at,
      staleBecause: changed.length ? changed : undefined,
      history: [...state.history, { attempt: state.attempt, outcome: 'done', startedAt: state.startedAt ?? null, endedAt: at, spent: cost, output }].slice(-50) }, at);
    return { state: done, stale: [...(changed.length ? [id] : []), ...this.delivered(id, output, { at, except: id })] };
  }
  /** The attempt ended without a result. What it spent is counted; the part waits for `retry` or a new start. */
  fail(id, { reason, spent = {}, at = Date.now() } = {}) {
    const { changed: _, ...state } = this.part(id);
    if (state.status !== 'running') throw new Error(`Part ${id} is ${STATUS_WORDS[state.status]}; only a part being worked on can fail.`);
    const cost = amounts(spent, 'spent');
    return this.#write({ ...state, status: 'failed', stage: null, spent: add(state.spent, cost), reserved: {}, why: reason ?? null,
      history: [...state.history, { attempt: state.attempt, outcome: 'failed', reason: reason ?? null, startedAt: state.startedAt ?? null, endedAt: at, spent: cost }].slice(-50) }, at);
  }
  /** A failed part, or one that must be done again, waits to start once more. Its last output stays known until then. */
  retry(id, { reason, at = Date.now() } = {}) {
    const state = this.part(id);
    if (state.status === 'running') throw new Error(`Part ${id} is being worked on; let that attempt end first.`);
    return this.#write({ ...state, status: 'planned', why: reason ?? null }, at);
  }
  /** The part is no longer wanted: the others go on without it. `resume` puts it back where it stood. */
  drop(id, { spent = {}, at = Date.now() } = {}) {
    const state = this.part(id);
    if (NOT_WAITED_FOR.includes(state.status)) throw new Error(`Part ${id} is ${STATUS_WORDS[state.status]}; only a part still to be done is taken back.`);
    return this.#write({ ...state, status: 'dropped', stood: state.status, spent: add(state.spent, amounts(spent, 'spent')) }, at);
  }
  resume(id, { at = Date.now() } = {}) {
    const { stood, ...state } = this.part(id);
    if (state.status !== 'dropped') throw new Error(`Part ${id} is ${STATUS_WORDS[state.status]}; only a part that was taken back is brought back.`);
    return this.#write({ ...state, status: stood, ...(stood === 'running' ? { startedAt: at } : {}) }, at);
  }
  /**
   * Something with this key now has this digest (a part's output, a file, an object). Every finished part that read
   * another digest of it needs a new check; parts that read the same digest stay as they are. Returns their ids. A part
   * still being worked on is not one of them: the change is kept with it, and it needs its new check when it finishes.
   */
  delivered(key, digest, { at = Date.now(), except } = {}) {
    const marked = [];
    for (const state of this.parts()) {
      if (state.status === 'running' && state.id !== except && key in state.inputs) {
        const { changed = {}, ...rest } = state, { [key]: before, ...others } = changed;
        if (state.inputs[key] !== digest) this.#write({ ...rest, changed: { ...others, [key]: digest } }, at);
        else if (before !== undefined) this.#write(Object.keys(others).length ? { ...rest, changed: others } : rest, at); // back to what it read
        continue;
      }
      if (state.id === except || !['done', 'needs-check'].includes(state.status) || !(key in state.inputs) || state.inputs[key] === digest) continue;
      const because = [...new Set([...(state.staleBecause ?? []), key])].slice(-50);
      this.#write({ ...state, status: 'needs-check', staleBecause: because }, at);
      marked.push(state.id);
    }
    return marked;
  }
  /** What another part delivered last ('dropped' for one taken back before it delivered), for a key that names a part; undefined for any other key. */
  #current(key) {
    if (!this.#plan.parts.some((part) => part.id === key)) return undefined;
    const { output, status } = this.part(key);
    return output ?? (status === 'dropped' ? 'dropped' : undefined);
  }
  /** The digests of the outputs of the parts `id` depends on, as a part starting now reads them. */
  inputsOf(id) { return Object.fromEntries(this.planned(id).dependsOn.map((dep) => [dep, this.#current(dep)]).filter(([, digest]) => digest)); }
  /**
   * The parts that can start now, in the order they run: not started, or in need of a new check, and every part they
   * depend on in an earlier wave is finished or taken back. Parts in a circle share a wave and do not wait for each other.
   */
  ready({ statuses = ['planned', 'needs-check'] } = {}) {
    const states = new Map(this.parts().map((state) => [state.id, state]));
    return this.ids().filter((id) => {
      const part = this.planned(id);
      return statuses.includes(states.get(id).status)
        && part.dependsOn.every((dep) => this.planned(dep).wave >= part.wave || NOT_WAITED_FOR.includes(states.get(dep).status));
    });
  }
  /** How many parts stand where. */
  counts() {
    const counts = Object.fromEntries(PART_STATUSES.map((status) => [status, 0]));
    for (const state of this.parts()) counts[state.status]++;
    return counts;
  }
  complete() { return this.parts().every((state) => NOT_WAITED_FOR.includes(state.status)); }
  /** Spent by every attempt of every part, and held for the parts being worked on now. */
  totals() {
    let spent = {}, reserved = {};
    for (const state of this.parts()) { spent = add(spent, state.spent); if (state.status === 'running') reserved = add(reserved, state.reserved); }
    return { spent, reserved };
  }
}
