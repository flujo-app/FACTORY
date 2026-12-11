"""Offline checks for the spend watchdog. A fake stands in for Modal, Docker, processes and clocks.

  python -B -m unittest discover -s selfhost/modal -p "test_*.py"
"""
import ast
import importlib.util
import json
import os
import random
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path

HERE = Path(__file__).resolve().parent
# Loaded under its own name: a site-wide package called `watchdog` must not shadow this file.
_SPEC = importlib.util.spec_from_file_location('factory_spend_watchdog', HERE / 'watchdog.py')
wd = importlib.util.module_from_spec(_SPEC)
sys.modules[_SPEC.name] = wd
_SPEC.loader.exec_module(wd)

UTC = timezone.utc
LOCAL = timezone(timedelta(hours=-5))      # Modal prints start times in the local zone, with the offset
T0 = datetime(2026, 1, 5, 10, 20, tzinfo=UTC)
SINCE = datetime(2026, 1, 5, 8, 55, tzinfo=UTC)


def app_id(tag):
    return 'ap-' + (tag + '0' * 22)[:22]


def task_id(tag):
    return 'ta-' + (tag.upper() + '0' * 26)[:26]


SERVE_NAME = 'factory-qwen4-0123456789ab'
SERVE, BENCH_A, BENCH_B, BENCH_OLD, OTHER = (app_id(tag) for tag in ('Serve', 'BenchA', 'BenchB', 'BenchOld', 'Other'))
C1, C2, C3, C4 = (task_id(tag) for tag in ('c1', 'c2', 'c3', 'c4'))

# Shapes as the Modal client 1.5 prints them with --json (rich print_json, two-space indent).
CONTAINER_LIST = """[
  {
    "container_id": "ta-01KCQ8ZP1F6W2M4R7T9V0X3Y5A",
    "app_id": "ap-AbCdEfGhIjKlMnOpQrStUv",
    "app_name": "factory-qwen4-0123456789ab",
    "start_time": "2026-01-05 05:03:22-05:00"
  },
  {
    "container_id": "ta-01KCQ90000000000000000000B",
    "app_id": "ap-AbCdEfGhIjKlMnOpQrStUv",
    "app_name": "factory-qwen4-0123456789ab",
    "start_time": "Pending"
  },
  {
    "container_id": "ta-01KCQ91111111111111111111C",
    "app_id": "ap-ZyXwVuTsRqPoNmLkJiHgFe",
    "app_name": "other-web",
    "start_time": "2026-01-04 21:00:00-05:00"
  }
]
"""
APP_LIST = """[
  {
    "app_id": "ap-AbCdEfGhIjKlMnOpQrStUv",
    "description": "factory-qwen4-0123456789ab",
    "state": "deployed",
    "tasks": "1",
    "created_at": "2026-01-05 04:58:10-05:00",
    "stopped_at": null
  },
  {
    "app_id": "ap-0123456789abcdefABCDEF",
    "description": "bench-run",
    "state": "ephemeral (detached)",
    "tasks": "0",
    "created_at": "2026-01-05 05:10:00-05:00",
    "stopped_at": null
  },
  {
    "app_id": "ap-9999999999abcdefABCDEF",
    "description": "bench-run",
    "state": "stopped",
    "tasks": "0",
    "created_at": "2026-01-04 05:10:00-05:00",
    "stopped_at": "2026-01-04 06:10:00-05:00"
  }
]
"""
BILLING_REPORT = """[
  {
    "object_id": "ap-AbCdEfGhIjKlMnOpQrStUv",
    "description": "factory-qwen4-0123456789ab",
    "environment": "main",
    "interval_start": "2026-01-05T09:00:00",
    "cost": "4.81250000"
  },
  {
    "object_id": "ap-ZyXwVuTsRqPoNmLkJiHgFe",
    "description": "other-web",
    "environment": "main",
    "interval_start": "2026-01-05T09:00:00",
    "cost": "0.00065383"
  }
]
"""


def shown(moment):
    return moment.astimezone(LOCAL).isoformat(sep=' ', timespec='seconds')


class Runaway(BaseException):
    """A watchdog that never ends in a test: not an Exception, so the watch loop cannot swallow it."""


class FakeWorld:
    """Modal, Docker, processes and both clocks, all in memory."""
    MAX_CALLS, MAX_SLEEPS = 20_000, 5_000

    def __init__(self, now=T0):
        self.wall, self.mono = now, 5000.0
        self.apps = {}          # id -> {'name', 'state'}
        self.containers = {}    # id -> {'appId', 'start'}
        self.billing = []       # rows in Modal's JSON shape
        self.billing_unfiltered = False
        self.failing = {}       # call -> how many more times it fails (-1: always)
        self.stop_failures = {}
        self.docker_running = set()
        self.calls, self.out_lines, self.err_lines, self.killed = [], [], [], []
        self.started = {}       # pid -> when that process started (unknown when missing)
        self.sleep_hook = None
        self.sleeps = []        # (seconds, monotonic time when the sleep began)

    # world setup
    def app(self, ident, name, state='deployed'):
        self.apps[ident] = {'name': name, 'state': state}

    def container(self, ident, app, start):
        self.containers[ident] = {'appId': app, 'start': start}

    def bill(self, app, name, hour, cost):
        self.billing.append({'object_id': app, 'description': name, 'environment': 'main',
                             'interval_start': hour.replace(tzinfo=None).isoformat(), 'cost': str(cost)})

    def advance(self, seconds):
        self.wall += timedelta(seconds=seconds)
        self.mono += seconds

    def _fails(self, call):
        left = self.failing.get(call, 0)
        if left == 0:
            return False
        if left > 0:
            self.failing[call] = left - 1
        return True

    # the ops interface
    def run(self, argv, timeout):
        self.calls.append(list(argv))
        if len(self.calls) > self.MAX_CALLS:
            raise Runaway('the watchdog never ended')
        if argv[0] == 'docker':
            name = argv[2]
            if name in self.docker_running:
                self.docker_running.discard(name)
                return wd.Result(0, name + '\n', '')
            return wd.Result(1, '', f'Error response from daemon: No such container: {name}\n')
        assert argv[0] == 'modal', argv
        call = ' '.join(argv[1:3])
        if self._fails(call):
            return wd.Result(1, '', 'Error: could not connect; token_id=ak-ABCDEFGH12345678 secret: s3cr3t\n')
        if call == 'container list':
            rows = [{'container_id': ident, 'app_id': c['appId'], 'app_name': self.apps[c['appId']]['name'],
                     'start_time': shown(c['start']) if c['start'] else 'Pending'}
                    for ident, c in sorted(self.containers.items())]
            return wd.Result(0, json.dumps(rows, indent=2) + '\n', '')
        if call == 'app list':
            rows = [{'app_id': ident, 'description': a['name'], 'state': a['state'],
                     'tasks': str(sum(c['appId'] == ident for c in self.containers.values())),
                     'created_at': shown(T0 - timedelta(hours=3)), 'stopped_at': None}
                    for ident, a in self.apps.items()]
            return wd.Result(0, json.dumps(rows, indent=2) + '\n', '')
        if call == 'billing report':
            start = datetime.fromisoformat(argv[argv.index('--start') + 1]).replace(tzinfo=None)
            end = datetime.fromisoformat(argv[argv.index('--end') + 1]).replace(tzinfo=None)
            rows = [row for row in self.billing
                    if self.billing_unfiltered or start <= datetime.fromisoformat(row['interval_start']) < end]
            return wd.Result(0, json.dumps(rows, indent=2) + '\n', '')
        if call == 'app stop':
            ident = argv[-1]
            if self.stop_failures.get(ident, 0):
                self.stop_failures[ident] -= 1
                return wd.Result(1, '', 'Error: the server did not answer\n')
            if ident not in self.apps:
                return wd.Result(1, '', f"Error: App '{ident}' not found\n")
            if self.apps[ident]['state'] == 'stopped':
                return wd.Result(1, '', 'App is already stopped. (Stopped at 2026-01-05 05:30:00-05:00).\n')
            self.apps[ident]['state'] = 'stopped'
            for ident_c in [k for k, c in self.containers.items() if c['appId'] == ident]:
                del self.containers[ident_c]
            return wd.Result(0, '', '')
        if call == 'profile current':
            return wd.Result(0, 'fixture\n', '')
        return wd.Result(2, '', f'Usage error: {call}')

    def kill_pid(self, pid):
        self.killed.append(pid)
        return 'killed', ''

    def process_started(self, pid):
        return self.started.get(pid)

    def now(self):
        return self.wall

    def monotonic(self):
        return self.mono

    def sleep(self, seconds):
        self.sleeps.append((seconds, self.mono))
        if len(self.sleeps) > self.MAX_SLEEPS:
            raise Runaway('the watchdog never ended')
        if self.sleep_hook:
            self.sleep_hook(seconds)
        self.advance(seconds)

    def out(self, line):
        self.out_lines.append(json.loads(line))

    def err(self, line):
        self.err_lines.append(line)

    def stop_calls(self):
        return [call[-1] for call in self.calls if call[1:3] == ['app', 'stop']]

    def modal_calls(self, what):
        return [call for call in self.calls if ' '.join(call[1:3]) == what]


class Base(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.tmp = Path(self._tmp.name)
        self.addCleanup(self._tmp.cleanup)
        self.world = FakeWorld()

    def config(self, **changes):
        data = {'schema': wd.CONFIG_SCHEMA, 'limitUsd': 100, 'warnUsd': 90, 'since': wd.iso(SINCE),
                'apps': [{'match': 'exact:' + SERVE_NAME, 'usdPerHour': 10.0}, {'match': 'prefix:bench-', 'usdPerHour': 6.0}],
                'ledger': str(self.tmp / 'spend.jsonl'), 'state': str(self.tmp / 'state.json'),
                'intervalS': 30, 'billingEveryS': 600, 'modalCommand': ['modal']}
        data.update(changes)
        path = self.tmp / 'config.json'
        path.write_text(json.dumps(data), encoding='utf-8')
        return path

    def dog(self, **changes):
        return wd.Watchdog(wd.load_config(self.config(**changes), self.world.now()), self.world)

    def ledger(self):
        path = self.tmp / 'spend.jsonl'
        return [json.loads(line) for line in path.read_text(encoding='utf-8').splitlines()] if path.exists() else []

    def stops(self):
        """The ledger lines of the stops tried so far."""
        return [record for record in self.ledger() if 'stop' in record]


class ModalOutput(unittest.TestCase):
    def test_container_list_as_modal_prints_it(self):
        rows = wd.parse_containers(CONTAINER_LIST)
        self.assertEqual([row['appName'] for row in rows], [SERVE_NAME, SERVE_NAME, 'other-web'])
        self.assertEqual(wd.parse_start_time(rows[0]['startTime']), datetime(2026, 1, 5, 10, 3, 22, tzinfo=UTC))
        self.assertIsNone(wd.parse_start_time(rows[1]['startTime']))
        for pending in ('Pending', 'pending', '', None):
            self.assertIsNone(wd.parse_start_time(pending))
        for unknown in ('2026-01-05 05:03 EST', 'yesterday', '2026-01-05 05:03:22', 17):
            with self.assertRaises(ValueError, msg=unknown):
                wd.parse_start_time(unknown)

    def test_app_list_and_billing_report_as_modal_prints_them(self):
        apps = wd.parse_apps(APP_LIST)
        self.assertEqual([(a['appName'], a['state']) for a in apps],
                         [(SERVE_NAME, 'deployed'), ('bench-run', 'ephemeral (detached)'), ('bench-run', 'stopped')])
        rows = wd.parse_billing(BILLING_REPORT)
        self.assertEqual(rows[0]['hour'], datetime(2026, 1, 5, 9, tzinfo=UTC))
        self.assertEqual(rows[0]['usd'], Decimal('4.8125'))
        self.assertEqual(rows[1]['appName'], 'other-web')

    def test_unknown_output_is_refused(self):
        bad_containers = ['', 'not json', '{"container_id": "x"}', '[1, 2]',
                          '[{"container_id": "ta-1", "app_id": "ap-1", "app_name": "x"}]',
                          '[{"container_id": "", "app_id": "ap-1", "app_name": "x", "start_time": "Pending"}]']
        for text in bad_containers:
            with self.assertRaises(wd.ModalOutputError, msg=text):
                wd.parse_containers(text)
        for text in ('[{"object_id": "a", "description": "b", "interval_start": "2026-01-05T09:00:00", "cost": "lots"}]',
                     '[{"object_id": "a", "description": "b", "interval_start": "nine", "cost": "1"}]',
                     '[{"object_id": "a", "description": "b", "interval_start": "2026-01-05T09:00:00", "cost": "NaN"}]',
                     '[{"object_id": "a", "description": "b", "interval_start": "2026-01-05T09:00:00", "cost": true}]'):
            with self.assertRaises(wd.ModalOutputError, msg=text):
                wd.parse_billing(text)
        with self.assertRaises(wd.ModalOutputError):
            wd.parse_apps('[{"app_id": "ap-1", "description": "x"}]')

    def test_a_notice_line_before_the_json_is_tolerated(self):
        rows = wd.parse_containers('A new Modal client is available.\n' + CONTAINER_LIST)
        self.assertEqual(len(rows), 3)

    def test_the_module_never_imports_modal(self):
        tree = ast.parse((HERE / 'watchdog.py').read_text(encoding='utf-8'))
        names = {alias.name.split('.')[0] for node in ast.walk(tree) if isinstance(node, ast.Import) for alias in node.names}
        names |= {(node.module or '').split('.')[0] for node in ast.walk(tree) if isinstance(node, ast.ImportFrom)}
        self.assertNotIn('modal', names)


class Config(Base):
    def test_defaults_and_rates(self):
        path = self.config()
        data = json.loads(path.read_text(encoding='utf-8'))
        for key in ('schema', 'intervalS', 'billingEveryS', 'modalCommand'):
            del data[key]
        config = wd.parse_config(data, T0)
        self.assertEqual((config.interval_s, config.billing_every_s), (30.0, 600.0))
        self.assertEqual(config.since_hour, datetime(2026, 1, 5, 8, tzinfo=UTC))
        self.assertEqual(config.rate_for(SERVE_NAME), 10.0)
        self.assertEqual(config.rate_for('bench-7'), 6.0)
        self.assertIsNone(config.rate_for('other-web'))
        self.assertIsNone(config.rate_for(SERVE_NAME + 'x'))
        both = wd.parse_config({**data, 'apps': [{'match': 'prefix:bench-', 'usdPerHour': 6},
                                                 {'match': 'exact:bench-big', 'usdPerHour': 11}]}, T0)
        self.assertEqual(both.rate_for('bench-big'), 11)

    def test_a_byte_order_mark_is_accepted(self):
        path = self.config()
        path.write_bytes(b'\xef\xbb\xbf' + path.read_bytes())
        self.assertEqual(wd.load_config(path, T0).limit_usd, 100)

    def test_bad_configs_are_refused(self):
        good = json.loads(self.config().read_text(encoding='utf-8'))
        relative = os.path.join('relative', 'x.jsonl')
        bad = [{'limitUsd': 0}, {'limitUsd': -1}, {'limitUsd': True}, {'limitUsd': '50'}, {'limitUsd': float('inf')},
               {'warnUsd': 101}, {'warnUsd': None}, {'since': '2026-01-05T08:55:00'}, {'since': 'yesterday'},
               {'since': '2026-01-06T00:00:00Z'}, {'apps': []}, {'apps': [{'match': 'prefix:', 'usdPerHour': 1}]},
               {'apps': [{'match': 'prefix:ben', 'usdPerHour': 1}]}, {'apps': [{'match': 'exact:', 'usdPerHour': 1}]},
               {'apps': [{'match': 'name:x', 'usdPerHour': 1}]}, {'apps': [{'match': 'exact:a b', 'usdPerHour': 1}]},
               {'apps': [{'match': 'exact:x', 'usdPerHour': 0}]}, {'apps': [{'match': 'exact:x'}]},
               {'apps': [{'match': 'exact:x', 'usdPerHour': 1, 'gpu': 'B300'}]}, {'ledger': relative},
               {'state': good['ledger']}, {'intervalS': 1}, {'intervalS': 600}, {'billingEveryS': 10},
               {'stopLocal': {'dockerContainers': ['--all']}}, {'stopLocal': {'pidFiles': [relative]}},
               {'stopLocal': {'other': []}}, {'modalCommand': 'modal'}, {'modalCommand': ['']},
               {'schema': 'factory.spend-watch/2'}, {'limitUSD': 50}]
        for change in bad:
            with self.assertRaises(wd.ConfigError, msg=change):
                wd.parse_config({**good, **change}, T0)
        with self.assertRaises(wd.ConfigError):
            wd.parse_config([], T0)
        broken = self.tmp / 'broken.json'
        broken.write_text('{', encoding='utf-8')
        with self.assertRaises(wd.ConfigError):
            wd.load_config(broken, T0)


class Metered(Base):
    def test_a_container_counts_from_modal_start_not_from_first_sight(self):
        self.world.app(SERVE, SERVE_NAME)
        self.world.container(C1, SERVE, T0 - timedelta(minutes=10))
        dog = self.dog()
        self.assertAlmostEqual(dog.check()['meteredUsd'], 10 / 6, places=5)
        self.world.advance(30)
        record = dog.check()
        self.assertAlmostEqual(record['meteredUsd'], 10.5 / 60 * 10, places=5)
        self.assertEqual([r['containerId'] for r in record['running']], [C1])

    def test_pending_costs_nothing_until_it_starts(self):
        self.world.app(SERVE, SERVE_NAME)
        self.world.container(C2, SERVE, None)
        dog = self.dog()
        record = dog.check()
        self.assertEqual(record['meteredUsd'], 0)
        self.assertEqual(record['running'][0]['startedAt'], None)
        self.assertGreater(record['projectedUsd'], 0, 'a pending container may start before the next check')
        self.world.containers[C2]['start'] = T0 + timedelta(seconds=30)
        self.world.advance(60)
        self.assertAlmostEqual(dog.check()['meteredUsd'], 30 / 3600 * 10, places=6)

    def test_a_vanished_container_counts_up_to_the_first_check_without_it(self):
        self.world.app(SERVE, SERVE_NAME)
        self.world.container(C1, SERVE, T0)
        dog = self.dog()
        dog.check()
        self.world.advance(30)
        dog.check()
        del self.world.containers[C1]
        self.world.advance(30)
        record = dog.check()
        self.assertAlmostEqual(record['meteredUsd'], 60 / 3600 * 10, places=6)
        self.assertEqual(record['running'], [])
        self.world.advance(600)
        self.assertAlmostEqual(dog.check()['meteredUsd'], 60 / 3600 * 10, places=6)
        entry = dog.state['containers'][C1]
        self.assertEqual((entry['lastSeenAt'], entry['endedAt']), (wd.iso(T0 + timedelta(seconds=30)), wd.iso(T0 + timedelta(seconds=60))))

    def test_a_container_missed_by_one_list_keeps_counting_from_its_start(self):
        self.world.app(SERVE, SERVE_NAME)
        self.world.container(C1, SERVE, T0)
        dog = self.dog()
        dog.check()
        saved = self.world.containers.pop(C1)
        self.world.advance(30)
        dog.check()
        self.world.containers[C1] = saved
        self.world.advance(30)
        self.assertAlmostEqual(dog.check()['meteredUsd'], 60 / 3600 * 10, places=6)

    def test_unwatched_apps_cost_nothing_and_rates_follow_the_rules(self):
        self.world.app(SERVE, SERVE_NAME)
        self.world.app(BENCH_A, 'bench-a1', 'ephemeral')
        self.world.app(OTHER, 'other-web')
        for ident, app in ((C1, SERVE), (C2, BENCH_A), (C3, OTHER)):
            self.world.container(ident, app, T0 - timedelta(hours=1))
        record = self.dog().check()
        self.assertAlmostEqual(record['meteredUsd'], 16, places=5)
        self.assertEqual(sorted(r['appName'] for r in record['running']), ['bench-a1', SERVE_NAME])

    def test_an_exact_name_that_matches_no_app_is_reported(self):
        # A misspelt deployment name would watch nothing and never stop it: every check names such rules, and the
        # first check that read the app list prints a warning once.
        self.world.app(OTHER, 'other-web')
        dog = self.dog()
        record = dog.check()
        self.assertEqual(record['unmatchedRules'], ['exact:' + SERVE_NAME])
        warnings = [line for line in self.world.err_lines if 'no app' in line]
        self.assertEqual(len(warnings), 1)
        self.assertIn(SERVE_NAME, warnings[0])
        self.world.advance(30)
        dog.check()
        self.assertEqual(len([line for line in self.world.err_lines if 'no app' in line]), 1)
        self.world.app(SERVE, SERVE_NAME)
        self.world.advance(30)
        self.assertEqual(dog.check()['unmatchedRules'], [])
        # An app list that cannot be read says nothing about the names.
        quiet = FakeWorld()
        quiet.failing['app list'] = -1
        self.world = quiet
        fresh = self.dog(state=str(self.tmp / 'state-2.json'), ledger=str(self.tmp / 'spend-2.jsonl'))
        self.assertEqual(fresh.check()['unmatchedRules'], ['exact:' + SERVE_NAME])
        self.assertEqual([line for line in quiet.err_lines if 'no app' in line], [])

    def test_a_clock_step_back_never_lowers_the_count(self):
        self.world.app(SERVE, SERVE_NAME)
        self.world.container(C1, SERVE, T0 - timedelta(hours=1))
        dog = self.dog()
        first = dog.check()['totalUsd']
        self.world.wall -= timedelta(minutes=40)
        self.assertGreaterEqual(dog.check()['totalUsd'], first)

    def test_hours_are_split_at_utc_boundaries(self):
        buckets = {}
        wd.add_hours(buckets, datetime(2026, 1, 5, 8, 45, tzinfo=UTC), datetime(2026, 1, 5, 10, 15, tzinfo=UTC), 12.0)
        self.assertEqual({k.hour: round(v, 9) for k, v in buckets.items()}, {8: 3.0, 9: 12.0, 10: 3.0})


class Billing(Base):
    def setUp(self):
        super().setUp()
        self.world.app(SERVE, SERVE_NAME)
        self.world.container(C1, SERVE, datetime(2026, 1, 5, 9, 0, tzinfo=UTC))   # 80 minutes by T0: 13.33

    def test_report_covers_complete_hours_from_since(self):
        self.dog().check()
        (call,) = self.world.modal_calls('billing report')
        self.assertEqual(call[1:], ['billing', 'report', '--start', '2026-01-05T08:00:00+00:00',
                                    '--end', '2026-01-05T10:00:00+00:00', '--resolution', 'h', '--json'])

    def test_a_higher_bill_wins_for_its_hour_and_metered_follows_after(self):
        self.world.bill(SERVE, SERVE_NAME, datetime(2026, 1, 5, 9, tzinfo=UTC), '11.00')
        record = self.dog().check()
        self.assertAlmostEqual(record['meteredUsd'], 80 / 60 * 10, places=5)
        self.assertAlmostEqual(record['billedUsd'], 11, places=6)
        self.assertAlmostEqual(record['meteredAfterUsd'], 20 / 60 * 10, places=5)
        self.assertAlmostEqual(record['totalUsd'], 11 + 20 / 60 * 10, places=5)
        self.assertEqual(record['billedThrough'], '2026-01-05T10:00:00Z')

    def test_a_lower_or_late_bill_never_lowers_the_total(self):
        self.world.bill(SERVE, SERVE_NAME, datetime(2026, 1, 5, 9, tzinfo=UTC), '9.00')
        self.assertAlmostEqual(self.dog().check()['totalUsd'], 80 / 60 * 10, places=5)
        self.world.billing.clear()
        (self.tmp / 'state.json').unlink()
        self.assertAlmostEqual(self.dog().check()['totalUsd'], 80 / 60 * 10, places=5)

    def test_billed_hours_the_watchdog_never_saw_are_added(self):
        self.world.bill(SERVE, SERVE_NAME, datetime(2026, 1, 5, 8, tzinfo=UTC), '4.00')
        self.assertAlmostEqual(self.dog().check()['totalUsd'], 4 + 80 / 60 * 10, places=5)

    def test_only_watched_rows_inside_the_window_count(self):
        hour9 = datetime(2026, 1, 5, 9, tzinfo=UTC)
        self.world.billing_unfiltered = True
        self.world.bill(SERVE, SERVE_NAME, hour9, '12.00')
        self.world.bill(BENCH_A, 'bench-a1', hour9, '1.50')                     # prefix rule
        self.world.bill(OTHER, 'other-web', hour9, '50')                        # not watched
        self.world.bill(SERVE, SERVE_NAME, datetime(2026, 1, 5, 7, tzinfo=UTC), '50')    # before since's hour
        self.world.bill(SERVE, SERVE_NAME, datetime(2026, 1, 5, 10, tzinfo=UTC), '50')   # not complete
        self.world.bill(SERVE, SERVE_NAME, hour9, '-3')                         # never subtracts
        dog = self.dog()
        dog.state['apps'][app_id('Renamed')] = {'appName': 'old-name', 'usdPerHour': 1.0, 'state': 'stopped'}
        self.world.bill(app_id('Renamed'), 'old-name', hour9, '0.25')           # known app id
        record = dog.check()
        self.assertAlmostEqual(record['billedUsd'], 13.75, places=6)

    def test_reports_run_every_billing_interval_and_retry_after_a_failure(self):
        dog = self.dog()
        for _ in range(25):                 # 12.5 minutes of checks
            dog.check()
            self.world.advance(30)
        self.assertEqual(len(self.world.modal_calls('billing report')), 2)
        self.world.bill(SERVE, SERVE_NAME, datetime(2026, 1, 5, 9, tzinfo=UTC), '20')
        self.world.advance(600)
        self.world.failing['billing report'] = 1
        record = dog.check()
        self.assertEqual(record['errors'][0]['call'], 'billing report')
        self.assertAlmostEqual(record['billedUsd'], 0, places=6)
        self.world.advance(30)
        self.assertEqual(len(self.world.modal_calls('billing report')), 3, 'not again before the retry time')
        dog.check()
        self.world.advance(wd.BILLING_RETRY_S)
        self.assertAlmostEqual(dog.check()['billedUsd'], 20, places=6)

    def test_a_later_report_never_lowers_an_hour(self):
        dog = self.dog(billingEveryS=60)
        self.world.bill(SERVE, SERVE_NAME, datetime(2026, 1, 5, 9, tzinfo=UTC), '11')
        dog.check()
        self.world.billing[0]['cost'] = '5'
        self.world.advance(60)
        self.assertAlmostEqual(dog.check()['billedUsd'], 11, places=6)

    def test_no_report_before_the_first_complete_hour(self):
        world = self.world
        world.wall = datetime(2026, 1, 5, 8, 59, tzinfo=UTC)
        world.containers.clear()
        record = self.dog().check()
        self.assertEqual(world.modal_calls('billing report'), [])
        self.assertEqual(record['billedThrough'], '2026-01-05T08:00:00Z')

    def test_total_is_never_below_either_count(self):
        rng = random.Random(83)
        since_hour = datetime(2026, 1, 5, 6, tzinfo=UTC)
        for _ in range(300):
            now = since_hour + timedelta(minutes=rng.randint(1, 600))
            containers = {}
            for n in range(rng.randint(0, 6)):
                start = since_hour + timedelta(minutes=rng.randint(-90, 590))
                ended = None if rng.random() < 0.4 else start + timedelta(minutes=rng.randint(0, 300))
                if ended and ended > now:
                    ended = now
                if start > now:
                    start = now
                containers[f'c{n}'] = {'appId': 'a', 'appName': 'x', 'usdPerHour': rng.choice([0.5, 6, 10.33]),
                                       'startedAt': None if rng.random() < 0.1 else wd.iso(start),
                                       'firstSeenAt': wd.iso(start), 'lastSeenAt': wd.iso(ended or now),
                                       'endedAt': wd.iso(ended) if ended else None}
            through = since_hour + timedelta(hours=rng.randint(0, (now - since_hour).seconds // 3600 + (now - since_hour).days * 24))
            hours = {wd.iso(since_hour + timedelta(hours=h)): rng.choice([0, 0.5, 3, 12])
                     for h in range(int((through - since_hour).total_seconds() // 3600)) if rng.random() < 0.7}
            state = {'containers': containers, 'billing': {'fetchedAt': wd.iso(now), 'through': wd.iso(through), 'hours': hours}}
            totals = wd.compute_totals(state, now, since_hour, 90)
            self.assertGreaterEqual(totals['totalUsd'] + 1e-9, totals['meteredUsd'])
            self.assertGreaterEqual(totals['totalUsd'] + 1e-9, totals['billedUsd'] + totals['meteredAfterUsd'])
            self.assertLessEqual(totals['totalUsd'], totals['meteredUsd'] + totals['billedUsd'] + 1e-9)


class State(Base):
    def test_a_restarted_watchdog_continues_the_total(self):
        self.world.app(SERVE, SERVE_NAME)
        self.world.container(C1, SERVE, T0 - timedelta(minutes=30))
        first = self.dog()
        first.check()
        self.world.advance(30)
        before = first.check()['totalUsd']
        self.world.app(BENCH_A, 'bench-a1', 'ephemeral')
        self.world.container(C2, BENCH_A, self.world.wall)
        self.world.advance(300)               # nobody watched for five minutes
        del self.world.containers[C1]         # ended while nobody watched: counts up to the next check
        second = self.dog()
        record = second.check()
        self.assertAlmostEqual(record['totalUsd'], before + 300 / 3600 * 10 + 300 / 3600 * 6, places=5)
        self.assertEqual([r['appName'] for r in record['running']], ['bench-a1'])
        self.assertEqual(len(self.ledger()), 3)
        self.assertEqual(sorted(os.listdir(self.tmp)), ['config.json', 'spend.jsonl', 'state.json'], 'no temporary files left')

    def test_a_state_for_another_window_or_a_broken_one_is_refused(self):
        self.dog().check()
        path = self.config(since='2026-01-05T09:30:00Z')
        with self.assertRaises(wd.StateError):
            wd.Watchdog(wd.load_config(path, T0), self.world)
        self.assertEqual(wd.main(['--config', str(path), '--once'], ops=self.world), wd.EXIT_FAILED)
        self.assertEqual(json.loads(self.world.err_lines[-1])['error']['code'], 'SPEND_WATCH_STATE')
        state = self.tmp / 'state.json'
        good = state.read_text(encoding='utf-8')
        for broken in ('not json', json.dumps({**json.loads(good), 'containers': {C1: {'appId': SERVE}}}),
                       json.dumps({**json.loads(good), 'schema': 'other'}), json.dumps({**json.loads(good), 'lastCheckAt': 'soon'})):
            state.write_text(broken, encoding='utf-8')
            with self.assertRaises(wd.StateError, msg=broken[:40]):
                self.dog()


class WarnAndStop(Base):
    def setUp(self):
        super().setUp()
        world = self.world
        world.app(SERVE, SERVE_NAME)
        world.app(BENCH_A, 'bench-a1', 'ephemeral')
        world.app(BENCH_B, 'bench-b2', 'deployed')          # no container, still stoppable
        world.app(BENCH_OLD, 'bench-old', 'stopped')
        world.app(OTHER, 'other-web')
        world.container(C2, BENCH_A, None)
        world.container(C3, OTHER, T0 - timedelta(hours=9))
        world.docker_running = {'runner'}
        self.pid_file = self.tmp / 'router.pid'
        self.pid_file.write_text('4321\n', encoding='utf-8')

    def stop_config(self, serve_minutes):
        self.world.container(C1, SERVE, T0 - timedelta(minutes=serve_minutes))
        return self.config(limitUsd=20, warnUsd=15, stopLocal={'dockerContainers': ['runner', 'helper'],
                                                               'pidFiles': [str(self.pid_file), str(self.tmp / 'gone.pid')]})

    def test_warn_is_logged_every_check_and_printed_once(self):
        path = self.stop_config(95)              # 15.83
        dog = wd.Watchdog(wd.load_config(path, T0), self.world)
        self.assertEqual(dog.check()['action'], 'warn')
        self.world.advance(30)
        self.assertEqual(dog.check()['action'], 'warn')
        self.assertEqual([line['action'] for line in self.world.out_lines], ['warn'])
        self.assertEqual([line['action'] for line in self.ledger()], ['warn', 'warn'])
        self.assertEqual(self.world.stop_calls(), [])

    def test_the_limit_stops_every_running_watched_app_and_the_local_run(self):
        path = self.stop_config(119.5)           # 19.92 now; 20.17 with the look-ahead
        self.assertEqual(wd.main(['--config', str(path)], ops=self.world), wd.EXIT_LIMIT)
        self.assertEqual(self.world.stop_calls(), [BENCH_A, BENCH_B, SERVE])
        for call in self.world.modal_calls('app stop'):
            self.assertEqual(call[1:4], ['app', 'stop', '--yes'])
        self.assertEqual(self.world.apps[OTHER]['state'], 'deployed')
        self.assertIn(C3, self.world.containers)
        self.assertEqual([c[:2] for c in self.world.calls if c[0] == 'docker'], [['docker', 'stop']] * 2)
        self.assertEqual(self.world.killed, [4321])
        record = self.ledger()[-1]
        self.assertEqual((record['action'], record['level']), ('stopped', 'limit'))
        self.assertLess(record['totalUsd'], 20, 'the look-ahead stops before the total reaches the limit')
        self.assertGreaterEqual(record['projectedUsd'], 20)
        self.assertEqual(sorted(r['containerId'] for r in record['running']), [C1, C2])
        stop = record['stop']
        self.assertTrue(stop['confirmed'])
        self.assertEqual(stop['remaining'], [])
        self.assertEqual([d['result'] for d in stop['docker']], ['stopped', 'absent'])
        self.assertEqual([p['result'] for p in stop['pids']], ['killed', 'absent'])
        self.assertEqual(stop['after']['running'], [])
        self.assertGreaterEqual(stop['after']['totalUsd'], record['totalUsd'])
        started = self.world.out_lines[0]
        self.assertEqual((started['schema'], started['modalProfile'], started['limitUsd']), (wd.STARTED_SCHEMA, 'fixture', 20))
        self.assertEqual(self.world.out_lines[-1]['action'], 'stopped')
        state = json.loads((self.tmp / 'state.json').read_text(encoding='utf-8'))
        self.assertEqual([s['reason'] for s in state['stops']], ['limit'])

    def test_one_failed_stop_does_not_skip_the_others_and_is_repeated(self):
        path = self.stop_config(130)
        self.world.stop_failures[BENCH_A] = 1
        self.assertEqual(wd.main(['--config', str(path)], ops=self.world), wd.EXIT_LIMIT)
        self.assertEqual(self.world.stop_calls(), [BENCH_A, BENCH_B, SERVE, BENCH_A])
        stop = self.ledger()[-1]['stop']
        self.assertEqual([m['result'] for m in stop['modal']], ['failed', 'stopped', 'stopped', 'stopped'])
        self.assertTrue(stop['confirmed'])

    def test_running_the_stop_twice_is_safe(self):
        path = self.stop_config(130)
        self.assertEqual(wd.main(['--config', str(path)], ops=self.world), wd.EXIT_LIMIT)
        self.world.calls.clear()
        self.world.killed.clear()
        # The state is over the limit: a restarted watchdog stops again at once and finds nothing left to stop.
        self.assertEqual(wd.main(['--config', str(path)], ops=self.world), wd.EXIT_LIMIT)
        self.assertEqual(self.world.stop_calls(), [])
        stop = self.ledger()[-1]['stop']
        self.assertTrue(stop['confirmed'])
        self.assertEqual([d['result'] for d in stop['docker']], ['absent', 'absent'])
        # With a stale picture of an app Modal already stopped, the stop counts as done.
        dog = wd.Watchdog(wd.load_config(path, self.world.now()), self.world)
        dog.state['apps'][SERVE]['state'] = 'deployed'
        self.world.failing['app list'] = 1
        report = dog.stop_all('limit')
        self.assertEqual([(m['appId'], m['result']) for m in report['modal']], [(SERVE, 'already-stopped')])
        self.assertTrue(report['confirmed'])

    def test_an_unconfirmed_stop_is_tried_again_at_every_check_until_confirmed(self):
        # Modal refuses to stop the deployment through two whole stops (5 minutes of tries each). The watchdog must
        # not exit while it may still run: it stops again at the next checks and exits only once a stop is confirmed.
        path = self.stop_config(130)
        self.world.stop_failures[SERVE] = 10_000

        def modal_answers_after_two_stops(seconds):
            if len(self.stops()) == 2:
                self.world.stop_failures[SERVE] = 0
        self.world.sleep_hook = modal_answers_after_two_stops
        self.assertEqual(wd.main(['--config', str(path)], ops=self.world), wd.EXIT_LIMIT)
        stops = self.stops()
        self.assertEqual([(r['action'], r['level'], r['stop']['confirmed']) for r in stops],
                         [('stopped', 'limit', False), ('stopped', 'limit', False), ('stopped', 'limit', True)])
        self.assertEqual([r['stop']['remaining'] for r in stops], [[SERVE], [SERVE], []])
        self.assertEqual(self.ledger()[-1], stops[-1], 'it exits right after the confirmed stop')
        self.assertEqual(self.world.apps[SERVE]['state'], 'stopped')
        # Every try is the whole stop: Modal apps, local containers and processes; each one is in the ledger and state.
        self.assertEqual(self.world.stop_calls()[-1], SERVE)
        self.assertGreater(self.world.stop_calls().count(SERVE), 30)
        self.assertEqual(len([c for c in self.world.calls if c[0] == 'docker']), 6)
        self.assertEqual(self.world.killed, [4321] * 3)
        state = json.loads((self.tmp / 'state.json').read_text(encoding='utf-8'))
        self.assertEqual([(s['reason'], s['confirmed']) for s in state['stops']],
                         [('limit', False), ('limit', False), ('limit', True)])
        self.assertEqual(sum('stop them by hand' in line for line in self.world.err_lines), 2,
                         'the error is printed after every unconfirmed stop')
        # The next try waits one whole check interval after a stop that took 5 minutes: no busy loop.
        for before, after in zip(stops, stops[1:]):
            gap = wd.parse_iso(after['stop']['startedAt']) - wd.parse_iso(before['stop']['endedAt'])
            self.assertEqual(gap, timedelta(seconds=30))
        self.assertEqual([s for s, _ in self.world.sleeps if s != wd.STOP_CONFIRM_EVERY_S], [30, 30])

    def test_after_an_unconfirmed_stop_a_failing_check_stops_again_at_the_next_check(self):
        # The limit stop is not confirmed, and then every check itself fails. The stop is still pending: the next try
        # comes one interval later, not only once the fail-closed time (5 minutes) has passed.
        path = self.stop_config(130)
        dog = wd.Watchdog(wd.load_config(path, T0), self.world)
        self.world.stop_failures[SERVE] = 10_000

        def broken_billing(errors, force=False):
            raise RuntimeError('unexpected')

        def checks_break_after_first_stop(seconds):
            if len(self.stops()) == 1 and self.world.stop_failures[SERVE]:
                self.world.stop_failures[SERVE] = 0
                dog.read_billing = broken_billing
        self.world.sleep_hook = checks_break_after_first_stop
        self.assertEqual(dog.watch(), wd.EXIT_LIMIT, 'a limit stop confirmed later still exits as a limit stop')
        stops = self.stops()
        self.assertEqual([(r['action'], r['stop']['reason'], r['stop']['confirmed']) for r in stops],
                         [('stopped', 'limit', False), ('stopped', 'limit', True)])
        self.assertEqual(wd.parse_iso(stops[1]['stop']['startedAt']) - wd.parse_iso(stops[0]['stop']['endedAt']),
                         timedelta(seconds=30))
        self.assertTrue(any('RuntimeError' in line for line in self.world.err_lines))
        self.assertEqual([(s['reason'], s['confirmed']) for s in dog.state['stops']], [('limit', False), ('limit', True)])

    def test_a_disabled_app_counts_as_stopped(self):
        # Modal shows "disabled" for an app that is stopped but kept from garbage collection: nothing to stop there.
        self.world.apps[SERVE]['state'] = 'disabled'
        self.world.stop_failures[SERVE] = 10_000         # Modal would refuse to stop it again
        dog = self.dog()
        dog.check()
        report = dog.stop_all('limit')
        self.assertNotIn(SERVE, self.world.stop_calls())
        self.assertTrue(report['confirmed'])
        self.assertEqual(report['remaining'], [])
        # A container that still runs for such an app is stopped all the same.
        self.world.container(C1, SERVE, T0)
        self.world.stop_failures[SERVE] = 0
        report = dog.stop_all('limit')
        self.assertIn(SERVE, self.world.stop_calls())
        self.assertTrue(report['confirmed'])

    def test_ctrl_c_while_the_stop_is_tried_again_ends_cleanly(self):
        for where in ('the wait for the next check', 'the second stop'):
            with self.subTest(where):
                self.setUp()
                path = self.stop_config(130)
                self.world.stop_failures[SERVE] = 10_000

                def interrupt(seconds, where=where):
                    stops = len(self.stops())
                    if stops == 1 and (where == 'the wait for the next check'
                                       or (seconds == wd.STOP_CONFIRM_EVERY_S and self.world.sleeps[-2][0] != 15)):
                        raise KeyboardInterrupt
                self.world.sleep_hook = interrupt
                self.assertEqual(wd.main(['--config', str(path)], ops=self.world), wd.EXIT_OK)
                self.assertEqual(self.world.out_lines[-1]['schema'], wd.EXIT_SCHEMA)
                self.assertEqual(self.ledger()[-1]['action'], 'exit')
                self.assertEqual([r['stop']['confirmed'] for r in self.stops()], [False])
                self.assertEqual(self.world.apps[SERVE]['state'], 'deployed')


class FailClosed(Base):
    def setUp(self):
        super().setUp()
        self.world.app(SERVE, SERVE_NAME)
        self.world.container(C1, SERVE, T0 - timedelta(minutes=5))
        self.world.docker_running = {'runner'}

    def test_five_minutes_without_a_container_list_stop_the_run(self):
        path = self.config(stopLocal={'dockerContainers': ['runner']})
        listed_once = []

        def lose_modal_after_first_check(seconds):
            if not self.stops():
                self.world.failing['container list'] = -1
            elif not listed_once:
                # After the first stop the list fails once more (the check still fails closed), then answers again,
                # so the second stop can be confirmed.
                listed_once.append(True)
                self.world.failing['container list'] = 1

        self.world.sleep_hook = lose_modal_after_first_check
        self.assertEqual(wd.main(['--config', str(path)], ops=self.world), wd.EXIT_FAIL_CLOSED)
        actions = [line['action'] for line in self.ledger()]
        self.assertEqual(actions[0], 'none')
        self.assertEqual(set(actions[1:-2]), {'error'})
        self.assertEqual(actions[-2:], ['fail-closed', 'fail-closed'])
        self.assertEqual(len(actions), 12, 'one good check, five minutes of failures at 30 s, then a second stop')
        last_good, closed = (wd.parse_iso(self.ledger()[i]['at']) for i in (0, -2))
        self.assertEqual(closed - last_good, timedelta(minutes=5))
        totals = [line['totalUsd'] for line in self.ledger()]
        self.assertEqual(totals, sorted(totals), 'a container nobody can see keeps counting')
        self.assertEqual(self.world.stop_calls()[0], SERVE)
        self.assertNotIn('runner', self.world.docker_running)
        first, second = (record['stop'] for record in self.stops())
        self.assertFalse(first['confirmed'], 'without a container list the stop cannot be confirmed')
        self.assertTrue(second['confirmed'], 'it exits only after a confirmed stop')
        self.assertEqual(wd.parse_iso(second['startedAt']) - wd.parse_iso(first['endedAt']), timedelta(seconds=30))
        self.assertEqual(sum('stop them by hand' in line for line in self.world.err_lines), 1)
        state = json.loads((self.tmp / 'state.json').read_text(encoding='utf-8'))
        self.assertEqual([(s['reason'], s['confirmed']) for s in state['stops']],
                         [('fail-closed', False), ('fail-closed', True)])

    def test_secrets_in_failures_never_reach_the_logs(self):
        self.world.failing['container list'] = 1
        record = self.dog().check()
        self.assertEqual(record['action'], 'error')
        logged = json.dumps(self.ledger()) + '\n'.join(self.world.err_lines)
        self.assertIn('container list', logged)
        for secret in ('ak-ABCDEFGH12345678', 's3cr3t'):
            self.assertNotIn(secret, logged)

    def test_the_timer_starts_with_the_process(self):
        self.dog().check()
        self.world.advance(3600)
        self.world.failing['container list'] = -1
        dog = self.dog()
        self.assertEqual(dog.check()['action'], 'error')
        self.assertEqual(self.world.stop_calls(), [])

    def test_a_container_list_with_unknown_start_times_counts_as_unreadable(self):
        dog = self.dog()
        original = self.world.run

        def odd_start(argv, timeout):
            result = original(argv, timeout)
            return wd.Result(0, result.stdout.replace('"start_time": "2026', '"start_time": "Mon 2026'), '') \
                if argv[1:3] == ['container', 'list'] else result
        self.world.run = odd_start
        record = dog.check()
        self.assertFalse(record['containersRead'])
        self.assertEqual(dog.state['containers'], {})
        self.assertIn('unknown output', record['errors'][0]['error'])

    def test_a_broken_check_also_fails_closed(self):
        dog = self.dog()
        dog.check()
        original = self.world.run
        raises = {'left': -1}            # -1: every container list raises

        def broken(argv, timeout):
            if argv[1:3] == ['container', 'list'] and raises['left']:
                raises['left'] -= raises['left'] > 0
                raise RuntimeError('unexpected')
            return original(argv, timeout)

        def mend_after_first_stop(seconds):
            if self.stops() and raises['left'] < 0:
                raises['left'] = 1       # the next check still breaks, its stop can read the list
        self.world.run = broken
        self.world.sleep_hook = mend_after_first_stop
        self.assertEqual(dog.watch(), wd.EXIT_FAIL_CLOSED)
        self.assertEqual(set(self.world.stop_calls()), {SERVE})
        self.assertEqual(self.world.apps[SERVE]['state'], 'stopped')
        stops = self.stops()
        self.assertEqual([(r['action'], r['stop']['confirmed']) for r in stops],
                         [('fail-closed', False), ('fail-closed', True)])
        self.assertEqual(self.ledger()[-1], stops[-1])
        self.assertEqual(wd.parse_iso(stops[1]['stop']['startedAt']) - wd.parse_iso(stops[0]['stop']['endedAt']),
                         timedelta(seconds=30))
        self.assertEqual([s['confirmed'] for s in dog.state['stops']], [False, True])
        self.assertTrue(any('RuntimeError' in line for line in self.world.err_lines))
        self.assertEqual(sum('stop them by hand' in line for line in self.world.err_lines), 1)

    def test_a_stop_that_breaks_counts_as_unconfirmed_and_is_tried_again(self):
        # check() keeps failing, so the run fails closed after 5 minutes; the first stop itself raises. That try is in
        # the ledger and the state like any unconfirmed stop; the watchdog does not exit, waits one interval and stops
        # again; it exits with 4 once a stop is confirmed.
        dog = self.dog()
        dog.check()

        def broken_billing(errors, force=False):
            raise RuntimeError('unexpected')
        dog.read_billing = broken_billing
        original, tries = dog.stop_all, []

        def flaky_stop(reason):
            tries.append(reason)
            if len(tries) == 1:
                raise RuntimeError('the stop broke')
            return original(reason)
        dog.stop_all = flaky_stop
        self.assertEqual(dog.watch(), wd.EXIT_FAIL_CLOSED)
        self.assertEqual(tries, ['fail-closed', 'fail-closed'])
        stops = self.stops()
        self.assertEqual([(r['action'], r['stop']['reason'], r['stop']['confirmed']) for r in stops],
                         [('fail-closed', 'fail-closed', False), ('fail-closed', 'fail-closed', True)])
        self.assertIn('RuntimeError', stops[0]['stop']['error'])
        self.assertEqual(wd.parse_iso(stops[1]['stop']['startedAt']) - wd.parse_iso(stops[0]['at']), timedelta(seconds=30))
        self.assertEqual([(s['reason'], s['confirmed']) for s in dog.state['stops']],
                         [('fail-closed', False), ('fail-closed', True)])
        state = json.loads((self.tmp / 'state.json').read_text(encoding='utf-8'))
        self.assertEqual([s['confirmed'] for s in state['stops']], [False, True])
        self.assertEqual(self.world.apps[SERVE]['state'], 'stopped')

    def test_pid_files_never_end_the_wrong_process(self):
        dog = self.dog()
        cases = {'system.pid': '4', 'self.pid': str(os.getpid()), 'text.pid': 'router', 'empty.pid': ''}
        for name, text in cases.items():
            (self.tmp / name).write_text(text, encoding='utf-8')
        results = {name: dog.stop_pid_file(str(self.tmp / name))['result'] for name in cases}
        self.assertEqual(results, {'system.pid': 'skipped', 'self.pid': 'skipped', 'text.pid': 'failed', 'empty.pid': 'failed'})
        self.assertEqual(self.world.killed, [])

    def test_a_reused_process_id_is_never_ended(self):
        # A pid file outlives its process; the system may give the id to another process later. Only a process that
        # already ran when the file was written can be the one it names.
        dog = self.dog()
        pid_file = self.tmp / 'router.pid'
        pid_file.write_text('987', encoding='utf-8')
        written = datetime.fromtimestamp(pid_file.stat().st_mtime, UTC)
        self.world.started[987] = written + timedelta(minutes=5)
        report = dog.stop_pid_file(str(pid_file))
        self.assertEqual((report['result'], self.world.killed), ('skipped', []))
        self.assertIn('reused', report['error'])
        self.world.started[987] = written - timedelta(minutes=5)
        self.assertEqual(dog.stop_pid_file(str(pid_file))['result'], 'killed')
        del self.world.started[987]          # start time unknown: ended as before
        self.assertEqual(dog.stop_pid_file(str(pid_file))['result'], 'killed')
        self.assertEqual(self.world.killed, [987, 987])

    def test_with_modal_gone_the_local_run_is_still_stopped(self):
        pid_file = self.tmp / 'router.pid'
        pid_file.write_text('987', encoding='utf-8')
        path = self.config(stopLocal={'dockerContainers': ['runner'], 'pidFiles': [str(pid_file)]})
        dog = wd.Watchdog(wd.load_config(path, T0), self.world)
        dog.check()
        for call in ('container list', 'app list', 'billing report', 'app stop'):
            self.world.failing[call] = -1

        def ctrl_c_after_two_stops(seconds):
            if len(self.stops()) == 2:
                raise KeyboardInterrupt
        self.world.sleep_hook = ctrl_c_after_two_stops
        # Nothing can be confirmed while Modal is gone: it keeps stopping at every check until someone ends it.
        self.assertEqual(wd.main(['--config', str(path)], ops=self.world), wd.EXIT_OK)
        self.assertNotIn('runner', self.world.docker_running)
        self.assertEqual(self.world.killed, [987, 987])
        self.assertEqual([(r['action'], r['stop']['confirmed'], r['stop']['remaining']) for r in self.stops()],
                         [('fail-closed', False, [SERVE])] * 2)
        self.assertEqual(sum('stop them by hand' in line for line in self.world.err_lines), 2)
        self.assertEqual(self.ledger()[-1]['action'], 'exit')


class Once(Base):
    def test_once_prints_one_line_and_stops_nothing(self):
        self.world.app(SERVE, SERVE_NAME)
        self.world.container(C1, SERVE, T0 - timedelta(hours=1))
        path = self.config()
        self.assertEqual(wd.main(['--config', str(path), '--once'], ops=self.world), wd.EXIT_OK)
        (line,) = self.world.out_lines
        self.assertEqual((line['schema'], line['mode'], line['action']), (wd.CHECK_SCHEMA, 'once', 'none'))
        self.assertAlmostEqual(line['totalUsd'], 10, places=5)
        path = self.config(limitUsd=5, warnUsd=4)
        self.assertEqual(wd.main(['--config', str(path), '--once'], ops=self.world), wd.EXIT_LIMIT)
        self.assertEqual(self.world.out_lines[-1]['action'], 'limit')
        self.assertEqual(self.world.stop_calls(), [])
        self.world.failing['container list'] = 1
        self.assertEqual(wd.main(['--config', str(path), '--once'], ops=self.world), wd.EXIT_FAILED)
        self.assertFalse(self.world.out_lines[-1]['containersRead'])
        self.assertEqual(len(self.world.modal_calls('billing report')), 3, '--once always asks for the bill')

    def test_ctrl_c_saves_and_exits_cleanly(self):
        self.world.app(SERVE, SERVE_NAME)
        self.world.container(C1, SERVE, T0)
        path = self.config()

        def interrupt(seconds):
            if len(self.world.modal_calls('container list')) >= 2:
                raise KeyboardInterrupt
        self.world.sleep_hook = interrupt
        self.assertEqual(wd.main(['--config', str(path)], ops=self.world), wd.EXIT_OK)
        self.assertEqual(self.world.out_lines[-1]['schema'], wd.EXIT_SCHEMA)
        self.assertEqual(self.ledger()[-1]['action'], 'exit')
        self.assertEqual(self.world.stop_calls(), [])


class Redaction(unittest.TestCase):
    def test_key_like_text_is_masked_and_kept_short(self):
        text = ('Error: token_id=ak-1234567890abcdef token_secret: as-abcdefghijk1234 Authorization: Bearer abc.def '
                'api_key=sk-live-zzz ' + 'x' * 40 + ' MODAL_TOKEN_SECRET=qwerty')
        masked = wd.redact(text)
        for secret in ('ak-1234567890abcdef', 'as-abcdefghijk1234', 'abc.def', 'sk-live-zzz', 'x' * 40, 'qwerty'):
            self.assertNotIn(secret, masked)
        self.assertLessEqual(len(wd.redact('word ' * 500)), wd.MAX_ERROR_CHARS + 3)


class RealCommands(unittest.TestCase):
    def test_commands_run_with_utf8_and_time_limits(self):
        ops = wd.SystemOps()
        done = ops.run([sys.executable, '-c', 'import os, sys; sys.stdout.write("é " + os.environ["COLUMNS"])'], 60)
        self.assertEqual((done.code, done.stdout), (0, 'é 400'))
        self.assertEqual(ops.run(['factory-no-such-command-x'], 10).code, 127)
        self.assertEqual(ops.run([sys.executable, '-c', 'import time; time.sleep(30)'], 0.5).code, 124)

    def test_process_start_times(self):
        ops = wd.SystemOps()
        child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(30)'])
        try:
            started = ops.process_started(child.pid)
            if os.name == 'nt' or Path('/proc/self/stat').exists():
                self.assertIsNotNone(started)
                self.assertLess(abs((datetime.now(UTC) - started).total_seconds()), 60)
        finally:
            child.kill()
            child.wait()
        self.assertIsNone(ops.process_started(2 ** 22 + 7))   # no such process


if __name__ == '__main__':
    unittest.main()
