# Fleet operator

`flujo-factory/fleet-operator` is one long-running process that owns a cloud-lite fleet on Fly. An app no
longer writes a script for each change to its fleet: it configures the operator once, and every change is one
call (or nothing at all).

What the operator does, every round (default: once a minute):

1. **Takes requests.** Rollouts, resizes, a pause and the rest are requests. A request filed from any process (the
   app, the CLI, a person, the control door below) waits in the operator's folder until the running operator takes it.
   This goes on while the fleet is paused.
2. **Looks after the machines.** A machine that stopped on its own (Fly's restart policy for fleet machines is
   `no`) is started again. Since FACTORY#135 a runtime that cannot resume one agent's session starts that agent
   fresh instead of stopping, so a start usually holds. A machine that stops again and again (by default the
   third stop within 60 minutes) is not started in a loop: it is reported as failing, with its last exit code,
   and left stopped until someone clears it. A start the provider refuses (no capacity) does not count as a stop: the
   operator asks again after 1, 2 and 4 minutes and then every `retryMinutes`, and shows it as a problem until it
   works. A fleet stopped on purpose (`fleet.stop()`, a shutdown) is left alone.
3. **Reads the board** on m0 (`fleet.observe()`), which also keeps the fleet folder's `observation.json` and
   `traces.jsonl` current for `factory-herdr fleet`.
4. **Runs the issue intake** (FACTORY#136, [ISSUE_INTAKE.md](ISSUE_INTAKE.md)) with that observation. The intake
   only waits while a rollout restarts m0; nothing else pauses it. When the board cannot be read, the intake still
   does its GitHub side (duplicate PRs, labels).
5. **Writes one status** (`operator/status.json`) and adds what happened to the feed (`operator/feed.jsonl`).

A paused fleet does light rounds: requests (1), the machines' states without starting any (2) and the status (5),
with the board as last seen. See *Pause and resume*.

One fleet has one operator: it holds a lock file in the fleet folder, and a second one refuses to start. The lock of
an operator that is gone is taken over, also when the new one got the same process id (a container that starts again).
When the operator stops (Ctrl+C, or `run`'s signal), a running rollout or resize is told to stop and ends at its next
step, before it changes the next machine; the operator keeps the lock until it has, so no second operator drives the
fleet beside it. The job stays queued, and the next operator finishes it from where it stopped. A second Ctrl+C ends
the process at once; the next operator then finishes the job the same way.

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
| Pause the whole fleet | `pause({ why })` / `pause` request | stops every machine once no job runs; light rounds go on |
| Go on after a pause | `resume()` / `resume` request | starts the machines again; waiting jobs run |
| A new goal | `setGoal({ text })` / `set-goal` request | every team lead is told, once |
| What comes first | `setPriority({ issues })` / `set-priority` request | the intake hands out these issues first |
| Stop one piece | `cancel-task { taskId }` request | the intake pauses it; it waits for a person |
| Try one piece again | `retry-task { taskId, freshTeam }` request | the intake sends it round as a new try |

Requests are carried out in the order they were filed. Every request may name who sends it (`by`, one line of up to 80 characters); it is kept with the request and on
every feed line the request causes.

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
team's pieces and open board tasks are done, or after `drainMinutes` (120) at the latest; its volume and sessions
stay. Pieces of the intake that were still open then go to the other teams, as a new try that does not count against
`maxTeams`. Board tasks the intake did not hand out stay where they are, and the status names them as a problem. A
later `resize` to more machines starts parked machines before it creates new ones. m0 is never parked. A grow the
provider refused half way does not stand in the way of a resize to fewer machines.

After a rollout or resize the operator writes the fleet's plan to `planFile`, when given, so the app's copy of the
plan still matches the fleet (`deploy()` compares plans exactly).

## Autoscale

With `autoscale: { maxMachines, minMachines, tasksPerMachine, targetFill, scaleDownAfterS, idlePauseAfterS }` the operator
sizes the fleet itself: as many machines as the open work needs (pieces in progress or open tasks on the board, plus the
intake's queue). Paused tasks and the child tasks of a paused task are no work. More machines come at once, fewer
once less work was there for `scaleDownAfterS` (600), and after `idlePauseAfterS` without any work (0: never) the fleet
is paused until an issue comes in. What it does not do:

- **Work against a person.** After a person's resize the fleet does not grow past it, and does not get smaller, until
  `scaleDownAfterS` passed or the work needs another number of machines. A pause by a person is never ended, and after
  any pause or resume, and when the operator starts, the idle time counts from zero.
- **Decide without knowing.** While the board, GitHub or the claims of other fleets cannot be read, the fleet may grow
  for the work that is known, but it never gets smaller or pauses. The status then shows the queue as unknown (`null`)
  with the reason under its problems.
- **Stop a team at work.** A machine it parks stops once its team is done. Only when every open task of the team belongs
  to a piece of the intake, which another team can take, does it stop after `drainMinutes`.
- **Ask over and over.** When its own resize failed for good, it asks for that size again after `scaleDownAfterS` or when
  the work changes.

## Pause and resume

`pause { why }` stops the fleet on purpose: a person at night, or an app's money guard when credit runs out (it files
the same request, with its reason). The operator lets a running rollout or resize finish, then stops every machine
(`fleet.stop()`, m0 last); volumes, sessions and the board stay. It asks the provider which machines run, not the
fleet's journal (after a resume that started only some machines, the journal still says stopped), and says the
machines are stopped only once the provider shows none running. A new pause, also one filed while a resume is
starting the machines, asks the provider again. While paused:

- the operator keeps doing light rounds, so its status stays fresh with `state: "paused"` and
  `paused: { since, why, by, stopped, resuming }`, and the fleet view shows **paused** with the reason (not
  "not reporting", which stays for an operator that really stopped writing);
- requests are still taken: a rollout or resize filed now is queued and runs after the resume; goal, priority and
  task actions take effect at once;
- the health check starts nothing and the intake does no rounds; only a pause by autoscale keeps the intake's
  GitHub-side rounds (without the board), so new work can wake the fleet.

`resume` starts every machine again (`fleet.start()`); a parked machine that came up with them stops again once its
team has no work. A pause or a resume that fails (the provider refused a call) is tried again in the next round and
shown as a problem until it works; a resume also starts the machines a half-finished pause had stopped. This replaces app-side pause files: an app that had one files `pause` instead.

## Goal and priority

`set-goal { text }` gives the fleet a new goal. The fleet's `plan.goal` in its journal is part of the run's identity
(the board checks it when m0 restarts), so it is not rewritten: the operator keeps the new goal in its own state,
shows it as the fleet's goal in the status and the view, and tells every team lead (`mN-a0`) once, as a board message,
the next time the board can be read (parked teams when they work again).

`set-priority { issues: [n, ...] }` sets the issues the intake hands out first, in that order, before the app's own
`priority`/`order`; `[]` clears it. It is saved in the operator's state in the fleet folder, not in app code. Which
issues the fleet works on at all stays a GitHub label (the view's `controls.addWork` names it).

## Task actions

`cancel-task { taskId }` and `retry-task { taskId, freshTeam }` go to the issue intake
([ISSUE_INTAKE.md](ISSUE_INTAKE.md)) between its rounds. A cancelled piece's board task is paused, an open PR of it
is closed, and the piece waits for a person (putting the label back on its issue hands it over again). A retried piece
goes round again as a new try; with `freshTeam: true` a team that has not tried it takes it. `taskId` is the board
task (`velita-412`, `velita-412-a2`) or the piece's key. A piece the intake does not know, or one already finished, is
refused with the reason. When GitHub does not close the piece's PR, nothing has changed yet: the request stays `queued` with
that reason, the PR does not merge, and the operator tries again every round. The status lists the pieces that can be acted on (`intake.pieces`).

## The control door

`factory operator present ... --control-token-file <file>` turns the fleet view server into the fleets' control door.
The control token is its own token (32 to 256 letters, digits, `_` or `-`, from a private file checked like the viewer
token's), never the viewer token. With it:

- `POST /v1/fleets/<name>/requests` (control token only; the viewer token gets 403 `CONTROL_TOKEN_REQUIRED`), body
  `application/json`, at most 16 KB: `{ kind, by, requestId?, ...fields }`. Only these kinds and fields:

  | kind | fields |
  |---|---|
  | `pause` | `why` (1 to 300 characters) |
  | `resume`, `pause-intake`, `resume-intake` | none |
  | `resize` | `machines` (whole number from 1 to 100, and at most the operator's `maxMachines`) |
  | `rollout` | `reasoningEffort` (one the model lists in `efforts`) and/or `endpoints` (1 to 8 https addresses of the same served model) |
  | `clear` | `machine` (`m3`) |
  | `set-goal` | `text` (1 to 4000 characters) |
  | `set-priority` | `issues` (up to 500 different issue numbers; `[]` clears) |
  | `cancel-task` | `taskId` |
  | `retry-task` | `taskId`, `freshTeam` (true or false, optional) |

  `by` (who sends it) is required. Any other kind (`UNKNOWN_KIND`), any other field (`UNKNOWN_FIELD`), a missing one
  (`MISSING_FIELD`) or a wrong value (`INVALID_FIELD`, with the reason) is refused with 400 and nothing is filed. A new
  SDK bundle is a file on the operator's computer, so a bundle rollout stays with the CLI. The answer is 202 with
  `request: { id, kind, by, requestedAt, status: "waiting", text }`. Sending the same `requestId` again answers 200 with
  the first request and files nothing.
- `GET /v1/fleets/<name>/requests/<id>` (either token): where that request stands, `status` one of `waiting` (filed,
  not taken yet), `queued`, `running`, `retry`, `done`, `failed` or `refused`, with `text` in plain words. The
  operator remembers the last 200 requests.

`/v1/fleets` then says `capabilities: { fleets: true, commands: true, requests: [...] }`. Everything else stays as
without the door: 127.0.0.1 only, bearer tokens, no query strings.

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
factory operator pause <fleet folder> --why "RunPod credit is used up" --by "money guard"
factory operator resume <fleet folder>
factory operator set-goal <fleet folder> --text "..."
factory operator set-priority <fleet folder> --issues 412,7      (--issues none clears it)
factory operator cancel-task <fleet folder> --task velita-412
factory operator retry-task <fleet folder> --task velita-412 --fresh-team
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

- `state`: `paused` (on purpose; `paused` says since when, why and by whom), `working` (a machine is up), `starting`,
  `resting` (every machine stopped; the operator waits for work), `retired`, or `not-reporting` (no operator round in
  the last three intervals, at least 5 minutes);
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
- `feed`: the operator's latest feed lines (with `by` where a request caused them);
- `controls`: one entry per kind of the control door, `{ available, why }`: what can be changed right now and, if not,
  why not ("A rollout is running", "The fleet is paused: resume it first"), with what a screen needs to offer it (the
  efforts the model takes, the failing machines to clear, the task ids that can be cancelled or retried, the current
  priority); `addWork` names the GitHub label that hands an issue to the fleet. Board tasks that are intake pieces
  carry their `issue`.

It holds no keys, tokens, prompts or model addresses, and never calls the machines.

`factory operator present --fleet <name>=<fleet folder> [--fleet ...] [--token-file <file>] [--control-token-file <file>] [--port 4344]` serves
these views on 127.0.0.1 (read-only unless a control token is given), under the same rules as the presentation server
([BRAIN_ONLINE_INTEGRATION.md](BRAIN_ONLINE_INTEGRATION.md)): a bearer viewer token (from the private file, or
`FACTORY_VIEWER_TOKEN`), `GET /v1/fleets` (every fleet; one whose files cannot be read is listed with
`state: "unavailable"`) and `GET /v1/fleets/<name>`, nothing else (with a control token, also the control door above). One server can show several
fleets, each run by its own operator. FLUJO's Waves FACTORY view reads it through `FACTORY_FLEETS_URL` and
`FACTORY_FLEETS_TOKEN`.

## Settings

`intervalMs` (60000), `maxRestarts` (3) and `restartWindowMinutes` (60), `retryMinutes` (5), `maxAttempts` (3),
`drainMinutes` (120), `timeoutMs` (300000) and `pollMs` (5000) for each machine of a rollout or grow,
`feedLines` (5000), `staleLockMinutes` (10, for a lock written on another computer), `maxMachines` (100: the most machines
a resize may ask for; it can only be lowered, and `autoscale.maxMachines` must not be above it).

## What it does not do

It runs Fly cloud-lite fleets (`FactoryCloudLiteFleet`); Docker and Sprites fleets keep their own calls. It does
not change a plan beyond the reasoning effort, the model endpoint and the number of machines: anything else is a
new run. It pauses and resumes the fleet, but does not retire it or shut it down for good; `verifiedShutdown()` and
`retire()` stay with the app.
