// A pool: replicas of one image on one backend, scaled to a number. Every backend answers the same
// three calls, so the autoscaler and the ladder never know where a replica runs:
//
//   observe()   -> { ready, starting, stopped, failed, replicas: [{ id, state, where }] }
//   scaleTo(n)  -> { ready, started: [ids], stopped: [ids] }   (n replicas running afterwards)
//   retire()    -> { removed: [ids] }                          (nothing of this pool is left)
//
// A backend touches only what carries the pool's own label, so two pools (or anything else) on the
// same account never interfere. Replicas that are stopped are kept for a fast restart up to
// `keepStopped`; beyond that they are removed.

import { decide } from './autoscale.mjs';

export const REPLICA_STATES = Object.freeze(['ready', 'starting', 'stopped', 'failed']);
export const POOL_NAME = /^[a-z][a-z0-9-]{2,40}$/;

export function checkPoolName(name) {
  if (typeof name !== 'string' || !POOL_NAME.test(name)) throw new TypeError('A pool name is 3-41 lowercase letters, digits or dashes, starting with a letter.');
  return name;
}

/** Counts a backend's replica list into the observation shape. */
export function summarize(replicas) {
  const counts = { ready: 0, starting: 0, stopped: 0, failed: 0 };
  for (const replica of replicas) {
    if (!REPLICA_STATES.includes(replica.state)) throw new Error(`Backend reported an unknown state: ${replica.state}`);
    counts[replica.state] += 1;
  }
  return { ...counts, replicas };
}

/**
 * One autoscaling step for a pool with a burst backend (and optionally a baseline backend whose
 * size the ladder decides). `demand` comes from the caller (its queue, its sessions, its lane).
 * Returns the decision and what the backend did; keep `state` for the next step.
 */
export async function reconcile({ burst, baseline = null, policy, demand, state = {}, now = Date.now() }) {
  const seen = await burst.observe();
  const base = baseline ? await baseline.observe() : null;
  // An on-demand backend (Modal) keeps `warmFloor` replicas running for us. Those still starting are not in its live
  // count yet; without them, a floor whose demand went away during a cold start would never be lowered again.
  const onDemand = Boolean(burst.servesOnDemand);
  const promised = onDemand && Number.isFinite(seen.warmFloor) ? Math.max(0, seen.warmFloor - seen.ready - seen.starting) : 0;
  const decision = decide(policy, {
    ...demand,
    baselineReady: base ? base.ready : (policy.baseline ?? 0),
    burstReady: seen.ready,
    burstStarting: seen.starting + promised,
    autoDrain: onDemand,
  }, state, now);
  let applied = null;
  // `warmFloor: null` means nobody knows what an earlier process left behind: set it once.
  const unknownFloor = onDemand && seen.warmFloor === null && decision.reason !== 'waiting-to-scale-down';
  if (decision.change !== 0 || unknownFloor) applied = await burst.scaleTo(decision.burst);
  return { decision, applied, observed: { burst: seen, baseline: base }, state: decision.state };
}
