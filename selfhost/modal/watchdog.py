"""Spend watchdog: stop paid Modal runs before they pass a set spending limit.

Why
---
Paid runs on Modal must never pass the approved limit. Modal's own billing report shows complete
hours only and can arrive late, so it cannot stop a run in time. This watchdog keeps its own count
from the running containers, compares it with Modal's report, and stops the run itself.

How it counts
-------------
- Every `intervalS` seconds (default 30) it runs `modal container list --json` and
  `modal app list --json`. A watched app is one whose name matches an entry of `apps`
  (`exact:<name>` or `prefix:<text>`). An app seen once stays watched for this state file.
- Each container of a watched app counts from the start time Modal reports (not from the moment
  the watchdog first saw it) at its app's `usdPerHour`: up to now while it runs, and up to the
  first check that no longer listed it once it is gone. A container whose start time is "Pending"
  or empty has not started and costs nothing yet. This is the "metered" count.
- Every `billingEveryS` seconds (default 600) it runs `modal billing report --start <since,
  rounded down to the hour> --end <start of this hour> --resolution h --json` and adds up the
  watched apps for each complete hour. This is the "billed" count.
- For each complete hour the total takes the higher of billed and metered; after the last complete
  hour it takes metered. So the total is never below metered, and never below billed plus metered
  after the last complete hour.
- The state file keeps every container seen and the billing figures, so a restarted watchdog
  continues the same total over all sessions that share `since`. A missing state file starts from
  zero; a broken one, or one written for another `since`, keeps the watchdog from starting.

What it does
------------
- One JSON line per check goes to the ledger: time, metered, billed, total, running containers and
  the action taken. `unmatchedRules` lists the `exact:` names no app has (a misspelt name watches
  nothing); the first check that reads the app list prints them once on stderr.
- At `warnUsd` the action is `warn` (also printed once).
- When the total, plus what the running containers would add over one more interval and one more
  minute for the stop itself, reaches `limitUsd`, it stops the run: `modal app stop --yes <app id>`
  for every watched app that is not stopped yet (a failed stop does not skip the others),
  `docker stop` for the listed local containers, and it ends the processes named in the pid files
  (never a process that started after its pid file was written: the system gave that id out again).
  Then it checks every 15 seconds, for up to 5 minutes, that Modal shows those apps stopped and no
  watched container left, and repeats the stop where needed. Action `stopped`; `stop.confirmed`
  says whether Modal showed everything stopped. Exit code 3, but only after a confirmed stop.
  Running it again is safe: an app that is already stopped (or `disabled`, Modal's state for a
  stopped app kept from clean-up) counts as done.
- A stop that is not confirmed (Modal refused it, or could not be read, or the stop itself broke)
  prints an error and the watchdog keeps running. That stop already kept trying for 5 minutes; the
  watchdog waits one `intervalS`, then runs the whole stop again (Modal apps, local containers, pid
  files) while the limit still holds, so a new try starts about every 5.5 minutes, with a ledger
  line and a state entry (`stops`) for every try, until a stop is confirmed; then it exits with 3.
  While such a stop is pending, a check that itself fails stops again at once (no 5-minute wait).
  If the limit no longer holds (the look-ahead fell once the containers were gone), it goes on
  watching as before. A last `stops` entry with `confirmed: false` in the state means: start
  nothing paid, even while `lastCheckAt` stays fresh.
- A failing call, or Modal output it does not understand, is logged (ledger and stderr, with
  anything that looks like a key masked) and tried again at the next check. If the container list
  cannot be read for 5 minutes in a row, or a check itself fails for that long, it stops the run
  the same way (fail closed): action `fail-closed`, exit code 4 after a confirmed stop. An
  unconfirmed one is tried again at every check, as above, while the container list stays
  unreadable (or the check keeps failing).

Usage
-----
  python selfhost/modal/watchdog.py --config spend-watch.json          watch until stopped
  python selfhost/modal/watchdog.py --config spend-watch.json --once   one check, one JSON line

Config (`factory.spend-watch/1`):
  {"schema": "factory.spend-watch/1", "limitUsd": 5, "warnUsd": 4, "since": "2026-01-01T09:00:00Z",
   "apps": [{"match": "exact:factory-qwen4-0123456789ab", "usdPerHour": 2.5},
            {"match": "prefix:bench-", "usdPerHour": 2.5}],
   "ledger": "/abs/spend.jsonl", "state": "/abs/spend-state.json", "intervalS": 30, "billingEveryS": 600,
   "stopLocal": {"dockerContainers": ["runner"], "pidFiles": ["/abs/router.pid"]}}
`schema`, `intervalS`, `billingEveryS` and `stopLocal` are optional. `modalCommand` (a list of
strings; default: this Python with `-m modal`) may name another Modal command line. Unknown keys
are refused, so a misspelt limit cannot pass unnoticed. `--once` also updates the state and the
ledger, and always asks for a fresh billing report.

Exit codes: 0 ended by Ctrl+C or SIGTERM (also while a stop is being tried again), or `--once`
below the limit; 1 bad config or state file, or `--once` could not read the containers; 3 limit
reached and the stop confirmed (`--once`: limit reached, it stops nothing); 4 stopped because the
container list could not be read (fail closed), stop confirmed. Without a confirmed stop it never
exits on its own.

Limits: read these before relying on it
---------------------------------------
- List prices only. `usdPerHour` is yours to give (Modal's list prices, see `prices.json`; a
  deployment's `usdPerSecondPerReplica` times 3600). Discounts, credits and invoice adjustments are
  not applied. Every container of a watched app costs that app's rate, so give the rate of its most
  expensive container (GPU plus reserved CPU and memory). CPU or memory used beyond the reservation
  shows up only in the billing report.
- Not counted: storage (volumes), data transfer (egress), image builds, apps that are not watched
  and other Modal environments. The billing report adds only rows of watched apps.
- Billing granularity: Modal reports complete hours only and may publish an hour late; until then
  the metered count stands for that hour. If Modal refuses the report (for example for a very long
  window), the error is logged and the metered count alone stands.
- A container that starts and ends between two checks is not seen; the billing report adds it once
  its hour is complete. Modal gives start times to the second.
- Spend keeps growing while Modal stops the containers; keep a margin between `limitUsd` and what
  you can afford to lose.
- Times come from this computer's clock and Modal's start times: keep the clock synchronised.
- If the watchdog is not running when a container ends, that container counts until the first check
  of the restarted watchdog (on the high side). Keep it running for the whole paid step.
- It uses the active Modal profile and its default environment, like `factory-selfhost`; set
  `MODAL_PROFILE` to the profile the deployment used. The start line names the profile.
- `modal app stop` is permanent: a stopped deployment needs a new deploy.
- Run one watchdog per state file; a `--once` check beside it is fine.
"""
import argparse
import json
import math
import os
import re
import signal
import subprocess
import sys
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from decimal import Decimal, InvalidOperation
from pathlib import Path

UTC = timezone.utc
HOUR = timedelta(hours=1)
CONFIG_SCHEMA = 'factory.spend-watch/1'
STATE_SCHEMA = 'factory.spend-watch.state/1'
CHECK_SCHEMA = 'factory.spend-watch.check/1'
STARTED_SCHEMA = 'factory.spend-watch.started/1'
EXIT_SCHEMA = 'factory.spend-watch.exit/1'

# Seconds.
FAIL_CLOSED_S = 300          # container list unreadable this long in a row: stop the run
STOP_MARGIN_S = 60           # time Modal may need to stop containers, counted before the limit
STOP_CONFIRM_S = 300         # how long the stop waits for Modal to show everything stopped
STOP_CONFIRM_EVERY_S = 15
BILLING_RETRY_S = 60         # a failed billing report is asked again after this
# Short call limits: while one call hangs, nothing else is checked.
LIST_TIMEOUT_S = 60
BILLING_TIMEOUT_S = 60
STOP_TIMEOUT_S = 60
LOCAL_TIMEOUT_S = 60
PID_START_SLACK_S = 2        # file times and process start times may differ by this much

EXIT_OK, EXIT_FAILED, EXIT_LIMIT, EXIT_FAIL_CLOSED = 0, 1, 3, 4
CONFIG_KEYS = frozenset({'schema', 'limitUsd', 'warnUsd', 'since', 'apps', 'ledger', 'state', 'intervalS',
                         'billingEveryS', 'stopLocal', 'modalCommand'})
# Modal app names: letters, digits, dashes, dots and underscores, below 64 characters.
APP_NAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,63}')
MIN_PREFIX = 4               # a shorter prefix could watch (and stop) unrelated apps
# What may be passed to `modal app stop`: never an option-like or empty word.
SAFE_ID = re.compile(r'[A-Za-z0-9][A-Za-z0-9_-]{2,127}')
DOCKER_NAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9_.-]{0,127}')
APP_DONE = ('stopped', 'disabled', 'unlisted')   # app list states that need no stop ('disabled': stopped, kept)
PENDING = ('', 'pending')
MAX_ERROR_CHARS = 300
SECRET_PATTERNS = (
    (re.compile(r'(?i)\b(bearer|basic)\s+\S+'), r'\1 [redacted]'),
    (re.compile(r'(?i)(token|secret|key|password|authorization|credential)s?(\w*)(\s*[=:]\s*)\S+'), r'\1\2\3[redacted]'),
    (re.compile(r'\b(?:ak|as|wk|ws|tk)-[A-Za-z0-9]{8,}'), '[redacted]'),
    (re.compile(r'[A-Za-z0-9+/_=-]{32,}'), '[redacted]'),
)


class SpendWatchError(Exception):
    code = 'SPEND_WATCH'


class ConfigError(SpendWatchError):
    code = 'SPEND_WATCH_CONFIG'


class StateError(SpendWatchError):
    code = 'SPEND_WATCH_STATE'


class ModalOutputError(ValueError):
    """Modal printed something this module does not understand."""


# ---------------------------------------------------------------- time

def iso(moment):
    return moment.astimezone(UTC).isoformat().replace('+00:00', 'Z')


def parse_iso(text):
    """An ISO time with a time zone, as UTC. Raises ValueError otherwise."""
    if not isinstance(text, str) or not text.strip():
        raise ValueError('expected an ISO time')
    text = text.strip()
    if text[-1] in 'Zz':
        text = text[:-1] + '+00:00'
    moment = datetime.fromisoformat(text)
    if moment.tzinfo is None:
        raise ValueError('the time has no time zone')
    return moment.astimezone(UTC)


def floor_hour(moment):
    return moment.astimezone(UTC).replace(minute=0, second=0, microsecond=0)


def billing_arg(moment):
    return moment.astimezone(UTC).strftime('%Y-%m-%dT%H:%M:%S+00:00')


def parse_start_time(value):
    """A container's start time from `modal container list --json`; None while it has not started.

    Modal prints the start in the local time zone with its offset ("2026-01-01 08:03:22-05:00"),
    or "Pending" before the container starts. Anything else is unknown output (ValueError).
    """
    if value is None or (isinstance(value, str) and value.strip().lower() in PENDING):
        return None
    return parse_iso(value)


# ---------------------------------------------------------------- Modal output

def _json_list(stdout, what):
    text = (stdout or '').strip()
    try:
        data = json.loads(text)
    except ValueError:
        # Tolerate a stray line before the JSON (a client notice), nothing else.
        start = text.find('\n[')
        try:
            data = json.loads(text[start + 1:]) if start >= 0 else None
        except ValueError:
            data = None
    if not isinstance(data, list) or not all(isinstance(row, dict) for row in data):
        raise ModalOutputError(f'{what}: expected a JSON list of objects')
    return data


def _text(row, key, what, allow_empty=True):
    value = row.get(key)
    if not isinstance(value, str) or (not allow_empty and not value):
        raise ModalOutputError(f'{what}: {key} is missing or not text')
    return value


def parse_containers(stdout):
    """Rows of `modal container list --json`: container_id, app_id, app_name, start_time."""
    rows = []
    for row in _json_list(stdout, 'container list'):
        if 'start_time' not in row:
            raise ModalOutputError('container list: start_time is missing')
        rows.append({'containerId': _text(row, 'container_id', 'container list', allow_empty=False),
                     'appId': _text(row, 'app_id', 'container list'),
                     'appName': _text(row, 'app_name', 'container list'),
                     'startTime': row['start_time']})
    return rows


def parse_apps(stdout):
    """Rows of `modal app list --json`: app_id, description (the app name), state, tasks, ..."""
    rows = []
    for row in _json_list(stdout, 'app list'):
        rows.append({'appId': _text(row, 'app_id', 'app list', allow_empty=False),
                     'appName': _text(row, 'description', 'app list'),
                     'state': _text(row, 'state', 'app list').strip().lower(),
                     'tasks': row.get('tasks')})
    return rows


def parse_billing(stdout):
    """Rows of `modal billing report --resolution h --json`.

    Each row: object_id, description (the app name), environment, interval_start (UTC, printed
    without a zone) and cost (a decimal string).
    """
    rows = []
    for row in _json_list(stdout, 'billing report'):
        start = _text(row, 'interval_start', 'billing report', allow_empty=False)
        try:
            text = start.strip()
            moment = datetime.fromisoformat(text[:-1] + '+00:00' if text[-1] in 'Zz' else text)
        except ValueError:
            raise ModalOutputError('billing report: interval_start is not an ISO time') from None
        moment = moment.replace(tzinfo=UTC) if moment.tzinfo is None else moment.astimezone(UTC)
        cost = row.get('cost')
        try:
            usd = Decimal(str(cost)) if isinstance(cost, (str, int, float)) and not isinstance(cost, bool) else None
        except InvalidOperation:
            usd = None
        if usd is None or not usd.is_finite():
            raise ModalOutputError('billing report: cost is not a number')
        rows.append({'objectId': _text(row, 'object_id', 'billing report'),
                     'appName': _text(row, 'description', 'billing report'),
                     'hour': floor_hour(moment), 'usd': usd})
    return rows


def redact(text):
    """Error text for logs: anything that looks like a key or token is masked, and it is kept short."""
    text = ' '.join(str(text).split())
    for pattern, replacement in SECRET_PATTERNS:
        text = pattern.sub(replacement, text)
    return text if len(text) <= MAX_ERROR_CHARS else '...' + text[-MAX_ERROR_CHARS:]


# ---------------------------------------------------------------- config

@dataclass(frozen=True)
class AppRule:
    kind: str
    text: str
    usd_per_hour: float

    @property
    def match(self):
        return f'{self.kind}:{self.text}'

    def matches(self, name):
        if not isinstance(name, str):
            return False
        return name == self.text if self.kind == 'exact' else name.startswith(self.text)


@dataclass(frozen=True)
class Config:
    limit_usd: float
    warn_usd: float
    since: datetime
    apps: tuple
    ledger: Path
    state: Path
    interval_s: float = 30.0
    billing_every_s: float = 600.0
    docker_containers: tuple = ()
    pid_files: tuple = ()
    modal_command: tuple = ()

    @property
    def since_hour(self):
        return floor_hour(self.since)

    def rate_for(self, name):
        """The hourly rate of an app name, or None when no rule watches it. Overlaps take the highest."""
        rates = [rule.usd_per_hour for rule in self.apps if rule.matches(name)]
        return max(rates) if rates else None


def _number(data, key, low, high, default=None, above_low=False):
    value = data.get(key, default)
    if value is None:
        raise ConfigError(f'{key} is required')
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ConfigError(f'{key} must be a number')
    if value < low or value > high or (above_low and value == low):
        raise ConfigError(f'{key} must be {"above" if above_low else "at least"} {low} and at most {high}')
    return float(value)


def _abs_path(value, key):
    if not isinstance(value, str) or not value.strip() or not os.path.isabs(value):
        raise ConfigError(f'{key} must be an absolute path')
    return Path(value)


def parse_config(data, now=None):
    if not isinstance(data, dict):
        raise ConfigError('the config must be a JSON object')
    unknown = sorted(set(data) - CONFIG_KEYS)
    if unknown:
        raise ConfigError(f'unknown config keys: {unknown}')
    if data.get('schema', CONFIG_SCHEMA) != CONFIG_SCHEMA:
        raise ConfigError(f'schema must be {CONFIG_SCHEMA}')
    limit = _number(data, 'limitUsd', 0, 1_000_000, above_low=True)
    warn = _number(data, 'warnUsd', 0, limit)
    try:
        since = parse_iso(data.get('since'))
    except ValueError:
        raise ConfigError('since must be an ISO time with a time zone, for example 2026-01-01T09:00:00Z') from None
    if since > (now or datetime.now(UTC)) + timedelta(minutes=5):
        raise ConfigError('since lies in the future')
    apps = data.get('apps')
    if not isinstance(apps, list) or not 1 <= len(apps) <= 64:
        raise ConfigError('apps must list 1 to 64 watched apps')
    rules = []
    for item in apps:
        if not isinstance(item, dict) or set(item) != {'match', 'usdPerHour'}:
            raise ConfigError('each app needs exactly match and usdPerHour')
        kind, _, text = item['match'].partition(':') if isinstance(item['match'], str) else ('', '', '')
        if not ((kind == 'exact' or (kind == 'prefix' and len(text) >= MIN_PREFIX)) and APP_NAME.fullmatch(text)):
            raise ConfigError(f'match must be "exact:<app name>" or "prefix:<at least {MIN_PREFIX} characters of an app name>"')
        rules.append(AppRule(kind, text, _number(item, 'usdPerHour', 0, 10_000, above_low=True)))
    ledger = _abs_path(data.get('ledger'), 'ledger')
    state = _abs_path(data.get('state'), 'state')
    if os.path.normcase(os.path.abspath(ledger)) == os.path.normcase(os.path.abspath(state)):
        raise ConfigError('ledger and state must be different files')
    stop_local = data.get('stopLocal', {})
    if not isinstance(stop_local, dict) or set(stop_local) - {'dockerContainers', 'pidFiles'}:
        raise ConfigError('stopLocal may hold only dockerContainers and pidFiles')
    containers = stop_local.get('dockerContainers', [])
    if not isinstance(containers, list) or not all(isinstance(name, str) and DOCKER_NAME.fullmatch(name) for name in containers):
        raise ConfigError('stopLocal.dockerContainers must list Docker container names')
    pid_files = stop_local.get('pidFiles', [])
    if not isinstance(pid_files, list):
        raise ConfigError('stopLocal.pidFiles must list absolute paths')
    modal_command = data.get('modalCommand', [])
    if not isinstance(modal_command, list) or len(modal_command) > 8 or not all(isinstance(part, str) and part for part in modal_command):
        raise ConfigError('modalCommand must be a short list of words')
    return Config(limit_usd=limit, warn_usd=warn, since=since, apps=tuple(rules), ledger=ledger, state=state,
                  interval_s=_number(data, 'intervalS', 5, 120, default=30),
                  billing_every_s=_number(data, 'billingEveryS', 60, 3600, default=600),
                  docker_containers=tuple(containers),
                  pid_files=tuple(str(_abs_path(path, 'stopLocal.pidFiles')) for path in pid_files),
                  modal_command=tuple(modal_command))


def load_config(path, now=None):
    try:
        # utf-8-sig: a config written by Windows PowerShell may start with a byte-order mark.
        data = json.loads(Path(path).read_text(encoding='utf-8-sig'))
    except OSError as error:
        raise ConfigError(f'cannot read the config ({type(error).__name__})') from None
    except ValueError:
        raise ConfigError('the config is not valid JSON') from None
    return parse_config(data, now)


# ---------------------------------------------------------------- state

def new_state(config, now):
    return {'schema': STATE_SCHEMA, 'since': iso(config.since), 'createdAt': iso(now), 'updatedAt': None,
            'lastCheckAt': None, 'containers': {}, 'apps': {}, 'billing': None, 'warnedAt': None, 'stops': []}


def _is_time(value, optional=False):
    if value is None:
        return optional
    try:
        parse_iso(value)
        return True
    except ValueError:
        return False


def _is_amount(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) and value >= 0


def validate_state(data, config):
    if not isinstance(data, dict) or data.get('schema') != STATE_SCHEMA:
        raise StateError(f'the state file is not {STATE_SCHEMA}')
    if not _is_time(data.get('since')) or parse_iso(data['since']) != config.since:
        raise StateError('the state file belongs to another "since"; use a new state file for a new budget window')
    containers, apps, billing = data.get('containers'), data.get('apps'), data.get('billing')
    if not isinstance(containers, dict) or not isinstance(apps, dict) or not isinstance(data.get('stops'), list):
        raise StateError('the state file is damaged')
    for entry in containers.values():
        if not (isinstance(entry, dict) and isinstance(entry.get('appId'), str) and isinstance(entry.get('appName'), str)
                and _is_amount(entry.get('usdPerHour')) and _is_time(entry.get('startedAt'), optional=True)
                and _is_time(entry.get('firstSeenAt')) and _is_time(entry.get('lastSeenAt'))
                and _is_time(entry.get('endedAt'), optional=True)):
            raise StateError('the state file has a damaged container entry')
    for entry in apps.values():
        if not (isinstance(entry, dict) and isinstance(entry.get('appName'), str) and isinstance(entry.get('state'), str)
                and _is_amount(entry.get('usdPerHour'))):
            raise StateError('the state file has a damaged app entry')
    if billing is not None:
        if not (isinstance(billing, dict) and _is_time(billing.get('fetchedAt')) and _is_time(billing.get('through'))
                and isinstance(billing.get('hours'), dict)
                and all(_is_time(hour) and _is_amount(usd) for hour, usd in billing['hours'].items())):
            raise StateError('the state file has damaged billing figures')
    for key in ('lastCheckAt', 'warnedAt'):
        if not _is_time(data.get(key), optional=True):
            raise StateError(f'the state file has a damaged {key}')
    return data


def load_state(config, now):
    try:
        raw = config.state.read_text(encoding='utf-8')
    except FileNotFoundError:
        return new_state(config, now)
    except OSError as error:
        raise StateError(f'cannot read the state file ({type(error).__name__}); refusing to start from zero') from None
    try:
        data = json.loads(raw)
    except ValueError:
        raise StateError('the state file is not valid JSON; refusing to start from zero') from None
    return validate_state(data, config)


def write_json_atomic(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(f'{path.name}.{os.getpid()}.tmp')
    with open(temporary, 'w', encoding='utf-8', newline='\n') as handle:
        json.dump(data, handle, indent=1, sort_keys=True)
        handle.write('\n')
        handle.flush()
        os.fsync(handle.fileno())
    for attempt in range(6):
        try:
            os.replace(temporary, path)
            return
        except PermissionError:
            # Windows refuses the replace while another process reads the file; it is brief.
            if attempt == 5:
                raise
            time.sleep(0.2)


def append_line(path, record):
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, 'a', encoding='utf-8', newline='\n') as handle:
        handle.write(json.dumps(record) + '\n')
        handle.flush()
        os.fsync(handle.fileno())


# ---------------------------------------------------------------- cost math

def add_hours(buckets, start, end, usd_per_hour):
    """Spread the cost of [start, end) over UTC hour buckets."""
    cursor = start
    while cursor < end:
        hour = floor_hour(cursor)
        step_end = min(hour + HOUR, end)
        buckets[hour] = buckets.get(hour, 0.0) + (step_end - cursor).total_seconds() / 3600 * usd_per_hour
        cursor = step_end


def compute_totals(state, now, since_hour, margin_s):
    """Metered, billed and the total that is never below either. See the module notes."""
    metered_hours, running, running_rate = {}, [], 0.0
    for container_id, entry in sorted(state['containers'].items()):
        is_open = entry['endedAt'] is None
        if is_open:
            running.append({'containerId': container_id, 'appId': entry['appId'], 'appName': entry['appName'],
                            'startedAt': entry['startedAt'], 'usdPerHour': entry['usdPerHour']})
            # A pending container may start any moment: it counts for the look-ahead, not yet for the total.
            running_rate += entry['usdPerHour']
        if entry['startedAt'] is None:
            continue
        end = max(now, parse_iso(entry['lastSeenAt'])) if is_open else parse_iso(entry['endedAt'])
        add_hours(metered_hours, parse_iso(entry['startedAt']), end, entry['usdPerHour'])
    billing = state.get('billing')
    through = parse_iso(billing['through']) if billing else None
    billed_hours = {parse_iso(hour): usd for hour, usd in billing['hours'].items()} if billing else {}
    metered = billed = after = total = 0.0
    for hour in sorted(set(metered_hours) | set(billed_hours)):
        mine = metered_hours.get(hour, 0.0)
        metered += mine
        if through is not None and since_hour <= hour < through:
            theirs = billed_hours.get(hour, 0.0)
            billed += theirs
            total += max(mine, theirs)
        else:
            total += mine
            if through is None or hour >= through:
                after += mine
    total = max(total, metered, billed + after)   # equal by construction; kept as a guard
    return {'meteredUsd': metered, 'billedUsd': billed, 'billedThrough': iso(through) if through else None,
            'meteredAfterUsd': after, 'billedPlusAfterUsd': billed + after, 'totalUsd': total,
            'runningUsdPerHour': running_rate, 'projectedUsd': total + running_rate * margin_s / 3600,
            'running': running}


# ---------------------------------------------------------------- the system

def _windows_process_start(pid):
    """Creation time of a Windows process through the system API (standard library ctypes)."""
    import ctypes
    from ctypes import wintypes
    kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.OpenProcess.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
    kernel32.GetProcessTimes.restype = wintypes.BOOL
    kernel32.GetProcessTimes.argtypes = (wintypes.HANDLE,) + (ctypes.POINTER(wintypes.FILETIME),) * 4
    kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)
    handle = kernel32.OpenProcess(0x1000, False, pid)   # PROCESS_QUERY_LIMITED_INFORMATION
    if not handle:
        return None
    try:
        times = [wintypes.FILETIME() for _ in range(4)]
        if not kernel32.GetProcessTimes(handle, *(ctypes.byref(t) for t in times)):
            return None
        ticks = (times[0].dwHighDateTime << 32) | times[0].dwLowDateTime   # 100 ns steps since 1601
        return datetime(1601, 1, 1, tzinfo=UTC) + timedelta(microseconds=ticks // 10)
    finally:
        kernel32.CloseHandle(handle)


@dataclass(frozen=True)
class Result:
    code: int
    stdout: str = ''
    stderr: str = ''


class SystemOps:
    """Everything that touches the world: commands, processes, clocks, output. Tests replace it."""

    def run(self, argv, timeout):
        env = {**os.environ, 'PYTHONIOENCODING': 'utf-8', 'COLUMNS': '400'}
        try:
            done = subprocess.run(list(argv), stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout,
                                  env=env, check=False)
        except FileNotFoundError:
            return Result(127, '', f'{argv[0]}: command not found')
        except subprocess.TimeoutExpired:
            return Result(124, '', f'no answer within {timeout} s')
        except OSError as error:
            return Result(126, '', f'could not start ({type(error).__name__})')
        return Result(done.returncode, done.stdout.decode('utf-8', 'replace'), done.stderr.decode('utf-8', 'replace'))

    def kill_pid(self, pid):
        """End a process (and on Windows its children). Returns (result, detail)."""
        if os.name == 'nt':
            done = self.run(['taskkill', '/PID', str(pid), '/T', '/F'], LOCAL_TIMEOUT_S)
            if done.code == 0:
                return 'killed', ''
            return ('absent', '') if done.code == 128 else ('failed', redact(done.stderr or done.stdout))
        try:
            os.kill(pid, signal.SIGTERM)
            return 'killed', ''
        except ProcessLookupError:
            return 'absent', ''
        except OSError as error:
            return 'failed', type(error).__name__

    def process_started(self, pid):
        """When the process `pid` started (UTC), or None when that cannot be read (no such process too)."""
        try:
            if os.name == 'nt':
                return _windows_process_start(pid)
            stat = Path(f'/proc/{pid}/stat').read_text(encoding='ascii', errors='replace')
            ticks = int(stat[stat.rindex(')') + 2:].split()[19])   # field 22: start time in clock ticks since boot
            boot = next(int(line.split()[1]) for line in Path('/proc/stat').read_text().splitlines()
                        if line.startswith('btime '))
            return datetime.fromtimestamp(boot + ticks / os.sysconf('SC_CLK_TCK'), UTC)
        except (OSError, ValueError, IndexError, StopIteration, AttributeError):
            return None

    def now(self):
        return datetime.now(UTC)

    def monotonic(self):
        return time.monotonic()

    def sleep(self, seconds):
        time.sleep(seconds)

    def out(self, line):
        print(line, flush=True)

    def err(self, line):
        print(line, file=sys.stderr, flush=True)


def _rounded(totals):
    return {key: (round(value, 6) if isinstance(value, float) else value) for key, value in totals.items()}


class Watchdog:
    def __init__(self, config, ops=None):
        self.config = config
        self.ops = ops or SystemOps()
        self.modal = list(config.modal_command) or [sys.executable, '-m', 'modal']
        self.state = load_state(config, self.ops.now())
        self.last_now = parse_iso(self.state['lastCheckAt']) if self.state['lastCheckAt'] else None
        # The fail-closed timer starts with this process: an old state never stops a run at once.
        self.last_ok = self.ops.monotonic()
        self.next_billing = None
        self.reported_unmatched = set()
        self.pending_stop = None     # the reason of a stop that was not confirmed: tried again at the next check

    # -- helpers

    def _now(self):
        """Wall time that never goes back, so a clock step cannot shrink the count."""
        now = self.ops.now()
        if self.last_now is not None and now < self.last_now:
            now = self.last_now
        self.last_now = now
        return now

    def _log(self, errors, call, text):
        entry = {'call': call, 'error': redact(text)}
        errors.append(entry)
        self.ops.err(json.dumps({'schema': 'factory.spend-watch.error/1', 'at': iso(self.ops.now()), **entry}))

    def _modal(self, args, timeout, call, errors):
        result = self.ops.run(self.modal + list(args), timeout)
        if result.code != 0:
            self._log(errors, call, f'exit {result.code}: {(result.stderr or result.stdout).strip()}')
            return None
        return result

    def _rate(self, name, app_id):
        rates = [rate for rate in (self.config.rate_for(name), (self.state['apps'].get(app_id) or {}).get('usdPerHour'))
                 if rate is not None]
        return max(rates) if rates else None

    def _remember_app(self, app_id, name, rate, state, seen_at):
        if not app_id:
            return
        entry = self.state['apps'].get(app_id)
        if entry is None:
            entry = self.state['apps'][app_id] = {'appName': name, 'usdPerHour': rate, 'state': state or 'unknown',
                                                  'firstSeenAt': iso(seen_at)}
        entry['usdPerHour'] = max(entry['usdPerHour'], rate)
        if state is not None:
            entry['state'] = state
            entry['listedAt'] = iso(seen_at)

    def save(self):
        self.state['updatedAt'] = iso(self.ops.now())
        try:
            write_json_atomic(self.config.state, self.state)
        except OSError as error:
            self.ops.err(json.dumps({'schema': 'factory.spend-watch.error/1', 'call': 'save state',
                                     'error': type(error).__name__}))

    def _ledger(self, record):
        try:
            append_line(self.config.ledger, record)
        except OSError as error:
            self.ops.err(json.dumps({'schema': 'factory.spend-watch.error/1', 'call': 'write ledger',
                                     'error': type(error).__name__}))

    # -- reading Modal

    def read_containers(self, errors):
        """Update the watched containers; False when the list could not be read or understood."""
        result = self._modal(['container', 'list', '--json'], LIST_TIMEOUT_S, 'container list', errors)
        if result is None:
            return False
        watched = []
        try:
            for row in parse_containers(result.stdout):
                rate = self._rate(row['appName'], row['appId'])
                if rate is not None:
                    watched.append((row, rate, parse_start_time(row['startTime'])))
        except ValueError as error:   # ModalOutputError included: nothing is applied from such a list
            self._log(errors, 'container list', f'unknown output: {error}')
            return False
        seen_at = self._now()
        containers, listed = self.state['containers'], set()
        for row, rate, started in watched:
            container_id = row['containerId']
            listed.add(container_id)
            entry = containers.get(container_id)
            if entry is None:
                entry = containers[container_id] = {'appId': row['appId'], 'appName': row['appName'], 'usdPerHour': rate,
                                                    'startedAt': None, 'firstSeenAt': iso(seen_at),
                                                    'lastSeenAt': iso(seen_at), 'endedAt': None}
            entry['usdPerHour'] = max(entry['usdPerHour'], rate)
            if started is not None and (entry['startedAt'] is None or started < parse_iso(entry['startedAt'])):
                entry['startedAt'] = iso(started)
            # Listed again after a check missed it: it ran all along, so it counts from its start again.
            entry['endedAt'] = None
            entry['lastSeenAt'] = iso(seen_at)
            if row['appId'] not in self.state['apps']:
                self._remember_app(row['appId'], row['appName'], rate, None, seen_at)
        for container_id, entry in containers.items():
            if entry['endedAt'] is None and container_id not in listed:
                entry['endedAt'] = iso(seen_at)
        return True

    def read_apps(self, errors):
        result = self._modal(['app', 'list', '--json'], LIST_TIMEOUT_S, 'app list', errors)
        if result is None:
            return False
        try:
            rows = parse_apps(result.stdout)
        except ModalOutputError as error:
            self._log(errors, 'app list', f'unknown output: {error}')
            return False
        seen_at, listed = self._now(), set()
        for row in rows:
            rate = self._rate(row['appName'], row['appId'])
            if rate is not None:
                listed.add(row['appId'])
                self._remember_app(row['appId'], row['appName'], rate, row['state'] or 'unknown', seen_at)
        for app_id, entry in self.state['apps'].items():
            if app_id not in listed and entry['state'] != 'stopped':
                entry['state'] = 'unlisted'
        return True

    def read_billing(self, errors, force=False):
        mono = self.ops.monotonic()
        if not force and self.next_billing is not None and mono < self.next_billing:
            return None
        asked = self._now()
        start, cutoff = self.config.since_hour, floor_hour(asked)
        previous = self.state['billing'] or {'hours': {}}
        if cutoff <= start:
            self.state['billing'] = {'fetchedAt': iso(asked), 'through': iso(start), 'hours': {}}
            self.next_billing = mono + self.config.billing_every_s
            return True
        result = self._modal(['billing', 'report', '--start', billing_arg(start), '--end', billing_arg(cutoff),
                              '--resolution', 'h', '--json'], BILLING_TIMEOUT_S, 'billing report', errors)
        try:
            rows = parse_billing(result.stdout) if result is not None else None
        except ModalOutputError as error:
            self._log(errors, 'billing report', f'unknown output: {error}')
            rows = None
        if rows is None:
            self.next_billing = mono + BILLING_RETRY_S
            return False
        hours = {}
        for row in rows:
            if not start <= row['hour'] < cutoff or (self.config.rate_for(row['appName']) is None
                                                    and row['objectId'] not in self.state['apps']):
                continue
            hours[row['hour']] = hours.get(row['hour'], Decimal(0)) + max(row['usd'], Decimal(0))
        merged = {iso(hour): float(usd) for hour, usd in hours.items()}
        # A later report never lowers an hour already reported (a late or partial answer cannot undercount).
        for hour, usd in previous['hours'].items():
            if parse_iso(hour) < cutoff:
                merged[hour] = max(merged.get(hour, 0.0), usd)
        self.state['billing'] = {'fetchedAt': iso(asked), 'through': iso(cutoff), 'hours': dict(sorted(merged.items()))}
        self.next_billing = mono + self.config.billing_every_s
        return True

    def unmatched_rules(self):
        """The `exact:` rules that no app seen so far matches (`prefix:` rules may wait for their run)."""
        names = {entry['appName'] for entry in self.state['apps'].values()}
        return [rule.match for rule in self.config.apps if rule.kind == 'exact' and rule.text not in names]

    # -- stopping

    def stop_targets(self):
        targets = {app_id for app_id, entry in self.state['apps'].items() if entry['state'] not in APP_DONE}
        targets |= {entry['appId'] for entry in self.state['containers'].values() if entry['endedAt'] is None}
        return sorted(target for target in targets if target)

    def stop_app(self, app_id):
        entry = self.state['apps'].get(app_id) or {}
        report = {'appId': app_id, 'appName': entry.get('appName')}
        if not SAFE_ID.fullmatch(app_id):
            return {**report, 'result': 'failed', 'error': 'not a usable app id'}
        result = self.ops.run(self.modal + ['app', 'stop', '--yes', app_id], STOP_TIMEOUT_S)
        text = f'{result.stderr} {result.stdout}'
        if result.code == 0:
            return {**report, 'result': 'stopped'}
        if 'already stopped' in text.lower():
            if entry:
                entry['state'] = 'stopped'
            return {**report, 'result': 'already-stopped'}
        return {**report, 'result': 'failed', 'error': redact(f'exit {result.code}: {text.strip()}')}

    def stop_docker(self, name):
        result = self.ops.run(['docker', 'stop', name], LOCAL_TIMEOUT_S)
        text = f'{result.stderr} {result.stdout}'
        if result.code == 0:
            return {'name': name, 'result': 'stopped'}
        if 'no such container' in text.lower():
            return {'name': name, 'result': 'absent'}
        return {'name': name, 'result': 'failed', 'error': redact(f'exit {result.code}: {text.strip()}')}

    def stop_pid_file(self, pid_file):
        report = {'pidFile': pid_file}
        try:
            text = Path(pid_file).read_text(encoding='utf-8-sig').strip()
            written = datetime.fromtimestamp(os.stat(pid_file).st_mtime, UTC)
        except FileNotFoundError:
            return {**report, 'result': 'absent'}
        except OSError as error:
            return {**report, 'result': 'failed', 'error': type(error).__name__}
        word = text.split()[0] if text else ''
        if not word.isdigit():
            return {**report, 'result': 'failed', 'error': 'no process id in the file'}
        pid = int(word)
        if pid <= 4 or pid == os.getpid():
            return {**report, 'pid': pid, 'result': 'skipped'}
        # A pid file outlives its process, and the system gives ids out again: a process that started after the
        # file was written is another one. Where the start time cannot be read, the process is ended as named.
        try:
            started = self.ops.process_started(pid)
        except Exception:  # noqa: BLE001 - an unreadable start time is the same as an unknown one
            started = None
        if started is not None and started > written + timedelta(seconds=PID_START_SLACK_S):
            return {**report, 'pid': pid, 'result': 'skipped',
                    'error': 'the process started after the pid file was written (a reused id)'}
        try:
            result, detail = self.ops.kill_pid(pid)
        except Exception as error:  # noqa: BLE001 - one failed kill must not end the stop
            result, detail = 'failed', type(error).__name__
        return {**report, 'pid': pid, 'result': result, **({'error': detail} if detail else {})}

    def stop_all(self, reason):
        """Stop every watched app that is not stopped, the local containers and processes; then confirm."""
        errors = []
        report = {'reason': reason, 'startedAt': iso(self._now()), 'modal': [], 'docker': [], 'pids': []}

        def each(step, items, key, label):
            for item in items:
                try:
                    report[key].append(step(item))
                except Exception as error:  # noqa: BLE001 - one broken stop must not skip the others
                    report[key].append({label: item, 'result': 'failed', 'error': redact(type(error).__name__)})

        def reads():
            results = []
            for read in (self.read_containers, self.read_apps):
                try:
                    results.append(read(errors))
                except Exception as error:  # noqa: BLE001 - keep stopping with what is known
                    self._log(errors, 'stop check', type(error).__name__)
                    results.append(False)
            return results

        reads()                                 # find watched apps and containers started since the last check
        each(self.stop_app, self.stop_targets(), 'modal', 'appId')
        each(self.stop_docker, self.config.docker_containers, 'docker', 'name')
        each(self.stop_pid_file, self.config.pid_files, 'pids', 'pidFile')
        deadline = self.ops.monotonic() + STOP_CONFIRM_S
        while True:
            containers_ok, apps_ok = reads()
            remaining = self.stop_targets()
            if containers_ok and apps_ok and not remaining:
                break
            if self.ops.monotonic() >= deadline:
                break
            self.save()
            self.ops.sleep(STOP_CONFIRM_EVERY_S)
            each(self.stop_app, self.stop_targets(), 'modal', 'appId')
        report.update(confirmed=containers_ok and apps_ok and not remaining, remaining=remaining,
                      endedAt=iso(self._now()), errors=errors[-20:])
        self.state['stops'].append({'at': report['startedAt'], 'reason': reason, 'confirmed': report['confirmed'],
                                    'remaining': remaining})
        if not report['confirmed']:
            self.ops.err(json.dumps({'schema': 'factory.spend-watch.error/1', 'call': 'stop',
                                     'error': 'Modal does not show every watched app stopped; stop them by hand now '
                                              '(the watchdog stops again at every check while the reason holds)',
                                     'remaining': remaining}))
        return report

    # -- checks

    def _level(self, totals):
        if totals['totalUsd'] >= self.config.limit_usd or totals['projectedUsd'] >= self.config.limit_usd:
            return 'limit'
        return 'warn' if totals['totalUsd'] >= self.config.warn_usd else 'ok'

    def _totals(self):
        return compute_totals(self.state, self._now(), self.config.since_hour,
                              self.config.interval_s + STOP_MARGIN_S)

    def _record(self, at, mode, totals, level, action, containers_read, errors):
        return {'schema': CHECK_SCHEMA, 'at': iso(at), 'mode': mode,
                **_rounded({key: value for key, value in totals.items() if key != 'running'}),
                'limitUsd': self.config.limit_usd, 'warnUsd': self.config.warn_usd, 'level': level,
                'action': action, 'containersRead': containers_read, 'running': totals['running'], 'errors': errors}

    def check(self, mode='watch'):
        """One check: read Modal, count, and in watch mode warn or stop. Returns the ledger record.

        The record shows the figures the decision was made on; after a stop, `stop.after` shows
        the figures once the stop is over.
        """
        errors = []
        containers_read = self.read_containers(errors)
        apps_read = self.read_apps(errors)
        self.read_billing(errors, force=mode == 'once')
        unmatched = self.unmatched_rules()
        if apps_read and set(unmatched) - self.reported_unmatched:
            # A misspelt deployment name watches nothing and so never stops it: say so once.
            self.reported_unmatched |= set(unmatched)
            self.ops.err(json.dumps({'schema': 'factory.spend-watch.error/1', 'at': iso(self.ops.now()), 'call': 'app list',
                                     'error': 'no app has these exact names; check the names', 'rules': unmatched}))
        totals = self._totals()
        at = self.last_now
        level = self._level(totals)
        action = 'warn' if level == 'warn' else 'error' if not containers_read else 'none'
        stop = None
        if mode == 'once':
            action = 'limit' if level == 'limit' else action
        elif level == 'limit':
            stop, action = self.stop_all('limit'), 'stopped'
        elif not containers_read and self.ops.monotonic() - self.last_ok >= FAIL_CLOSED_S:
            stop, action = self.stop_all('fail-closed'), 'fail-closed'
        record = self._record(at, mode, totals, level, action, containers_read, errors)
        record['unmatchedRules'] = unmatched
        if stop is not None:
            after = self._totals()
            stop['after'] = {'at': iso(self.last_now), **_rounded({key: after[key] for key in (
                'meteredUsd', 'billedUsd', 'totalUsd', 'runningUsdPerHour')}), 'running': after['running']}
            record['stop'] = stop
        self.state['lastCheckAt'] = iso(self.last_now)
        if mode == 'watch' and level == 'warn' and not self.state['warnedAt']:
            self.state['warnedAt'] = record['at']
            self.ops.out(json.dumps(record))
        elif stop is not None:
            self.ops.out(json.dumps(record))
        self.save()
        self._ledger(record)
        if containers_read:
            self.last_ok = self.ops.monotonic()
        return record

    def once(self):
        record = self.check('once')
        self.ops.out(json.dumps(record))
        if not record['containersRead']:
            return EXIT_FAILED
        return EXIT_LIMIT if record['level'] == 'limit' else EXIT_OK

    def modal_profile(self):
        """The active Modal profile, shown at the start so a wrong workspace is easy to spot."""
        result = self.ops.run(self.modal + ['profile', 'current'], LIST_TIMEOUT_S)
        name = result.stdout.strip() if result.code == 0 else ''
        return name if APP_NAME.fullmatch(name) else None

    def watch(self):
        config = self.config
        self.ops.out(json.dumps({'schema': STARTED_SCHEMA, 'at': iso(self.ops.now()), 'since': iso(config.since),
                                 'modalProfile': self.modal_profile(),
                                 'limitUsd': config.limit_usd, 'warnUsd': config.warn_usd,
                                 'apps': [{'match': rule.match, 'usdPerHour': rule.usd_per_hour} for rule in config.apps],
                                 'intervalS': config.interval_s, 'billingEveryS': config.billing_every_s,
                                 'ledger': str(config.ledger), 'state': str(config.state)}))
        while True:
            began = self.ops.monotonic()
            stop = None
            try:
                record = self.check('watch')
                stop = record.get('stop')
            except Exception as error:  # noqa: BLE001 - a bug must not leave a paid run unwatched
                self.ops.err(json.dumps({'schema': 'factory.spend-watch.error/1', 'call': 'check',
                                         'error': redact(f'{type(error).__name__}: {error}')}))
                # A stop still pending is tried again at once; otherwise the run fails closed after FAIL_CLOSED_S.
                reason = self.pending_stop or (
                    'fail-closed' if self.ops.monotonic() - self.last_ok >= FAIL_CLOSED_S else None)
                if reason is not None:
                    stop = self._stop_after_broken_check(reason)
            if stop is None:
                self.pending_stop = None
            elif stop.get('confirmed'):
                return EXIT_LIMIT if stop['reason'] == 'limit' else EXIT_FAIL_CLOSED
            else:
                # Not confirmed: a GPU may still run. Keep watching; the next check stops again while the limit
                # (or the fail-closed condition) still holds. A whole interval first: the stop itself took minutes.
                self.pending_stop = stop['reason']
                self.ops.sleep(config.interval_s)
                continue
            delay = config.interval_s - (self.ops.monotonic() - began)
            if delay > 0:
                self.ops.sleep(delay)

    def _stop_after_broken_check(self, reason):
        """The stop when check() itself failed; a stop that breaks counts as unconfirmed. Ledger and state either way."""
        action = 'stopped' if reason == 'limit' else 'fail-closed'
        try:
            stop = self.stop_all(reason)
        except Exception as again:  # noqa: BLE001 - a broken stop is tried again like an unconfirmed one
            error = redact(f'{type(again).__name__}: {again}')
            self.ops.err(json.dumps({'schema': 'factory.spend-watch.error/1', 'call': 'stop', 'error': error}))
            at = iso(self._now())
            stop = {'reason': reason, 'startedAt': at, 'endedAt': at, 'confirmed': False, 'remaining': [],
                    'error': error}
            self.state['stops'].append({'at': at, 'reason': reason, 'confirmed': False, 'remaining': [],
                                        'error': error})
        self.save()
        record = {'schema': CHECK_SCHEMA, 'at': iso(self._now()), 'mode': 'watch', 'action': action, 'stop': stop}
        self._ledger(record)
        self.ops.out(json.dumps(record))
        return stop

    def shutdown(self):
        now = self._now()
        totals = compute_totals(self.state, now, self.config.since_hour, self.config.interval_s + STOP_MARGIN_S)
        record = {'schema': EXIT_SCHEMA, 'at': iso(now), 'totalUsd': round(totals['totalUsd'], 6),
                  'running': totals['running']}
        self.save()
        self._ledger({**record, 'schema': CHECK_SCHEMA, 'mode': 'watch', 'action': 'exit'})
        self.ops.out(json.dumps(record))


def _interrupt(signum, frame):
    raise KeyboardInterrupt


def main(argv=None, ops=None):
    parser = argparse.ArgumentParser(description='Stop paid Modal runs before they pass a spending limit.')
    parser.add_argument('--config', required=True, help='factory.spend-watch/1 JSON file')
    parser.add_argument('--once', action='store_true', help='one check: print the total as one JSON line and exit')
    args = parser.parse_args(argv)
    real = ops is None
    ops = ops or SystemOps()
    try:
        watchdog = Watchdog(load_config(args.config, ops.now()), ops)
    except SpendWatchError as error:
        ops.err(json.dumps({'error': {'code': error.code, 'message': str(error)}}))
        return EXIT_FAILED
    if args.once:
        return watchdog.once()
    if real:
        for name in ('SIGTERM', 'SIGBREAK'):
            if hasattr(signal, name):
                signal.signal(getattr(signal, name), _interrupt)
    try:
        return watchdog.watch()
    except KeyboardInterrupt:
        watchdog.shutdown()
        return EXIT_OK


if __name__ == '__main__':
    sys.exit(main())
