// The ladder advisor: how many fixed (baseline) machines a pool should pay for, from real load.
//
// Every workload starts on per-second capacity. Once its load has a floor, a monthly server or a
// committed instance carries that floor more cheaply, and per-second capacity takes the peaks.
// The advisor tries every number of fixed machines against the measured need of every hour and
// picks the cheapest mix. It is pure: the caller passes the hourly history and the prices.
//
// - adviseBaseline: the cheapest number of fixed machines for one window of hourly need.
// - ladderStep: turns a series of daily advices into a move (add, release or hold) with patience,
//   so one busy week never buys a machine and one quiet week never sells one.
// - commitCount: how many machines are safe to commit for a year (never more than the advice was
//   on any day of the window).

const HOURS_PER_MONTH = 730;
const isCount = value => Number.isSafeInteger(value) && value >= 0;
const isMoney = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;

/**
 * hourlyNeed: replicas needed in each hour of the window (from seats used / seats per replica / fill).
 * prices: { fixedMonthlyUsd, burstHourlyUsd, setupUsd = 0, setupMonths = 1 }
 *   setupUsd (a one-time fee per new fixed machine) is spread over setupMonths.
 * current: fixed machines we have now (their setup is already paid).
 * Returns { best, current, costs: [{ fixed, usdPerMonth }], savingPerMonth, need: { p0, p50, p90, max } }.
 */
export function adviseBaseline({ hourlyNeed, prices, current = 0, minHours = 24 * 14 }) {
  if (!Array.isArray(hourlyNeed) || hourlyNeed.some(n => !(typeof n === 'number' && Number.isFinite(n) && n >= 0))) {
    throw new TypeError('hourlyNeed must be a list of numbers of at least 0.');
  }
  const { fixedMonthlyUsd, burstHourlyUsd, setupUsd = 0, setupMonths = 1 } = prices ?? {};
  if (![fixedMonthlyUsd, burstHourlyUsd, setupUsd].every(isMoney) || !(setupMonths > 0)) {
    throw new TypeError('prices need fixedMonthlyUsd, burstHourlyUsd (and optional setupUsd, setupMonths > 0).');
  }
  if (!isCount(current)) throw new TypeError('current must be a whole number of at least 0.');
  if (hourlyNeed.length < minHours) {
    return { best: current, current, enoughHistory: false, hours: hourlyNeed.length, costs: [], savingPerMonth: 0, need: null };
  }
  const hours = hourlyNeed.length;
  const scale = HOURS_PER_MONTH / hours; // window cost to a 730-hour month
  const top = Math.ceil(Math.max(0, ...hourlyNeed));
  const costs = [];
  for (let fixed = 0; fixed <= Math.max(top, current); fixed++) {
    let burstHours = 0;
    for (const need of hourlyNeed) burstHours += Math.max(0, need - fixed);
    const newMachines = Math.max(0, fixed - current);
    const usdPerMonth = fixed * fixedMonthlyUsd + burstHours * burstHourlyUsd * scale + newMachines * setupUsd / setupMonths;
    costs.push({ fixed, usdPerMonth: Math.round(usdPerMonth * 100) / 100 });
  }
  // Cheapest; on a tie, fewer fixed machines (less to sell back).
  const best = costs.reduce((a, b) => (b.usdPerMonth < a.usdPerMonth - 0.005 ? b : a)).fixed;
  const sorted = [...hourlyNeed].sort((a, b) => a - b);
  const at = q => sorted[Math.min(sorted.length - 1, Math.floor(q * (sorted.length - 1)))];
  const costOf = fixed => costs.find(c => c.fixed === fixed)?.usdPerMonth ?? Infinity;
  return {
    best, current, enoughHistory: true, hours, costs,
    savingPerMonth: Math.round((costOf(current) - costOf(best)) * 100) / 100,
    need: { p0: at(0), p50: at(0.5), p90: at(0.9), max: sorted.at(-1) },
  };
}

/**
 * dailyBest: the advisor's `best` for each day, oldest first (each computed over its own window).
 * Adds a machine only when every one of the last `upDays` advices was above `current`, and releases
 * one only when every one of the last `downDays` advices was below it. Moves one machine at a time.
 */
export function ladderStep({ dailyBest, current, upDays = 14, downDays = 30 }) {
  if (!Array.isArray(dailyBest) || dailyBest.some(n => !isCount(n))) throw new TypeError('dailyBest must be a list of whole numbers.');
  if (!isCount(current)) throw new TypeError('current must be a whole number of at least 0.');
  const recent = days => (dailyBest.length >= days ? dailyBest.slice(-days) : null);
  const up = recent(upDays);
  if (up && up.every(n => n > current)) return { move: 'add', to: current + 1, reason: `advised above ${current} on each of the last ${upDays} days` };
  const down = recent(downDays);
  if (current > 0 && down && down.every(n => n < current)) return { move: 'release', to: current - 1, reason: `advised below ${current} on each of the last ${downDays} days; do not renew one machine` };
  return { move: 'hold', to: current, reason: 'not enough steady evidence to move' };
}

/** Machines safe to commit for a long term: the lowest daily advice of the window (default 90 days). */
export function commitCount({ dailyBest, days = 90 }) {
  if (!Array.isArray(dailyBest) || dailyBest.some(n => !isCount(n))) throw new TypeError('dailyBest must be a list of whole numbers.');
  if (dailyBest.length < days) return 0;
  return Math.min(...dailyBest.slice(-days));
}

/** Hourly need in replicas from seats used each hour. */
export function needFromSeats(seatsPerHour, { seatsPerReplica, targetFill = 0.7 }) {
  if (!(seatsPerReplica > 0) || !(targetFill > 0 && targetFill <= 1)) throw new TypeError('seatsPerReplica > 0 and 0 < targetFill <= 1.');
  return seatsPerHour.map(seats => seats / (seatsPerReplica * targetFill));
}
