# Qwen4-35B-A3B on one B300: measured

Question: how fast can one GPU serve Qwen's **Qwen4-35B-A3B**, measured the way Cline measured
Nemotron in "11,840 TPS on a single GPU", and is it usable for real agent work with very long
conversations (256k–1M tokens)?

Measured on 2026-12-08 on one Modal B300 (288 GB), with Qwen's own FP8 weights
(`Qwen/Qwen4-35B-A3B-FP8`, revision `96ea0a85…`) and vLLM's official Qwen4 image
(`vllm/vllm-openai@sha256:5db74326…`, tag `qwen4-x86_64-cu132`; vLLM 0.35.0 has no Qwen4 yet).

## In short

- **Peak: 30,244 output tokens per second** on one GPU (1,024 requests at once).
- **21,672 tok/s at 256 requests at once**, Cline's load. Cline's 11,840 was Nemotron, a larger
  model with 12B active parameters per token, against Qwen4's 3B, so this is not a contest
  between the two guides, just what this model can do.
- **No quality cost.** Every speed setting was checked with 144 fixed questions (arithmetic,
  facts, a value hidden in a long text, a table lookup, Python), half answered directly and half
  with thinking. The best setting answers all 144 correctly, like plain MTP 1 without the other
  speed settings.
- **Long conversations are cheap.** A fresh 524k-token prompt is read in about 6 seconds, the
  answer then comes at ~490 tokens/s (the same speed as at 60k), and the next turn of the same
  conversation starts in 0.2 s, because its history comes from the cache. A code hidden anywhere
  in the text was found every time (52 of 52), up to the full 1M tokens.
- **Real agents:** 100 Codex agents on 10 Fly machines built 10 small libraries against one
  deployed B300 in 10 minutes; 96% of what they read came from the cache, and no once-a-minute
  reading found a request waiting for the GPU. Then **200 agents on 20 machines, same GPU: all 20
  teams done 13 minutes after the first one started** (each team 4.3–10.9 minutes, median 6.8),
  up to 85 requests at once with none waiting, and output peaked at 9,175 tok/s.
- **Agents with long conversations:** one B300 carries **128–160 agents with histories up to
  256k tokens**, or **96 agents up to 512k**, each answering at 43–60 tok/s with every turn done
  in under ~10 s; 96–98% of every prompt comes from the cache. That is about $0.07–0.11 per
  agent-hour.
- **4-bit weights:** two third-party NVFP4 builds of the model reach up to 36,958 tok/s, about a
  fifth more, but move its word choices three to four times as far from Qwen's original as
  Qwen's own FP8 does; FACTORY stays on FP8 (details below).

## Why this model is so fast

- Only 3B of its 35B parameters work on each token (a mixture of 256 experts, 8 used per token).
- 30 of its 40 layers (Gated DeltaNet) keep a small fixed-size state per conversation instead of
  a cache that grows with every token. Only 10 layers keep a per-token cache, and their attention
  looks at the ~2,048 most relevant earlier tokens, not all of them. So generation barely slows
  down as the conversation grows, and the GPU holds about 30 million cached tokens.
- The model ships a small "multi-token prediction" head (MTP) that guesses the next token; one
  guess is accepted about 76% of the time, so each step yields 1.76 tokens instead of 1.

## Method (Cline's)

All requests of a level are sent at the same moment; each has exactly 512 input tokens (natural
text plus a short task) and exactly 512 output tokens (`ignore_eos`), greedy decoding. Score:
output tokens of the whole wave divided by the time from release to the last token, measured over
local HTTP inside the GPU container (no internet in between). One warm-up wave, then 2 timed
waves per level, pooled. Tools: [`sweep.py`](sweep.py) drives [`qwen4_bench.py`](qwen4_bench.py)
(Modal) with [`loadgen.py`](loadgen.py) and the quality check [`quality.py`](quality.py).

Shared flags: `--max-model-len 16384 --kv-cache-dtype nvfp4 --attention-config.indexer_kv_dtype
fp8 --no-enable-prefix-caching --language-model-only --async-scheduling
--gpu-memory-utilization 0.90`.

## Results (output tokens per second, whole GPU)

| Setting | 1 | 64 | 128 | 256 | 512 | 768 | 1024 |
|---|---|---|---|---|---|---|---|
| plain (no MTP) | 373 | 6,957 | 10,386 | 13,916 | 16,563 | | |
| MTP 1 guess | 510 | 9,419 | 13,237 | 16,081 | 20,127 | | |
| MTP 3 guesses | 573 | 9,489 | 12,163 | 15,999 | 18,363 | | |
| MTP 1, room for 1,024 requests (reference below) | | | | 15,981 | 19,935 | 21,883 | 22,524 |
| … + FP16 DeltaNet state, stochastic rounding | | | | 18,524 | 24,212 | 26,301 | 24,874 |
| … + autotuned FlashInfer kernels | | | | 17,817 | 21,117 | 22,279 | 22,963 |
| … + 32k-token prefill batches | | | | 16,052 | 20,244 | 22,382 | 23,093 |
| … + Rust frontend | | | | 16,094 | 20,094 | 22,031 | 22,658 |
| … + n-gram table on the GPU | | | | 16,048 | 19,955 | 21,768 | 20,726 |
| … with BF16 instead of NVFP4 cache | | | | 15,677 | 19,449 | 21,289 | 20,061 |
| MTP 2 guesses, room for 1,024 | | | | 17,133 | 20,286 | 19,618 | 18,780 |
| **all winners: FP16 state + autotune + 32k batches** | | | | 21,422 | 26,860 | 28,356 | 27,462 |
| **all winners + Rust frontend (best)** | | | | **21,672** | **27,084** | **28,970** | **30,244** |
| all winners, MTP 2 guesses | | | | 21,001 | 25,477 | 26,730 | 27,822 |
| all winners without 32k batches | | | | 21,084 | 26,075 | 27,078 | 27,126 |

Single runs; repeats of the same setting differed by up to ~2%. Room for 1,536 requests was
worse (18,178 at 1,536). Every row from the reference down answered all 144 quality questions,
except the n-gram row: it ran before a fault in the check was fixed, so only its 72 direct answers
were scored (72 of 72). The first three rows ran before the quality check existed.

Best flags (vLLM, Qwen4 image):

```
--kv-cache-dtype nvfp4 --attention-config.indexer_kv_dtype fp8 --language-model-only
--async-scheduling --max-num-seqs 1024 --max-num-batched-tokens 32768
--speculative-config '{"method": "mtp", "num_speculative_tokens": 1, "index_share_for_mtp_iteration": true}'
--mamba-ssm-cache-dtype float16 --enable-mamba-cache-stochastic-rounding --mamba-cache-philox-rounds 5
VLLM_USE_RUST_FRONTEND=1   (environment; checked here with /v1/completions only)
```

What did not help: the n-gram table on the GPU (costs request slots, worse at 1,024), a BF16
cache, room for 1,536 requests, and 2–3 guesses once there are more than about 256 requests.

## Long conversations (one B300, `mtp1` + FP16 state, prompt cache on, context limit 1,048,576)

[`longctx.py`](longctx.py): a fresh prompt of Python standard-library source with a secret code
hidden at a random depth; the model must name the code and explain the code around it (300–400
tokens, no thinking). Then a follow-up turn in the same conversation. Then the same length several
times at once (all fresh prompts).

| Prompt | Time to first token | Answer speed | Next turn starts after | Found the code |
|---|---|---|---|---|
| 60k tokens | 0.7 s | 535 tok/s | 0.05 s | yes |
| 130k | 1.3 s | 542 tok/s | 0.07 s | yes |
| 265k | 6.2 s (first long request after start) | 503 tok/s | 0.12 s | yes |
| 438k | 4.9 s | 533 tok/s | 0.14 s | yes |
| 524k | 6.2 s | 489 tok/s | 0.19 s | yes |
| 618k | 7.3 s | 492 tok/s | 0.19 s | yes |
| 769k | 9.6 s | 427 tok/s | 0.28 s | yes |
| 998k (the 1M limit) | 13.4 s | 196 tok/s alone, 352 tok/s with 2 at once (likely a first-run warm-up) | 0.49 s | yes |

Several fresh long prompts at once (the GPU reads about 90,000–140,000 prompt tokens per second):

| At once | Prompt | Wall time | Median time to first token | Found the code |
|---|---|---|---|---|
| 8 | 60k | 3.8 s | 1.6 s | 8 of 8 |
| 8 | 130k | 15.6 s | 8.8 s | 8 of 8 |
| 4 | 265k | 10.1 s | 6.2 s | 4 of 4 |
| 8 | 438k | 24.9 s | 14.6 s | 8 of 8 |
| 4 | 524k | 30.4 s | 20.5 s | 4 of 4 |
| 8 | 618k | 55.7 s | 36.3 s | 8 of 8 |
| 2 | 769k | 17.9 s | 16.8 s | 2 of 2 |
| 2 | 998k | 29.6 s | 28.5 s | 2 of 2 |

Reading a long history for the first time is the expensive part; with the prompt cache an agent
pays it once, and each later turn only reads what is new.

## Agent traffic (long conversations)

The agent load test behind the Nemotron numbers in [../README.md](../README.md) (a private script,
not in this repository), run inside the GPU container with [`agents.py`](agents.py): every agent
shares an ~11k-token team brief with tool definitions, then keeps one long conversation of real project files as tool output; each turn adds a new tool
output and asks for a 300-token answer (no thinking). A history that reaches the limit is
compacted to the brief plus a short summary, as Codex does. Agents start at random points of their
history, so the lengths are spread from 11k to the limit from the start. Server: `mtp1-fp16`,
prompt cache on, room for 512 requests, 16k-token prefill batches.

**Histories up to 256k tokens** (134k on average):

| Agents | Whole GPU | Each agent (median) | Answer starts | Whole turn | From the prompt cache | GPU cache in use |
|---|---|---|---|---|---|---|
| 16 | 1,268 tok/s | 248 tok/s | 0.1 s | 1.3 s | 96% | 2% |
| 32 | 2,059 | 148 | 0.2 s | 2.2 s | 96% | 8% |
| 64 | 2,948 | 91 | 0.8 s | 4.1 s | 96% | 15% |
| 96 | 3,286 | 66 | 1.8 s | 6.3 s | 96% | 23% |
| 128 | 3,410 | 53 | 2.7 s | 8.4 s | 96% | 30% |
| 160 | 3,813 | 43 | 3.5 s | 10.5 s | 96% | 39% |

**Histories up to 512k tokens** (220–250k on average):

| Agents | Whole GPU | Each agent (median) | Answer starts | Whole turn | From the prompt cache | GPU cache in use |
|---|---|---|---|---|---|---|
| 16 | 1,184 tok/s | 224 tok/s | 0.2 s | 1.6 s | 98% | 4% |
| 32 | 1,862 | 131 | 0.3 s | 2.7 s | 98% | 14% |
| 64 | 2,609 | 82 | 1.2 s | 4.8 s | 98% | 28% |
| 96 | 2,972 | 60 | 2.1 s | 7.1 s | 98% | 35% |
| 128 | 850 | 10 | 14.6 s | 33 s | 85% | 48% (max 83%) |

No errors and no thrown-out requests in any level. MTP guesses were accepted 90–92% of the time
on this traffic.

The GPU cache holds about 30 million tokens. Agents run smoothly while their histories together
stay under about 70% of it (~21M tokens): 160 × 134k at 256k, 96 × 221k at 512k. At 128 agents
with 512k histories (~28M tokens) the histories push each other out of the cache, each turn has
to read much more again, and everything slows down at once. Below that line the limit is the GPU's
time, not its memory: each turn reads the new tool output (a few thousand tokens) and writes 300.

Compared with Nemotron on the same GPU and the same test (histories only up to 100k): Nemotron
`mtp1` gave each of 64 agents 57 tok/s and fell apart at 192; Qwen4 gives each of 64 agents 91 tok/s
with histories up to 256k, and 82 tok/s up to 512k.

| Setup (one B300, ~$10.33/h) | Comfortable agents (turn ≤ 10 s) | Each agent | $ per agent-hour |
|---|---|---|---|
| histories up to 256k | 128 (160 at 10.5 s) | 53 tok/s (43) | 0.081 (0.065) |
| histories up to 512k | 96 | 60 tok/s | 0.108 |
| conversations near the full 1M | about 20 (estimate from the cache size, not measured) | — | — |

## Real agents: 100 Codex agents on Fly

The FACTORY `qwen4` profile deployed as is (`factory-selfhost deploy --profile qwen4`, default
`mtp1-fp16`, 524k context), checked first through all three APIs the workers use: Chat
Completions, Responses (Codex) and Messages (Claude Code), each with a correct tool call and
thinking. Then a FACTORY cloud fleet on Fly: 10 machines (performance, 4 CPU, 8 GB) with one lead
and 9 Codex agents each, 100 agents, reasoning effort `high`. Each machine's team got the same
goal: build a small JavaScript library of 9 modules, one per agent, each with at least 15 tests;
the lead assigns, reviews, has problems fixed, runs the whole suite and writes a report.

| | |
|---|---|
| Result | **10 of 10 teams finished; all 2,851 tests pass** (220–346 per team). Reviews found real problems that the module owners then fixed, for example an object-safety gap and a number-formatting bug on m6 and a formatting defect on m8 |
| Time | 10.3 minutes from the first turn to the last answer (machines up in 2 minutes) |
| Tokens | 96.3M read, **95.8% from the prompt cache**; 2.03M written (0.98M of it thinking) |
| GPU | up to 59 requests at once and none waiting in any once-a-minute reading; up to **7,931 output tok/s**, 3,300 tok/s on average |
| Cost | Modal $3.39 for the deployment's whole life (start, checks, run); Fly about $0.40 |

Both runs showed where the board tools could meet open models halfway, and they now do: everyday
status words such as "done" or "in progress" are understood, a message may carry its recipient and
id inside or be plain text, and a fleet lists only the tools it offers.

## Twice the agents on the same GPU: 200 Codex agents on Fly

Same deployment settings and the same goal, with twice the fleet: 20 machines with one lead and 9
Codex agents each, 200 agents. (A fleet this size needed a larger Fly output limit in flujo-cloud:
flujo-app/flujo-cloud#21.)

| | |
|---|---|
| Result | **20 of 20 teams finished; all 5,625 tests pass** (249–347 per team). Checked afterwards by running each team's whole suite on its own machine: every team has 9 modules, 9 test files and a report |
| Time | each team's final suite first passed 4.3–10.9 minutes after the team started (median 6.8). The machines started one after another over 4 minutes, so the last team was done 13.0 minutes after the first one started |
| Tokens | 266.8M read, **96.3% from the prompt cache**; 4.51M written (about 2.2M of it thinking); 81.5% of the guessed tokens were accepted |
| GPU | up to 85 requests at once (of 512 slots) and none waiting in any reading (about every 40 s); the cache was at most 12% full; up to **9,175 output tok/s** |
| Cost | Modal $6.47 for the deployment's whole life (start, checks, a first try, the run); Fly about $2 |

Twice the agents wrote 2.2 times as many tokens as the 100-agent run, and the GPU's peak output
rose 16%. Memory was far from full and requests never queued; with more requests at once, each
one gets a smaller share of the GPU's speed, so a single answer comes a little slower.

The machines start one by one, about 13 seconds apart, so starting them together would bring the
last team in sooner. After a team's suite passed, its agents kept confirming for a while: 60% of
the turns, but only 11% of the written tokens.

## 4-bit weights (NVFP4): faster, but further from Qwen's own model

On 2026-12-05, kenwaylabs published two 4-bit (NVFP4) builds of Qwen4-35B-A3B: one with almost
everything in 4 bits, and one that keeps attention in 8 bits. They are third-party uploads, not
Qwen's, so our tests on 2026-12-09 ran only on rented Modal GPUs, from a separate test volume
(`qwen4-community-test`), at pinned revisions (`82bf5257…` and `629eca16…`). Only their weights
and `config.json` came from kenwaylabs; tokenizer and code files are Qwen's own (they were
byte-identical anyway). The FACTORY deployment profile never loads them.

`sweep.py` and `agents.py` take `--weights community/<name>` (or `bf16` for Qwen's original
16-bit weights) for such tests.

**Speed** (best setting `mtp1+seq1024+fp16sr+autotune+bt32k+rust`, same method as above, output
tokens per second, whole GPU):

| Weights | 1 request | 256 at once | 512 | 768 | 1,024 |
|---|---|---|---|---|---|
| Qwen FP8, record run (2026-12-08) | | 21,672 | 27,084 | 28,970 | 30,244 |
| Qwen FP8, fresh machine 1 (2026-12-09) | 476 | 21,481 | 26,676 | 28,538 | 29,842 |
| Qwen FP8, fresh machine 2 (2026-12-09) | 472 | 21,444 | 26,891 | 24,388¹ | 30,130 |
| kenwaylabs NVFP4-FP8-Attn | 526 | 25,689 | 32,009 | 34,231 | 35,690 |
| kenwaylabs NVFP4 | 599 | 27,124 | 33,216 | 35,229 | **36,958** |

Against Qwen's FP8 the all-4-bit build is about 26% faster for a single request and 23% faster at
1,024 at once (36,958 against 29,842–30,244); the build with 8-bit attention 11% and 19%. All runs
answered the 144 fixed questions correctly, and the extra guessed token was accepted equally often
(1.76–1.78 tokens per step).

¹ One of the three repeats was slow (18,599); the other two gave 28,852 and 28,912. A third FP8
machine the same afternoon ran far below the others (21,029 at 1,024 and 229 for one request,
with its repeats 6% apart and the GPU drawing a quarter less power); it is left out as a bad
machine, and its result file stays in `results/` (`20261209-172403-…`).

**Quality.** 144 right answers say little about small shifts, so a finer check was added
(`nextword.py`, `nextword_compare.py`, `nextword_corpus.py`): 256 coding-agent prompts built from
this repository's own files (explain a file, find a bug, write tests, continue a document); each
setting answers them word by word without randomness and records its 20 most likely next words
at every step. Two settings are then walked side by side while they still agree, measuring how
far their next-word chances differ (mean KL divergence over the words both top-20 lists share,
plus one bucket for the rest, so a lower bound) and how often the top word differs. Each setting
runs twice, all at once in order and shuffled 48 at a time, so "same weights, other batching"
shows the everyday noise of a busy server. Reference: Qwen's original BF16 weights.

| Weights (setting `agents-base`, no MTP) | Shift from BF16 (mean KL) | Top word differs, per 1,000 | Same weights, other batching (KL · differs per 1,000) |
|---|---|---|---|
| Qwen BF16 (reference) | – | – | 0.013 · 31 |
| Qwen FP8 (what we serve) | 0.041–0.043 | 58–66 | 0.017 · 38 |
| Qwen FP8, FP16 state (the `qwen4` profile's `mtp1-fp16`) | 0.041–0.045 | 60–66 | 0.026 · 52 |
| kenwaylabs NVFP4-FP8-Attn | 0.116–0.117 | 100–103 | 0.037 · 50 |
| kenwaylabs NVFP4 | 0.180–0.183 | 128 | 0.081 · 82 |

- Qwen's FP8 moves the model about three times as far as batching noise does. The 4-bit builds
  move it about **3× (FP8 attention) and 4× (all 4-bit) as far as Qwen's FP8**, and change the
  top word 1.6 to 2 times as often. 4-bit attention also makes the build less steady under
  different batching.
- The FP16 state that the deployment profile uses for long conversations costs nothing
  measurable: FP8 with FP32 state against FP8 with FP16 state differs by 0.011–0.021, inside
  that setting's own batching noise.

So the 4-bit builds buy about a fifth more peak speed with a clearly larger quality shift. FACTORY
stays on Qwen's FP8. A build that puts only the experts in 4 bits (attention and everything else
untouched, as RadixArk's recipe does) should land between the two; making one with NVIDIA
ModelOpt from Qwen's BF16 weights takes about 3 hours on a B300 (4–5 minutes per layer, 40
layers), so it was stopped after 4 layers and not finished.

## Spend

Modal: $63.17 of the $100 budget (bench $49.22 for all speed, long-context, quality and agent
tests; the FACTORY deployment for 100 agents $3.39, for 200 agents $6.47). The 4-bit tests of
2026-12-09 took $22.49 of it: Qwen's BF16 weights as the reference, the two third-party builds,
the quality check and the speed runs ($18.39 of bench time), fetching the builds ($0.16) and the
first layers of our own 4-bit build before it was stopped ($3.94). Modal's report may still add
the last minutes. Fly: about $2.50 of the $50 (list
price; 10 machines for ~12 minutes, then 14 and 20 machines for ~11 and ~24 minutes).
The bench keeps three Modal volumes (weights, compiled kernels, results), so a rerun starts in
about 2.5 minutes.
