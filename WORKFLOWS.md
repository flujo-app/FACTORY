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
  requires declared executable gates.
* `factory_submit_workspace`: selected relative paths, task ID, stable submission
  ID and summary. The local MCP freezes bytes, uploads missing work across retries,
  renews the claim and submits the same candidate. Use a new submission ID for edits.
* `factory_candidate_files`: list or read bounded ranges of the immutable files.
* `factory_review`: exact candidate ID, boolean verdict, rationale and any findings.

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
are rejected rather than traversed. The manifest records exclusions; default
candidate exclusions are `.git` and `node_modules`. Keep secrets outside selected
deliverables. Individual manifest metadata is limited to 64 MiB by the archive
receiver; partition extremely large inventories into named roots.

`submitWorkspaceCandidate` is the equivalent local/remote SDK helper. Its private
journal preserves the frozen submission across interrupted uploads and unknown
acknowledgements. `createWorkflowClient` exposes `assignTask`, `review` and
`candidateFiles`. Generic executable checks use isolated materialized snapshots,
with byte comparisons before and after execution, and need no repository mapping.
Gates may declare relative `writablePaths` for generated output or dependency
directories. They cannot overlap reviewed inputs; undeclared changes fail the check.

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
outputs remain included. Use the existing full archive collector when Git history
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
diagnostics survive restarts. Tasks freeze their assignments and dependencies.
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
status is their authoritative outcome, not to conceal test failures.

For Git candidates, the checkout must match the frozen commit, tree and portable `git-archive`, and
remain clean before and after the check. The archive must contain every tracked
blob unchanged. Capture rejects source
hidden or rewritten by `export-ignore`/`export-subst`, and unresolved submodules.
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
the declared baseline; bundles transport unpublished commits.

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
- ask a model which of two close attempts looks better (`judge-prompt`, `judge-score`; not yet tried on a real model).

FACTORY does not run the agents here. Your harness runs them, collects their
committed changes as patch files, runs the checks, and calls these commands.
To send every model call of one attempt to the same GPU and keep a record of
them, run `factory router` (see [Model router](#model-router-experimental)).

**Experimental.** The command, its subcommands and the `factory.swarm.*/1`
formats may change in a minor release. A changed format gets a new id (for
example `factory.swarm.selection/2`), so old readers fail clearly instead of
reading it wrong. The JavaScript functions behind the command are not part of
the SDK yet. Run `factory swarm info` to see which versions you have.

### Calling it

```
factory swarm info
factory swarm <strip|fingerprint|leak-check|select|seal|seal-verify|next|stuck|judge-prompt|judge-score> <JSON | @file | ->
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
| `info` | none | `factory.swarm.info/1`: `package`, `version`, `formats`, `rules`, `strategies` (`[{id, brief}]`), `writerBrief` |
| `strip` | `{patchPath, outPath, keep?}` | `factory.swarm.strip/1`; the kept patch is written to `outPath` |
| `fingerprint` | `{references: [{label, patchPath}], instructionPath?, originalPath?, outPath}` | `factory.swarm.fingerprint-result/1` (counts only); the fingerprints go to `outPath` |
| `leak-check` | `{fingerprintsPath, items: [{id, patchPath, commands?}]}` | `factory.swarm.leaks/1` |
| `select` | `factory.swarm.candidates/1` | `factory.swarm.selection/1` |
| `seal` | `{logPath, kind, runId, taskId, selection?, body?}` | `{record, head}` |
| `seal-verify` | `{logPath, expect?}` | `factory.swarm.seal-check/1` (exit 0 even when `ok` is false) |
| `next` | `factory.swarm.state/1` | `factory.swarm.decision/1` |
| `stuck` | `factory.swarm.turns/1` | `factory.swarm.stuck/1` |
| `judge-prompt` | `{taskPath, firstPatchPath, secondPatchPath, maxPatchChars?}` | `factory.swarm.judge-prompt/1` |
| `judge-score` | `{topLogprobs}` | `factory.swarm.judge-score/1` |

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
`brokeRule` is true when a dropped change edits, deletes or renames a file that
already exists (for an attempt, a test file; for a writer, any file), or touches
runner or CI settings at all. New files that are dropped do not count: good
attempts write their own tests. Shared files such as `package.json` or
`pyproject.toml` are kept byte for byte; when their changed lines touch test
settings, the result gets the flag `test-settings-in-shared-file`. `out` gives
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

The picker is one pure function with fixed rules (`select/1`):

1. Attempts with no change, a change that does not apply, or a leak are left out.
2. A writer test counts only if it fails 3 of 3 times on the original code,
   gives the same result 3 of 3 times on every attempt, and passes on at least
   one attempt. Old tests count only if they pass twice on the original code; a
   new failure must show in both runs of the attempt.
3. Each attempt gets a whole-number score from passed writer tests, kept old
   tests and new failures, inside a tier: breaking the strip rule or not
   building moves it down a tier.
4. Ties are broken by the size of the group of attempts that behave the same,
   then by a hash of the seed and the attempt id. Input order never matters.

`factory.swarm.selection/1` gives the `pick` and `runnerUp`, the `margin`, a
`confidence` (`high`, `medium`, `low`), `fallback` when the pick does not pass
every check, the full `ranking` with plain reasons, and two digests:
`inputDigest` and `decisionDigest`. The same input always gives the same
`decisionDigest`.

### Seal: `seal` and `seal-verify`

The seal log is a file with one JSON record per line (`factory.swarm.seal/1`).
Each record holds the digest of the one before it, so any change, removal or
reordering shows. There are three kinds:

- `pick` (with `selection`): one per run and task. Sending the same pick again
  returns the same record, printed with the same bytes as the first time; a
  different pick is refused. The same holds for a repeated `commit` or `abort`.
  `head` is always the last record of the log at the time of the call, so it
  moves on once other records were added. A pick names the rule versions in
  use (`rules`, the same as `factory swarm info` shows); a log whose older
  picks name older versions still verifies.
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

`stuck` reads the agent's turns (`factory.swarm.turns/1`) and says whether it
is stuck: the same command 3 times in a row, no file changed in 15 turns, or
more than 80% of the context window used. `noChangeTurns` (optional, a whole
number) sets another limit for the no-change rule, and `0` turns that rule
off: real agents can read code for many turns before their first edit, and
run tests for many turns after their last.

### Judge: `judge-prompt` and `judge-score`

**Experimental, and not yet tried on a real model.** When the tests cannot
tell the best attempts apart, a model can be asked which of two changes more
likely does the task and passes the project's tests. FACTORY writes the
question and reads the answer; your harness sends the question to the model.

- `judge-prompt` reads the task text and two patch files (git patches, for
  example the kept patches from `strip`) and returns
  `factory.swarm.judge-prompt/1`: `messages` (one system and one user message)
  and `request`, the settings to send with them (`max_tokens: 1`,
  `temperature: 0`, `logprobs: true`, `top_logprobs: 20` and
  `chat_template_kwargs: {enable_thinking: false}`). Add `model` and send both
  as one Chat Completions request. Each patch file must be a git patch (or
  empty): text before the first `diff --git` line fails with
  `SWARM_PATCH_HEADER`.
- The question is neutral. It holds the task and the two changes, called
  "Change A" and "Change B", and nothing else: no attempt ids, strategy names,
  claims or test results. Unknown request fields are refused, so none of these
  can slip in. A binary file shows as one line. A change longer than
  `maxPatchChars` (default 120,000 characters) is cut at a line end, with a
  note that says how much was left out.
- Ask for both orders of every pair (A then B, and B then A), so a habit of
  preferring the first change cancels out.
- `judge-score` reads `{topLogprobs}`: the `{token, logprob}` list of the
  first answer token (`choices[0].logprobs.content[0].top_logprobs` in a Chat
  Completions answer). It adds up the chances of "A" and of "B" (spaces, one
  trailing "." or ")", and a leading "Ġ" or "▁" that some servers send instead
  of a space are ignored) and returns `factory.swarm.judge-score/1`:
  `pFirst` (the chance for Change A, rounded to thousandths), `mass` (how much
  of the answer went to A or B) and `ok` (true when `mass` is at least 0.5).
  When neither letter shows up, `pFirst` is 0.5 and `ok` is false.
- Give the answers to `select` as `judge: {enabled: true, votes: [{first,
  second, pFirst}]}` in `factory.swarm.candidates/1`, where `first` is the
  attempt shown as Change A. Leave out answers whose `ok` is false. Only the
  closest attempts at the top (at most 4) are judged. The judge changes their
  order only when it has a vote for every pair in both orders and its margin is
  at least 0.1; otherwise `needsJudge` in the result lists the missing pairs.
  The result's `judge` field says whether the judge changed the order.

```
factory swarm judge-prompt '{"taskPath":"task.md","firstPatchPath":"a1.kept.patch","secondPatchPath":"a2.kept.patch"}'
factory swarm judge-score '{"topLogprobs":[{"token":"A","logprob":-0.11},{"token":"B","logprob":-2.3}]}'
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
