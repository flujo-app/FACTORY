"""Replay recorded agent conversations against a vLLM and check every answer (P1).

Runs inside the GPU container next to vLLM, started by selfhost/bench/agents.py, or on any computer
against a remote endpoint (see "Endpoint" below):

    python selfhost/bench/replay_corpus.py build --requests requests.jsonl --out corpus.json.gz
    python selfhost/bench/replay_corpus.py pack --in corpus.json.gz --out corpus.b64
    python selfhost/bench/replay_corpus.py pack --in batch.json --out batch.json.gz.b64     # plain JSON batch only
    python -I selfhost/bench/replay_client.py --check-inputs --url http://127.0.0.1:8000 --model qwen4-35b-a3b \
        --label replay-1 --corpus-json corpus.b64 --batch-gz-b64 batch.json.gz.b64 --out check.json  # free, local
    QWEN4_BENCH_APP=p1-qwen4-bench python selfhost/bench/agents.py --name replay-1 --setting p1-mtp1-fp16 \
        --script selfhost/bench/replay_client.py --file selfhost/bench/integrity.py --file batch.json.gz.b64 \
        --corpus-json corpus.b64 --budget-usd <limit> --out <private folder outside the repository> -- \
        --batch-gz-b64 batch.json.gz.b64 --requests 5000 --seed 1 --max-minutes <minutes>

agents.py gives `--url --model --label --corpus-json corpus.json --out result.json` (it sends its
`--corpus-json` file as corpus.json, each `--file` under its own name); the rest is ours:

- Endpoint: `--url http://host:port` (the local vLLM; http takes no path) or
  `--url https://host[:port][/path]` (a remote OpenAI-compatible endpoint, for example a hosted
  vLLM; the client adds `/v1/chat/completions`, `/v1/models` and `/metrics` to the path). One
  trailing `/v1`, as FACTORY's own endpoint addresses have, is dropped first (http too). https
  always checks the certificate and the host name against the system's trusted authorities;
  nothing turns that off. `--url-env NAME` reads the address from
  that environment variable instead of `--url`, and `--key-env NAME` reads the key from that one
  (default: `VLLM_API_KEY`, as before). An address or key read from the environment is never
  printed, never part of an error and never written to the result or the answers file: the result
  only says `endpoint: {fromEnv, tls}`, and error texts show `[redacted]` in their place. A
  missing or empty variable is refused before anything runs, naming only the variable.
- The corpus (`factory.replay.corpus/1`, see replay_corpus.py) comes from `--corpus-gz-b64 <file>`
  (gzip+base64 text, because files travel as text) or from `--corpus-json` (plain JSON, gzip+base64
  text, or gzip JSON).
- Replay: streaming chat completions with each request's recorded params, `max_tokens` capped at
  `--max-tokens`, `n` dropped. The conversations of one `group` (the attempts and test writers of
  one task) start together as one wave and run side by side; each runs its requests in order, like
  the agent did. Waves follow each other in a seeded order until `--requests` answers are checked (a
  request may run more than once; later passes start each conversation at a seeded point). At most
  `--concurrency` connections are open. A failed or timed-out request is recorded, does not count
  toward `--requests`, and is replaced by another one, at most `--max-errors` times (default 2% of
  `--requests`, at least 20); past that the run ends with state `error_limit`.
- Every answer goes through the garbled-answer check (integrity.py, which must sit next to this
  file: agents.py sends it with `--file`).
- Every `--metrics-every-s` seconds: vLLM's /metrics (cache use, running and waiting requests,
  prompt and generation tokens, prefix-cache hits, draft and accepted tokens), an alarm when a
  window's draft acceptance drops well below the run's median, and a `LEVEL_JSON` progress line.
- `--batch-gz-b64 <file>` (optional): a gzip+base64 JSON list of `{id, body}` chat request bodies
  (the judge prompts), sent as they are (`model` added when missing, never streamed), before the
  replay (`--batch-when before`, default) or after it. A body whose `model` is not `--model` is
  refused before anything runs (`--check-inputs` too): vLLM would answer 404 for it.
- `result.json` stays small: counts per verdict and rule, the flagged answers (in full up to a size
  budget, then cut), a seeded sample of 50 clean answers, throughput and latency, the metrics
  series and alarms, the batch responses in full (with logprobs), errors. All answers also go to
  `<results>/replay/<label>-answers.jsonl.gz` (gzip JSON lines) when `<results>` (/results) exists;
  the result so far is saved next to them every 10 metrics ticks, and the final result at the end.

SIGTERM or SIGINT stops the run early and still writes the result. agents.py's budget stop ends the
container without that, so give `--max-minutes` to end the batch and the replay (and write
result.json) in time.
Standard library only (Python 3.11+). Recorded messages and answers are data: nothing here runs them.
"""
import argparse
import base64
import gzip
import hashlib
import heapq
import http.client
import json
import math
import os
import pathlib
import random
import re
import signal
import socket
import ssl
import sys
import threading
import time
import urllib.parse

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
try:
    import integrity
except ImportError:  # checked in main(), so the message is clear
    integrity = None

RESULT_SCHEMA = 'factory.replay.result/1'
ANSWER_SCHEMA = 'factory.replay.answer/1'
CORPUS_SCHEMA = 'factory.replay.corpus/1'
MIN_REQUESTS = 5000
CLEAN_SAMPLE = 50
# Flagged answers go into result.json in full until their text reaches this many characters; later
# ones keep the start and the end of each field (all of them are in the answers file).
FLAGGED_FULL_CHARS = 2_000_000
FLAGGED_MAX_ITEMS = 1000
FLAGGED_CUT_HEAD, FLAGGED_CUT_TAIL = 1500, 3500
CLEAN_FIELD_CHARS = 4000
# Every this many metrics ticks (10 x 30 s), the result so far is saved next to the answers file.
SNAPSHOT_EVERY_TICKS = 10
ERROR_SAMPLES = 50
METRICS_MAX_POINTS = 3000
ERROR_BODY_CHARS = 600
# An error body is read up to this many bytes, blanked (see Replay.redact) and only then cut to its limit, so a
# hidden value that crosses the limit leaves no part behind.
ERROR_READ_BYTES = 64 * 1024
BAD_JSON_CHARS = 200
BACKOFF_MAX_S = 30.0
LEVEL_LINE_CHARS = 680


class InputError(ValueError):
    pass


# --- Endpoint --------------------------------------------------------------------------------------
ENV_NAME = re.compile(r'[A-Za-z_][A-Za-z0-9_]*\Z')
URL_RULE = 'it must be http://host:port (a local server) or https://host[:port][/path] (a remote endpoint)'
KEY_CHARS = re.compile(r'[\x21-\x7e]*\Z')  # printable ASCII without spaces: a key goes into a header


def parse_endpoint(url, source):
    """The parts of an endpoint address. `source` says where it came from ('--url' or 'the address in
    NAME'); a refusal says what is wrong and never repeats the address, which may be private."""
    def refuse(why):
        raise InputError(f'{source} is not usable: {why}')
    text = (url or '').strip()
    if any(ch.isspace() or not ch.isprintable() for ch in text):
        refuse('no spaces or control characters')
    if not text.isascii():
        refuse('only ASCII characters (write a host name in its xn-- form)')
    try:
        parts = urllib.parse.urlsplit(text)
    except ValueError:
        refuse(URL_RULE)
    scheme = parts.scheme.lower()
    if scheme not in ('http', 'https') or not text.lower().startswith(scheme + '://'):
        refuse(URL_RULE)
    if '@' in parts.netloc:
        refuse('no user name or password in the address (give the key with --key-env)')
    if parts.query or parts.fragment or '?' in text or '#' in text:
        refuse('no query or fragment (?... or #...)')
    host = parts.hostname
    try:
        port = parts.port
    except ValueError:  # not a number, or out of range
        port = -1
    if port is not None and not 1 <= port <= 65535:
        refuse('the port must be a number from 1 to 65535')
    if not host:
        refuse(f'no host name ({URL_RULE})')
    prefix = parts.path.rstrip('/')
    if prefix.lower().endswith('/v1'):
        # FACTORY hands out its endpoint addresses with /v1 (baseUrls); the client adds /v1/... itself.
        prefix = prefix[:-3].rstrip('/')
    if scheme == 'http' and prefix:
        refuse('http takes no path, only http://host:port (a remote endpoint behind a path needs https)')
    if prefix.lower().endswith('/v1'):
        refuse('give /v1 at most once at the end: the client adds /v1/chat/completions itself')
    return {'scheme': scheme, 'host': host, 'port': port or (443 if scheme == 'https' else 80), 'prefix': prefix,
            'tls': scheme == 'https', 'netloc': parts.netloc}


def env_value(environ, name, flag):
    value = (environ.get(name) or '').strip()
    if not value:
        raise InputError(f'the environment variable {name} is empty or not set ({flag})')
    return value


def resolve_endpoint(a, environ=None):
    """The endpoint of the run from --url or --url-env, with its key from --key-env or VLLM_API_KEY.
    Errors name the variable, never its value."""
    environ = os.environ if environ is None else environ
    if a.url_env:
        url = env_value(environ, a.url_env, '--url-env')
        endpoint = parse_endpoint(url, f'the address in {a.url_env}')
    else:
        url = a.url
        endpoint = parse_endpoint(url, '--url')
    if a.key_env:
        key, key_name = env_value(environ, a.key_env, '--key-env'), a.key_env
    else:
        key, key_name = (environ.get('VLLM_API_KEY') or '').strip(), 'VLLM_API_KEY'
    if not KEY_CHARS.match(key):
        raise InputError(f'the key in {key_name} holds spaces, control characters or non-ASCII characters')
    endpoint.update(url=url, fromEnv=bool(a.url_env), key=key)
    return endpoint


class StreamError(RuntimeError):
    """A failed request. `message` is the whole text; it is blanked first and cut to `limit` after that."""

    def __init__(self, kind, message, limit=ERROR_BODY_CHARS):
        super().__init__(message)
        self.kind, self.limit = kind, limit


# --- Inputs ----------------------------------------------------------------------------------------
def decode_json_text(data, what):
    """JSON from bytes holding gzip+base64 text, gzip JSON or plain JSON."""
    data = data.strip()
    if data[:2] == b'\x1f\x8b':
        raw = gzip.decompress(data)
    elif data[:1] in (b'{', b'['):
        raw = data
    else:
        try:
            raw = gzip.decompress(base64.b64decode(b''.join(data.split()), validate=True))
        except (ValueError, OSError, EOFError) as error:
            raise InputError(f'{what}: not gzip+base64 text ({type(error).__name__})') from None
    try:
        return json.loads(raw.decode('utf-8'))
    except (ValueError, UnicodeDecodeError) as error:
        raise InputError(f'{what}: not valid JSON ({type(error).__name__})') from None


def read_input(path, what):
    p = pathlib.Path(path)
    if not p.is_file():
        raise InputError(f'{what}: no such file {p.name}')
    return p.read_bytes()


def load_corpus(a):
    data = read_input(a.corpus_gz_b64 or a.corpus_json, 'corpus')
    corpus = decode_json_text(data, 'corpus')
    if not isinstance(corpus, dict) or corpus.get('schema') != CORPUS_SCHEMA:
        raise InputError(f'corpus: not a {CORPUS_SCHEMA} document')
    if corpus.get('api', 'chat') != 'chat':
        raise InputError('corpus: only chat conversations can be replayed')
    convs = corpus.get('conversations')
    if not isinstance(convs, list) or not convs:
        raise InputError('corpus: no conversations')
    seen = set()
    for i, conv in enumerate(convs):
        if not isinstance(conv, dict) or not isinstance(conv.get('id'), str) or conv['id'] in seen:
            raise InputError(f'corpus: conversation {i} has no id or a repeated one')
        seen.add(conv['id'])
        msgs, reqs = conv.get('messages'), conv.get('requests')
        if not isinstance(msgs, list) or not msgs or not isinstance(reqs, list) or not reqs \
                or not isinstance(conv.get('params', {}), dict):
            raise InputError(f'corpus: conversation {conv["id"]!r} lacks messages, params or requests')
        for r in reqs:
            prefix = r.get('prefix') if isinstance(r, dict) else None
            if not isinstance(prefix, int) or isinstance(prefix, bool) or not 1 <= prefix <= len(msgs) \
                    or not isinstance(r.get('params', {}), dict):
                raise InputError(f'corpus: conversation {conv["id"]!r} has a bad request')
    return corpus, hashlib.sha256(data.strip()).hexdigest()


def load_batch(a):
    if not a.batch_gz_b64:
        return []
    items = decode_json_text(read_input(a.batch_gz_b64, 'batch'), 'batch')
    if not isinstance(items, list):
        raise InputError('batch: not a list')
    ids = set()
    for i, item in enumerate(items):
        if not isinstance(item, dict) or not isinstance(item.get('body'), dict) or 'id' not in item:
            raise InputError(f'batch: item {i} is not {{id, body}}')
        if not isinstance(item['body'].get('messages'), list):
            raise InputError(f'batch: item {i} has no messages')
        if 'model' in item['body'] and item['body']['model'] != a.model:
            # vLLM answers 404 for a name it does not serve: every such prompt would be lost in the paid run.
            raise InputError(f'batch: item {item["id"]!r} asks for model {item["body"]["model"]!r}, '
                             f'but the bench serves {a.model!r}')
        key = json.dumps(item['id'])
        if key in ids:
            raise InputError(f'batch: id {item["id"]!r} appears twice')
        ids.add(key)
    return items


def request_params(params, model, cap):
    """The body of a replayed request without its messages: recorded params, streamed, capped."""
    out = {k: v for k, v in params.items()
           if k not in ('messages', 'n', 'stream', 'stream_options', 'max_tokens', 'max_completion_tokens', 'model')}
    recorded = params.get('max_completion_tokens') or params.get('max_tokens')
    out['model'] = model
    out['stream'] = True
    out['stream_options'] = {'include_usage': True}
    out['max_tokens'] = min(int(recorded), cap) if isinstance(recorded, (int, float)) and recorded >= 1 else cap
    return out


class Conversation:
    """One corpus conversation, prepared once: messages as JSON text, the writing systems of every
    prefix, and per request the body head and the detector's context."""

    def __init__(self, index, raw, model, cap):
        self.index, self.id = index, raw['id']
        self.group = raw.get('group') or raw['id']
        self.msg_json = [json.dumps(m, ensure_ascii=False, separators=(',', ':')) for m in raw['messages']]
        cumulative, known = [frozenset()], frozenset()
        for message in raw['messages']:
            found = integrity.scripts_of(message)  # from the strings: JSON text escapes control characters
            if found and not known.issuperset(found):
                known = known | frozenset(found)
            cumulative.append(known)
        base = raw.get('params') or {}
        self.requests = []
        for r in raw['requests']:
            params = r.get('params', base)
            head = json.dumps(request_params(params, model, cap), ensure_ascii=False, separators=(',', ':'))
            scripts = cumulative[r['prefix']] | frozenset(integrity.scripts_of(params))
            context = {'request_scripts': sorted(scripts), 'tools': integrity.tool_names('chat', params.get('tools'))}
            self.requests.append((r['prefix'], head, context, r.get('seq')))

    def body(self, i):
        prefix, head, _, _ = self.requests[i]
        return ('{"messages":[' + ','.join(self.msg_json[:prefix]) + '],' + head[1:]).encode('utf-8')


def plan_waves(conversations, seed, concurrency):
    """Endless waves: each is the conversations of one group (split when larger than `concurrency`),
    as (conversation, first request, pass). Pass 0 starts every conversation at its first request;
    later passes start at a seeded request."""
    rng = random.Random(seed)
    groups = {}
    for conv in conversations:
        groups.setdefault(conv.group, []).append(conv)
    names = sorted(groups)
    number = 0
    while True:
        order = list(names)
        rng.shuffle(order)
        for name in order:
            lanes = [(conv, 0 if number == 0 else rng.randrange(len(conv.requests)), number) for conv in groups[name]]
            for i in range(0, len(lanes), concurrency):
                yield lanes[i:i + concurrency]
        number += 1


# --- Streaming -------------------------------------------------------------------------------------
class Collector:
    """Builds one answer from chat.completion.chunk events (choice 0)."""

    def __init__(self):
        self.content, self.reasoning_content, self.reasoning = [], [], []
        self.calls, self.finish, self.usage, self.output = {}, None, None, False

    def feed(self, event):
        if not isinstance(event, dict):
            raise StreamError('bad_event', 'a stream event that is not an object')
        if event.get('error') or event.get('object') == 'error':
            err = event.get('error') if isinstance(event.get('error'), dict) else event
            raise StreamError('stream_error', str(err.get('message') or err)[:ERROR_READ_BYTES])
        if isinstance(event.get('usage'), dict):
            self.usage = event['usage']
        for choice in event.get('choices') or []:
            if not isinstance(choice, dict) or choice.get('index', 0) != 0:
                continue
            delta = choice.get('delta') or {}
            for name, parts in (('content', self.content), ('reasoning_content', self.reasoning_content),
                                ('reasoning', self.reasoning)):
                value = delta.get(name)
                if isinstance(value, str) and value:
                    parts.append(value)
                    self.output = True
            for call in delta.get('tool_calls') or []:
                if not isinstance(call, dict):
                    continue
                entry = self.calls.setdefault(call.get('index', 0), {'name': '', 'arguments': []})
                fn = call.get('function') or {}
                if fn.get('name'):
                    entry['name'] = fn['name']
                if isinstance(fn.get('arguments'), str):
                    entry['arguments'].append(fn['arguments'])
                self.output = True
            if choice.get('finish_reason'):
                self.finish = choice['finish_reason']

    def answer(self):
        first, second = ''.join(self.reasoning_content), ''.join(self.reasoning)
        return {'content': ''.join(self.content), 'reasoning': first if len(first) >= len(second) else second,
                'tool_calls': [{'name': c['name'], 'arguments': ''.join(c['arguments'])}
                               for _, c in sorted(self.calls.items(), key=lambda kv: kv[0])],
                'finish_reason': self.finish}


def percentiles(values):
    if not values:
        return None
    s = sorted(values)

    def at(q):  # nearest rank
        return round(s[min(len(s) - 1, max(0, math.ceil(q * len(s)) - 1))], 1)
    return {'n': len(s), 'p50': at(0.5), 'p90': at(0.9), 'p99': at(0.99), 'max': round(s[-1], 1),
            'mean': round(sum(s) / len(s), 1)}


def cut(text, head, tail):
    if not isinstance(text, str) or len(text) <= head + tail + 40:
        return text
    return text[:head] + f'\n[... {len(text) - head - tail} characters cut ...]\n' + text[-tail:]


def cut_answer(answer, head, tail):
    out = dict(answer)
    for key in ('content', 'reasoning'):
        out[key] = cut(answer.get(key), head, tail)
    out['tool_calls'] = [dict(c, arguments=cut(c.get('arguments'), head, tail)) for c in answer.get('tool_calls') or []]
    return out


def answer_chars(answer):
    return len(answer.get('content') or '') + len(answer.get('reasoning') or '') + \
        sum(len(c.get('arguments') or '') for c in answer.get('tool_calls') or [])


class AnswerWriter:
    """All answers as gzip JSON lines; flushed regularly so a stopped run leaves a readable file."""

    def __init__(self, results_dir, label):
        self.lock, self.f, self.path, self.error, self.lines = threading.Lock(), None, None, None, 0
        root = pathlib.Path(results_dir) if results_dir else None
        if root is None or not root.is_dir():
            return
        try:
            target = root / 'replay'
            target.mkdir(parents=True, exist_ok=True)
            name = f'{label}-answers.jsonl.gz'
            if (target / name).exists():
                name = f'{label}-{time.strftime("%Y%m%d-%H%M%S")}-answers.jsonl.gz'
            self.path = target / name
            self.f = gzip.open(self.path, 'wt', encoding='utf-8')
        except OSError as error:
            self.error, self.f = f'{type(error).__name__}: {error}'[:300], None

    def write(self, obj):
        with self.lock:
            if self.f is None:
                return
            try:
                self.f.write(json.dumps(obj, ensure_ascii=False) + '\n')
                self.lines += 1
            except (OSError, ValueError) as error:
                self.error, self.f = f'{type(error).__name__}: {error}'[:300], None

    def flush(self):
        with self.lock:
            if self.f is not None:
                try:
                    self.f.flush()
                except (OSError, ValueError) as error:
                    self.error = f'{type(error).__name__}: {error}'[:300]

    def close(self):
        with self.lock:
            if self.f is not None:
                try:
                    self.f.close()
                except (OSError, ValueError) as error:
                    self.error = f'{type(error).__name__}: {error}'[:300]
                self.f = None


# --- The run ---------------------------------------------------------------------------------------
class Replay:
    def __init__(self, a, corpus, corpus_sha, batch):
        self.a = a
        endpoint = resolve_endpoint(a)
        self.host, self.port, self.prefix = endpoint['host'], endpoint['port'], endpoint['prefix']
        self.key = endpoint['key']
        self.endpoint = {'fromEnv': endpoint['fromEnv'], 'tls': endpoint['tls']}
        # The system's trusted authorities, the host name checked: there is no switch to turn either off.
        self.tls = ssl.create_default_context() if endpoint['tls'] else None
        # What never shows in an error text: the key, and an address read from the environment in any of its forms.
        hidden = {self.key}
        if endpoint['fromEnv']:
            url = endpoint['url'].strip()
            hidden |= {url, url.rstrip('/'), endpoint['netloc'], endpoint['host'], endpoint['prefix']}
        hidden = sorted((v for v in hidden if v and v != '/'), key=len, reverse=True)
        self.hidden = re.compile('|'.join(map(re.escape, hidden)), re.IGNORECASE) if hidden else None
        self.headers = {'Content-Type': 'application/json', 'Accept': 'text/event-stream'}
        if self.key:
            self.headers['Authorization'] = 'Bearer ' + self.key
        self.label = re.sub(r'[^A-Za-z0-9._-]', '-', a.label)[:100] or 'replay'
        self.conversations = [Conversation(i, c, a.model, a.max_tokens) for i, c in enumerate(corpus['conversations'])]
        self.corpus_info = {'source': corpus.get('source'), 'sha256': corpus_sha,
                            'conversations': len(self.conversations),
                            'groups': len({c.group for c in self.conversations}),
                            'requests': sum(len(c.requests) for c in self.conversations),
                            'messages': sum(len(c.msg_json) for c in self.conversations)}
        self.batch = batch
        # Re-entrant: stop() (signal handler, main thread) may run while the main thread holds it.
        self.lock = threading.RLock()
        self.stop_event = threading.Event()
        self.state = 'running'
        self.slots = threading.Condition()
        self.free = a.concurrency
        self.active = set()
        self.issued = self.done = self.ok = self.lanes = 0
        # The target counts checked answers (clean or flagged). A failed request is replaced by another one,
        # but at most `max_errors` times: never more than requests + max_errors are sent.
        self.checked = self.inflight = 0
        self.max_errors = a.max_errors if a.max_errors is not None else max(20, a.requests // 50)
        self.verdicts = {'clean': 0, 'flagged': 0, 'detectorError': 0}
        self.by_rule, self.by_note, self.by_group, self.errors = {}, {}, {}, {}
        self.error_samples, self.flagged, self.flagged_chars, self.flagged_omitted = [], [], 0, 0
        self.clean_heap = []
        self.first_byte, self.ttft, self.total, self.decode = [], [], [], []
        self.tokens = {'prompt': 0, 'completion': 0, 'cached': 0, 'withUsage': 0}
        self.series, self.alarms, self.metrics_errors, self.metrics_dropped = [], [], 0, 0
        self.batch_results, self.batch_s = [], None
        self.served = None
        self.replay_began = self.replay_ended = None
        self.t0 = time.monotonic()
        self.started_at = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())
        self.deadline = self.t0 + a.max_minutes * 60 if a.max_minutes > 0 else None
        self.writer = AnswerWriter(None, self.label)  # the real one opens when the run starts

    # Requests -----------------------------------------------------------------------------------
    def redact(self, text, limit=None):
        """`text` with the key and an address from the environment blanked, then cut to `limit` characters: in
        this order, so a value that crosses the limit leaves no part of itself behind."""
        text = str(text)
        if self.hidden is not None:
            text = self.hidden.sub('[redacted]', text)
        text = re.sub(r'(?i)bearer\s+\S+', 'Bearer [redacted]', text)
        return text if limit is None else text[:limit]

    def path(self, tail):
        return self.prefix + tail

    def new_connection(self, timeout):
        """A connection to the endpoint, not yet opened: https with certificate checks, or plain http."""
        if self.tls is not None:
            return http.client.HTTPSConnection(self.host, self.port, timeout=timeout, context=self.tls)
        return http.client.HTTPConnection(self.host, self.port, timeout=timeout)

    def connect(self):
        conn = self.new_connection(self.a.connect_timeout_s)
        conn.connect()
        conn.sock.settimeout(self.a.idle_timeout_s)
        with self.lock:
            self.active.add(conn)
        return conn

    def drop(self, conn):
        if conn is None:
            return None
        with self.lock:
            self.active.discard(conn)
        try:
            conn.close()
        except OSError:
            pass
        return None

    def send(self, conn, method, path, body, headers):
        """Send a request on `conn` (opened if None); a kept-alive connection the server closed in
        between is opened again once. Returns (conn, response)."""
        for attempt in (0, 1):
            reused = conn is not None
            if conn is None:
                conn = self.connect()
            try:
                conn.request(method, path, body=body, headers=headers)
                return conn, conn.getresponse()
            except (http.client.RemoteDisconnected, BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                conn = self.drop(conn)
                if not reused or attempt or self.stop_event.is_set():
                    raise
            except BaseException:
                self.drop(conn)
                raise
        raise RuntimeError('unreachable')

    def stream(self, conn, body):
        """One streaming chat completion. Returns (conn or None, outcome)."""
        began = time.monotonic()
        out = {'status': None, 'error': None, 'firstByteMs': None, 'ttftMs': None, 'totalMs': None,
               'answer': None, 'usage': None}
        collector = Collector()
        try:
            if self.stop_event.is_set():
                raise StreamError('aborted', 'the run was stopping')
            conn, resp = self.send(conn, 'POST', self.path('/v1/chat/completions'), body, self.headers)
            out['status'] = resp.status
            if resp.status != 200:
                text = resp.read(ERROR_READ_BYTES).decode('utf-8', 'replace')
                conn = self.drop(conn)
                raise StreamError(f'http_{resp.status}', text)
            finished = False
            while True:
                line = resp.readline()
                if not line:
                    break
                now = time.monotonic()
                if out['firstByteMs'] is None:
                    out['firstByteMs'] = round((now - began) * 1000, 1)
                line = line.strip()
                if not line.startswith(b'data:'):
                    continue
                data = line[5:].strip()
                if data == b'[DONE]':
                    finished = True
                    break
                try:
                    event = json.loads(data)
                except ValueError:
                    lead = 'a stream event that is not JSON: '
                    raise StreamError('bad_json', lead + data[:ERROR_READ_BYTES].decode('utf-8', 'replace'),
                                      limit=len(lead) + BAD_JSON_CHARS) from None
                had_output = collector.output
                collector.feed(event)
                if not had_output and collector.output:
                    out['ttftMs'] = round((now - began) * 1000, 1)
                if self.stop_event.is_set():
                    raise StreamError('aborted', 'the run was stopping')
            if not finished:
                conn = self.drop(conn)
                raise StreamError('incomplete', 'the stream ended without [DONE]')
            try:  # the end of the body, so the connection can carry the next request
                resp.read()
            except (OSError, http.client.HTTPException):
                conn = self.drop(conn)
        except StreamError as error:
            out['error'] = {'kind': error.kind, 'message': self.redact(error, error.limit)}
            if error.kind in ('bad_json', 'stream_error', 'aborted', 'bad_event'):
                conn = self.drop(conn)
        except (socket.timeout, TimeoutError):
            out['error'] = {'kind': 'timeout', 'message': f'no data for {self.a.idle_timeout_s} s'}
            conn = self.drop(conn)
        except (OSError, http.client.HTTPException) as error:
            kind = 'aborted' if self.stop_event.is_set() else ('connect' if out['status'] is None else 'connection')
            out['error'] = {'kind': kind, 'message': self.redact(f'{type(error).__name__}: {error}', ERROR_BODY_CHARS)}
            conn = self.drop(conn)
        out['totalMs'] = round((time.monotonic() - began) * 1000, 1)
        out['usage'] = collector.usage
        answer = collector.answer()
        if out['error'] is None and answer['finish_reason'] is None:
            out['error'] = {'kind': 'incomplete', 'message': 'the stream ended without a finish reason'}
        if out['error'] is None:
            out['answer'] = answer
        elif collector.output:
            out['partial'] = cut_answer(answer, 300, 300)
        return conn, out

    # Lanes --------------------------------------------------------------------------------------
    def ticket(self):
        with self.lock:
            if self.exhausted() or self.checked + self.inflight >= self.a.requests:
                return None
            self.issued += 1
            self.inflight += 1
            return self.issued

    def past_deadline(self):
        return self.deadline is not None and time.monotonic() >= self.deadline

    def error_limit(self):
        return self.issued >= self.a.requests + self.max_errors

    def exhausted(self):
        """True once no request will be sent any more: target met, stopped, past the deadline or too many errors."""
        return (self.stop_event.is_set() or self.checked >= self.a.requests or self.past_deadline()
                or self.error_limit())

    def room(self):
        """True while answers that are not yet checked or in flight are still needed."""
        with self.lock:
            return self.checked + self.inflight < self.a.requests

    def release(self):
        with self.slots:
            self.free += 1
            self.slots.notify_all()

    def lane(self, number, conv, start, pass_no):
        conn, failures, pending = None, 0, None
        try:
            for i in range(start, len(conv.requests)):
                n = pending = self.ticket()
                if n is None:
                    break
                conn, out = self.stream(conn, conv.body(i))
                pending = None
                self.record(n, number, conv, i, pass_no, out)
                if out['error'] and out['error']['kind'] in ('connect', 'connection', 'timeout') or \
                        (out['status'] or 0) >= 500:
                    failures += 1
                    self.stop_event.wait(min(self.a.backoff_max_s, 0.5 * 2 ** min(failures, 6)))
                else:
                    failures = 0
        except Exception as error:  # noqa: BLE001 - a broken lane must not end the run
            with self.lock:
                if pending is not None:  # its request never reached record(): it failed
                    self.inflight -= 1
                    self.done += 1
                self.errors['lane'] = self.errors.get('lane', 0) + 1
                if len(self.error_samples) < ERROR_SAMPLES:
                    self.error_samples.append({'kind': 'lane', 'conversation': conv.id,
                                               'message': self.redact(f'{type(error).__name__}: {error}', ERROR_BODY_CHARS)})
        finally:
            self.drop(conn)
            self.release()

    def sample_score(self, conv, i, pass_no):
        digest = hashlib.sha256(f'{self.a.seed}:{conv.id}:{i}:{pass_no}'.encode('utf-8')).hexdigest()
        return int(digest[:16], 16)

    def record(self, n, lane, conv, i, pass_no, out):
        prefix, _, context, seq = conv.requests[i]
        ref = {'conversation': conv.id, 'group': conv.group, 'request': i, 'prefix': prefix, 'seq': seq,
               'pass': pass_no, 'lane': lane}
        result = None
        if out['error'] is None:
            try:
                result = integrity.check_answer(out['answer'], context)
            except Exception as error:  # noqa: BLE001 - the detector must not end the run
                result = {'verdict': 'detectorError', 'reasons': [], 'notes': [],
                          'error': f'{type(error).__name__}: {error}'[:300]}
        line = {'schema': ANSWER_SCHEMA, 'n': n, 'ref': ref, 'status': out['status'], 'error': out['error'],
                'firstByteMs': out['firstByteMs'], 'ttftMs': out['ttftMs'], 'totalMs': out['totalMs'],
                'usage': out['usage'], 'answer': out['answer'], 'context': context}
        if result is not None:
            line.update(verdict=result['verdict'], reasons=result['reasons'], notes=result['notes'])
        elif out.get('partial'):
            line['partial'] = out['partial']
        self.writer.write(line)
        with self.lock:
            self.inflight -= 1
            self.done += 1
            group = self.by_group.setdefault(conv.group, {'done': 0, 'ok': 0, 'flagged': 0, 'errors': 0})
            group['done'] += 1
            if out['error'] is not None:
                kind = out['error']['kind']
                self.errors[kind] = self.errors.get(kind, 0) + 1
                group['errors'] += 1
                if len(self.error_samples) < ERROR_SAMPLES:
                    self.error_samples.append({'n': n, 'ref': ref, **out['error'], 'totalMs': out['totalMs'],
                                               **({'partial': out['partial']} if out.get('partial') else {})})
                return
            self.ok += 1
            group['ok'] += 1
            self.verdicts[result['verdict']] = self.verdicts.get(result['verdict'], 0) + 1
            if result['verdict'] in ('clean', 'flagged'):
                self.checked += 1
            for item in result['reasons']:
                self.by_rule[item['rule']] = self.by_rule.get(item['rule'], 0) + 1
            for item in result['notes']:
                self.by_note[item['rule']] = self.by_note.get(item['rule'], 0) + 1
            for values, key in ((self.first_byte, 'firstByteMs'), (self.ttft, 'ttftMs'), (self.total, 'totalMs')):
                if out[key] is not None:
                    values.append(out[key])
            usage = out['usage'] if isinstance(out['usage'], dict) else None
            if usage:
                self.tokens['withUsage'] += 1
                self.tokens['prompt'] += int(usage.get('prompt_tokens') or 0)
                completion = int(usage.get('completion_tokens') or 0)
                self.tokens['completion'] += completion
                details = usage.get('prompt_tokens_details') if isinstance(usage.get('prompt_tokens_details'), dict) else {}
                self.tokens['cached'] += int(details.get('cached_tokens') or 0)
                if completion > 1 and out['ttftMs'] is not None and out['totalMs'] > out['ttftMs']:
                    self.decode.append(completion / ((out['totalMs'] - out['ttftMs']) / 1000))
            if result['verdict'] == 'flagged':
                group['flagged'] += 1
                if len(self.flagged) >= FLAGGED_MAX_ITEMS:
                    self.flagged_omitted += 1
                    return
                size = answer_chars(out['answer'])
                full = self.flagged_chars + size <= FLAGGED_FULL_CHARS
                answer = out['answer'] if full else cut_answer(out['answer'], FLAGGED_CUT_HEAD, FLAGGED_CUT_TAIL)
                self.flagged_chars += size if full else answer_chars(answer)
                self.flagged.append({'n': n, 'ref': ref, 'full': full, 'answer': answer, 'reasons': result['reasons'],
                                     'notes': result['notes'], 'usage': out['usage'], 'totalMs': out['totalMs']})
            elif result['verdict'] == 'clean':
                score = self.sample_score(conv, i, pass_no)
                entry = (-score, n, {'n': n, 'ref': ref, 'answer': cut_answer(out['answer'], CLEAN_FIELD_CHARS // 2, CLEAN_FIELD_CHARS // 2),
                                     'notes': result['notes'], 'usage': out['usage']})
                if len(self.clean_heap) < CLEAN_SAMPLE:
                    heapq.heappush(self.clean_heap, entry)
                elif -score > self.clean_heap[0][0]:
                    heapq.heapreplace(self.clean_heap, entry)

    def run_replay(self):
        self.replay_began = time.monotonic()
        threads, number = [], 0
        for wave in plan_waves(self.conversations, self.a.seed, self.a.concurrency):
            with self.slots:
                # A new wave starts when it has slots and answers are still needed; while requests are in
                # flight that may fail, the run waits for them instead of ending short of the target.
                while not self.exhausted() and (self.free < len(wave) or not self.room()):
                    if self.free == self.a.concurrency:
                        with self.lock:   # no lane runs, so nothing is in flight (a lane that broke left it)
                            self.inflight = 0
                    self.slots.wait(0.5)
                if self.exhausted():
                    break
                self.free -= len(wave)
            for conv, start, pass_no in wave:
                number += 1
                thread = threading.Thread(target=self.lane, args=(number, conv, start, pass_no), daemon=True)
                thread.start()
                threads.append(thread)
            threads = [t for t in threads if t.is_alive()]
        self.lanes = number
        self.wait_for(threads)
        self.replay_ended = time.monotonic()

    def wait_for(self, threads):
        """Join `threads`; after the deadline plus the drain time, abort what still runs."""
        hard = self.deadline + self.a.drain_minutes * 60 if self.deadline is not None else None
        for thread in threads:
            while thread.is_alive():
                thread.join(0.5)
                if hard is not None and time.monotonic() >= hard and not self.stop_event.is_set():
                    self.stop('deadline')

    def stop(self, state='stopped'):
        if self.state == 'running':
            self.state = state
        self.stop_event.set()
        with self.lock:
            active = list(self.active)
        for conn in active:
            sock = conn.sock
            try:
                if sock is not None:
                    sock.shutdown(socket.SHUT_RDWR)
                    if os.name == 'nt':   # there a shutdown does not wake a thread that waits for data
                        socket.close(sock.detach())
            except OSError:
                pass

    # Batch --------------------------------------------------------------------------------------
    def post_json(self, conn, item):
        began = time.monotonic()
        body = dict(item['body'])
        body.setdefault('model', self.a.model)
        body['stream'] = False
        body.pop('stream_options', None)
        out = {'id': item['id'], 'status': None, 'ms': None, 'response': None, 'error': None}
        try:
            conn, resp = self.send(conn, 'POST', self.path('/v1/chat/completions'),
                                   json.dumps(body, ensure_ascii=False).encode('utf-8'),
                                   {'Content-Type': 'application/json', **({'Authorization': self.headers['Authorization']}
                                                                           if self.key else {})})
            out['status'] = resp.status
            raw = resp.read()
            if resp.status != 200:
                out['error'] = {'kind': f'http_{resp.status}',
                                'message': self.redact(raw[:ERROR_READ_BYTES].decode('utf-8', 'replace'), ERROR_BODY_CHARS)}
            else:
                try:
                    out['response'] = json.loads(raw)
                except ValueError:
                    out['error'] = {'kind': 'bad_json',
                                    'message': self.redact(raw[:ERROR_READ_BYTES].decode('utf-8', 'replace'), BAD_JSON_CHARS)}
        except (socket.timeout, TimeoutError):
            out['error'] = {'kind': 'timeout', 'message': f'no data for {self.a.idle_timeout_s} s'}
            conn = self.drop(conn)
        except (OSError, http.client.HTTPException) as error:
            out['error'] = {'kind': 'aborted' if self.stop_event.is_set() else 'connection',
                            'message': self.redact(f'{type(error).__name__}: {error}', ERROR_BODY_CHARS)}
            conn = self.drop(conn)
        out['ms'] = round((time.monotonic() - began) * 1000, 1)
        return conn, out

    def run_batch(self):
        if not self.batch or self.stop_event.is_set():
            return
        began = time.monotonic()
        results = [None] * len(self.batch)
        order = iter(range(len(self.batch)))
        pick = threading.Lock()

        def worker():
            conn = None
            try:
                while not self.stop_event.is_set() and not self.past_deadline():
                    with pick:
                        i = next(order, None)
                    if i is None:
                        break
                    conn, results[i] = self.post_json(conn, self.batch[i])
            finally:
                self.drop(conn)
        threads = [threading.Thread(target=worker, daemon=True) for _ in range(min(self.a.concurrency, len(self.batch)))]
        for thread in threads:
            thread.start()
        self.wait_for(threads)
        if self.past_deadline() and None in results and self.state == 'running':
            self.state = 'deadline'   # cut short, also when the replay met its target
        self.batch_results = [r if r is not None else {'id': item['id'], 'error': {'kind': 'not_sent'}}
                              for r, item in zip(results, self.batch)]
        self.batch_s = round(time.monotonic() - began, 1)

    # Metrics and progress -----------------------------------------------------------------------
    def fetch_metrics(self):
        conn = self.new_connection(10)
        try:
            conn.request('GET', self.path('/metrics'), headers={'Authorization': self.headers['Authorization']} if self.key else {})
            resp = conn.getresponse()
            text = resp.read().decode('utf-8', 'replace')
            if resp.status != 200:
                raise OSError(f'HTTP {resp.status}')
            return text
        finally:
            conn.close()

    def metrics_loop(self, finished):
        prev, rates, ticks = None, [], 0
        while True:
            last = finished.wait(self.a.metrics_every_s)
            t = time.monotonic() - self.t0
            try:
                sample = integrity.metrics_sample(integrity.parse_metrics(self.fetch_metrics()), t)
            except Exception:  # noqa: BLE001 - metrics are evidence, never a reason to stop
                sample = None
                with self.lock:
                    self.metrics_errors += 1
            alarm = None
            if sample is not None and prev is not None:
                window = integrity.metrics_window(prev, sample)
                alarm = integrity.acceptance_alarm(rates, window['acceptance'])
                if window['acceptance'] is not None:
                    rates.append(window['acceptance'])
                with self.lock:
                    if len(self.series) < METRICS_MAX_POINTS:
                        self.series.append(window)
                    else:
                        self.metrics_dropped += 1
                    if alarm:
                        alarm = {'t': window['t'], 'done': self.done, **alarm}
                        if len(self.alarms) < 200:
                            self.alarms.append(alarm)
            if sample is not None:
                prev = sample
            self.writer.flush()
            self.progress(alarm)
            if last:
                return
            ticks += 1
            if ticks % SNAPSHOT_EVERY_TICKS == 0:
                self.snapshot()

    def snapshot(self):
        """The result so far next to the answers file, in case the container is stopped from outside."""
        if self.writer.path is None:
            return
        try:
            write_json(self.result_path(), dict(self.result(), state='running'))
        except (OSError, ValueError):
            pass

    def result_path(self):
        return self.writer.path.with_name(self.writer.path.name.replace('-answers.jsonl.gz', '-result.json'))

    def progress(self, alarm=None):
        with self.lock:
            window = self.series[-1] if self.series else {}
            row = {'t': round(time.monotonic() - self.t0), 'checked': self.checked, 'target': self.a.requests, 'done': self.done,
                   'errors': sum(self.errors.values()), 'flagged': self.verdicts.get('flagged', 0),
                   'byRule': dict(sorted(self.by_rule.items())[:6]), 'batch': len(self.batch_results),
                   'running': window.get('running'), 'waiting': window.get('waiting'), 'kv': window.get('kvCacheUsage'),
                   'genTps': window.get('genTps'), 'prefixHit': window.get('prefixHitRate'),
                   'acceptance': window.get('acceptance'), 'alarms': len(self.alarms)}
        if alarm:
            row['ALARM'] = alarm
        text = json.dumps(row)
        if len(text) > LEVEL_LINE_CHARS:
            row.pop('byRule', None)
            text = json.dumps(row)[:LEVEL_LINE_CHARS]
        print('LEVEL_JSON ' + text, flush=True)

    # Whole run ----------------------------------------------------------------------------------
    def check_server(self):
        conn = None
        try:
            conn = self.new_connection(10)
            conn.request('GET', self.path('/v1/models'), headers={'Authorization': self.headers['Authorization']} if self.key else {})
            resp = conn.getresponse()
            data = json.loads(resp.read())
            first = (data.get('data') or [{}])[0]
            self.served = {'id': self.redact_value(first.get('id')), 'root': self.redact_value(first.get('root')),
                           'matches': first.get('id') == self.a.model}
        except Exception as error:  # noqa: BLE001 - recorded; the requests will show the problem
            self.served = {'error': self.redact(f'{type(error).__name__}: {error}', 300)}
        finally:
            if conn is not None:
                conn.close()

    def redact_value(self, value):
        return self.redact(value) if isinstance(value, str) else value

    def run(self):
        finished = threading.Event()
        metrics = threading.Thread(target=self.metrics_loop, args=(finished,), daemon=True)
        self.writer = AnswerWriter(self.a.results_dir, self.label)
        try:
            self.check_server()
            metrics.start()
            if self.a.batch_when == 'before':
                self.run_batch()
            self.run_replay()
            if self.a.batch_when == 'after':
                self.run_batch()
            if self.state == 'running':
                self.state = ('done' if self.checked >= self.a.requests else 'deadline' if self.past_deadline()
                              else 'error_limit' if self.error_limit() else 'done')
        finally:
            finished.set()
            if metrics.is_alive():
                metrics.join(15)
            self.writer.close()

    def result(self):
        with self.lock:
            replay_s = None
            if self.replay_began is not None:
                replay_s = round((self.replay_ended or time.monotonic()) - self.replay_began, 1)
            rates = [w['acceptance'] for w in self.series if w.get('acceptance') is not None]
            batch_ok = sum(1 for r in self.batch_results if r.get('response') is not None)
            return {
                'schema': RESULT_SCHEMA, 'rules': integrity.RULES, 'label': self.label, 'endpoint': dict(self.endpoint),
                'model': self.a.model,
                'served': self.served, 'state': self.state, 'startedAt': self.started_at,
                'endedAt': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
                'settings': {'requests': self.a.requests, 'maxErrors': self.max_errors, 'concurrency': self.a.concurrency,
                             'maxTokens': self.a.max_tokens,
                             'seed': self.a.seed, 'metricsEveryS': self.a.metrics_every_s, 'idleTimeoutS': self.a.idle_timeout_s,
                             'maxMinutes': self.a.max_minutes, 'batchWhen': self.a.batch_when},
                'corpus': self.corpus_info,
                'counts': {'target': self.a.requests, 'issued': self.issued, 'done': self.done, 'ok': self.ok,
                           'checked': self.checked, 'errors': sum(self.errors.values()), **dict(self.verdicts),
                           'lanes': self.lanes, 'errorAllowance': self.max_errors,
                           'targetMet': self.checked >= self.a.requests},
                'byRule': dict(self.by_rule), 'notes': dict(self.by_note), 'errorsByKind': dict(self.errors),
                'byGroup': {name: dict(group) for name, group in self.by_group.items()},
                'throughput': {'replaySeconds': replay_s,
                               'requestsPerSecond': round(self.done / replay_s, 3) if replay_s else None,
                               'outputTokens': self.tokens['completion'], 'promptTokens': self.tokens['prompt'],
                               'cachedPromptTokens': self.tokens['cached'], 'answersWithUsage': self.tokens['withUsage'],
                               'outputTokPerSec': round(self.tokens['completion'] / replay_s, 1) if replay_s else None},
                'latencyMs': {'firstByte': percentiles(self.first_byte), 'firstToken': percentiles(self.ttft),
                              'total': percentiles(self.total)},
                'decodeTokPerSecPerRequest': percentiles(self.decode),
                'metrics': {'everyS': self.a.metrics_every_s, 'series': list(self.series), 'alarms': list(self.alarms),
                            'acceptanceMedian': round(sorted(rates)[len(rates) // 2], 4) if rates else None,
                            'fetchErrors': self.metrics_errors, 'pointsDropped': self.metrics_dropped},
                'flagged': list(self.flagged), 'flaggedOmitted': self.flagged_omitted,
                'cleanSample': [entry for _, _, entry in sorted(self.clean_heap, key=lambda e: (-e[0], e[1]))],
                'batch': {'items': len(self.batch), 'ok': batch_ok, 'errors': len(self.batch_results) - batch_ok,
                          'seconds': self.batch_s, 'responses': list(self.batch_results)},
                'errorSamples': list(self.error_samples),
                'answersFile': f'replay/{self.writer.path.name}' if self.writer.path else None,
                'answersLines': self.writer.lines, 'answersFileError': self.writer.error,
            }


def write_json(path, obj):
    path = pathlib.Path(path)
    tmp = path.with_name(path.name + '.tmp')
    tmp.write_text(json.dumps(obj, ensure_ascii=False), encoding='utf-8')
    os.replace(tmp, path)


def parse_args(argv):
    p = argparse.ArgumentParser(description='Replay recorded agent conversations and check every answer.')
    where = p.add_mutually_exclusive_group(required=True)
    where.add_argument('--url', help='the endpoint: http://host:port (the local vLLM) or https://host[:port][/path] '
                                     '(a remote OpenAI-compatible endpoint; its certificate is always checked)')
    where.add_argument('--url-env', metavar='NAME',
                       help='read the endpoint address from this environment variable instead (never printed or saved)')
    p.add_argument('--key-env', metavar='NAME',
                   help='read the key from this environment variable (default: VLLM_API_KEY); never printed or saved')
    p.add_argument('--model', required=True)
    p.add_argument('--label', required=True)
    p.add_argument('--corpus-json', required=True, help='the corpus: JSON, gzip JSON or gzip+base64 text')
    p.add_argument('--corpus-gz-b64', help='the corpus as gzip+base64 text (wins over --corpus-json)')
    p.add_argument('--out', default='result.json')
    p.add_argument('--requests', type=int, default=MIN_REQUESTS,
                   help=f'answers to replay and check (at least {MIN_REQUESTS}); a failed request is replaced by another')
    p.add_argument('--max-errors', type=int, default=None,
                   help='failed requests replaced at most this often (default: 2%% of --requests, at least 20)')
    p.add_argument('--allow-fewer', action='store_true', help=f'allow fewer than {MIN_REQUESTS} requests (tests)')
    p.add_argument('--concurrency', type=int, default=96)
    p.add_argument('--max-tokens', type=int, default=8192)
    p.add_argument('--seed', type=int, default=1)
    p.add_argument('--batch-gz-b64', help='optional gzip+base64 JSON list of {id, body} chat requests')
    p.add_argument('--batch-when', choices=('before', 'after'), default='before')
    p.add_argument('--metrics-every-s', type=float, default=30.0)
    p.add_argument('--connect-timeout-s', type=float, default=10.0)
    p.add_argument('--idle-timeout-s', type=float, default=900.0, help='give up on a request after this long without data')
    p.add_argument('--max-minutes', type=float, default=0.0, help='send no new request, batch or replay, after this long (0: no limit)')
    p.add_argument('--drain-minutes', type=float, default=10.0, help='after --max-minutes, abort what still runs after this long')
    p.add_argument('--backoff-max-s', type=float, default=BACKOFF_MAX_S,
                   help='longest pause of a conversation after a connection error, timeout or server error')
    p.add_argument('--results-dir', default='/results', help='answers go to <dir>/replay/ when <dir> exists')
    p.add_argument('--check-inputs', action='store_true', help='only read and check the inputs, then exit')
    a = p.parse_args(argv)
    for flag, name in (('--url-env', a.url_env), ('--key-env', a.key_env)):
        if name is not None and not ENV_NAME.match(name):
            p.error(f'{flag} takes the name of an environment variable (letters, digits and _), not a value')
    if a.requests < 1 or a.concurrency < 1 or a.max_tokens < 1 or a.metrics_every_s <= 0 \
            or a.idle_timeout_s <= 0 or a.connect_timeout_s <= 0 or a.max_minutes < 0 or a.drain_minutes < 0 \
            or a.backoff_max_s < 0 or (a.max_errors is not None and a.max_errors < 0):
        p.error('counts, tokens and times must be positive')
    if a.requests < MIN_REQUESTS and not a.allow_fewer:
        p.error(f'--requests must be at least {MIN_REQUESTS} (or give --allow-fewer)')
    return a


def main(argv=None):
    a = parse_args(argv)
    if integrity is None:
        print('integrity.py must sit next to replay_client.py (agents.py: --file selfhost/bench/integrity.py)', file=sys.stderr)
        write_json(a.out, {'schema': RESULT_SCHEMA, 'state': 'input_error', 'error': 'integrity.py is missing'})
        return 2
    try:
        corpus, sha = load_corpus(a)
        batch = load_batch(a)
        run = Replay(a, corpus, sha, batch)
    except InputError as error:
        print(f'input error: {error}', file=sys.stderr)
        write_json(a.out, {'schema': RESULT_SCHEMA, 'state': 'input_error', 'error': str(error)})
        return 2
    del corpus
    if a.check_inputs:
        summary = {'schema': RESULT_SCHEMA, 'state': 'inputs_ok', 'endpoint': dict(run.endpoint), 'corpus': run.corpus_info,
                   'batch': {'items': len(batch)}}
        write_json(a.out, summary)
        print('LEVEL_JSON ' + json.dumps(summary)[:LEVEL_LINE_CHARS], flush=True)
        return 0

    def on_signal(signum, _frame):
        run.stop('stopped')
    for name in ('SIGTERM', 'SIGINT'):
        if hasattr(signal, name):
            signal.signal(getattr(signal, name), on_signal)
    print('LEVEL_JSON ' + json.dumps({'start': run.label, 'corpus': run.corpus_info, 'batch': len(batch),
                                      'requests': a.requests, 'concurrency': a.concurrency})[:LEVEL_LINE_CHARS], flush=True)
    try:
        run.run()
    except Exception as error:  # noqa: BLE001 - still write what was measured
        run.state = 'error'
        run.error_samples.append({'kind': 'run', 'message': run.redact(f'{type(error).__name__}: {error}', ERROR_BODY_CHARS)})
    result = run.result()
    write_json(a.out, result)
    if run.writer.path is not None:
        try:
            write_json(run.result_path(), result)
        except OSError:
            pass
    summary = {'done': result['state'], **result['counts'], 'byRule': result['byRule'], 'errorsByKind': result['errorsByKind'],
               'alarms': len(result['metrics']['alarms']), 'batchOk': result['batch']['ok']}
    print('LEVEL_JSON ' + json.dumps(summary)[:LEVEL_LINE_CHARS], flush=True)
    return 0


if __name__ == '__main__':
    sys.exit(main())
