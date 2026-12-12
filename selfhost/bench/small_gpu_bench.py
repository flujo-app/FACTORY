"""Qwen4-35B-A3B on one small GPU: vLLM with FP8 made on load, and llama.cpp with a GGUF.

Answers two questions for the customer-hosted recipe (selfhost/recipes/qwen4-byoc):
- how fast is a BF16 safetensors build of Qwen4-35B-A3B when vLLM quantizes it to FP8 while
  loading (`--quantization fp8`), on one GPU smaller than a B300;
- how fast is a GGUF of about the same size under llama.cpp's server (continuous batching,
  parallel slots), the way people run it on one machine.

Measured like qwen4_bench.py (Cline's method, loadgen.py): N requests released together, exactly
`input_len` prompt and `output_len` output tokens each, over local HTTP inside the container.

    SMALL_BENCH_APP=gs-qwen4-small python selfhost/bench/small_gpu_bench.py vllm --weights bf16 ...
    SMALL_BENCH_APP=gs-qwen4-small python selfhost/bench/small_gpu_bench.py gguf-download ...
    SMALL_BENCH_APP=gs-qwen4-small python selfhost/bench/small_gpu_bench.py llamacpp ...

The app is ephemeral (it ends with this script), every GPU call has its own time limit, and
weights come from Hugging Face at pinned revisions. A gated repository needs a Modal secret that
holds HF_TOKEN of an account that accepted its gate (`--hf-secret`).
"""
import argparse
import hashlib
import json
import os
import pathlib
import re
import signal
import subprocess
import sys
import time

import modal

HERE = pathlib.Path(__file__).resolve().parent
# vllm/vllm-openai:qwen4-x86_64-cu132 (the image the qwen4 profile and qwen4_bench.py pin).
VLLM_IMAGE = 'vllm/vllm-openai@sha256:5db74326d369be645e368454e81e0fd46e5bc0b383996254838bd776ebcd88ae'
# ghcr.io/ggml-org/llama.cpp:server-cuda12-b13209 (pushed 2026-12-12; has the qwen4 architecture).
LLAMACPP_IMAGE = 'ghcr.io/ggml-org/llama.cpp@sha256:1bee19406ea656879348cc0ac02cc5292d76a25e9d73afcc8c26e15871cca979'
HF = '/root/.cache/huggingface'
GGUF = '/gguf'
RESULTS = '/results'
PORT = 8000
SERVED = 'qwen4-35b-a3b'
NAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,62}')

APP_NAME = os.environ.get('SMALL_BENCH_APP', '')
if not NAME.fullmatch(APP_NAME):
    raise SystemExit('Set SMALL_BENCH_APP to the app name of this run (letters, digits, dots, dashes).')
VLLM_GPU = os.environ.get('SMALL_BENCH_VLLM_GPU', 'H100')
LLAMACPP_GPU = os.environ.get('SMALL_BENCH_LLAMACPP_GPU', 'L40S')
# Weights that are already on a volume (Qwen's BF16 and FP8 from qwen4_bench.py) are only read.
WEIGHTS_VOLUME = os.environ.get('SMALL_BENCH_WEIGHTS_VOLUME', 'qwen4-bench-hf')
OWN_PREFIX = APP_NAME  # this run's own volumes start with the app name
HF_SECRET = os.environ.get('SMALL_BENCH_HF_SECRET', '')

app = modal.App(APP_NAME)
weights = modal.Volume.from_name(WEIGHTS_VOLUME).read_only()
own_hf = modal.Volume.from_name(f'{OWN_PREFIX}-hf', create_if_missing=True)
gguf = modal.Volume.from_name(f'{OWN_PREFIX}-gguf', create_if_missing=True)
results = modal.Volume.from_name(f'{OWN_PREFIX}-results', create_if_missing=True)
secrets = [modal.Secret.from_name(HF_SECRET, required_keys=['HF_TOKEN'])] if HF_SECRET else []

# The containers import this file again, so they get the same settings through their environment.
common_env = {'HF_XET_HIGH_PERFORMANCE': '1', 'HF_HUB_DISABLE_TELEMETRY': '1', 'SMALL_BENCH_APP': APP_NAME,
              # A model's own code (custom tokenizers) is unpacked here, never on the read-only weights volume.
              'HF_MODULES_CACHE': '/tmp/hf-modules',
              'SMALL_BENCH_VLLM_GPU': VLLM_GPU, 'SMALL_BENCH_LLAMACPP_GPU': LLAMACPP_GPU,
              'SMALL_BENCH_WEIGHTS_VOLUME': WEIGHTS_VOLUME, 'SMALL_BENCH_HF_SECRET': HF_SECRET}
vllm_image = (modal.Image.from_registry(VLLM_IMAGE)
              .dockerfile_commands(['RUN ln -sf "$(command -v python3)" /usr/local/bin/python && python --version'])
              .entrypoint([]).env(common_env)
              .add_local_file(str(HERE / 'loadgen.py'), '/root/loadgen.py')
              .add_local_file(str(HERE / 'quality.py'), '/root/quality.py'))
llamacpp_image = (modal.Image.from_registry(LLAMACPP_IMAGE, add_python='3.12')
                  .entrypoint([]).env(common_env)
                  .pip_install('aiohttp==3.14.5', 'huggingface_hub==2.7.0')
                  .add_local_file(str(HERE / 'loadgen.py'), '/root/loadgen.py'))


def _wait_ready(proc, url, minutes, log):
    import urllib.request
    began = time.monotonic()
    while time.monotonic() - began < minutes * 60:
        if proc.poll() is not None:
            return {'ok': False, 'error': f'server exited with {proc.returncode}', 'log_tail': _tail(log)}
        try:
            urllib.request.urlopen(url, timeout=5)
            return {'ok': True, 'startup_s': round(time.monotonic() - began, 1)}
        except Exception:  # noqa: BLE001 - not up yet
            time.sleep(5)
    return {'ok': False, 'error': 'not ready in time', 'log_tail': _tail(log)}


def _tail(path, lines=60):
    try:
        return '\n'.join(pathlib.Path(path).read_text(errors='ignore').splitlines()[-lines:])
    except OSError:
        return ''


def _stop(proc):
    if proc and proc.poll() is None:
        proc.send_signal(signal.SIGINT)
        try:
            proc.wait(timeout=60)
        except subprocess.TimeoutExpired:
            proc.kill()


def _loadgen(server, levels, repeats, input_len, output_len, cache):
    cmd = [sys.executable, '/root/loadgen.py', '--base', f'http://127.0.0.1:{PORT}', '--model', SERVED,
           '--levels', ','.join(map(str, levels)), '--repeats', str(repeats), '--input-len', str(input_len),
           '--output-len', str(output_len), '--server', server, '--prompts-cache', cache]
    done = subprocess.run(cmd, capture_output=True, text=True, timeout=20 * 60)
    for line in done.stdout.splitlines()[::-1]:
        if line.startswith('{'):
            return json.loads(line), done.stderr[-3000:]
    return None, done.stderr[-3000:]


def _gpu():
    return subprocess.run(['nvidia-smi', '--query-gpu=name,memory.used,memory.total,power.draw',
                           '--format=csv,noheader'], capture_output=True, text=True).stdout.strip()


def _model_dir(spec):
    """'bf16' / 'fp8': Qwen's own weights on the read-only volume; 'hf:<repo>@<rev>': this run's volume."""
    if spec in ('bf16', 'fp8'):
        repo, rev = (('Qwen/Qwen4-35B-A3B', 'c93e56b88723044caa5fb44d752795e41f7a0cc8') if spec == 'bf16'
                     else ('Qwen/Qwen4-35B-A3B-FP8', '96ea0a8503cae69ab63ba4710bce595e50d2998e'))
        root = f'{HF}/hub'
    else:
        repo, rev = spec[3:].split('@')
        root = '/own-hf/hub'
    # The snapshot folder by its pinned revision: no hub call, nothing written (the volume may be read-only).
    path = pathlib.Path(root) / ('models--' + repo.replace('/', '--')) / 'snapshots' / rev
    if not (path / 'config.json').exists():
        raise FileNotFoundError(f'{repo}@{rev} is not on the volume')
    return str(path)


@app.function(image=vllm_image, cpu=8, memory=16384, volumes={'/own-hf': own_hf}, secrets=secrets, timeout=90 * 60)
def hf_download(repo: str, revision: str) -> dict:
    """Weights of a (possibly gated) repo at a pinned revision into this run's own volume (CPU only)."""
    from concurrent.futures import ThreadPoolExecutor
    from huggingface_hub import HfApi, snapshot_download
    began = time.monotonic()
    path = snapshot_download(repo, revision=revision, cache_dir='/own-hf/hub')
    own_hf.commit()
    downloaded = round(time.monotonic() - began)
    # Every large file is checked against the sha256 Hugging Face records for it at this revision.
    expected = {s.rfilename: s.lfs.sha256 for s in HfApi().model_info(repo, revision=revision, files_metadata=True).siblings
                if s.lfs}

    def check(name):
        digest = hashlib.sha256()
        with open(pathlib.Path(path) / name, 'rb') as f:
            for chunk in iter(lambda: f.read(1 << 24), b''):
                digest.update(chunk)
        return name, digest.hexdigest()

    with ThreadPoolExecutor(8) as pool:
        actual = dict(pool.map(check, sorted(expected)))
    bad = sorted(name for name in expected if actual[name] != expected[name])
    size = sum(p.stat().st_size for p in pathlib.Path(path).rglob('*') if p.is_file())
    return {'repo': repo, 'revision': revision, 'gb': round(size / 1e9, 1), 'seconds': downloaded,
            'checked': len(expected), 'mismatched': bad, 'sha256': actual,
            'check_seconds': round(time.monotonic() - began) - downloaded}


@app.function(image=llamacpp_image, cpu=8, memory=16384, volumes={GGUF: gguf}, secrets=secrets, timeout=60 * 60)
def gguf_download(repo: str, revision: str, files: list) -> dict:
    """GGUF files at a pinned revision, each checked against the sha256 Hugging Face records for it."""
    from huggingface_hub import HfApi, hf_hub_download
    api = HfApi()
    info = {p.path: p for p in api.get_paths_info(repo, files, revision=revision, expand=True)}
    out = []
    for name in files:
        expected = info[name].lfs.sha256 if info[name].lfs else None
        began = time.monotonic()
        path = hf_hub_download(repo, name, revision=revision, local_dir=f'{GGUF}/{repo}/{revision}')
        digest = hashlib.sha256()
        with open(path, 'rb') as f:
            for chunk in iter(lambda: f.read(1 << 24), b''):
                digest.update(chunk)
        out.append({'file': name, 'bytes': os.path.getsize(path), 'sha256': digest.hexdigest(),
                    'expected': expected, 'match': digest.hexdigest() == expected,
                    'seconds': round(time.monotonic() - began)})
    gguf.commit()
    return {'repo': repo, 'revision': revision, 'files': out}


@app.function(image=vllm_image, gpu=VLLM_GPU, cpu=8, memory=65536, timeout=40 * 60,
              volumes={HF: weights, '/own-hf': own_hf, RESULTS: results})
def vllm(name: str, weights_spec: str, args: list, levels: list, repeats: int = 2, input_len: int = 512,
         output_len: int = 512, quality: bool = True, ready_minutes: float = 25) -> dict:
    """Serve with vLLM (`args` decide quantization and cache), measure, check answers, stop."""
    path = _model_dir(weights_spec)
    log = f'{RESULTS}/logs/{time.strftime("%Y%m%d-%H%M%S")}-{name}.log'
    os.makedirs(os.path.dirname(log), exist_ok=True)
    cmd = ['vllm', 'serve', path, '--served-model-name', SERVED, '--host', '127.0.0.1', '--port', str(PORT),
           '--trust-remote-code', '--seed', '1234', *args]
    env = {**os.environ, 'OMP_NUM_THREADS': '1', 'HF_HUB_OFFLINE': '1', 'TRANSFORMERS_OFFLINE': '1',
           'VLLM_ENGINE_READY_TIMEOUT_S': '3600'}
    proc = subprocess.Popen(cmd, env=env, stdout=open(log, 'w'), stderr=subprocess.STDOUT)
    out = {'name': name, 'weights': weights_spec, 'args': args, 'gpu_kind': VLLM_GPU}
    try:
        out['started'] = _wait_ready(proc, f'http://127.0.0.1:{PORT}/health', ready_minutes, log)
        if not out['started']['ok']:
            return out
        out['gpu_after_load'] = _gpu()
        out['result'], out['loadgen_tail'] = _loadgen('vllm', levels, repeats, input_len, output_len,
                                                      f'{RESULTS}/prompts-vllm-{input_len}.json')
        if quality:
            q = subprocess.run([sys.executable, '/root/quality.py', '--base', f'http://127.0.0.1:{PORT}',
                                '--model', SERVED], capture_output=True, text=True, timeout=15 * 60)
            lines = [line for line in q.stdout.splitlines() if line.startswith('{')]
            out['quality'] = json.loads(lines[-1]) if lines else {'error': q.stderr[-2000:]}
        out['gpu'] = _gpu()
        return out
    finally:
        _stop(proc)
        out['log_tail'] = _tail(log, 25)
        pathlib.Path(f'{RESULTS}/{name}.json').write_text(json.dumps(out, indent=1))
        results.commit()


@app.function(image=llamacpp_image, gpu=LLAMACPP_GPU, cpu=8, memory=32768, timeout=40 * 60,
              volumes={GGUF: gguf, RESULTS: results})
def llamacpp(name: str, model_file: str, args: list, levels: list, repeats: int = 2, input_len: int = 512,
             output_len: int = 512, ready_minutes: float = 15) -> dict:
    """Serve a GGUF with llama.cpp's server (`args`: parallel slots, context), measure, stop."""
    log = f'{RESULTS}/logs/{time.strftime("%Y%m%d-%H%M%S")}-{name}.log'
    os.makedirs(os.path.dirname(log), exist_ok=True)
    server = next(p for p in ('/app/llama-server', '/usr/local/bin/llama-server') if os.path.exists(p))
    cmd = [server, '-m', f'{GGUF}/{model_file}', '--alias', SERVED, '--host', '127.0.0.1', '--port', str(PORT),
           '-ngl', '999', '--seed', '1234', *args]
    proc = subprocess.Popen(cmd, stdout=open(log, 'w'), stderr=subprocess.STDOUT)
    out = {'name': name, 'model_file': model_file, 'args': args, 'gpu_kind': LLAMACPP_GPU}
    try:
        out['started'] = _wait_ready(proc, f'http://127.0.0.1:{PORT}/health', ready_minutes, log)
        if not out['started']['ok']:
            return out
        out['gpu_after_load'] = _gpu()
        out['result'], out['loadgen_tail'] = _loadgen('llamacpp', levels, repeats, input_len, output_len,
                                                      f'{RESULTS}/prompts-llamacpp-{input_len}.json')
        out['gpu'] = _gpu()
        return out
    finally:
        _stop(proc)
        out['log_tail'] = _tail(log, 25)
        pathlib.Path(f'{RESULTS}/{name}.json').write_text(json.dumps(out, indent=1))
        results.commit()


def main():
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest='cmd', required=True)
    d = sub.add_parser('hf-download')
    d.add_argument('--repo', required=True)
    d.add_argument('--revision', required=True)
    g = sub.add_parser('gguf-download')
    g.add_argument('--repo', required=True)
    g.add_argument('--revision', required=True)
    g.add_argument('--files', required=True, help='comma-separated file names')
    v = sub.add_parser('vllm')
    v.add_argument('--name', required=True)
    v.add_argument('--weights', required=True, help="bf16, fp8 or hf:<repo>@<revision>")
    v.add_argument('--levels', default='1,16,64,128,256')
    v.add_argument('--repeats', type=int, default=2)
    v.add_argument('--no-quality', action='store_true')
    v.add_argument('args', nargs=argparse.REMAINDER, help='vLLM flags after --')
    c = sub.add_parser('llamacpp')
    c.add_argument('--name', required=True)
    c.add_argument('--model-file', required=True, help='path inside the GGUF volume')
    c.add_argument('--levels', default='1,4,8,16,32')
    c.add_argument('--repeats', type=int, default=2)
    c.add_argument('args', nargs=argparse.REMAINDER, help='llama-server flags after --')
    a = p.parse_args()
    rest = [x for x in getattr(a, 'args', []) if x != '--']
    with modal.enable_output(), app.run():
        if a.cmd == 'hf-download':
            out = hf_download.remote(a.repo, a.revision)
        elif a.cmd == 'gguf-download':
            out = gguf_download.remote(a.repo, a.revision, a.files.split(','))
        elif a.cmd == 'vllm':
            out = vllm.remote(a.name, a.weights, rest, [int(x) for x in a.levels.split(',')], a.repeats,
                              quality=not a.no_quality)
        else:
            out = llamacpp.remote(a.name, a.model_file, rest, [int(x) for x in a.levels.split(',')], a.repeats)
    print(json.dumps(out, indent=1))


if __name__ == '__main__':
    main()
