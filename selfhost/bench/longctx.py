"""Long-context probe: one conversation at a time, from 32k to 1M tokens.

For each length it sends a fresh prompt (a unique first line, so nothing comes from the prompt
cache) made of Python standard-library source text with a secret code hidden at a random depth,
and asks for the code plus a longer answer. Measured: time to first token (reading the prompt),
generation speed, whether the code came back. Then the same conversation once more with a short
follow-up, which shows what a cached history costs (an agent's next turn). Last, N such
conversations at once, for the combined generation speed at that length.

Takes the same command line as the agent load test (--url, --model, --out, ...); prints
progress and writes `--out` (JSON).
"""
import argparse
import asyncio
import glob
import json
import os
import random
import sys
import sysconfig
import time

import aiohttp


def source_text(min_chars):
    """Plain text from the standard library's own .py files (every Python has them)."""
    root = sysconfig.get_paths()['stdlib']
    parts, size = [], 0
    for path in sorted(glob.glob(os.path.join(root, '**', '*.py'), recursive=True)):
        if '/test' in path or '/idlelib' in path:
            continue
        try:
            text = open(path, encoding='utf-8').read()
        except (OSError, UnicodeDecodeError):
            continue
        parts.append(f'# ---- file {os.path.relpath(path, root)} ----\n{text}')
        size += len(parts[-1])
        if size >= min_chars:
            break
    return '\n'.join(parts)


class Client:
    def __init__(self, url, model, key):
        self.url, self.model = url.rstrip('/'), model
        self.headers = {'Content-Type': 'application/json'}
        if key:
            self.headers['Authorization'] = f'Bearer {key}'

    async def tokens(self, session, text):
        async with session.post(f'{self.url}/tokenize', json={'model': self.model, 'prompt': text},
                                headers=self.headers) as r:
            return (await r.json())['count']

    async def chat(self, session, messages, max_tokens, min_tokens):
        body = {'model': self.model, 'messages': messages, 'max_tokens': max_tokens, 'min_tokens': min_tokens,
                'temperature': 0, 'stream': True, 'stream_options': {'include_usage': True},
                'chat_template_kwargs': {'enable_thinking': False}}
        t0 = time.perf_counter()
        first, text, usage = None, [], None
        async with session.post(f'{self.url}/v1/chat/completions', json=body, headers=self.headers) as r:
            if r.status != 200:
                return {'error': f'HTTP {r.status}: {(await r.text())[:300]}'}
            async for raw in r.content:
                if not raw.startswith(b'data:') or raw.startswith(b'data: [DONE]'):
                    continue
                data = json.loads(raw[5:])
                if data.get('usage'):
                    usage = data['usage']
                for choice in data.get('choices') or []:
                    piece = (choice.get('delta') or {}).get('content')
                    if piece:
                        if first is None:
                            first = time.perf_counter()
                        text.append(piece)
        end = time.perf_counter()
        out_tokens = (usage or {}).get('completion_tokens', 0)
        return {'ttft_s': round(first - t0, 2) if first else None,
                'decode_tok_s': round((out_tokens - 1) / (end - first), 1) if first and end > first and out_tokens > 1 else None,
                'prompt_tokens': (usage or {}).get('prompt_tokens'),
                'cached_tokens': ((usage or {}).get('prompt_tokens_details') or {}).get('cached_tokens'),
                'output_tokens': out_tokens, 'total_s': round(end - t0, 2), 'text': ''.join(text)}


def build(text, chars, rng, tag):
    """A unique conversation of about `chars` characters with a code hidden at a random depth."""
    start = rng.randrange(0, max(1, len(text) - chars))
    body = text[start:start + chars]
    code = f'{rng.choice(["MAPLE", "CEDAR", "BIRCH", "OAK", "PINE"])}-{rng.randrange(1000, 9999)}'
    depth = rng.uniform(0.1, 0.9)
    cut = int(len(body) * depth)
    cut = body.rfind('\n', 0, cut) + 1 or cut
    body = body[:cut] + f'\n# NOTE: the secret code is {code}. Remember it.\n' + body[cut:]
    question = ('\n\nQuestion: what is the secret code written in a NOTE comment somewhere above? Start your answer '
                'with the code, then explain in detail what the code around that note does.')
    return [{'role': 'user', 'content': f'Session {tag} (unique id {rng.random()}).\n\n{body}{question}'}], code, depth


async def sized(client, session, text, length, rng, tag, chars_per_token):
    """A conversation of `length` tokens (within 3%): the text's tokens per character vary a lot."""
    chars = int((length - 150) * chars_per_token)
    seed = rng.random()  # the same slice each try, only its length changes
    for _ in range(6):
        messages, code, depth = build(text, chars, random.Random(seed), tag)
        count = await client.tokens(session, messages[0]['content'])
        if length * 0.97 <= count <= length:
            break
        chars = int(chars * (length * 0.985) / count)
    return messages, code, depth, chars


async def main(a):
    lengths = [int(x) for x in a.lengths.split(',')]
    rng = random.Random(a.seed)
    client = Client(a.url, a.model, os.environ.get(a.token_env, ''))
    out = {'lengths': [], 'settings': {k: v for k, v in vars(a).items() if k not in ('url',)}}
    timeout = aiohttp.ClientTimeout(total=3600, sock_read=1800)
    async with aiohttp.ClientSession(timeout=timeout, connector=aiohttp.TCPConnector(limit=0)) as session:
        text = source_text(int(max(lengths) * 4.5) + 200_000)
        sample = text[:400_000]
        chars_per_token = len(sample) / await client.tokens(session, sample)
        print(f'corpus {len(text) / 1e6:.1f}M chars, {chars_per_token:.2f} chars/token', flush=True)
        for length in lengths:
            messages, code, depth, chars = await sized(client, session, text, length, rng, f'L{length}', chars_per_token)
            first = await client.chat(session, messages, a.max_tokens, a.min_tokens)
            found = code.lower() in (first.get('text') or '').lower()
            follow = messages + [{'role': 'assistant', 'content': first.get('text') or ''},
                                 {'role': 'user', 'content': 'Now list three ways to test that code.'}]
            second = await client.chat(session, follow, a.max_tokens, a.min_tokens)
            row = {'target': length, 'depth': round(depth, 2), 'found_code': found,
                   'first': {k: v for k, v in first.items() if k != 'text'},
                   'follow_up': {k: v for k, v in second.items() if k != 'text'}, 'answer_head': (first.get('text') or '')[:160]}
            if a.parallel > 1 and first.get('ttft_s') is not None and length <= a.parallel_max_length:
                convs = [build(text, chars, random.Random(rng.random()), f'P{length}-{i}') for i in range(a.parallel)]
                t0 = time.perf_counter()
                many = await asyncio.gather(*(client.chat(session, m, a.max_tokens, a.min_tokens) for m, _, _ in convs))
                wall = time.perf_counter() - t0
                ok = [m for m in many if not m.get('error')]
                row['parallel'] = {'n': a.parallel, 'ok': len(ok), 'wall_s': round(wall, 1),
                                   'found_code': sum(c.lower() in (m.get('text') or '').lower() for m, (_, c, _) in zip(many, convs)),
                                   'ttft_p50_s': sorted(m['ttft_s'] for m in ok if m.get('ttft_s'))[len(ok) // 2] if ok else None,
                                   'decode_tok_s_p50': sorted(m['decode_tok_s'] for m in ok if m.get('decode_tok_s'))[len(ok) // 2] if ok else None,
                                   'output_tok_s_total': round(sum(m.get('output_tokens', 0) for m in ok) / wall, 1),
                                   'errors': [m['error'][:200] for m in many if m.get('error')][:3]}
            out['lengths'].append(row)
            print('LEVEL_JSON ' + json.dumps(row), flush=True)
    with open(a.out, 'w') as f:
        json.dump(out, f, indent=1)


if __name__ == '__main__':
    p = argparse.ArgumentParser()
    p.add_argument('--url', required=True)
    p.add_argument('--model', required=True)
    p.add_argument('--token-env', default='VLLM_API_KEY')
    p.add_argument('--lengths', default='32768,131072,262144,524288,1000000')
    p.add_argument('--parallel', type=int, default=8)
    p.add_argument('--parallel-max-length', type=int, default=524288)
    p.add_argument('--max-tokens', type=int, default=400)
    p.add_argument('--min-tokens', type=int, default=300)
    p.add_argument('--seed', type=int, default=11)
    p.add_argument('--out', default='result.json')
    p.add_argument('--label', default='')
    p.add_argument('--corpus-json', default='')
    a = p.parse_args()
    if a.label:
        print('label', a.label, file=sys.stderr)
    asyncio.run(main(a))
