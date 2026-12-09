"""Build 256 fixed prompts from this repository's own tracked code and docs (no downloads).

Coding-agent shaped work: explain a file, find a bug, write tests, continue a document.
Usage: python nextword_corpus.py <repo root> <out corpus.json>
The prompts change with the tracked files and their contents (line endings do not matter: files
are read with newlines normalised). The 2026-12-09 records used FACTORY at commit 5cbb17e; to
rebuild exactly those prompts on any system:
    git worktree add --detach <dir> 5cbb17e && python nextword_corpus.py <dir> corpus.json
and check the fingerprint nextword_compare.FIRST_CORPUS.
"""
import json
import pathlib
import random
import subprocess
import sys

TASKS = {
    'code': ['Explain what this code does in a few sentences:\n\n```\n{x}\n```',
             'Find one possible bug or weak spot in this code and suggest a fix:\n\n```\n{x}\n```',
             'Write unit tests for the main function in this code:\n\n```\n{x}\n```'],
    'doc': ['Summarise this text in five bullet points:\n\n{x}',
            'Continue this document with the next section, in the same style:\n\n{x}'],
}


def main(root, out):
    files = subprocess.run(['git', 'ls-files'], cwd=root, capture_output=True, text=True, check=True).stdout.split()
    pick = [f for f in files if f.endswith(('.ts', '.js', '.mjs', '.py', '.md'))
            and 'AGENTS' not in f and not f.startswith(('evidence/', 'node_modules/'))]
    rng = random.Random(42)
    rng.shuffle(pick)
    prompts = []
    for name in pick:
        text = (pathlib.Path(root) / name).read_text(encoding='utf-8', errors='ignore')
        if len(text) < 1500:
            continue
        start = rng.randrange(0, max(1, len(text) - 6000))
        chunk = text[start:start + rng.randrange(1500, 6000)]
        kind = 'doc' if name.endswith('.md') else 'code'
        prompts.append(rng.choice(TASKS[kind]).format(x=chunk))
        if len(prompts) == 256:
            break
    pathlib.Path(out).write_text(json.dumps({'prompts': prompts}), encoding='utf-8')
    print(len(prompts), 'prompts,', sum(map(len, prompts)), 'characters')


if __name__ == '__main__':
    main(sys.argv[1], sys.argv[2])
