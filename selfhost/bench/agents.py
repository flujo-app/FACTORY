"""Run an agent-traffic load test script inside the GPU container, against its local vLLM.

    python selfhost/bench/agents.py --name a-mtp1 --setting agents-mtp1 \
        --script <path>/loadtest.py --corpus-json corpus.json -- --levels 16,32,64,128 --window 150

The script and its corpus are sent at call time and are not part of this repository. The
script gets `--url http://127.0.0.1:8000 --model qwen4-35b-a3b --corpus-json corpus.json
--out result.json` plus everything after `--`. The test runs in the background in the
container; this driver polls it every minute and saves the result in selfhost/bench/results/.
"""
import argparse
import json
import pathlib
import sys
import time

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import qwen4_bench as qb  # noqa: E402
from sweep import USD_PER_HOUR, mtp  # noqa: E402

# Long agent conversations: prompt cache on, 256K context, room for 512 sequences, autotuned kernels.
AGENT_COMMON = ['--tensor-parallel-size', '1', '--max-model-len', '262144', '--gpu-memory-utilization', '0.90',
                '--kv-cache-dtype', 'nvfp4', '--attention-config.indexer_kv_dtype', 'fp8',
                '--enable-prefix-caching', '--language-model-only', '--max-num-seqs', '512',
                '--max-num-batched-tokens', '16384', '--async-scheduling']
FP16_STATE = ['--mamba-ssm-cache-dtype', 'float16', '--enable-mamba-cache-stochastic-rounding',
              '--mamba-cache-philox-rounds', '5']
SETTINGS = {
    'agents-base': dict(args=AGENT_COMMON),
    'agents-mtp1': dict(args=AGENT_COMMON + mtp(1)),
    'agents-mtp2': dict(args=AGENT_COMMON + mtp(2)),
    'agents-mtp3': dict(args=AGENT_COMMON + mtp(3)),
    'agents-mtp1-fp16': dict(args=AGENT_COMMON + mtp(1) + FP16_STATE),
    'agents-base-fp16': dict(args=AGENT_COMMON + FP16_STATE),
}


def main():
    p = argparse.ArgumentParser()
    p.add_argument('--name', required=True)
    p.add_argument('--setting', required=True, choices=sorted(SETTINGS))
    p.add_argument('--script', required=True)
    p.add_argument('--corpus-json', required=True)
    p.add_argument('--budget-usd', type=float, default=25.0)
    p.add_argument('--max-model-len', type=int, default=0, help='server context length (default: the setting\'s own)')
    p.add_argument('--out', default=str(HERE / 'results'))
    p.add_argument('--weights', default='', help="Qwen's FP8 (default), 'bf16' for Qwen's BF16, or a folder "
                   'in the weights volume (quant/nvfp4-experts) or the test volume (community/<name>)')
    p.add_argument('rest', nargs=argparse.REMAINDER)
    a = p.parse_args()
    rest = a.rest[1:] if a.rest[:1] == ['--'] else a.rest
    cfg = dict(SETTINGS[a.setting])
    if a.max_model_len:
        args = list(cfg['args'])
        args[args.index('--max-model-len') + 1] = str(a.max_model_len)
        cfg['args'] = args
    script = pathlib.Path(a.script).name
    files = {script: pathlib.Path(a.script).read_text(encoding='utf-8'),
             'corpus.json': pathlib.Path(a.corpus_json).read_text(encoding='utf-8')}
    argv = [script, '--url', f'http://127.0.0.1:{qb.PORT}', '--model', qb.SERVED, '--label', a.name,
            '--corpus-json', 'corpus.json', '--out', 'result.json', *rest]
    began = time.monotonic()

    def log(msg):
        cost = (time.monotonic() - began) / 3600 * USD_PER_HOUR
        print(f'[{time.strftime("%H:%M:%S")} ~${cost:.2f}] {msg}', flush=True)
        return cost

    with qb.app.run():
        bench = qb.Bench()
        log(f'{a.name}: starting vLLM ({a.setting}) and the client')
        weights = True if a.weights == 'bf16' else (a.weights or False)
        started = bench.client_start.remote(a.name, cfg['args'], cfg.get('env', {}), files, argv, weights=weights)
        log(f'{a.name}: {json.dumps(started)[:600]}')
        polled = {}
        if started.get('client') == 'running':
            seen = 0
            while True:
                time.sleep(60)
                polled = bench.client_poll.remote()
                for line in polled.get('level_json', [])[seen:]:
                    log(line[:700])
                seen = len(polled.get('level_json', []))
                cost = log(f'{a.name}: {polled["state"]} | mem {json.dumps(polled.get("host_memory_gib"))} | '
                           + ' / '.join(polled.get('tail', [])[-2:])[:400])
                if polled['state'] != 'running':
                    break
                if cost > a.budget_usd:
                    log('budget reached: stopping')
                    break
        try:
            bench.stop.remote()
        except Exception:  # noqa: BLE001
            pass
    out = pathlib.Path(a.out)
    out.mkdir(parents=True, exist_ok=True)
    record = {'name': a.name, 'setting': a.setting, 'weights': a.weights or 'fp8', 'config': cfg, 'client_args': rest,
              'start': started,
              'final': polled}
    (out / f'{time.strftime("%Y%m%d-%H%M%S")}-{a.name}.json').write_text(json.dumps(record, indent=1))
    log('done')


if __name__ == '__main__':
    main()
