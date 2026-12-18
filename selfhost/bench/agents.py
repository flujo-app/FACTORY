"""Run an agent-traffic load test script inside the GPU container, against its local vLLM.

    python selfhost/bench/agents.py --name a-mtp1 --setting agents-mtp1 \
        --script <path>/loadtest.py --corpus-json corpus.json -- --levels 16,32,64,128 --window 150

The script and its corpus are sent at call time and are not part of this repository. The
script gets `--url http://127.0.0.1:8000 --model qwen4-35b-a3b --corpus-json corpus.json
--out result.json` plus everything after `--`. `--file <path>` (repeatable) sends more text
files next to it under their own names (a helper module such as integrity.py, a data file).
The test runs in the background in the container; this driver polls it every minute and
saves the result in `--out` (default selfhost/bench/results/).

The `p1-*` settings serve exactly like the FACTORY qwen4 deployment (its profile and
selfhost/modal/settings.py), so tool calls and thinking come back the same way as in
production: `p1-mtp1-fp16` is the deployed setting, the others are the safer arms. A run with
a `p1-*` setting needs its own Modal app name starting with `p1-qwen4` (QWEN4_BENCH_APP), like
a deployment made with `--prefix p1`, so the spend watchdog rule `prefix:p1-qwen4` watches both,
and its own `--budget-usd`. A run with a `p1-*` setting or the replay client needs `--out`
outside this repository: its record holds recorded answers.
"""
import argparse
import importlib.util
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


def _without(args, singles=(), pairs=()):
    """`args` without the flags in `singles` and without the flags in `pairs` together with their value."""
    out, skip = [], False
    for arg in args:
        if skip:
            skip = False
        elif arg in pairs:
            skip = True
        elif arg not in singles:
            out.append(arg)
    return out


def _deployment(variant):
    spec = importlib.util.spec_from_file_location('factory_selfhost_settings', HERE.parent / 'modal' / 'settings.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.resolve('factory-qwen4-000000000000', 'qwen4', {'variant': variant})


def deployment_flags(variant):
    """The vLLM flags of the FACTORY qwen4 deployment with one of its variants (profiles/qwen4.json
    through selfhost/modal/settings.py), less what the bench sets itself (model folder, served name,
    host, port, --trust-remote-code; the pinned code revisions only apply to a Hub download) and the
    /v1/models middleware, which the bench image does not carry."""
    command = _deployment(variant).vllm_command()
    return _without(command[command.index('--port') + 2:], singles=('--trust-remote-code',),
                    pairs=('--middleware', '--code-revision', '--tokenizer-revision'))


def deployment_env(variant):
    """The environment the deployment gives vLLM that changes how it serves: its image allows a
    context above the model's own (selfhost/modal/app.py), plus the profile's own variables."""
    return {'VLLM_ALLOW_LONG_MAX_MODEL_LEN': '1', **_deployment(variant).env}


# P1 garbled-answer check: today's deployed setting (async scheduling, MTP 1, FP16 DeltaNet state with
# stochastic rounding) and the safer arms, all with the deployment's tool-call and thinking flags,
# its environment and its 524,288-token context.
P1_DEPLOYED = deployment_flags('mtp1-fp16')
P1_ENV = deployment_env('mtp1-fp16')
SETTINGS.update({
    'p1-mtp1-fp16': dict(args=P1_DEPLOYED, env=P1_ENV),
    'p1-mtp1-fp16-sync': dict(args=_without(P1_DEPLOYED, singles=('--async-scheduling',)), env=P1_ENV),
    'p1-fp16-sync': dict(args=_without(P1_DEPLOYED, singles=('--async-scheduling',), pairs=('--speculative-config',)),
                         env=P1_ENV),
    'p1-mtp1-fp16nosr-sync': dict(args=_without(P1_DEPLOYED, singles=('--async-scheduling', '--enable-mamba-cache-stochastic-rounding'),
                                                pairs=('--mamba-cache-philox-rounds',)), env=P1_ENV),
})
READY_MINUTES = 27   # how long vLLM may take to load (Bench.client_start's own default)
# <prefix>-<profile> of a P1 deployment (factory-selfhost deploy --prefix p1 --profile qwen4).
P1_APP_PREFIX = 'p1-qwen4'
REPO = HERE.parents[1]


def refusal(setting, script, app_name, budget_usd, out):
    """Why this paid run may not start, or None. A `p1-*` setting needs a Modal app name of its own
    that starts with `p1-qwen4`, so the watchdog rule that watches the P1 deployment watches it too
    (the shared default `qwen4-bench` is not watched), and an explicit `--budget-usd`. A `p1-*`
    setting or the replay client needs an explicit `--out` outside this repository: the record holds
    recorded answers and judge answers, as private as the router's logs, and selfhost/bench/results/
    is tracked by git."""
    p1 = setting.startswith('p1-')
    if p1 and not app_name.startswith(P1_APP_PREFIX):
        return (f'--setting {setting}: set QWEN4_BENCH_APP to a name for this run that starts with '
                f'{P1_APP_PREFIX}, like the P1 deployment, so the spend watchdog watches it (now: {app_name})')
    if p1 and budget_usd is None:
        return f'--setting {setting}: give --budget-usd'
    if p1 or script == 'replay_client.py':
        if out is None:
            return '--out: give a folder outside this repository for the record (it holds recorded answers)'
        if pathlib.Path(out).resolve().is_relative_to(REPO):
            return f'--out {out}: the record holds recorded answers; keep it outside this repository'
    return None


def main():
    p = argparse.ArgumentParser()
    p.add_argument('--name', required=True)
    p.add_argument('--setting', required=True, choices=sorted(SETTINGS))
    p.add_argument('--script', required=True)
    p.add_argument('--corpus-json', required=True)
    p.add_argument('--budget-usd', type=float, default=None, help='stop past this estimate (default 25; '
                   'required with a p1-* setting)')
    p.add_argument('--max-model-len', type=int, default=0, help='server context length (default: the setting\'s own)')
    p.add_argument('--out', default=None, help='folder for the record (default selfhost/bench/results; required, '
                   'outside this repository, with a p1-* setting or the replay client)')
    p.add_argument('--weights', default='', help="Qwen's FP8 (default), 'bf16' for Qwen's BF16, or a folder "
                   'in the weights volume (quant/nvfp4-experts) or the test volume (community/<name>)')
    p.add_argument('--file', action='append', default=[], metavar='PATH',
                   help='another text file sent next to the script under its own name (repeatable)')
    p.add_argument('rest', nargs=argparse.REMAINDER)
    a = p.parse_args()
    rest = a.rest[1:] if a.rest[:1] == ['--'] else a.rest
    script = pathlib.Path(a.script).name
    refused = refusal(a.setting, script, qb.APP_NAME, a.budget_usd, a.out)
    if refused:
        raise SystemExit(refused)
    budget_usd = 25.0 if a.budget_usd is None else a.budget_usd
    out = pathlib.Path(a.out) if a.out else HERE / 'results'
    weights = qb.weights_option(a.weights)
    cfg = dict(SETTINGS[a.setting])
    if a.max_model_len:
        args = list(cfg['args'])
        args[args.index('--max-model-len') + 1] = str(a.max_model_len)
        cfg['args'] = args
    files = {script: pathlib.Path(a.script).read_text(encoding='utf-8'),
             'corpus.json': pathlib.Path(a.corpus_json).read_text(encoding='utf-8')}
    for extra in a.file:
        name = pathlib.Path(extra).name
        if name in files or name in ('result.json', 'client.log'):
            raise SystemExit(f'--file {extra}: the name {name} is taken')
        files[name] = pathlib.Path(extra).read_text(encoding='utf-8')
    argv = [script, '--url', f'http://127.0.0.1:{qb.PORT}', '--model', qb.SERVED, '--label', a.name,
            '--corpus-json', 'corpus.json', '--out', 'result.json', *rest]
    try:  # before anything is paid: a record that cannot be saved would lose the run
        out.mkdir(parents=True, exist_ok=True)
    except OSError as e:
        raise SystemExit(f'--out {out}: {e}')
    began = time.monotonic()

    def log(msg):
        cost = (time.monotonic() - began) / 3600 * USD_PER_HOUR
        print(f'[{time.strftime("%H:%M:%S")} ~${cost:.2f}] {msg}', flush=True)
        return cost

    log(f'{a.name}: Modal app {qb.APP_NAME}, setting {a.setting}, budget ${budget_usd:.2f}, record in {out}')
    with qb.app.run():
        bench = qb.Bench()
        log(f'{a.name}: starting vLLM ({a.setting}) and the client')
        # This call answers only once vLLM is up, and no budget check runs meanwhile: the budget bounds the wait itself.
        started = bench.client_start.remote(a.name, cfg['args'], cfg.get('env', {}), files, argv, weights=weights,
                                            ready_minutes=min(READY_MINUTES, budget_usd / USD_PER_HOUR * 60))
        cost = log(f'{a.name}: {json.dumps(started)[:600]}')
        polled = {}
        if started.get('client') == 'running' and cost > budget_usd:
            log('budget reached: stopping')
        elif started.get('client') == 'running':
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
                if cost > budget_usd:
                    log('budget reached: stopping')
                    break
        try:
            bench.stop.remote()
        except Exception:  # noqa: BLE001
            pass
    record = {'name': a.name, 'setting': a.setting, 'weights': qb.weights_label(weights), 'config': cfg, 'client_args': rest,
              'start': started,
              'final': polled}
    (out / f'{time.strftime("%Y%m%d-%H%M%S")}-{a.name}.json').write_text(json.dumps(record, indent=1))
    log('done')


if __name__ == '__main__':
    main()
