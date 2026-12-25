# Verified workflows

`flujo-factory/workflows` adds an artifact-centered lifecycle to the existing controller:

```
implement → frozen candidate → independent review + objective gates
                   ↑                    ↓                 ↓
                 revise ← revision_required           accepted → delivered
```

There is no implicit maximum run duration. `accepted` means independent review
approved the candidate and every declared gate passed; an explicit review-only
policy makes no objective verification claim. `delivered` still requires the existing integration lease and delivery
effect receipt. Agent-authored PR progress grants neither state.

## Generic teams and integrated delivery

FACTORY supports research, documents, data analysis, operations and other tasks
without a repository. Git is an optional source adapter. A cloud plan can omit
`repository` and `repositoryRevision`; it then needs no GitHub credential and
creates ordinary per-agent workspaces. With `workflow: 'verified-v1'`, each team
has one coordinator, one independent reviewer (its last worker), and the remaining
workers produce deliverables. Five agents means one coordinator, three producers
and one reviewer. No additional reviewer machine or model call is created.

The coordinator retains the original problem and acceptance as a parent task,
delegates child tasks and integrates their accepted outputs. A parent cannot be
submitted while child work remains unaccepted. Its frozen candidate binds the
accepted child candidate references; the final integrated deliverable receives
its own independent review. Child completion wakes the integration owner.

The recommended agent operations are:

* `factory_assign`: task ID, assignee, original problem/acceptance, optional parent
  and dependencies, plus an explicit verification policy. The SDK selects the
  team's sole reviewer. Review-only acceptance requires a reason; objective mode
  requires declared executable gates. An optional `checklist` lists short items
  its owner ticks off.
* `factory_change_task`: a task that is already given out gets a new text, goes to
  another member or to nobody, or is taken back; see "Change a task".
* `factory_task_progress`: the owner's whole checklist, every item with its status
  (pending, in_progress, done or cancelled). Items given out with the task stay on
  it. The candidate records the items still open at hand-in, and the review packet
  shows them to the reviewer.
* `factory_submit_workspace`: selected relative paths (or `files`, each with its path
  and text content, for an agent without a folder of its own), task ID, stable submission
  ID and summary. The local MCP freezes bytes, uploads missing work across retries,
  renews the claim and submits the same candidate. Use a new submission ID for edits.
* `factory_candidate_files`: list or read bounded ranges of the immutable files.
* `factory_review`: exact candidate ID, boolean verdict, rationale and any findings.

### Change a task

`factory_change_task {taskId, problem, acceptance, gates, assignee, takenBack, reason}` changes
a task that is already given out. Give only what changes; `FactoryWorkflow.changeTask` and
the client's `changeTask` do the same. The supervisor may change every task; a lead those
of its team and the child tasks of its own tasks, but not its own job. Anyone else asks
their lead.

* **The text** (`problem`, `acceptance`). A hand-in belongs to the text it was made for.
  With a new text the claim ends, and what was handed in for the earlier one is not
  reviewed any more. The owner gets the new text as a message and claims the task again. A
  hand-in made for the earlier text is not taken: the answer brings the new text, and the
  owner hands in again under a new submission ID once its work does what the task says now.
* **An earlier text again.** Give the task a text back exactly as it had it before, and what
  was handed in for that text counts again, with its review: nobody hands in or reviews
  twice. The newest hand-in made for it counts, and the change names it as `countsAgain`.
  What a member was still making for that text counts too.
* **The tests** (`gates`): all tests the task has from now on, for example when one cannot
  start on this computer. An empty list with a `reason` leaves the review as the only check.
  The claim, the hand-in and its review stay; the hand-in is checked with the new tests, and
  one that only failed an earlier test waits for the new ones. A test that did not change
  keeps its result. A reviewed hand-in with no test left to run is accepted at once.
* **The owner** (`assignee`). Another builder or lead has the task from now on, or nobody
  with `assignee: null`; it then waits until someone gets it. A hand-in that is with the
  reviewer stays there. What comes back goes to the new owner, who is told which files were
  handed in last. A paused task goes on with its new owner, and its limits start afresh.
* **Taken back** (`takenBack: true`). The task is no longer to be done: its status is
  `cancelled`, nobody is held up by it, and its open child tasks go with it.
  `takenBack: false` brings it and them back as they stood, unless the whole was handed in
  without it.
* **A task that is done** keeps its accepted work. A new text makes a new task from it
  (`<task>-2`, then `<task>-3`, ...), with the accepted candidate named in
  `context.madeFrom`; the answer is that new task.
* **A planned part** keeps a new text and new tests in its later attempts. Taken back, the parts that
  build on it go on without it. Changing a part that is done or out of tries starts it
  again, with the member it is given to.

Everyone the change concerns gets a team message at once: the owner, the one who had the
task, the reviewer of a hand-in, the lead, and the owners of tasks that waited for it. A
local worker's running turn goes on to its end, but its claim and its old hand-in no longer
count; a host that runs its agents itself (`FactoryTeam`) sees a `task_changed` event for
each member, with `ended: true` where its claim or its review ended with the change, or
where its earlier hand-in counts again, and can end that member's running turn. Nothing starts while the factory is paused, and
a task that was paused stays paused when only its text or its tests change.

`factory_workflow {action: "history", taskId}` lists the task as it was given out and every
change since, with who changed what, when, why, and the text and tests it had from then on. Of two
changes at the same moment both count, the later one last. The stored task keeps its
original text, tests and owner, so retrying the original `factory_assign` still finds it. Boards
made by an earlier FACTORY work as they are.

### Stop rules for long tasks

A task can carry two optional limits, so a stuck owner does not hold a job for
hours. Both are off unless `factory_assign` (or `createTask`) names them; a task
without them keeps exactly the record and behavior it always had.

* `maxTaskMinutes`: a time limit. A task with no accepted hand-in this many minutes
  after it was given to its owner is taken from that owner. The clock starts when
  the task could start (a task waiting for a dependency starts once the dependency is
  accepted), starts again when a paused task (or the whole factory) is resumed and
  when the task moves to a new owner, and runs while the owner's child tasks are open. A hand-in waiting for
  its review is never taken away; if it comes back rejected after the limit, the
  task is released then.
* `maxIdleTurns`: a no-progress limit. After this many turns of its owner in a row
  with no hand-in, no new child task and no further checklist item done (more items
  done than ever before, so ticking one item off again does not count), the task is
  taken from its owner. A turn counts only while the task waits on its owner (not
  while a lead waits for its child tasks), and a turn in which the owner made
  progress on any of its tasks does not count, so working through tasks one after
  another is not idleness. Turns while the whole factory is paused do not count.
* `releaseTo`: where a task a limit stops goes. `'lead'` (the default) gives it to
  the owner's team lead; a lead's own task, or one its lead already had, goes to the
  supervisor. `'supervisor'` pauses it until the supervisor decides. A list of agent
  ids is tried in order, skipping anyone who already had the task, then the
  supervisor. The new owner's team reviewer reviews it; a lead may name only its own
  team.

An owner that is broken, not idle, does not wait out its limits: on the cloud board, an agent
whose model refused its thread for good (a picture sent to a model that reads text only, or a
conversation longer than the model can read) has each of its tasks with a stop rule released at
once, rule `broken`. Tasks without stop rules stay with it; the agent gets a fresh thread by
itself. Hosts with their own runtime call `FactoryWorkflow.releaseBroken(agentId, {reason})`.

A release is recorded as a `task_released` event for the old owner (`rule`
`time-limit`, `no-progress` or `broken`, a plain `reason`, `from` and `to`) and an
`assignment_available` event that wakes the new owner. The task lists its `releases`
and its `limitState` (`since`, `idleTurns`, `dueAt`). The old owner's claim ends at
once; a late hand-in, claim or progress report from it is refused with the reason.
The stored task keeps its original assignment, so retrying the original
`factory_assign` still finds it. Child tasks keep their owners and their own limits
when their parent moves; pause them too if the whole job should stop.

Turns and time are counted where the agents run. The cloud board counts every
finished native turn (done, failed or stopped; a turn the model refused for good makes the
owner broken instead) and its coordinator checks time limits
every 30 seconds. A local worker counts each program run, and workers and the
supervisor's `factory_wait` check time limits whenever they look at the board.
`FactoryTeam` members report turns with `member.recordTurn()`, and `waitForWork` checks
time limits while it waits. `FactoryWorkflow` offers `recordTurn(agentId, {turnId})`
and `enforceLimits({now})` for other hosts.

Progress is what the board can see. The `no-change` rule of `factory swarm stuck`
(no changed file for many turns) does not fit a team board: a review, a check that
work is already done on main or a piece of research reads code for many turns and
changes no file, yet is healthy, while an agent can change files every turn without
getting closer to a hand-in. A single turn that hangs never ends, so it never counts
as idle; `maxTaskMinutes` is what frees its task.

### Plan large jobs in parts

A task too large for one agent is split into small parts that an agent can finish.
Its owner (a lead) or the supervisor calls `factory_plan_parts` with the parent task
and its parts. Each part is one concrete point: an `id`, a `title`, its `problem` in a
few sentences, its `acceptance`, the `test` that proves it, and `dependsOn`, the parts
it builds on. The board then does the rest:

* **Order.** Parts are ordered in waves by what they build on. A part goes to a
  builder only once every part it builds on is accepted, so each builder gets one
  small task it can start at once, with the accepted work it builds on named in its
  text. Parts that build on each other in a circle are refused ("make them one part,
  or say which comes first").
* **One point each.** A plan needs 2 to 50 parts. A part without a test, with a
  problem over `maxPartChars` (default 1,500 characters) or listing more than six
  points is refused, with every problem named in one message, so whoever splits the
  job can fix them all at once.
* **A ledger.** Each part has a record on the board (`src/work-parts/ledger.mjs`, in
  the board's database): planned, running, done, needs-check, failed or dropped (its
  task was taken back, see "Change a task"), its attempts
  and what each spent. A finished part is never done again by accident.
* **A failed part is tried again alone.** Each attempt is a child task
  (`<parent>.<part>`, then `<parent>.<part>.a2`, ...) with the plan's limits:
  `partMinutes` (a time limit), `maxIdleTurns` (a no-progress limit) and
  `maxRejections` (default 3 reviews that send it back). An attempt that hits one is
  taken from its builder (`task_released` with `to: 'next-attempt'`), and the part
  goes to a builder who has not tried it yet; the parts that depend on it simply wait.
  After `maxAttempts` (default 3) the part stops, the plan is `blocked`, and the
  parent's owner gets a `parts_blocked` event and next action with the reason.
  `{action: "redo", part, reason}` gives a part a fresh set of tries; the parent's
  owner or the supervisor decides.
* **Re-checks.** A finished part records the digest of every part it built on. When
  a part is done again (`redo`) and comes out different, every finished part that
  built on the old version is marked `needs-check` and gets a new-check attempt
  ("start from your last accepted work, fix only what the change broke"). A result
  with the same files changes nothing (early cutoff). The digest is the frozen
  workspace snapshot (or the Git tree), so the same files give the same digest
  whatever the hand-in is called.
* **Checked together.** Unless `finalCheck: false`, a last part, `together`, puts
  every accepted part in one place and runs every test the parts name. The parent's
  owner is woken once, when every part is finished (one `dependency_ready` event with
  `parts: 'done'`), integrates as before, and the review packet of the whole lists
  every part's acceptance and test for the reviewer to check on the integrated result.
* **One budget.** `budget: {minutes, attempts}` holds for all parts together. Each
  attempt gets a fair share of the minutes left: what the running parts hold is set
  aside first, and the rest is split between every part still to do. The share is the
  attempt's time limit, so a part that finishes early leaves more for the rest. A
  share below `minPartMinutes` (default 10) does not start; while other parts work the
  plan waits for them, and once nothing runs it is `blocked` with what is left. The
  supervisor changes the budget with `{action: "budget", budget: {minutes, attempts}}`.

Builders default to every builder of the parent owner's team; `builders` names
others (a lead only its own team, as with `factory_assign`), and each part is reviewed
by its builder's own team reviewer. `maxParallel` (default: one per builder) caps the
parts worked on at the same time, and a part goes to the builder with the fewest open
tasks. The rules every part follows (how to work, how to hand in) come from
`instructions`, or from the parent's `partInstructions`, which the supervisor can give
with `factory_assign`. In the same way `partDefaults` on `factory_assign` sets the
plan's limits and budget in advance (`partMinutes`, `maxIdleTurns`, `maxAttempts`,
`maxRejections`, `maxParallel`, `minPartMinutes`, `maxPartChars`, `finalCheck`,
`budget`); where the planner gives the same limit too, the stricter one holds. So a
lead only lists the parts, and the supervisor's limits hold for all of them.

While its parts are being worked on, the parent waits: its own time limit does not
run out, and its owner's turns do not count as idle. Once every part is finished, or
the plan is blocked, its clock starts again. Pausing the parent pauses the attempts
being worked on, and resuming it resumes them. `factory_status`, `getTask` and
`factory_plan_parts {action: "get"}` show the plan (`parts`): its status, every part
with its current attempt and owner, and the budget. Events: `parts_planned`,
`part_started`, `part_done`, `part_retry`, `part_failed`, `part_redo`, `parts_budget`
(for the supervisor and observers; they wake nobody) and `parts_blocked` (wakes the
parent's owner).

The same pieces work without a board: `flujo-factory/work-parts` cuts a large
dependency graph into parts of a limited size (circles stay together when they fit,
widely used nodes go into foundation parts first, the rest is grouped by
size-constrained label propagation, Meyerhenke, Sanders and Schulz 2014), orders
them in waves, keeps a `PartLedger` with one atomically written file per part and
resumable stages, marks parts for a new check when something they read changes, and
shares one budget (`shareFor`, `ledgerShare`). Greenswarm plans jobs of up to
500,000 objects with them.

```js
import { partition, waves, PartLedger, fileLedgerStore, ledgerShare } from 'flujo-factory/work-parts';

const graph = { off, adj };                      // who needs whom, as compressed rows
const cut = partition(graph, { maxObjects: 400 });
const order = waves(graph, cut.partOf, cut.count, cut.foundation);
const ledger = PartLedger.create(fileLedgerStore('/private/job/parts'), {
  stages: ['prepared', 'built', 'checked'],
  parts: Array.from({ length: cut.count }, (_, p) => ({ id: `p${p + 1}`, wave: order.wave[p] })),
});
for (const id of ledger.ready()) {
  const { share, refused } = ledgerShare(ledger, { usd: 50 }, { slots: 3 });
  if (refused) break;
  ledger.start(id, { inputs: ledger.inputsOf(id), reserve: share });
}
```

Review, executable verification and permission to publish remain separate. An
unavailable verifier leaves its gate open and does not prevent unrelated tasks
from progressing. A review-only decision is never reported as an objective pass.

```js
import { Factory } from 'flujo-factory';
import { FactoryWorkflow, captureWorkspace } from 'flujo-factory/workflows';

const database = '/private/research/control.sqlite';
new Factory(database).createSwarm({ mission: 'Summarize the evidence', agents: [
  { id: 'researcher' }, { id: 'analyst' }, { id: 'writer' },
  { id: 'reviewer', role: 'verifier' },
] });
const workflow = new FactoryWorkflow(database);
try {
  workflow.createTask({ taskId: 'report', assignee: 'writer', reviewerId: 'reviewer',
    problem: 'Explain the findings with traceable sources.',
    acceptance: 'Claims cite sources and distinguish evidence from uncertainty.',
    verificationPolicy: { mode: 'review-only', reason: 'Requires source evaluation and judgment.' },
  });
  workflow.claim('report', 'writer');
  const frozen = captureWorkspace(workflow.artifacts, '/private/report', {
    paths: ['report.md', 'sources.json'],
  });
  workflow.submit('report', 'writer', {
    submissionId: 'report-v1', source: frozen.source, artifacts: frozen.artifacts,
    summary: 'Report and source register for independent review.',
  });
} finally { workflow.close(); }
```

Workspace snapshots preserve files, empty directories and portable executable
modes using 256 KiB content-addressed chunks. They do not buffer an entire source
archive or inherit the legacy Git adapter's 128 MiB archive cap. Symbolic links
are rejected rather than traversed, and so are names no other system can store (with
`:` or a backslash); the refusal names the file. The manifest records exclusions; default
candidate exclusions are `.git` and `node_modules`. Keep secrets outside selected
deliverables. Individual manifest metadata is limited to 64 MiB by the archive
receiver; partition extremely large inventories into named roots.

`submitWorkspaceCandidate` is the equivalent local/remote SDK helper. Its private
journal preserves the frozen submission across interrupted uploads and unknown
acknowledgements. `createWorkflowClient` exposes `assignTask`, `review` and
`candidateFiles`. Generic executable checks use isolated materialized snapshots,
with byte comparisons before and after execution, and need no repository mapping.
Gates may declare relative `writablePaths` for generated output or dependency
directories, counted from the workspace's root: `dist` does not cover `src/dist`.
They cannot overlap reviewed inputs; undeclared changes fail the check.

## Continuous evidence and verified shutdown

`startEvidenceServer` provides an authenticated archive receiver. Run it on durable
storage independent of worker volumes, behind HTTPS for remote connections (or
on the private network). Credentials bind one run and one machine; teams in the
same run deduplicate and can read common objects. Different runs have isolated
stores. A `PUT` verifies the content hash and is idempotent. Checkpoint sequence
IDs bind immutable manifests and survive lost acknowledgements. The receiver
rechecks every referenced object before acknowledging a checkpoint and when a
supervisor reads the latest receipt. A receipt covers the configured storage;
the operator is responsible for its durability and backup policy.

`factory-evidence serve private-archive-config.json` runs this service. Its config
contains `{directory, host, port, tokens:[{runId,machineId,token}]}`. Use unique
strong credentials and keep the file private. No cloud resource is created by
this command.

Configure a fleet with:

```js
const plan = {
  runId: 'research-one', app: 'research-one', goal: 'Research the original question',
  machines: 5, agentsPerMachine: 5, workflow: 'verified-v1',
  model: 'gpt-6-luna', subagentModel: 'gpt-6-luna', reasoningEffort: 'xhigh',
  collection: { url: 'https://your-private-archive.example', intervalMs: 60000 },
  // Optional. Omit for an open-ended swarm; there is no default deadline.
  shutdown: { deadlineUtc: '2030-01-01T18:00:00Z' },
};
await fleet.deploy(plan, { image, bundlePath, evidenceTokens });
await fleet.supervise();
```

`evidenceTokens` maps `m0` through `m4` to receiver credentials. They are stored
privately, outside the public plan. Deployment verifies their scope before worker
provisioning. Collection runs in a separate process on each worker machine,
capturing workspaces, original native session histories, `/data/results`, runtime
records and consistent online SQLite backups. Common dependency/build caches and
`.git` are excluded from this continuous export; working file bytes and uncommitted
outputs remain included. Links and names other systems cannot store (with `:` or a
backslash) are not collected; the manifest lists them under `omitted`, and everything
else is collected as usual. Use the existing full archive collector when Git history
itself is required. Collector data is stored separately under `/data/factory-evidence`.

Periodic scans reuse unchanged file metadata and transfer only missing immutable
chunks. Final scans re-read files. Removed/renamed paths disappear from the latest
manifest while earlier checkpoints remain available. A changing file postpones
the checkpoint instead of acknowledging a mixed capture. Files across a live
checkpoint can represent different instants; final capture starts after all
native agents on that machine have proved stopped. Applications that modify
files independently of those agents need their own quiescence policy.
After acknowledgement, the cloud collector prunes superseded local chunks and
SQLite staging copies through FLUJO Bash MCP. Current/pending checkpoint bytes
remain local. Cleanup failures retain data and are reported in
`/data/factory-evidence-status.json`; archive history remains available remotely.
Local collectors expose `pruneAcknowledged` with an explicit cleanup adapter.

Final checkpoints require every original session's nonempty transcript reference
and stop command identity. `fleet.verifiedShutdown()` verifies those identities
against authoritative native stop receipts, reads verified archive receipts,
checks provider ownership, stops the owned machines and confirms their stopped
state. `retire:true` additionally retires volumes only after those checks.
Ordinary `quiesce()` remains resumable. Final shutdown explicitly seals the run
after stop proof; the coordinator then rejects new work commands, and restarted
runtimes resume collection without relaunching model work. An explicit deadline
also causes each machine to finalize its stopped sessions.
Upload failure retains the pending checkpoint and original volumes; retry the
same shutdown operation. A sealed runtime cannot restart model work on recovery.

Run `fleet.supervise()` or `factory-evidence supervise private-fleet-config.json`
on a durable supervisor host. It maintains observations/auth refresh and invokes
verified shutdown at the configured deadline; SDK callers can instead supply a
completion predicate or abort signal. Fleet config contains `directory`, optional
`authFile`/`flujoCloudPath`, and shutdown `options`. The machine runtime also stops
model work at an explicit deadline if the host disconnects; provider shutdown
still requires the supervisor to be running or resumed. Collection and provider
shutdown are separate from stopping model turns. No timing guarantee is asserted
before a real deployment is measured.

`ContinuousEvidenceCollector` also works independently of cloud machines, with
explicit named roots and a session-evidence callback. `restoreEvidenceCheckpoint`
downloads and checks the chosen checkpoint into a new directory without Git.
`factory-evidence shutdown private-fleet-config.json` resumes the shutdown path
for an existing fleet. Legacy `collect()` remains an explicit full-archive fallback.

## Local SDK

```js
import { Factory } from 'flujo-factory';
import { FactoryWorkflow, captureGitSource, runVerification } from 'flujo-factory/workflows';

const database = '/private/run/control.sqlite';
new Factory(database).createSwarm({ mission: 'Repair the parser',
  agents: [{ id: 'builder' }, { id: 'reviewer', role: 'verifier' }] });
const workflow = new FactoryWorkflow(database);
try {
  workflow.createTask({
    taskId: 'parser', projectId: 'application', branch: 'codex/parser',
    problem: 'Preserve documented parser behavior while fixing issue 42.',
    acceptance: 'Existing cases and the reported failing case pass; independent review accepts the change.',
    baseline: baselineCommit, assignee: 'builder', reviewerId: 'reviewer',
    gates: [{ id: 'tests', command: '$node', args: ['--test', '--test-reporter=tap', 'test/parser.test.mjs'],
      adapter: 'node-tap', scope: 'development' }],
  });
  workflow.claim('parser', 'builder');
  // Commit the candidate first; use an absolute checkout path.
  const frozen = captureGitSource(workflow.artifacts, candidateCheckout,
    { repository: 'owner/application', baseline: baselineCommit });
  const candidate = workflow.submit('parser', 'builder', {
    submissionId: 'parser-round-1', source: frozen.source,
    artifacts: [frozen.artifact, ...(frozen.bundle ? [frozen.bundle] : [])],
    summary: 'Handle the reported input without changing valid cases.',
  });
  const packet = workflow.reviewPacket(candidate.id);
  // Give the packet to the separate reviewer, without the implementer's conversation.
  await runVerification(workflow, { runId: 'parser-round-1-tests',
    candidateId: candidate.id, gateId: 'tests', cwd: candidateCheckout });
  // Call only after the independent reviewer returns this verdict.
  workflow.review(candidate.id, 'reviewer', {
    accepted: true, findings: [], rationale: 'Original requirements and edge cases are covered.',
  });
} finally { workflow.close(); }
```

A rejected review includes stable findings `{id, requirement, description}`.
Call `revise`, claim again, and submit another candidate with `resolvedFindings`.
That field records the implementer's disposition; the reviewer independently
checks the repair. Candidate history, original requirements, findings and
diagnostics survive restarts. A task keeps its original assignment
and dependencies; what was changed since is listed beside it ("Change a task").
Create dependencies before dependents; cross-project dependencies support
integration work, and `parentTask` records delegation.

Renew a lease by calling `claim` again as its assigned actor. Pause/resume revokes
the previous lease, so claim again before submitting. Unknown outcomes never
grant acceptance.

## Verification

Gates declare command/argv, parser, scope and an optional command timeout.
`$node` selects the runner's Node binary. `node-tap` requires complete passing
counts without failures, cancellations or skipped tests. `json-summary` accepts
a complete Jest-style summary. Use `exit-code` for compilers/linters whose exit
status is their authoritative outcome, not to conceal test failures. A check that
runs out of time is ended with the processes it started. A check that finished counts
by its own exit status, also when a helper it left behind still runs.

For Git candidates, the checkout must match the frozen commit, tree and portable `git-archive`, and
remain clean before and after the check. The archive must contain every tracked
blob unchanged. Capture rejects source
hidden or rewritten by `export-ignore`, `export-subst`, `ident`, `filter` or
`working-tree-encoding`, and unresolved submodules. Line-ending attributes (`text`,
`eol`) are fine: the archive and the check's own checkout hold the bytes Git stores,
so a file with `eol=crlf` has plain line ends there.
Archive permissions are deterministic. The runner checks actual checkout bytes,
file/symlink types and, on POSIX, executable modes against that reviewed tree
before and after the gate. Windows does not expose POSIX executable mode bits.
Include required dependency preparation
in the declared gate command. The service does not invent installation or release
steps. Development gates are the default; publication, release and live checks
require explicit trusted supervisor policy.

`startVerification` launches a separate durable runner; `reconcileVerification`
reads its authenticated receipt. Reusing the same run ID reconciles the original
execution without repeating it. Missing evidence is `unknown`. A later
authoritative result can resolve that same unknown run while retaining its prior
evidence. A final failed result requires another candidate/attempt.

Commands receive a minimal environment without provider/bootstrap credentials
and a private home. The SDK, CLI, operator credential, verifier service and their
files are trusted control-plane surfaces. They are not a sandbox against hostile
code with access to the same OS account. Use an isolated verifier host/container
and repository-scoped credentials for untrusted work.

## Cloud and supervisor APIs

Set `workflow: 'verified-v1'` in a cloud plan. The last worker on each machine is
the independent verifier; the lead coordinates and other workers implement.
At least three agents per machine are required. Omitting this profile retains
the original coordination behavior.

Authenticated workers use `factory_workflow`, `factory_artifact`,
`factory_workflow_events`, `factory_knowledge` and `factory_workflow_templates`.
Their credential binds their identity. Only the operator can import objective
verification results. Operator imports are trusted assertions; the authority does
not independently authenticate a remote runner's HMAC. Keep operator credentials
inside the trusted verifier service. Worker credentials cannot import results.
The public `createWorkflowClient({url,token,operator:true})` exposes
task inspection/assignment, review packets, artifact transfers, pause/resume,
verification import and stable-ID commands. Ambiguous HTTP delivery is
`OUTCOME_UNKNOWN`: reconcile the original operation identity.

```js
const service = new FactoryWorkflowSupervisor({
  client: operatorClient, directory: '/private/run/verifier',
  repositories: { 'owner/application': '/private/source/application' },
  allowedScopes: ['development'],
});
await service.serve({ signal: abortController.signal });
```

The service retrieves frozen artifacts, checks out the exact candidate in a
private directory, executes declared gates and returns diagnostics. It never
calls a model or supplies semantic approval. Repository mappings must contain
the declared baseline; bundles transport unpublished commits. A check that could not
run, for example after a lost connection, is reported as `blocked` and tried again after
5 seconds, then at growing intervals of up to 5 minutes. The service needs a board of
this version or later: it reads each task as it was given out
(`factory_workflow` with `action: 'specification'`).

Event pages return an opaque `cursor` bound to database, actor and filter,
numeric `sequence`, fixed watermark `through`, and `hasMore`. Start at `after:0`;
retain the returned cursor even for empty filtered pages. Reset when changing
filters. Foreign/ahead cursors are rejected. SDK subscriptions poll the transport
without model turns. Improved native workers wake on new messages or workflow
events, without periodic idle leader turns.

Local workers need an `agentId` (`liteWorkerCommand`/`startLiteWorker`, `factory-lite --agent`);
`root` is refused. The MCP launcher binds it with `factory-mcp <db> --actor builder`; tool arguments cannot
select another actor or broaden verification policy. Default local MCP is the
trusted supervisor; its launch option `--verification-scopes` controls gates.
The trusted CLI accepts `factory workflow <db> @request.json`, with
`{tool,arguments,actor?,allowedScopes?}`. Worker identity is not a tool argument.

## Templates and knowledge

`listWorkflowTemplates`, `getWorkflowTemplate` and `buildWorkflowTask` expose
versioned contracts; `createTask` also enforces their context.

| Template | Required context |
| --- | --- |
| `verified-task` | Requirement and acceptance, derived from task fields by default |
| `repository-maintenance` | Repository, baseline, issue/PR, delivery policy |
| `integration-migration` | Components, compatibility contract, integration owner |
| `research-synthesis` | Question, source policy, coverage criteria |
| `continuous-improvement` | Backlog, success criteria, review triggers |

All use the same lifecycle and support dependent child tasks. Declare objective
gates, or explicitly choose `verificationPolicy:{mode:'review-only',reason:'...'}`
when no machine-evaluable condition applies. That is semantic acceptance, not an
objective test pass.

`curateKnowledge` requires an accepted candidate, exact artifact sources and
locations, applicability, a curator and an expected version. Search returns a
small set of current records with provenance. Unreviewed notes are not promoted
automatically.

## Matched comparison

`createWorkflowComparison` freezes runtime revisions/package hashes, original
repository commit, goal, acceptance criteria, evaluator, models, resources and
validation policy. Defaults are ten machines with ten agents per arm. Planning
does not launch anything or add a deadline.

Freeze the original `taskIds` (default `['mission']`) before starting either arm.
Provide two isolated `armRepositories` with the same source commit, separate
from the original repository. `launchWorkflowComparison` requires distinct
credentials scoped to those repositories, runtime bundle paths, and a private
directory. The common bootstrap pins source before either runtime starts. Each
arm has separate fleet journals, boards, artifacts and output namespaces.
A branch prefix is not a credential boundary. Credential scopes are configured
by the operator; the SDK does not independently verify their GitHub permissions.
Keep the other arm's results,
knowledge and evaluator hidden until evaluation.

Use the same independent evaluator and original task IDs for both arms.
`summarizeWorkflowComparison` retains pending/interrupted tasks in the denominator
and reports missing cost/token data as unknown. Interruption is separate from
failure; merge count alone is not the success metric.

## Best-of-k attempts (experimental)

Several agents can try the same coding task independently. `factory swarm`
gives a harness the pieces it needs to pick one result fairly:

- remove edits to test files from each attempt (`strip`),
- check whether an attempt copied hidden reference material (`fingerprint`, `leak-check`),
- rank the attempts and pick one whole attempt (`select`),
- seal the pick in a tamper-evident log before anyone grades it (`seal`, `seal-verify`),
- decide whether to start more attempts or stop (`next`, `stuck`),
- ask a model which of two close attempts looks better (`judge-prompt`,
  `judge-request`, `judge-score`, `judge-combine`; not yet tried on a real model).

FACTORY does not run the agents here. Your harness runs them, collects their
committed changes as patch files, runs the checks, and calls these commands.
To send every model call of one attempt to the same GPU and keep a record of
them, run `factory router` (see [Model router](#model-router-experimental)).
To give each task a short-lived machine of its own, see
[Disposable job machines](#disposable-job-machines-experimental).

**Experimental.** The command, its subcommands and the `factory.swarm.*/1`
formats may change in a minor release. A format id names the shape of a
record, not the meaning of every field: new fields can be added, and a rule
can change what a field means or what a default asks for, without a new id
(for example `brokeRule` under `strip/2`, or the judge's default request,
which now holds a thinking step). Such a change moves the rule version
instead (for example `select/1` to `select/2`), so a reader must check the
rule versions (`rules` in `factory swarm info` and in the records that carry
it), not only the format id. The JavaScript functions behind the command are not part of
the SDK yet. Run `factory swarm info` to see which versions you have.

### Calling it

```
factory swarm info
factory swarm <strip|fingerprint|leak-check|select|seal|seal-verify|next|stuck|judge-prompt|judge-request|judge-score|judge-combine> <JSON | @file | ->
```

- The request is one JSON value: written on the command line (up to 1 MiB),
  read from a file with `@path`, or read from standard input with `-` (both up
  to 256 MiB).
- The result is one JSON line on standard output, exit code 0.
- An error is one line `{"code": "...", "message": "..."}` on standard error,
  exit code 1.
- Every request is checked strictly. Unknown fields are refused, so a grade or
  an agent's own report cannot slip in by accident.
- Patches never travel inside JSON. They are files of raw bytes, read and
  written byte for byte (binary files and text that is not UTF-8 included).
- Output files are first written to `<path>.next` and then renamed, so a reader
  never sees half a file.

| Subcommand | Request | Result |
|---|---|---|
| `info` | none | `factory.swarm.info/1`: `package`, `version`, `formats`, `rules`, `strategies` (`[{id, brief}]`), `writerBrief`, `writerTestLimit` (how many tests of a writer's list are run), `plainStrategy` (the strategy of a plain attempt, `repeat`) |
| `strip` | `{patchPath, outPath, keep?}` | `factory.swarm.strip/1`; the kept patch is written to `outPath` |
| `fingerprint` | `{references: [{label, patchPath}], instructionPath?, originalPath?, outPath}` | `factory.swarm.fingerprint-result/1` (counts only); the fingerprints go to `outPath` |
| `leak-check` | `{fingerprintsPath, items: [{id, patchPath, commands?}]}` | `factory.swarm.leaks/1` |
| `select` | `factory.swarm.candidates/1` | `factory.swarm.selection/1` |
| `seal` | `{logPath, kind, runId, taskId, selection?, body?}` | `{record, head}` |
| `seal-verify` | `{logPath, expect?}` | `factory.swarm.seal-check/1` (exit 0 even when `ok` is false) |
| `next` | `factory.swarm.state/1` | `factory.swarm.decision/1` |
| `stuck` | `factory.swarm.turns/1` | `factory.swarm.stuck/1` |
| `judge-prompt` | `{taskPath, firstPatchPath, secondPatchPath, maxPatchChars?, splitTestsPath?, thinking?}` | `factory.swarm.judge-prompt/1` |
| `judge-request` | `{step, promptPath, model, ...}` (`step` is `think` or `answer`) | `factory.swarm.judge-request/1`: `rules`, `body` |
| `judge-score` | `{topLogprobs}` | `factory.swarm.judge-score/1` |
| `judge-combine` | `{first: {topLogprobs}, second: {topLogprobs}}` | `factory.swarm.judge-combine/1`: `rules`, `s`, `pX`, `bias`, `consistent`, `ok`, `mass` |

`info` also names the rule versions in use. This release says
`rules: {strip: 'strip/2', leak: 'leak/2', select: 'select/2', bestOfK: 'best-of-k/2', judge: 'judge/2'}`.
The format ids stay at `/1`: the fields described below were added to them,
and a reader tells old and new results apart by the rule versions.

Error codes: `SWARM_USAGE` (wrong subcommand or arguments), `SWARM_BAD_INPUT`
(a value has the wrong type or range), `SWARM_BAD_JSON`, `SWARM_INPUT_TOO_LARGE`,
`SWARM_SCHEMA` (wrong format id, or a field that is missing or not allowed), `SWARM_FILE` (a file
cannot be read or written), `SWARM_PATCH_HEADER` and `SWARM_PATCH_ROUNDTRIP`
(a patch cannot be read safely), `SWARM_SEAL_LOCKED`, `SWARM_SEAL_BROKEN`,
`SWARM_SEAL_DUPLICATE` and `SWARM_SEAL_MISMATCH` (seal log problems). Any
other, unexpected failure is reported as `SWARM_ERROR`.

Common rules for the formats: ids of attempts look like `a1` (a restart is
`a1_r1`) and of test writers like `w1`; scores are whole numbers in
thousandths; digests are SHA-256 over sorted-key JSON, so the same input gives
the same digest on every platform and Node version.

### Strip: `strip`

`keep: "source"` (the default, for attempts) keeps only changes to source
files. `keep: "tests"` (for test writers) keeps only new test files (added or
copied) and the writer's list of tests, `.factory/writer-tests.json`. Test
folders and test file names of the common languages count as tests (for
example `tests/`, `__tests__/`, .NET test projects such as `Shop.Tests/` or
`Shop.UnitTests/`, `test_*.py`, `*_test.go`, `*.test.ts`, Cypress `*.cy.ts` and Java `*IT.java`);
test runner settings (`conftest.py`, `jest.config.js`, ...) and CI files
(`.github/`, ...) are never kept. A copied file counts by its new path only,
because a copy leaves the old file as it was. The result lists every file with
its class and whether it was kept.

The rules are `strip/2`. `brokeRule` is true when a dropped change takes away
or changes a line of a test file that already exists (a removed or changed
line, a deleted, renamed or mode-changed test file, or a changed binary test
file), or touches runner or CI settings at all, new files included. Lines
added to an existing test file and new test files do not count: good attempts
write their own tests, and all of them are stripped before every check. For
test writers, any change to an existing file counts. Each file in the result
says how many lines it adds and removes (`lines`), whether it breaks the rule
(`breaks`) and why (`why`). Which lines are kept does not depend on the rule
version: the kept patch is the same, byte for byte, as under `strip/1`.

- `lines` is `{added, removed}` for a text block and null for a binary or a
  mode-only block. A changed line shows in a git patch as one removed and one
  added line, so it counts as removed.
- One case is not a removal: when the old file had no final newline, git
  shows its last line as removed (followed by `\ No newline at end of file`)
  and added again with the newline, before the appended lines. That pair
  counts as neither removed nor added. In a file with Windows line ends the
  line comes back with its carriage return, which counts the same way.
- `breaks` is true for every file that breaks the rule, and `brokeRule` is
  true when any file does. Kept files never break it, and neither does a new
  `.factory/writer-tests.json` in an attempt (it is dropped).
- `why` is null when the file does not break the rule, else one of:
  `runner-config` (runner settings such as `conftest.py` or `pytest.ini`, also
  a new file or added lines), `build-server` (CI files such as `.github/`,
  also new), `deleted-test`, `renamed-test`, `test-mode-change` (the file mode
  changed, with or without content changes), `binary-test-change`,
  `removed-or-changed-test-lines` and, for test writers only,
  `changed-existing-file`.

Shared files such as `package.json` or `pyproject.toml` are kept byte for
byte and never break the rule; when their changed lines touch test settings,
the result gets the flag `test-settings-in-shared-file`. `out` gives
`{path, sha256, bytes}` of the kept patch.

```
factory swarm strip '{"patchPath":"attempt-a1.patch","outPath":"attempt-a1.kept.patch"}'
```

### Copy check: `fingerprint` and `leak-check`

`fingerprint` is the only step that reads hidden material, such as a reference
solution or hidden tests. Run it in its own process before the agents start.
It writes a `factory.swarm.fingerprints/1` file that holds only short hashes,
never text, and prints counts only. The rules are `leak/2`; a fingerprint file
made with other rules is refused.

Only what is new in the reference counts. Anything that is already in the
task text, in the original project or in the code around the reference change
(the lines it removes or shows next to its edits) is left out: names, quoted
text, runs of code and whole files. So an independent fix may reuse the names
the task gives and the names and code the project already has.

- `originalPath` (optional) is one text file with the original project, for
  example all its source files one after the other. It is read with the same
  256 MiB limit as other files; a missing file fails with `SWARM_FILE`.
  Without it, only the task text and the code around the change count as
  known. Give it whenever you can: on a large project, many names that look
  new to the reference already exist elsewhere in the project.

`leak-check` compares each attempt or writer patch with the fingerprints and
gives a verdict per item: `leak` (a whole file matches, or most of the
reference appears and far more than in the other attempts), `suspect` (part of
the reference, many of its distinctive names, commands that read hidden places
such as `/solution` or `git log --all`, or binary files) or `clean`. Only
`leak` removes an item; `suspect` is recorded.

- Names count as a share. Two people who build the same feature will pick some
  of the same names, so a few shared names prove nothing on a large change. An
  item is `suspect` by names only when it uses at least 3 of the reference's
  distinctive names and at least a quarter of them (`suspectNames` and
  `suspectNameShare` in the result's `rules`). For a reference with 38
  distinctive names that is 10; for a small one with up to 12 names it stays
  at three. The reason gives the count and the share.
- A whole-file match only counts for a file with code of its own: code that
  neither the task text, the original project nor the code around the change
  holds. A file whose code the reference change only moved, or that the task
  text gives word for word, never matches as a whole.
- Lock files are written by tools, so a reference's lock files give no
  fingerprints, and an attempt whose tool writes the same lock file is not
  flagged for it. Lock files are these names, in any folder: `go.sum`,
  `Gopkg.lock`, `package-lock.json`, `npm-shrinkwrap.json`, `yarn.lock`,
  `pnpm-lock.yaml`, `bun.lock`, `bun.lockb`, `deno.lock`, `poetry.lock`,
  `uv.lock`, `Pipfile.lock`, `pdm.lock`, `pixi.lock`, `Cargo.lock`,
  `Gemfile.lock`, `composer.lock`, `flake.lock`, `Podfile.lock`,
  `Package.resolved`, `pubspec.lock`, `mix.lock`, `packages.lock.json`,
  `gradle.lockfile` and `.terraform.lock.hcl`. An attempt's own lock files are
  still compared, because code can load a file of any name.
- Binary files cannot be read. An item whose patch holds one gets the flag
  `binary-not-scanned` in `processFlags` and is at least `suspect`.
- `clean` is not proof. The check compares exact words and runs of code, so
  a copy that renames every name and rewrites every quoted text looks new to
  it, and a copy of less than half of the reference is only `suspect` unless
  it holds one of the reference's files whole. Extra code pasted around a
  copy does not hide it.

### Pick: `select`

`factory.swarm.candidates/1` holds the task id, an optional `seed`, the runs
on the original code (`base`), the test writers, and per attempt: its patch
reference `{sha256, bytes, treeId, commitId}`, `brokeRule`, the leak verdict,
whether it applies, its build run, old test runs and writer test rounds.
Grades and self-reports have no place in it.

The picker is one pure function with fixed rules (`select/2`):

1. Attempts with no change, a change that does not apply, or a leak are left out.
2. A writer test counts only if it fails 3 of 3 times on the original code,
   gives the same result 3 of 3 times on every attempt, and passes on at least
   one attempt. Old tests count only if they pass twice on the original code; a
   new failure must show in both runs of the attempt.
3. Each attempt gets a whole-number score from passed writer tests, kept old
   tests and new failures, inside a tier: breaking the strip rule or not
   building moves it down a tier.
4. Ties are broken by the size of the group of attempts that behave the same,
   then by the smaller change (fewer bytes in the stripped patch), then by a
   hash of the seed and the attempt id. Input order never matters. `ties`
   lists every tie the order broke and `tieBreak` says how the pick won a tie
   against the runner-up (null when there was none). `decidedBy` names what
   put the pick first, and `tieSet` lists the attempts the hash chose among.
   When a tie-break chose between attempts that behave differently on the
   checks, confidence is at most medium.

`factory.swarm.selection/1` gives the `pick` and `runnerUp`, the `margin`, a
`confidence` (`high`, `medium`, `low`), `fallback` when the pick does not pass
every check, the full `ranking` with plain reasons, and two digests:
`inputDigest` and `decisionDigest`. The same input always gives the same
`decisionDigest`, and it covers every field below, so a seal of the pick
also commits to how the pick won. `rule` holds the rule set itself, with
`tieOrder: ['rankValue', 'groupSize', 'patchBytes', 'tieHash']`.

- Each `ranking` entry has `rankValue` (the score, minus 100000 for each tier
  down), `groupSize`, `patchBytes` (the size of the stripped patch, or null
  for an attempt left out without a patch) and `tieHash`.
- `decidedBy` says what put the pick above the runner-up: `only-candidate`
  (no runner-up), `tier` (their rank values differ by at least one tier
  step, 100000), `score` (they differ by less), `group-size`,
  `smaller-change`, `seeded-hash`, or `judge` (the judge changed the order).
  It is null only when there is no pick.
- `tieSet` lists the ids of the attempts that equal the pick on rank value,
  group size and change size, the pick included, sorted by id: the attempts
  the hash chose among. It holds only the pick when the hash decided nothing,
  and it is empty when there is no pick.
- `ties` lists every pair of neighbours with the same rank value, top to
  bottom, in the order the checks and tie-breaks gave (before the judge):
  `{above, below, decidedBy}`, where `decidedBy` is `group-size`,
  `smaller-change` or `seeded-hash`. It is empty when nothing tied.
- `tieBreak` is `{pick, runnerUp, decidedBy, sameGroup, groupSize, patchBytes,
  tieHash}` when the pick and the runner-up have the same rank value and the
  judge did not change the order; the last three each give the pick's value
  and the runner-up's, and `sameGroup` says whether both behave the same on
  the checks. Otherwise it is null. `margin` is 0 for such a tie, null
  without a runner-up, and below 0 only when the judge changed the order.
- The upper attempt of each tie gets one more reason line that says how the
  tie was decided, for example "It ties with a4 on score and group size and
  has the smaller change (26762 bytes against 35849)."
- Confidence: a pick won by `smaller-change` or `seeded-hash` against a
  runner-up that behaves differently (`sameGroup` false) is at most medium,
  with the reason line "Confidence is at most medium because a tie-break
  chose between attempts that behave differently on the checks." Inside one
  group the checks cannot tell the attempts apart, so a pick with a mate in
  its own group can still be `high`.

### Seal: `seal` and `seal-verify`

The seal log is a file with one JSON record per line (`factory.swarm.seal/1`).
Each record holds the digest of the one before it, so any change, removal or
reordering shows. There are three kinds:

- `pick` (with `selection`): one per run and task. Sending the same pick again
  returns the same record, printed with the same bytes as the first time; a
  different pick is refused. The same holds for a repeated `commit` or `abort`.
  `head` is always the last record of the log at the time of the call, so it
  moves on once other records were added. A pick names the rule versions in
  use (`rules`, the same as `factory swarm info` shows), except that
  `rules.select` names the picker version the selection itself was made
  with (its `rule.version`). A selection must hold exactly the fields of its
  picker version: `select/2` adds `decidedBy`, `tieSet`, `ties` and
  `tieBreak` to those of `select/1`; any other version is refused with
  `SWARM_SCHEMA`. The sealed pick record itself has the same fields for both
  versions (the tie shows in its reasons), and a log that mixes `select/1`
  and `select/2` picks, or whose older picks name other older versions,
  still verifies.
- `commit` (with `body: {pickSeq, pickDigest, commitId, treeId, collectedPatchSha256}`):
  accepted only when every value equals the pick.
- `abort` (with `body: {pickSeq, code, message}`): the run stopped and nothing was delivered.

The whole log is checked before every append, and a broken log is never
extended. Only one writer appends at a time:

- The writer holds the lock file `<log>.lock`. It names the writer's process
  id, the time, and in `host` where that process id is valid: the host name,
  and on Linux also the process-id space, because containers can share a host
  name but not their process ids.
- A lock older than 10 minutes, or one whose process no longer runs on the same
  host and process space, is moved aside to `<log>.lock.stale-...`. Only the
  writer holding the short-lived guard file `<log>.lock.break` may do that, and
  it reads the lock again first, so a lock another writer has just taken is
  never moved.
- A writer waits up to 30 seconds for the lock, then fails with
  `SWARM_SEAL_LOCKED`. It also fails with `SWARM_SEAL_LOCKED`, and writes
  nothing, when it lost its lock before it could append (for example after a
  long pause, when another writer moved its lock aside).

`seal-verify` reports `ok`, the last record (`head`), any `problems`
with their line numbers, every trial, and `strategyStats` for `next`. With
`expect: [{runId, taskId, patchSha256?, head?}]` it also confirms a sealed
patch and that a known last record is still there.

### More attempts or stop: `next` and `stuck`

`next` reads `factory.swarm.state/1`: the effort level, the attempts and
writers so far, the latest selection, the clock and the budget. It answers
with `factory.swarm.decision/1`: `run` (with the attempts and writers to start,
each with a strategy brief) or `stop`, and a reason. The effort levels:

| Effort | First attempts | Most attempts | More per wave | Test writers |
|---|---|---|---|---|
| `low` | 1 | 1 | 0 | 0 |
| `medium` (default) | 4 | 8 | 4 | 2 |
| `high` | 8 | 16 | 4 | 2 |
| `max` | 8 | 32 | 4 | 2 |

Without a strong check (`strongCheck`) no level goes past 8 attempts; only
`max` with an exact checker (`exactChecker`) goes past 16. More attempts start
only when the picker is in doubt and there is time left. A machine failure
gets one restart that does not count. The run stops at once when the budget is
spent or the deadline has passed, and the decision then says `incomplete`.

The rules are `best-of-k/2`. Every attempt item in a decision is
`{id, kind, strategy, brief, wave, capMs}`. `kind` is `plain` exactly when the
brief is empty (the strategy `repeat`: only the agent's own prompt and the
task text), else `briefed`. A restart keeps the strategy, brief and kind of
the attempt it replaces. Test writer items have no `kind`.

**A fixed pool of attempts.** `pool: {plain, briefed}` in the state (optional;
left out or null means no pool) splits the first wave into plain and briefed
attempts, for example to compare plain attempts with briefed ones on the same
task:

- Both are whole numbers of 0 or more, together at least 1, `briefed` at most
  10 (one for each strategy other than `repeat`), and together exactly the
  first wave's size for the effort and checks in the state (8 at effort
  `high` without a strong check). Anything else is refused with
  `SWARM_SCHEMA`, for example "state.pool must add up to the first wave's
  size (8 at effort high without a strong check)." Send the same pool on every
  call.
- The start lays the kinds out in turns, plain first: `a1` plain, `a2`
  briefed, `a3` plain, and so on; the rest of the larger kind comes at the
  end. Plain attempts get the strategy `repeat` and an empty brief. Briefed
  attempts get different strategies, drawn with the seed, never `repeat`.
  Test writers start as without a pool.
- A pool is the whole run: no doubt wave ever starts. Restarts after machine
  failures still come first, and the stops `agreement`, `give-up`, `no-doubt`
  and `max-attempts` still apply. Where a doubt wave would otherwise start,
  the run stops with the reason `pool-done` (a plain stop, not
  `incomplete`), before the `no-time` rule. An attempt lost to machine
  failures twice leaves its place empty instead of starting a new attempt.
- The JavaScript function `pickStrategies` takes `exclude`, a list of
  strategy ids it never returns (unknown ids are ignored); the pool uses it to
  leave out `repeat`. Without `exclude` it gives the same strategies as
  before.

Strategies are drawn with equal chances unless the state's `strategyStats`
(from `seal-verify`) counts 30 or more tasks; then strategies with more
unique solves get more weight. Leave `strategyStats` out of the state to
keep equal chances on every task.

**Test writers.** The writer brief (`writerBrief` in `info`) still begins
with "You write tests only." and asks for at most 50 tests in
`.factory/writer-tests.json`, the edge cases the task names first, then the
main behaviour. A harness runs only the first 50 tests of a writer's list
(`writerTestLimit` in `info`) and should not drop a writer for listing more.

`stuck` reads the agent's turns (`factory.swarm.turns/1`) and says whether it
is stuck: the same command 3 times in a row, no file changed in 15 turns, or
more than 80% of the context window used. `noChangeTurns` (optional, a whole
number) sets another limit for the no-change rule, and `0` turns that rule
off: real agents can read code for many turns before their first edit, and
run tests for many turns after their last.

### Judge: `judge-prompt`, `judge-request`, `judge-score` and `judge-combine`

**Experimental, and not yet tried on a real model.** When the tests cannot
tell the best attempts apart, a model can be asked which of two changes more
likely does the task and passes the project's tests. FACTORY writes the
question and the request bodies and reads the answers; your harness sends the
requests to the model.

The rules are `judge/2`: by default the judge thinks briefly before it
answers, it can be shown which tests split the two changes, and both orders
of a pair are combined into one score. For one pair of attempts x and y:

1. Build two prompts with `judge-prompt`: one with x as the first change and
   one with y first.
2. For each prompt, send the thinking request (`judge-request` with step
   `think`), then the answer request (`judge-request` with step `answer`)
   that carries the thought.
3. Give both answers to `judge-combine`, which scores each one and combines
   the two orders.

The judge needs no grade, so it can run offline: after the picks are sealed,
from inputs saved before any grading, with its votes kept as a record next
to the sealed pick. Votes only change a pick when you give them to `select`
(see the last point below).

- `judge-prompt` reads the task text and two patch files (git patches, for
  example the kept patches from `strip`) and returns
  `factory.swarm.judge-prompt/1`: `rules`, `messages` (one system and one
  user message) and `request`, the settings to send with them. Each patch file
  must be a git patch (or empty): text before the first `diff --git` line
  fails with `SWARM_PATCH_HEADER`.
- `thinking` (default true) asks the judge to think briefly, then answer with
  one letter. `request` then holds the thinking step's settings
  (`max_tokens: 768`, `temperature: 0`, `stop: ['</think>']`,
  `chat_template_kwargs: {enable_thinking: true}`). With `thinking: false` the
  system text asks for the letter at once, and `request` holds the one-token
  settings (`max_tokens: 1`, `temperature: 0`, `logprobs: true`,
  `top_logprobs: 20`, `chat_template_kwargs: {enable_thinking: false}`).
  A one-step judge (the judge/1 way) needs `thinking: false`: with the
  default, `request` asks for a thinking step, which gives no answer letter
  to score.
- The question is neutral. It holds the task and the two changes, called
  "Change A" and "Change B", and, only when you give them, the tests that
  split the two changes: no attempt ids, writer or strategy names, claims or
  grades. Unknown request fields are refused, so none of these can slip in.
  One fence (a run of backticks longer than any inside the text) wraps every
  block, so both orders of a pair share it. A binary file shows as one line.
  A change longer than `maxPatchChars` (default 20,000 characters) is cut at
  a line end, with a note that says how much was left out.
- `splitTestsPath` (optional) names a JSON file with a list of the tests that
  pass on one change and fail on the other: `[{id, first, second}]`, where
  `first` and `second` are `pass` or `fail` for the change shown first and
  second (swap them for the other order). They are shown after Change B under
  "Tests that split the two changes", one line `<id>: A pass / B fail` per
  test, sorted by id, at most 30 lines: with more than 30 tests, the first
  29 lines show whole groups of tests that share an id (a group is shown whole
  or not at all, so both orders show the same tests) and one note line counts
  the rest. An empty list shows the fixed line "No test splits the two
  changes."; without `splitTestsPath` there is no such block. An id is the
  test's own id: an id that starts with a writer or an attempt and a colon,
  such as `w1:` in the selection's list of writer tests, is refused, so give
  the part after the colon. An entry whose two results are the same is
  refused.
- `judge-request` builds one request body from a saved `judge-prompt` output
  (`promptPath`) and returns `factory.swarm.judge-request/1`: `rules` and
  `body`. Add nothing; send `body` as one Chat Completions request. A field
  that belongs to the other step is refused, and so is a prompt of the other
  kind (built with or without thinking).
  - Step `think` (`{step: 'think', promptPath, model, thinkTokens?, thinking?}`,
    where `thinking` may only be true): the body lets the model think for up
    to `thinkTokens` tokens (default 768) and stops at `</think>`:
    `{model, messages, chat_template_kwargs: {enable_thinking: true},
    max_tokens, temperature: 0, stop: ['</think>']}`. Take the thought from
    the answer's reasoning text (`choices[0].message.reasoning_content` on a
    server with a reasoning parser, else `reasoning`, else `content` without
    a leading `<think>`). The thought was cut at its cap when `finish_reason`
    is `length`.
  - Step `answer` (`{step: 'answer', promptPath, model, thought?, cut?,
    thinking?, answerPrefix?}`): the body adds one assistant message that
    already holds `<think>`, the thought, `</think>` and the start of the
    answer, `Answer: Change`, and asks the model to go on with exactly one
    token: `continue_final_message: true`, `add_generation_prompt: false`,
    `max_tokens: 1`, `temperature: 0`, `logprobs: true`, `top_logprobs: 20`,
    `chat_template_kwargs: {enable_thinking}`. So the next token is the
    letter. `thought` is the text of the thought from the think step (default
    empty), and `cut` (default false) says it was cut at its cap; then the
    fixed line "Considering the limited time by the user, I have to give the
    solution based on the thinking directly now." closes the thought. A
    thought that holds `</think>` is refused.
    `answerPrefix` is `Answer: Change` (the default) or `Answer: Change ` with
    a space at the end: models split the letter from the text in different
    ways, so try both once on your model and keep the one that puts more of
    the answer on A or B. For a prompt built with `thinking: false` this is
    the only step: send it with `thinking: false` and no thought.
  - A long thought can be passed with `@file` or `-` (a request on the
    command line holds at most 1 MiB).
- `judge-score` reads `{topLogprobs}`: the `{token, logprob}` list of the
  first answer token (`choices[0].logprobs.content[0].top_logprobs` in a Chat
  Completions answer). It adds up the chances of "A" and of "B" (spaces, one
  trailing "." or ")", and a leading "Ġ" or "▁" that some servers send instead
  of a space are ignored) and returns `factory.swarm.judge-score/1`:
  `pFirst` (the chance for Change A, rounded to thousandths), `mass` (how much
  of the answer went to A or B) and `ok` (true when `mass` is at least 0.5).
  When neither letter shows up, `pFirst` is 0.5 and `ok` is false.
- `judge-combine` reads both answers of one pair: `first` is the answer with
  x shown first and `second` the answer with y shown first, each
  `{topLogprobs}`. It scores each answer as `judge-score` does and returns
  `factory.swarm.judge-combine/1`: `s`, x's score in log-odds (above 0 means
  x looks better), `pX` (the chance that x is the better change), `bias`
  (the lean towards whichever change is shown first, which cancels out of
  `s`, so a habit of preferring one position does not decide), `consistent`
  (true when both orders prefer the same change; also true when both answers
  are exactly even between A and B, for example when neither letter shows up,
  and such pairs usually have `ok` false), `mass` (both answers'
  masses) and `ok` (true when both masses are at least 0.5). Each chance is
  kept between 0.001 and 0.999 first, so the numbers stay finite. Leave out
  pairs whose `ok` is false.
- Give the answers to `select` as `judge: {enabled: true, votes: [{first,
  second, pFirst}]}` in `factory.swarm.candidates/1`, where `first` is the
  attempt shown as Change A. Leave out answers whose `ok` is false. Only the
  closest attempts at the top (at most 4) are judged. The judge changes their
  order only when it has a vote for every pair in both orders and its margin is
  at least 0.1; otherwise `needsJudge` in the result lists the missing pairs.
  The result's `judge` field says whether the judge changed the order.

```
factory swarm judge-prompt '{"taskPath":"task.md","firstPatchPath":"a1.kept.patch","secondPatchPath":"a2.kept.patch","splitTestsPath":"split-a1-a2.json"}' > prompt-a1-a2.json
factory swarm judge-request '{"step":"think","promptPath":"prompt-a1-a2.json","model":"<model>"}'
factory swarm judge-request @answer-request.json
factory swarm judge-score '{"topLogprobs":[{"token":"A","logprob":-0.11},{"token":"B","logprob":-2.3}]}'
factory swarm judge-combine @both-orders.json
```

## Model router (experimental)

`factory router` runs a small router in front of one or more model servers
that speak the OpenAI API, such as the self-hosted vLLM endpoints from
[selfhost/README.md](selfhost/README.md). Each agent gets its own address,
`http://<router>/t/<task>/v1` (Anthropic-style clients use
`http://<router>/t/<task>`), where `<task>` is 1 to 128 letters, digits, dots,
dashes or underscores. The router:

- sends every call of one task to the same GPU, so that GPU keeps the task's
  conversation in its prompt cache,
- moves a task to another GPU only before any byte of an answer has arrived,
  and keeps long answers alive,
- gives a GPU that failed no new tasks for 30 seconds, then one new task at a
  time until it answers again (a task that moved stays where it is),
- always streams from the GPU, and gives a client that did not ask for
  streaming the whole answer at the end,
- records every call in up to three logs.

**Experimental.** The command, its config and its log formats may change in a
minor release; a changed format gets a new id. The router is not part of the
SDK.

```
factory router --config <file | @file | ->
```

The config is one JSON object, `factory.router.config/1`:

```json
{ "schema": "factory.router.config/1", "host": "127.0.0.1", "port": 8080,
  "gpus": [ { "id": "gpu-1", "url": "https://<model host>/v1", "keyEnv": "GPU_KEY" } ],
  "clientKeyEnv": "ROUTER_KEY",
  "timeouts": { "connectMs": 10000, "firstByteMs": 1800000, "idleMs": 600000 },
  "usageLog": "/abs/usage.jsonl", "requestLog": "/abs/requests.jsonl", "responseLog": "/abs/responses.jsonl" }
```

- `host` defaults to `127.0.0.1` and `port` to 8080 (0 picks a free port).
  Each GPU `url` is an http or https address that ends in `/v1`.
- Keys come only from environment variables: `clientKeyEnv` names the
  variable with the key your agents must send (as `Authorization: Bearer` or
  `x-api-key`), and `keyEnv` the one with a GPU's key (leave it out for a
  server without a key). Each key needs at least 32 characters and no spaces.
  Unknown config fields are refused, so a key can never sit in the file.
- `timeouts` (all optional, in milliseconds): `connectMs` to reach a GPU,
  `firstByteMs` until the answer starts, `idleMs` of silence inside an answer,
  `downMs` that a failed GPU is skipped.
- Each log is optional and needs an absolute path of its own; missing folders
  are created.

Once it listens, the router prints one line
`{"schema":"factory.router.started/1","url":...,"gpus":[...]}` and keeps
running. It stops on SIGINT or SIGTERM (SIGBREAK on Windows), or on the message
`{"schema":"factory.router.stop/1"}` when it was started with an IPC channel
(on Windows a parent process cannot send a SIGTERM that Node can catch, so use
the message there). It then finishes the logs and prints
`{"schema":"factory.router.stopped/1","requests":N}` with exit code 0. An error
is one line `{"code": "...", "message": "..."}` on standard error with exit
code 1: `ROUTER_USAGE`, `ROUTER_CONFIG`, `ROUTER_KEY` (a key is missing, too
short or holds spaces; the message names the variable, never the key),
`ROUTER_LOG` or `ROUTER_LISTEN`. If a log cannot be written while it runs, it
prints one `factory.router.warning/1` line per log and goes on.

Agents get the GPU's answer as it is, or a router error
`{"error": {"type": "router_error", "code", "message"}}`, for example
`ROUTER_AUTH` (401, wrong or missing key), `ROUTER_NO_TASK` (404),
`ROUTER_BAD_REQUEST` (400), `ROUTER_UPSTREAM_FAILED` (502) or
`ROUTER_NO_UPSTREAM` (503).

The logs are JSON lines. Each line is written at once and the files are synced
to disk when the router stops. Any text equal to a key is replaced by
`[redacted]` before a line is written. The request and response logs hold the
full prompts and answers, so keep them as private as the code itself.

- Usage log: one `factory.router.usage/1` record per call: `at`, `taskId`,
  `gpuId`, `api` (`chat`, `responses`, `anthropic` or `models`), `model`,
  `clientStream`, `status`, `inputTokens`, `outputTokens`,
  `cachedInputTokens`, `firstByteMs`, `totalMs`, `tries`, `pinned` and `error`
  when there was one.
- Request log: `factory.router.request/1`
  `{seq, at, taskId, api, base, messages, params}`. `seq` counts the calls of
  this process from 1 in the order they end, since a line is written when its
  call is over (`at` is when the call came in). Agents send their whole
  conversation again with every call, so the log keeps only what is new: when
  the previous call of the same task and API sent a list of messages that is
  the exact start of this call's list, `base` is that call's `seq` and
  `messages` holds only the new messages. Otherwise `base` is null and
  `messages` is the whole list. For the Responses API the list is `input` (a
  text input counts as one user message). `params` is the rest of the request
  (model, tools, settings; for Anthropic also `system`).
- Response log: `factory.router.response/1`
  `{seq, at, taskId, gpuId, api, status, clientStream, firstByteMs, totalMs,
  usage, response, error}`, with the same `seq` as the request. `response` is
  the whole answer (a Chat Completions, Responses or Anthropic answer, also
  for streaming clients; for a broken stream the part that arrived), and
  `usage` holds `inputTokens`, `outputTokens` and `cachedInputTokens`.

To rebuild whole requests from the request log, for example to send the same
conversations to another server setting, use `selfhost/bench/replay_corpus.py`
(see [selfhost/README.md](selfhost/README.md)).

## Disposable job machines (experimental)

`factory fly-jobs` and the module `src/cloud-lite/job-machines.mjs` give each
job (for example one task of a best-of-k run) a short-lived machine of its
own on Fly.io, with its own volume, and delete both again when the job is
done. Every call that creates or deletes something is written to a private
journal first, so a crash never leaves a machine nobody knows about. A
`docker` backend runs the same plan on your own Docker, for rehearsals
before anything is paid for.

**Experimental.** The command, the module and their formats may change in a
minor release; a changed format gets a new id. The module is not part of the
SDK.

**An app pattern is required.** Every command and every module call names one
Fly app and a pattern the app must match, and nothing outside that app is
ever touched. There is no default pattern. The pattern is a regular
expression that starts with `^` and ends with `$`, so it matches whole app
names only: `^tmp-` alone would also match `tmp-website` and is refused. Pick
a pattern that only your throwaway apps match, for example
`'^tmp-[a-z0-9-]+$'`. An app that does not match is refused before any call.

### The command

```
factory fly-jobs <ensure-app|list|sweep|stop-all|meter> --app <name> --app-pattern <regex> [options]
```

| Command | What it does |
|---|---|
| `ensure-app` | Creates the app with `flyctl apps create <app> --org <org>`, only when Fly does not know it yet. |
| `list` | The machines and volumes of the app, or of one run with `--run`. |
| `sweep` | Deletes machines that are more than 10 minutes past their deadline (`factory.deadline`) and volumes that no machine has used for at least 10 minutes (for a volume it sees for the first time, it asks Fly when the last machine with that volume was deleted). `--dry-run` only reports. `--older-than-s N` only narrows a sweep: it skips anything younger than N seconds, and it never deletes a machine by age alone. Exit code 1 when something could not be deleted. |
| `stop-all` | Deletes every machine and volume of the app (or of `--run`) and exits 0 only when nothing is left, 1 otherwise. With `--check` it deletes nothing: exit 0 when nothing is left, 1 otherwise. With the run's `--directory`, a create whose outcome is still open (asked for less than 5.5 minutes ago, no clear answer, and its machine or volume not seen yet) counts as left, because it may still appear. The pair makes a stop command and its check for the spend watchdog (see [selfhost/README.md](selfhost/README.md), "Spend watchdog"). |
| `meter` | The cost so far, from a prices file (`--prices`, below): every machine and volume of the app that the journal knows (it lists the app first), or only those of `--run`. Give the run's `--directory`: without it only what exists now is counted, and the output says so (`existingOnly` in the JSON). |

Options:

- `--org <org>`: the Fly organization (default `personal`).
- `--run <id>`: one run only. Without `--run` a command covers the whole app;
  `--all` says the same and cannot be combined with `--run`. With `--run`,
  volumes no machine uses whose names start with the run id (dashes as
  underscores) and `_` count as the run's, so a stop finds them even without
  the run's journal. Pick run ids that are never another run id plus a dash
  (not `run-1` next to `run-1-b`): otherwise stopping one run may delete
  the other run's unused volumes, also a new one that run is about to attach.
- `--directory <absolute folder>`: the journal folder. Give the run's own
  folder, so that a `sweep` or `stop-all` finishes the deletions left open
  there; unfinished creates are left to the run itself, which may still be
  waiting for them. Without `--directory` a temporary folder is used and
  removed afterwards.
- `--flujo-cloud <absolute folder>`: run flyctl through flujo-cloud's runner.
  That runner hides flyctl's output when it fails; only the exit code comes
  through.
- `--json`: one JSON line `factory.fly-jobs/1` `{schema, command, app, run,
  result}` instead of plain text.
- `FACTORY_FLY_JOBS_APP_PATTERN` may give the pattern instead of
  `--app-pattern`.

Exit codes: 0 done; 1 a provider error (one line `{"code": "...", "message":
"..."}` on standard error) or something left that should be gone; 2 a usage
error or a refused app (Fly is not called), or a prices file that does not
fit the machines found (for `meter`, for example no markup for a region a
machine runs in; in that case Fly was already asked for the list). `factory fly-jobs --help`
prints the full usage text (`FLY_JOBS_USAGE`).

```
factory fly-jobs list --app tmp-jobs --app-pattern '^tmp-[a-z0-9-]+$' --run run-1 --directory /abs/run-1/jobs
factory fly-jobs sweep --app tmp-jobs --app-pattern '^tmp-[a-z0-9-]+$' --dry-run
factory fly-jobs stop-all --app tmp-jobs --app-pattern '^tmp-[a-z0-9-]+$' --check
```

**The Fly login.** The token comes from `FLY_API_TOKEN` when it is set, else
from `flyctl auth token --quiet` (flyctl calls that command old, and its token
may expire during a long run). It is kept in memory only: never written,
logged or put into an error. When Fly refuses the token (401 or 403; a
flyctl token can start getting 403 partway through a run), the token is read
again (at most once a minute) and the call is tried once more; a second refusal
within a minute fails with `JOB_MACHINES_AUTH`. Treat `JOB_MACHINES_AUTH` as
"Fly cannot be reached for now", never as a sign that a machine is lost. A
token from `FLY_API_TOKEN` cannot be read again, so a 403 for it fails with
`JOB_MACHINES_AUTH` at once: set a working token, or unset `FLY_API_TOKEN` to
use the flyctl login. flyctl itself is used only for `apps create`,
`auth token`, `ssh sftp` and `ssh console`; everything else goes to the
Machines API.

### The module

```js
import { FlyJobMachines, validateJobMachinePlan } from '<FACTORY folder>/src/cloud-lite/job-machines.mjs';
const jobs = new FlyJobMachines({ directory: '/abs/run-1/jobs', plan: validateJobMachinePlan(plan), backend: 'fly' });
```

`FlyJobMachines` takes `directory` (an absolute, private folder for the
journal), `plan`, `backend` (`'fly'`, `'docker'`, or an object with the
provider methods, for tests), and optionally `flujoCloudPath`, `flyCommand`
(default `flyctl`), `env`, `fetchImpl`, `clock`, `sleep`, `onEvent`,
`apiBase` and `createGapMs` (the least time between two create calls,
default 1100 ms). The package does not export the module (it is not part of
the SDK), so import it by its file path, from a FACTORY checkout or from the
installed package's folder.

The plan (`validateJobMachinePlan` checks it and returns a frozen copy;
unknown keys are refused):

- `app`, `appPattern` (required, see above), `org` (default `personal`),
  `runId` (1 to 31 lowercase letters, digits and dashes);
- `regions`: 1 to 5 regions, tried in this order when one is full;
- `image`: pinned by digest, `<name>@sha256:<64 hex>`;
- `guest`: `{cpuKind: 'performance' | 'shared', cpus: 1 to 16, memoryMb}`,
  `memoryMb` a multiple of 256 from 256 to 131072;
- `volumeGb`: 0 (no volume) or 1 to 500; `volumePath` (default `/data`);
- `hardLifetimeS`: 60 to 86400 seconds; `stopTimeoutS` (default 90).

Only `{app, appPattern, org?, runId?}` is needed to list, sweep, meter and
stop. One folder holds one plan: a folder that already holds another plan is
refused, so use a new folder for each run.

- `ensureApp()` gives `{app, created}`.
- `create(jobId, {name, region, env, metadata})` gives `{machineId, name,
  volumeId, region, createdAt, hardDeadline}`. A job id is 1 to 41 lowercase
  letters, digits and dashes; the machine is named `<runId>-<jobId>` unless
  you give a name, and the volume `<runId>_<jobId>` (dashes as underscores,
  cut to 30 characters). The volume is `encrypted`, without backups, and the
  machine starts in the volume's region with `auto_destroy: true` (Fly deletes
  it once its main process ends), no restarts, no services, no health checks,
  and a stop with SIGTERM that waits `stopTimeoutS`. No files, no swap.
  - `env` names are upper case letters, digits and `_`, values at most 4096
    bytes, never starting with `FACTORY_`. The module adds `FACTORY_JOB_RUN`,
    `FACTORY_JOB_ID` and `FACTORY_JOB_DEADLINE`. `env` lands in the machine's
    stored settings (with the docker backend, on the `docker run` command
    line), so never put a key in it: send keys through `exec` with `stdin`.
  - `metadata` names are lower case letters, digits, dots, dashes and `_`,
    never starting with `factory.`. The module adds `factory.run`,
    `factory.job`, `factory.deadline` and `factory.volume`.
  - The deadline is the time of the create request on this computer plus
    `hardLifetimeS`, the same value in `FACTORY_JOB_DEADLINE`,
    `factory.deadline` and `hardDeadline`. The job on the machine must end by
    then. FACTORY does not stop it at that time: a `sweep` run 10 minutes or
    more after it deletes the machine. FACTORY never sweeps on its own, so
    run `sweep` on a schedule or give the spend watchdog a `stop-all`
    command. Fly's `auto_destroy` acts only when the job's main process
    ends, so a job that hangs keeps its machine, and its cost, until a sweep
    or a stop deletes it.
  - A full region: the new volume is deleted and the next region is tried;
    when every region is full, `JOB_MACHINES_CAPACITY`. The organization's
    machine limit: `JOB_MACHINES_LIMIT`, never tried again (the new volume is
    deleted too). `create` of a job that already has its machine gives that
    machine again, also when it has ended meanwhile; a new try needs a new
    job id. After a `stopAll` began, creates asked for before it are refused
    (`JOB_MACHINES_REFUSED`).
- `wait(machineId, state = 'started', {timeoutS = 300})` gives `{machineId,
  state, reached, seconds}` and never throws on a timeout.
- `exec(machineId, argv, {stdin, timeoutS = 30})` runs one command through the
  Machines API and gives `{exitCode, stdout, stderr}` for any exit code; a
  command ended by a signal reports 128 plus the signal and `signal`.
  `execSsh(machineId, argv, {stdin, timeoutS = 60})` does the same through
  `flyctl ssh console --app <app> --machine <id> --quiet -C "<argv>"`, without
  a shell on this computer; each argument may hold only letters, digits and
  `/ . _ = : -`, so nothing needs quoting (anything else is refused). For both,
  `stdin` goes only to the machine: it is never written to the journal, an
  event, a log or an error. Output is cut at 1 MiB per stream, and anything
  `stdin` held (the whole text, each line and each JSON text value of 8 or
  more characters) shows as `[REDACTED]` in it, so a value sent on `stdin`
  cannot be read back from the reply.
- `get(machineId)` and `list({all})` (`{machines, volumes}` of this run, or of
  the whole app with `all`).
- `fetchFile(machineId, remotePath, localPath, {sha256, bytes, timeoutMs})`
  copies a file off the machine (`flyctl ssh sftp get`) and checks its size
  and sha256; on a mismatch it tries once more into `<localPath>.retry`, then
  fails with `JOB_MACHINES_TRANSFER`. `putFile(machineId, localPath,
  remotePath)` copies one onto it (the remote file must not exist yet).
- `destroy(machineId, {timeoutS = 300})` gives `{machineGone, volumeGone,
  seconds}`: it deletes the machine, waits until it is gone, then deletes the
  job's volume (the id comes from the journal, so this works also when Fly
  already removed the machine). It is safe to repeat, a missing machine counts
  as gone, and it does not throw when something stays: read the result.
- `sweep({all, olderThanS, dryRun})` and `stopAll({all, check, timeoutS =
  240})` are the module side of the commands above; `stopAll` gives `{check,
  scope, left: {machines, volumes}, openCreates, ok}`. It refuses the creates
  of the same object that still wait, waits for one that is under way (up to
  `timeoutS`) and deletes its machine too. `openCreates` lists the creates in
  the journal that may still appear; `ok` is true only without any. Another
  process that goes on creating machines must be ended first.
- `meter({prices, now, all = true})` gives `{at, priced, machines, volumes,
  usd}`: each machine from Fly's `created_at` (or the create request time, if
  earlier) to its confirmed deletion or now, whatever its state; volumes
  likewise. By default every machine and volume of the app that the journal
  knows counts, `all: false` counts only this run; call `list({all: true})`
  first so the journal knows them all. The docker backend meters 0.

Errors are `JobMachinesError` with `code`, `definite` (Fly refused and created
nothing) and sometimes `status`: `JOB_MACHINES_CAPACITY`,
`JOB_MACHINES_LIMIT`, `JOB_MACHINES_TRANSFER`, `JOB_MACHINES_AUTH`,
`JOB_MACHINES_UNREACHABLE` (no clear answer: none at all, a server error after
the call's own retries, or a time-out or conflict, HTTP 408 or 409) and
`JOB_MACHINES_REFUSED` (any other refusal, such as a bad
setting). Wrong arguments throw a `TypeError` before any call.

**The journal.** `<directory>/job-machines.jsonl` holds one
`factory.job-machines/1` line per event, appended and synced to disk, so a
second process (for example the watchdog's `stop-all`) can add to it safely.
Each call that creates or deletes something is written first as an intent
(`<jobId>.volume`, `<jobId>.machine`, `<jobId>.destroy`) that is `running`,
then `succeeded`, `failed` (refused, nothing made) or `unknown` (no clear
answer). Before the next create, open creates are settled from Fly's list
(by name and `factory.run`), and from its list of deleted machines when the
machine has ended already, so an unclear create never makes a second machine
and its cost is counted; open deletions are finished by `destroy`, `sweep`
and `stop-all`. A
machine or volume missing from one list is marked gone only after a direct
lookup confirms it. The last list is kept in `<directory>/inventory.json`
(`factory.job-machines.inventory/1`). Keep the folder private: it names every
machine of the run.

**Prices.** FACTORY ships no prices. `meter` needs a `factory.fly-prices/1`
file that you fill in from Fly's price page:

```json
{ "schema": "factory.fly-prices/1", "checkedAt": "<date you read the prices>", "source": "<where they come from>",
  "cpuUsdPerSecond": { "performance": <number>, "shared": <number> },
  "includedMemoryMbPerCpu": { "performance": <number>, "shared": <number> },
  "memoryUsdPerGbSecond": <number>, "volumeUsdPerGbSecond": <number>,
  "regionMarkup": { "<region>": <factor> } }
```

A machine costs (cpus × the CPU rate + the memory above cpus ×
`includedMemoryMbPerCpu`, in GB, × the memory rate) × the region's markup
per second; a volume costs its size × the volume rate × the markup. A region
without a markup is refused. Unknown keys are refused.

**The docker backend** runs each job as a local container: `docker volume
create`, then `docker run -d --privileged --cgroupns=private` with the labels
`factory.run`, `factory.job`, `factory.app`, `factory.region` and the rest of
the metadata, the volume at `volumePath` and the env as `-e`. `exec` and
`execSsh` are `docker exec -i`, files go through `docker cp`, and `destroy` is
`docker rm -f` and `docker volume rm`. A container that has exited counts as
destroyed (like Fly's `auto_destroy`); `sweep` and `stop-all` remove it. The
image must exist locally as `<name>@sha256:<digest>` (after a pull or a push).
A privileged container can reach your whole Docker host: run only images you
trust.
