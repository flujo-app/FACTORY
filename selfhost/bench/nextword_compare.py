"""Compare two recorded passes word by word (records from nextword.py).

For each prompt, walk both answers while they agree. At every step both servers saw exactly the
same text, so their next-token distributions can be compared directly: KL divergence over the
tokens both top-20 lists share plus one bucket for everything else. Merging tokens into a bucket
can only shrink KL, so this is a lower bound of the full-vocabulary KL (log-probabilities are
stored to 5 decimals, which adds a little noise to very sure steps). Stops after the first step
where the chosen token differs (a "flip"); after that the two texts are no longer the same.

Read mean_kl together with flips_per_1000_steps: each prompt counts only up to its first flip, so
a pair that flips early is averaged over more opening words and fewer whole answers.
median_first_flip_step is the median among the prompts that flipped (prompts_flipped of them).

Usage: python nextword_compare.py <ref.json.gz>:<pass> <test.json.gz>:<pass> [name]
(fetch records with `modal volume get qwen4-bench-results kld/<label>.json.gz .`)
Refuses records that answered different prompts or with a different token limit.
"""
import gzip
import json
import math
import statistics
import sys


def load_record(spec):
    """(what the record says about itself, the answers of one pass) for `path:pass`."""
    path, name = spec.rsplit(':', 1)
    with gzip.open(path, 'rt', encoding='utf-8') as f:
        record = json.load(f)
    about = {k: v for k, v in record.items() if k != 'passes'}
    return about, record['passes'][name]['answers']


def load(spec):
    return load_record(spec)[1]


# The records of 2026-12-09 predate the fingerprint; they all answered these prompts
# (nextword_corpus.py on FACTORY 5cbb17e, Windows checkout).
FIRST_CORPUS = '44b848eee140b41668d9cfdfd161f0123702da5ccddf6fa67a5e184221f86aa1'


def mismatch(ref_about, test_about):
    """Why two records cannot be compared, or '' when they can."""
    for key in ('n', 'max_tokens'):
        if ref_about.get(key) != test_about.get(key):
            return f'{key} differs: {ref_about.get(key)} vs {test_about.get(key)}'
    a = ref_about.get('corpus_sha256') or FIRST_CORPUS
    b = test_about.get('corpus_sha256') or FIRST_CORPUS
    if a != b:
        return 'the records answered different prompts (corpus fingerprints differ)'
    return ''


def kl(p_top, q_top):
    common = p_top.keys() & q_top.keys()
    p = {t: math.exp(p_top[t]) for t in common}
    q = {t: math.exp(q_top[t]) for t in common}
    p_rest = max(1.0 - sum(p.values()), 1e-9)
    q_rest = max(1.0 - sum(q.values()), 1e-9)
    value = sum(p[t] * math.log(p[t] / q[t]) for t in common) + p_rest * math.log(p_rest / q_rest)
    return max(value, 0.0)


def compare(ref, test):
    kls, flips, firsts, identical, prompts, skipped, shorter = [], 0, [], 0, 0, 0, 0
    for x, y in zip(ref, test):
        if x.get('error') or y.get('error') or not x['steps'] or not y['steps']:
            skipped += 1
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
        if same:
            if len(x['steps']) == len(y['steps']):
                identical += 1
            else:
                shorter += 1
    result = {'prompts': prompts, 'skipped_errors': skipped, 'steps_compared': len(kls)}
    if not kls:
        return {**result, 'error': 'nothing to compare: every answer failed or was empty on one side'}
    kls_sorted = sorted(kls)
    return {**result,
            'identical_answers_pct': round(100 * identical / prompts, 1),
            'same_words_different_length': shorter,
            'mean_kl': round(statistics.fmean(kls), 6),
            'p99_kl': round(kls_sorted[int(0.99 * (len(kls_sorted) - 1))], 5),
            'max_kl': round(kls_sorted[-1], 4),
            'flips_per_1000_steps': round(1000 * flips / len(kls), 2),
            'prompts_flipped': flips,
            'median_first_flip_step': statistics.median(firsts) if firsts else None}


if __name__ == '__main__':
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    (ref_about, ref), (test_about, test) = load_record(sys.argv[1]), load_record(sys.argv[2])
    why = mismatch(ref_about, test_about)
    if why:
        sys.exit(f'cannot compare: {why}')
    result = compare(ref, test)
    print(json.dumps({'pair': sys.argv[3] if len(sys.argv) > 3 else f'{sys.argv[1]} vs {sys.argv[2]}', **result}))
    sys.exit(1 if 'error' in result else 0)
