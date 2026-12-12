"""Closed-wave load generator for an OpenAI-compatible vLLM server.

Each wave releases C requests at once. Every request has exactly `--input-len` prompt tokens
(the chat template applied by the server's own /tokenize, cut in the middle of a natural-text
filler so the task at the end stays) and exactly `--output-len` output tokens (ignore_eos).
Aggregate output tok/s = all completion tokens / time from release to the last completion,
the measure Cline used for its 11,840 tok/s Nemotron result. Also reported: time to first
token, per-stream decode speed and the steady-state aggregate while every stream is decoding.

Runs inside the GPU container (local HTTP) or from any machine (--base https://..., --key).
`--server llamacpp` measures a llama.cpp server the same way: the prompt is built with its
/apply-template and /tokenize, and output tokens are counted from its usage report (or, if it
sends none, one token per streamed chunk, which is how llama.cpp streams).
Prints progress to stderr and one JSON line to stdout. Standard library + aiohttp only.
"""
import argparse
import asyncio
import importlib
import json
import os
import random
import statistics
import sys
import time

import aiohttp

TOPICS = [
    'binary search trees', 'TCP congestion control', 'sourdough bread', 'the French Revolution',
    'photosynthesis', 'Rust ownership', 'SQL query planning', 'plate tectonics', 'jazz harmony',
    'compound interest', 'garbage collection', 'the immune system', 'solar panels', 'chess openings',
    'Git internals', 'the water cycle', 'Kubernetes scheduling', 'bird migration', 'public key cryptography',
    'the Roman Empire', 'electric motors', 'neural network training', 'coffee roasting', 'black holes',
    'unit testing', 'the stock market', 'volcanoes', 'HTTP caching', 'climate models', 'origami',
    'database indexing', 'the printing press', 'vaccines', 'regular expressions', 'rainforests',
    'compilers', 'marathon training', 'quantum computing', 'the Silk Road', 'container shipping',
    'operating system schedulers', 'beekeeping', 'the Renaissance', 'wind turbines', 'linear algebra',
    'distributed consensus', 'wine making', 'earthquakes', 'functional programming', 'the Moon landing',
    'memory allocators', 'urban planning', 'DNA sequencing', 'concurrency bugs', 'glaciers',
    'API design', 'ancient Egypt', 'battery chemistry', 'graph algorithms', 'film editing',
    'load balancing', 'coral reefs', 'type systems', 'the Industrial Revolution', 'telescopes',
    'event sourcing', 'cheese making', 'tides', 'hash tables', 'medieval castles', 'GPU programming',
    'rivers and deltas', 'code review', 'the printing of money', 'satellites', 'sorting algorithms',
    'mountain climbing', 'stream processing', 'the human heart', 'version control workflows',
]
MODULES = ['argparse', 'asyncio', 'collections', 'csv', 'datetime', 'decimal', 'email', 'functools',
           'http.client', 'inspect', 'itertools', 'json', 'logging', 'os', 'pathlib', 'pickle', 'random',
           're', 'shutil', 'socket', 'sqlite3', 'string', 'subprocess', 'tarfile', 'textwrap', 'threading',
           'typing', 'unittest', 'urllib.parse', 'xml.etree.ElementTree', 'zipfile', 'statistics', 'heapq',
           'bisect', 'contextlib', 'dataclasses', 'enum', 'fractions', 'gzip', 'hashlib', 'tempfile', 'time']


def corpus() -> str:
    """Natural English text that every Python has: the standard library's docstrings."""
    parts = []
    for name in MODULES:
        try:
            module = importlib.import_module(name)
        except Exception:  # noqa: BLE001
            continue
        for obj in [module, *vars(module).values()]:
            doc = getattr(obj, '__doc__', None)
            if isinstance(doc, str) and len(doc) > 300 and doc not in parts:
                parts.append(doc.strip())
    return '\n\n'.join(parts)


def pct(values, q):
    if not values:
        return None
    values = sorted(values)
    return values[min(len(values) - 1, int(round(q * (len(values) - 1))))]


class Client:
    def __init__(self, base, model, key, server='vllm'):
        self.base = base.rstrip('/')
        self.model = model
        self.server = server
        self.headers = {'Content-Type': 'application/json'}
        if key:
            self.headers['Authorization'] = f'Bearer {key}'
        self.session = None

    async def __aenter__(self):
        self.session = aiohttp.ClientSession(
            connector=aiohttp.TCPConnector(limit=0, force_close=False),
            timeout=aiohttp.ClientTimeout(total=1800, sock_read=600), headers=self.headers)
        return self

    async def __aexit__(self, *exc):
        await self.session.close()

    async def tokenize(self, user: str) -> list:
        if self.server == 'llamacpp':
            async with self.session.post(f'{self.base}/apply-template',
                                         json={'messages': [{'role': 'user', 'content': user}]}) as r:
                r.raise_for_status()
                prompt = (await r.json())['prompt']
            async with self.session.post(f'{self.base}/tokenize',
                                         json={'content': prompt, 'add_special': True, 'parse_special': True}) as r:
                r.raise_for_status()
                return (await r.json())['tokens']
        body = {'model': self.model, 'messages': [{'role': 'user', 'content': user}],
                'add_generation_prompt': True}
        async with self.session.post(f'{self.base}/tokenize', json=body) as r:
            r.raise_for_status()
            return (await r.json())['tokens']

    async def complete(self, prompt_ids, output_len, temperature, seed, release):
        body = {'model': self.model, 'prompt': prompt_ids, 'max_tokens': output_len,
                'min_tokens': output_len, 'ignore_eos': True, 'temperature': temperature,
                'seed': seed, 'stream': True, 'stream_options': {'include_usage': True}}
        if self.server == 'llamacpp':
            body['n_predict'] = output_len
        stamps = []
        usage = None
        await release.wait()
        t0 = time.perf_counter()
        async with self.session.post(f'{self.base}/v1/completions', json=body) as r:
            if r.status != 200:
                raise RuntimeError(f'HTTP {r.status}: {(await r.text())[:300]}')
            last = None
            async for raw in r.content:
                if not raw.startswith(b'data:'):
                    continue
                if raw.startswith(b'data: [DONE]'):
                    break
                stamps.append(time.perf_counter())
                last = raw
            if last is not None:
                usage = json.loads(last[5:]).get('usage')
        t_end = time.perf_counter()
        tokens = (usage or {}).get('completion_tokens') or 0
        if not tokens and self.server == 'llamacpp':
            tokens = len(stamps)  # llama.cpp streams one token per chunk
        # The last chunk carries only usage; the text chunks are the ones before it.
        text_stamps = stamps[:-1] if usage else stamps
        return {'t0': t0, 'first': text_stamps[0] if text_stamps else None, 'end': t_end,
                'tokens': tokens, 'prompt_tokens': (usage or {}).get('prompt_tokens'),
                'stamps': text_stamps}


async def build_prompts(client, count, input_len, seed, cache=''):
    """Token-id prompts; kept in `cache` so later servers (any frontend) reuse the same ones."""
    if cache and os.path.exists(cache):
        with open(cache) as f:
            saved = json.load(f)
        if saved.get('input_len') == input_len and saved.get('seed') == seed and len(saved['prompts']) >= count:
            return saved['prompts'][:count]
    text = corpus()
    rng = random.Random(seed)
    filler_chars = max(4000, input_len * 8)
    starts = [rng.randrange(0, max(1, len(text) - filler_chars)) for _ in range(count)]
    gate = asyncio.Semaphore(64)

    async def one(i):
        topic = TOPICS[i % len(TOPICS)]
        task = (f'Task: Write a detailed, well-structured tutorial about {topic}. Explain the key ideas '
                f'step by step, give concrete examples, and end with a short summary.')
        filler_a = text[starts[i]:starts[i] + filler_chars].rstrip() + '\n\n'
        filler_b = 'Unrelated notes follow here.\n\n'
        async with gate:
            full, other = await asyncio.gather(client.tokenize(f'Reference notes:\n{filler_a}{task}'),
                                               client.tokenize(f'Reference notes:\n{filler_b}{task}'))
        tail = 0
        while tail < min(len(full), len(other)) and full[-1 - tail] == other[-1 - tail]:
            tail += 1
        if len(full) < input_len or tail >= input_len:
            raise RuntimeError(f'prompt too short: {len(full)} tokens, tail {tail}')
        return full[:input_len - tail] + full[-tail:]

    prompts = await asyncio.gather(*(one(i) for i in range(count)))
    if cache:
        os.makedirs(os.path.dirname(cache) or '.', exist_ok=True)
        with open(cache, 'w') as f:
            json.dump({'input_len': input_len, 'seed': seed, 'prompts': prompts}, f)
    return prompts


async def wave(client, prompts, output_len, temperature, seed):
    release = asyncio.Event()
    tasks = [asyncio.create_task(client.complete(p, output_len, temperature, seed + i, release))
             for i, p in enumerate(prompts)]
    await asyncio.sleep(0.2)
    t_release = time.perf_counter()
    release.set()
    done = await asyncio.gather(*tasks, return_exceptions=True)
    errors = [str(d)[:200] for d in done if isinstance(d, BaseException)]
    ok = [d for d in done if not isinstance(d, BaseException)]
    t_last = max(d['end'] for d in ok) if ok else time.perf_counter()
    wall = t_last - t_release
    tokens = sum(d['tokens'] for d in ok)
    ttft = [d['first'] - t_release for d in ok if d['first']]
    per_stream = [(d['tokens'] - 1) / (d['end'] - d['first']) for d in ok
                  if d['first'] and d['end'] > d['first'] and d['tokens'] > 1]
    # Steady state: from the moment every stream has its first token to the first finish.
    steady = None
    if ok and all(d['first'] for d in ok):
        lo = max(d['first'] for d in ok)
        hi = min(d['end'] for d in ok)
        if hi - lo > 1.0:
            est = 0.0
            for d in ok:
                per_chunk = d['tokens'] / max(1, len(d['stamps']))
                est += per_chunk * sum(1 for s in d['stamps'] if lo <= s < hi)
            steady = est / (hi - lo)
    exact = sum(1 for d in ok if d['tokens'] == output_len)
    return {'concurrency': len(prompts), 'ok': len(ok), 'errors': len(errors), 'error_sample': errors[:3],
            'exact_output': exact, 'wall_s': round(wall, 3), 'output_tokens': tokens,
            'agg_tok_s': round(tokens / wall, 1) if wall > 0 else None,
            'steady_tok_s': round(steady, 1) if steady else None,
            'ttft_p50_s': round(pct(ttft, 0.5), 3) if ttft else None,
            'ttft_p90_s': round(pct(ttft, 0.9), 3) if ttft else None,
            'stream_tok_s_p50': round(pct(per_stream, 0.5), 1) if per_stream else None,
            'stream_tok_s_p10': round(pct(per_stream, 0.1), 1) if per_stream else None}


async def main(args):
    levels = [int(x) for x in args.levels.split(',') if x]
    out = {'base': args.base, 'input_len': args.input_len, 'output_len': args.output_len,
           'temperature': args.temperature, 'levels': []}
    async with Client(args.base, args.model, args.key, args.server) as client:
        began = time.perf_counter()
        prompts = await build_prompts(client, max(levels) * (1 + args.repeats), args.input_len, args.seed,
                                      args.prompts_cache)
        out['prompt_build_s'] = round(time.perf_counter() - began, 1)
        cursor = 0
        for c in levels:
            # Same-shape warm-up, shorter output, excluded from the timing.
            warm = prompts[cursor:cursor + c]
            cursor += c
            w = await wave(client, warm, min(args.output_len, args.warmup_len), args.temperature, args.seed)
            print(f'warm C={c}: {w["agg_tok_s"]} tok/s, errors {w["errors"]}', file=sys.stderr, flush=True)
            runs = []
            for r in range(args.repeats):
                batch = prompts[cursor:cursor + c]
                cursor += c
                if len(batch) < c:  # reuse earlier prompts when the pool runs out
                    batch = (batch + prompts)[:c]
                res = await wave(client, batch, args.output_len, args.temperature, args.seed + 1000 * (r + 1))
                print(f'C={c} run {r + 1}: {res["agg_tok_s"]} tok/s agg, {res["steady_tok_s"]} steady, '
                      f'ttft p50 {res["ttft_p50_s"]}s, stream p50 {res["stream_tok_s_p50"]}, '
                      f'exact {res["exact_output"]}/{c}, errors {res["errors"]}', file=sys.stderr, flush=True)
                runs.append(res)
            aggs = [x['agg_tok_s'] for x in runs if x['agg_tok_s']]
            total_tokens = sum(x['output_tokens'] for x in runs)
            total_wall = sum(x['wall_s'] for x in runs)
            out['levels'].append({'concurrency': c, 'runs': runs,
                                  'agg_tok_s_min': min(aggs) if aggs else None,
                                  'agg_tok_s_max': max(aggs) if aggs else None,
                                  'pooled_tok_s': round(total_tokens / total_wall, 1) if total_wall else None,
                                  'median_tok_s': statistics.median(aggs) if aggs else None})
    print(json.dumps(out))


if __name__ == '__main__':
    p = argparse.ArgumentParser()
    p.add_argument('--base', required=True)
    p.add_argument('--model', required=True)
    p.add_argument('--key', default=os.environ.get('BENCH_API_KEY', ''))
    p.add_argument('--levels', default='64,128,256,512')
    p.add_argument('--repeats', type=int, default=3)
    p.add_argument('--input-len', type=int, default=512)
    p.add_argument('--output-len', type=int, default=512)
    p.add_argument('--warmup-len', type=int, default=128)
    p.add_argument('--temperature', type=float, default=0.0)
    p.add_argument('--seed', type=int, default=1234)
    p.add_argument('--prompts-cache', default='')
    p.add_argument('--server', choices=('vllm', 'llamacpp'), default='vllm')
    asyncio.run(main(p.parse_args()))
