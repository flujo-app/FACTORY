// Pool backend: a self-hosted model on RunPod, scaled one GPU pod at a time. Each replica is its own
// one-pod RunPodSelfHostedModel (src/selfhost/runpod.mjs) with its own journal directory, key and
// address, so starting or stopping one never touches the others. The caller's front door routes
// requests to the ready replicas (`endpoints()`), so workers keep one stable address while pods come
// and go.
//
// - scaleTo(n) leaves n replicas running (some still starting): it starts more (a stopped pod again,
//   else a new one, lowest slot first) or stops the extra ones (outdated ones first, then the highest
//   slot). Starting runs in the background (a cold pod takes minutes); `observe()` shows it as `starting`.
// - A pod that stopped itself when idle (the profile's scale-down time) is seen as `stopped`.
// - Stopped replicas beyond `keepStopped` are retired (pod and disk deleted), so idle disks cost little.
// - A replica whose outcome is uncertain (`unknown`) is retired before it is used again, which is the
//   model's own reconcile path; nothing uncertain is ever repeated.
// - A replica that failed to start waits `retryAfterMs` before the next try.
// - `deploy` may be a function: it is asked for the options at every new start, so a caller can change
//   the GPU places to try (for example skip community pods after one failed) without a new backend.
// - `retireStopped(filter)` retires stopped replicas the caller no longer wants restarted (their pod
//   would come back on the same machine), for example one whose community machine proved unreliable.
// - Outdated replicas: a pod keeps the vLLM command it was made with. Each replica's launch is compared
//   with what a new deploy would run (`model.launchDrift`, at most every `checkEveryMs`, and at once
//   when the profile or its settings change). A stopped outdated replica is retired, never restarted.
//   A ready outdated replica is replaced one at a time: a fresh pod starts in a free slot beside it;
//   once that one is ready, the old one leaves the front door (`endpoints()`), its requests get
//   `drainMs` to finish, then it is retired. The ready count never drops; if the fresh pod cannot
//   start (no GPU, the account's GPU limit), the old one keeps serving and the next try waits
//   `retryAfterMs`. This runs inside observe(), scaleTo() and tidy(), so a caller's control loop needs
//   no change; `replaceOutdated: false` switches it off.

import { summarize } from '../pool.mjs';

const STATE = { ready: 'ready', deploying: 'starting', unverified: 'starting', prepared: 'starting', retiring: 'starting',
  stopped: 'stopped', retired: 'stopped', off: 'stopped', unknown: 'failed' };

/**
 * options: { models: [RunPodSelfHostedModel, ...] (index order is start order),
 *            deploy: options passed to model.deploy() for a new pod ({ profile, overrides, gpus, cloud, volumeGb, ... }),
 *                    or a function returning them (called at each start),
 *            keepStopped = 1, retryAfterMs = 120000, clock = Date.now, onEvent = (event) => {},
 *            replaceOutdated = true, checkEveryMs = 600000, drainMs = 120000 }
 */
export function runpodModelsBackend(options) {
  const models = options?.models;
  if (!Array.isArray(models) || !models.length || models.length > 8) throw new TypeError('models must list 1 to 8 RunPod self-hosted models.');
  const fixedDeploy = typeof options.deploy === 'function' ? null : { ...(options.deploy ?? {}) };
  const deployOptions = () => (fixedDeploy ?? { ...(options.deploy() ?? {}) });
  const keepStopped = options.keepStopped ?? 1;
  if (!Number.isSafeInteger(keepStopped) || keepStopped < 0) throw new TypeError('keepStopped must be a whole number of at least 0.');
  const retryAfterMs = options.retryAfterMs ?? 120_000;
  const clock = options.clock ?? Date.now;
  const onEvent = options.onEvent ?? (() => {});
  const replaceOutdated = options.replaceOutdated ?? true;
  const checkEveryMs = options.checkEveryMs ?? 600_000;
  const drainMs = options.drainMs ?? 120_000;
  for (const [name, value] of [['checkEveryMs', checkEveryMs], ['drainMs', drainMs], ['retryAfterMs', retryAfterMs]]) {
    if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`${name} must be a whole number of milliseconds.`);
  }
  const pending = new Map(); // index -> promise of a running start, stop or retire
  const pendingKind = new Map();
  const failedAt = new Map(); // index -> when its last start failed
  let accountBackoffUntil = 0; // provider-wide refusal (no GPU free, account limit, balance, auth)
  const lastError = new Map();
  const outdated = new Map(); // index -> what differs, in plain words
  const checked = new Map(); // index -> { at, wanted } of its last launch check
  const checkError = new Map();
  let rolling = null; // { old, fresh, phase: 'starting' | 'draining', reason, until }
  let rollFailedAt = null;
  let checking = null;

  const ACCOUNT_REFUSAL = /no .+ gpu is free|account limit|balance is too low|refused the api key/i;
  const id = index => `r${index + 1}`;
  const phaseOf = (model, index) => (pendingKind.get(index) === 'start' || model.busy ? 'deploying' : model.status().phase ?? 'off');
  const isReady = index => !pending.has(index) && !models[index].busy && models[index].status().phase === 'ready';
  const leaving = index => rolling?.phase === 'draining' && rolling.old === index;
  const inBackoff = index => failedAt.has(index) && clock() - failedAt.get(index) < retryAfterMs;
  const inAccountBackoff = () => clock() < accountBackoffUntil;
  const replica = (model, index) => {
    const status = model.status();
    const phase = phaseOf(model, index);
    return { id: id(index), state: STATE[phase] ?? 'failed', where: status.gpu ?? null, placement: status.placement ?? null, phase,
      ...(lastError.has(index) ? { lastError: lastError.get(index) } : {}),
      ...(outdated.has(index) ? { outdated: outdated.get(index) } : {}),
      ...(checkError.has(index) ? { checkError: checkError.get(index) } : {}),
      ...(rolling?.fresh === index ? { replacing: id(rolling.old) } : {}),
      ...(leaving(index) ? { leaving: true } : {}) };
  };
  const say = (index, kind, message, extra = {}) => onEvent({ replica: id(index), kind, ok: true, message, ...extra });

  function track(index, kind, work, { reason } = {}) {
    const promise = (async () => {
      try {
        await work();
        lastError.delete(index);
        failedAt.delete(index);
        if (kind === 'start') accountBackoffUntil = 0;
        if (kind === 'start' || kind === 'retire') { outdated.delete(index); checked.delete(index); checkError.delete(index); }
        onEvent({ replica: id(index), kind, ok: true, ...(reason ? { reason } : {}) });
        return true;
      } catch (error) {
        const message = String(error?.message ?? error).slice(0, 300);
        lastError.set(index, message);
        if (kind === 'start') {
          failedAt.set(index, clock());
          if (ACCOUNT_REFUSAL.test(message)) accountBackoffUntil = clock() + retryAfterMs;
        }
        onEvent({ replica: id(index), kind, ok: false, error: message, ...(reason ? { reason } : {}) });
        return false;
      } finally { pending.delete(index); pendingKind.delete(index); }
    })();
    pending.set(index, promise);
    pendingKind.set(index, kind);
    return promise;
  }

  // A start in this slot: a stopped current pod again, else (after retiring what is there) a new one.
  function start(index, reason) {
    const phase = models[index].status().phase ?? 'off';
    const old = outdated.get(index);
    if (phase === 'stopped' && old) say(index, 'outdated', `${id(index)} was stopped with an outdated launch (${old}); it is retired and a fresh pod starts instead.`);
    return track(index, 'start', async () => {
      if (['unknown', 'unverified'].includes(phase) || (phase === 'stopped' && old)) await models[index].retire();
      await models[index].deploy(deployOptions());
    }, { reason });
  }

  // Compare each ready or stopped replica's launch with what a new deploy would run (cached; never during a change).
  async function check() {
    if (!replaceOutdated) return;
    if (checking) return checking;
    checking = (async () => {
      let wanted;
      try {
        const o = deployOptions();
        wanted = JSON.stringify({ profile: o.profile ?? 'nemotron', overrides: o.overrides ?? {} });
      } catch { return; }
      for (const [index, model] of models.entries()) {
        if (typeof model.launchDrift !== 'function' || pending.has(index) || model.busy) continue;
        if (!['ready', 'stopped'].includes(model.status().phase)) continue;
        const last = checked.get(index);
        if (last && last.wanted === wanted && clock() - last.at < checkEveryMs) continue;
        try {
          const { profile, overrides } = JSON.parse(wanted);
          const drift = await model.launchDrift({ profile, overrides });
          checkError.delete(index);
          if (drift && !outdated.has(index)) say(index, 'outdated', `${id(index)} runs an outdated launch: ${drift}.`);
          if (drift) outdated.set(index, String(drift).slice(0, 300)); else outdated.delete(index);
        } catch (error) { checkError.set(index, String(error?.message ?? error).slice(0, 300)); }
        checked.set(index, { at: clock(), wanted });
      }
    })();
    try { await checking; } finally { checking = null; }
  }

  // Free slots for a new pod, best first: a stopped pod that is still current, then empty or broken slots.
  function freeSlots(exclude = new Set()) {
    const free = [];
    for (const [index, model] of models.entries()) {
      if (exclude.has(index) || pending.has(index) || model.busy) continue;
      const phase = model.status().phase ?? 'off';
      if (phase === 'ready' || phase === 'deploying' || phase === 'retiring') continue;
      free.push({ index, rank: phase === 'stopped' && !outdated.has(index) ? 0 : 1 });
    }
    return free.sort((a, b) => a.rank - b.rank || a.index - b.index).map(slot => slot.index);
  }

  // One step of the rolling replacement of an outdated ready replica.
  function roll() {
    if (rolling?.phase === 'starting') {
      if (pending.has(rolling.fresh)) return;
      if (isReady(rolling.fresh) && isReady(rolling.old)) {
        rolling = { ...rolling, phase: 'draining', until: clock() + drainMs };
        say(rolling.fresh, 'replaced', `${id(rolling.fresh)} is ready and takes over from ${id(rolling.old)} (${rolling.reason}); ${id(rolling.old)} gets no new requests and is retired in ${Math.round(drainMs / 1000)} s.`, { old: id(rolling.old) });
      } else {
        if (!isReady(rolling.fresh)) {
          rollFailedAt = clock();
          say(rolling.old, 'kept', `The new pod for ${id(rolling.old)} did not start; ${id(rolling.old)} keeps serving and the replacement is tried again later.`);
        }
        rolling = null;
        return;
      }
    }
    if (rolling?.phase === 'draining') {
      const { old, fresh } = rolling;
      if (!isReady(old)) { rolling = null; return; }
      if (!isReady(fresh)) { rolling = null; return; } // the new pod went away: the old one serves on
      if (clock() < rolling.until) return;
      rolling = null;
      track(old, 'retire', () => models[old].retire(), { reason: 'outdated' });
      return;
    }
    if (rolling || !replaceOutdated || [...pendingKind.values()].includes('start')) return;
    if (rollFailedAt !== null && clock() - rollFailedAt < retryAfterMs) return;
    const old = models.findIndex((_, index) => isReady(index) && outdated.has(index));
    if (old < 0) return;
    const fresh = freeSlots(new Set([old])).find(index => !inBackoff(index));
    if (fresh === undefined) return; // every slot in use: tried again when one frees up
    rolling = { old, fresh, phase: 'starting', reason: outdated.get(old) };
    say(fresh, 'replacing', `${id(old)} runs an outdated launch (${rolling.reason}); ${id(fresh)} starts beside it and takes over once ready.`, { old: id(old) });
    start(fresh, 'outdated').then(() => roll());
  }

  /** Every replica's state, with `outdated` (what differs) on outdated ones. Ready replicas are asked whether their pod still runs. */
  async function observe() {
    for (const [index, model] of models.entries()) {
      if (pending.has(index) || model.busy || model.status().phase !== 'ready') continue;
      try { await model.refresh(); } catch (error) { lastError.set(index, String(error?.message ?? error).slice(0, 300)); }
    }
    await check();
    roll();
    return { ...summarize(models.map(replica)), outdated: outdated.size };
  }

  /** n replicas running afterwards (some still starting). Returns at once; starts continue in the background. */
  async function scaleTo(n) {
    if (!Number.isSafeInteger(n) || n < 0 || n > models.length) throw new TypeError(`n must be 0..${models.length}.`);
    await check();
    roll();
    const started = [], stopped = [];
    // Running: ready or starting. A pod starting to replace an outdated one and a pod leaving after one stand for one slot.
    const running = new Set();
    for (const [index] of models.entries()) if (isReady(index) || pendingKind.get(index) === 'start') running.add(index);
    if (rolling?.phase === 'starting') running.delete(rolling.fresh);
    if (rolling?.phase === 'draining') running.delete(rolling.old);
    if (running.size < n && !inAccountBackoff()) {
      let need = n - running.size;
      for (const index of freeSlots(new Set(rolling ? [rolling.old, rolling.fresh] : []))) {
        if (need <= 0) break;
        if (inBackoff(index)) continue; // skip a broken slot without starving healthy free slots
        need -= 1;
        started.push(id(index));
        start(index);
      }
    } else if (running.size > n) {
      // Fewer are wanted: a pod already leaving goes now. The pod being replaced is stopped last; stopping it
      // ends the replacement (its new pod, once started, is one more running pod and goes at the next step).
      if (rolling?.phase === 'draining') {
        const { old } = rolling;
        rolling = null;
        track(old, 'retire', () => models[old].retire(), { reason: 'outdated' });
      }
      const old = rolling?.old;
      const victims = [...running].filter(isReady)
        .sort((a, b) => Number(a === old) - Number(b === old) || Number(outdated.has(b)) - Number(outdated.has(a)) || b - a)
        .slice(0, running.size - n);
      if (victims.includes(old)) rolling = null;
      for (const index of victims) { stopped.push(id(index)); track(index, 'stop', () => models[index].stop()); }
    }
    // A pod left unverified (a start that did not finish) is stopped; an uncertain pod (e.g. failed
    // verification while its GPU is still running) is retired so paid GPUs are never leaked.
    for (const [index, model] of models.entries()) {
      if (pending.has(index) || model.busy) continue;
      const phase = model.status().phase;
      if (phase === 'unverified') {
        stopped.push(id(index));
        track(index, 'stop', () => model.stop());
      } else if (phase === 'unknown') {
        stopped.push(id(index));
        track(index, 'retire', () => model.retire(), { reason: 'unknown' });
      }
    }
    await tidy({ checked: true });
    return { ready: models.filter((_, index) => isReady(index) && !leaving(index)).length, started, stopped };
  }

  /** Retire uncertain or outdated stopped replicas and those beyond keepStopped; move an outdated ready replica along. */
  async function tidy({ checked: done = false } = {}) {
    if (!done) { await check(); roll(); }
    let kept = 0;
    for (const [index, model] of models.entries()) {
      if (pending.has(index) || model.busy) continue;
      const phase = model.status().phase;
      if (phase === 'unknown') {
        track(index, 'retire', () => model.retire(), { reason: 'unknown' });
        continue;
      }
      if (phase !== 'stopped') continue;
      if (outdated.has(index)) {
        say(index, 'outdated', `${id(index)} is stopped with an outdated launch (${outdated.get(index)}); it is retired instead of being started again.`);
        track(index, 'retire', () => model.retire(), { reason: 'outdated' });
        continue;
      }
      if (kept < keepStopped) { kept += 1; continue; }
      track(index, 'retire', () => model.retire());
    }
  }

  /** Retire the stopped replicas for which filter(status) is true. Returns their ids; retiring continues in the background. */
  function retireStopped(filter) {
    const retired = [];
    for (const [index, model] of models.entries()) {
      if (pending.has(index) || model.busy) continue;
      const status = model.status();
      if (status.phase !== 'stopped' || !filter(status)) continue;
      retired.push(id(index));
      track(index, 'retire', () => model.retire());
    }
    return retired;
  }

  /** Delete every pod and disk of every replica. */
  async function retire() {
    await Promise.allSettled([...pending.values()]);
    rolling = null;
    const removed = [];
    for (const [index, model] of models.entries()) {
      const phase = model.status().phase;
      if (!phase || phase === 'off' || phase === 'retired') continue;
      await model.retire();
      removed.push(id(index));
    }
    return { removed };
  }

  /** The ready replicas' addresses and keys, for the caller's front door (backend only: keys are secrets). A replica on its way out is left out. */
  async function endpoints() {
    const ready = [];
    for (const [index, model] of models.entries()) {
      if (model.busy || model.status().phase !== 'ready' || leaving(index)) continue;
      try {
        const provider = model.endpoint();
        ready.push({ id: id(index), baseUrl: provider.baseUrls[0], key: await model.key(), gpu: provider.gpu ?? null,
          placement: model.status().placement ?? null, usdPerHour: provider.usdPerHourPerReplica ?? null,
          inputModalities: provider.inputModalities ?? null });
      } catch { /* not verified yet */ }
    }
    return ready;
  }

  /**
   * What every ready replica reads (["text"] or ["text", "image"]), for the model description workers get;
   * null when no replica is ready or one does not say. While pods are being replaced it is what all of them read.
   */
  async function inputModalities() {
    const lists = (await endpoints()).map(target => target.inputModalities);
    if (!lists.length || lists.some(list => !Array.isArray(list))) return null;
    return lists.reduce((common, list) => common.filter(kind => list.includes(kind)));
  }

  /** Wait for every background start, stop or retire (tests, shutdown). */
  const settle = async () => { while (pending.size) await Promise.allSettled([...pending.values()]); };

  return { observe, scaleTo, retire, retireStopped, tidy, endpoints, inputModalities, settle };
}
