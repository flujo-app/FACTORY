# Fleet operator

`flujo-factory/fleet-operator` is one long-running process that owns a cloud-lite fleet on Fly. An app no
longer writes a script for each change to its fleet: it configures the operator once, and every change is one
call (or nothing at all).

What the operator does, every round (default: once a minute):

1. **Takes requests.** Rollouts, resizes and the rest are requests. A request filed from any process (the app,
   the CLI, a person) waits in the operator's folder until the running operator takes it.
2. **Looks after the machines.** A machine that stopped on its own (Fly's restart policy for fleet machines is
   `no`) is started again. Since FACTORY#135 a runtime that cannot resume one agent's session starts that agent
   fresh instead of stopping, so a start usually holds. A machine that stops again and again (by default the
   third stop within 60 minutes) is not started in a loop: it is reported as failing, with its last exit code,
   and left stopped until someone clears it. A fleet stopped on purpose (`fleet.stop()`, a shutdown) is left alone.
3. **Reads the board** on m0 (`fleet.observe()`), which also keeps the fleet folder's `observation.json` and
   `traces.jsonl` current for `factory-herdr fleet`.
4. **Runs the issue intake** (FACTORY#136, [ISSUE_INTAKE.md](ISSUE_INTAKE.md)) with that observation. The intake
   only waits while a rollout restarts m0; nothing else pauses it. When the board cannot be read, the intake still
   does its GitHub side (duplicate PRs, labels).
5. **Writes one status** (`operator/status.json`) and adds what happened to the feed (`operator/feed.jsonl`).

One fleet has one operator: it holds a lock file in the fleet folder, and a second one refuses to start.

## Changes, one call each

| Change | Call | What the operator does |
|---|---|---|
| New FACTORY version | `rollout({ bundlePath })` | `fleet.updatePlan` with the same plan and the new bundle (#140, #146) |
| Another reasoning effort | `rollout({ reasoningEffort })` | `fleet.updatePlan({ reasoningEffort })` |
| Another model endpoint | `rollout({ modelProvider })` | `fleet.updatePlan({ modelProvider })` (same served model) |
| More machines | `resize({ machines })` | parked machines start first; then `fleet.grow({ machines })` (#130) |
| Fewer machines | `resize({ machines })` | the highest machines are parked: see below |
| A failing machine is fixed | `clear('m3')` | it is looked after again |
| Hold new work | `pause-intake` / `resume-intake` requests | the intake skips its rounds |

Both kinds of rollout go through every machine one at a time, workers first and m0 last. A machine counts as done
only when its running runtime shows the new settings (read on the machine, not only Fly's metadata); a machine
that booted with an older secret is updated again. A machine that was stopped is updated and stays stopped; the
health check then starts it, with the new settings. Rollouts and resizes run one after another, beside the rounds:
the health check leaves alone the machine a job is changing and the ones it has yet to change.

A job that stops part way (a machine did not come back in time, the provider refused a call, the process ended) is
tried again after `retryMinutes` (5), at most `maxAttempts` (3) times, and each try continues where the last one
stopped: the fleet's own journal knows which machines are done. A job that still fails is reported in the feed
and the status and waits for a person.

**Fewer machines.** A fleet never shrinks in its plan (its run, board and credentials stay); machines are
*parked*. A parked machine's team gets no new work from the intake at once, and the machine is stopped once its
team's pieces are done, or after `drainMinutes` (120) at the latest; its volume and sessions stay. A later
`resize` to more machines starts parked machines before it creates new ones. m0 is never parked.

After a rollout or resize the operator writes the fleet's plan to `planFile`, when given, so the app's copy of the
plan still matches the fleet (`deploy()` compares plans exactly).

## Setting it up

```js
import { FactoryCloudLiteFleet } from 'flujo-factory';
import { createFleetOperator } from 'flujo-factory/fleet-operator';
import { githubCli, gitWorkspace, fileStateStore } from 'flujo-factory/issue-intake';

const operator = createFleetOperator({
  fleet: new FactoryCloudLiteFleet({ directory: '/home/app/fleet' }),
  bundlePath: '/home/app/flujo-factory.tgz',          // the worker bundle the fleet runs
  keys: async () => ({ providerKey: await modelKey(), deployKey: readFileSync('/home/app/deploy-key', 'utf8') }),
  planFile: '/home/app/fleet-plan.json',
  intake: {                                            // createIssueIntake's options; the operator adds the board
    github: githubCli({ repo: 'owner/app' }), workspace: gitWorkspace({ clone: '/home/app/clone', workRoot: '/home/app/work' }),
    store: fileStateStore('/home/app/intake.json'), label: 'swarm', taskPrefix: 'app-',
  },
});
await operator.run({ signal });                        // until the signal aborts
```

The keys are read only when a rollout or grow needs them and never written to the operator's files; they are
blanked out of every error it records.

The same as a process: `factory operator run config.mjs`, where `config.mjs` default-exports these options (or a
function that returns them).

From another process, or by hand:

```
factory operator rollout <fleet folder> --bundle /home/app/flujo-factory.tgz --effort xhigh
factory operator rollout <fleet folder> --endpoint https://pool.example/v1
factory operator resize <fleet folder> --machines 25
factory operator clear <fleet folder> --machine m3
factory operator status <fleet folder> [--json]
```

In code, `requestFleetOperator(fleetFolder, { kind: 'rollout', bundlePath, changes: { reasoningEffort } })` files a
request and `readFleetOperatorStatus(fleetFolder)` reads the status. On the operator object itself,
`await operator.rollout({ bundlePath, reasoningEffort })` and `await operator.resize({ machines })` resolve with
the finished job when that operator runs the fleet.

## Watching it

- `operator/status.json` (`factory operator status`): the fleet (size, model, effort, endpoints, bundle), every
  machine (state, whether it runs the fleet's bundle, restarts in the window, failing or parked, last exit, agents),
  the agents on the board (working, broken, starting), the running job and the ones waiting, the last finished
  jobs, the intake (paused or not, waiting, in progress, by status) and problems of this round.
- `operator/feed.jsonl`: one JSON line per thing that happened (`{at, type, text, ...}`), `text` in plain words.
  `factory-herdr fleet <fleet folder>` prints these lines in its own pane, next to one pane per agent.

### On a screen: the fleet view

`readFleetView(fleetFolder, { fleetId })` (`factory operator view <fleet folder> --id <name>`) turns the files above,
plus the fleet's last board observation (`observation.json`) and its trace (`traces.jsonl`), into what a screen
shows, in the shape of a FLUJO Ultrateam card:

- `state`: `working` (a machine is up), `starting`, `resting` (every machine stopped; the operator waits for work),
  `retired`, or `not-reporting` (no operator round in the last three intervals, at least 5 minutes);
- the fleet (app, run, size, model, effort, goal), the operator (reporting, last round, problems, running job),
  the intake (waiting, in progress, by status) and every machine (state, bundle, restarts, failing, parked);
- `members`: every agent with its machine, role (`lead` = the machine's orchestrator, `reviewer` = an agent named
  as reviewer on the board, else `builder`), state (`working`, `waiting`, `starting`, `broken`, or `asleep` while its
  machine is stopped), the task it works on and its own last note;
- `board`: tasks per column (`todo`, `doing`, `review`, `done`), every open task and the 20 latest accepted ones,
  each with its checklist ("2 of 5 done") and hand-in round. While the fleet rests, the board is the one seen last
  (`boardSeenAt`);
- `messages`: the latest messages the agents delivered to each other (`factory_message` calls that succeeded), read
  from the end of the trace and then only from what it gained since;
- `feed`: the operator's latest feed lines.

It holds no keys, tokens, prompts or model addresses, and never calls the machines.

`factory operator present --fleet <name>=<fleet folder> [--fleet ...] [--token-file <file>] [--port 4344]` serves
these views read-only on 127.0.0.1, under the same rules as the presentation server
([BRAIN_ONLINE_INTEGRATION.md](BRAIN_ONLINE_INTEGRATION.md)): a bearer viewer token (from the private file, or
`FACTORY_VIEWER_TOKEN`), `GET /v1/fleets` (every fleet; one whose files cannot be read is listed with
`state: "unavailable"`) and `GET /v1/fleets/<name>`, nothing else. One server can show several fleets, each run by its
own operator. FLUJO's Waves FACTORY view reads it through `FACTORY_FLEETS_URL` and `FACTORY_FLEETS_TOKEN`.

## Settings

`intervalMs` (60000), `maxRestarts` (3) and `restartWindowMinutes` (60), `retryMinutes` (5), `maxAttempts` (3),
`drainMinutes` (120), `timeoutMs` (300000) and `pollMs` (5000) for each machine of a rollout or grow,
`feedLines` (5000), `staleLockMinutes` (10, for a lock written on another computer).

## What it does not do

It runs Fly cloud-lite fleets (`FactoryCloudLiteFleet`); Docker and Sprites fleets keep their own calls. It does
not change a plan beyond the reasoning effort, the model endpoint and the number of machines: anything else is a
new run. It does not stop or retire the fleet; `fleet.stop()` and `verifiedShutdown()` stay with the app.
