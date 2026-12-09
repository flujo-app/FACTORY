"""Compare two recorded passes word by word (records from nextword.py).

For each prompt, walk both answers while they agree. At every step both servers saw exactly the
same text, so their next-token distributions can be compared directly: KL divergence over the
tokens both top-20 lists share plus one bucket for everything else. Merging tokens into a bucket
can only shrink KL, so this is a lower bound of the full-vocabulary KL; it is the same yardstick
for every pair, which is what the comparison needs. Stops after the first step where the chosen
token differs (a "flip"); after that the two texts are no longer the same.

Usage: python nextword_compare.py <ref.json.gz>:<pass> <test.json.gz>:<pass> [name]
(fetch records with `modal volume get qwen4-bench-results kld/<label>.json.gz .`)
"""
import gzip
import json
import math
import statistics
import sys


def load(spec):
    path, name = spec.rsplit(':', 1)
    with gzip.open(path, 'rt', encoding='utf-8') as f:
        return json.load(f)['passes'][name]['answers']


def kl(p_top, q_top):
    common = p_top.keys() & q_top.keys()
    p = {t: math.exp(p_top[t]) for t in common}
    q = {t: math.exp(q_top[t]) for t in common}
    p_rest = max(1.0 - sum(p.values()), 1e-9)
    q_rest = max(1.0 - sum(q.values()), 1e-9)
    value = sum(p[t] * math.log(p[t] / q[t]) for t in common) + p_rest * math.log(p_rest / q_rest)
    return max(value, 0.0)


def compare(ref, test):
    kls, flips, firsts, identical, prompts = [], 0, [], 0, 0
    for x, y in zip(ref, test):
        if x.get('error') or y.get('error') or not x['steps'] or not y['steps']:
            continue
        prompts += 1
        same = True
        for t, ((tx, px), (ty, py)) in enumerate(zip(x['steps'], y['steps'])):
            kls.append(kl(px, py))
            if tx != ty:
                flips += 1
                firsts.append(t)
                same = False
                break
        if same and len(x['steps']) == len(y['steps']):
            identical += 1
    kls_sorted = sorted(kls)
    return {'prompts': prompts, 'steps_compared': len(kls),
            'identical_answers_pct': round(100 * identical / prompts, 1),
            'mean_kl': round(statistics.fmean(kls), 6),
            'p99_kl': round(kls_sorted[int(0.99 * (len(kls_sorted) - 1))], 5),
            'max_kl': round(kls_sorted[-1], 4),
            'flips_per_1000_steps': round(1000 * flips / len(kls), 2),
            'median_first_flip_step': statistics.median(firsts) if firsts else None}


if __name__ == '__main__':
    result = compare(load(sys.argv[1]), load(sys.argv[2]))
    print(json.dumps({'pair': sys.argv[3] if len(sys.argv) > 3 else f'{sys.argv[1]} vs {sys.argv[2]}', **result}))
