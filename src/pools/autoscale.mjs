// One autoscaling rule for every pool (voice engines, picture servers, model servers, sandboxes,
// brains). Pure: no clock, no network. The caller passes what it observed and the time, keeps the
// returned state, and applies the decision through the pool's backend.
//
// A pool has two parts:
// - baseline replicas: machines we pay for anyway (a monthly server, a committed instance). They
//   are filled first and never scaled by this rule; the ladder advisor (ladder.mjs) decides how
//   many there should be.
// - burst replicas: scale-to-zero capacity (Modal, Fly, any per-second provider). This rule decides
//   how many: up at once when more is needed, down only after need has stayed lower for a while,
//   never below what running work holds, never above the burst maximum or the money ceiling.
//
// Demand is counted in seats: whatever one unit of work occupies (a conversation, a request, a
// sandbox). `seatsPerReplica` says how many one replica carries; `targetFill` leaves headroom.
// Work of users in the slow lane (slow-lane.mjs) counts only against seats that are already paid
// for: it never makes the pool buy burst capacity unless the policy says so.

const isCount = value => Number.isSafeInteger(value) && value >= 0;
const isPositive = value => typeof value === 'number' && Number.isFinite(value) && value > 0;
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Checks a policy and fills its defaults. Throws a TypeError naming the first bad field. */
export function autoscalePolicy(input = {}) {
  const policy = {
    seatsPerReplica: input.seatsPerReplica,
    targetFill: input.targetFill ?? 0.7,
    baseline: input.baseline ?? 0,
    burstMin: input.burstMin ?? 0,
    burstMax: input.burstMax,
    scaleDownAfterS: input.scaleDownAfterS ?? 300,
    burstUsdPerHour: input.burstUsdPerHour ?? null,
    maxBurstUsdPerHour: input.maxBurstUsdPerHour ?? null,
    burstForSlowLane: input.burstForSlowLane ?? false,
    warmWindows: input.warmWindows ?? [],
  };
  const known = new Set(Object.keys(policy));
  for (const key of Object.keys(input)) if (!known.has(key)) throw new TypeError(`Unknown autoscale field: ${key}.`);
  if (!isPositive(policy.seatsPerReplica)) throw new TypeError('seatsPerReplica must be a positive number.');
  if (!(policy.targetFill > 0 && policy.targetFill <= 1)) throw new TypeError('targetFill must be above 0 and at most 1.');
  for (const key of ['baseline', 'burstMin', 'burstMax', 'scaleDownAfterS']) {
    if (!isCount(policy[key])) throw new TypeError(`${key} must be a whole number of at least 0.`);
  }
  if (policy.burstMin > policy.burstMax) throw new TypeError('burstMin cannot be above burstMax.');
  if ((policy.maxBurstUsdPerHour === null) !== (policy.burstUsdPerHour === null)) {
    throw new TypeError('A money ceiling needs both burstUsdPerHour and maxBurstUsdPerHour.');
  }
  if (policy.burstUsdPerHour !== null && !(isPositive(policy.burstUsdPerHour) && policy.maxBurstUsdPerHour >= 0)) {
    throw new TypeError('burstUsdPerHour must be positive and maxBurstUsdPerHour at least 0.');
  }
  if (typeof policy.burstForSlowLane !== 'boolean') throw new TypeError('burstForSlowLane must be true or false.');
  if (!Array.isArray(policy.warmWindows)) throw new TypeError('warmWindows must be a list.');
  policy.warmWindows = policy.warmWindows.map((window, index) => {
    const { from, to, burstMin, timeZone = 'UTC' } = window ?? {};
    if (!HHMM.test(from ?? '') || !HHMM.test(to ?? '')) throw new TypeError(`warmWindows[${index}] needs from and to as HH:MM.`);
    if (!isCount(burstMin) || burstMin > policy.burstMax) throw new TypeError(`warmWindows[${index}].burstMin must be 0..burstMax.`);
    try { new Intl.DateTimeFormat('en-GB', { timeZone }); } catch { throw new TypeError(`warmWindows[${index}].timeZone is unknown.`); }
    return { from, to, burstMin, timeZone };
  });
  return Object.freeze(policy);
}

function minutesIn(timeZone, nowMs) {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(nowMs));
  const get = type => Number(parts.find(part => part.type === type)?.value ?? 0);
  return get('hour') * 60 + get('minute');
}

/** The burst floor that warm windows ask for at `nowMs` (the highest of the windows that are open). */
export function warmFloor(policy, nowMs) {
  let floor = policy.burstMin;
  for (const window of policy.warmWindows) {
    const now = minutesIn(window.timeZone, nowMs);
    const [fh, fm] = window.from.split(':').map(Number);
    const [th, tm] = window.to.split(':').map(Number);
    const from = fh * 60 + fm, to = th * 60 + tm;
    const open = from <= to ? now >= from && now < to : now >= from || now < to;
    if (open) floor = Math.max(floor, window.burstMin);
  }
  return floor;
}

/**
 * Decides how many burst replicas the pool should have now.
 *
 * observation: { demand, queued = 0, slowDemand = 0, slowQueued = 0,
 *                baselineReady = policy.baseline, burstReady = 0, burstStarting = 0 }
 *   demand / queued: seats in use and seats waiting, from users in the normal lane;
 *   slowDemand / slowQueued: the same for users in the slow lane.
 * state: what the previous call returned (or {}).
 * Returns { burst, change, reason, floors, state }. `burst` is the number of burst replicas to have.
 */
export function decide(policyInput, observation, state = {}, nowMs) {
  const policy = policyInput?.seatsPerReplica !== undefined && Object.isFrozen(policyInput) ? policyInput : autoscalePolicy(policyInput);
  if (!Number.isFinite(nowMs)) throw new TypeError('decide needs the current time in milliseconds.');
  const o = { queued: 0, slowDemand: 0, slowQueued: 0, baselineReady: policy.baseline, burstReady: 0, burstStarting: 0, autoDrain: true, ...observation };
  for (const key of ['demand', 'queued', 'slowDemand', 'slowQueued', 'baselineReady', 'burstReady', 'burstStarting']) {
    if (!(typeof o[key] === 'number' && Number.isFinite(o[key]) && o[key] >= 0)) throw new TypeError(`observation.${key} must be a number of at least 0.`);
  }
  const seats = policy.seatsPerReplica;
  const current = o.burstReady + o.burstStarting;
  const baselineSeats = o.baselineReady * seats;
  // Seats the normal lane needs, planned at the target fill.
  const normal = o.demand + o.queued;
  const slow = o.slowDemand + o.slowQueued;
  const planned = (policy.burstForSlowLane ? normal + slow : normal) / policy.targetFill;
  const wanted = Math.max(0, Math.ceil((planned - baselineSeats) / seats - 1e-9));
  // Work already running on burst replicas must keep its seats (no one is cut off mid-conversation).
  const holding = Math.max(0, Math.ceil((o.demand + o.slowDemand - baselineSeats) / seats - 1e-9));
  const warm = warmFloor(policy, nowMs);
  const moneyCap = policy.burstUsdPerHour === null ? Infinity : Math.floor(policy.maxBurstUsdPerHour / policy.burstUsdPerHour + 1e-9);
  const ceiling = Math.min(policy.burstMax, moneyCap);
  let target = Math.min(Math.max(wanted, warm), ceiling);
  target = Math.max(target, Math.min(holding, policy.burstMax));
  let reason = target > wanted ? (target === warm ? 'warm-window' : 'holding-running-work') : 'demand';
  if (wanted > ceiling) reason = moneyCap < policy.burstMax ? 'money-ceiling' : 'burst-max';
  // Never block: when work is waiting and nothing at all is running, one replica runs regardless of
  // the money ceiling or the slow-lane rule, so every request completes (slowly, if need be).
  if (normal + slow > 0 && o.baselineReady === 0 && target === 0 && policy.burstMax > 0) {
    target = 1;
    reason = 'never-block';
  }
  const next = { belowSince: null, lastTarget: target };
  if (target < current) {
    // Already asked for this size or lower:
    // - On an auto-draining backend (Modal, which keeps idle containers for its own scaledown_window),
    //   do not keep calling scaleTo(target) every tick.
    // - On an actively managed backend (RunPod, Fly, SSH+Docker), the scale-down wait already passed,
    //   so keep returning change = target - current until excess replicas (e.g. a pod that was still
    //   booting or a stop that failed transiently) are actually stopped.
    if (Number.isFinite(state.lastTarget) && state.lastTarget <= target && state.belowSince == null) {
      if (o.autoDrain) {
        return { burst: target, change: 0, reason: 'draining', floors: { wanted, holding, warm, ceiling }, state: { belowSince: null, lastTarget: target } };
      }
      return { burst: target, change: target - current, reason, floors: { wanted, holding, warm, ceiling }, state: next };
    }
    // Scale down only after need stayed lower for scaleDownAfterS.
    const since = state.belowSince ?? nowMs;
    if (nowMs - since < policy.scaleDownAfterS * 1000) {
      return { burst: current, change: 0, reason: 'waiting-to-scale-down', floors: { wanted, holding, warm, ceiling }, state: { belowSince: since, lastTarget: current } };
    }
    next.belowSince = null;
  }
  return { burst: target, change: target - current, reason, floors: { wanted, holding, warm, ceiling }, state: next };
}
