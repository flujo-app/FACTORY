# Bring your own cloud: Qwen4-35B-A3B abliterated in the customer's account

The recipe behind Velita's $500 Lane: the customer runs the model in their own cloud account, with
their own cloud keys and their own Hugging Face account. FACTORY's own hosted tiers keep Qwen's
official weights (`selfhost/modal/profiles/qwen4.json`).

## The model, pinned

| | Repo | Revision |
|---|---|---|
| Weights for vLLM (BF16 safetensors, 113.7 GB) | [orcarouter/Qwen4-35B-A3B-abliterated](https://huggingface.co/orcarouter/Qwen4-35B-A3B-abliterated) | `e21b34a6b62ace7287f2473efb86c395f5bc1823` |
| GGUF for llama.cpp | [orcarouter/Qwen4-35B-A3B-abliterated-GGUF](https://huggingface.co/orcarouter/Qwen4-35B-A3B-abliterated-GGUF) | `5096b5c5e4365edd6c1e93947c01273948280a37` |

- Apache-2.0, built on Qwen/Qwen4-35B-A3B. Both repos are gated ("auto"): the account behind the
  token must open the repo page once and agree. In Velita this will happen in a floating screen
  (product side, flujo-app/velita#199); until then the customer agrees on huggingface.co directly.
- Every weight file's sha256 is in [`qwen4abl-checksums.json`](qwen4abl-checksums.json); the
  downloads check each file against it. `Qwen4-35B-A3B-abliterated-Mix-33G.gguf` (33,102,024,960
  bytes) has sha256 `8cc81078927708fca0b07a3d65d98a763e367a932a91a7450887a960cf578771`.
- Code review: every non-weight file (tokenizer code `tokenization_qwen4.py`, processor, configs,
  chat template) is byte-identical to Qwen/Qwen4-35B-A3B at `c93e56b8…`; only `README.md` and
  `.gitattributes` differ. `--trust-remote-code` therefore runs Qwen's own tokenizer code, pinned
  with `--code-revision` and `--tokenizer-revision`.

## Has the customer's token passed the gate?

One request, before any deployment, tells you (tested 12 December 2026):

```sh
curl -s -o /dev/null -w "%{http_code}\n" -I -H "Authorization: Bearer $HF_TOKEN" \
  https://huggingface.co/orcarouter/Qwen4-35B-A3B-abliterated/resolve/e21b34a6b62ace7287f2473efb86c395f5bc1823/config.json
```

- `200`: the account has agreed; downloads will work (both repos answered 200 for a token that had agreed).
- `403`: the token is valid but the account has not agreed yet; open the repo page and press "Agree".
- `401`: no token, or a wrong one (both answered 401 in the test).

For the GGUF repo use `orcarouter/Qwen4-35B-A3B-abliterated-GGUF/resolve/5096b5c5e4365edd6c1e93947c01273948280a37/LICENSE`.

## Three ways to run it

1. **Modal** (scale to zero, per second): profile `qwen4abl` in `selfhost/modal`. Put the customer's
   token in a Modal secret named `hf-token` (key `HF_TOKEN`), then deploy as for any profile:
   `{"action": "deploy", "appName": "<prefix>-qwen4abl-<12 hex>", "profile": "qwen4abl", "key": "<32+ chars>"}`
   on stdin to `deploy.py`. One H100, FP8 applied while loading, 262,144-token context.
2. **Any cloud with SkyPilot** (AWS, Google Cloud, Azure, Lambda, RunPod, Nebius, Kubernetes):
   [`skypilot-qwen4abl.yaml`](skypilot-qwen4abl.yaml). `sky serve up` with the customer's own cloud
   credentials and `--secret HF_TOKEN --secret VLLM_API_KEY`; replicas scale with traffic and to zero.
3. **One machine with llama.cpp** (a 48 GB GPU such as L40S, RTX 6000 Ada or A6000; or a Mac with
   64 GB or more), the Mix-33G GGUF:

   ```sh
   llama-server -m Qwen4-35B-A3B-abliterated-Mix-33G.gguf --alias qwen4-35b-a3b-abliterated \
     -ngl 999 -c 262144 -np 8 --kv-unified --cont-batching --flash-attn on --jinja \
     --host 0.0.0.0 --port 8080 --api-key "$KEY"
   ```

   `--kv-unified` lets any one of the 8 slots use the whole 262,144-token context. Without the model's
   vision file (`--mmproj`) llama.cpp serves text only: describe it with `inputModalities: ["text"]`.
   The vLLM recipes above read images, as the `qwen4abl` profile does.

All three speak the OpenAI API (`/v1/chat/completions`; vLLM also `/v1/responses` and `/v1/messages`).

## Measured (12 December 2026, Modal)

512 tokens in and 512 out per request; written tokens per second at the best tested concurrency;
all-in price = GPU + the CPU and memory the job reserves, at Modal's list prices
(`selfhost/modal/prices.json`). Details and the stand-in runs: `selfhost/bench/SMALL_GPU.md`.

| Setup | Written tok/s | Per hour | Per million written, fully busy |
|---|---|---|---|
| H100, vLLM, FP8 on load, 256 at once | 7,768 | $5.18 | $0.19 |
| L40S, llama.cpp, Mix-33G GGUF, 32 requests on 16 slots | 450 | $2.62 | $1.62 |

The real deployment (`gs-qwen4abl-bdab7118d817`, removed after the test; every test app together cost $2.87 on Modal's bill):
- the first request after deploying waited 368 s (114 GB of weights read from a volume, FP8
  applied, kernels compiled);
- a chat answer took 0.7 s, and a tool call came back well formed in 0.5 s;
- 64 requests at once from outside Modal: 1,717 written tok/s, 8.2 s median for 256 tokens;
- it scaled to zero by itself after 5 idle minutes (container gone at 19:10:32 UTC, 5 min 50 s after the last request).
