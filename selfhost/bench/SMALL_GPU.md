# Qwen4-35B-A3B on one small GPU: vLLM with FP8 on load against llama.cpp with GGUF

Measured 12 December 2026 on Modal with `small_gpu_bench.py`: 512 tokens in and 512 out per
request, every level run twice, written tokens per second pooled over the run. Prices are Modal's
list prices (`selfhost/modal/prices.json`) for the GPU plus the CPU and memory each job reserves:
H100 job $5.18 an hour (8 cores, 64 GiB), L40S job $2.62 an hour (8 cores, 32 GiB).

## Written tokens per second by requests at once

| Run | Weights | 1 | 4 | 8 | 16 | 32 | 64 | 128 | 256 | Start-up |
|---|---|---|---|---|---|---|---|---|---|---|
| H100, vLLM, `--quantization fp8` | orcarouter/Qwen4-35B-A3B-abliterated @ `e21b34a6` (BF16) | 225 | | | 1,753 | | 4,069 | 5,797 | **7,768** | 390 s |
| H100, vLLM, `--quantization fp8` | Qwen/Qwen4-35B-A3B @ `c93e56b8` (BF16) | 224 | | | 1,715 | | 4,000 | 5,681 | **7,657** | 205 s |
| L40S, llama.cpp, 16 slots | orcarouter/Qwen4-35B-A3B-abliterated-GGUF @ `5096b5c5`, Mix-33G | 124 | 277 | 277 | 435 | **450** | | | | 15 s |
| L40S, llama.cpp, 16 slots | ggml-org/Qwen4-35B-A3B-GGUF @ `a13293c9`, Q4_K_M | 114 | 258 | 258 | 440 | **446** | | | | 20 s |

Quality (`quality.py`, 72 checks with and without thinking): 144 of 144 for both vLLM runs.

## Cost per million written tokens, fully busy

| Run | Best tok/s | Per million |
|---|---|---|
| H100, vLLM, FP8 on load, abliterated | 7,768 | $0.19 |
| H100, vLLM, FP8 on load, Qwen's own | 7,657 | $0.19 |
| L40S, llama.cpp, Mix-33G | 450 | $1.62 |
| L40S, llama.cpp, Q4_K_M | 446 | $1.63 |

## What it means

- FP8 applied while loading the BF16 safetensors gives the abliterated model the same throughput
  as Qwen's own weights on the same GPU (within 2%). That is how the GGUF model scales: serve its
  safetensors build with vLLM, not the GGUF.
- llama.cpp tops out at its slot count: about 450 tok/s on an L40S, 17 times less per GPU than
  vLLM on an H100 for twice the hourly price. Use it for one machine, not for a pool.
- These are short requests. Agent work with long histories writes fewer tokens per second (on a
  B300: 3,410 for agent work against a 30,244 peak, `RESULTS.md`); FACTORY#119 measures it on H100.
- Start-up of 390 s for the abliterated build includes reading 114 GB from a fresh volume; the
  stand-in read from a volume that earlier runs had already warmed.
