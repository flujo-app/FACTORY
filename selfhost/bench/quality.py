"""A small fixed answer check, so a faster setting cannot hide worse answers.

24 questions with one right answer (arithmetic, facts, finding a value in a long text, short
Python), asked without thinking (direct answer) and with thinking, each three times, greedy.
The answer counts if the expected text appears after the reasoning (`</think>`), ignoring case
and spaces. Prints one JSON line: passes per mode, and the failing cases with what came back.
"""
import argparse
import asyncio
import json
import random
import re

import aiohttp

CODES = {f'K{i:02d}': f'{random.Random(i).randrange(10_000, 99_999)}' for i in range(1, 61)}
TABLE = '\n'.join(f'{k} = {v}' for k, v in CODES.items())
FILLER = ' '.join(['The committee reviewed the quarterly logistics report and noted steady progress on all routes.'] * 120)
CASES = [
    ('mul', 'What is 347 * 29?', ['10063']),
    ('add', 'What is 1234 + 5678?', ['6912']),
    ('pow', 'What is 2 to the power of 20?', ['1048576']),
    ('mul2', 'What is 17 * 23?', ['391']),
    ('sqrt', 'What is the square root of 1764?', ['42']),
    ('sub', 'What is 999 - 457?', ['542']),
    ('gauss', 'What is the sum of all integers from 1 to 100?', ['5050']),
    ('pct', 'What is 15% of 240?', ['36']),
    ('speed', 'A train travels at 60 km/h for 2.5 hours. How many kilometres does it travel?', ['150']),
    ('fact', 'What is 7 factorial?', ['5040']),
    ('gcd', 'What is the greatest common divisor of 84 and 126?', ['42']),
    ('prime', 'What is the smallest prime number greater than 89?', ['97']),
    ('capital', 'What is the capital city of Australia?', ['canberra']),
    ('gold', 'What is the chemical symbol for gold?', ['au']),
    ('reverse', 'Write the word "stressed" backwards.', ['desserts']),
    ('rcount', 'How many times does the letter r appear in the word "strawberry"?', ['3', 'three']),
    ('needle', f'{FILLER} The secret code is MAPLE-7731. {FILLER}\n\nWhat is the secret code?', ['maple-7731']),
    ('table', f'{TABLE}\n\nWhat is the value of K37?', [CODES['K37']]),
    ('py1', 'What does this Python code print? print(sorted([3, 1, 2])[::-1])', ['[3,2,1]']),
    ('py2', 'What does this Python code print? print(len(set("mississippi")))', ['4']),
    ('hex', 'What is 255 written in hexadecimal?', ['ff']),
    ('leap', 'How many days does February have in a leap year?', ['29']),
    ('bin', 'What is the binary number 1011 in decimal?', ['11']),
    ('alg', 'Solve for x: x + 3 = 10.', ['7']),
]
SUFFIX = ' Give the final answer only, as briefly as possible.'


def norm(text):
    # Spaces, markdown and commas do not count: "1,048,576" is 1048576 (both sides are normalised).
    return re.sub(r'[\s*`,]+', '', text.split('</think>')[-1]).lower()


async def ask(session, base, model, prompt, thinking, max_tokens):
    # `</think>` is a special token: keep it in the text so the answer can be told from the reasoning.
    body = {'model': model, 'messages': [{'role': 'user', 'content': prompt + SUFFIX}], 'temperature': 0,
            'max_tokens': max_tokens, 'chat_template_kwargs': {'enable_thinking': thinking},
            'skip_special_tokens': False}
    async with session.post(f'{base}/v1/chat/completions', json=body) as r:
        data = await r.json()
    if 'choices' not in data:
        return f'ERROR {json.dumps(data)[:200]}', 0
    choice = data['choices'][0]
    msg = choice['message']
    tokens = (data.get('usage') or {}).get('completion_tokens', 0)
    text = (msg.get('content') or '').replace('<|im_end|>', '').replace('<|endoftext|>', '')
    if thinking and (msg.get('reasoning_content') or msg.get('reasoning')):
        text = '</think>' + text  # the server already split the reasoning off
    if thinking and '</think>' not in text:
        return f'UNFINISHED ({choice.get("finish_reason")}, {tokens} tokens): {text[-120:]}', tokens
    return text, tokens


async def main(a):
    out = {'modes': {}}
    async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=900)) as session:
        for mode, thinking, max_tokens in (('direct', False, 128), ('thinking', True, 6000)):
            jobs = [(name, expect, rep) for name, _, expect in CASES for rep in range(a.repeats)]
            answers = await asyncio.gather(*(ask(session, a.base, a.model, prompt, thinking, max_tokens)
                                             for name, prompt, _ in CASES for _ in range(a.repeats)))
            fails = []
            for (name, expect, rep), (text, _) in zip(jobs, answers):
                if not any(norm(e) in norm(text) for e in expect):
                    fails.append({'case': name, 'rep': rep, 'got': text.split('</think>')[-1].strip()[-160:]})
            out['modes'][mode] = {'pass': len(jobs) - len(fails), 'of': len(jobs), 'fails': fails,
                                  'mean_tokens': round(sum(t for _, t in answers) / len(answers), 1)}
    print(json.dumps(out))


if __name__ == '__main__':
    p = argparse.ArgumentParser()
    p.add_argument('--base', required=True)
    p.add_argument('--model', required=True)
    p.add_argument('--repeats', type=int, default=3)
    asyncio.run(main(p.parse_args()))
