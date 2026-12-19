# Self-hosted models on Modal

FACTORY can serve an open-weight model on your own Modal GPUs with vLLM, so workers run on it
instead of a vendor API: source code and prompts stay in your account. The served endpoint
speaks the OpenAI Responses API (Codex), the Anthropic Messages API (Claude Code) and Chat
Completions, and plugs straight into `plan.modelProvider` and the local lite workers. Cloud lite workers can
run any of their programs on it (`plan.workerProgram`: Codex, Claude Code or FLUJO).

This folder is separate from `modal/`, which holds the earlier pilot definitions.

The same profiles also run on RunPod GPUs (B300, B200, H200), for example on RunPod credits:
see [runpod/README.md](runpod/README.md).

## Profiles

| Profile | Model (served name) | GPU | Price while running | Context | Notes |
|---|---|---|---|---|---|
| `qwen` (default) | Qwen3.8-27B FP8 (`qwen3.8-27b`) | 1 × H100 80 GB | ~$5.18/h | 262,144 | vLLM 0.30.0; parsers `qwen3_xml` / `qwen3`; thinking on; reads images |
| `nemotron` | Nemotron 3.5 Super VL 120B-A12B NVFP4 (`nemotron-3.5-super-vl`) | 1 × B300 288 GB | ~$10.33/h | 262,144 | vLLM 0.32.0 release image (pinned by digest); parsers `qwen3_coder` / `nemotron_v3`; text only |
| `qwen4` | Qwen4-35B-A3B FP8 (`qwen4-35b-a3b`) | 1 × B300 288 GB | ~$10.33/h | 524,288 (up to 1,048,576) | vLLM's official Qwen4 image (pinned by digest); parsers `qwen4`; text only; agents compact at 240k |
| `qwen4abl` | Qwen4-35B-A3B abliterated, FP8 on load (`qwen4-35b-a3b-abliterated`) | 1 × H100 80 GB (H200 next; on RunPod also RTX PRO 6000 96 GB) | ~$5.18/h | 262,144 | vLLM's official Qwen4 image (pinned by digest); parsers `qwen4`; gated weights (Hugging Face token); reads images: up to 64 a request, each at most 4,096 tokens; agents compact at 240k |

A model that reads images loads its vision encoder; the memory check counts it (`vision_gib`, 2 GiB for
`qwen4abl`: 0.83 GiB of encoder weights plus room to encode an image). A text-only profile passes
`--language-model-only`, which skips the encoder; such a server refuses every image ("At most 0 image(s)"),
so its description says `inputModalities: ["text"]`.

Prices are Modal list prices (GPU plus the reserved CPU and memory, `prices.json`, checked
2026-12-08), per running replica. They are estimates, not invoices; storage, egress and image
builds are extra. A replica with no requests stops after the profile's scale-down time (10 or
8 minutes) and costs nothing while stopped. Each replica is its own web function with at most
one GPU container (`replicas` 1–4), so the GPU count cannot grow by itself.

The Nemotron profile has named flag sets (`variant`), all checked against vLLM 0.32.0, the
current stable release:

| Variant | Adds | Use |
|---|---|---|
| `base` | FP32 Mamba state | reference |
| `fast` | async scheduling, FlashInfer Mamba kernel | 128–200 long conversations per GPU, full precision |
| `mtp1` (default) | `fast` + multi-token prediction, 1 draft token | up to ~128 conversations; each agent much faster |
| `mtp3` | `fast` + 3 draft tokens | up to ~32 conversations |
| `mtp1-fp16` | `mtp1` + FP16 Mamba state with stochastic rounding (lower precision) | MTP speed at ~190 conversations |

All Nemotron variants use prefix caching for the hybrid model (`--mamba-cache-mode align`,
`--enable-mamba-shared-prefix-checkpoint` with MTP) and load the language model only.

The Qwen4 profile runs Qwen's own FP8 weights with an NVFP4 attention cache, and its variants are
checked against the pinned Qwen4 image:

| Variant | Adds | Use |
|---|---|---|
| `fast` | async scheduling | reference, no token guessing |
| `mtp1` | `fast` + multi-token prediction, 1 draft token | full-precision DeltaNet state |
| `mtp2` / `mtp3` | 2 or 3 draft tokens | a few agents that want the fastest single answers |
| `mtp1-fp16` (default) | `mtp1` + FP16 DeltaNet state with stochastic rounding | 15–20% more throughput; all quality checks matched `mtp1` |

For the most throughput on short requests add `{ max_num_seqs: 1024 }`. Longer conversations need
no other setting than `{ max_model_len: 1048576 }` (and a higher `compact_tokens` for the workers).

## Measured (long agent conversations, 300-token answers, histories 11k–100k tokens)

| Setup | Comfortable agents (turn ≤ 10 s, cache hits ≥ 85%) | Each agent | $ per agent-hour (at the 2026-11 prices) |
|---|---|---|---|
| Qwen, 1 × H100 | 8 | 39 tok/s | 0.61 |
| Nemotron `mtp1`, 1 × B300 | 64 (128 busy) | 57 tok/s (32 busy) | 0.13 (0.066 busy) |
| Nemotron `fast` / `mtp1-fp16`, 1 × B300 | 192 busy | 14 / 23 tok/s | 0.044 |

On one H100 the Qwen model's GPU cache (about 660k tokens) cannot hold more than about ten such
histories: cache hits fall from about 90% to 15% and answers wait 40–140 s. The B300 holds
23 million cache tokens, about 35 times more. In a real 190-agent coding run (10 lite-worker
machines × 19 Codex sessions, `fast`), one B300 carried about 170 requests at once with none
queued. The GPU cache was at most 37% full and 84% of 464 million input tokens came from the
prompt cache. The run wrote 12.5 million output tokens in 2 h 18 min for about $20 of GPU time.
Cold starts: Qwen 4–5 min (first 7.5 min); Nemotron about 9.5 min (weights from the volume plus
kernel compilation).

Qwen4 on one B300, same kind of load test with histories up to 256k or 512k tokens (details,
method and the short-request speed records in [bench/RESULTS.md](bench/RESULTS.md)):

| Histories up to | Comfortable agents (turn ≤ 10 s) | Each agent | From the prompt cache | $ per agent-hour |
|---|---|---|---|---|
| 256k | 128 (160 at 10.5 s) | 53 tok/s (43) | 96% | 0.081 (0.065) |
| 512k | 96 | 60 tok/s | 98% | 0.108 |

A fresh 524k-token prompt is read in about 6 s and answered at ~490 tok/s; the next turn of that
conversation starts in 0.2 s. With short requests (512 in, 512 out) one B300 writes 21,700 tok/s at
256 requests at once and 30,200 tok/s at 1,024.

## Use it

Needs Python 3.10+ with `pip install modal` and a signed-in Modal profile
(`modal profile current`). The private folder holds the journal and, by default, the key; keep
it out of Git.

```sh
factory-selfhost profiles
factory-selfhost deploy --dir ./private/model --profile nemotron --prefetch   # CPU weight download first, then deploy and verify
factory-selfhost endpoint --dir ./private/model --out endpoint.json            # provider description, no key
factory-selfhost key --dir ./private/model --out ./private/model-key           # backend only
factory-selfhost stop --dir ./private/model                                    # GPU off now; deploy again to resume
factory-selfhost retire --dir ./private/model                                  # delete app, secret, volumes and key
```

```js
import { ModalSelfHostedModel, FactoryCloudLiteFleet } from 'flujo-factory';

const model = new ModalSelfHostedModel({ directory: '/absolute/private/model' });
await model.deploy({ profile: 'qwen', overrides: { replicas: 2 } });
const modelProvider = model.endpoint();              // validated provider description
await fleet.deploy({ ...plan, model: modelProvider.model, subagentModel: modelProvider.model, modelProvider },
  { image, bundlePath, providerKey: await model.key() });
// ...
await model.retire();
```

`deploy` creates an owned app name (`<prefix>-<profile>-<12 hex>`), checks the active Modal
profile and workspace, and generates a fresh key that only Modal's secret and your credential
store hold. It then deploys and proves each replica serves the expected model: the catalogue
lists it, and one non-thinking completion returns an exact challenge. Modal's 303 result links
are followed on the same origin only, so the POST is never repeated and the key never goes to
another host. Any uncertain remote outcome leaves the model `unknown`. It is never retried
automatically; `retire` reconciles it. `stop` and `retire` refuse a different Modal workspace and
look in the Modal environment of the deployment, and `retire` checks that the secret and both
volumes are gone. A deployed app that Modal's list does not show counts as stopped only when the
stop command worked or Modal says it has no such app; otherwise the outcome stays `unknown`. Both
also work when the process that deployed the model ended in the middle.
`adopt({ appName, profileName, workspaceName })` takes over an owned app that an earlier
version of your app created, in the `unknown` phase, so `retire` can clean it up.

Overrides are explicit settings fields, for example `{ replicas: 2 }`, `{ variant: 'fast' }`,
`{ enable_thinking: false }` or `{ scaledown_minutes: 2 }`. Unknown fields, unpinned images and
settings that would not fit the GPU are refused before anything is created.

- `request_timeout_minutes` (default 30) is the longest single request. Modal's starter plan never
  schedules a GPU function whose limit is 45 minutes or more: the deployment and every request
  then wait without an error. Raise it only on a plan that allows it.
- `weights_volume` / `compile_volume` name an existing volume that already holds the weights (a
  Hugging Face cache) or vLLM's compile caches, for example one an earlier deployment filled. The
  app uses it instead of creating its own; `retire` never deletes it.

## Things to know

- vLLM's `--api-key` protects `/v1/*`; `/health` and `/metrics` answer without it (counters only).
- A request to a cold replica is held, not refused, until the container is up.
- Qwen3.8's chat template accepts reasoning efforts `low`, `medium` and `xhigh` and rejects
  `high`. Nemotron's template ignores the effort; `enable_thinking` switches thinking.
- Spread workers over replicas (`baseUrls[i % n]`), so each worker keeps its prompt cache on one GPU.
- Offline checks: `python -B -m unittest discover -s selfhost/modal -p "test_*.py"` and
  `node --test test/selfhost-modal.test.mjs`. Neither makes a cloud call.

## Spend watchdog

`selfhost/modal/watchdog.py` keeps paid Modal runs under a spending limit you set. Modal's own
billing report shows complete hours only and can arrive late, so it cannot stop a run in time.
The watchdog keeps its own count from the running containers, compares it with the report, and
stops the run itself. It can also stop the run at a set time (a deadline), and run your own stop
commands for paid things outside Modal, such as rented machines. Start it before the paid step and
keep it running until the step is over.

```sh
python selfhost/modal/watchdog.py --config spend-watch.json          # watch until Ctrl+C
python selfhost/modal/watchdog.py --config spend-watch.json --once   # one check, one JSON line
```

```json
{ "schema": "factory.spend-watch/1", "limitUsd": 5, "warnUsd": 4, "since": "2026-01-01T09:00:00Z",
  "apps": [ { "match": "exact:factory-qwen4-0123456789ab", "usdPerHour": 10.33 },
            { "match": "prefix:p1-qwen4", "usdPerHour": 10.78 } ],
  "ledger": "/abs/spend.jsonl", "state": "/abs/spend-state.json", "intervalS": 30, "billingEveryS": 600,
  "countFrom": "earliest", "startAllowanceS": 30, "deadlineFile": "/abs/deadline.json",
  "stopLocal": { "dockerContainers": ["runner"], "pidFiles": ["/abs/router.pid"],
                 "commands": [ { "name": "workers", "argv": ["/abs/stop-workers", "--all"],
                                 "confirmArgv": ["/abs/stop-workers", "--all", "--check"],
                                 "timeoutS": 300, "reasons": ["limit", "deadline"] } ] } }
```

- `apps` names the apps to watch: `exact:<app name>`, or `prefix:<text>` with at least 4
  characters. `usdPerHour` is the price of one container of that app: for a deployment, its
  `usdPerSecondPerReplica` times 3600 (do not round it down); for the bench container of
  `selfhost/bench` (one B300, 16 CPU cores, 128 GiB) it is the GPU plus 16 cores plus 128 GiB at
  the prices in `selfhost/modal/prices.json`, about 10.78. A rule that covers both (such as
  `prefix:p1-qwen4` for a deployment made with `--prefix p1` and a bench run named `p1-qwen4-...`)
  takes the higher price. Paths must be absolute. `limitUsd`, `warnUsd`, `since`, `apps`, `ledger`
  and `state` are required; the rest is optional. Unknown fields are refused, also inside
  `stopLocal` and each command, so a misspelt limit cannot pass unnoticed.
- Every `intervalS` seconds it reads `modal container list` and `modal app list`, and counts each
  container of a watched app at its app's price. Every `billingEveryS` seconds it reads
  `modal billing report` for the complete hours since `since`. For each complete hour the total
  takes the higher of the two counts, and after that its own count.
- When a container starts to count, `countFrom` decides. Modal bills a container from the moment it
  is created, but shows its start time only once it runs ("Pending" until then). With
  `"earliest"` (the default) a container counts from the earlier of the first check that listed
  it, Pending or not, and the start time Modal reports. With `"start"` (the older rule) it counts
  from Modal's start time only, so a Pending container costs nothing until it starts. With
  `"earliest"`, Pending containers count in the total; under both rules they count in the
  look-ahead below.
- `startAllowanceS` (0 to 600 seconds, default 0) covers the time between a container's creation
  and the first check that lists it, which the watchdog cannot see: it is added once to every
  container, so its count starts that much earlier. A value near `intervalS` covers the gap.
- The state file keeps every container it has seen, so a restarted watchdog goes on with the same
  total. Each container keeps `firstSeenAt`, `modalStartedAt` (null while Pending), `startedAt`
  (when it starts to cost) and the rule it is counted by, so a later change of `countFrom` or
  `startAllowanceS` never changes containers already counted. State files written before
  `countFrom` existed (no `modalStartedAt`) load and go on by the `"start"` rule. The ledger gets one
  JSON line per check (totals, running containers, the deadline that applies, action).
- At `warnUsd` it prints one warning. When the total, plus what the running containers would add
  in one more check and one more minute, reaches `limitUsd`, it stops the run with the reason
  `limit` and exits with code 3 once the stop is confirmed.
- **Deadline.** `stopAtUtc` (an ISO time with a time zone) and `deadlineFile` (an absolute path,
  not the ledger or the state) set a time at which it stops the run with the reason `deadline`
  and exits with code 5 once the stop is confirmed. The earlier of the two applies. The file holds
  `{"schema": "factory.watchdog-deadline/1", "stopAtUtc": "<ISO time>"}` and is read again at every
  check, so another program (for example the one that starts the paid run) can set, move and clear
  the deadline without restarting the watchdog. Write it to a new file and rename that over the old
  one, so the watchdog never reads half a file. A missing file means no deadline from it, also when
  a value was read before: removing the file clears its deadline. A file it cannot read or
  understand is logged at every check and the last good value stays. When the limit and the
  deadline both hold at one check, the stop is a limit stop.
- **A stop**, whatever its reason, runs these steps in order: `modal app stop` for every watched
  app, `docker stop` for the listed containers, then it ends the processes named in the pid files
  (not a process that started after its pid file was written: that is another process that got the
  same number), and last it runs the commands of `stopLocal.commands`, in list order. It then checks
  every 15 seconds, for up to 5 minutes, that everything is stopped.
- **Stop commands** (`stopLocal.commands`) stop paid things the watchdog cannot see. Each needs
  `name` (letters, digits, dots, dashes and underscores, each name once), `argv` and `confirmArgv`
  (lists of strings whose first word is the program's absolute path) and `timeoutS` (1 to 3600
  seconds). `reasons` (optional) lists the stop reasons the command runs for, some of `limit`,
  `deadline` and `fail-closed`, each once (default all three). A command whose `reasons` leave out
  the stop's reason is not run and plays no part in the confirmation (`skipped` in the report).
  So a command whose `reasons` leave out `fail-closed` (as in the example above) does not run
  when Modal cannot be read; what it would stop goes on until its own limits end it.
  A command runs without a shell and with no input; at `timeoutS` it is ended together with every
  process it started, and that run counts as failed. One failing command never skips the next.
  The commands run in the background, one after another, while Modal is read every 15 seconds and
  what it still shows is stopped again, so a slow command never holds back a Modal stop. Once every
  command has run, its check `confirmArgv` runs; exit code 0 means "all stopped". Where a check
  fails, that command runs again and is checked again every 15 seconds. The report (`commands`)
  lists every run with its name, step, exit code, seconds and the end of its output, with anything
  that looks like a key masked; `remainingCommands` names the commands whose check still fails.
  `factory fly-jobs stop-all` with its `--check` form is such a pair (see WORKFLOWS.md,
  "Disposable job machines").
- A stop is confirmed only when Modal shows everything stopped and the check of every command that
  ran exits 0. If it cannot read the container list for 5 minutes in a row (or a check keeps
  failing that long), it stops the run the same way with the reason `fail-closed` and exits with code 4 once everything is stopped. Bad
  config or state: exit code 1. Ctrl+C ends it with code 0.
- When every watched app that ran at the last check is missing from Modal's app list at once, it
  takes the answer for another workspace's or environment's (Modal goes on listing an app for a
  while after it stopped): it logs that, goes on counting, and treats the list as one it cannot
  read, so it stops the run after 5 minutes.
- It exits with 3, 4 or 5 only once the stop is confirmed. If the stop cannot be confirmed (Modal
  refuses it, cannot be read, the stop itself fails, or a command's check keeps failing), it prints
  an error and keeps running. A stop that is not confirmed has already kept trying for 5 minutes;
  the watchdog then waits `intervalS` and runs the whole stop again while its reason still holds
  (also when a check itself fails), so a new try starts about every 5.5 minutes. While a command's
  check still failed at the end of the last stop, the stop is tried again at every check even when
  its reason no longer holds, because what the command stops may still run. Every try goes to the
  ledger and to `stops` in the state file, until a stop is confirmed. Stop the apps by hand
  meanwhile.
- A last entry in the state's `stops` with `confirmed: false` means a stop was needed and is not
  confirmed: start nothing paid, even while the watchdog still checks and `lastCheckAt` stays
  fresh. A script that checks the watchdog before a paid step must read `stops` too, not only
  `lastCheckAt`. A stop still being tried again lives only in the running watchdog: after a restart,
  check the last `stops` entry and, if it is not confirmed, run the commands it names under
  `remainingCommands` by hand.
- `--once` makes one check and prints one JSON line. It updates the state and the ledger and asks
  for a fresh billing report, but it never stops anything and never runs a command: it exits with
  code 3 when the limit is reached and 5 when the deadline has passed, so a script can use it as a
  "may I start?" check. A state file that a running watchdog saved meanwhile stays as it is.
- It uses the Modal profile that is active when it starts, like `factory-selfhost`, and keeps to it
  when another one is activated later. Set `MODAL_PROFILE` to the profile of the deployment and
  check `modalProfile` in the first line it prints. A name given with `exact:`
  that no app has means that nothing is watched: the first check prints a warning, and every ledger
  line lists such names under `unmatchedRules`.
- Once the limit is reached, starting it again with the same state file stops the run again at
  once. To go on, raise `limitUsd` on purpose.
- What it does not count: storage, data transfer, image builds, discounts and credits (list prices
  only), and whatever the stop commands stop. Spending goes on for a short time while Modal stops
  the containers, so keep a margin between `limitUsd` and what you can afford. `modal app stop` is
  permanent: a stopped deployment needs a new deploy. The module notes at the top of `watchdog.py`
  give the full rules and limits.

## Checking a setting for garbled answers

The fastest vLLM settings (several draft tokens, lower-precision model state) can garble a small
share of answers. Three tools in `selfhost/bench/` check a setting with real agent traffic. None of
them runs anything that was recorded or answered; they read it as data. All need only Python's
standard library.

- `integrity.py` looks at one answer and flags the usual shapes of garbled output: an empty
  answer, an answer with only thinking where the agent needed text or a tool call, the same
  character hundreds of times in a row (a run of `!` or other marks already at 100), a phrase that
  repeats to the end, a sudden switch to a writing system the request never used, a mix of many
  writing systems, a broken tool call (arguments that are not JSON, a tool that was not offered,
  tool markup left in the text), chat-template tokens in the text and a repeated end-of-thinking
  tag. Every threshold is a named constant at the top of the file, set to stay quiet on ordinary
  answers (code, separator lines, tables, Chinese in the thinking, colours copied from a tool's
  output). A flagged answer is only a candidate: a person reads it before it counts as garbled.
  To scan the router's response log or a replay's answers file:

  ```sh
  python -I selfhost/bench/integrity.py scan responses.jsonl --requests requests.jsonl --out flagged.json
  ```

  The scan prints its counts as one JSON line and writes them, with the flagged answers, to the
  `--out` file. `incomplete` counts the router records that carry an error, for example
  `ROUTER_CLIENT_CLOSED` (the agent closed the connection before the answer was done) or an upstream
  failure; `incompleteByError` splits them by error code, and the `--out` file lists them. They are
  never flagged and do not count as answers: what such a record holds is at most the part of the
  answer that arrived before the break, so a tool call cut off mid-text or a missing finish reason
  says nothing there. That part is still read for the signs that do not need a whole answer (a run
  of one character, a loop, chat markup, salad, a script switch): `incompleteWithSigns` counts the
  incomplete records with such signs, and their entries in the `--out` file show the signs and the
  partial answer, so read those. A `ROUTER_UPSTREAM_BROKE` or `ROUTER_IDLE_TIMEOUT` record without
  an answer is worth a look too: the router also writes it when it got an answer but could not
  collect it (an error event inside the stream, or an Anthropic tool call whose input is not JSON).
  Answers without an error are checked as usual, also when they have no finish reason. `noAnswer`
  counts records without an answer and without an error, and replay lines of failed requests (which
  the replay client already replaced). The replay's own error kind `incomplete` (a stream that ended
  without `[DONE]` or a finish reason) is one of those `noAnswer` lines, not the scan's `incomplete`.

- `replay_corpus.py` rebuilds whole conversations from the request log of `factory router` (see
  WORKFLOWS.md, "Model router") and writes a corpus, `factory.replay.corpus/1`. Calls of one task
  (the text before the last `.` of the router's task id) form one group, so the replay can send the
  attempts of one task side by side. `pack` turns a JSON file into gzip+base64 text, the form in
  which files travel to the GPU container.

  ```sh
  python selfhost/bench/replay_corpus.py build --requests requests.jsonl --out corpus.json.gz
  python selfhost/bench/replay_corpus.py pack --in corpus.json.gz --out corpus.b64
  ```

- `replay_client.py` runs inside the GPU container next to vLLM. It sends the recorded requests
  again (at least 5,000 by default, streamed, answers capped at `--max-tokens`, conversations of
  one group side by side), checks every answer with `integrity.py`, reads vLLM's `/metrics` every
  30 seconds and raises an alarm when the share of accepted draft tokens drops well below the run's
  usual level. With `--batch-gz-b64` it also sends a list of ready-made requests (for example judge
  prompts) and keeps their answers in full. `result.json` holds the counts per rule, the flagged
  answers, a sample of 50 clean answers, speed and latency, the metrics and the batch answers; all
  answers also go to `/results/replay/<label>-answers.jsonl.gz`. `--check-inputs` only reads and
  checks the inputs, for free on your own computer.

  The client can also run on your own computer against a remote OpenAI-compatible endpoint (for
  example a hosted vLLM): `--url https://host[:port][/path]`. It adds `/v1/chat/completions`,
  `/v1/models` and `/metrics` to the path itself; an address that ends in `/v1`, as FACTORY's own
  endpoint addresses do, works as it is (the client drops that `/v1` first). The certificate
  and the host name are always checked against your system's trusted authorities; there is no
  option to turn that off. Plain `http` stays limited to `http://host:port` (the local vLLM, with
  at most that `/v1`). To
  keep the address and the key out of the command line, put them in environment variables and
  name those: `--url-env NAME` instead of `--url`, and `--key-env NAME` for the key (without it,
  the key comes from `VLLM_API_KEY`). A missing or empty variable stops the client before it
  sends anything, and the message names only the variable. An address or key read this way is
  never printed, never shown in an error and never written to the result or the answers file:
  about the endpoint the result records only `endpoint: {fromEnv, tls}`. Give `--results-dir <folder>`
  to keep the answers file on your computer.

  ```sh
  python -I selfhost/bench/replay_client.py --url-env REPLAY_URL --key-env REPLAY_KEY \
    --model <served model name> --label remote-1 --corpus-json corpus.b64 \
    --batch-gz-b64 batch.json.gz.b64 --results-dir <private folder> --out <private folder>/result.json
  ```

`agents.py` starts the bench container with one setting and runs the client in it. `--file` sends
more files next to the client (it needs `integrity.py`). The `p1-*` settings take their vLLM flags
from the `qwen4` deployment profile (through `selfhost/modal/settings.py`), so the bench serves
exactly like the deployment: `p1-mtp1-fp16` is the deployed setting, `p1-mtp1-fp16-sync` turns
off async scheduling, `p1-fp16-sync` also turns off draft tokens, and `p1-mtp1-fp16nosr-sync`
keeps draft tokens but turns off async scheduling and stochastic rounding. With a `p1-*`
setting, `agents.py` starts only when `--budget-usd` is given and `QWEN4_BENCH_APP` gives the
run its own Modal app name starting with `p1-qwen4`, like a deployment made with `--prefix p1`:
one watchdog rule, `prefix:p1-qwen4`, then watches both. The first line `agents.py` prints shows
the name. With a `p1-*` setting or the replay client it also needs `--out`, a folder outside
this repository: the record holds recorded answers and the batch answers, so keep it as private
as the router's logs. The corpus and the batch travel to the bench container on Modal.

The inputs: `corpus.b64` from `replay_corpus.py build` and `pack` (above), and the judge prompts as
`batch.json.gz.b64`, gzip+base64 text of a JSON list of `{id, body}` chat requests (a plain JSON
list becomes that with `replay_corpus.py pack --in batch.json --out batch.json.gz.b64`). A `model`
in a body must be the bench's served name, `qwen4-35b-a3b` (the check below refuses any other name:
vLLM would answer 404 for it). `agents.py` sends the `--corpus-json` file as `corpus.json` and
gives the client `--corpus-json corpus.json`, which reads gzip+base64 text; each `--file` keeps its
own name, so the batch flag after `--` names the same file. First check both inputs the way the
container will read them, for free on your own computer; then start the run, which starts a paid
GPU:

```sh
python -I selfhost/bench/replay_client.py --check-inputs --url http://127.0.0.1:8000 --model qwen4-35b-a3b \
  --label replay-1 --corpus-json corpus.b64 --batch-gz-b64 batch.json.gz.b64 --out check.json
QWEN4_BENCH_APP=p1-qwen4-bench python selfhost/bench/agents.py --name replay-1 --setting p1-mtp1-fp16 \
  --script selfhost/bench/replay_client.py --file selfhost/bench/integrity.py --file batch.json.gz.b64 \
  --corpus-json corpus.b64 --budget-usd <limit> --out <private folder> -- \
  --batch-gz-b64 batch.json.gz.b64 --requests 5000 --seed 1 --max-minutes <minutes>
```

`agents.py` stops the container when its own cost estimate passes `--budget-usd`, without waiting
for the client (a small budget also shortens the up to 27 minutes it waits for vLLM to load). Give
`--max-minutes` so the client ends, the batch included, and writes its result before that.
Offline checks: `python -B -m unittest discover -s selfhost/bench -p "test_*.py"`.
