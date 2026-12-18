"""Tests for the replay corpus (replay_corpus.py), the replay client (replay_client.py, against a fake
vLLM that streams like the real one), the P1 server settings in agents.py and the app name of
qwen4_bench.py. Offline, no GPU, no Modal (a stand-in module replaces it); the only server is the
fake vLLM on this computer's loopback address, and the https tests use a stand-in connection:

    python -B -m unittest discover -s selfhost/bench -p "test_*.py"
"""
import base64
import contextlib
import gzip
import http.client
import http.server
import io
import json
import os
import pathlib
import random
import re
import secrets
import signal
import socket
import ssl
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import integrity  # noqa: E402
import replay_client as rc  # noqa: E402
import replay_corpus as corpus_tool  # noqa: E402

CLIENT = HERE / 'replay_client.py'
MODEL = 'qwen4-35b-a3b'
BASH = {'type': 'function', 'function': {'name': 'bash', 'description': 'Execute a bash command',
                                         'parameters': {'type': 'object', 'properties': {'command': {'type': 'string'}}}}}
PARAMS = {'model': MODEL, 'tools': [BASH], 'max_tokens': 32768, 'temperature': 0.6, 'stream': False, 'n': 1}


def rec(seq, task, base, messages, api='chat', **extra):
    return {'schema': 'factory.router.request/1', 'seq': seq, 'at': '2026-12-10T10:00:00Z', 'taskId': task, 'api': api,
            'base': base, 'messages': messages, 'params': {**PARAMS, **extra}}


SYS = {'role': 'system', 'content': 'You are a coding agent.'}
USER = {'role': 'user', 'content': 'Fix the failing test.'}


def turn(i, output):
    return [{'role': 'assistant', 'content': f'Step {i}.', 'tool_calls': [
                {'id': f'call{i}', 'type': 'function', 'function': {'name': 'bash', 'arguments': json.dumps({'command': f'cmd {i}'})}}]},
            {'role': 'tool', 'tool_call_id': f'call{i}', 'content': output}]


class Corpus(unittest.TestCase):
    def records(self):
        a1 = [SYS, USER]
        return [
            rec(1, 'warmup', None, [{'role': 'user', 'content': 'ping'}]),
            rec(2, 'taskA.a1', None, a1),
            rec(3, 'taskA.a2', None, [SYS, {'role': 'user', 'content': 'Fix it too.'}]),
            rec(4, 'taskA.a1', 2, turn(1, 'out 1')),
            rec(5, 'taskA.a1', 4, []),  # a retry of the same request
            rec(6, 'taskA.a2', 3, turn(1, 'out x'), temperature=0.0),
            rec(7, 'taskA.a1', None, [SYS, USER, {'role': 'assistant', 'content': 'Another way.'}]),  # diverged
            rec(8, 'taskA.a1', None, [SYS, USER] + turn(1, 'out 1') + turn(2, 'out 2')),  # extends the first one
            rec(9, 'taskA.a1', None, [SYS, USER]),  # a prefix of both: joins the most recent match
            rec(10, 'taskA.a3', None, [SYS], api='responses'),
            rec(11, 'taskA.a1', 99, turn(3, 'lost')),
            None,
            {'schema': 'factory.router.response/1', 'seq': 3},
            # The router restarted on the same log: seq starts again at 1.
            rec(1, 'taskB.a1', None, [SYS, {'role': 'user', 'content': 'Other task.'}]),
            rec(2, 'taskB.a1', 1, turn(1, 'b out')),
        ]

    def test_build(self):
        corpus = corpus_tool.build(self.records(), source='requests.jsonl')
        self.assertEqual(corpus['schema'], 'factory.replay.corpus/1')
        convs = {c['id']: c for c in corpus['conversations']}
        self.assertEqual(sorted(convs), ['taskA.a1', 'taskA.a1#2', 'taskA.a2', 'taskB.a1'])
        self.assertEqual([c['group'] for c in corpus['conversations']], ['taskA', 'taskA', 'taskA', 'taskB'])
        a1 = convs['taskA.a1']
        self.assertEqual(len(a1['messages']), 6)
        self.assertEqual([(r['prefix'], r['seq']) for r in a1['requests']], [(2, 2), (4, 4), (4, 5), (6, 8)])
        self.assertEqual([(r['prefix'], r['seq']) for r in convs['taskA.a1#2']['requests']], [(3, 7), (2, 9)])
        a2 = convs['taskA.a2']
        self.assertEqual(a2['params']['temperature'], 0.0)
        self.assertEqual([r.get('params', {}).get('temperature') for r in a2['requests']], [0.6, None])
        self.assertNotIn('messages', a2['params'])
        self.assertEqual([r['prefix'] for r in convs['taskB.a1']['requests']], [2, 4])
        for conv in corpus['conversations']:
            for r in conv['requests']:
                self.assertLessEqual(r['prefix'], len(conv['messages']))
        self.assertEqual(corpus['stats'], {'records': 15, 'used': 10, 'unreadable': 1, 'otherSchema': 1, 'otherApi': 1,
                                           'skippedTask': 1, 'noTask': 0, 'missingBase': 1, 'emptyRequest': 0, 'splits': 1,
                                           'conversations': 4, 'groups': 2})
        self.assertEqual(corpus_tool.validate(corpus)['requests'], 10)
        kept = corpus_tool.build(self.records(), skip_tasks=())
        self.assertIn('warmup', [c['id'] for c in kept['conversations']])
        with self.assertRaises(corpus_tool.InputError):
            corpus_tool.build([], api='models')

    def test_validate_refuses_broken_corpora(self):
        good = corpus_tool.build(self.records())
        for broken in ({'schema': 'x'}, dict(good, conversations=[]),
                       dict(good, conversations=[dict(good['conversations'][0], requests=[{'prefix': 99}])]),
                       dict(good, conversations=[good['conversations'][0], good['conversations'][0]])):
            with self.assertRaises(corpus_tool.InputError):
                corpus_tool.validate(broken)

    def test_cli_build_pack_stats(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = pathlib.Path(tmp)
            (tmp / 'requests.jsonl').write_text(''.join(json.dumps(r) + '\n' if r is not None else 'not json\n'
                                                        for r in self.records()), encoding='utf-8')
            run = [sys.executable, '-I', '-B', str(HERE / 'replay_corpus.py')]
            built = subprocess.run(run + ['build', '--requests', str(tmp / 'requests.jsonl'), '--out', str(tmp / 'c.json.gz')],
                                   capture_output=True, text=True, timeout=60)
            self.assertEqual(built.returncode, 0, built.stderr)
            self.assertEqual(json.loads(built.stdout)['conversations'], 4)
            first = (tmp / 'c.json.gz').read_bytes()
            subprocess.run(run + ['build', '--requests', str(tmp / 'requests.jsonl'), '--out', str(tmp / 'c.json.gz')],
                           capture_output=True, timeout=60, check=True)
            self.assertEqual((tmp / 'c.json.gz').read_bytes(), first)  # same input, same bytes
            packed = subprocess.run(run + ['pack', '--in', str(tmp / 'c.json.gz'), '--out', str(tmp / 'c.b64')],
                                    capture_output=True, text=True, timeout=60)
            self.assertEqual(json.loads(packed.stdout)['kind'], 'corpus')
            text = (tmp / 'c.b64').read_bytes()
            self.assertTrue(text.startswith(b'H4sI'))
            self.assertEqual(json.loads(gzip.decompress(base64.b64decode(text))), json.loads(gzip.decompress(first)))
            stats = subprocess.run(run + ['stats', str(tmp / 'c.b64')], capture_output=True, text=True, timeout=60)
            self.assertEqual(json.loads(stats.stdout)['requests'], 10)
            (tmp / 'none.jsonl').write_text(json.dumps(rec(1, 'warmup', None, [USER])) + '\n', encoding='utf-8')
            empty = subprocess.run(run + ['build', '--requests', str(tmp / 'none.jsonl'), '--out', str(tmp / 'n.gz')],
                                   capture_output=True, text=True, timeout=60)
            self.assertEqual(empty.returncode, 2)
            (tmp / 'bad.b64').write_text('this is not base64 at all!', encoding='utf-8')
            bad = subprocess.run(run + ['pack', '--in', str(tmp / 'bad.b64'), '--out', str(tmp / 'x')],
                                 capture_output=True, text=True, timeout=60)
            self.assertEqual(bad.returncode, 2)


# --- A fake vLLM -----------------------------------------------------------------------------------
class FakeVllm:
    """Streams chat completions as chunked server-sent events, picks the answer from the last message
    (`say-...` keywords), serves /metrics and /v1/models, and records what it saw."""

    def __init__(self, delay=0.01, drop_acceptance_after=None, host='127.0.0.1', prefix='', echo=False, batch_delay=0):
        # prefix: the path the fake serves under (a remote endpoint behind a path). echo: the fake writes the
        # Host header, the path and the Authorization header it got into its error bodies and model list, the
        # way a careless proxy might, so a test can see that the client never passes them on.
        self.delay, self.drop_after, self.prefix, self.echo = delay, drop_acceptance_after, prefix, echo
        self.batch_delay = batch_delay
        self.lock = threading.Lock()
        self.bodies, self.spans, self.paths, self.auth = [], [], [], []
        self.active = self.max_active = self.metrics_calls = self.connections = 0
        self.counters = {'prompt': 0.0, 'gen': 0.0, 'drafts': 0.0, 'accepted': 0.0}
        fake = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.1'

            def log_message(self, *args):
                pass

            def setup(self):  # one per connection the fake accepted
                super().setup()
                with fake.lock:
                    fake.connections += 1

            def plain(self, status, body, ctype='application/json'):
                data = body.encode('utf-8')
                self.send_response(status)
                self.send_header('Content-Type', ctype)
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def route(self):
                with fake.lock:
                    fake.paths.append(self.path)
                    fake.auth.append(self.headers.get('Authorization'))
                if not self.path.startswith(fake.prefix + '/'):
                    return None
                return self.path[len(fake.prefix):]

            def seen(self):
                return f"host {self.headers.get('Host')} path {self.path} auth {self.headers.get('Authorization')}"

            def do_GET(self):
                path = self.route()
                if path == '/metrics':
                    self.plain(200, fake.metrics_text(), 'text/plain')
                elif path == '/v1/models':
                    root = self.seen() if fake.echo else '/models/qwen4'
                    self.plain(200, json.dumps({'data': [{'id': MODEL, 'root': root}]}))
                else:
                    self.plain(404, json.dumps({'message': self.seen()}) if fake.echo else '{}')

            def do_POST(self):
                path = self.route()
                body = json.loads(self.rfile.read(int(self.headers.get('Content-Length', 0))))
                if path != '/v1/chat/completions':
                    return self.plain(404, json.dumps({'message': self.seen()}) if fake.echo else '{}')
                began = time.monotonic()
                with fake.lock:
                    fake.active += 1
                    fake.max_active = max(fake.max_active, fake.active)
                    fake.bodies.append(body)
                try:
                    fake.answer(self, body, self.seen())
                finally:
                    with fake.lock:
                        fake.active -= 1
                        fake.spans.append((body['messages'][0]['content'], began, time.monotonic()))

        self.server = http.server.ThreadingHTTPServer((host, 0), Handler)
        self.server.daemon_threads = True
        self.server.handle_error = lambda request, address: None  # a client that hung up is expected here
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.port = self.server.server_address[1]
        self.url = f'http://{host}:{self.port}'

    def close(self):
        self.server.shutdown()
        self.server.server_close()

    def metrics_text(self):
        with self.lock:
            self.metrics_calls += 1
            low = self.drop_after is not None and self.metrics_calls > self.drop_after
            c = self.counters
            c['prompt'] += 50000
            c['gen'] += 3000
            c['drafts'] += 10000
            c['accepted'] += 2000 if low else 7600
            running = self.active
        labels = '{engine="0",model_name="qwen4-35b-a3b"}'
        return '\n'.join([
            '# HELP vllm:num_requests_running Running.', '# TYPE vllm:num_requests_running gauge',
            f'vllm:num_requests_running{labels} {running}', f'vllm:num_requests_waiting{labels} 0',
            f'vllm:kv_cache_usage_perc{labels} 0.12', f'vllm:prompt_tokens_total{labels} {c["prompt"]}',
            f'vllm:prompt_tokens_created{labels} 1765000000.0', f'vllm:prompt_tokens_cached_total{labels} {c["prompt"] * 0.9}',
            f'vllm:generation_tokens_total{labels} {c["gen"]}', f'vllm:spec_decode_num_drafts_total{labels} {c["drafts"]}',
            f'vllm:spec_decode_num_draft_tokens_total{labels} {c["drafts"]}',
            f'vllm:spec_decode_num_accepted_tokens_total{labels} {c["accepted"]}', ''])

    def answer(self, handler, body, seen=''):
        last = body['messages'][-1].get('content') or ''
        if not body.get('stream'):
            time.sleep(self.batch_delay)
            return handler.plain(200, json.dumps({
                'id': 'b', 'object': 'chat.completion', 'model': MODEL,
                'choices': [{'index': 0, 'message': {'role': 'assistant', 'content': 'A'}, 'finish_reason': 'length',
                             'logprobs': {'content': [{'token': 'A', 'logprob': -0.1,
                                                       'top_logprobs': [{'token': 'A', 'logprob': -0.1}, {'token': 'B', 'logprob': -2.4}]}]}}],
                'usage': {'prompt_tokens': 50, 'completion_tokens': 1, 'total_tokens': 51}}))
        if 'say-500' in last:
            return handler.plain(500, json.dumps({'object': 'error', 'message': 'engine fell over' +
                                                  (f' ({seen})' if self.echo else '')}))
        handler.send_response(200)
        handler.send_header('Content-Type', 'text/event-stream')
        handler.send_header('Transfer-Encoding', 'chunked')
        handler.end_headers()

        def send(data):
            handler.wfile.write(b'%x\r\n%s\r\n' % (len(data), data))
            handler.wfile.flush()

        def event(delta=None, finish=None, usage=None):
            obj = {'id': 'x', 'object': 'chat.completion.chunk', 'model': MODEL,
                   'choices': [] if usage else [{'index': 0, 'delta': delta or {}, 'finish_reason': finish}]}
            if usage:
                obj['usage'] = usage
            send(b'data: ' + json.dumps(obj).encode('utf-8') + b'\n\n')
            time.sleep(self.delay)

        event({'role': 'assistant', 'content': ''})
        finish = 'stop'
        if 'say-garble' in last:
            event({'content': 'Let me fix it. '})
            for _ in range(5):
                event({'content': '!' * 500})
        elif 'say-tool' in last:
            event({'reasoning': 'I list the files.'})
            event({'tool_calls': [{'index': 0, 'id': 'c', 'type': 'function', 'function': {'name': 'bash', 'arguments': '{"command": '}}]})
            event({'tool_calls': [{'index': 0, 'function': {'arguments': '"ls"}'}}]})
            finish = 'tool_calls'
        elif 'say-badtool' in last:
            event({'tool_calls': [{'index': 0, 'id': 'c', 'type': 'function', 'function': {'name': 'bash', 'arguments': '{"command": "ls'}}]})
            finish = 'tool_calls'
        elif 'say-salad' in last:
            event({'content': 'ationally de la gente svoikh kap Tomorrow '})
            event({'content': '的人 своих กับ 를 بت من '
                              'дом ข้อ 한국 وال 你好 мир คน'})
        elif 'say-cut' in last:
            event({'content': 'half an answer'})
            handler.wfile.write(b'0\r\n\r\n')  # the body ends without [DONE]
            return
        else:
            event({'reasoning_content': 'Thinking about '})
            event({'reasoning_content': 'the step.'})
            event({'content': 'Step done: '})
            event({'content': last[:40]})
        event(finish=finish)
        event(usage={'prompt_tokens': 100, 'completion_tokens': 20, 'total_tokens': 120,
                     'prompt_tokens_details': {'cached_tokens': 80}})
        send(b'data: [DONE]\n\n')
        handler.wfile.write(b'0\r\n\r\n')


def replay_records():
    """A request log: task A with two attempts and a test writer, task B with one attempt."""
    plans = {'taskA.a1': ['out', 'say-garble', 'say-tool', 'out', 'say-500'],
             'taskA.a2': ['say-badtool', 'out', 'say-cut', 'out'],
             'taskA.w1': ['out', 'say-tool', 'out'],
             'taskB.a1': ['say-salad', 'out', 'out', 'out', 'out', 'out']}
    records, seq, last = [], 0, {}
    for step in range(6):
        for task, outputs in plans.items():
            if step > len(outputs):
                continue
            seq += 1
            if step == 0:
                records.append(rec(seq, task, None, [{'role': 'system', 'content': f'conv:{task}'}, USER]))
            else:
                records.append(rec(seq, task, last[task], turn(step, outputs[step - 1] + f' {task} {step}')))
            last[task] = seq
    return records


def packed(obj):
    raw = json.dumps(obj).encode('utf-8')
    return base64.b64encode(gzip.compress(raw)) + b'\n'


class ClientFiles(unittest.TestCase):
    """The corpus, the batch and a results folder in a temporary folder, and fake vLLMs closed after each test."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = pathlib.Path(self.tmp.name)
        self.corpus = corpus_tool.build(replay_records(), source='requests.jsonl')
        (self.dir / 'corpus.b64').write_bytes(packed(self.corpus))
        self.batch = [{'id': f'pair-{i}', 'body': {'model': MODEL, 'messages': [{'role': 'user', 'content': f'Which? {i}'}],
                                                   'max_tokens': 1, 'temperature': 0, 'logprobs': True, 'top_logprobs': 20,
                                                   'chat_template_kwargs': {'enable_thinking': False}}} for i in range(3)]
        (self.dir / 'batch.b64').write_bytes(packed(self.batch))
        (self.dir / 'results').mkdir()
        self.fakes = []

    def tearDown(self):
        for fake in self.fakes:
            fake.close()
        self.tmp.cleanup()

    def fake(self, **kw):
        fake = FakeVllm(**kw)
        self.fakes.append(fake)
        return fake

    def client_args(self, url, *extra):
        return [sys.executable, '-I', '-B', str(CLIENT), *(['--url', url] if url else []), '--model', MODEL, '--label', 'test run',
                '--corpus-json', str(self.dir / 'corpus.b64'), '--out', str(self.dir / 'result.json'),
                '--results-dir', str(self.dir / 'results'), '--allow-fewer', '--seed', '7', *extra]

    def result(self):
        path = self.dir / 'result.json'
        return json.loads(path.read_text(encoding='utf-8')) if path.exists() else None

    def run_client(self, url, *extra, timeout=120, env=None):
        done = subprocess.run(self.client_args(url, *extra), capture_output=True, text=True, timeout=timeout,
                              env=env if env is not None else {**os.environ, 'VLLM_API_KEY': 'local-test-key-0123456789'})
        return done, self.result()


class Client(ClientFiles):
    @unittest.skipIf(os.name == 'nt', 'Windows ends a child process without running its signal handler')
    def test_sigterm_still_writes_the_result(self):
        fake = self.fake(delay=0.05)
        proc = subprocess.Popen(self.client_args(fake.url, '--requests', '500', '--concurrency', '3', '--metrics-every-s', '0.1'),
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            self.assertIn('LEVEL_JSON', proc.stdout.readline())
            time.sleep(1.0)
            proc.send_signal(signal.SIGTERM)
            _, err = proc.communicate(timeout=60)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.communicate()
        self.assertEqual(proc.returncode, 0, err)
        result = self.result()
        self.assertEqual(result['state'], 'stopped')
        self.assertLess(result['counts']['done'], 500)
        self.assertEqual(result['counts']['done'], result['answersLines'])

    def test_replay_end_to_end(self):
        fake = self.fake(delay=0.01, drop_acceptance_after=8)
        done, result = self.run_client(fake.url, '--requests', '60', '--concurrency', '4', '--max-tokens', '64',
                                       '--metrics-every-s', '0.05', '--backoff-max-s', '0.2',
                                       '--batch-gz-b64', str(self.dir / 'batch.b64'))
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(result['state'], 'done')
        counts = result['counts']
        # A failed request does not count toward the target: the run draws more until 60 answers are checked.
        self.assertGreater(counts['errors'], 0)
        self.assertEqual((counts['checked'], counts['done']), (60, 60 + counts['errors']))
        self.assertEqual(counts['ok'] + counts['errors'], counts['done'])
        self.assertEqual(counts['clean'] + counts['flagged'], counts['checked'])
        self.assertTrue(counts['targetMet'] is True)
        self.assertEqual(counts['errorAllowance'], 20)
        self.assertEqual(set(result['errorsByKind']), {'http_500', 'incomplete'})
        self.assertGreaterEqual(result['byRule'].get('char_run', 0), 1)
        self.assertGreaterEqual(result['byRule'].get('tool_call', 0), 1)
        self.assertGreaterEqual(result['byRule'].get('salad', 0), 1)
        garbled = [f for f in result['flagged'] if any(r['rule'] == 'char_run' for r in f['reasons'])]
        self.assertTrue(garbled and garbled[0]['full'])
        self.assertEqual(garbled[0]['answer']['content'], 'Let me fix it. ' + '!' * 2500)
        self.assertEqual(garbled[0]['ref']['conversation'], 'taskA.a1')
        self.assertLessEqual(len(result['cleanSample']), rc.CLEAN_SAMPLE)
        for entry in result['cleanSample']:
            self.assertEqual(integrity.check_answer(entry['answer'], None)['verdict'], 'clean')
        # Every replayed body: streamed, capped, the served model, the recorded prefix, no n.
        replayed = [b for b in fake.bodies if b.get('stream')]
        self.assertEqual(len(replayed), counts['done'])
        for body in replayed:
            self.assertEqual((body['model'], body['max_tokens'], body['stream_options'], body['temperature']),
                             (MODEL, 64, {'include_usage': True}, 0.6))
            self.assertNotIn('n', body)
            self.assertEqual(body['tools'], [BASH])
        self.assertLessEqual(fake.max_active, 4)
        # The attempts of task A ran side by side.
        spans = [(name, a, b) for name, a, b in fake.spans if name.startswith('conv:taskA')]
        overlap = any(n1 != n2 and a1 < b2 and a2 < b1 for n1, a1, b1 in spans for n2, a2, b2 in spans)
        self.assertTrue(overlap)
        # Batch: sent as given (not streamed), answered in full with logprobs.
        batch = result['batch']
        self.assertEqual((batch['items'], batch['ok'], batch['errors']), (3, 3, 0))
        self.assertEqual([r['id'] for r in batch['responses']], ['pair-0', 'pair-1', 'pair-2'])
        self.assertIn('top_logprobs', json.dumps(batch['responses'][0]['response']))
        # Metrics: a series, and an alarm once the acceptance dropped.
        series = result['metrics']['series']
        self.assertGreaterEqual(len(series), 9, 'the run was too short for the metrics windows')
        self.assertEqual(series[0]['acceptance'], 0.76)
        self.assertGreaterEqual(len(result['metrics']['alarms']), 1)
        self.assertIn('LEVEL_JSON', done.stdout)
        # Latency and throughput.
        self.assertEqual(result['latencyMs']['total']['n'], counts['ok'])
        self.assertEqual(result['throughput']['outputTokens'], 20 * counts['ok'])
        # The answers file holds every request and scans to the same verdicts; the key never shows.
        self.assertEqual(result['answersFile'], 'replay/test-run-answers.jsonl.gz')
        answers = self.dir / 'results' / result['answersFile']
        scanned = integrity.scan(answers)
        self.assertEqual(scanned['counts']['flagged'], counts['flagged'])
        self.assertEqual(scanned['counts']['answers'] + scanned['counts']['noAnswer'], counts['done'])
        copied = json.loads((self.dir / 'results' / 'replay' / 'test-run-result.json').read_text(encoding='utf-8'))
        self.assertEqual((copied['state'], copied['counts']), (result['state'], result['counts']))
        self.assertNotIn('local-test-key', (self.dir / 'result.json').read_text(encoding='utf-8') + done.stdout + done.stderr)
        # A second run with the same label keeps the first answers file.
        done, result = self.run_client(fake.url, '--requests', '3', '--concurrency', '2', '--metrics-every-s', '0.05')
        self.assertNotEqual(result['answersFile'], 'replay/test-run-answers.jsonl.gz')
        self.assertTrue(answers.exists())

    def test_server_down(self):
        sock = socket.socket()
        sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]
        sock.close()
        done, result = self.run_client(f'http://127.0.0.1:{port}', '--requests', '4', '--concurrency', '2',
                                       '--metrics-every-s', '0.05', '--backoff-max-s', '0.05', '--max-errors', '3',
                                       '--batch-gz-b64', str(self.dir / 'batch.b64'))
        self.assertEqual(done.returncode, 0, done.stderr)
        # Failed requests are replaced, but only up to --max-errors more: then the run ends and says why.
        counts = result['counts']
        self.assertEqual((result['state'], counts['done'], counts['ok'], counts['checked'], counts['targetMet']),
                         ('error_limit', 7, 0, 0, False))
        self.assertEqual(result['errorsByKind'], {'connect': 7})
        self.assertEqual(result['batch']['errors'], 3)
        self.assertGreater(result['metrics']['fetchErrors'], 0)
        self.assertIn('error', result['served'])

    def test_deadline_stops_drawing(self):
        fake = self.fake(delay=0.05)
        done, result = self.run_client(fake.url, '--requests', '500', '--concurrency', '2', '--max-minutes', '0.01',
                                       '--drain-minutes', '0.01', '--metrics-every-s', '0.1')
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(result['state'], 'deadline')
        self.assertLess(result['counts']['done'], 500)

    def test_the_deadline_also_ends_the_batch(self):
        # A batch used to run to its end however long it took: --max-minutes only held for the replay.
        items = [dict(self.batch[0], id=f'pair-{i}') for i in range(200)]
        (self.dir / 'long.b64').write_bytes(packed(items))
        fake = self.fake(batch_delay=0.1)
        for when, requests in (('before', '500'), ('after', '1')):
            with self.subTest(when=when):
                done, result = self.run_client(fake.url, '--requests', requests, '--concurrency', '2', '--max-minutes', '0.03',
                                               '--drain-minutes', '0.01', '--metrics-every-s', '0.1', '--batch-when', when,
                                               '--batch-gz-b64', str(self.dir / 'long.b64'))
                self.assertEqual(done.returncode, 0, done.stderr)
                self.assertEqual(result['state'], 'deadline')
                batch = result['batch']
                self.assertGreater(batch['ok'], 0)
                self.assertLess(batch['ok'], 100)
                self.assertLess(batch['seconds'], 8)
                self.assertEqual(len(batch['responses']), 200, 'every item has an entry')
                self.assertEqual(batch['responses'][-1]['error']['kind'], 'not_sent')
        # A batch call that hangs is cut off after the drain time.
        stuck = self.fake(batch_delay=20)
        done, result = self.run_client(stuck.url, '--requests', '5', '--concurrency', '2', '--max-minutes', '0.02',
                                       '--drain-minutes', '0.02', '--metrics-every-s', '0.1',
                                       '--batch-gz-b64', str(self.dir / 'batch.b64'))
        self.assertEqual((done.returncode, result['state'], result['batch']['ok']), (0, 'deadline', 0))
        self.assertLess(result['batch']['seconds'], 15)

    def test_inputs(self):
        done, result = self.run_client('http://127.0.0.1:9', '--check-inputs', '--batch-gz-b64', str(self.dir / 'batch.b64'))
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual((result['state'], result['corpus']['conversations'], result['batch']['items']), ('inputs_ok', 4, 3))
        self.assertEqual(list((self.dir / 'results').iterdir()), [])
        plain = self.dir / 'corpus.json'
        plain.write_text(json.dumps(self.corpus), encoding='utf-8')
        done, result = self.run_client('http://127.0.0.1:9', '--check-inputs', '--corpus-gz-b64', str(self.dir / 'corpus.b64'))
        self.assertEqual(result['corpus']['requests'], sum(len(c['requests']) for c in self.corpus['conversations']))
        (self.dir / 'corpus.b64').write_bytes(packed({'schema': 'factory.replay.corpus/1', 'conversations': [
            {'id': 'x', 'messages': [USER], 'params': {}, 'requests': [{'prefix': 2}]}]}))
        done, result = self.run_client('http://127.0.0.1:9', '--check-inputs')
        self.assertEqual((done.returncode, result['state']), (2, 'input_error'))
        (self.dir / 'corpus.b64').write_bytes(packed(self.corpus))
        (self.dir / 'bad.b64').write_bytes(packed({'not': 'a list'}))
        done, result = self.run_client('http://127.0.0.1:9', '--check-inputs', '--batch-gz-b64', str(self.dir / 'bad.b64'))
        self.assertEqual(done.returncode, 2)
        # A batch item that names another model than the bench serves would get a 404 for every judge prompt in the
        # paid run: the free check refuses it, naming the item. An item without a model gets the bench's.
        wrong = [dict(item, body=dict(item['body'])) for item in self.batch]
        wrong[1]['body']['model'] = 'another-model'
        del wrong[2]['body']['model']
        (self.dir / 'wrong.b64').write_bytes(packed(wrong))
        done, result = self.run_client('http://127.0.0.1:9', '--check-inputs', '--batch-gz-b64', str(self.dir / 'wrong.b64'))
        self.assertEqual((done.returncode, result['state']), (2, 'input_error'))
        self.assertIn("'pair-1'", result['error'])
        self.assertIn(MODEL, result['error'])
        del wrong[1]['body']['model']
        (self.dir / 'wrong.b64').write_bytes(packed(wrong))
        done, result = self.run_client('http://127.0.0.1:9', '--check-inputs', '--batch-gz-b64', str(self.dir / 'wrong.b64'))
        self.assertEqual((done.returncode, result['state']), (0, 'inputs_ok'), done.stderr)
        done = subprocess.run([sys.executable, '-I', '-B', str(CLIENT), '--url', 'http://127.0.0.1:9', '--model', MODEL,
                               '--label', 'x', '--corpus-json', str(self.dir / 'corpus.b64'), '--requests', '10'],
                              capture_output=True, text=True, timeout=60)
        self.assertEqual(done.returncode, 2)
        self.assertIn('at least 5000', done.stderr)

    def test_the_documented_check_inputs_command_works(self):
        # The free local check exactly as the client's own help and selfhost/README.md show it, with this test's files
        # under the names the docs use (the judge batch is written as batch.json.gz.b64).
        readme = (HERE.parent / 'README.md').read_text(encoding='utf-8')
        files = {'corpus.b64': str(self.dir / 'corpus.b64'), 'batch.json.gz.b64': str(self.dir / 'batch.b64'),
                 'check.json': str(self.dir / 'check.json')}
        for source, doc in (('replay_client.py', rc.__doc__), ('README.md', readme)):
            with self.subTest(source):
                start = doc.index('replay_client.py --check-inputs')
                end = doc.index('check.json', start) + len('check.json')
                words = doc[start:end].replace('\r\n', '\n').replace('\\\n', ' ').split()[1:]
                self.assertEqual(set(files) - set(words), set(), 'the command names the corpus, the batch and the result')
                (self.dir / 'check.json').unlink(missing_ok=True)
                done = subprocess.run([sys.executable, '-I', '-B', str(CLIENT), *[files.get(word, word) for word in words]],
                                      capture_output=True, text=True, timeout=60)
                self.assertEqual(done.returncode, 0, done.stderr)
                result = json.loads((self.dir / 'check.json').read_text(encoding='utf-8'))
                self.assertEqual((result['state'], result['batch']['items']), ('inputs_ok', 3))


class ClientParts(unittest.TestCase):
    def test_request_params(self):
        params = {'model': 'other', 'messages': [], 'max_completion_tokens': 100, 'n': 3, 'stream': False,
                  'stream_options': None, 'temperature': 0.7, 'tools': [BASH]}
        self.assertEqual(rc.request_params(params, MODEL, 8192),
                         {'temperature': 0.7, 'tools': [BASH], 'model': MODEL, 'stream': True,
                          'stream_options': {'include_usage': True}, 'max_tokens': 100})
        self.assertEqual(rc.request_params({'max_tokens': 32768}, MODEL, 8192)['max_tokens'], 8192)
        self.assertEqual(rc.request_params({}, MODEL, 8192)['max_tokens'], 8192)

    def test_collector(self):
        c = rc.Collector()
        for event in [
            {'choices': [{'index': 0, 'delta': {'role': 'assistant', 'content': ''}}]},
            {'choices': [{'index': 0, 'delta': {'reasoning_content': 'ab', 'reasoning': 'ab'}}]},
            {'choices': [{'index': 0, 'delta': {'content': 'x'}}, {'index': 1, 'delta': {'content': 'other choice'}}]},
            {'choices': [{'index': 0, 'delta': {'tool_calls': [{'index': 1, 'function': {'name': 'b', 'arguments': '{}'}},
                                                               {'index': 0, 'function': {'name': 'a', 'arguments': '{"k"'}}]}}]},
            {'choices': [{'index': 0, 'delta': {'tool_calls': [{'index': 0, 'function': {'arguments': ': 1}'}}]}, 'finish_reason': 'tool_calls'}]},
            {'choices': [], 'usage': {'completion_tokens': 5}},
        ]:
            c.feed(event)
        self.assertEqual(c.answer(), {'content': 'x', 'reasoning': 'ab', 'finish_reason': 'tool_calls',
                                      'tool_calls': [{'name': 'a', 'arguments': '{"k": 1}'}, {'name': 'b', 'arguments': '{}'}]})
        self.assertEqual(c.usage, {'completion_tokens': 5})
        with self.assertRaises(rc.StreamError):
            rc.Collector().feed({'error': {'message': 'boom'}})
        with self.assertRaises(rc.StreamError):
            rc.Collector().feed({'object': 'error', 'message': 'boom'})

    def test_plan_waves(self):
        corpus = corpus_tool.build(replay_records())
        convs = [rc.Conversation(i, c, MODEL, 64) for i, c in enumerate(corpus['conversations'])]
        waves = rc.plan_waves(convs, seed=3, concurrency=2)
        first = [next(waves) for _ in range(6)]
        for wave in first:
            self.assertEqual(len({conv.group for conv, _, _ in wave}), 1)
            self.assertLessEqual(len(wave), 2)
        self.assertEqual(sorted(conv.id for wave in first[:3] for conv, _, _ in wave),
                         ['taskA.a1', 'taskA.a2', 'taskA.w1', 'taskB.a1'])
        self.assertTrue(all(start == 0 for wave in first[:3] for _, start, number in wave if number == 0))
        again = rc.plan_waves(convs, seed=3, concurrency=2)
        self.assertEqual([[(c.id, s, n) for c, s, n in next(again)] for _ in range(6)],
                         [[(c.id, s, n) for c, s, n in wave] for wave in first])
        # Bodies are the recorded prefix with the replay params; contexts carry tools and scripts.
        conv = next(c for c in convs if c.id == 'taskB.a1')
        body = json.loads(conv.body(1))
        self.assertEqual((len(body['messages']), body['max_tokens'], body['stream']), (4, 64, True))
        self.assertEqual(conv.requests[1][2], {'request_scripts': [], 'tools': ['bash']})

    def test_context_reads_control_characters_of_earlier_messages(self):
        # A tool output with ANSI colours: its ESC characters are new to the request only from the turn that carries it.
        raw = {'id': 't.a1', 'group': 't', 'params': PARAMS,
               'messages': [SYS, USER] + turn(1, '\x1b[31mFAILED\x1b[0m test_one') + [{'role': 'user', 'content': 'go on'}],
               'requests': [{'prefix': 2}, {'prefix': 5}]}
        conv = rc.Conversation(0, raw, MODEL, 64)
        self.assertEqual([r[2]['request_scripts'] for r in conv.requests], [[], ['control']])
        self.assertIn('\\u001b[31mFAILED', conv.body(1).decode('utf-8'))

    def test_percentiles_and_cut(self):
        self.assertEqual(rc.percentiles(list(range(1, 101))), {'n': 100, 'p50': 50, 'p90': 90, 'p99': 99, 'max': 100, 'mean': 50.5})
        self.assertIsNone(rc.percentiles([]))
        text = 'a' * 100 + 'b' * 100
        self.assertEqual(rc.cut(text, 10, 10), 'a' * 10 + '\n[... 180 characters cut ...]\n' + 'b' * 10)
        self.assertEqual(rc.cut('short', 10, 10), 'short')


class Settings(unittest.TestCase):
    """agents.py and qwen4_bench.py import Modal; a stand-in module takes its place here."""

    EXPECTED = ['--max-model-len', '524288', '--gpu-memory-utilization', '0.9', '--kv-cache-dtype', 'nvfp4',
                '--max-num-seqs', '512', '--enable-prefix-caching', '--enable-auto-tool-choice',
                '--tool-call-parser', 'qwen4', '--reasoning-parser', 'qwen4',
                '--default-chat-template-kwargs', '{"enable_thinking": true}',
                '--attention-config.indexer_kv_dtype', 'fp8', '--max-num-batched-tokens', '16384',
                '--language-model-only', '--enable-prompt-tokens-details']
    MTP1 = ['--speculative-config', '{"method": "mtp", "num_speculative_tokens": 1, "index_share_for_mtp_iteration": true}']
    FP16_SR = ['--mamba-ssm-cache-dtype', 'float16', '--enable-mamba-cache-stochastic-rounding', '--mamba-cache-philox-rounds', '5']

    def fresh(self, name, fake):
        for module in ('agents', 'qwen4_bench', 'sweep'):
            sys.modules.pop(module, None)
        sys.modules['modal'] = fake
        return __import__(name)

    def test_p1_settings_match_the_deployment(self):
        with mock.patch.dict(sys.modules):
            agents = self.fresh('agents', mock.MagicMock())
            s = agents.SETTINGS
            self.assertEqual(s['p1-mtp1-fp16']['args'], self.EXPECTED + ['--async-scheduling'] + self.FP16_SR + self.MTP1)
            self.assertEqual(s['p1-mtp1-fp16-sync']['args'], self.EXPECTED + self.FP16_SR + self.MTP1)
            self.assertEqual(s['p1-fp16-sync']['args'], self.EXPECTED + self.FP16_SR)
            self.assertEqual(s['p1-mtp1-fp16nosr-sync']['args'], self.EXPECTED + ['--mamba-ssm-cache-dtype', 'float16'] + self.MTP1)
            self.assertIn('agents-mtp1-fp16', s)  # the older settings stay
            # The deployment's vLLM environment too: its image allows a context above the model's own (app.py) and the
            # profile sets OMP_NUM_THREADS; without the first, vLLM may refuse --max-model-len 524288 at start.
            app = (HERE.parent / 'modal' / 'app.py').read_text(encoding='utf-8')
            self.assertIn("'VLLM_ALLOW_LONG_MAX_MODEL_LEN': '1'", app)
            for name in ('p1-mtp1-fp16', 'p1-mtp1-fp16-sync', 'p1-fp16-sync', 'p1-mtp1-fp16nosr-sync'):
                self.assertEqual(s[name].get('env'), {'VLLM_ALLOW_LONG_MAX_MODEL_LEN': '1', 'OMP_NUM_THREADS': '1'}, name)

    def env_without_app(self, app=None):
        env = {k: v for k, v in os.environ.items() if k != 'QWEN4_BENCH_APP'}
        if app is not None:
            env['QWEN4_BENCH_APP'] = app
        return env

    def run_agents(self, tmp, setting, extra=(), app=None, script=CLIENT):
        """agents.main() with a stand-in Modal. Returns (SystemExit or None, printed lines, agents module)."""
        (tmp / 'corpus.b64').write_text('H4sI', encoding='utf-8')
        argv = ['agents.py', '--name', 'x', '--setting', setting, '--script', str(script),
                '--corpus-json', str(tmp / 'corpus.b64'), *map(str, extra)]
        printed = []
        with mock.patch.dict(os.environ, self.env_without_app(app), clear=True), mock.patch.dict(sys.modules), \
                mock.patch.object(sys, 'argv', argv), \
                mock.patch('builtins.print', lambda *a, **k: printed.append(' '.join(map(str, a)))):
            agents = self.fresh('agents', mock.MagicMock())
            agents.qb.Bench.return_value.client_start.remote.return_value = {'name': 'x', 'started': {'ok': False}}
            agents.qb.Bench.return_value.client_poll.remote.return_value = {'state': 'exited 0'}
            try:
                agents.main()
            except SystemExit as refused:
                return refused, printed, agents
        return None, printed, agents

    def assert_refused_before_paying(self, result, words):
        refused, printed, agents = result
        self.assertIsInstance(refused, SystemExit)
        self.assertIn(words, str(refused.code))
        self.assertFalse(agents.qb.app.run.called, 'no Modal app may start')
        self.assertFalse(agents.qb.Bench.return_value.client_start.remote.called)

    def test_p1_runs_are_named_for_the_watchdog_and_carry_their_own_budget(self):
        # A forgotten QWEN4_BENCH_APP named the paid app 'qwen4-bench', which a P1 watchdog rule does not
        # cover, and the only stop left was agents.py's own default budget. The name must start like a
        # P1 qwen4 deployment (p1-qwen4-<hex>), so one rule 'prefix:p1-qwen4' watches both.
        with tempfile.TemporaryDirectory() as tmp:
            tmp = pathlib.Path(tmp)
            good = ['--budget-usd', '9.5', '--out', tmp / 'out']
            for app in (None, '', 'qwen4-bench', 'bench-replay-1', 'p1-bench-replay-1', 'p1-qwne4-bench'):
                with self.subTest(app=app):
                    self.assert_refused_before_paying(self.run_agents(tmp, 'p1-mtp1-fp16', good, app=app), 'QWEN4_BENCH_APP')
            self.assert_refused_before_paying(
                self.run_agents(tmp, 'p1-fp16-sync', ['--out', tmp / 'out'], app='p1-qwen4-bench-test'), '--budget-usd')
            refused, printed, agents = self.run_agents(tmp, 'p1-mtp1-fp16', good, app='p1-qwen4-bench-test')
            self.assertIsNone(refused)
            self.assertTrue(agents.qb.Bench.return_value.client_start.remote.called)
            self.assertIn('app p1-qwen4-bench-test', printed[0])  # the first line names the app, before it starts
            self.assertIn('$9.50', printed[0])
            self.assertEqual(len(list((tmp / 'out').iterdir())), 1)
            # Other settings with another script keep the old defaults.
            script = tmp / 'loadtest.py'
            script.write_text('print(1)\n', encoding='utf-8')
            refused, printed, agents = self.run_agents(tmp, 'agents-mtp1', ['--out', tmp / 'out2'], script=script)
            self.assertIsNone(refused)
            self.assertIn('app qwen4-bench', printed[0])
            self.assertIn('$25.00', printed[0])

    def test_a_replay_record_stays_out_of_the_repository(self):
        # The record holds recorded answers and the judge answers; the default folder is tracked by git.
        with tempfile.TemporaryDirectory() as tmp:
            tmp = pathlib.Path(tmp)
            p1 = dict(app='p1-qwen4-bench-test')
            budget = ['--budget-usd', '9']
            inside = HERE / 'results' / 'p1-refused-test'
            self.assert_refused_before_paying(self.run_agents(tmp, 'p1-mtp1-fp16', budget, **p1), '--out')
            self.assert_refused_before_paying(self.run_agents(tmp, 'agents-mtp1', []), '--out')  # the replay client
            outs = [inside, HERE / '..' / 'bench' / 'results' / 'p1-refused-test', HERE.parents[1]]
            if os.name == 'nt':
                outs.append(pathlib.Path(str(inside).swapcase()))
            for out in outs:
                with self.subTest(out=out):
                    self.assert_refused_before_paying(
                        self.run_agents(tmp, 'p1-mtp1-fp16', budget + ['--out', out], **p1), 'outside')
            self.assertFalse(inside.exists())

    def test_the_record_folder_is_made_before_anything_is_paid(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = pathlib.Path(tmp)
            (tmp / 'file').write_text('x', encoding='utf-8')
            self.assert_refused_before_paying(
                self.run_agents(tmp, 'p1-mtp1-fp16', ['--budget-usd', '9', '--out', tmp / 'file' / 'out'],
                                app='p1-qwen4-bench-test'), '--out')

    def test_the_budget_bounds_the_wait_for_vllm(self):
        # The start call answers only once vLLM is up (up to 27 minutes, about 5 USD), and the budget was first looked
        # at a minute after that.
        with tempfile.TemporaryDirectory() as tmp:
            tmp = pathlib.Path(tmp)
            for budget, minutes in (('1', 60 / 10.77), ('9', 27)):
                _, _, agents = self.run_agents(tmp, 'p1-mtp1-fp16', ['--budget-usd', budget, '--out', tmp / 'out'],
                                               app='p1-qwen4-bench-test')
                given = agents.qb.Bench.return_value.client_start.remote.call_args.kwargs['ready_minutes']
                self.assertAlmostEqual(given, minutes, delta=0.3)

    def test_a_budget_spent_before_the_client_runs_stops_at_once(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp = pathlib.Path(tmp)
            clock = [0.0]

            def started(*_args, **_kwargs):
                clock[0] += 3600.0
                return {'name': 'x', 'client': 'running'}
            real = self.fresh

            def fresh(name, fake):
                agents = real(name, fake)
                agents.qb.Bench.return_value.client_start.remote.side_effect = started
                return agents
            with mock.patch.object(self, 'fresh', fresh), mock.patch('time.monotonic', lambda: clock[0]), \
                    mock.patch('time.sleep', lambda s: clock.__setitem__(0, clock[0] + s)):
                # A client that runs on for ever: only the budget can end this.
                _, printed, agents = self.run_agents(tmp, 'p1-mtp1-fp16', ['--budget-usd', '2', '--out', tmp / 'out'],
                                                     app='p1-qwen4-bench-test')
            self.assertFalse(agents.qb.Bench.return_value.client_poll.remote.called)
            self.assertTrue(agents.qb.Bench.return_value.stop.remote.called)
            self.assertIn('budget reached', ' '.join(printed))

    def test_agents_sends_extra_files(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(sys.modules), \
                mock.patch.dict(os.environ, self.env_without_app('p1-qwen4-bench-test'), clear=True):
            tmp = pathlib.Path(tmp)
            (tmp / 'corpus.b64').write_text('H4sI', encoding='utf-8')
            (tmp / 'batch.b64').write_text('H4sIbatch', encoding='utf-8')
            agents = self.fresh('agents', mock.MagicMock())
            bench = agents.qb.Bench.return_value
            bench.client_start.remote.return_value = {'name': 'x', 'started': {'ok': False}}
            argv = ['agents.py', '--name', 'x', '--setting', 'p1-mtp1-fp16', '--script', str(CLIENT),
                    '--corpus-json', str(tmp / 'corpus.b64'), '--file', str(HERE / 'integrity.py'),
                    '--file', str(tmp / 'batch.b64'), '--out', str(tmp / 'out'), '--max-model-len', '262144',
                    '--budget-usd', '9', '--', '--corpus-gz-b64', 'corpus.json', '--batch-gz-b64', 'batch.b64']
            with mock.patch.object(sys, 'argv', argv), mock.patch('builtins.print'):
                agents.main()
            name, args, env, files, client_argv = bench.client_start.remote.call_args.args
            self.assertEqual(sorted(files), ['batch.b64', 'corpus.json', 'integrity.py', 'replay_client.py'])
            self.assertEqual(files['batch.b64'], 'H4sIbatch')
            self.assertEqual(args[args.index('--max-model-len') + 1], '262144')
            self.assertEqual(client_argv[:3], ['replay_client.py', '--url', 'http://127.0.0.1:8000'])
            self.assertEqual(client_argv[-4:], ['--corpus-gz-b64', 'corpus.json', '--batch-gz-b64', 'batch.b64'])
            self.assertEqual(len(list((tmp / 'out').iterdir())), 1)
            argv[argv.index(str(tmp / 'batch.b64'))] = str(tmp / 'corpus.json')
            with mock.patch.object(sys, 'argv', argv), mock.patch('builtins.print'), self.assertRaises(SystemExit):
                agents.main()

    def test_app_name_from_environment(self):
        for value, expected in ((None, 'qwen4-bench'), ('', 'qwen4-bench'), ('qwen4-bench-p1-s2', 'qwen4-bench-p1-s2')):
            env = {k: v for k, v in os.environ.items() if k != 'QWEN4_BENCH_APP'}
            if value is not None:
                env['QWEN4_BENCH_APP'] = value
            with self.subTest(value), mock.patch.dict(os.environ, env, clear=True), mock.patch.dict(sys.modules):
                fake = mock.MagicMock()
                qb = self.fresh('qwen4_bench', fake)
                fake.App.assert_called_once_with(expected)
                self.assertEqual(qb.APP_NAME, expected)
        with mock.patch.dict(os.environ, {'QWEN4_BENCH_APP': 'bad name!'}), mock.patch.dict(sys.modules), \
                self.assertRaises(SystemExit):
            self.fresh('qwen4_bench', mock.MagicMock())


# --- Remote endpoints: https, and the address and the key from the environment ----------------------
def canary(kind):
    """A random value that must never show up in any output."""
    return f'{kind}{secrets.token_hex(8)}'


def outputs_under(root):
    """(name, text) of every file under `root`, gzip files unpacked."""
    for path in sorted(pathlib.Path(root).rglob('*')):
        if path.is_file():
            data = path.read_bytes()
            if data[:2] == b'\x1f\x8b':
                data = gzip.decompress(data)
            yield path.name, data.decode('utf-8', 'replace')


def loopback_host():
    """A random loopback address (127.x.y.z, never 127.0.0.1) where this computer allows binding to it, so the
    address itself works as a value that must not leak."""
    host = f'127.{random.randint(2, 254)}.{random.randint(1, 254)}.{random.randint(2, 254)}'
    try:
        with socket.socket() as probe:
            probe.bind((host, 0))
        return host
    except OSError:
        return '127.0.0.1'


@contextlib.contextmanager
def no_name_lookups():
    """Refuses every name lookup except the loopback address, so a connection that slipped past a test's stand-in
    fails here instead of asking the network. Yields the names that were refused."""
    lookup, refused = socket.getaddrinfo, []

    def loopback_only(name, *args, **kw):
        if name not in ('127.0.0.1', 'localhost'):
            refused.append(name)
            raise socket.gaierror(socket.EAI_NONAME, 'no name lookups in tests')
        return lookup(name, *args, **kw)
    with mock.patch.object(socket, 'getaddrinfo', loopback_only):
        yield refused


def base_args(*argv):
    return rc.parse_args(['--model', MODEL, '--label', 'x', '--corpus-json', 'corpus.json', *argv])


class EndpointRules(unittest.TestCase):
    """--url (and the address in a --url-env variable): http only as host:port, https with an optional port and path."""

    ACCEPTED = [
        ('http://127.0.0.1:8000', ('http', '127.0.0.1', 8000, '', False)),
        ('http://localhost:8000/', ('http', 'localhost', 8000, '', False)),
        ('http://127.0.0.1', ('http', '127.0.0.1', 80, '', False)),
        ('https://canaryhost.example', ('https', 'canaryhost.example', 443, '', True)),
        ('https://canaryhost.example/', ('https', 'canaryhost.example', 443, '', True)),
        ('https://canaryhost.example:8443', ('https', 'canaryhost.example', 8443, '', True)),
        ('https://CanaryHost.Example/serve/openai', ('https', 'canaryhost.example', 443, '/serve/openai', True)),
        ('https://canaryhost.example:8443/a/b/', ('https', 'canaryhost.example', 8443, '/a/b', True)),
        ('HTTPS://canaryhost.example', ('https', 'canaryhost.example', 443, '', True)),
        ('https://[::1]:8443/x', ('https', '::1', 8443, '/x', True)),
        ('  https://canaryhost.example/x\n', ('https', 'canaryhost.example', 443, '/x', True)),  # a pasted value
        # FACTORY's own endpoint addresses end in /v1 (baseUrls): one trailing /v1 is dropped, since the client adds it.
        ('https://canaryhost.example/v1', ('https', 'canaryhost.example', 443, '', True)),
        ('https://canaryhost.example:8443/serve/V1/', ('https', 'canaryhost.example', 8443, '/serve', True)),
        ('http://127.0.0.1:8000/v1', ('http', '127.0.0.1', 8000, '', False)),
        ('http://127.0.0.1:8000/v1/', ('http', '127.0.0.1', 8000, '', False)),
    ]
    REFUSED = [
        ('', 'http://host:port'),
        ('canaryhost.example:8000', 'http://host:port'),
        ('ftp://canaryhost.example', 'http://host:port'),
        ('wss://canaryhost.example', 'http://host:port'),
        ('http://canaryhost.example:8000/prefix', 'path'),
        ('http://canaryhost.example:8000?x=1', 'query'),
        ('https://canaryhost.example/?x=1', 'query'),
        ('https://canaryhost.example/#top', 'query'),
        ('https://canaryuser:canarypw@canaryhost.example', 'user name'),
        ('https://canarytoken@canaryhost.example', 'user name'),
        ('https://', 'host'),
        ('https:///canarypath', 'host'),
        ('http://:8000', 'host'),
        ('https://canaryhost.example:0', 'port'),
        ('https://canaryhost.example:99999', 'port'),
        ('https://canaryhost.example:abc', 'port'),
        ('https://canaryhost.example/v1/v1', '/v1'),
        ('https://canaryhost.example/serve/v1/V1/', '/v1'),
        ('http://canaryhost.example:8000/prefix/v1', 'path'),
        ('http://canaryhost.example:8000/v1/v1', 'path'),
        ('https://canaryhost.ex ample', 'spaces'),
        ('https://canaryhost.example/a\tb', 'spaces'),
    ]

    def test_accepted_addresses(self):
        for url, (scheme, host, port, prefix, tls) in self.ACCEPTED:
            with self.subTest(url=url):
                ep = rc.parse_endpoint(url, '--url')
                self.assertEqual((ep['scheme'], ep['host'], ep['port'], ep['prefix'], ep['tls']),
                                 (scheme, host, port, prefix, tls))

    def test_refused_addresses_say_why_without_the_address(self):
        for url, why in self.REFUSED:
            with self.subTest(url=url):
                with self.assertRaises(rc.InputError) as refused:
                    rc.parse_endpoint(url, 'the address in REMOTE_URL')
                message = str(refused.exception)
                self.assertIn(why, message)
                self.assertTrue(message.startswith('the address in REMOTE_URL'), message)
                self.assertNotIn('canary', message.lower())

    def test_the_replay_refuses_a_bad_url_before_it_starts(self):
        corpus = corpus_tool.build(replay_records())
        with self.assertRaises(rc.InputError):
            rc.Replay(base_args('--url', 'http://127.0.0.1:8000/prefix'), corpus, 'sha', [])


class EndpointFromEnvironment(unittest.TestCase):
    def parse_fails(self, *argv):
        err = io.StringIO()
        with contextlib.redirect_stderr(err), self.assertRaises(SystemExit) as refused:
            base_args(*argv)
        self.assertEqual(refused.exception.code, 2)
        return err.getvalue()

    def test_exactly_one_of_url_and_url_env(self):
        self.assertIn('--url', self.parse_fails())
        self.assertIn('not allowed with', self.parse_fails('--url', 'http://127.0.0.1:8000', '--url-env', 'REMOTE_URL'))
        # A name that is no variable name (an address given by mistake) is refused without repeating it.
        for flag in ('--url-env', '--key-env'):
            with self.subTest(flag):
                extra = [] if flag == '--url-env' else ['--url', 'http://127.0.0.1:8000']
                printed = self.parse_fails(*extra, flag, 'https://canaryhost.example/canarypath')
                self.assertIn(flag, printed)
                self.assertNotIn('canary', printed)
        self.assertEqual(base_args('--url-env', 'REMOTE_URL', '--key-env', 'REMOTE_KEY').url_env, 'REMOTE_URL')

    def test_address_and_key_from_the_named_variables(self):
        # Both keys are trimmed: a pasted key often ends in a line break, which http.client would refuse in a header.
        env = {'REMOTE_URL': 'https://canaryhost.example:8443/serve\n', 'REMOTE_KEY': ' key-one \n', 'VLLM_API_KEY': ' key-two\r\n'}
        ep = rc.resolve_endpoint(base_args('--url-env', 'REMOTE_URL', '--key-env', 'REMOTE_KEY'), env)
        self.assertEqual((ep['host'], ep['port'], ep['prefix'], ep['tls'], ep['fromEnv'], ep['key']),
                         ('canaryhost.example', 8443, '/serve', True, True, 'key-one'))
        # Without --key-env the key comes from VLLM_API_KEY, as before; without that there is no key.
        self.assertEqual(rc.resolve_endpoint(base_args('--url-env', 'REMOTE_URL'), env)['key'], 'key-two')
        self.assertEqual(rc.resolve_endpoint(base_args('--url-env', 'REMOTE_URL'), {'REMOTE_URL': 'http://h:1'})['key'], '')
        ep = rc.resolve_endpoint(base_args('--url', 'http://127.0.0.1:8000'), env)
        self.assertEqual((ep['fromEnv'], ep['tls'], ep['key']), (False, False, 'key-two'))

    def test_missing_or_bad_variables_are_refused_naming_only_the_variable(self):
        value = canary('canary')
        cases = [
            ({}, ['--url-env', 'REMOTE_URL'], 'REMOTE_URL'),
            ({'REMOTE_URL': '  \n'}, ['--url-env', 'REMOTE_URL'], 'REMOTE_URL'),
            ({'REMOTE_URL': f'http://{value}.example:8000/{value}'}, ['--url-env', 'REMOTE_URL'], 'REMOTE_URL'),
            ({'REMOTE_URL': f'https://{value}:{value}@{value}.example'}, ['--url-env', 'REMOTE_URL'], 'REMOTE_URL'),
            ({'REMOTE_URL': 'https://h.example'}, ['--url-env', 'REMOTE_URL', '--key-env', 'REMOTE_KEY'], 'REMOTE_KEY'),
            ({'REMOTE_URL': 'https://h.example', 'REMOTE_KEY': ''}, ['--url-env', 'REMOTE_URL', '--key-env', 'REMOTE_KEY'],
             'REMOTE_KEY'),
            ({'REMOTE_KEY': f'{value} {value}'}, ['--url', 'http://127.0.0.1:8000', '--key-env', 'REMOTE_KEY'], 'REMOTE_KEY'),
            ({'REMOTE_KEY': f'{value}\r\n{value}'}, ['--url', 'http://127.0.0.1:8000', '--key-env', 'REMOTE_KEY'], 'REMOTE_KEY'),
            ({'VLLM_API_KEY': f'{value}\n{value}'}, ['--url', 'http://127.0.0.1:8000'], 'VLLM_API_KEY'),
        ]
        for env, argv, name in cases:
            with self.subTest(argv=argv, env=sorted(env)):
                with self.assertRaises(rc.InputError) as refused:
                    rc.resolve_endpoint(base_args(*argv), env)
                message = str(refused.exception)
                self.assertIn(name, message)
                self.assertNotIn(value, message)
                self.assertNotIn('canary', message)


class Tls(unittest.TestCase):
    def replay(self, url):
        corpus = corpus_tool.build(replay_records())
        return rc.Replay(base_args('--url', url), corpus, 'sha', [])

    def test_https_connections_check_certificates_and_the_host_name(self):
        conn = self.replay('https://canaryhost.example:8443/serve').new_connection(5)  # not connected yet
        self.assertIsInstance(conn, http.client.HTTPSConnection)
        self.assertEqual((conn.host, conn.port), ('canaryhost.example', 8443))
        context = conn._context
        self.assertIsInstance(context, ssl.SSLContext)
        self.assertEqual(context.verify_mode, ssl.CERT_REQUIRED)
        self.assertTrue(context.check_hostname)
        plain = self.replay('http://127.0.0.1:8000').new_connection(5)
        self.assertNotIsInstance(plain, http.client.HTTPSConnection)
        self.assertIsInstance(plain, http.client.HTTPConnection)

    def test_no_option_turns_certificate_checks_off(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), self.assertRaises(SystemExit):
            rc.parse_args(['--help'])
        text = out.getvalue()
        for flag in ('--url-env', '--key-env', 'https://'):
            self.assertIn(flag, text)
        options = re.findall(r'--[a-z0-9-]+', text)
        for option in options:
            for word in ('insecure', 'verify', 'cert', 'tls', 'ssl', 'no-check'):
                self.assertNotIn(word, option)
        source = CLIENT.read_text(encoding='utf-8')
        for weakening in ('CERT_NONE', '_create_unverified_context', 'check_hostname = False', 'check_hostname=False',
                          'PYTHONHTTPSVERIFY'):
            self.assertNotIn(weakening, source)


class RemoteRoundTrip(ClientFiles):
    """A whole replay with the address and the key read from environment variables holding canary values: the
    requests reach the endpoint with the key, and no canary shows up in any output."""

    def assert_no_canary(self, values, texts):
        for name, text in texts:
            for value in values:
                with self.subTest(output=name, value=value[:12]):
                    self.assertNotIn(value.lower(), text.lower())

    def test_http_round_trip_with_the_address_and_key_from_the_environment(self):
        fake = FakeVllm(delay=0.001, host=loopback_host(), echo=True)
        self.fakes.append(fake)
        key = canary('key')
        env = {k: v for k, v in os.environ.items() if k != 'VLLM_API_KEY'}
        env.update(REPLAY_TEST_URL=fake.url, REPLAY_TEST_KEY=key)
        done, result = self.run_client(None, '--url-env', 'REPLAY_TEST_URL', '--key-env', 'REPLAY_TEST_KEY',
                                       '--requests', '30', '--concurrency', '3', '--metrics-every-s', '0.05',
                                       '--backoff-max-s', '0.05', '--batch-gz-b64', str(self.dir / 'batch.b64'), env=env)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual((result['state'], result['counts']['checked'], result['label']), ('done', 30, 'test-run'))
        self.assertEqual(result['endpoint'], {'fromEnv': True, 'tls': False})
        self.assertEqual(result['batch']['ok'], 3)
        self.assertIn('http_500', result['errorsByKind'])  # the fake echoed the address and the key in those
        self.assertTrue(fake.auth and set(fake.auth) == {'Bearer ' + key})
        host = fake.url.split('//')[1].rsplit(':', 1)[0]
        values = [key, fake.url, f'{host}:{fake.port}'] + ([host] if host != '127.0.0.1' else [])
        self.assert_no_canary(values, [('stdout', done.stdout), ('stderr', done.stderr), *outputs_under(self.dir)])

    def test_https_round_trip_through_a_path_keeps_address_and_key_out_of_every_output(self):
        host, prefix, key = canary('host') + '.example', '/' + canary('path'), canary('key')
        fake = FakeVllm(delay=0.001, prefix=prefix, echo=True)
        self.fakes.append(fake)
        made, connects = [], []

        class StandInTls(http.client.HTTPConnection):
            """Stands in for HTTPSConnection: keeps the asked host (for the Host header) and the TLS context, but
            talks plain http to the fake on this computer."""

            def __init__(self, host, port=None, *, context=None, **kw):
                super().__init__(host, port, **kw)
                made.append((host, port, context))

            def connect(self):
                connects.append(self.host)
                self.sock = socket.create_connection(('127.0.0.1', fake.port), self.timeout)

        out, err = io.StringIO(), io.StringIO()
        handlers = {name: signal.getsignal(getattr(signal, name)) for name in ('SIGTERM', 'SIGINT') if hasattr(signal, name)}
        argv = self.client_args(None, '--url-env', 'REPLAY_TEST_URL', '--key-env', 'REPLAY_TEST_KEY', '--requests', '30',
                                '--concurrency', '3', '--metrics-every-s', '0.05', '--backoff-max-s', '0.05',
                                '--batch-gz-b64', str(self.dir / 'batch.b64'))[4:]
        # The address as FACTORY hands it out (baseUrls end in /v1): the client drops the /v1 and adds its own.
        env = {'REPLAY_TEST_URL': f'https://{host}:8443{prefix}/v1', 'REPLAY_TEST_KEY': key}
        try:
            with mock.patch.dict(os.environ, env), mock.patch.object(http.client, 'HTTPSConnection', StandInTls), \
                    no_name_lookups() as looked_up, contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                code = rc.main(argv)
        finally:
            for name, handler in handlers.items():
                signal.signal(getattr(signal, name), handler)
        result = self.result()
        self.assertEqual(code, 0, err.getvalue())
        self.assertEqual((result['state'], result['counts']['checked']), ('done', 30))
        self.assertEqual(result['endpoint'], {'fromEnv': True, 'tls': True})
        self.assertEqual(result['batch']['ok'], 3)
        self.assertIn('http_500', result['errorsByKind'])
        self.assertTrue(made)
        for asked_host, port, context in made:
            self.assertEqual((asked_host, port), (host.lower(), 8443))
            self.assertEqual((context.verify_mode, context.check_hostname), (ssl.CERT_REQUIRED, True))
        self.assertTrue(all(path.startswith(prefix + '/') for path in fake.paths), fake.paths[:3])
        self.assertIn(prefix + '/v1/chat/completions', fake.paths)
        self.assertIn(prefix + '/metrics', fake.paths)
        # The model list goes over https too (it carries the key), and its answer was read.
        self.assertIn(prefix + '/v1/models', fake.paths)
        self.assertIs(result['served'].get('matches'), True, result['served'])
        # Every connection the endpoint saw came through the https stand-in: none went out as plain http.
        self.assertLessEqual(fake.connections, len(connects))
        self.assertEqual(looked_up, [])
        self.assertEqual(set(fake.auth), {'Bearer ' + key})
        self.assert_no_canary([host, prefix, key], [('stdout', out.getvalue()), ('stderr', err.getvalue()),
                                                    *outputs_under(self.dir)])

    def test_a_refused_variable_never_shows_its_value(self):
        value = canary('canary')
        env = {k: v for k, v in os.environ.items() if k != 'VLLM_API_KEY'}
        for extra, name in (({'REPLAY_TEST_URL': f'http://{value}.example:8000/{value}'}, 'REPLAY_TEST_URL'),
                            ({'REPLAY_TEST_URL': 'https://h.example', 'REPLAY_TEST_KEY': f'{value} {value}'}, 'REPLAY_TEST_KEY')):
            with self.subTest(name):
                (self.dir / 'result.json').unlink(missing_ok=True)
                done, result = self.run_client(None, '--url-env', 'REPLAY_TEST_URL', '--key-env', 'REPLAY_TEST_KEY',
                                               '--check-inputs', env={**env, **extra})
                self.assertEqual((done.returncode, result['state']), (2, 'input_error'))
                self.assertIn(name, result['error'])
                self.assert_no_canary([value], [('stdout', done.stdout), ('stderr', done.stderr), *outputs_under(self.dir)])
        done, result = self.run_client(None, '--url-env', 'REPLAY_TEST_URL', '--check-inputs',
                                       env={**env, 'REPLAY_TEST_URL': f'https://{value}.example/{value}'})
        self.assertEqual((done.returncode, result['state'], result['endpoint']), (0, 'inputs_ok', {'fromEnv': True, 'tls': True}))
        self.assert_no_canary([value], [('stdout', done.stdout), ('stderr', done.stderr), *outputs_under(self.dir)])

    def test_the_documented_remote_command_uses_real_options(self):
        readme = (HERE.parent / 'README.md').read_text(encoding='utf-8').replace('\r\n', '\n')
        start = readme.index('replay_client.py --url-env')
        command = readme[start:readme.index('```', start)].replace('\\\n', ' ').replace('<served model name>', MODEL)
        a = rc.parse_args(command.replace('<private folder>', 'private').split()[1:])
        self.assertEqual((a.url_env, a.key_env, a.url, a.model, a.results_dir, a.out),
                         ('REPLAY_URL', 'REPLAY_KEY', None, MODEL, 'private', 'private/result.json'))

    def test_redaction_covers_messages_that_name_the_host(self):
        # A certificate error names the host it expected; a server may echo the path. Neither reaches an output.
        host, prefix, key = canary('host') + '.example', '/' + canary('path'), canary('key')
        corpus = corpus_tool.build(replay_records())
        # With a port in the address: a certificate error names the host alone, without the port.
        with mock.patch.dict(os.environ, {'REPLAY_TEST_URL': f'https://{host}:8443{prefix}', 'REPLAY_TEST_KEY': key}):
            run = rc.Replay(base_args('--url-env', 'REPLAY_TEST_URL', '--key-env', 'REPLAY_TEST_KEY'), corpus, 'sha', [])
        text = run.redact(f"SSLCertVerificationError: hostname '{host.upper()}' doesn't match; GET https://{host}:443{prefix}/v1 "
                          f"Authorization: Bearer {key} and {key}")
        for value in (host, prefix, key):
            self.assertNotIn(value.lower(), text.lower())
        self.assertIn('SSLCertVerificationError', text)


END = bytes([10, 10])  # the blank line that ends a server-sent event


class StubResponse:
    """A server answer for the redaction tests: a status and a body, read whole, in parts or by line."""

    def __init__(self, status, body):
        self.status, self.body = status, io.BytesIO(body)

    def read(self, n=None):
        return self.body.read() if n is None else self.body.read(n)

    def readline(self):
        return self.body.readline()


class StubConnection:
    def __init__(self, response):
        self.response, self.sock = response, None

    def request(self, *args, **kw):
        pass

    def getresponse(self):
        return self.response

    def close(self):
        pass


class RedactionAtLimits(unittest.TestCase):
    """Error texts are cut to a length limit. The key and an address from the environment are blanked in the whole
    text first, so a value that crosses the limit leaves no part of itself behind."""

    def setUp(self):
        self.host, self.key = canary('host') + '.example', canary('key')
        env = {'REPLAY_TEST_URL': f'https://{self.host}:8443/serve', 'REPLAY_TEST_KEY': self.key}
        with mock.patch.dict(os.environ, env):
            self.run = rc.Replay(base_args('--url-env', 'REPLAY_TEST_URL', '--key-env', 'REPLAY_TEST_KEY',
                                           '--metrics-every-s', '1'), corpus_tool.build(replay_records()), 'sha', [])

    def answer(self, status, body):
        self.run.send = lambda conn, method, path, data, headers: (StubConnection(None), StubResponse(status, body))

    def assert_no_part_of(self, value, text):
        for n in range(6, len(value) + 1):  # a cut keeps the start of a value
            self.assertFalse(value[:n].lower() in text.lower(), f'{n} characters of a hidden value kept')

    def crossing(self, limit):
        """Texts where the key or the host starts 12 characters before `limit` (a plain cut would keep those 12)."""
        for value in (self.key, self.host):
            yield value, 'x' * (limit - 12) + value + ' and more text after it'

    def test_a_streamed_request_keeps_no_part_of_a_value_that_crosses_the_limit(self):
        for value, text in self.crossing(rc.ERROR_BODY_CHARS):
            with self.subTest(kind='http_500', value=value[:4]):
                self.answer(500, text.encode('utf-8'))
                _, out = self.run.stream(None, b'{}')
                self.assertEqual(out['error']['kind'], 'http_500')
                self.assert_no_part_of(value, out['error']['message'])
            with self.subTest(kind='stream_error', value=value[:4]):
                self.answer(200, b'data: ' + json.dumps({'error': {'message': text}}).encode('utf-8') + END)
                _, out = self.run.stream(None, b'{}')
                self.assertEqual(out['error']['kind'], 'stream_error')
                self.assert_no_part_of(value, out['error']['message'])
        for value, text in self.crossing(200):
            with self.subTest(kind='bad_json', value=value[:4]):
                self.answer(200, b'data: ' + text.encode('utf-8') + END)
                _, out = self.run.stream(None, b'{}')
                self.assertEqual(out['error']['kind'], 'bad_json')
                self.assert_no_part_of(value, out['error']['message'])

    def test_a_batch_request_keeps_no_part_of_a_value_that_crosses_the_limit(self):
        item = {'id': 'pair-0', 'body': {'messages': [{'role': 'user', 'content': 'Which?'}]}}
        for limit, status, kind in ((rc.ERROR_BODY_CHARS, 502, 'http_502'), (200, 200, 'bad_json')):
            for value, text in self.crossing(limit):
                with self.subTest(kind=kind, value=value[:4]):
                    self.answer(status, text.encode('utf-8'))
                    _, out = self.run.post_json(None, item)
                    self.assertEqual(out['error']['kind'], kind)
                    self.assert_no_part_of(value, out['error']['message'])
        # A batch answer that is not JSON and names the key, the host and host:port keeps none of them.
        self.answer(200, f'<html>proxy error for {self.host}:8443 ({self.host}) key {self.key}</html>'.encode('utf-8'))
        _, out = self.run.post_json(None, item)
        self.assertEqual(out['error']['kind'], 'bad_json')
        for value in (self.key, self.host):
            self.assertNotIn(value.lower(), out['error']['message'].lower())

    def test_the_served_model_name_is_redacted_too(self):
        body = json.dumps({'data': [{'id': f'{self.key}@{self.host}', 'root': f'https://{self.host}/models'}]})
        self.run.new_connection = lambda timeout: StubConnection(StubResponse(200, body.encode('utf-8')))
        with no_name_lookups() as looked_up:
            self.run.check_server()
        self.assertEqual(looked_up, [])
        self.assertIs(self.run.served['matches'], False)
        for field in ('id', 'root'):
            for value in (self.key, self.host):
                self.assertNotIn(value.lower(), self.run.served[field].lower(), field)


if __name__ == '__main__':
    unittest.main()
