"""Record what the model would have said next, word by word, for a fixed set of prompts.

    python selfhost/bench/nextword_corpus.py . corpus.json
    python selfhost/bench/agents.py --name nw-fp8 --setting agents-base --corpus-json corpus.json
        --script selfhost/bench/nextword.py [--weights bf16 | community/<name>]
    python selfhost/bench/nextword_compare.py nw-bf16.json.gz:A nw-fp8.json.gz:A

Runs inside the GPU container against the local vLLM (started by selfhost/bench/agents.py).
Every prompt is answered greedily (temperature 0, thinking off) with the 20 most likely next
tokens and their log-probabilities at every step. Two passes: pass A sends everything at once in
corpus order, pass B in a shuffled order with fewer at once, so the batches differ. A vs B in the
same setting is the everyday noise of a busy server; comparing settings is done by nextword_compare.py.

The full record goes to /results/kld/<label>.json.gz (the results volume); result.json keeps a summary.
"""
import argparse
import asyncio
import gzip
import json
import pathlib
import random
import time

import aiohttp


async def ask(session, url, model, i, prompt, max_tokens):
    body = {'model': model, 'messages': [{'role': 'user', 'content': prompt}], 'max_tokens': max_tokens,
            'temperature': 0.0, 'logprobs': True, 'top_logprobs': 20, 'return_tokens_as_token_ids': True,
            'chat_template_kwargs': {'enable_thinking': False}, 'repetition_penalty': 1.0}
    last = None
    for _ in range(3):
        try:
            async with session.post(f'{url}/v1/chat/completions', json=body) as r:
                data = await r.json()
            choice = data['choices'][0]
            steps = [[s['token'], {t['token']: round(t['logprob'], 5) for t in s['top_logprobs']}]
                     for s in choice['logprobs']['content']]
            return {'i': i, 'steps': steps, 'finish': choice.get('finish_reason')}
        except Exception as error:  # noqa: BLE001 - retry, then record the failure
            last = repr(error)[:300]
            await asyncio.sleep(2)
    return {'i': i, 'steps': [], 'error': last}


async def run_pass(url, model, prompts, order, concurrency, max_tokens):
    began = time.monotonic()
    conn = aiohttp.TCPConnector(limit=concurrency)
    async with aiohttp.ClientSession(connector=conn, timeout=aiohttp.ClientTimeout(total=1800)) as session:
        tasks = [asyncio.create_task(ask(session, url, model, i, prompts[i], max_tokens)) for i in order]
        answers = await asyncio.gather(*tasks)
    return {'seconds': round(time.monotonic() - began, 1), 'concurrency': concurrency,
            'answers': sorted(answers, key=lambda a: a['i'])}


async def main():
    p = argparse.ArgumentParser()
    p.add_argument('--url', required=True)
    p.add_argument('--model', required=True)
    p.add_argument('--label', required=True)
    p.add_argument('--corpus-json', required=True)
    p.add_argument('--out', default='result.json')
    p.add_argument('--max-tokens', type=int, default=320)
    a = p.parse_args()
    prompts = json.loads(pathlib.Path(a.corpus_json).read_text(encoding='utf-8'))['prompts']
    shuffled = list(range(len(prompts)))
    random.Random(7).shuffle(shuffled)
    record = {'label': a.label, 'n': len(prompts), 'max_tokens': a.max_tokens, 'passes': {}}
    for name, order, concurrency in (('A', list(range(len(prompts))), len(prompts)), ('B', shuffled, 48)):
        record['passes'][name] = await run_pass(a.url, a.model, prompts, order, concurrency, a.max_tokens)
        done = record['passes'][name]
        print('LEVEL_JSON ' + json.dumps({'pass': name, 'seconds': done['seconds'],
                                          'errors': sum(1 for x in done['answers'] if x.get('error')),
                                          'tokens': sum(len(x['steps']) for x in done['answers'])}), flush=True)
    target = pathlib.Path('/results/kld')
    target.mkdir(parents=True, exist_ok=True)
    with gzip.open(target / f'{a.label}.json.gz', 'wt', encoding='utf-8') as f:
        json.dump(record, f)
    same = sum(1 for x, y in zip(record['passes']['A']['answers'], record['passes']['B']['answers'])
               if [s[0] for s in x['steps']] == [s[0] for s in y['steps']])
    summary = {'label': a.label, 'n': len(prompts), 'identical_A_B': same, 'file': f'kld/{a.label}.json.gz',
               'seconds': {k: v['seconds'] for k, v in record['passes'].items()}}
    pathlib.Path(a.out).write_text(json.dumps(summary))
    print('LEVEL_JSON ' + json.dumps(summary), flush=True)


if __name__ == '__main__':
    asyncio.run(main())
