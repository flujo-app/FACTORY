"""Throughput sweep for Qwen4-35B-A3B on one Modal B300, measured the way Cline measured
Nemotron 3.5 on a GB300 (https://github.com/arafatkatze/nemotron-3.5-gb300-recipes):
N requests released together, exactly 512 input and 512 output tokens each, aggregate
output tokens per second from release to the last completion, over local HTTP inside the
GPU container (no proxy, no internet in the path).

Weights: Qwen's own FP8 checkpoint at a pinned revision. Image: vLLM's official `qwen4`
image (x86_64, CUDA 13.2) pinned by digest; vLLM 0.35.0 does not include Qwen4 yet.

    modal run selfhost/bench/qwen4_bench.py::download     # CPU only: weights into a volume
    modal run selfhost/bench/qwen4_bench.py::probe        # CPU only: what this vLLM offers
    python selfhost/bench/sweep.py ...                    # GPU: one vLLM setting per call

Every GPU call has a 30-minute limit (Modal's starter plan does not schedule 45+), one
container at most, and the container stops two minutes after the last call.
"""
import json
import os
import pathlib
import re
import signal
import subprocess
import sys
import time

import modal

MODEL = 'Qwen/Qwen4-35B-A3B-FP8'
REVISION = '96ea0a8503cae69ab63ba4710bce595e50d2998e'
MODEL_BF16 = 'Qwen/Qwen4-35B-A3B'
REVISION_BF16 = 'c93e56b88723044caa5fb44d752795e41f7a0cc8'
# vllm/vllm-openai:qwen4-x86_64-cu132, pushed 2026-12-04.
IMAGE = 'vllm/vllm-openai@sha256:5db74326d369be645e368454e81e0fd46e5bc0b383996254838bd776ebcd88ae'
SERVED = 'qwen4-35b-a3b'
PORT = 8000
HF = '/root/.cache/huggingface'
RESULTS = '/results'
HERE = pathlib.Path(__file__).resolve().parent

image = (modal.Image.from_registry(IMAGE)
         .dockerfile_commands(['RUN ln -sf "$(command -v python3)" /usr/local/bin/python && python --version'])
         .entrypoint([])
         .env({'HF_XET_HIGH_PERFORMANCE': '1', 'HF_HUB_DISABLE_TELEMETRY': '1',
               'TRITON_CACHE_DIR': '/root/.cache/vllm/triton'})
         .add_local_file(str(HERE / 'loadgen.py'), '/root/loadgen.py')
         .add_local_file(str(HERE / 'quality.py'), '/root/quality.py'))

# The app name can be set per run (QWEN4_BENCH_APP), so a spend watchdog can watch exactly that run.
APP_NAME = os.environ.get('QWEN4_BENCH_APP') or 'qwen4-bench'
if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]{0,62}', APP_NAME):
    raise SystemExit('QWEN4_BENCH_APP must be letters, digits, dots, dashes or underscores, below 64 characters')
app = modal.App(APP_NAME)
weights = modal.Volume.from_name('qwen4-bench-hf', create_if_missing=True)
compile_cache = modal.Volume.from_name('qwen4-bench-vllm', create_if_missing=True)
results = modal.Volume.from_name('qwen4-bench-results', create_if_missing=True)
# Third-party builds, for tests on these rented GPUs only: their weights and config, with the
# tokenizer and code files copied from Qwen's own release. Never used by selfhost/modal deployments.
COMMUNITY = '/root/community'
community = modal.Volume.from_name('qwen4-community-test', create_if_missing=True)
# FlashInfer's own kernel folder already holds files in the image, so it cannot be a volume;
# its JIT kernels are rebuilt once per container (about a minute).
VOLUMES = {HF: weights, '/root/.cache/vllm': compile_cache, RESULTS: results, COMMUNITY: community}


@app.function(image=image, cpu=8, memory=16384, volumes={HF: weights}, timeout=60 * 60)
def download(bf16: bool = False):
    """Fill the weights volume on a CPU container: no GPU is billed while downloading."""
    from huggingface_hub import snapshot_download
    began = time.monotonic()
    model, revision = (MODEL_BF16, REVISION_BF16) if bf16 else (MODEL, REVISION)
    path = snapshot_download(model, revision=revision)
    weights.commit()
    size = sum(p.stat().st_size for p in pathlib.Path(path).rglob('*') if p.is_file())
    return {'model': model, 'revision': revision, 'path': path, 'gb': round(size / 1e9, 1),
            'seconds': round(time.monotonic() - began)}


@app.function(image=image, cpu=2, memory=4096, timeout=10 * 60)
def probe(words: list = None):
    """vLLM version, its Qwen4 model files and the flags/env names it knows (CPU, no GPU)."""
    import re
    import vllm
    root = pathlib.Path(vllm.__file__).parent
    out = {'vllm': vllm.__version__,
           'qwen4_files': sorted(str(p.relative_to(root)) for p in root.rglob('*qwen4*'))}
    pattern = re.compile(r'(?i)(ngram|engram|ple_|offload|stochastic|ssm_cache|mamba|gdn|indexer|qsa)')
    hits = {}
    for rel in ['envs.py', 'engine/arg_utils.py', 'config/cache.py', 'config/attention.py',
                'config/model.py', 'config/speculative.py']:
        p = root / rel
        if p.exists():
            hits[rel] = [line.strip()[:160] for line in p.read_text(errors='ignore').splitlines()
                         if pattern.search(line)][:80]
    for p in root.rglob('*qwen4*.py'):
        text = p.read_text(errors='ignore')
        hits[str(p.relative_to(root))] = sorted(set(re.findall(r'(VLLM_[A-Z0-9_]+|envs\.[A-Z0-9_]+)', text)))
    out['hits'] = hits
    if words:
        source = ' '.join(p.read_text(errors='ignore') for p in root.rglob('*.py'))
        out['words'] = {w: w.lstrip('-').replace('-', '_') in source for w in words}
    return out


@app.function(image=image, cpu=2, memory=4096, timeout=10 * 60)
def read_source(patterns: list, grep: str = '', limit: int = 60000):
    """Text of vLLM source files matching globs (optionally only lines matching `grep`)."""
    import re
    import vllm
    root = pathlib.Path(vllm.__file__).parent
    out, used = {}, 0
    for pattern in patterns:
        for p in sorted(root.glob(pattern)):
            if not p.is_file() or p.suffix != '.py':
                continue
            text = p.read_text(errors='ignore')
            if grep:
                rx = re.compile(grep)
                lines = text.splitlines()
                keep = sorted({j for i, line in enumerate(lines) if rx.search(line)
                               for j in range(max(0, i - 2), min(len(lines), i + 3))})
                text = '\n'.join(f'{j + 1}: {lines[j]}' for j in keep)
            if used + len(text) > limit:
                text = text[:max(0, limit - used)]
            out[str(p.relative_to(root))] = text
            used += len(text)
    return out


def weights_option(value: str):
    """--weights as typed: '' or 'fp8' is Qwen's FP8 (False), 'bf16' Qwen's BF16 (True), and a folder
    (it has a '/': `community/<name>` or a path in the weights volume) is passed on as is."""
    value = (value or '').strip()
    if value.lower() in ('', 'fp8'):
        return False
    if value.lower() == 'bf16':
        return True
    if '/' in value and not value.endswith('/'):
        return value
    raise SystemExit(f"--weights {value!r}: use fp8, bf16, community/<name> or a folder in the weights volume")


def weights_label(weights) -> str:
    """How a record names the weights: fp8, bf16 or the folder."""
    return 'bf16' if weights is True else ('fp8' if weights is False else weights)


def _model_path(bf16) -> str:
    """Qwen's FP8 weights (False), Qwen's BF16 weights (True), or a folder (a str): `community/<name>` in
    the third-party test volume, any other relative path in the weights volume."""
    if isinstance(bf16, str):
        if bf16.startswith('/'):
            return bf16
        if bf16.startswith('community/'):
            return f'{COMMUNITY}/{bf16.split("/", 1)[1]}'
        return f'{HF}/{bf16}'
    from huggingface_hub import snapshot_download
    model, revision = (MODEL_BF16, REVISION_BF16) if bf16 else (MODEL, REVISION)
    return snapshot_download(model, revision=revision, local_files_only=True)


def _host_memory() -> dict:
    """This container's memory use (cgroup) and the largest processes, in GiB."""
    out = {}
    for name in ('memory.current', 'memory.peak', 'memory.max'):
        try:
            raw = pathlib.Path('/sys/fs/cgroup', name).read_text().strip()
            out[name.split('.')[1]] = raw if raw == 'max' else round(int(raw) / 2**30, 1)
        except (OSError, ValueError):
            pass
    procs = []
    for status in pathlib.Path('/proc').glob('[0-9]*/status'):
        try:
            fields = dict(line.split(':', 1) for line in status.read_text().splitlines() if ':' in line)
            procs.append((int(fields.get('VmRSS', '0 kB').split()[0]) / 2**20, fields.get('Name', '?').strip()))
        except (OSError, ValueError):
            pass
    out['top_rss'] = [(n, round(r, 1)) for r, n in sorted(procs, reverse=True)[:4]]
    return out


def _metrics(port: int) -> dict:
    """The few vLLM counters that explain a result (speculative acceptance, cache use)."""
    import urllib.request
    keep = ('vllm:spec_decode_num_drafts', 'vllm:spec_decode_num_draft_tokens',
            'vllm:spec_decode_num_accepted_tokens', 'vllm:kv_cache_usage_perc',
            'vllm:num_preemptions', 'vllm:generation_tokens', 'vllm:prompt_tokens')
    out = {}
    try:
        text = urllib.request.urlopen(f'http://127.0.0.1:{port}/metrics', timeout=10).read().decode()
    except Exception as error:  # noqa: BLE001 - metrics are a bonus, never a failure
        return {'error': str(error)}
    for line in text.splitlines():
        if line.startswith(keep):
            name, _, value = line.rpartition(' ')
            base = name.split('{')[0]
            if base.endswith(('_total', '_created')) and not base.endswith('_total'):
                continue
            try:
                out[base] = out.get(base, 0.0) + float(value)
            except ValueError:
                pass
    return out


@app.cls(image=image, gpu='B300', cpu=16, memory=131072, volumes=VOLUMES, timeout=30 * 60,
         scaledown_window=120, max_containers=1)
class Bench:
    """Keeps one vLLM process; a call with different settings restarts it."""

    @modal.enter()
    def setup(self):
        self.proc = None
        self.key = None
        self.log_path = None

    def _stop(self):
        if self.proc and self.proc.poll() is None:
            self.proc.send_signal(signal.SIGINT)
            try:
                self.proc.wait(timeout=60)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait()
        self.proc = None
        self.key = None

    def _start(self, name: str, args: list, env: dict, bf16: bool, ready_minutes: float) -> dict:
        self._stop()
        path = _model_path(bf16)
        stamp = time.strftime('%Y%m%d-%H%M%S')
        self.log_path = f'{RESULTS}/logs/{stamp}-{name}.log'
        os.makedirs(os.path.dirname(self.log_path), exist_ok=True)
        cmd = ['vllm', 'serve', path, '--served-model-name', SERVED, '--host', '127.0.0.1',
               '--port', str(PORT), '--trust-remote-code', '--seed', '1234', *args]
        child_env = {**os.environ, 'OMP_NUM_THREADS': '1', 'HF_HUB_OFFLINE': '1',
                     'TRANSFORMERS_OFFLINE': '1', 'VLLM_ENGINE_READY_TIMEOUT_S': '3600', **env}
        log = open(self.log_path, 'w')
        log.write(json.dumps({'cmd': cmd, 'env': env}) + '\n')
        log.flush()
        began = time.monotonic()
        self.proc = subprocess.Popen(cmd, env=child_env, stdout=log, stderr=subprocess.STDOUT)
        import urllib.request
        deadline = began + ready_minutes * 60
        while time.monotonic() < deadline:
            if self.proc.poll() is not None:
                return {'ok': False, 'error': f'vLLM exited with {self.proc.returncode}',
                        'log_tail': self._tail()}
            try:
                urllib.request.urlopen(f'http://127.0.0.1:{PORT}/health', timeout=5)
                return {'ok': True, 'startup_s': round(time.monotonic() - began, 1), 'cmd': cmd}
            except Exception:  # noqa: BLE001 - not up yet
                time.sleep(5)
        self._stop()
        return {'ok': False, 'error': 'not ready in time', 'log_tail': self._tail()}

    def _tail(self, lines: int = 80) -> str:
        try:
            return '\n'.join(pathlib.Path(self.log_path).read_text(errors='ignore').splitlines()[-lines:])
        except OSError:
            return ''

    def _ensure(self, name, args, env, bf16, ready_minutes) -> dict:
        key = json.dumps([args, env, bf16])
        if key == self.key and self.proc and self.proc.poll() is None:
            return {'ok': True, 'reused': True}
        started = self._start(name, args, env, bf16, ready_minutes)
        if started['ok']:
            self.key = key
            compile_cache.commit()  # keep compiled kernels for the next start
        return started

    @modal.method()
    def start(self, name: str, args: list, env: dict = None, bf16: bool = False,
              ready_minutes: float = 27) -> dict:
        """Start vLLM with `args` (a first start compiles kernels and may take long)."""
        started = self._ensure(name, args, env or {}, bf16, ready_minutes)
        if not started['ok']:
            self._save(name + '-start', {'name': name, 'args': args, 'env': env, 'started': started})
            results.commit()
        return started

    @modal.method()
    def run(self, name: str, args: list, env: dict = None, bf16: bool = False,
            levels: list = (64, 128, 256, 512), repeats: int = 3, input_len: int = 512,
            output_len: int = 512, temperature: float = 0.0, ready_minutes: float = 15,
            extra: list = (), check_quality: bool = True) -> dict:
        """Measure each level on vLLM running with `args` (started first if it is not)."""
        env = env or {}
        started = self._ensure(name, args, env, bf16, ready_minutes)
        if not started['ok']:
            self._save(name, {'name': name, 'args': args, 'env': env, 'started': started})
            results.commit()
            return {'name': name, 'started': started}
        before = _metrics(PORT)
        cmd = [sys.executable, '/root/loadgen.py', '--base', f'http://127.0.0.1:{PORT}', '--model', SERVED,
               '--levels', ','.join(map(str, levels)), '--repeats', str(repeats),
               '--input-len', str(input_len), '--output-len', str(output_len),
               '--temperature', str(temperature),
               '--prompts-cache', f'{RESULTS}/prompts-{input_len}.json', *extra]
        began = time.monotonic()
        done = subprocess.run(cmd, capture_output=True, text=True, timeout=25 * 60)
        measured = None
        for line in done.stdout.splitlines()[::-1]:
            if line.startswith('{'):
                measured = json.loads(line)
                break
        after = _metrics(PORT)
        delta = {k: round(after.get(k, 0) - before.get(k, 0), 3) for k in after if not isinstance(after[k], str)}
        quality = None
        if check_quality:
            q = subprocess.run([sys.executable, '/root/quality.py', '--base', f'http://127.0.0.1:{PORT}',
                                '--model', SERVED], capture_output=True, text=True, timeout=15 * 60)
            lines = [line for line in q.stdout.splitlines() if line.startswith('{')]
            quality = json.loads(lines[-1]) if lines else {'error': q.stderr[-2000:]}
        out = {'name': name, 'args': args, 'env': env, 'bf16': bf16, 'started': started,
               'bench_s': round(time.monotonic() - began, 1), 'result': measured, 'quality': quality,
               'metrics_delta': delta, 'loadgen_stderr_tail': done.stderr[-3000:],
               'gpu': subprocess.run(['nvidia-smi', '--query-gpu=name,memory.used,memory.total,power.draw,clocks.sm',
                                      '--format=csv,noheader'], capture_output=True, text=True).stdout.strip()}
        if measured is None:
            out['log_tail'] = self._tail()
        self._save(name, out)
        results.commit()
        return out

    @modal.method()
    def vllm_bench(self, args_key_name: str, bench_args: list) -> dict:
        """Cross-check with vLLM's own `vllm bench serve` against the running server."""
        if not self.proc or self.proc.poll() is not None:
            return {'error': 'no running vLLM'}
        cmd = ['vllm', 'bench', 'serve', '--backend', 'vllm', '--base-url', f'http://127.0.0.1:{PORT}',
               '--model', SERVED, '--tokenizer', _model_path(False), '--trust-remote-code', *bench_args]
        done = subprocess.run(cmd, capture_output=True, text=True, timeout=20 * 60)
        return {'name': args_key_name, 'stdout_tail': done.stdout[-6000:], 'stderr_tail': done.stderr[-2000:]}

    @modal.method()
    def client_start(self, name: str, args: list, env: dict, files: dict, argv: list,
                     ready_minutes: float = 27, weights=False) -> dict:
        """Start a client script (sent as text in `files`) in the background against this
        container's vLLM; poll it with client_poll. Calls stay short, so the per-call limit
        never cuts a long test; the container lives on while it is polled."""
        started = self._ensure(name, args, env or {}, weights, ready_minutes)
        if not started['ok']:
            self._save(name + '-start', {'name': name, 'args': args, 'env': env, 'started': started})
            results.commit()
            return {'name': name, 'started': started}
        work = pathlib.Path('/tmp/client')
        work.mkdir(exist_ok=True)
        for rel, text in files.items():
            (work / rel).parent.mkdir(parents=True, exist_ok=True)
            (work / rel).write_text(text)
        (work / 'result.json').unlink(missing_ok=True)
        self.client_name = name
        self.client_log = open(work / 'client.log', 'w')
        self.client_proc = subprocess.Popen(
            [sys.executable, str(work / argv[0]), *argv[1:]], cwd=work, stdout=self.client_log,
            stderr=subprocess.STDOUT, env={**os.environ, 'VLLM_API_KEY': 'local', 'PYTHONUNBUFFERED': '1'})
        self.client_metrics = _metrics(PORT)
        return {'name': name, 'started': started, 'client': 'running'}

    @modal.method()
    def client_poll(self, tail: int = 30) -> dict:
        proc = getattr(self, 'client_proc', None)
        if proc is None:
            return {'state': 'none'}
        work = pathlib.Path('/tmp/client')
        lines = (work / 'client.log').read_text(errors='ignore').replace('\r', '\n').splitlines()
        out = {'state': 'running' if proc.poll() is None else f'exited {proc.returncode}', 'tail': lines[-tail:],
               'level_json': [line for line in lines if 'LEVEL_JSON' in line], 'host_memory_gib': _host_memory()}
        if proc.poll() is not None:
            if (work / 'result.json').exists():
                out['result'] = json.loads((work / 'result.json').read_text())
            after = _metrics(PORT)
            out['metrics_delta'] = {k: round(after.get(k, 0) - self.client_metrics.get(k, 0), 3) for k in after
                                    if not isinstance(after[k], str)}
            self._save(self.client_name + '-client', out)
            results.commit()
            self.client_proc = None
        return out

    @modal.method()
    def stop(self):
        self._stop()
        return {'stopped': True}

    def _save(self, name: str, data: dict):
        os.makedirs(f'{RESULTS}/runs', exist_ok=True)
        stamp = time.strftime('%Y%m%d-%H%M%S')
        pathlib.Path(f'{RESULTS}/runs/{stamp}-{name}.json').write_text(json.dumps(data, indent=1))

    @modal.exit()
    def teardown(self):
        self._stop()
