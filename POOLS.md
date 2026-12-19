# Pools: autoscaling on any backend, with a slow lane that never blocks

`src/pools/` runs replicas of one image (a model server, a voice server, a sandbox host) on any
backend, scales them with demand, and keeps fixed capacity only where measured load pays for it.
It is a library; a product calls it from its own loop. Nothing here knows about plans or payments:
the product maps its plans to lanes (see "Plans and lanes").

| File | What it does |
|---|---|
| `slow-lane.mjs` | Priority queue in front of a pool. Never refuses work. Heavy users wait behind normal users; their score fades, so they come back by themselves. |
| `autoscale.mjs` | Decides how many burst replicas to run now: up at once, down after a quiet period, money ceiling, warm windows, never zero while work waits. |
| `ladder.mjs` | Decides how many fixed machines (monthly servers, committed instances) to keep, from hourly history and prices; moves one machine at a time, with patience. |
| `pool.mjs` | The backend interface (`observe`, `scaleTo`, `retire`) and `reconcile`, one control step. |
| `operator.mjs` | `GpuPoolOperator` (`createGpuPoolOperator`): one autonomous front door combining any backend, `autoscalePolicy`/`reconcile`, `createSlowLane`, and the dynamic task-pinning HTTP model router (`startModelRouter`). Workers point once at `operator.modelProvider()` while GPUs scale from zero, add capacity, or roll outdated pods behind the scenes. |
| `backends/modal-functions.mjs` | Modal: sets the warm floor (`min_containers`) and the ceiling (`max_containers`) of a deployed function; reads live runners and backlog. |
| `backends/fly-machines.mjs` | Fly Machines REST API: starts parked machines first, creates new ones, parks or removes extras. Only machines labelled with the pool. |
| `backends/runpod-models.mjs` | A self-hosted model on RunPod, one GPU pod at a time: one `RunPodSelfHostedModel` folder per replica, started in order in the background, stopped when not needed, a self-stopped idle pod counted as stopped; stopped pods beyond `keepStopped` are retired. `endpoints()` gives the ready pods' addresses and keys to the caller's front door. `deploy` may be a function, asked at every start (so the caller can change the GPU places to try), and `retireStopped(filter)` retires stopped replicas that should not come back on the same machine. `scaleTo(n)` counts running pods, whatever their slot. A pod keeps the vLLM command it was made with, so after a profile change (say image input turned on) each replica's launch is compared with what a new deploy would run (`launchDrift`, every `checkEveryMs`, default 10 minutes): a stopped outdated pod is retired, never started again; a ready one is replaced one at a time (a fresh pod starts in a free slot beside it, takes over once ready, and the old one leaves the front door and is retired after `drainMs`, default 2 minutes), so the ready count never drops. If the fresh pod cannot start (no GPU, the account's limit), the old one serves on and the next try waits `retryAfterMs`. It runs inside `observe()`, `scaleTo()` and `tidy()`; `observe()` marks outdated replicas (`outdated`, `replacing`, `leaving`), `onEvent` says each step in plain words (`message`), and `inputModalities()` is what every ready pod reads. `replaceOutdated: false` switches it off. |
| `backends/ssh-docker.mjs` | Any Linux server with Docker (bare metal, any cloud VM) over SSH with strict host keys. Spreads containers over host slots. |

## The slow lane (never block, never cap)

Every request is accepted and every request runs. Only the order changes:

1. Each user has a heavy-use score: what they used (tokens, seconds), fading with a half-life
   (default 6 hours). Above their plan's line (`heavyAt`) they are in the slow lane.
2. Normal-lane requests run first: higher plan first, then oldest first.
3. Slow-lane requests run on what is left, lightest heavy users first. `reserveForNormal` keeps a
   few seats free for normal users who may arrive (never the last seat).
4. A slow request that waited `maxSlowWaitS` (default 15 minutes) goes ahead of new work, oldest
   first, so every wait is bounded even when the pool is always busy.
5. Slow-lane demand does not buy extra replicas (`burstForSlowLane: false`), but the autoscaler
   never leaves a pool at zero while any work waits.

There are no errors or caps for heavy use. `usage(user, tier)` returns the real score, the lane
and how long until the user is back in the normal lane, so a product can show it truthfully. The
matching terms sentence: "Very heavy use gets lower priority when we are busy." A product must not
invent "heavy load" messages; the queue is the whole mechanism.

## Plans and lanes

The product decides, per plan: `rank` (order in the normal lane) and `heavyAt` (score line, in the
unit it charges). FACTORY never reads plan names or payments.

```js
import { RunPodSelfHostedModel } from 'flujo-factory';
import { createGpuPoolOperator, autoscalePolicy, runpodModelsBackend } from 'flujo-factory/pools';

// One folder per replica; the account key comes from RUNPOD_API_KEY.
const models = [1, 2, 3, 4].map(slot => new RunPodSelfHostedModel({ directory: `/var/lib/factory/gpu-pods/r${slot}` }));
const pool = createGpuPoolOperator({
  directory: '/var/lib/factory/gpu-pool',
  burst: runpodModelsBackend({ models, deploy: () => ({ profile: 'qwen4', gpus: ['B300', 'H200'] }) }),
  policy: autoscalePolicy({ seatsPerReplica: 4, burstMin: 0, burstMax: 4, scaleDownAfterS: 300 }),
  tiers: { free: { rank: 0, heavyAt: 2e6 }, plus: { rank: 1, heavyAt: 2e7 } },
});
await pool.start();
const provider = pool.modelProvider({ model: 'qwen4-35b-a3b', slots: 8 });
// Start the background autoscaling loop: requests queue while cold, trigger scale-up immediately,
// route to ready GPUs with sticky KV-cache pinning, and scale back down after scaleDownAfterS.
const controller = new AbortController();
await pool.run({ signal: controller.signal });
```

Details that matter in operation:

- **After a restart.** Ready pods are taken over as they are. A start, stop or delete that the
  earlier process did not finish is cleaned up first (the pod is stopped or deleted), then a fresh
  pod starts if one is needed.
- **Scaling down.** The pod with the fewest requests goes first. One that still answers requests
  gets no new ones and is stopped when its last request is done.
- **A GPU that fails a request** gets no new tasks for 30 seconds (`timeouts.downMs`), then one new
  task at a time until it answers again. Tasks that moved away stay where they are. If every GPU
  has just failed, the one that failed longest ago is tried, so a pool with one GPU never refuses.
- **Fixed machines beside burst pods.** A part that cannot list its own addresses (a fixed machine,
  Modal) is reached at `staticEndpoints`; `policy.baseline` or the baseline backend says how many
  replicas stand behind them.
- **State files** only report. If they cannot be written, the problem is in `status().problems` and
  the loop goes on.
- **`retire()`** tries every replica and throws if one is left; call it again until it succeeds.

## Measured (live, 2026-12-12)

`node scripts/pools-live-proof.mjs` (needs `modal` and `MODAL_PYTHON`; costs cents; deletes
everything it creates):

- Modal: warm floor 0 -> 3 in 0.6 s, 3 -> 0 in 14 s. Control loop with real requests (4 normal
  users, 1 heavy user with 3 requests, 2 requests per container, at most 3 containers): normal
  users waited 1.7 s; the heavy user's requests waited 11 s, started after the normal ones finished,
  and all completed; the pool was back at zero after 74 s.
- SSH + Docker: a throwaway host (Docker 29.10.2 and sshd in a Modal sandbox, standing in for a
  rented server) was up in 8 s; a wrong host key was refused; containers 0 -> 3 -> 1 -> 4 (one
  short: 3 slots) -> 0, 11-16 s per step over SSH.
- Fly: `--parts fly` needs a Fly token that may create apps (an org token). The backend is covered
  by tests against the Machines API's shapes; the live run waits for that token.

## The ladder

`adviseBaseline` tries every number of fixed machines against two weeks or more of hourly need
and picks the cheapest mix (fixed monthly price + per-hour burst for the rest). `ladderStep` adds
a machine only after 14 days of advice above the current count and releases one only after 30
days below. `commitCount` is the 90-day low: the only part safe to commit for a year.
