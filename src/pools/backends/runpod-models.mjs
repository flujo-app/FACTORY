// Pool backend: a self-hosted model on RunPod, scaled one GPU pod at a time. Each replica is its own
// one-pod RunPodSelfHostedModel (src/selfhost/runpod.mjs) with its own journal directory, key and
// address, so starting or stopping one never touches the others. The caller's front door routes
// requests to the ready replicas (`endpoints()`), so workers keep one stable address while pods come
// and go.
//
// - scaleTo(n) starts the first n replicas (a stopped pod again, else a new one) and stops the rest.
//   Starting runs in the background (a cold pod takes minutes); `observe()` shows it as `starting`.
// - A pod that stopped itself when idle (the profile's scale-down time) is seen as `stopped`.
// - Stopped replicas beyond `keepStopped` are retired (pod and disk deleted), so idle disks cost little.
// - A replica whose outcome is uncertain (`unknown`) is retired before it is used again, which is the
//   model's own reconcile path; nothing uncertain is ever repeated.
// - A replica that failed to start waits `retryAfterMs` before the next try.
// - `deploy` may be a function: it is asked for the options at every new start, so a caller can change
//   the GPU places to try (for example skip community pods after one failed) without a new backend.
// - `retireStopped(filter)` retires stopped replicas the caller no longer wants restarted (their pod
//   would come back on the same machine), for example one whose community machine proved unreliable.

import { summarize } from '../pool.mjs';

const STATE = { ready: 'ready', deploying: 'starting', unverified: 'starting', prepared: 'starting', retiring: 'starting',
  stopped: 'stopped', retired: 'stopped', off: 'stopped', unknown: 'failed' };

/**
 * options: { models: [RunPodSelfHostedModel, ...] (index order is start order),
 *            deploy: options passed to model.deploy() for a new pod ({ profile, overrides, gpus, cloud, volumeGb, ... }),
 *                    or a function returning them (called at each start),
 *            keepStopped = 1, retryAfterMs = 120000, clock = Date.now, onEvent = (event) => {} }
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
  const pending = new Map(); // index -> promise of a running start or stop
  const failedAt = new Map(); // index -> when its last start failed
  const lastError = new Map();

  const phaseOf = model => (model.busy ? 'deploying' : model.status().phase ?? 'off');
  const replica = (model, index) => {
    const status = model.status();
    const phase = phaseOf(model);
    return { id: `r${index + 1}`, state: STATE[phase] ?? 'failed', where: status.gpu ?? null, placement: status.placement ?? null, phase,
      ...(lastError.has(index) ? { lastError: lastError.get(index) } : {}) };
  };

  function track(index, kind, work) {
    const promise = (async () => {
      try {
        await work();
        lastError.delete(index);
        failedAt.delete(index);
        onEvent({ replica: `r${index + 1}`, kind, ok: true });
      } catch (error) {
        const message = String(error?.message ?? error).slice(0, 300);
        lastError.set(index, message);
        if (kind === 'start') failedAt.set(index, clock());
        onEvent({ replica: `r${index + 1}`, kind, ok: false, error: message });
      } finally { pending.delete(index); }
    })();
    pending.set(index, promise);
    return promise;
  }

  /** Every replica's state. Ready replicas are asked whether their pod still runs (an idle pod stops itself). */
  async function observe() {
    for (const [index, model] of models.entries()) {
      if (pending.has(index) || model.busy || model.status().phase !== 'ready') continue;
      try { await model.refresh(); } catch (error) { lastError.set(index, String(error?.message ?? error).slice(0, 300)); }
    }
    return summarize(models.map(replica));
  }

  /** n replicas running afterwards (some still starting). Returns at once; starts continue in the background. */
  async function scaleTo(n) {
    if (!Number.isSafeInteger(n) || n < 0 || n > models.length) throw new TypeError(`n must be 0..${models.length}.`);
    const started = [], stopped = [];
    for (const [index, model] of models.entries()) {
      if (pending.has(index) || model.busy) continue;
      const phase = model.status().phase ?? 'off';
      if (index < n) {
        if (phase === 'ready') continue;
        if (failedAt.has(index) && clock() - failedAt.get(index) < retryAfterMs) continue;
        started.push(`r${index + 1}`);
        track(index, 'start', async () => {
          if (phase === 'unknown' || phase === 'unverified') await model.retire();
          await model.deploy(deployOptions());
        });
      } else if (['ready', 'unverified'].includes(phase)) {
        stopped.push(`r${index + 1}`);
        track(index, 'stop', () => model.stop());
      }
    }
    await tidy();
    return { ready: models.filter(model => !model.busy && model.status().phase === 'ready').length, started, stopped };
  }

  /** Retire stopped replicas beyond keepStopped and reconcile uncertain ones that are not wanted. */
  async function tidy() {
    let kept = 0;
    for (const [index, model] of models.entries()) {
      if (pending.has(index) || model.busy) continue;
      const phase = model.status().phase;
      if (phase === 'stopped') {
        if (kept < keepStopped) { kept += 1; continue; }
        track(index, 'retire', () => model.retire());
      }
    }
  }

  /** Retire the stopped replicas for which filter(status) is true. Returns their ids; retiring continues in the background. */
  function retireStopped(filter) {
    const retired = [];
    for (const [index, model] of models.entries()) {
      if (pending.has(index) || model.busy) continue;
      const status = model.status();
      if (status.phase !== 'stopped' || !filter(status)) continue;
      retired.push(`r${index + 1}`);
      track(index, 'retire', () => model.retire());
    }
    return retired;
  }

  /** Delete every pod and disk of every replica. */
  async function retire() {
    await Promise.allSettled([...pending.values()]);
    const removed = [];
    for (const [index, model] of models.entries()) {
      const phase = model.status().phase;
      if (!phase || phase === 'off' || phase === 'retired') continue;
      await model.retire();
      removed.push(`r${index + 1}`);
    }
    return { removed };
  }

  /** The ready replicas' addresses and keys, for the caller's front door (backend only: keys are secrets). */
  async function endpoints() {
    const ready = [];
    for (const [index, model] of models.entries()) {
      if (model.busy || model.status().phase !== 'ready') continue;
      try {
        const provider = model.endpoint();
        ready.push({ id: `r${index + 1}`, baseUrl: provider.baseUrls[0], key: await model.key(), gpu: provider.gpu ?? null,
          placement: model.status().placement ?? null, usdPerHour: provider.usdPerHourPerReplica ?? null });
      } catch { /* not verified yet */ }
    }
    return ready;
  }

  /** Wait for every background start, stop or retire (tests, shutdown). */
  const settle = () => Promise.allSettled([...pending.values()]);

  return { observe, scaleTo, retire, retireStopped, tidy, endpoints, settle };
}
