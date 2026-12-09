"""Run named vLLM settings for Qwen4-35B-A3B on one Modal B300, one after another.

    python selfhost/bench/sweep.py base mtp1 mtp3          # names from CONFIGS, in order
    python selfhost/bench/sweep.py --list

Each setting is started (one call, under 30 minutes) and then measured (a second call) on the
same container. Results land in selfhost/bench/results/ and in the `qwen4-bench-results`
volume. The app is ephemeral: when this script ends, the GPU container ends with it.
"""
import argparse
import json
import pathlib
import sys
import time

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import qwen4_bench as qb  # noqa: E402

# Modal list prices read 2026-12-08 (`modal billing rates`): B300 + 16 cores + 128 GiB.
USD_PER_HOUR = 8.99 + 16 * 0.0473 + 128 * 0.008


def mtp(n, share=True):
    spec = {'method': 'mtp', 'num_speculative_tokens': n}
    if share:
        spec['index_share_for_mtp_iteration'] = True
    return ['--speculative-config', json.dumps(spec)]


COMMON = ['--tensor-parallel-size', '1', '--max-model-len', '16384', '--gpu-memory-utilization', '0.90',
          '--kv-cache-dtype', 'nvfp4', '--attention-config.indexer_kv_dtype', 'fp8',
          '--no-enable-prefix-caching', '--language-model-only', '--max-num-seqs', '512',
          '--max-num-batched-tokens', '8192', '--async-scheduling', '--disable-flashinfer-autotune']
LEVELS = [1, 64, 128, 256, 512]
RUST = {'VLLM_USE_RUST_FRONTEND': '1'}
ENGRAM_GPU = ['--engram-config', json.dumps({'cpu_offload': False})]

CONFIGS = {
    # The vLLM recipe for Qwen4-35B-A3B-FP8 (recipes.vllm.ai), with a 16K context like Cline's run.
    'recipe': dict(args=['--tensor-parallel-size', '1', '--max-model-len', '16384', '--enable-prefix-caching',
                         '--disable-flashinfer-autotune', '--kv-cache-dtype', 'nvfp4',
                         '--attention-config.indexer_kv_dtype', 'fp8', '--max-num-seqs', '512', *mtp(3)],
                   env=RUST),
    'base': dict(args=COMMON),
    'mtp1': dict(args=COMMON + mtp(1)),
    'mtp2': dict(args=COMMON + mtp(2)),
    'mtp3': dict(args=COMMON + mtp(3)),
}


def _set(args, flag, value):
    """`args` with `flag` set to `value` (replaced if present, appended if not)."""
    args = list(args)
    if flag in args:
        args[args.index(flag) + 1] = value
    else:
        args += [flag, value]
    return args


# Changes that stack on a depth: `mtp1+engram+seq1024` = MTP1, n-gram table on the GPU, 1024 sequences.
CHANGES = {
    'engram': lambda c: {**c, 'args': c['args'] + ENGRAM_GPU},
    'rust': lambda c: {**c, 'env': {**c.get('env', {}), **RUST}},
    'fp16': lambda c: {**c, 'args': _set(c['args'], '--mamba-ssm-cache-dtype', 'float16')},
    'fp16sr': lambda c: {**c, 'args': _set(c['args'], '--mamba-ssm-cache-dtype', 'float16')
                         + ['--enable-mamba-cache-stochastic-rounding', '--mamba-cache-philox-rounds', '5']},
    'bf16state': lambda c: {**c, 'args': _set(c['args'], '--mamba-ssm-cache-dtype', 'bfloat16')},
    'kvbf16': lambda c: {**c, 'args': _set(c['args'], '--kv-cache-dtype', 'auto')},
    'kvfp8': lambda c: {**c, 'args': _set(c['args'], '--kv-cache-dtype', 'fp8')},
    'seq768': lambda c: {**c, 'args': _set(c['args'], '--max-num-seqs', '768'), 'levels': [256, 512, 768]},
    'seq1024': lambda c: {**c, 'args': _set(c['args'], '--max-num-seqs', '1024'), 'levels': [256, 512, 768, 1024]},
    'seq1536': lambda c: {**c, 'args': _set(c['args'], '--max-num-seqs', '1536'), 'levels': [512, 1024, 1536]},
    'bt16k': lambda c: {**c, 'args': _set(c['args'], '--max-num-batched-tokens', '16384')},
    'bt32k': lambda c: {**c, 'args': _set(c['args'], '--max-num-batched-tokens', '32768')},
    'autotune': lambda c: {**c, 'args': [a for a in c['args'] if a != '--disable-flashinfer-autotune']},
    'gdntriton': lambda c: {**c, 'env': {**c.get('env', {}), 'VLLM_GDN_DECODE_KERNEL': 'triton'}},
    'mem95': lambda c: {**c, 'args': _set(c['args'], '--gpu-memory-utilization', '0.95')},
    'syncsched': lambda c: {**c, 'args': [a for a in c['args'] if a != '--async-scheduling']},
}


def config(name):
    """A named setting: a CONFIGS entry, or a depth followed by +changes."""
    if name in CONFIGS:
        return CONFIGS[name]
    head, *changes = name.split('+')
    if head not in CONFIGS or not changes or any(c not in CHANGES for c in changes):
        raise KeyError(name)
    cfg = dict(CONFIGS[head])
    for change in changes:
        cfg = CHANGES[change](cfg)
    return cfg


def main():
    p = argparse.ArgumentParser()
    p.add_argument('names', nargs='*')
    p.add_argument('--list', action='store_true')
    p.add_argument('--repeats', type=int, default=3)
    p.add_argument('--levels', default='')
    p.add_argument('--budget-usd', type=float, default=40.0, help='stop before starting a setting past this')
    p.add_argument('--out', default=str(HERE / 'results'))
    p.add_argument('--weights', default='', help="Qwen's FP8 (default), 'bf16' for Qwen's BF16, or a folder "
                   'in the weights volume (quant/nvfp4-experts) or the test volume (community/<name>)')
    a = p.parse_args()
    if a.list or not a.names:
        print('\n'.join(f'{k}: {v}' for k, v in CONFIGS.items()))
        print('changes (stack with +):', ', '.join(CHANGES))
        return
    unknown = []
    for n in a.names:
        try:
            config(n)
        except KeyError:
            unknown.append(n)
    if unknown:
        sys.exit(f'unknown settings: {unknown}')
    out_dir = pathlib.Path(a.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    weights = qb.weights_option(a.weights)
    began = time.monotonic()

    def cost():
        return (time.monotonic() - began) / 3600 * USD_PER_HOUR

    def log(msg):
        print(f'[{time.strftime("%H:%M:%S")} ~${cost():.2f}] {msg}', flush=True)

    summary = []
    with qb.app.run():
        bench = qb.Bench()
        for name in a.names:
            if cost() > a.budget_usd:
                log(f'budget reached, skipping {name} and the rest')
                break
            cfg = config(name)
            levels = [int(x) for x in a.levels.split(',')] if a.levels else cfg.get('levels', LEVELS)
            log(f'{name}: starting vLLM')
            t = time.monotonic()
            try:
                started = bench.start.remote(name, cfg['args'], cfg.get('env', {}), bf16=weights)
            except Exception as error:  # noqa: BLE001 - one bad setting must not end the sweep
                started = {'ok': False, 'error': f'{type(error).__name__}: {error}'}
            log(f'{name}: start {"ok" if started.get("ok") else "FAILED"} in {time.monotonic() - t:.0f}s '
                f'({started.get("startup_s")}s vLLM)')
            record = {'name': name, 'weights': qb.weights_label(weights), 'config': cfg, 'levels': levels, 'start': started}
            if started.get('ok'):
                try:
                    record['run'] = bench.run.remote(name, cfg['args'], cfg.get('env', {}), bf16=weights,
                                                     levels=levels, repeats=a.repeats)
                except Exception as error:  # noqa: BLE001
                    record['run'] = {'error': f'{type(error).__name__}: {error}'}
            else:
                print(started.get('log_tail', '')[-4000:], flush=True)
            stamp = time.strftime('%Y%m%d-%H%M%S')
            tag = '' if weights is False else '-' + qb.weights_label(weights).split('/')[-1]
            (out_dir / f'{stamp}-{name}{tag}.json').write_text(json.dumps(record, indent=1))
            result = (record.get('run') or {}).get('result') or {}
            line = {lv['concurrency']: lv['pooled_tok_s'] for lv in result.get('levels', [])}
            md = (record.get('run') or {}).get('metrics_delta') or {}
            acc = None
            drafts = md.get('vllm:spec_decode_num_drafts_total') or md.get('vllm:spec_decode_num_drafts')
            if drafts:
                accepted = md.get('vllm:spec_decode_num_accepted_tokens_total',
                                  md.get('vllm:spec_decode_num_accepted_tokens', 0))
                acc = round(1 + accepted / drafts, 2)
            quality = (record.get('run') or {}).get('quality') or {}
            q = {m: f'{v["pass"]}/{v["of"]}' for m, v in (quality.get('modes') or {}).items()}
            summary.append({'name': name, 'tok_s': line, 'tokens_per_step': acc, 'quality': q})
            log(f'{name}: pooled output tok/s by concurrency {line}; tokens per step {acc}; quality {q}')
            if not result:
                run = record.get('run') or {}
                print(str(run.get('error') or run.get('loadgen_stderr_tail') or '')[-3000:], flush=True)
                print(str(run.get('log_tail') or '')[-3000:], flush=True)
        try:
            bench.stop.remote()
        except Exception:  # noqa: BLE001
            pass
    log('done; GPU container ends with the app')
    print(json.dumps(summary, indent=1))


if __name__ == '__main__':
    main()
