# Factory qualification record

> **This is a historical record:** the qualification diary of early October 2026 (commit `d9d87c6` and the runs around it). It is no longer kept up to date and does not describe the current release. For what FACTORY does today, see the [README](../../README.md) and the [SDK guide](../../PUBLIC_SDK.md).

Updated October 3, 2026. Current qualified runtime source is
`d9d87c6ebbd05b6c82bdbf0f7c537e76eb4b9a66`. Its complete Node 24.19.0 suite passed **461/461** across
all 39 frozen test files. Actual child **48632** ran from **15:41:52.766 to
15:48:15.029 UTC**, closed 0/null signal, and reported zero failures,
cancellations, skips or todos. Focused Modal qualification passed **36/36**,
actual child **44092**, closed 0/null signal.

The coordinator rechecks the shared SpendingLedger after awaited running-stage
notifications and bound FLUJO source resolution, immediately before a new paid
SDK, direct HTTP or Flow dispatch. Five new cases use a separate actual ledger
connection: pause during prefetch and direct-generation notifications; pause or
exhaustion during awaited Flow-source resolution; and pause after an original
generation POST while its GET result and owned cleanup remain available.
The refused calls preserve their original uncertain intents and reservation
holds; ordinary replay cannot replace them.

The raw R2 full execution remains **accepted:false**: its private collector
incorrectly required exit 0 for the four native watcher children that the frozen
test intentionally stops with SIGTERM. A separate **accepted** retained-evidence
qualification verifies the actual closed 461/461 run, focused 36/36 run, genuine
SDK loopback probes (2 baseline and 20 candidate cases), the four source-bound
watcher terminations and their eight raw streams. It reproduces the collector's
assertion failure without changing or relabeling the raw record and runs no new
tests. These are same-host fixture and loopback proofs.

The first full run remains a timed-out failure after its private TEMP/TMP fixture
environment changed a negative ACL test's assumptions. The initial focused run
failed before discovery because the isolated worktree lacked dependencies. The
first retained qualification failed raw-fixture private-file handling and its
helper read-limit check. The first runtime-adoption preflight failed before
destination creation or source writes because it compared equivalent Windows
path spellings literally. A read-only diagnostic reproduced that exact failure;
the corrected helper preserves the recorded path, hash and file identity and
passed a complete nonmutating admission before adoption. All original failed
records, producers and raw outputs remain retained with their own identities.

Adoption copied exactly `scripts/modal-pilot.mjs` and
`test/modal-pilot.test.mjs`, preserved the other 138 Root tracked files byte for
byte, and retained all 140 qualified inputs under
`.factory/modal-dispatch-fence-20261003/qualified-source`. All 123 committed
non-Markdown runtime/build/test files match the qualified source after LF
normalization. The six qualification trees (initial focused failure, focused
success, failed first full run, raw second full run, failed first retained
qualification and accepted retained qualification), their producers, the failed
runtime-adopter observation, actual read-only diagnosis and nonmutating admission
were copied with an explicit relocation map before either runtime write.

The original controller remains paused at epoch **5**, revision **92**, with
budget-only policy and its original mission, 10,000-cent allocation and history.
Paid revision **19** retains four `retired-meter-pending` reservations, the full
**US$100** held, **US$0** available and unknown final billing. All original
eight-table controller and three-table paid SQL histories and main/WAL pins
remained unchanged. No admission resume, terminal task write, provider operation,
new paid reservation or paid/external model call occurred in this source adoption.

At the historical **15:16 UTC** reconciliation, original API **PID 52524** served
loaded build `8f5a940` and the updated controller. A fresh **17:26 UTC** process
and listener inspection found that PID absent and no listener on port 4344.
The source tests and source adoption establish no API health by themselves.

A separate accepted **18:35 UTC** read-only reconciliation verified the already
launched replacement **PID 29756**, parent **1040**, created at
**18:20:52.1966410 UTC**, with its exact Node executable, command line, 17 arguments
and sole `127.0.0.1:4344` listener. It serves qualified runtime
`d9d87c6ebbd05b6c82bdbf0f7c537e76eb4b9a66`. Actual authenticated snapshot, events
and Modal-journal GETs at **18:35:29.796–18:35:29.823 UTC** returned 200/no-store;
the corresponding three anonymous GETs returned 401/no-store. Complete response
projections matched retained historical evidence after removing only observation
timestamps and build identity, with the exact current paid projection substituted
into the historical Modal response. Source 140/raw runtime 123/qualified Git 123,
dependencies, all eight controller and three paid SQL tables, main/WAL pins,
three Modal journals, viewer credential/configuration and 2,194 retained proof
pins stayed unchanged. All 11 read-only Git/CIM children closed 0/null signal.

The original single-launch execution remains **accepted:false**. Its Windows
PowerShell 5 argument parser nested the expected JSON array and rejected the
process before HTTP checks; cleanup refused unverified ownership and did not
stop it. Independent read-only diagnosis confirmed the exact original process
and the corrected typed 17-element comparison. The accepted reconciliation is a
distinct receipt: it neither edits nor relabels that failure and launches, stops
or retries no server. The earlier accepted preflight used a non-listening
production handler and established no HTTP health. The current viewer exposes
read-only projections with commands disabled; provider freshness remains
`not_observed`. Controller authority remains paused at epoch 5/revision 92 and
paid revision 19 still holds the full US$100 pending final billing. This local
viewer evidence grants no task completion, paid admission or deployment readiness.

Viewer evidence under `.factory/budget-growth-activation-20261003`:

- Accepted existing-process reconciliation:
  `901c29e2091bc0f1c3ec5dec1c4496b91241e96e8c2e5a04a84a80f4a5bf9ed9`.
- Original failed single-launch execution:
  `a58b7df348ce14007b92a76e84b3c66a352262881c2b76f40417ce152114c671`.
- Independent Windows argument diagnosis:
  `4b682b20ce14261d21ee3fb55f92fa1d0a079b0222cd502f384987d79e391f5d`.
- Accepted non-listening preflight:
  `d821b5caf0f11b7813ac7b799146d3b51fd1ff8c676e8bd6a3e9199785b0c905`.

Evidence under `.factory/modal-dispatch-fence-20261003`:

- Raw second full execution (still failed):
  `3b70058451a7a0b1b6f9d1524ac9d908787f28ebd339f1759cffce29156cd110`.
- Separate accepted retained qualification:
  `e97c666f280c665d7e311098703374443d74ac1b21a74f2f96de833b9eeefa65`.
- Accepted focused execution:
  `2f0eaa8d5110306811a570649e0b979741e13b54b1e158640920af5ef5e86149`.
- Failed first full execution:
  `e34822c3520fb66ee056472090b6257efe476c12b50c7288d9c78f3c7b4d0d0d`.
- Failed first retained qualification:
  `2f33d0c706efaf1809d164422e055366d41e75b8b14dda3bdaef55f3a1f2226e`.
- Accepted runtime adoption: `a7f5b71fbdd5b53f6d876aaba82cb5bb343e8bc5e36e77a832d3af014e61e87b`.
- Source/evidence relocation map: `cab050eb5eaeb217124d68ef9d0cd7c72f906d6f781769fde87f639e20390249`.

The final synchronous ledger check closes the coordinator's asynchronous gaps;
it is not atomic with another process's later pause and does not cancel an
already dispatched SDK child or HTTP request. It is not a provider-side hard
cost cap. This increment does not prove mounted Modal weights, GPU startup,
successful Modal-backed native Flow inference, recursive cloud enrollment, independent-host
recovery or development-speed improvement. The earlier growth/Docker results
below retain their original source and image scope; they were not rerun or
relabeled for this Modal change.

## Earlier budget-only growth source qualification

Source `72aec7cd64ff7d55ba8c7cb31bf371dee8a88044`. Its complete Node 24.19.0 suite
passed **456/456**, actual child 26652, from 14:09:46.435 to 14:15:29.565 UTC,
exit 0/null signal and zero failures, cancellations, skips or todos. The focused
suite passed **60/60**, actual child 44372, exit 0/null. All 139 frozen inputs
retained their hashes throughout both runs and the final Docker build/acceptance.

Explicit factory policy schema 2 removes the cell-count and depth ceilings;
explicit capacity grant schema 2 removes the child-count ceiling. The new 23
cases exercise 1,001 authenticated SQLite fixture admissions, lifetime monetary
allocation across credential rotations, legacy finite limits, fully held shared
paid-budget refusal, retained uncertain holds, actual process races, and paused
CAS migration with exact replay, history preservation and stale-authority fencing.
Parent allocations, lifetime grant monetary ceilings and paid admission remain
enforced. Malformed or missing limits fail closed. See [BUDGET_GROWTH.md](../../BUDGET_GROWTH.md).

The local factory image is
`sha256:04b28196a596ad58ca2f0a78bf011a05082fbe4900d6f6eb5f58c1e77b11ba69`.
Actual build child 17452 and clone/broker child 14792 closed 0/null. The owned
fixture transitioned while paused from epoch 2 to 3, resumed explicitly and
issued a schema-2 grant. The packaged broker refused against the original fully
held 10,000-cent fixture ledger before a ManagedCloud attempt or Fly invocation.
Actual broker restart preserved one `not_applied` effect and the same two paid
events. Authenticated snapshot finalize captured 4,189 bytes containing five
declared workspace files plus the manifest; a fresh encrypted envelope restored
a second native worker with preserved configuration and dormant copied schedules.
Both workers exposed the inert MCP tool; zero tool calls, conversations or
schedule runs occurred. All nine owned containers and four volumes were removed,
with stopped processes exiting 0 and no OOM or forced kill. All 140 Docker
commands and 280 retained raw captures were independently reviewed.

Adoption copied exactly ten changed files, preserved 129 original files byte for
byte and retained all 139 raw inputs under
`.factory/budget-growth-20261003/qualified-source`. All 139 runtime-commit files
match qualified content after LF normalization; the ten adopted working files
also match their raw hashes. Subsequent Markdown edits leave the 123 non-Markdown
runtime/build/test files unchanged. During that source-adoption increment, the
original controller and spending main-file hashes remained unchanged and the
controller retained legacy policy. The API was neither restarted nor freshly
health-checked by that increment. Subsequent live activation is recorded below.
All US$100 remains held with zero available paid admission and final billing unknown.

Evidence under `.factory/budget-growth-20261003`:

- Full-suite witness SHA256: `b03f1ba5d8cd54891190c9345be4069264fc8442d40eabe33667da07e413c836`.
- Build witness SHA256: `5b356f5b60a1a4f418a9e13fe9d706900459dfe44279f9b2d0f49537b5024a47`.
- Clone/broker execution SHA256: `6e649dcdd1efb3b32269c2a73730321cfe8ebf77f7d325d6b0f875b4269d67f7`.

That increment establishes local policy/admission and packaged fixture behavior.
It did not establish live growth activation, successful paid deployment, GPU inference, recursive cloud
enrollment, remote shared authority or development-speed improvement.
The earlier native-cell service restart proof below applies to its recorded
runtime/image; that separate proof was not rerun on the new growth image.

## Original paused growth activation

On October 3, the original controller committed transition
`budget-growth-live-20261003` at 15:00:11 UTC, from paused legacy epoch 4/revision
91 to paused budget-only epoch 5/revision 92. Actual qualified CLI child **43788**
closed 0/null, with no timeout, overflow or recording failure. Policy schema 2
stores `growthMode: "budget-only"`, `maxCells: null` and `maxDepth: null`.
The original mission and 10,000-cent budget remain exact. All original 91 events,
all cell/task/effect/binding/integration/message rows and the schema are preserved;
only policy, epoch and one digest-bound `growth_policy_changed` event changed.

An owned-copy rehearsal first verified the actual current CLI transition/replay
and six historical-reader responses, with all four child processes closing
0/null. Exact logical replay was preserved; SQLite header counters changed at
byte offsets 27 and 95. The earlier rehearsal that required physical replay-byte
equality remains failed. Original source, control and paid main/WAL pins stayed
unchanged during both copy runs.

The original live execution receipt remains **failed** because its private
post-check omitted the CLI's `control.id: 1` field. Offline reconstruction
reproduced the exact recorded assertion-message hash. No transition retry or
restore occurred. A separate read-only reconciliation completed at **15:16:38
UTC**, with all eight owned Git/CIM children closing 0/null and four fresh
authenticated responses returning 200/no-store. The original API **PID 52524**,
created at **04:04:18.778031 UTC**, was then loaded at `8f5a940` and served epoch 5/revision
92. Full snapshot DTO comparison against retained pre-transition responses permits
only observation timestamps, revision/cursor and controller epoch changes; the
event projection preserves its original prefix and adds the bound event. Exact
eight-table SQL and current main/WAL pins stayed stable during reconciliation.

Paid revision 19 retains the same four `retired-meter-pending` reservations,
10,000 cents held, zero available admission, 30 rounded nonfinal partial cents and
null final spend. Its full three-table history and main/WAL bytes are unchanged.
All 123 non-Markdown runtime/build/test files retain their hashes. No admission
resume, task closure, API restart, live standing grant, new paid reservation,
provider call or model call occurred. The frozen O writer-guard proposal remains
undeployed; its Docker observations describe separate named-volume authorities.

The CLI atomically checks paused status, epoch and policy digest. Full historical
rows are checked before and after, rather than included in that atomic CAS.
Process observations cover configured listeners and whitelisted executables with
explicit original database arguments; worker quiescence remains unverified.

Evidence under `.factory/budget-growth-activation-20261003`:

- Accepted owned-copy rehearsal SHA256: `5308b67266c16f2aa4990c7aa628a0f6b8155145671bc6c4d2c9b83631cc72ea`.
- Original failed live execution SHA256: `00410b58842ac9f50c33dff9b60aa6bbf1662de4c122691ddeeccf659a5c7837`.
- Exact post-check diagnosis SHA256: `b93cc8924827464ad9dac510b8beb40326e76c052cafde8e757b3bcb24fe2796`.
- Accepted separate reconciliation SHA256: `cf2ba7008801431898b73c269182182fb48ce713924bc643f4aa42029f4f9fd9`.

The first read-only reconciliation remains failed because it compared two
spellings of the same Windows path literally. The corrected producer normalizes
that path while retaining exact file/hash/identity checks. Neither that correction
nor its second observation relabels the failed live execution. Live growth policy
is now activated; paid inference, recursive cloud enrollment and independent-host
recovery remain open.

## Earlier container capacity service qualification

Source `fea3d151c1a4380495094744d00a33770b1abbb5` passed the complete suite
**433/433**, actual child 40736, exit 0/null signal, with no failed, skipped,
cancelled or todo results. Its 135 frozen inputs include the production source
profile binding, broker startup, vendored ManagedCloud and pinned Fly CLI packaging.
Of the final 135 inputs, 134 retain their exact tested hashes. Only the isolated
Docker test fixture subsequently changed its unsupported GET response to 405
and added explicit read-only native MCP tool-inventory checks. Final Docker
build and acceptance qualify those final fixture bytes; the full suite was
not rerun or relabeled as covering that later delta.

The final clone/broker image is local Docker ID
`sha256:e277a4b6cad24f25f45288ce094033d432d9b89676fdff52b4116303cb49c1d1`.
Actual build child 24572 and acceptance child 37860 both closed at exit 0/null.
Authenticated bound discovery used the original native snapshot protocol to
capture and finalize a 4,191-byte archive with five declared workspace files
plus its snapshot manifest. A fresh encrypted envelope
restored a second native worker with distinct bootstrap credentials. Model,
MCP, Flow, schedule and schedule-state data remained preserved; due active
schedules stayed dormant, with zero conversations and schedule-run records.
Two real MCP handshakes and explicit tool inventories exposed the expected
inert tool, with zero tool invocations or native Flow execution in this clone run.
The broker used one shared private authority volume. A fully held 10,000-cent
fixture ledger refused paid admission before any ManagedCloud attempt or Fly
invocation, retaining one `not_applied` provision intent. Real broker restart
replayed the same effect key and refusal without another paid admission.
All nine owned containers and four volumes were removed; stopped worker and
broker processes exited 0 with no OOM. The proof includes 138 closed Docker
commands, 276 hashed raw outputs and 62 owner-bound inspections.

Separate native-cell restart acceptance used the earlier local coordinator ID
`sha256:b1bc00c8ad4ef0ef1e42284a0ffa0aa63c4bf1be6ce29378e078a474b3aedcca`,
whose native-cell runtime matches the final image. Actual child 47804 closed at
exit 0/null. One POST and one synthetic-model call survived a lost completed
response, service restart and paused GET recovery. A fully held fixture budget
left the next task ready, unowned and without effects. All nine owned containers
and three volumes were removed. Both runs used the same clean native FLUJO image
`sha256:b672e51d86a025d45e0ce2711ee862f472fa2ce16236ba6650ee414725d1fe20`,
from source `549792e1839931e862e6a305eb0d9ce2b82ae905`. These are local image IDs;
no registry publication or cloud activation occurred.

Adoption copied exactly 31 changed files, preserved 104 untouched original
files byte for byte, and retained all 135 final raw inputs under
`.factory/capacity-service-20261003/qualified-source`. All 135 committed files
match qualified content after LF normalization; the 31 adopted working files
also match their raw hashes. Markdown updates after this runtime commit do not
change the 119 non-Markdown runtime/build/test pins. Both original controller
and paid-ledger main-file hashes stayed unchanged. All US$100 remains held,
with zero available admission and final billing unknown.

Evidence retained under `.factory/capacity-service-20261003`:

- Full-suite witness SHA256: `f3b17cc5b7e123da66397133beca2c39830d2bed9592037ff5f4309733cc2ca1`.
- Final build witness SHA256: `099e30c7a2021c616681ad25470ca28021f9f47418bf3d803b2204aaac4bf707`.
- Clone/broker execution SHA256: `7c420f36056ea6a4bb32114d23a2aa4b36afbbb47c95a8e193bce34c1e3c8ddb`.
- Native-cell execution SHA256: `45f1c900069941e0e774d33eeb29553dd64d7811d21daf399f3c3cef1b16f133`.

Failed exploratory fixtures and the earlier tested source are retained with their
separate identities. The local clone is not a successful `ManagedCloud.up` or
Fly deployment; it does not establish recursive cell enrollment, remote shared
authority, independent-host recovery, paid Modal inference, browser/other tool
execution or accepted software delivery. The original API was not restarted
or freshly health-checked. See [the broker guide](../../deploy/factory-service.broker.md).

Earlier native-cell-only service source
`ea364d60f9d93dd1d001b7fa71fbf70e22a7612c` passed **416/416**,
actual child 36888, exit 0, with no failed, skipped, cancelled or todo results.
This adds Node 24 service packaging and support for an actual native worker's
optional lower-case 40-character build revision, retaining exact identity checks.

Actual Docker qualification used coordinator image
`sha256:c1848edbf480b70a005e4fd80a06a02ea94e4c1658703b9a6c4ad62f4420d51e`
and clean FLUJO 3.46.2 image
`sha256:b672e51d86a025d45e0ce2711ee862f472fa2ce16236ba6650ee414725d1fe20`,
built from clean source `549792e1839931e862e6a305eb0d9ce2b82ae905`.
The Node 24 coordinator and Node 22 worker ran with private separate volumes,
read-only images, dropped capabilities and uid/gid 1000. One original Flow POST
and one synthetic model call survived loss of response, restart of both services
and paused GET recovery. The original conversation bytes, request and paid row/
event history remained unchanged. A fully held 10,000-cent fixture budget left
the next task ready, unowned and without effects. Both service runs stopped with
exit 0 and no OOM. All nine owned containers and three volumes were removed.
The actual harness child 38920 closed with exit 0.

All 114 candidate and 104 prior Root source files and both original accounting/
controller main files remained unchanged during these checks. Adoption copied
13 changed files, preserved 101 untouched Root files, and retained all 114 raw
tested files under `.factory/factory-service-20261003/qualified-source`.
Runtime content remains LF-equivalent to the qualified source; this does not
assert identical raw bytes for older Root CRLF files.
Execution witness SHA-256:
`2ee0142438c764c5be5eaff5d6c9b7a89a8aabe860788877a02fe8429dc6660c`.
No real Fly/Modal workload or original ledger mutation occurred. The selected
Flow does not qualify browser tools, other MCP tools, software acceptance,
independent-host recovery or deployed federation. The existing API was not
restarted or freshly health-checked. See [service deployment](../../deploy/factory-service.md).

Earlier native cell source
`8ef36348f04d0a4a452acd75c493fb1cffa3c97c`. Its complete isolated Node 24.19.0 combination
passed **408/408**, exit 0, with no failed, skipped, cancelled or todo results.
The focused native-cell/mission/client combination passed **50/50**.
Separate actual native acceptance passed with one POST and one fixture-model
invocation across daemon/controller/FLUJO restart and paused GET recovery.
Adoption copied seven qualified changed files and preserved 97 untouched Root
files. All 104 candidate files, complete 3,636-file dependency trees, nine native
dependency witnesses, 100 prior Root files, 29 accounting/history witnesses,
eight earlier dependencies and 2,467 pinned FLUJO source files remained stable
during qualification. All 91 runtime pins are LF-equivalent to the tested source;
13 are also raw-byte equal. Older Root CRLF files retain their raw bytes.
The complete 104-file raw tested candidate is retained separately.
This change did not mutate the live controller or paid accounting or restart
the loaded API; it did not freshly verify that API's current health.

Earlier assigned-mission source `a05ae09e7faeba40d8d24470a924cf9e4b4b5f49`
retains its separate **383/383** suite and original native mission acceptance.

Earlier native capacity source `56a2048485525e369a30e95e36c86397eea2b5ab`
retains its separate **358/358** suite and native Flow/MCP admission proof.

Earlier automatic mutual-watch source `26c8cc4637a8f89c2f4a83092cb5d35f735794fc`
retains its separate complete **335/335** qualification and exact adoption proof.

Earlier HTTP continuation source `ac8b51fbf2833d347a0d96ed7f422a0bd82412bc`
retains its separate complete **302/302** qualification and exact adoption proof.

Earlier controller/provider source `8dce857df549f29c69e566fa7d927196cb324c3c`
added qualified provider-bound logical cell retirement. Its frozen combination
passed **288/288** with exit 0,
all 54 source pins stable and all 29 protected accounting/history pins unchanged
during qualification. The two original Fly worker cells were then logically
retired at events 90/91, with paid accounting unchanged. Earlier model-startup
source `8f5a94048e9c8be007cf3b5229607783b49cd47f` retains its **274/274**
qualification. The earlier authenticated Modal observation source `6799758` retains
its historical **270/270** qualification. The earlier lifecycle/HTTP adoption at
`0948fdd9ff7f5d379982e6e7286fd220236a1993` retains its separate historical
**188/188** isolated-stage qualification. R3 used unchanged launch build `15d6c78`
(whose earlier source suite passed **162/162**) and ended without inference proof.
The original API on port 4343 was subsequently observed unreachable. The read-only
API on port 4344 was restored at build `8f5a940` with the existing journal registry.

Paid accounting has since advanced to revision 19 through two nonfinal
observations, retaining all US$100. A real local pinned-model download completed
after explicit interruption and a reviewed resume. Its complete artifact check
and a separate one-call full scan both passed: **13 files / 15.24 GB**. The
independent scan measured **61.60 seconds** and **30.8 MiB** peak process memory,
with source, accounting/history and owner witnesses unchanged. See
[LOCAL_MODEL_PREPARATION.md](../../LOCAL_MODEL_PREPARATION.md). This local operation
does not establish mounted Modal weights, GPU boot, inference or native Flow.

## Proven so far

### Native cell queue and original-result recovery

An explicit private daemon consumes only immutable missions for its configured
cell/app/provision/worker tuple at the authoritative controller and paid ledger.
Existing running/unknown intents are observed before fresh work, including while
paused. Accepted intents are never resumed. Same-cell claim admission is fenced
inside the controller transaction; a stale unstarted claim can be released only
with exact token-free provenance, no candidate/review and zero lifetime effects.
Budget-blocked work remains ready, and a failed preflight rotates to later work.
Completed Flow execution still requires separate software review and delivery.

Native acceptance used parent PID 18176, exit 0/null signal. Native FLUJO workers
39572 and 40120 and daemon processes 36252, 19272 and 17312 each have confirmed
intentional Windows SIGTERM closures. Windows forced termination bypasses JS
handlers; these receipts prove restart recovery and closure, not graceful signal
handling. The fixture used clean FLUJO `549792e1839931e862e6a305eb0d9ce2b82ae905`,
an encrypted fresh snapshot, a synthetic loopback model and fixture provisioning.
The original native conversation/output remained bound to the same packet.
The software task stayed running with null candidate/review. Budget refusal left
the second task ready with no execution intent.

The focused child PID 48432 closed with exit 0/null signal (**50/50**).
The complete suite child PID 36144 closed with exit 0/null signal (**408/408**),
retaining genuine SDK HTTP and native peer-watch subprocess evidence. Final freeze
SHA `a7eb537706d2eeaa991f420665a1bf09c22387e750da68f20db786fb70c5c208`,
source review SHA `8896c19dbe1312774a89dc8f12d9cd8c37b79d158084f87ca0ef7a5b48be78d3`,
native acceptance SHA `35d4fa20f8767d9516b9219ea82d766d69c21f80e9c9295d6df49ce18006f76f`
and execution SHA `230887e395c9c90217b44e5f64fa628c6c278a31489865c7b7bfd4c9fb8145f4`
bind this qualification. Raw captures, independent outcome review and adoption
are retained under `.factory/native-cell-20261003`.

Authenticated Modal billing settings were also inspected read-only: the displayed
October 1–31 cycle has a $39 usage limit and $9 estimated net-spend limit, with a
warning that volume storage still accrues after workloads stop. This manually
transcribed observation is not final attributable billing and does not authorize
a paid hold release. Monthly limits also do not reset the factory's $100 total
budget. See [Modal budgets](https://modal.com/docs/guide/budgets) and
[billing scope](https://modal.com/docs/guide/billing).

The daemon has no independent planner or deployed shared-authority contract.
Cloud packaging requires Node 24 and explicit supervisor wiring because the
current FLUJO image runs Node 22 and ManagedCloud overrides its command. Actual
Modal inference, independent-host recovery and development-speed comparison
remain open. See [NATIVE_CELLS.md](../../NATIVE_CELLS.md).

### Assigned native child mission and recovery

A trusted private origin authenticates a provision-bound child's native workspace,
restored snapshot, compatibility, selected Flow hash and unique name routing.
The controller commits enrollment and task claim together. Its immutable mission
packet binds the task/specification/attempt, branch, baseline and acceptance.
One lifetime effect key prevents a changed output destination or later lease from
obtaining another POST. The running effect commits before external invocation;
final paid/controller writer fences surround that invocation. Native observation
can recover a completed original conversation after restart; absent, failed,
interrupted or incomplete state cannot authorize a retry.

Actual native acceptance used parent PID 26536, confirmed exit 0/null signal,
and two distinct native worker processes, 25676 and 18932, each with an actual
SIGTERM close. Its encrypted tiny workspace used clean pinned FLUJO
`549792e1839931e862e6a305eb0d9ce2b82ae905`. Exactly one native POST and one
deterministic loopback model invocation survived a dropped completed response,
controller/store restart and worker restart. A fully held fixture ledger then
refused another assignment without a model call. The original software task
remained running, with no candidate/review or accepted-delivery claim.

The final complete source suite used actual child PID 52596, exit 0/null signal
and confirmed close, **383/383**. It retained genuine SDK HTTP and native peer-watch
subprocess witnesses. New checks cover durable running visibility from a separate
SQLite reader, commit failure after invocation, mission identity reuse, recorded
retirement, paid refusal and native ID/packet/Flow mismatch.

Two earlier native diagnostics remain failures: a missing fixture creation
timestamp correctly caused a hash refusal before POST; a 72-character conversation
ID reached native storage rejection before any model invocation. Both workers
closed. The final fixture has explicit timestamps and storage-safe 64-character
conversation IDs, while permanent request/effect digests retain their full hashes.

Final freeze SHA `16f94f13cdd8cb0b9056ca0d13e61415c83123c7cb52d68240840bd4f375cf27`
and independent source review SHA
`14e524454070eda6a893a47bd35a2715ed5da2470d6d24e42db4eb052016faa3`
bind this candidate. Native acceptance SHA
`a649965352625cb4e9f8e8092c4895983d9412cd07452f3d04502f95c0abe22a`
and execution SHA
`f81aa902c012905c6d2bcae70b4680f541e664c31f302ebd7161ad56bdb4f41a`
bind its actual closures and private original result. Raw captures, failed
diagnostics, qualification producers and adoption are retained under
`.factory/native-missions-20261003`.

This proves local native assignment/execution/recovery. Direct routing remains
trusted private configuration; it does not independently establish a deployed
Fly app's provenance. Flow hashing precedes execution, while the native conversation
API does not attest an executed graph hash. Its GET may repair recovery metadata
but never resumes the Flow. The model and provisioning record are fixtures;
deployed autonomous enrollment/backlog, paid Modal inference, independent-host
recovery and a development-speed comparison remain open. See
[NATIVE_MISSIONS.md](../../NATIVE_MISSIONS.md).

The fresh authenticated Modal billing read at **11:20 UTC**, through completed
hour **11:00 UTC**, left owned cumulative rounded observations at 4/13/13 cents.
Complete attributable final billing remains unavailable. Its protected audit SHA
`aea33a5bfb3e90e87c2c8affef2362cda0b27f1cfe62d6e55ab10fd56bcfec2f`
records one closed query and unchanged accounting revision 19: $100 held,
$0 unallocated, final total unknown. No paid launch, settlement or hold release
occurred during this implementation.

### Native Flow capacity request and admission

The private MCP tool accepts only request identity, role, positive logical
allocation and purpose. A trusted local standing grant binds the exact task
lease/specification/attempt/controller epoch, current peer credential and inbox
floor, immutable template, expiry and lifetime quotas. One transaction reserves
the child and admits its provisioning intent. A separate actual SpendingLedger
hold gates dispatch; different controllers cannot reuse one hold for distinct
admissions. Existing accepted/running/unknown effects are observed, never
automatically relaunched. Ready receipts must match the app, worker, workspace,
organization and region. Provision success alone does not enroll a native cell.

The complete actual run used child PID 49492, exit 0, null signal and confirmed
close at **10:56:46.092–10:58:59.267 UTC**. It retained the genuine SDK probes and
four-process peer-watch acceptance with their raw logs and actual closures.
Eighteen focused bridge checks also passed independently; they include real
process races, pause/takeover/generation fences, shared-ledger accounting and
deferred provider rejection after a local commit failure.

Separate native acceptance used source-pinned FLUJO
`549792e1839931e862e6a305eb0d9ce2b82ae905`, a fresh encrypted tiny workspace,
real Next worker endpoints and the actual ExecutionEngine/MCP tool loop.
Four deterministic loopback model turns produced two genuine capacity requests.
The first request reached the production peer inbox despite a withheld ACK,
then admitted one injected ManagedCloud provision. Store reopening and a new
worker process preserved the original request/conversation and produced no
second dispatch. A second acknowledged request became `not_applied/BUDGET`
against a fixture ledger holding all $100. Native worker PIDs 36928 and 49816
both closed with SIGTERM before final acceptance was sealed; the parent PID
20620 closed with exit 0. No paid provider or real model was invoked.

Evidence is retained under `.factory/native-capacity-20261003/`:

- Frozen source: `016b6fe6ff65981c2ca173d03ae37fde326f2a7328cc7859cdab9febadd95a85`.
- Combined qualification: `c7e1ba7fc271f181a0f300929ee9a24502b9e1cf2ac35e77d58ea741d4fccd8d`.
- Native qualification: `1fb03304439e86b92f311308a3efc51ce0f4e823ea949c855d503a5c10cd60a7`.
- Native acceptance: `21757e99b2a9cdf805eba1cfcd814002ae0acffa9f62bc9b05d30b6de8f77ed4`.
- Native raw execution: `36b4d52ce27c358e50f04736c63c90f16d4b7eb84ff3ca6b52a52589d78c0cde`.

Two preliminary native attempts were not qualification: one refused an expiry
that extended past its peer credential; another failed startup because the test
overlay omitted `tsconfig.build.json`. Both were repaired before the frozen
successful execution. An evidence-copy permission refusal stopped adoption
before source changes; the protected copy then matched the original bytes.
See [NATIVE_CAPACITY.md](../../NATIVE_CAPACITY.md) for the runnable private commands and
scope. Deployed child enrollment, remote transport/bootstrap, Modal GPU/native
Flow inference, independent-host recovery and development-speed comparison remain
open; existing paid holds are retained pending final billing.

### Native automatic mutual watching

Source `26c8cc4637a8f89c2f4a83092cb5d35f735794fc` changes the peer CLI, gateway,
message store and protocol guide, and adds health, watcher, watch-state modules
and one test file. The fixed authenticated health route directly observes the
configured other peer. Own presentation sources are bounded loopback reads;
only closed controller/cell and USD accounting aggregates travel. Paid billing
finality, logical allocation and gateway reachability remain distinct.

An immutable watch-owned outbox chain serves as the checkpoint. One transaction
compares the exact predecessor ID/digest, rejects a stale probe and admits a
changed observation. It suppresses timestamp-only noise, carries independent
controller/paid revision floors, quarantines regression, validates all history
in pages and retains original pending message bytes and expiry across restart
and credential rotation. Pending backpressure keeps delivery reconciliation
running. Messages grant no task, controller, deployment or spending authority.

The actual full run passed **335/335** with child PID 20476,
exit 0, null signal and confirmed close, at
**10:11:54.067–10:13:43.666 UTC**. It bound 83 candidate files,
all 79 pre-adoption Root files and all 29+8 protected/dependency witnesses before
and after. Real SDK probes retained two baseline and 20 guarded tiny-body cases.

The native acceptance used two production watcher processes, followed by two
new processes after intentional application termination; all four SIGTERM
closes and eight raw logs were captured and rehashed. Both peers completed
at least three unchanged signed polls without another observation row. A
synchronous native controller pause and paid observation produced one new
message. A proxy drained the real receiver ACK after inbox COMMIT and withheld
it from the sender. After both processes restarted, the sender reconciled the
exact original ID/body/digest/destination/timestamps/expiry, preserving the
receiver sequence and acceptance time, with one enqueue, one inbox event and
one acknowledgment event. Automatic outage observation retained revision floors
while showing no current trusted source.

This trial measured 0.98 s from native change to committed observation,
1.00 s from peer closure to outage admission, and
1.28 s from both replacements ready to original ACK resolution
(1.29 s to reciprocal healthy state). These are same-host protocol
latencies, with no independent-host HA or development-speed claim. No provider
request, new paid reservation, live API restart or controller write occurred.

Protected evidence under `.factory/mutual-watch-20261003/`:

- Frozen source: `frozen-source-r2.private.json`, SHA-256
  `5057f2495498db2c50676d9214a820bccc49663d3f4890b3f56086b973bc5530`.
- Focused execution: `focused-c932d59b-6fcd-466a-b507-e99e00307a33/execution.private.json`,
  **22/22**, SHA-256 `1ce844820c59cfce31cdbc97c4362f134f4cbb2a1dbf28064711305f19af92dc`.
- Complete execution: `combined-1cccadeb-4b85-46be-aea3-f9d5de3b9494/execution.private.json`,
  SHA-256 `e82e52d71b549ff5ffb8a8c5b963ff73c3e832c5c47919e1344e03cfbff30b29`.
- Native full-run acceptance: SHA-256
  `8fdda899902ae70a69fa3a2ee91415e92ad4156c683c688b12537aa5e0ab4f18`, with raw child logs and owned SQLite fixtures retained.
- Independent Root readback: `root-qualification-review.private.json`, SHA-256
  `a1021dd18ba4eca967ea37b518b7c1ed13b316b9adba6f531706e9308e649fd6`.
- Exact local adoption: `adoption.private.json`, SHA-256
  `cc6ccfa487b6f7c49f689acc36689abdaf743575a5a32f2bced83a771f185f06`.

The original unexecuted freeze is retained. R2 only fixes the qualification
producer's failed-after-capture JSON representation and final runner binding;
all 83 source rows match. The focused and complete runs both tested that same
source. Remote enrollment/deployment, independent-host rescue, mounted Modal
weights, GPU generation, native Flow and comparative delivery speed remain open.

### Explicit operational completion and cancellation

Qualified source `5293cfb22adde92d64ac27e3441b9b43f1d881c4` has exactly six
changes from `1e0b68861e50cf36dcfa969c89fee80a7cc1629d`: controller, cloud pilot,
presentation, cloud-pilot tests and two new terminal-task test files.
`completeOperationalTask` accepts only explicitly typed immutable provisioning
or retirement operations with receipt-scoped acceptance and exact task, attempt,
owner, historical epoch, cell/app binding and successful-effect provenance.
`cancelTask` records an explicit abandonment reason while retaining immutable
specification, candidate/review and attempt history. Both fence causal open
effects and pending successful delivery, clear execution authority, and replay
the original terminal result without another event or renewed authority.

The final full run recorded **324/324**, actual child PID 32624, exit 0, null
signal, confirmed close and stable before/after witnesses at
**09:19:16.736–09:21:18.043 UTC**. All 79 frozen files were bound to their raw
source copies; 69 runtime files, the 29 original accounting/history witnesses
and eight dependencies were checked separately. The genuine SDK probes retained
their actual two baseline and 20 guarded cases. This is local behavior and
integration qualification; it measures neither development-speed improvement
nor mounted Modal weights, GPU startup, generation or native Flow execution.

Protected evidence under `.factory/operational-closure-20261003/`:

- Final source: `frozen-source-r2.private.json`, SHA-256
  `f5d9f51deb0509c914ce6a05feff20ed2f1f26eab2917bfb71915d04fd49becd`.
- Actual full execution:
  `combined-335f86e7-6c34-4ef9-93ce-1bb0cc03c584/execution.private.json`, SHA-256
  `79e207f9cf2cee6232b7acc08070bb2ab45b3a964afdba1f746fd1839c00f2a2`.
  Its raw TAP SHA-256 is
  `297c5713a20cae58c5dae2c903f16d76004424c0642c820e19b8482736f1b970`.
- Root independent full readback: `root-qualification-review-r2.private.json`,
  SHA-256 `7d2f41d1c256098d62915fc79445f209ec22692673a60c0960afac4f5c0679c3`.
- Independent adoption-producer review:
  `adoption-r2-producer-independent-review.private.json`, SHA-256
  `667656ac003a3e75c4caff0d0858c8c8a9d7766aaf01c46c0767620f183dad84`.
- Exact six-file adoption: `adoption-r2.private.json`, SHA-256
  `e90dccc431ccf4022730d00928e2eeb69303f709fa9398135db47c65dba6396d`.

The first captured focused run passed 52 of 53: a delivery test fixture omitted
the required effect kind and was correctly refused. Its corrected focused run
passed 53/53. An earlier full combination also passed 324/324; adoption then
stopped before commit because the normal staged whitespace check found an extra
EOF blank line. That stopped record remains preserved. R2 removes exactly one
terminal LF from the test file and retains all production bytes; the final full
qualification above covers that exact source. No whitespace gate was weakened.

Two actual closed Node processes rehearsed cancellation against a private,
initially byte-identical copy of the original controller. The copy recorded one
cancellation event 92, exact replay produced no second event, all original 91
events and unrelated rows remained intact, and a real read-only API projected
the result while refusing writes. Rehearsal evidence:
`rehearsal-original-c890c2fe-33a0-4d44-a141-c62e90b01916/execution.private.json`,
SHA-256 `bdb366c979ac682c2adeb0abc3edd9fd67d06c99f029a74df5b60628c1355c69`.
It binds the earlier full source; R2 changes only that test-file EOF byte.

The original `launch-parent` specification describes software acceptance and
lacks the new operation type. Provisioning cannot satisfy that acceptance.
The intended terminal outcome is cancellation for `acceptance-unmet`, preserving
the original specification; no legacy completion or specification rewrite was
added. At that terminal-task qualification, the controller remained revision 91, paused at epoch 4, with
`launch-parent` running. At that qualification, port 4344 served build `8f5a940`. Paid revision
19 retains all US$100, zero available capacity, 30 rounded nonfinal partial cents
and null final spend. No live terminal transition, API restart or paid/provider
mutation occurred.

Brain owner evidence on committed source
`8205fbcad467bdb27d952d30e4ae3e5ca11f02aa` reports 41 passing Windows/Linux
checks and controlled terminal-state browser fixtures. Root verified the exact
owner record hash, retaining its scope in
`brain-reader-owner-evidence.private.json`, SHA-256
`5d4ce9336ba838289afca3fb3950077d2db857876b8ba6bf03c6bbc8ab5d87c9`.
Root did not rerun those owner tests. The active O readers on ports 43861/43863
still need their frozen proposal admitted and qualified; replacement-API
qualification is also required before a live terminal write.

### Modal HTTP continuation guard

Source `ac8b51fbf2833d347a0d96ed7f422a0bd82412bc` validates a resumed HTTP
response before Hub 0.36.0 can append its body. The final request must retain the
SDK's exact offset and match its expected total size, including after redirects
and native retry. Fresh preparation, deployment and prefetch bind the guard's
raw source hash. The durable intent comparison preserves JSON value types;
`schemaVersion: true` cannot admit an integer `1` payload. The success receipt
has an exact identity and observed-header counter. Complete artifact validation
is still required before declaring cached weights. Original cleanup omits the
new field and does not require the guard.

Real Hub 0.36.0 and Requests 2.34.2 used eight-byte loopback fixtures in isolated
Python processes. Two unguarded probes reproduced an ignored Range growing
an existing three-byte partial to eleven, and a wrong-start 206 returning eight incorrect bytes
as success. Twenty guarded probes rejected invalid continuations before append
and preserved valid redirects, a genuine streamed timeout and recursive resume.
These fixtures prove SDK control flow, not the cause of any historical cloud
failure or mounted model readiness.

The complete run executed once from **08:21:26.055 to 08:22:48.923 UTC**, with
explicit TAP output: **302/302**, exit 0, zero skipped/cancelled/todo results.
All 77 candidate source files, 64 original root source pins, 29 accounting/history
pins and eight SDK/helper dependencies were unchanged during execution. Adoption
then verified ten exact changed raw files, 57 unchanged root raw files and all
67 current runtime files against the tested source after LF normalization.
No provider resource, paid reservation, model cache or existing API process was
changed. At that qualification, the API on port 4344 served its earlier loaded build `8f5a940`.

The first focused run remains failed: the real SDK suites passed, but two new
fake-bridge fixtures left SQLite handles open and failed Windows temporary-file
cleanup. Its actual spec output was 42 results, 41 pass and one fail; the initial
collector lacked explicit TAP and correctly retained null parsed totals. The
final source closes those fixture connections and commits their transactions;
the complete run uses explicit TAP. The first unexecuted source freeze and the
failed execution were preserved alongside the final result.

Protected evidence is in `.factory/modal-http-range-20261003`:

- Complete execution under
  `modal-range-b0c5cce5-7495-4940-9c86-4b15ff265711-r3/combined-4080d96e-ee17-46c9-94a2-d4d7a155875e/execution.private.json`,
  SHA-256 `8a96fbc3524a4d2c02d9b34e00ae7a9454ad1a4aa802ef21373e2d29c1024edc`.
- Root qualification readback: `root-qualification-review.private.json`,
  SHA-256 `cc4e633c2e78cbc03c892fb956ca5391a7f5c05364c6048b11bcb98db5f6a1f7`.
- Actual source adoption: `adoption.private.json`,
  SHA-256 `d569eb9fd6fdb5a759160883cce27aec9be9b3a3d801be64f4a7aeb3a3818ce3`.
- Independent destination/Git/qualification readback:
  `destination-qualification-independent-audit-493147fb-f9b9-4ed5-95e0-efe30df9f480.private.json`,
  SHA-256 `aa271966dd1894fab81f1cbd2c0d8b7e88676c3af4ef9ea3395fb0b97d28a6d6`.
- Byte-exact preservation map: `copy-map.private.json`,
  SHA-256 `1521ecf39b77c3d9168503374ede1626192119364ebd5393c5aeb943729b6136`,
  covering 419 files / 5,613,674 bytes, including 16 strict private JSON records.

This is local source qualification. A newly admitted Modal run must still prove
mounted artifacts, GPU startup, generation and native Flow within available
paid capacity. No new cloud attempt is admitted by this adoption.

### Durable advisory peer communication

Source `a283701933710bf39ea0673ab661064586e200f8` adds a separate message-only
gateway and pair-scoped SQLite outbox/inbox. It authenticates both factory/cell
identities, credential generation, original message digest and canonical bytes;
the receiver commits before producing the acknowledgement. The sender persists
the exact destination and body before HTTP and leaves ambiguous delivery pending.
Payloads and provenance grant no controller, lease, budget or delivery authority.
The private CLI preserves both configurations in a setup intent before publishing
either and recovers interrupted publication without changing the original key.

The final source-bound focused Node **24.19.0** run passed **11/11**, exit 0, with
no skipped/cancelled tests at **07:12:21.177–07:12:32.496 UTC**. The process case
terminates the receiver after its real SQLite commit and before an ACK, reads the
committed inbox/event independently, closes the sender, restarts both as new OS
processes and resolves the original message. One inbox row/event and one outbox
acknowledgement event remain. Other cases reject forged/changed identities,
conflicting replay, malformed ACKs, stale credentials, redirects, foreign SQLite
files and Windows path aliases. The native private-file helper also qualifies
credential setup interruption and private envelope export.

The first run's **10 pass/1 fail** is retained: the negative wire test mistakenly
used already canonical JSON. The final test uses actual noncanonical whitespace;
the Windows alias fix also preceded the final run. The separate static reviewer
and root cleared the final source. All 74 candidate-tree hashes and the native
helper stayed stable during testing. All 54 baseline files match by LF hash;
41 worktree/root raw differences are checkout line endings. Adoption verified the
ten new raw files exactly and every existing root runtime raw pin unchanged.
The original paid ledger bytes stayed unchanged. This is separate focused
qualification, not a new combined total for the earlier 288 checks.

Protected evidence is preserved in `.factory/peer-messaging-20261003`:

- Final execution SHA-256:
  `0d8e37e02d2f2338063cb170c8af91d996b2d31373ea1bf643e095083b35c1fc`.
- Root independent review SHA-256:
  `7194d3c4f8734e9cc6fa12b5a56d6c456b838ce350a1c916af0ecd31233b57f3`.
- Actual local source adoption SHA-256:
  `efe1d43b543144413e1f85ec8440150250c5abaa030602c39766abebea6f76d8`.

Scope is local authenticated advisory messaging and application-process recovery.
HMAC authenticates possession of a shared pair key; it does not independently
certify remote work. No service was deployed or activated by source adoption. Native
remote enrollment, independently hosted recovery, inference and measured factory
self-improvement remain open. [PEER_MESSAGING.md](../../PEER_MESSAGING.md) documents
the usable CLI, limits and protocol.

An additional actual integration pilot ran at **07:37:23.719–07:37:32.990 UTC**.
Two direct bundled-Node CLI gateway processes used fresh private pair credentials,
separate stores and literal loopback destinations. The parent made authenticated
read-only snapshot and Modal-journal GETs against the existing port 4344 API,
checking factory/schema, loaded build `8f5a940` and exact paid revision 19. The
viewer token remained in parent memory. The parent enqueued the actual persisted
status in A's outbox and sent it to gateway B; B's advisory return bound its digest,
payload, read-receipt hash and causal parent to its committed inbox observation.
Production dispatch, inbox and authenticated ACK validation passed in both
directions. Each store ended with one acknowledged outbox, one inbox and exactly
three events: enqueue, receive and acknowledgement. The parent orchestrated the
exchange; gateway identities are transport identities rather than enrolled FLUJO
instances.

The actual collector exited 0 after confirmed closure of its own two children.
All **64 source** and **29 accounting/history** witnesses stayed unchanged.
The exchanged observation reports controller revision 91, paused epoch 4, zero
unresolved controller effects, unverified physical worker quiescence, paid
revision 19 with all US$100 held and final spend unknown, plus the original three
journals/15 operations/three unknown prefetch outcomes. Provider freshness is
explicitly `not_observed`. There were zero provider, model or privileged-effect
calls, and no API restart. This adds a real local integration proof to the
separate 11-test qualification; it does not establish continuous monitoring,
native enrollment, autonomous cloud cooperation or independently hosted recovery.

Protected execution:
`.factory/peer-health-exchange-5fb22a81-cc50-4e69-9643-1d68c7a501dd/execution.private.json`,
SHA-256 `d3516675ba359f5cd8f194a8f8be9268658f0ce0c819685a164de2442c139691`.
The first unexecuted collector/admission drafts are retained. Independent review
required exact current paid-state binding and persistent child-output failures;
both fixes preceded the single actual execution.

### Native FLUJO outcome repair

A native FLUJO runtime task delivered candidate
`549792e1839931e862e6a305eb0d9ce2b82ae905` from exact upstream baseline `d684927`.
It repairs evicted-identity replay in cumulative Behavior outcome metrics,
quarantines incomplete legacy history, and keeps terminal projection retryable
without repeating Flow work. The frozen combination passed **213/213 across 18
suites**, full type checking and zero-warning lint; separate acceptance bound the
source, specification, attempt and evidence. Its reviewed local ref was delivered
through actual Git CAS, then its separate zero-allocation task controller paused
and logically retired both roles. Owner and historical paid/provider pins stayed
unchanged. Independent actual-destination/controller/preservation audit passed
with SHA-256 `14f7be38f06a34c0bfd909da68cfded6a491aebe64e1c37e3ec5d14d5398a776`.
This qualifies a local runtime change; rented inference, deployment
and development-speed measurement remain open. See
[NATIVE_OUTCOME.md](../../NATIVE_OUTCOME.md).

The offline recovery pilot uses real Git, SQLite and separate Node processes. It
records an integration intent, kills the process after the Git mutation and
before its receipt, reopens the coordinator, observes the exact destination,
reconciles the original action and rejects stale ownership. Competing candidates
and integration writers cannot both publish. Evidence:
`evidence/local-recovery-20261002/report.json`.

The live Fly pilot `federation-20261002` passed in **314,235 ms**. A real FLUJO
worker used the selected Codex subscription adapter to produce a small pure
function and a child-review proposal. The local coordinator validated and
provisioned that child; its real model call independently returned the required
review and truth table. A deterministic local verifier accepted the exact source
grammar and evidence. All four provisioning/call effects succeeded and the two
owned retirement effects succeeded. The controller then paused with zero
unresolved effects. Original failure evidence and identities were preserved
through guarded fixture recovery. Evidence:
`.factory/federation-20261002/report-resumed.json` and its controller database.

A separate same-host watcher observed both owned running machines and then both
apps absent from Fly. Its terminal observation at **23:24:10 UTC** reports
`liveRetirementObserved: true`. The watcher is a separate process, not an
independently hosted rescue authority. Evidence:
`.factory/federation-20261002/watch-observations.jsonl`.

The source instance is `b7294be9-caa6-478b-9e0a-bf6f52fb7f57`. The compatible
official worker image is pinned to
`sha256:77776e398f5b9c7216a440dc27753eff7a4df2978930eca37eb32b1ce193c129`,
revision `1282c7e831b701bed841a84dc36d077004bcd354`. Version/protocol compatibility
does not establish equality with the dirty shared local FLUJO checkout. No
generated source was executed on the owner's host, and this was a delegation
connectivity proof rather than a delivered FLUJO repository improvement.

The original operator API ran on `127.0.0.1:4343`, build `6fcd718`, serving one configured
factory from read-only SQLite. Actual checks returned 401 without authentication,
200 for authenticated snapshots/events and 405 for writes. It exposes separate
logical allocation and paid admission projections. The brain-online staff BFF
also read this actual endpoint successfully; anonymous access was rejected and
customer access excluded. Its frontend work is
[brain-online PR 34](https://github.com/flujo-app/brain-online/pull/34).
See [the interface contract](../../BRAIN_ONLINE_INTEGRATION.md).

This snapshot's task/effect/pause scope is the Fly pilot's controller. Modal uses
a separate operation journal and shared paid-admission ledger, without consulting
that controller's pause. The shared paid projection covers both providers; it
does not extend the controller's effect-drain or pause claim to Modal. The paid
gate can fence the next dispatch but cannot itself cancel an already-running
provider operation.

The separate API initially started on `127.0.0.1:4344`, build `6799758`, exposing registered
Modal journals through an authenticated observation route. Its persisted local
operation records and independent paid-budget projection have their own scope;
neither extends the Fly controller snapshot into Modal execution authority.
The actual witness and source qualification are recorded below. The brain-online
frontend has not opted into this new route. Its later restoration is recorded below.

Independent review cleared brain-online build
`b811bbd2dd8f7682e9c5598845c8f23a84badf1d`: **23/23** targeted mounted-host,
avatar and bridge checks passed. Refresh responses denying authorization now
clear prior factory facts and inspection state; changing the authenticated
subject invalidates old profile reads and remounts the factory view. Seven of
the owner's nine mounted-host cases failed against the preceding build and
passed after the fix. This records reviewed source and local validation, not a
merged or deployed PR.

The subsequent brain-online build
`9b1daf9825d38b94b0a5da4ed3ba06b4d9feba4e` labels admission scope and shows the
actual backend build/revision. FACTORY inspected this narrow diff without finding
an authentication, API or schema change. Its 28 checks, typecheck/build and fresh
01:31 UTC actual BFF read are owner-reported; the independent 23-check execution
above belongs to `b811bbd`. No merge or deployment was performed here.

A saved real-Git before/after comparison uses identical specification, candidate,
review, delivery request and destination. An external winner advanced the target
before either trial. Baseline `d70bd69` leaves the completed preflight refusal
unknown and blocks fresh integration ownership; current `27671ca` settles that
genuine refusal as `not_applied` and admits the successor lease. The candidate
remains verified and undelivered, with the same external winner and unchanged
reflog. Safely blocked ownership requests changed **1 → 0**. This is one recovery
case, not an atomic-race experiment or an overall development-speed benchmark;
the single-trial runtimes support no speedup claim. Independently audited evidence:
`.factory/git-refusal-comparison/run-2026-10-03T00-13-58-096Z-602c0ee3`.
Report SHA-256:
`906ab5174b74126ea4619dbcf69c6f35c48d50194b1e8655feef8250d44de55d`.

A real source-pinned FLUJO task, `flow-token-limit-docs` in project
`flujo-api-documentation`, completed independent acceptance and local delivery.
Its isolated branch started from freshly fetched upstream
`d68492712315d30c856c8d2ba95b0a26a859bd18`; candidate
`ea66f1130e01d3208173cd850d40f85f319b3582` has that sole parent and changes only
`src/app/v1/chat/completions/README.md`. It scopes POST/GET HTTP `max_tokens` to
supported direct `model-*` completions, states that Flow requests ignore it,
and explains authored Process-node `maxTokens` then bound-model setting then
adapter default, per supported completion rather than a total Flow/tool budget.
The direct-model and Process-property examples both use 64.

The independent review bound the exact specification, attempt, candidate, diff
and source behavior. JSON and syntax-only example checks passed; no example,
runtime Flow or model generation was executed. A reviewed Git compare-and-swap
delivered the exact candidate to
`refs/heads/codex/factory-reviewed-api-token-limit-docs`, followed by an independent
destination witness. This task's controller is paused at epoch 2 with zero
unresolved effects. The dirty owner checkout and running instance were preserved.
This qualifies one real documentation change through the common local acceptance
and delivery contract; it does not establish a runtime improvement, upstream
publication or development-speed benchmark. No new paid reservation was created.
Delivery report: `.factory/flujo-token-docs-20261003/delivery-report.private.json`,
SHA-256 `8798d6d1485fe08f3cf532588f7a323ddcdf1b9c5caee59bf87fb259636271a8`.
Independent review SHA-256:
`594e5c243d357e0c87ab01930599df7dda3d9c598bd75fc9efd29a3e22bd780f`.
Final independent destination witness SHA-256:
`bf317e511e69343d1d5797ec9ff9ba20eaa4da2b977e6beec0a9ce0f05c68c7c`.

After qualified source adoption, the original `docs-builder` and `docs-reviewer`
leaves were logically retired through the new `retireCell` method. Both had zero
allocation/spent and no provision bindings. Independent audit confirmed exactly
two original `cell_retired` events (sequences 15/16), root logical allocation/spent
zero, controller paused at epoch 2, no open effects and one historical successful
Git delivery. Delivered task attempt 1, specification, candidate, review, file
hashes and producer history remain intact. Paid policy/reservations/events remain
unchanged; the audit matched their coherent digest
`6e93379f0556b78c91845026b828e8db4fc97a3d21896f53eef5551c5a955f80`.
This is logical closure of never-provision-bound cells, not provider retirement
or verified worker quiescence. Protected report:
`.factory/flujo-token-docs-20261003/logical-retirement-report.private.json`, SHA-256
`cc880cb140732000a33017ef742e6663fb7d5edca5c06a02d969ad3677353614`.
The protected independent adoption/closure/paid audit was published at
**02:42:43.346 UTC**:
`.factory/integration-stage/run-2026-10-03T01-49-59-785Z-offline/independent-adoption-closure-paid-audit-88d56140-3690-4057-91ee-86154ca54a24.private.json`,
SHA-256 `fa2c64fcb94e2d9c506fab0453715e12c9237e88981bf1b16d29fcd10abccbe4`.

The complete source suite after build `7691288` passed **147/147 Node test results**,
including policy and fake-SDK checks that invoke 28 Python cases. These cover
cross-process budget/lease contention, crash recovery, Git compare-and-swap,
authenticated sanitized projections, paid admission, unknown-effect preservation
and owned teardown. Evidence: `.factory/tests-owned-stop-and-admission.txt`.

## Paid resources and accounting

The owner authorized **US$100 total** for the paid factory work. One shared
`spending.sqlite` reserves $10 for Fly and $30 for each of three distinct Modal
experiments; **$100 is held and $0 remains unallocated**. Recorded partial
charges total **30 cents**: R1 4, R2 13 and R3 13. All final charge fields remain
null, with final spend unknown. These are conservatively rounded partial
observations, not exact total spend or a strict monetary lower bound. All four
reservations are now `retired-meter-pending`; paid revision 19 retains the full
10,000-cent hold and zero unallocated cents. Holds are not charges.
Each new paid dispatch rechecks admission. Known local experiment/global
exhaustion blocks further paid dispatch, while owned cleanup remains permitted.
Reservation retirement does not free its ceiling before final billing evidence.
Cell allocations, reservations, estimated compute and actual charges are distinct.

The authenticated read-only Modal billing observation completed at
**05:51:30.876 UTC** and reports completed hours from **23:00 UTC, October 2**
through **05:00 UTC exclusive, October 3**. Exact owned App CPU/Memory totals are
R1 $0.03503811, R2 $0.12889593 and R3 $0.12691620. Upward rounding per reservation
gives 4/13/13 cents; workspace credits and allowances are excluded. The raw
provider response is bound by SHA-256
`a48e6cf29bdec7797f730d0badbfe85998bd2dbe4eb6efd3803c8c3adcf0496f`.
After independent helper review, the root executor appended only observations
18/19 for R2/R3. Its report is
`.factory/paid-finality-recheck-0f29ea38-8689-4451-950a-d764bc442cb2/partial-meter-ingestion-report.private.json`,
SHA-256 `ba2d9430fe965f9aa922e7244ad7710c8ff40f46c2e8a513b74837d5346d5c1a`.
Independent actual post-ingestion audit at SHA-256
`e8b09ea6fb169ef200c2711d1ba0c549e12d2aa43574564afe3975fe885c549c`
confirmed the original 17 events, all non-observation reservation fields and all
27 non-ledger witnesses stayed unchanged. The local API on port 4344 then
returned HTTP 200 with paid revision 19, 30 partial cents, all 10,000 cents held,
zero unallocated and final spend null; all 29 protected file bytes were stable.
That API witness is
`.factory/viewer/modal-observation-witnesses/paid19-api-92aeab00-cc2d-4ae4-a2e4-12b1686b0823.evidence.private.json`,
SHA-256 `f3a8aaa4a09564a8c3e402e09c177ca8ca9ce03901aac86b92c7432116b6c9e8`.
These completed-hour rows do not establish complete build, storage, egress,
adjustment attribution or final invoices. No ceiling, retirement, settlement,
reservation or cloud workload was changed by the observation ingestion.

A further read-only billing audit was sealed at **07:55:44.999 UTC**. Completed
Modal hours through **07:00 UTC exclusive** showed the same owned gross amounts;
no new partial observation was warranted. Workspace credits and allowances did
not establish attributable final charges. Fly credentials identified the user,
but the organization reads were unauthorized. The ledger stayed revision 19,
all US$100 held, with final spend unknown; all 29 accounting/history witnesses
stayed unchanged. There was no observation, settlement, release or provider
resource action. Protected audit:
`.factory/paid-finality-recheck-b2bba3b1-9f40-47f9-87c2-96ec5193cf97/finality-audit.private.json`,
SHA-256 `32d5bf50d944bbe565fe5ecea606f3e8496e94824561c46ead8de10eb3523850`.

Final invoices are not yet reconciled. An independent **00:45 UTC, October 3**
billing query found one completed hourly row for the first Modal attempt's exact
App: **US$0.03503811**, attributed to CPU and Memory. Function/Volume-only
selection had omitted this available App row. Independent file/source identity
review confirmed its original App/profile/workspace/environment binding. The
ledger now records **4 cents**, rounded upward for conservative admission,
as a partial observation; final metered spend remains null, with the full $30
hold unchanged. Provider report cutoff and local ingestion time are preserved
separately. Evidence SHA-256:
`b82061b272392d724c89fe264740453fd4af014ca26ad40d3aabb79be12230b7`.
The committed meter fix adds exact recorded App eligibility and refuses ambiguous
parent/child compute overlap rather than summing an unproven total.

R2's local SDK observation reached its **4200-second** bound at **01:09:55 UTC**
without confirming complete weights. Its original prefetch stays unknown with
the original request digest; no generation, proxy token or native model/Flow was
created. The original App stop succeeded with zero containers, and the original
Volume deletion succeeded. A separate provider witness at **01:10:57 UTC**
confirmed stopped/zero, active App lookup absent, and exact Volume absence from
complete inventory and noncreating lookup. Its full $30 hold is
`retired-meter-pending`. Completed-hour App billing through **01:00 UTC exclusive**
reports another **US$0.11033673**, recorded as **12 cents** conservatively rounded
up. At that point the combined recorded observations were **16 cents**, with final
spend still null. This excludes R2's last partial hour and remaining charges.
Evidence SHA-256:
`ac5267638c43c92fa2b9fb4b22f4925bb76ee03324cf719104004b06452223b3`.

After that terminal cleanup, the independently reviewed version-2/acceptance/
result-retrieval/billing patch was applied. The merged checkout passed the complete
**162/162 Node test results**; its focused qualification was independently
**33/33**, including 46 Python cases. Evidence:
`.factory/tests-v2-qualified.txt` and the isolated stage's immutable test report.
The patch was committed as `15d6c78`. A fresh R3 experiment started its original
prefetch at **01:19:27.510 UTC**, with distinct App/Volume/effect/reservation
identities and the remaining $30 hold. An independent read-only witness at
**01:21:03 UTC** confirmed the exact deployed App, one CPU prefetch runner/input,
zero inference runners/inputs and the exact Volume's filesystem version 2.
Evidence SHA-256:
`81bdf5036b68fbf0906a894bbba571fd82b0e9618c69f0d858ff824c3db895e5`.
Independent local inspection bound all six unchanged runtime source files,
original request digests and the saved Flow's actual Process `maxTokens: 64`.
Download completion, performance improvement and actual inference remain
unproven; file-count observations and offline checks establish none of those.

A fresh independent witness at **01:49:22–23 UTC** again found R3's exact App
deployed with one CPU runner/running input and zero inference runners/inputs.
Its owned Volume still existed with filesystem version 2. The original local
journal still had only successful create/deploy and a running prefetch.
Evidence SHA-256:
`eb1d16486f15670cc2eddc3519425080fb073a06669f3bcdb175f0a0f8d95f5e`.

Historical provider diagnostics inspected after R2's retirement show failed
worker heartbeats and a container killed by **SIGKILL, exit 137** at
**00:28:28.930 UTC**, with a provider memory warning. This strengthens memory
pressure as a hypothesis; it does not establish a kernel OOM event or the cause.
The original uncertain prefetch receipt remains unchanged. Provider container
attempts do not establish coordinator replay. Immutable transcribed UI evidence
SHA-256:
`7f5da7362723c9a4a8f7f527d9eae2cc15c494d4d1b5edc3cd4675b884b68333`.

R3's image enables `HF_XET_HIGH_PERFORMANCE` on a 2 GiB CPU downloader. Current
Hugging Face documentation describes that mode for machines with at least 64 GB
RAM and warns that smaller systems may perform worse. This is a concrete
configuration mismatch and a diagnostic lead, not proven causality. Two rounded
historical dashboard samples at 01:22 and 01:26 UTC showed about 1.8 GiB RAM and
1.8 CPU cores used, with low network ingress. Those samples establish neither
download completion nor a general stall. The running R3 image was not altered.
[Hugging Face Xet documentation](https://github.com/huggingface/hub-docs/blob/main/docs/hub/xet/using-xet-storage.md).
Dashboard transcription SHA-256:
`92836e5ded49d09628f6f88cf583e2b60e0ae8c0e4a06db8cf909e1e1cb02f08`.

Later rendered provider history showed R3's first container failed at
**01:43:30.358 UTC** with **Runner heartbeat timeout: 900 seconds**, after failed
heartbeats and a provider cancellation request. A replacement container started
at **01:43:33 UTC** and was live at the subsequent inspection. The original
coordinator prefetch remained running; no coordinator retry was issued. The
recorded reason is heartbeat timeout, with its underlying cause unproven.
Modal documents prolonged GIL holding and incomplete process shutdown as typical
application causes; neither is established here. This is separate from R2's
SIGKILL/137 evidence. [Modal heartbeat documentation](https://modal.com/docs/guide/troubleshooting#heartbeat-timeout).
The immutable rendered-UI transcription was captured at **01:51:53.904 UTC**;
its displayed observation minute is approximate. Evidence SHA-256:
`a8152dd4cdfdc0976b12468e6b89dd7124560821a4bbb37b3e6a432a0d242fdd`.

A later immutable rendered-UI note, captured at **02:20:59.288 UTC**, records R3's
second container failing at **02:13:25.993 UTC** with another **900-second runner
heartbeat timeout**. Its third container records **SIGKILL, exit 137** at
**02:14:15.473 UTC**, with the provider's memory warning. A fourth container
started at **02:14:19 UTC** and was live at the displayed 02:20 observation minute.
The original first note is preserved. These are provider container replacements,
not evidence of coordinator replay. Neither the warning nor exit 137 establishes
a kernel OOM event, underlying cause, complete shard or successful inference.
The original local driver remained live at this observation on unchanged build
`15d6c78`, approaching its original approximately **02:29:27 UTC** bridge deadline.
Evidence: `.factory/modal-20261002-r3/observer-later-container-failures.private.json`,
SHA-256 `2c597f3864118d8d2443547761acf8a240b66a33176f2fa44c083adc3beed450`.

R3's completed-hour owned-App billing observation at **02:09:02.300 UTC** covers
**[01:00, 02:00) UTC** and reports **US$0.07357657**. The local coordinator ingested
that same bound proof at **02:14 UTC** as **8 cents**, rounded upward. This nonfinal
observation is not the charge for the whole running experiment. The full $30 R3 hold remains
unchanged. Together with R1 and R2 this records **24 cents in conservatively rounded partial observations**, while
all $100 remains held and final spend remains null. Provider cutoff, observation
time and local ingestion are distinct. Evidence SHA-256:
`c28a3c1892ebfac7e3e432b6dbf0ff152eb6b087ba520a894075d4c19b94c4eb`.

R3's original bridge reached its bound at **02:29:27.667 UTC**, retaining the
original prefetch as unknown. The original `stop-app` succeeded around
**02:30:16 UTC** with explicit zero containers; the original owned Volume deletion
succeeded at **02:30:24 UTC**. The driver ended with exit 1 and
`requires-reconciliation`, without inference success. A fresh actual provider
witness between **02:30:48.157 and 02:31:11.303 UTC** confirmed the exact App
stopped/zero, active App lookup absent, and owned Volume ID and name absent.
Provider witness SHA-256:
`fd6ab7dc2aea725d91a9e6eca11cd85d0a562468e41f020542743c1bc903e9ac`.

The original-operation audit matched all six old source hashes and five exact
intents, preserving the unknown prefetch. No proxy-token creation, direct
generation, native model or Flow operation was admitted. Physical cleanup does
not turn that unknown download into a confirmed success or failure. Audit SHA-256:
`45f337c7c84e4badd637af5d2d0a889f991bcd4acbc56a2727f7792923212320`.
Original report SHA-256:
`b5e1252767f700ba155c53ceaece2cd5befdd67c6119cffe186d42820a4aacf8`.
Retirement report SHA-256:
`57fde4e0fc8dd7fcbacb68f8fb275cfb8fc76d38fb67f71fb29af06efd0bc94b`.
R3 now joins the other three reservations in `retired-meter-pending`, retaining
its full $30 hold. No new paid attempt is admitted and no HTTP-variant cloud
execution follows from source adoption.

The O owner separately reports two deliberately launched O runs, each with a
127-cent reservation and confirmed cleanup of its model/tools sandboxes. Their
254 cents remain held pending billing; observed and final charges are unavailable.
These are owner-reported O operations under separately reported human approval,
not reservations or resources adopted by this FACTORY ledger. The $100 figures
above retain their registered-FACTORY scope.

The ledger is local
admission/accounting for registered factory reservations; it is not a provider
hard billing stop or an audit of unrelated account usage. The Fly apps have been
removed. Independently audited retirement moved its reservation to
`retired-meter-pending` while retaining all $10. The first Modal attempt did not
complete. Its 900-second CPU weight prefetch timed out, and direct generation and
actual FLUJO Flow execution were never dispatched. The $30 reservation remains
held. Original unknown-operation evidence is retained rather than replayed.

The first Modal App and owned weights Volume were created. Independent control-plane
observations matched the recorded App/Function identities. After the one stop
command, the immediate inventory still showed a stopping App with one container;
the stop receipt remained unknown. A fresh independent observation at
**23:45:47 UTC** confirmed that exact App was stopped with zero containers.
The original stop was then positively reconciled with fresh bound evidence, and
the first separately journaled delete removed its owned Volume. A further
independent provider observation at **23:56:36 UTC** confirms stopped/zero,
active App lookup absent and owned Volume absent. The original unknown prefetch
and initial failure reports remain unchanged; its $30 reservation is now
`retired-meter-pending` with its full hold. No proxy token or native Modal
model/Flow fixture was created. An observed CLI compatibility correction
was committed as `cc3e017`: actual SDK1.5.5 JSON uses snake_case lifecycle fields,
rather than human display labels. Its strict parser requires explicit matching
identity/state/container count and rejects ambiguous/conflicting fields. Focused
validation passed 14 Node results invoking 23 Python cases. The per-operation
bridge update is recorded separately in the private run's runtime-update proof;
the deployed model/config and admitted requests were unchanged.

Build `d70bd69` additionally forces UTF-8 only for child CLI capture on Windows.
Build `9b232ec` introduces a dedicated local Git delivery gateway: a genuine,
completed compare-and-swap refusal can settle as `not_applied`, while killed,
timed-out or unproven attempts remain unknown. It does not authorize automatic
rebasing or claim delivery of a refused candidate. Focused checks passed 36/36.

Build `7691288` adds durable original-stop reconciliation and bounded read-only
terminal polling after one stop command. It also exposes trusted-local
`pauseAdmission()` and `resumeAdmission()` on the paid ledger, compatible with
O's existing markers. Pause fences fresh and replayed reserve/start transactions;
it leaves accounting and owned cleanup available. Already-authorized external
work may still finish. Existing lower budgets are preserved by both pilot
drivers rather than reset to the default experiment budget.

A fresh Modal attempt `modal-20261002-r2` began at build `5b73656`, using distinct
App/Volume/operation/reservation identities. The same pinned model and transport
are used, with a 3600-second CPU prefetch and a derived 4200-second local bridge
bound. Focused offline validation passed 19/19. Its deployment completed in
10,232 ms. An independent provider observation at **00:00:41 UTC, October 3**
confirmed one prefetch runner/input and zero inference runners/inputs. This
establishes its actual running CPU stage, not completed weights or inference.

An identity-bound read-only observation at **00:18:11 UTC** confirmed that R2's
weights Volume uses filesystem version 1. Version 1's random-write overhead is
a plausible performance lead for this parallel download, not a demonstrated
cause. Modal documents improved random access in version 2 and considers
rebuildable model caches suitable for its beta; the isolated version-2 variant
was independently qualified and used for the fresh R3 experiment after R2
retired. [Modal volume documentation](https://modal.com/docs/guide/volumes).
File counts and a timed-out log observation do not prove download completion,
failure or byte progress. No direct model call or native Modal-backed FLUJO Flow
has yet been proven.

Read-only inspection of the running compiled FLUJO adapter also found that the
Flow path does not forward HTTP `max_tokens` into its Process node. R2's authored
fixture requested 64 tokens over HTTP but would have used its configured
model/server output bound of 1024. That Flow was never created or invoked.
The committed R3 fixture puts 64 directly on the node and binds its exact
digest. Stricter smoke acceptance requires one assistant choice, a normal
stop, no tool/function calls, the expected returned model and the exact ready
object. The driver's own success alone is insufficient; raw response and
identity-bound receipts require independent review.

## Adopted source qualification

Two compatible follow-ups passed isolated review and were applied only after
R3's original run ended and owned retirement was witnessed. The lifecycle patch supports task
release and retirement only for never-provision-bound leaves, preserving reviewed
work and paid holds. Its author passed 76 affected checks; an independent reviewer
passed 32 lifecycle/adversarial cases. Patch SHA-256:
`d0e4f42520a4ef122b3c4f67527a139b16a7e158b6503de3f45cf49150513364`.

The low-memory HTTP variant disables Xet and HF Transfer before Hub import, uses
one download worker, sends no cached Hugging Face token, and verifies the pinned
Hub version and actual private download metadata. It retains the same resources,
timeouts, model revision, inference acceptance, cleanup and billing contracts.
Independent validation passed 35 focused Node checks and nine socket-blocked
probes against actual official Hub 0.36.0 source. The Node checks invoke 54 Python
test methods; a separate focused Python execution covers 44 of those. Corrected
inventory metadata did not change source or rerun tests. This is offline
qualification, not demonstrated cloud throughput, peak memory or download success.
Patch SHA-256:
`fb982f97eef5986781c34e222f882fa9fbe72fc464dad44ca4bb981a3ccf7f3a`.
Independent report SHA-256:
`eddbafc221ad2f0e5444f289a9289d04a6858f0710e999d6ad26efba08cbbd16`.
The full allowance remains held; adopting either patch does not admit another
paid experiment. Combined isolated qualification passed **188/188 Node results**,
exit 0, with no skipped or cancelled tests. A pre-test preload setup failure is
preserved separately. A subsequent non-rerunning independent audit verified the
two exact input patches, the 11 changed files, saved TAP/execution result, and all
47 staged source hashes. Source differences from the individual stages are only
CRLF-to-LF normalization; unchanged shared files retain their original raw hashes.
Combined patch SHA-256:
`d7620687dc89d2853eeec59487ddb3aedf93b098aeded9e2caba9ed052337544`.
Artifact manifest SHA-256:
`1eaa7fed6bf592e423c41a88cd77bb1fa3d3f11a02c769578653e3cddf86f897`.
Adoption commit `0948fdd9ff7f5d379982e6e7286fd220236a1993` contains those exact
11 reviewed files. Root's post-adoption proof and independent validation at that time
matched the 47 qualified stage files and 44 compared shared source files after
line-ending normalization. That adoption did not rerun the shared suite or change
extra runtime source. Post-adoption proof:
`.factory/integration-stage/run-2026-10-03T01-49-59-785Z-offline/root-adoption-byte-verification.private.json`,
SHA-256 `18e404b495883689e8d7f0b9d9370f76512b4c253a1bbe751491fa7eec2e0416`.
The corrected source-bound logical-closure wrapper SHA-256 is
`3bf44c228d2abe34cfff12185de7cfa5ca5a3a69a5e4658c2f5374e73a6084e9`;
it executed the documented local closure after validation. The low-memory HTTP
path has not been cloud executed, and its performance is not proven.

An authenticated local API witness at **02:38:50 UTC** confirms process build
`6fcd718592ebf86b2d546f0eaab2cb5b159a4140`, schema 1, Fly-controller revision 89,
paused admission and `commands: false`. The independent paid revision is 17:
four retired-meter-pending reservations, 10,000 held cents, zero unallocated,
24 conservatively rounded partial cents, final spend null and billing incomplete.
That port 4343 process still exposes only the Fly execution controller; the
separate Modal and documentation journals are absent from its snapshot. Its
process and snapshot/events contract were left unchanged when port 4344 started.
Protected API witness SHA-256:
`783750aa183be89c5295f87e6db00e9ccfec8ee11eb102fd5080e268ef0a427b`.

## Modal journal observation qualification

Source commit `67997585baa897bd7586fe21b9a755c89739a1a3` changes eight files for
the sanitized reader, owner-private configuration, CLI, authenticated
routes, tests and observation contract. The complete qualified suite ran on
Node **24.19.0** from **03:03:58.026 to 03:04:15.886 UTC**, with explicit
`--test-reporter=tap`: **270/270** passed, process exit 0, no failures, cancellations,
skips or todos. All 45 recorded source files were unchanged before and after the
execution. Qualification proof:
`.factory/qualification/modal-observation-a54f8ad9-72d9-4958-8e28-35d5bbc3c2df/combined-qualification.private.json`,
SHA-256 `e153fe33e5eda429724bc71c2a8802ae6c45419b8b58cf3674c2158b8de68e1d`.
Saved TAP SHA-256:
`dd86a68c945da941a9438a8cf39b339611169fd819081c420f6470b4f3aaa0bc`.

An earlier execution's default spec output reported 270 passing checks, but its
recorder failed after execution while expecting TAP, before persisting child exit
and source inventory evidence. The source, raw output and private failure note
were preserved; no product source changed. A justified repeat with the corrected
recorder captured the complete evidence above. This new qualification was not a
single execution, and it does not borrow the historical 188-test result.
Preserved recorder-failure note SHA-256:
`dee150fb46f0a84de4d69a81f523acca85574a907bf039d3582d3346f5f7989f`.

A fresh authenticated HTTP witness at **03:05:45.936–03:05:46.130 UTC** checked
the separately started `127.0.0.1:4344` API, reporting full build
`67997585baa897bd7586fe21b9a755c89739a1a3` and factory ID `factory-live-pilot`.
Both `/v1/modal-runs` and the factory-scoped route returned 200, exposing exactly
three registered runs and 15 historical operation records. All three prefetch
records remained unknown. The existing snapshot contract returned 200;
unauthenticated access returned 401, POST 405, query parameters 400 and a wrong
factory ID 404. Observed database logical states and main/WAL bytes were unchanged
throughout the witness, which made zero provider calls. Protected witness:
`.factory/viewer/modal-observation-witnesses/modal-api-211f3c38-0494-4146-b443-6524f63900a8.evidence.private.json`,
SHA-256 `d73219e9fe4ee2566c2799f5f6856dec2986dced67fdbfe3a65cf53d0b22acb1`.

An independent adoption audit completed at **03:08:59.554 UTC**. It verified all
45 current raw and committed normalized source files against the qualification,
the exact eight-file adoption, saved execution/TAP records, and one additional
authenticated local API read. Every run contains exactly `create-volume`,
`deploy`, `prefetch`, `stop-app` and `delete-volume`; unknown outcomes, logical
records, main/WAL bytes and paid accounting remained unchanged. It did not rerun
tests or call a provider. Protected independent audit SHA-256:
`bd181bd348cf430d2c93e244df9784628a1c126eac4a6dffbc65694a232be38b`.

This route explicitly reports `registered-modal-operation-journals` scope,
`persisted-local-operation-journal` basis and provider freshness `not_observed`.
Its content-SHA journal revisions are separate from the controller cursor and the
numeric paid revision. Response read time does not establish fresh provider state.
Successful historical cleanup records do not resolve unknown prefetch, prove
current account-wide absence or establish inference/native FLUJO Flow success.
At that historical witness the port 4343 process remained build `6fcd718` and Fly-scoped; no frontend
opt-in, new model call, speed measurement or additional paid attempt occurred.

The witness's shared paid revision 17 reports four `retired-meter-pending`
reservations, 10,000 held cents, zero unallocated cents, 24 conservatively rounded
partial cents, final spend null and billing incomplete. Journal visibility and
successful cleanup do not release those holds or establish final billing. The
broader remaining proofs below stay unresolved.

## Pinned model startup and artifact qualification

Commit `8f5a94048e9c8be007cf3b5229607783b49cd47f` adopts exactly 14 files.
The final combined suite ran on Node24.19.0 from **04:01:07.256 to 04:01:23.912 UTC**:
**274/274**, exit0, no failures, cancellations, skips or todos. All 52 recorded
source files matched before and after; 17 historical paid-ledger/journal/manifest/
resource/report/main-WAL entries also matched. Protected proof:
`.factory/qualification/model-startup-45063dd5-419a-4332-8a12-c2e9ceb5058c/combined-qualification.private.json`,
SHA-256 `5c970489b197708d87124aebde345cfb0704bdada1ec44a23a697420f42548fe`.
Saved TAP SHA-256 `fdb821a231da827374840016d446b0c2c96e13fba5c441ad037c9f99d959facc`.

A first combined run reported 274 passes but was rejected because the helper's
comment changed during execution, then was restored. Its source-mutation record
is preserved at SHA-256 `7588076ae31ea2cede4a9fa754aa5d77dac9b79c20f71ba3585dff97a0663025`.
An interrupted replacement saved only a pre-snapshot; its test outcome is unknown,
and its note is preserved at SHA-256 `f1493a15f0da6afac85b602a1b88468bfd5fc41bbd63b06757823c85c75dd91f`.
The final run above follows confirmed source freeze; prior attempts are not borrowed
as current qualification.

The helper pins the official revision's 13 files, including four LFS shards, and
streams full size/hash verification before prefetch's explicit commit and serve's
engine launch. Read-only preparation validates helper/manifest source identity
before paid resource admission; durable deploy/prefetch requests and a closed,
typed private success receipt bind the same source. Genuine tagged vLLM parser
probes qualify the logging registration; the combined suite captures the adapted
actual serve command with a mocked artifact gate. Synthetic artifact fixtures do
not establish actual model completeness. Full model scan duration, mounted
VolumeFS behavior, peak memory, full engine/GPU startup and inference remain
unmeasured. Concurrent writers and later independent vLLM opens remain outside the
guard's atomicity claim; the Windows restored-mtime limit is documented in the
[model definition](../../modal/README.md).

Independent adoption at **04:03:31.375 UTC** verified the exact 14-file commit,
all 52 current raw and committed normalized source pins, saved execution/TAP,
protected proof permissions and unchanged historical paid files. It did not rerun
tests or call providers. Protected audit:
`.factory/qualification/model-startup-adoption-20261003/independent-review.private.json`,
SHA-256 `ee29ebf831427673013bf7f873dce2661d02b4de5bb049f8a7a01c5ef7073ca4`.

After both old local endpoints returned ECONNREFUSED, the read-only API was restored
on `127.0.0.1:4344` at build `8f5a940`. Actual authenticated checks at
**04:04:51.158–04:04:51.369 UTC** returned exactly three journals/15 operations,
three unknown prefetches, the existing snapshot, and the expected 401/405/400/404
rejections. Logical contents and main/WAL bytes stayed unchanged; zero provider
calls or paid dispatch occurred. Protected witness SHA-256:
`0864091d2a36907027d79890ee980260ca012ea54e8e68bd4687832e2112d279`.
Port4343 was not restored and frontend adoption is not implied.

A read-only billing UI inspection ending **03:19:23 UTC** showed current workspace
usage/credit estimates and only visible invoices dated October1/September4,
preceding these factory runs. Neither that history nor the workspace's displayed
zero net spend finalizes an owned run. No payment, limits or settings changed.
Minimized protected inspection SHA-256:
`1f72b059dffde70e53b73b693b590b5097a1e536d6945a13cd0b80c30a746039`.
Shared revision17 still holds all US$100; recorded partial observations round to
24cents, final spend remains null, and no new paid attempt is admitted.

## Provider-bound logical closure and actual adoption

Commit `8dce857df549f29c69e566fa7d927196cb324c3c` changes exactly three files:
the controller, the built-in provider-retirement observer and 14 dedicated
regression cases. The complete Node 24.19.0 suite ran from **04:28:24.858 to
04:28:42.366 UTC**: **288/288**, exit 0, no failures, cancellations, skips or todos.
All 54 raw source pins matched before/after execution and all 29 protected Fly,
Modal and paid-state pins were unchanged. Protected qualification:
`.factory/qualification/provider-cell-closure-d3b9f80e-39aa-4c6f-b805-0073caabbaff/combined-qualification.private.json`,
SHA-256 `4c5ea8836cf3943c4ffe4a4bff5cb5230d809e00c5c194f4fc3a9c31b57a7071`.
Raw TAP SHA-256:
`97bb3081d8e1515ba012d9034a3a35dee325bc5db6efdf06657b257a24597cdc`.
Independent committed-tree audit SHA-256:
`42d1f462676d7926e9cb1ccc69680202ae1fbd86550da949c1aba7c585ffdc6a`.

The new path requires a successful original provision and matching successful
owned cleanup, correlated cloud-confirmed destroyed ManagedCloud records, a
fresh trusted-CLI inventory, exact cell/effect/request bindings and the existing
leaf/task/causal-effect/allocation guards. Its process-bound proof expires after
60 seconds using wall and monotonic clocks; current identities and artifact bytes
are checked inside the closure transaction. Exact completed replay returns the
recorded result without another provider command or budget transfer. The original
controller receipt did not retain attempt/owner IDs; their historical correlation
uses the private managed records, admitted request digest and timestamps.

Evidence scope is explicitly
`owned-fly-teardown-recorded-and-app-not-returned-by-configured-inventory`.
An inventory covers the configured credential's returned view; it does not
certify global provider absence or general worker quiescence.

The first application stopped before dispatch because its prepared report was
127,314 bytes and the private reader's default maximum was 65,536. No intent,
provider call or controller mutation occurred. The exact first driver and failed
attempt are preserved; failure proof SHA-256:
`106c2431d6f4502ab7f5d723c509c2a550eabe7450fe257fdecb2993c18445e5`.
The revised private driver uses a bounded 1 MiB preparation read and a fresh r2
evidence directory. Its independent correction review SHA-256 is
`74e3769ac997c09f38f4ed8eb9629d2252873974f9fd7bee82a8b3df5f7c08c2`.
Production source and its qualification were unchanged by that correction.

The qualified r2 driver made exactly two read-only Fly inventory commands and
applied child retirement at event 90, then parent retirement at event 91. Root
logical unallocated capacity changed **4,000 to 10,000 cents**, returning **6,000
once**. The child's 1,500 allocation was nested inside the parent's 6,000. The
original 89 events, six provider effects, reviewed artifacts, bindings and
root-owned running `launch-parent` task were preserved. Zero-allocation
`local-verifier` and `live-watcher` cells were unchanged. The 27 non-controller
protected file pins and complete paid rows remained unchanged. Paid revision 17
still holds US$100, with zero admission capacity, 24 conservatively rounded
partial cents and null final billing. `workerQuiescence` remains unverified.

Protected adoption: `.factory/provider-cell-retirement-20261003-r2/adoption.private.json`,
SHA-256 `679701746a6bf52da94a01fef0af9ad6e7f562c7c7244b8e481de9d986f4ab0b`.
Independent outcome audit SHA-256:
`fe4da2d2e3f86fd2590565194c251614c18c06227a0870cc7422e55cef822f10`.

Actual HTTP checks at **04:34:50.958–04:34:51.133 UTC** showed both retired cells,
controller revision 91 and the unchanged running task and paid projection. All
three Modal journals still expose their original 15 operations and three unknown
prefetch outcomes. SQL and main/WAL bytes were stable during those HTTP reads.
The existing port 4344 process was not restarted: its actual presentation build
was then `8f5a940`, distinct from repository runtime source `8dce857`.
Protected HTTP witness SHA-256:
`1e545a0d0dca944e0daaae73d21486e4e00a92e0ba90b4bf5bd7be5644361bb4`.

## Remaining proofs

- Native remote peer enrollment, autonomous child provisioning and authenticated
  communication between deployed peers. The successful child request was
  coordinator-mediated; the new advisory protocol is qualified locally only.
- Independently hosted recovery and cross-host delivery ownership; a same-host
  watcher cannot recover from loss of the host itself.
- Activation and upstream publication of the delivered native FLUJO runtime
  improvement. The outcome repair passed source-pinned acceptance and local
  delivery; no PR, push, upstream merge or deployed runtime activation occurred.
- Live activation of the qualified terminal-task source after coordinated reader
  rollout; targeted draining and broader provider-evidence closure for failed or
  unresolved provisioning outcomes. Initial task release, explicit typed operation
  completion/cancellation, unprovisioned leaf retirement and the narrow successful
  Fly teardown are implemented in source.
- Mounted Modal model validation, GPU/engine startup, direct inference and actual
  native FLUJO Flow execution. Successful local artifact checks establish the
  snapshot bytes at their observed time; they do not establish those cloud results.
- Measured self-improvement: comparable baseline/candidate delivery outcomes,
  protected evaluations, explicit activation and rollback. More workers or a
  successful model request do not establish improved development speed.

The [lifecycle document](../../LIFECYCLE.md) distinguishes the implemented initial
subset—task release, never-provision-bound leaf retirement, qualified successful
Fly teardown, ready-cell authority, causal guards and allocation conservation—from
broader proposals. Completed/cancelled task values are qualified in source;
their live use still requires coordinated adoption by active strict readers.

The shared FLUJO source, owner default-model binding, paused hackathon automations
and unrelated cloud resources were not reset or resumed by these experiments.
