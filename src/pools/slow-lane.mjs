// The slow lane: a priority queue in front of a pool that never refuses work.
//
// Every request is accepted and every request runs. What changes is the order:
//   - Each user has a heavy-use score: the work they used (tokens, seconds, whatever the caller
//     measures), fading with a half-life. A user whose score is above their tier's `heavyAt` is in
//     the slow lane; when it fades below, they are back in the normal lane by themselves.
//   - Normal-lane requests run first (higher tier rank first, then oldest first).
//   - Slow-lane requests run on capacity that is left over (lightest heavy users first). A few
//     slots (`reserveForNormal`) are kept free for normal users who may arrive.
//   - Nothing waits forever: a slow request that has waited `maxSlowWaitS` joins the normal order
//     with its original arrival time, so it is served even when the pool is always busy.
//
// There are no caps and no errors for using a lot. The only reasons acquire() rejects are the
// caller's own abort signal and an unknown tier (a programming error). What users are told is
// exactly this rule: "very heavy use gets lower priority when we are busy". usage() returns the
// real score and lane so a product can show it honestly.

const DEFAULTS = Object.freeze({ halfLifeS: 6 * 3600, reserveForNormal: 0, maxSlowWaitS: 15 * 60 });

function finitePositive(value, name) {
  if (!Number.isFinite(value) || value <= 0) throw new TypeError(`${name} must be a positive number.`);
  return value;
}

function checkTiers(tiers) {
  if (!tiers || typeof tiers !== 'object' || !Object.keys(tiers).length) throw new TypeError('tiers is required, for example { plus: { rank: 1, heavyAt: 2e6 } }.');
  const out = {};
  for (const [name, tier] of Object.entries(tiers)) {
    const rank = tier.rank ?? 0;
    if (!Number.isFinite(rank)) throw new TypeError(`tier ${name}: rank must be a number.`);
    out[name] = Object.freeze({ name, rank, heavyAt: finitePositive(tier.heavyAt, `tier ${name}: heavyAt`) });
  }
  return Object.freeze(out);
}

export class SlowLaneAbort extends Error {
  constructor(reason) { super('The caller cancelled the request while it was waiting.'); this.name = 'AbortError'; this.cause = reason; }
}

/**
 * options: { capacity, tiers: { [name]: { rank, heavyAt } }, halfLifeS, reserveForNormal,
 *            maxSlowWaitS, now: () => ms }
 */
export function createSlowLane(options) {
  const tiers = checkTiers(options.tiers);
  const halfLifeMs = finitePositive(options.halfLifeS ?? DEFAULTS.halfLifeS, 'halfLifeS') * 1000;
  const maxSlowWaitMs = finitePositive(options.maxSlowWaitS ?? DEFAULTS.maxSlowWaitS, 'maxSlowWaitS') * 1000;
  const reserveForNormal = options.reserveForNormal ?? DEFAULTS.reserveForNormal;
  if (!Number.isSafeInteger(reserveForNormal) || reserveForNormal < 0) throw new TypeError('reserveForNormal must be a whole number of at least 0.');
  const realClock = options.now === undefined;
  const now = options.now ?? (() => Date.now());

  let capacity = 0;
  let sequence = 0;
  let wakeTimer = null;
  const scores = new Map(); // user -> { value, at }
  const waiting = []; // { id, user, tier, arrivedAt, resolve, reject, cleanup }
  const running = new Map(); // id -> { user, tier, lane, startedAt }
  const totals = { admitted: 0, admittedSlow: 0, admittedAged: 0, completed: 0, cancelled: 0 };

  function clearWake() {
    if (wakeTimer !== null) { clearTimeout(wakeTimer); wakeTimer = null; }
  }

  /**
   * When slots are free (inFlight < capacity) but every waiting request is slow and held back by
   * `reserveForNormal`, schedule a single timer for the earliest moment any waiting request ages out
   * (`maxSlowWaitS`) or its user's heavy-use score fades below `heavyAt`. Otherwise nothing would
   * wake `pump()` while the pool stays quiet.
   */
  function scheduleWake(at) {
    clearWake();
    if (!realClock || !waiting.length || inFlight() >= capacity) return;
    let soonest = Infinity;
    for (const item of waiting) {
      const ageAt = item.arrivedAt + maxSlowWaitMs;
      if (ageAt < soonest) soonest = ageAt;
      const score = scoreOf(item.user, at);
      if (score >= item.tier.heavyAt) {
        const fadeMs = Math.ceil(Math.log2(score / item.tier.heavyAt) * halfLifeMs) + 1;
        if (Number.isFinite(fadeMs) && at + fadeMs < soonest) soonest = at + fadeMs;
      }
    }
    if (!Number.isFinite(soonest)) return;
    const delay = Math.min(2 ** 31 - 1, Math.max(1, Math.ceil(soonest - at)));
    wakeTimer = setTimeout(() => { wakeTimer = null; pump(); }, delay);
  }

  function setCapacity(n) {
    if (!Number.isSafeInteger(n) || n < 0) throw new TypeError('capacity must be a whole number of at least 0.');
    capacity = n;
    pump();
  }

  function scoreOf(user, at = now()) {
    const entry = scores.get(user);
    if (!entry) return 0;
    return entry.value * Math.pow(0.5, Math.max(0, at - entry.at) / halfLifeMs);
  }

  function charge(user, amount) {
    if (!Number.isFinite(amount) || amount < 0) throw new TypeError('A charge must be a number of at least 0.');
    if (!amount) return scoreOf(user);
    const at = now();
    const value = scoreOf(user, at) + amount;
    scores.set(user, { value, at });
    return value;
  }

  function tierOf(name) {
    const tier = tiers[name];
    if (!tier) throw new TypeError(`Unknown tier: ${name}`);
    return tier;
  }

  function usage(user, tierName) {
    const tier = tierOf(tierName);
    const at = now();
    const score = scoreOf(user, at);
    const heavy = score >= tier.heavyAt;
    // How long until the score fades below the line, if nothing more is used.
    const backInS = heavy ? Math.ceil(Math.log2(score / tier.heavyAt) * halfLifeMs / 1000) : 0;
    return { user, tier: tier.name, lane: heavy ? 'slow' : 'normal', score, heavyAt: tier.heavyAt, halfLifeS: halfLifeMs / 1000, backInNormalLaneS: backInS };
  }

  function laneOf(item, at) {
    if (at - item.arrivedAt >= maxSlowWaitMs) return 'aged';
    return scoreOf(item.user, at) >= item.tier.heavyAt ? 'slow' : 'normal';
  }

  const inFlight = () => running.size;

  function pick(at) {
    let best = -1, bestKey = null;
    let slow = -1, slowKey = null;
    for (let i = 0; i < waiting.length; i++) {
      const item = waiting[i];
      const lane = laneOf(item, at);
      if (lane === 'slow') {
        const key = [scoreOf(item.user, at) / item.tier.heavyAt, item.arrivedAt, item.id];
        if (slow < 0 || compare(key, slowKey) < 0) { slow = i; slowKey = key; }
      } else {
        // Anything that has waited maxSlowWaitS goes first, oldest first; that bounds every wait.
        const key = lane === 'aged' ? [0, item.arrivedAt, item.id] : [1, -item.tier.rank, item.arrivedAt, item.id];
        if (best < 0 || compare(key, bestKey) < 0) { best = i; bestKey = key; }
      }
    }
    if (best >= 0) return { index: best, lane: laneOf(waiting[best], at) };
    // Slow work uses what is left, minus the reserve (always leaving at least one slot usable).
    const reserve = Math.min(reserveForNormal, Math.max(0, capacity - 1));
    if (slow >= 0 && inFlight() < capacity - reserve) return { index: slow, lane: 'slow' };
    return null;
  }

  function pump() {
    while (inFlight() < capacity && waiting.length) {
      const at = now();
      const choice = pick(at);
      if (!choice) break;
      const [item] = waiting.splice(choice.index, 1);
      item.cleanup();
      admit(item, choice.lane, at);
    }
    scheduleWake(now());
  }

  function admit(item, lane, at) {
    totals.admitted += 1;
    if (lane === 'slow') totals.admittedSlow += 1;
    if (lane === 'aged') totals.admittedAged += 1;
    running.set(item.id, { user: item.user, tier: item.tier.name, lane, startedAt: at });
    let released = false;
    item.resolve({
      id: item.id, user: item.user, tier: item.tier.name, lane, waitedMs: at - item.arrivedAt,
      release(cost = 0) {
        if (released) return;
        released = true;
        running.delete(item.id);
        totals.completed += 1;
        if (cost) charge(item.user, cost);
        pump();
      },
    });
  }

  /** Waits for a slot. Never rejects for heavy use; only the caller's abort signal cancels. */
  function acquire({ user, tier, signal } = {}) {
    if (typeof user !== 'string' || !user) throw new TypeError('user is required.');
    const tierInfo = tierOf(tier);
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(new SlowLaneAbort(signal.reason)); return; }
      const item = { id: ++sequence, user, tier: tierInfo, arrivedAt: now(), resolve, reject, cleanup: () => {} };
      if (signal) {
        const onAbort = () => {
          const index = waiting.indexOf(item);
          if (index >= 0) { waiting.splice(index, 1); totals.cancelled += 1; reject(new SlowLaneAbort(signal.reason)); pump(); }
        };
        signal.addEventListener('abort', onAbort, { once: true });
        item.cleanup = () => signal.removeEventListener('abort', onAbort);
      }
      waiting.push(item);
      pump();
    });
  }

  /** Runs fn inside a slot; fn's return value { cost } (or a number) is charged to the user. */
  async function run({ user, tier, signal }, fn) {
    const ticket = await acquire({ user, tier, signal });
    let cost = 0;
    try {
      const result = await fn(ticket);
      cost = typeof result === 'number' ? result : (result?.cost ?? 0);
      return result;
    } finally {
      ticket.release(cost);
    }
  }

  /** Demand in the shape autoscale.decide() expects. */
  function demand() {
    const at = now();
    let demandNormal = 0, demandSlow = 0, queued = 0, slowQueued = 0;
    for (const job of running.values()) job.lane === 'slow' ? demandSlow++ : demandNormal++;
    for (const item of waiting) laneOf(item, at) === 'slow' ? slowQueued++ : queued++;
    return { demand: demandNormal, queued, slowDemand: demandSlow, slowQueued };
  }

  function snapshot() {
    const at = now();
    const oldest = lane => {
      const items = waiting.filter(item => (laneOf(item, at) === 'slow') === (lane === 'slow'));
      return items.length ? Math.round((at - Math.min(...items.map(item => item.arrivedAt))) / 1000) : 0;
    };
    let heavyUsers = 0;
    for (const user of scores.keys()) {
      // A user counts as heavy for the lowest tier line they cross; the precise lane needs the tier.
      if (scoreOf(user, at) >= Math.min(...Object.values(tiers).map(tier => tier.heavyAt))) heavyUsers++;
    }
    return { capacity, inFlight: inFlight(), ...demand(), oldestWaitS: { normal: oldest('normal'), slow: oldest('slow') }, heavyUsers, totals: { ...totals } };
  }

  /** Drops faded scores so memory stays bounded; safe to call any time. */
  function prune(below = 1e-6) {
    const at = now();
    for (const user of [...scores.keys()]) if (scoreOf(user, at) < below) scores.delete(user);
  }

  /** Scores survive restarts if the caller stores this and passes it to restore(). */
  function exportScores() {
    const at = now();
    return Object.fromEntries([...scores.keys()].map(user => [user, scoreOf(user, at)]).filter(([, value]) => value > 0));
  }
  function restore(saved) {
    const at = now();
    for (const [user, value] of Object.entries(saved ?? {})) if (Number.isFinite(value) && value > 0) scores.set(user, { value, at });
  }

  if (options.capacity !== undefined) setCapacity(options.capacity);
  return { acquire, run, charge, usage, setCapacity, demand, snapshot, prune, exportScores, restore, tick: pump, close: clearWake, tiers };
}

function compare(a, b) {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return 0;
}
