"""Replay corpus: the full requests of recorded agent conversations, rebuilt from the router's request log.

    python selfhost/bench/replay_corpus.py build --requests <requests.jsonl> --out <corpus.json.gz> [--api chat]
    python selfhost/bench/replay_corpus.py pack --in <corpus.json.gz | batch.json[.gz]> --out <file.b64>
    python selfhost/bench/replay_corpus.py stats <corpus.json.gz>

`build` reads the router's request log (`factory.router.request/1` lines: each request holds only the
messages that are new since the request it names as `base`), follows the `base` chains back to full
message lists and writes gzip JSON `factory.replay.corpus/1`:

    {"schema": "factory.replay.corpus/1", "source": "<file name>", "api": "chat", "stats": {...},
     "conversations": [{"id": "<taskId>", "group": "<taskId before its last '.'>",
                        "messages": [...final full list...], "params": {...params of the last request...},
                        "requests": [{"prefix": <messages sent>, "seq": <router seq>,
                                      "params": {...only when different from the conversation's...}}]}]}

Every request of a conversation is a prefix of the conversation's final list. A request that neither
extends nor is a prefix of its task's conversation starts a new one, named `<taskId>#2`, `#3`...
Requests of the task `warmup` (the harness's warm-up calls) are left out unless `--skip-task` says
otherwise. `group` lets the replay send several attempts of one task side by side.

`pack` turns a JSON or gzip JSON file into gzip+base64 text, the form in which files travel to the
GPU container (selfhost/bench/agents.py sends text files). `stats` prints a corpus summary.

Standard library only, Python 3.11+. The recorded messages are data: nothing here runs them.
"""
import argparse
import base64
import gzip
import hashlib
import io
import json
import pathlib
import sys

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import integrity  # noqa: E402

CORPUS_SCHEMA = 'factory.replay.corpus/1'
APIS = ('chat', 'responses', 'anthropic')
DEFAULT_SKIP = ('warmup',)


class InputError(ValueError):
    pass


def group_of(task_id):
    """The task part of a task id: the text before its last '.' (the whole id when it has none)."""
    return task_id.rsplit('.', 1)[0] if '.' in task_id else task_id


def _is_prefix(short, long):
    return len(short) <= len(long) and long[:len(short)] == short


class _Conversation:
    __slots__ = ('id', 'group', 'messages', 'requests')

    def __init__(self, conv_id, group):
        self.id, self.group, self.messages, self.requests = conv_id, group, [], []


def build(records, api='chat', skip_tasks=DEFAULT_SKIP, source=''):
    """The corpus dict from request log records (parsed JSON objects, or None for unreadable lines),
    in file order."""
    if api not in APIS:
        raise InputError(f'api must be one of {APIS}')
    stats = {'records': 0, 'used': 0, 'unreadable': 0, 'otherSchema': 0, 'otherApi': 0, 'skippedTask': 0,
             'noTask': 0, 'missingBase': 0, 'emptyRequest': 0, 'splits': 0}
    full, by_task, conversations = {}, {}, []
    segments = integrity.Segments()
    for rec in records:
        stats['records'] += 1
        if not isinstance(rec, dict):
            stats['unreadable'] += 1
            continue
        if rec.get('schema') != integrity.REQUEST_SCHEMA:
            stats['otherSchema'] += 1
            continue
        seq, messages, base = rec.get('seq'), rec.get('messages'), rec.get('base')
        if not isinstance(seq, int) or not isinstance(messages, list) or (base is not None and not isinstance(base, int)):
            stats['unreadable'] += 1
            continue
        segment, _ = segments.key(seq)
        if base is None:
            listed = list(messages)
        else:
            parent = full.get((segment, base))
            if parent is None:
                stats['missingBase'] += 1
                continue
            listed = parent + messages
        full[(segment, seq)] = listed
        if rec.get('api') != api:
            stats['otherApi'] += 1
            continue
        task = rec.get('taskId')
        if not isinstance(task, str) or not task:
            stats['noTask'] += 1
            continue
        if task in skip_tasks:
            stats['skippedTask'] += 1
            continue
        if not listed:
            stats['emptyRequest'] += 1
            continue
        params = {k: v for k, v in (rec.get('params') or {}).items() if k not in ('messages', 'input')} \
            if isinstance(rec.get('params'), dict) else {}
        conv = None
        for candidate in reversed(by_task.get(task, [])):
            if _is_prefix(candidate.messages, listed):
                candidate.messages = listed
                conv = candidate
                break
            if _is_prefix(listed, candidate.messages):
                conv = candidate
                break
        if conv is None:
            number = len(by_task.get(task, [])) + 1
            conv = _Conversation(task if number == 1 else f'{task}#{number}', group_of(task))
            conv.messages = listed
            by_task.setdefault(task, []).append(conv)
            conversations.append(conv)
            if number > 1:
                stats['splits'] += 1
        conv.requests.append({'prefix': len(listed), 'seq': seq, 'params': params})
        stats['used'] += 1
    out = []
    for conv in conversations:
        params = conv.requests[-1]['params']
        requests = []
        for request in conv.requests:
            item = {'prefix': request['prefix'], 'seq': request['seq']}
            if request['params'] != params:
                item['params'] = request['params']
            requests.append(item)
        out.append({'id': conv.id, 'group': conv.group, 'messages': conv.messages, 'params': params,
                    'requests': requests})
    stats['conversations'] = len(out)
    stats['groups'] = len({c['group'] for c in out})
    return {'schema': CORPUS_SCHEMA, 'source': source, 'api': api, 'stats': stats, 'conversations': out}


def validate(corpus):
    """Raise InputError unless `corpus` is a usable replay corpus; return a short summary."""
    if not isinstance(corpus, dict) or corpus.get('schema') != CORPUS_SCHEMA:
        raise InputError(f'not a {CORPUS_SCHEMA} document')
    conversations = corpus.get('conversations')
    if not isinstance(conversations, list) or not conversations:
        raise InputError('the corpus has no conversations')
    ids, requests, messages = set(), 0, 0
    for i, conv in enumerate(conversations):
        if not isinstance(conv, dict) or not isinstance(conv.get('id'), str) or not conv['id']:
            raise InputError(f'conversation {i} has no id')
        if conv['id'] in ids:
            raise InputError(f'conversation id {conv["id"]!r} appears twice')
        ids.add(conv['id'])
        if not isinstance(conv.get('messages'), list) or not conv['messages']:
            raise InputError(f'conversation {conv["id"]!r} has no messages')
        if not isinstance(conv.get('params', {}), dict) or not isinstance(conv.get('requests'), list) or not conv['requests']:
            raise InputError(f'conversation {conv["id"]!r} has no requests')
        for r in conv['requests']:
            prefix = r.get('prefix') if isinstance(r, dict) else None
            if not isinstance(prefix, int) or isinstance(prefix, bool) or not 1 <= prefix <= len(conv['messages']):
                raise InputError(f'conversation {conv["id"]!r} has a request whose prefix is not within its messages')
            if 'params' in r and not isinstance(r['params'], dict):
                raise InputError(f'conversation {conv["id"]!r} has a request whose params are not an object')
        requests += len(conv['requests'])
        messages += len(conv['messages'])
    return {'conversations': len(conversations), 'groups': len({c.get('group') or c['id'] for c in conversations}),
            'requests': requests, 'messages': messages, 'api': corpus.get('api', 'chat'), 'source': corpus.get('source')}


def write_gzip_json(obj, path):
    raw = json.dumps(obj, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    buffer = io.BytesIO()
    with gzip.GzipFile(filename='', mode='wb', fileobj=buffer, mtime=0) as f:
        f.write(raw)
    pathlib.Path(path).write_bytes(buffer.getvalue())
    return len(raw)


def read_json_any(data):
    """JSON from bytes that are JSON, gzip JSON, or gzip+base64 text."""
    data = data.lstrip()
    if data[:2] == b'\x1f\x8b':
        data = gzip.decompress(data)
    elif data[:1] not in (b'{', b'['):
        try:
            data = gzip.decompress(base64.b64decode(b''.join(data.split()), validate=True))
        except (ValueError, OSError, EOFError) as error:
            raise InputError(f'neither JSON, gzip JSON nor gzip+base64 text ({type(error).__name__})') from None
    try:
        return json.loads(data.decode('utf-8'))
    except (ValueError, UnicodeDecodeError) as error:
        raise InputError(f'not valid JSON ({type(error).__name__})') from None


def pack(data):
    """gzip+base64 text (ASCII bytes) of JSON, gzip JSON or already packed bytes; checks it is JSON."""
    obj = read_json_any(data)
    raw = json.dumps(obj, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
    buffer = io.BytesIO()
    with gzip.GzipFile(filename='', mode='wb', fileobj=buffer, mtime=0) as f:
        f.write(raw)
    return base64.b64encode(buffer.getvalue()) + b'\n', obj


def describe(obj):
    if isinstance(obj, dict) and obj.get('schema') == CORPUS_SCHEMA:
        return {'kind': 'corpus', **validate(obj)}
    if isinstance(obj, list):
        return {'kind': 'list', 'items': len(obj)}
    return {'kind': type(obj).__name__}


def main(argv=None):
    p = argparse.ArgumentParser(description='Replay corpus from the router request log (' + CORPUS_SCHEMA + ').')
    sub = p.add_subparsers(dest='command', required=True)
    b = sub.add_parser('build', help='rebuild full requests from a router request log')
    b.add_argument('--requests', required=True)
    b.add_argument('--out', required=True)
    b.add_argument('--api', default='chat', choices=APIS)
    b.add_argument('--skip-task', action='append', default=None,
                   help='task ids to leave out (repeatable; default: warmup; give "" to keep all)')
    k = sub.add_parser('pack', help='gzip+base64 text of a JSON file, for the GPU container')
    k.add_argument('--in', dest='source', required=True)
    k.add_argument('--out', required=True)
    s = sub.add_parser('stats', help='summary of a corpus')
    s.add_argument('file')
    a = p.parse_args(argv)
    try:
        if a.command == 'build':
            source = pathlib.Path(a.requests)
            if not source.is_file():
                raise InputError(f'no such file: {source.name}')
            skip = DEFAULT_SKIP if a.skip_task is None else tuple(t for t in a.skip_task if t)
            corpus = build((rec for _, rec in integrity.read_jsonl(source)), api=a.api, skip_tasks=skip,
                           source=source.name)
            if not corpus['conversations']:
                raise InputError('no conversation for api ' + a.api + ' in ' + source.name + ': ' + json.dumps(corpus['stats']))
            size = write_gzip_json(corpus, a.out)
            print(json.dumps({'schema': CORPUS_SCHEMA, 'out': a.out, 'jsonBytes': size,
                              'gzipBytes': pathlib.Path(a.out).stat().st_size, **corpus['stats']}))
        elif a.command == 'pack':
            source = pathlib.Path(a.source)
            if not source.is_file():
                raise InputError(f'no such file: {source.name}')
            text, obj = pack(source.read_bytes())
            pathlib.Path(a.out).write_bytes(text)
            print(json.dumps({'out': a.out, 'chars': len(text), 'sha256': hashlib.sha256(text).hexdigest(), **describe(obj)}))
        else:
            source = pathlib.Path(a.file)
            if not source.is_file():
                raise InputError(f'no such file: {source.name}')
            print(json.dumps(describe(read_json_any(source.read_bytes()))))
    except InputError as error:
        print(json.dumps({'error': str(error)}), file=sys.stderr)
        return 2
    return 0


if __name__ == '__main__':
    sys.exit(main())
