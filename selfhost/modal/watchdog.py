"""Spend watchdog: stop paid Modal runs before they pass a set spending limit or a set time.

Why
---
Paid runs on Modal must never pass the approved limit. Modal's own billing report shows complete
hours only and can arrive late, so it cannot stop a run in time. This watchdog keeps its own count
from the running containers, compares it with Modal's report, and stops the run itself. It can also
stop the run at a set time (a deadline), and run your own stop commands for things outside Modal.

How it counts
-------------
- Every `intervalS` seconds (default 30) it runs `modal container list --json` and
  `modal app list --json`. A watched app is one whose name matches an entry of `apps`
  (`exact:<name>` or `prefix:<text>`). An app seen once stays watched for this state file.
- Modal bills a container from the moment it is created, but shows a start time only once the
  container runs; until then the start time reads "Pending". So by default (`countFrom:
  "earliest"`) each container counts from the earlier of two moments: the first check that listed
  it (Pending or not) and the start time Modal reports. A container first seen while Pending counts
  from that first sighting, also after its start time appears. A container already running when
  first seen counts from Modal's start time.
- The time from a container's creation to the first check that lists it is not seen (at most one
  `intervalS`). `startAllowanceS` (0 to 600 seconds, default 0) adds that much time, once, to every
  container: its count starts that much earlier.
- `countFrom: "start"` is the older rule: from Modal's start time only, so a Pending container costs
  nothing until it starts. It is there to compare with ledgers written under that rule. Containers
  kept in a state file from before the "earliest" rule (entries without `modalStartedAt`) go on by
  the older rule, so a total never jumps when the watchdog is updated in the middle of a run.
- Each container counts at its app's `usdPerHour`: up to now while it is listed, and up to the first
  check that no longer listed it once it is gone. This is the "metered" count.
- Every `billingEveryS` seconds (default 600) it runs `modal billing report --start <since,
  rounded down to the hour> --end <start of this hour> --resolution h --json` and adds up the
  watched apps for each complete hour. This is the "billed" count.
- For each complete hour the total takes the higher of billed and metered; after the last complete
  hour it takes metered. So the total is never below metered, and never below billed plus metered
  after the last complete hour.
- The state file keeps every container seen and the billing figures, so a restarted watchdog
  continues the same total over all sessions that share `since`. Each container entry keeps
  `firstSeenAt`, `modalStartedAt` (null while Pending), `startedAt` (when it starts to cost) and the
  rule it is counted by (`countFrom`, `allowanceS`). A missing state file starts from zero; a broken
  one, or one written for another `since`, keeps the watchdog from starting.
- The count never goes back: when this computer's clock is set back, time goes on with the computer's
  running time (its monotonic clock) until the clock has caught up.

What it does
------------
- One JSON line per check goes to the ledger: time, metered, billed, total, running containers, the
  deadline that applies (`stopAtUtc`, `deadlineFrom`: `config` or `file`) and the action taken.
  `unmatchedRules` lists the `exact:` names no app has (a misspelt name watches nothing); the first
  check that reads the app list prints them once on stderr.
- At `warnUsd` the action is `warn` (also printed once).
- When the total, plus what the listed containers (Pending ones too) would add over one more
  interval and one more minute for the stop itself, reaches `limitUsd`, it stops the run with the
  reason `limit` (action `stopped`, exit code 3 once the stop is confirmed).
- At the deadline it stops the run the same way with the reason `deadline` (action `deadline`, exit
  code 5 once the stop is confirmed). The deadline is the earlier of `stopAtUtc` (a time in the
  config) and the time in `deadlineFile`. That file is read again at every check and holds
  `{"schema": "factory.watchdog-deadline/1", "stopAtUtc": "<ISO time>"}`, so another program (for
  example the one that starts the paid run) can set, move and clear the deadline without restarting
  the watchdog. A missing file gives no deadline, also when a value was read from it before:
  removing the file clears its deadline. A file that cannot be read or understood is logged at every
  check and the last good value stays (none, if no good value was read since the watchdog started).
  When the limit and the deadline both hold at one check, the stop is a limit stop.
- A stop, whatever its reason, runs these steps in this order:
  1. `modal app stop --yes <app id>` for every watched app that is not stopped yet (a failed stop
     does not skip the others);
  2. `docker stop` for the listed local containers;
  3. it ends the processes named in the pid files (never a process that started after its pid file
     was written: the system gave that id out again). They end before the commands run, so a
     program that could start new paid work is gone first;
  4. it runs each command of `stopLocal.commands`, in list order, that is made for this reason
     (`reasons`, default all three: `limit`, `deadline`, `fail-closed`). A command made only for
     other reasons is skipped and plays no part in the confirmation. A command runs without a shell,
     with no input, and with its own time limit (`timeoutS`): at the limit it is ended together with
     every process it started, and that run counts as failed. One failing command never skips the
     next.
  From step 4 on it checks for up to 5 minutes that Modal shows those apps stopped and no watched
  container left, and that the check command (`confirmArgv`) of every command that ran exits 0. The
  commands run in the background, one after another, while Modal is read every 15 seconds and what
  it still shows is stopped again, so a slow command never holds back the next Modal stop. Once
  every command has run, each check runs; where a check fails, that command runs again and is
  checked again every 15 seconds. A command still running when the 5 minutes are over is waited for
  (its own time limit ends it) and checked once more. The stop is confirmed only when all of this
  holds. `stop.confirmed`
  says whether it is; `stop.remainingCommands` names the commands whose check still fails;
  `stop.commands` lists every run (name, step, exit code, seconds and the end of its output, with
  anything that looks like a key masked). Running a stop again is safe: an app that is already
  stopped (or `disabled`, Modal's state for a stopped app kept from clean-up) counts as done.
- A stop that is not confirmed (Modal refused it, or could not be read, a check command kept
  failing, or the stop itself broke) prints an error and the watchdog keeps running. That stop
  already kept trying for 5 minutes; the watchdog waits one `intervalS`, then runs the whole stop
  again while its reason still holds, so a new try starts about every 5.5 minutes, with a ledger
  line and a state entry (`stops`) for every try, until a stop is confirmed; then it exits with that
  reason's code. While such a stop is pending, a check that itself fails stops again at once (no
  5-minute wait). If the reason no longer holds (the look-ahead fell once the containers were gone,
  or the deadline file was removed), it goes on watching as before, with one exception: while a stop
  command's check still failed at the end of the last stop, the stop is tried again at every check
  even though its reason no longer holds (what the command stops, for example rented machines, may
  still run), and once that check passes it exits with that reason's code. A last `stops` entry with
  `confirmed: false` in the state means: start nothing paid, even while `lastCheckAt` stays fresh.
- A failing call, or Modal output it does not understand, is logged (ledger and stderr, with
  anything that looks like a key masked) and tried again at the next check. If the container list
  cannot be read for 5 minutes in a row, or a check itself fails for that long, it stops the run
  the same way (fail closed): reason and action `fail-closed`, exit code 4 after a confirmed stop.
  An unconfirmed one is tried again at every check, as above, while the container list stays
  unreadable (or the check keeps failing). A deadline that passes while checks keep failing still
  stops the run with the reason `deadline`.
- Modal still lists an app for a while after it stopped. So when every watched app that ran at the
  last check is missing from the app list at once, the reading is taken for another workspace's or
  environment's: it is logged, the containers go on counting, and it counts as a container list that
  cannot be read (stop after 5 minutes, as above).
- A stop also sends one `modal app stop` to a watched app that left the app list without being seen
  stopped (`unlisted`). Its result is in the report; the confirmation does not wait for it.
- Its output may have nobody left to read it (the program that started it is gone): the watchdog goes
  on, and the ledger has every record.

Usage
-----
  python selfhost/modal/watchdog.py --config spend-watch.json          watch until stopped
  python selfhost/modal/watchdog.py --config spend-watch.json --once   one check, one JSON line

Config (`factory.spend-watch/1`):
  {"schema": "factory.spend-watch/1", "limitUsd": 5, "warnUsd": 4, "since": "2026-01-01T09:00:00Z",
   "apps": [{"match": "exact:factory-qwen4-0123456789ab", "usdPerHour": 2.5},
            {"match": "prefix:bench-", "usdPerHour": 2.5}],
   "ledger": "/abs/spend.jsonl", "state": "/abs/spend-state.json", "intervalS": 30, "billingEveryS": 600,
   "countFrom": "earliest", "startAllowanceS": 30, "deadlineFile": "/abs/deadline.json",
   "stopLocal": {"dockerContainers": ["runner"], "pidFiles": ["/abs/router.pid"],
                 "commands": [{"name": "workers", "argv": ["/abs/stop-workers", "--all"],
                               "confirmArgv": ["/abs/stop-workers", "--all", "--check"],
                               "timeoutS": 300, "reasons": ["limit", "deadline"]}]}}
`limitUsd`, `warnUsd`, `since`, `apps`, `ledger` and `state` are required; the rest is optional.
`stopAtUtc` is an ISO time with a time zone. `deadlineFile` is an absolute path, not the ledger or
the state. A command needs `name` (letters, digits, dots, dashes, underscores; each name once),
`argv` and `confirmArgv` (lists of strings whose first word is the program's absolute path) and
`timeoutS` (1 to 3600 seconds); `reasons` lists some of `limit`, `deadline` and `fail-closed`, each
once. `modalCommand` (a list of strings; default: this Python with `-m modal`) may name another
Modal command line. Unknown keys are refused, also in `stopLocal` and in each command, so a
misspelt limit cannot pass unnoticed. `--once` also updates the state and the ledger, and always
asks for a fresh billing report; it never stops anything and never runs a command. A state file that
a running watchdog saved during that check stays as the watchdog wrote it.

Exit codes: 0 ended by Ctrl+C or SIGTERM (also while a stop is being tried again), or `--once`
below the limit and before the deadline; 1 bad config or state file, or `--once` could not read the
containers; 3 limit reached and the stop confirmed (`--once`: limit reached, it stops nothing); 4
stopped because the container list could not be read (fail closed), stop confirmed; 5 deadline
reached and the stop confirmed (`--once`: deadline passed, it stops nothing). Without a confirmed
stop it never exits on its own.

Limits: read these before relying on it
---------------------------------------
- List prices only. `usdPerHour` is yours to give (Modal's list prices, see `prices.json`; a
  deployment's `usdPerSecondPerReplica` times 3600). Discounts, credits and invoice adjustments are
  not applied. Every container of a watched app costs that app's rate, so give the rate of its most
  expensive container (GPU plus reserved CPU and memory). CPU or memory used beyond the reservation
  shows up only in the billing report.
- Not counted: storage (volumes), data transfer (egress), image builds, apps that are not watched
  and other Modal environments. The billing report adds only rows of watched apps. What your stop
  commands stop is not counted at all; the watchdog only runs them.
- Billing granularity: Modal reports complete hours only and may publish an hour late; until then
  the metered count stands for that hour. If Modal refuses the report (for example for a very long
  window), the error is logged and the metered count alone stands.
- A container that starts and ends between two checks is not seen; the billing report adds it once
  its hour is complete. The time from a container's creation to its first sighting counts only as
  far as `startAllowanceS` covers it. Modal gives start times to the second.
- Spend keeps growing while Modal stops the containers; keep a margin between `limitUsd` and what
  you can afford to lose.
- The limit and the deadline are looked at once per check, so a stop can start up to one
  `intervalS` after the moment itself.
- A stop command is trusted as far as its check: exit code 0 from `confirmArgv` counts as "all
  stopped". A command ended at its time limit may have done part of its work.
- A command whose `reasons` leave out `fail-closed` does not run when Modal cannot be read; what it
  would stop goes on until its own limits end it.
- Times come from this computer's clock and Modal's start times: keep the clock synchronised.
- If the watchdog is not running when a container ends, that container counts until the first check
  of the restarted watchdog (on the high side). Keep it running for the whole paid step.
- It uses the Modal profile that is active when it starts and that profile's default environment,
  like `factory-selfhost`; set `MODAL_PROFILE` to the profile the deployment used. The start line
  names the profile, and all its calls keep to it, also when another one is activated later.
- `modal app stop` is permanent: a stopped deployment needs a new deploy.
- Run one watchdog per state file; a `--once` check beside it is fine.
- A stop that is still being tried again lives only in the running watchdog: a restarted watchdog
  does not take it up unless its reason holds again. Check the last `stops` entry after a restart,
  and run the stop commands by hand when it shows `confirmed: false`.
"""
import argparse
import json
import math
import os
import re
import signal
import subprocess
import sys
import threading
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
DEADLINE_SCHEMA = 'factory.watchdog-deadline/1'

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
KILL_WAIT_S = 10             # after a timeout: how long to wait for the ended command to let go of its output
PID_START_SLACK_S = 2        # file times and process start times may differ by this much
MAX_START_ALLOWANCE_S = 600
MAX_COMMANDS = 16
MAX_COMMAND_WORDS = 64
MAX_COMMAND_TIMEOUT_S = 3600
MAX_DEADLINE_FILE_BYTES = 65536

EXIT_OK, EXIT_FAILED, EXIT_LIMIT, EXIT_FAIL_CLOSED, EXIT_DEADLINE = 0, 1, 3, 4, 5
STOP_REASONS = ('limit', 'deadline', 'fail-closed')
EXIT_BY_REASON = {'limit': EXIT_LIMIT, 'deadline': EXIT_DEADLINE, 'fail-closed': EXIT_FAIL_CLOSED}
ACTION_BY_REASON = {'limit': 'stopped', 'deadline': 'deadline', 'fail-closed': 'fail-closed'}
COUNT_FROM = ('earliest', 'start')
CONFIG_KEYS = frozenset({'schema', 'limitUsd', 'warnUsd', 'since', 'apps', 'ledger', 'state', 'intervalS',
                         'billingEveryS', 'stopLocal', 'modalCommand', 'countFrom', 'startAllowanceS', 'stopAtUtc',
                         'deadlineFile'})
STOP_LOCAL_KEYS = frozenset({'dockerContainers', 'pidFiles', 'commands'})
COMMAND_KEYS = frozenset({'name', 'argv', 'confirmArgv', 'timeoutS', 'reasons'})
COMMAND_REQUIRED = frozenset({'name', 'argv', 'confirmArgv', 'timeoutS'})
# Modal app names: letters, digits, dashes, dots and underscores, below 64 characters.
APP_NAME = re.compile(r'[A-Za-z0-9][A-Za-z0-9._-]{0,63}')
COMMAND_NAME = APP_NAME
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
    try:
        return moment.astimezone(UTC)
    except OverflowError:
        # A valid ISO time at the edge of the date range (for example 9999-12-31T23:59:59-01:00) has no UTC time.
        raise ValueError('the time lies outside the usable date range') from None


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
class StopCommand:
    """A command of `stopLocal.commands`: run at a stop, and confirmed by its own check command."""
    name: str
    argv: tuple
    confirm_argv: tuple
    timeout_s: float
    reasons: tuple = STOP_REASONS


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
    count_from: str = 'earliest'
    start_allowance_s: float = 0.0
    commands: tuple = ()
    stop_at: datetime = None
    deadline_file: Path = None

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


def _same_file(first, second):
    return os.path.normcase(os.path.abspath(first)) == os.path.normcase(os.path.abspath(second))


def _command_words(value, key):
    """A command line as a list of words: strings only, the program as an absolute path, never run by a shell."""
    if (not isinstance(value, list) or not 1 <= len(value) <= MAX_COMMAND_WORDS
            or not all(isinstance(word, str) and '\x00' not in word for word in value)):
        raise ConfigError(f'{key} must list 1 to {MAX_COMMAND_WORDS} words (strings)')
    if not value[0].strip() or not os.path.isabs(value[0]):
        raise ConfigError(f'{key} must start with the absolute path of the program')
    return tuple(value)


def _stop_commands(items):
    if not isinstance(items, list) or len(items) > MAX_COMMANDS:
        raise ConfigError(f'stopLocal.commands must list at most {MAX_COMMANDS} commands')
    commands, names = [], set()
    for number, item in enumerate(items):
        where = f'stopLocal.commands[{number}]'
        if not isinstance(item, dict):
            raise ConfigError(f'{where} must be an object')
        unknown, missing = sorted(set(item) - COMMAND_KEYS), sorted(COMMAND_REQUIRED - set(item))
        if unknown or missing:
            raise ConfigError(f'{where} needs name, argv, confirmArgv and timeoutS, and may add reasons'
                              f'{f"; unknown: {unknown}" if unknown else ""}{f"; missing: {missing}" if missing else ""}')
        name = item['name']
        if not isinstance(name, str) or not COMMAND_NAME.fullmatch(name):
            raise ConfigError(f'{where}.name must be a short name of letters, digits, dots, dashes and underscores')
        if name in names:
            raise ConfigError(f'{where}.name {name!r} is used twice')
        names.add(name)
        reasons = item.get('reasons', list(STOP_REASONS))
        if (not isinstance(reasons, list) or not reasons or not all(isinstance(reason, str) for reason in reasons)
                or len(set(reasons)) != len(reasons) or not set(reasons) <= set(STOP_REASONS)):
            raise ConfigError(f'{where}.reasons must list some of {list(STOP_REASONS)}, each once')
        try:
            timeout_s = _number(item, 'timeoutS', 1, MAX_COMMAND_TIMEOUT_S)
        except ConfigError as error:
            raise ConfigError(f'{where}.{error}') from None
        commands.append(StopCommand(name=name, argv=_command_words(item['argv'], f'{where}.argv'),
                                    confirm_argv=_command_words(item['confirmArgv'], f'{where}.confirmArgv'),
                                    timeout_s=timeout_s, reasons=tuple(reasons)))
    return tuple(commands)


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
    if _same_file(ledger, state):
        raise ConfigError('ledger and state must be different files')
    count_from = data.get('countFrom', 'earliest')
    if count_from not in COUNT_FROM:
        raise ConfigError('countFrom must be "earliest" or "start"')
    stop_at = None
    if 'stopAtUtc' in data:
        try:
            stop_at = parse_iso(data['stopAtUtc'])
        except ValueError:
            raise ConfigError('stopAtUtc must be an ISO time with a time zone, for example 2026-01-01T18:00:00Z') from None
    deadline_file = None
    if 'deadlineFile' in data:
        deadline_file = _abs_path(data['deadlineFile'], 'deadlineFile')
        if _same_file(deadline_file, ledger) or _same_file(deadline_file, state):
            raise ConfigError('deadlineFile must be a file of its own, not the ledger or the state')
    stop_local = data.get('stopLocal', {})
    if not isinstance(stop_local, dict) or set(stop_local) - STOP_LOCAL_KEYS:
        raise ConfigError('stopLocal may hold only dockerContainers, pidFiles and commands')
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
                  modal_command=tuple(modal_command), count_from=count_from,
                  start_allowance_s=_number(data, 'startAllowanceS', 0, MAX_START_ALLOWANCE_S, default=0),
                  commands=_stop_commands(stop_local.get('commands', [])), stop_at=stop_at,
                  deadline_file=deadline_file)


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
        # Entries written before first-sight counting have no modalStartedAt (see _upgrade_entry).
        if 'modalStartedAt' in entry and not (
                _is_time(entry['modalStartedAt'], optional=True) and entry.get('countFrom') in COUNT_FROM
                and _is_amount(entry.get('allowanceS')) and entry['allowanceS'] <= MAX_START_ALLOWANCE_S):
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
    validate_state(data, config)
    for entry in data['containers'].values():
        _upgrade_entry(entry)
    return data


def _upgrade_entry(entry):
    """A container entry from before first-sight counting keeps the rule it was counted by: from Modal's start
    time, with no allowance. So a total never jumps when the watchdog is updated in the middle of a run."""
    if 'modalStartedAt' not in entry:
        entry.update(modalStartedAt=entry['startedAt'], countFrom='start', allowanceS=0)


def counting_start(entry):
    """When a container starts to cost: see "How it counts". None while nothing is counted yet."""
    modal = parse_iso(entry['modalStartedAt']) if entry.get('modalStartedAt') else None
    if entry.get('countFrom') == 'start':
        base = modal
    else:
        first = parse_iso(entry['firstSeenAt'])
        base = first if modal is None else min(first, modal)
    if base is None:
        return None
    return iso(base - timedelta(seconds=entry.get('allowanceS') or 0))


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
                            'startedAt': entry['startedAt'], 'modalStartedAt': entry.get('modalStartedAt'),
                            'firstSeenAt': entry.get('firstSeenAt'), 'usdPerHour': entry['usdPerHour']})
            # Every listed container counts for the look-ahead, a Pending one too (it may start any moment). It
            # counts in the total from its counting start (startedAt), which is None only under countFrom "start".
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


class _Job:
    """A command running in a thread of its own (see SystemOps.start)."""

    def __init__(self, run, argv, timeout):
        self._result, self._error = None, None
        self._thread = threading.Thread(target=self._go, args=(run, argv, timeout), daemon=True)
        self._thread.start()

    def _go(self, run, argv, timeout):
        try:
            self._result = run(argv, timeout)
        except BaseException as error:  # noqa: BLE001 - handed to the waiting side
            self._error = error

    def wait(self, seconds):
        self._thread.join(max(0.0, seconds))
        if self._thread.is_alive():
            return None
        if self._error is not None:
            raise self._error
        return self._result


class SystemOps:
    """Everything that touches the world: commands, processes, clocks, output. Tests replace it."""

    profile = None   # the Modal profile every command gets once it is pinned (see Watchdog.watch)

    def pin_profile(self, name):
        self.profile = name

    def run(self, argv, timeout):
        """Run a command: an argument list (never a shell), stdin closed, output captured.

        At the time limit the command and every process it started are ended (Windows: `taskkill /T`; elsewhere:
        its own process group) and the result is exit code 124, so a child that keeps the output open can never
        hold up a stop.
        """
        env = {**os.environ, 'PYTHONIOENCODING': 'utf-8', 'COLUMNS': '400'}
        if self.profile is not None:
            env['MODAL_PROFILE'] = self.profile
        try:
            process = subprocess.Popen(list(argv), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                       stderr=subprocess.PIPE, env=env, start_new_session=os.name != 'nt')
        except FileNotFoundError:
            return Result(127, '', f'{argv[0]}: command not found')
        except (OSError, ValueError) as error:
            return Result(126, '', f'could not start ({type(error).__name__})')
        try:
            stdout, stderr = process.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            self._end_tree(process)
            return Result(124, '', f'no answer within {timeout} s')
        except BaseException:
            self._end_tree(process)
            raise
        return Result(process.returncode, stdout.decode('utf-8', 'replace'), stderr.decode('utf-8', 'replace'))

    def start(self, argv, timeout):
        """Start `run(argv, timeout)` in the background; the returned job's `wait(seconds)` gives the Result once
        the command is over, None while it still runs. Used for the stop commands, so Modal is stopped again
        while a slow command runs."""
        return _Job(self.run, list(argv), timeout)

    def _end_tree(self, process):
        """End a command and the processes it started; never raises, waits at most about 2 * KILL_WAIT_S."""
        try:
            if os.name == 'nt':
                subprocess.run(['taskkill', '/PID', str(process.pid), '/T', '/F'], stdin=subprocess.DEVNULL,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=KILL_WAIT_S, check=False)
            else:
                os.killpg(process.pid, signal.SIGKILL)
        except (OSError, subprocess.SubprocessError):
            pass
        try:
            process.kill()
        except OSError:
            pass
        try:
            process.communicate(timeout=KILL_WAIT_S)
        except (subprocess.SubprocessError, OSError, ValueError):
            pass   # a process outside the tree still holds the output open: its output is left behind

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
        self._print(line, sys.stdout)

    def err(self, line):
        self._print(line, sys.stderr)

    @staticmethod
    def _print(line, stream):
        """The program that started the watchdog may be gone, and its pipes with it. A line nobody can read must not
        end the watchdog or skip a stop; the ledger holds the same records."""
        try:
            print(line, file=stream, flush=True)
        except (OSError, ValueError):
            pass


def _rounded(totals):
    return {key: (round(value, 6) if isinstance(value, float) else value) for key, value in totals.items()}


class Watchdog:
    def __init__(self, config, ops=None):
        self.config = config
        self.ops = ops or SystemOps()
        self.modal = list(config.modal_command) or [sys.executable, '-m', 'modal']
        self.state = load_state(config, self.ops.now())
        self.loaded_at = self.state['updatedAt']     # which save of the state file this process started from
        self.last_now = parse_iso(self.state['lastCheckAt']) if self.state['lastCheckAt'] else None
        self.last_mono = self.ops.monotonic()
        # The fail-closed timer starts with this process: an old state never stops a run at once.
        self.last_ok = self.ops.monotonic()
        self.next_billing = None
        self.live_apps = set()       # watched apps this process's last good app list showed as not stopped
        self.just_ended = []         # containers the last container list no longer showed
        self.vanished = False        # the last app list lost every one of live_apps at once: not believed
        self.reported_unmatched = set()
        self.pending_stop = None     # the reason of a stop that was not confirmed: tried again at the next check
        self.pending_commands = []   # the stop commands whose check still failed at the end of that stop
        self.file_deadline = None    # the last good value read from deadlineFile; None once the file is gone

    # -- helpers

    def _now(self):
        """Wall time that never goes back, so a clock step cannot shrink the count. While the clock is behind, time
        goes on with the monotonic clock: standing still would count nothing until the clock has caught up."""
        now, mono = self.ops.now(), self.ops.monotonic()
        if self.last_now is not None and now < self.last_now:
            now = self.last_now + timedelta(seconds=max(0.0, mono - self.last_mono))
        self.last_now, self.last_mono = now, mono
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

    def save_once(self):
        """The save of `--once`: a watchdog that saved its state meanwhile knows more (its stops above all), so its
        file stays as it is."""
        try:
            if load_state(self.config, self.ops.now())['updatedAt'] != self.loaded_at:
                return
        except SpendWatchError:
            return
        self.save()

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
        containers, listed, self.just_ended = self.state['containers'], set(), []
        for row, rate, started in watched:
            container_id = row['containerId']
            listed.add(container_id)
            entry = containers.get(container_id)
            if entry is None:
                entry = containers[container_id] = {'appId': row['appId'], 'appName': row['appName'], 'usdPerHour': rate,
                                                    'startedAt': None, 'modalStartedAt': None,
                                                    'firstSeenAt': iso(seen_at), 'lastSeenAt': iso(seen_at),
                                                    'endedAt': None, 'countFrom': self.config.count_from,
                                                    'allowanceS': self.config.start_allowance_s}
            entry['usdPerHour'] = max(entry['usdPerHour'], rate)
            if started is not None and (entry['modalStartedAt'] is None or started < parse_iso(entry['modalStartedAt'])):
                entry['modalStartedAt'] = iso(started)
            entry['startedAt'] = counting_start(entry)
            # Listed again after a check missed it: it ran all along, so it counts from its start again.
            entry['endedAt'] = None
            entry['lastSeenAt'] = iso(seen_at)
            if row['appId'] not in self.state['apps']:
                self._remember_app(row['appId'], row['appName'], rate, None, seen_at)
        for container_id, entry in containers.items():
            if entry['endedAt'] is None and container_id not in listed:
                entry['endedAt'] = iso(seen_at)
                self.just_ended.append(container_id)
        return True

    def read_apps(self, errors):
        """Update the watched apps; False when the list could not be read, understood or believed.

        Modal goes on listing an app for a while after it stopped. So when every watched app that ran at the last
        check is missing at once, the list is another workspace's or environment's, not a finished run: neither this
        list nor the container list before it is used, and the fail-closed timer runs.
        """
        self.vanished = False
        result = self._modal(['app', 'list', '--json'], LIST_TIMEOUT_S, 'app list', errors)
        if result is None:
            return False
        try:
            rows = parse_apps(result.stdout)
        except ModalOutputError as error:
            self._log(errors, 'app list', f'unknown output: {error}')
            return False
        live = {app_id for app_id in self.live_apps if self.state['apps'][app_id]['state'] not in APP_DONE}
        if live and not live & {row['appId'] for row in rows}:
            self._log(errors, 'app list', f'every running watched app is gone from the list at once ({len(live)}); has '
                                          'the Modal profile or environment changed? This reading is not used')
            self.vanished = True
            for container_id in self.just_ended:
                self.state['containers'][container_id]['endedAt'] = None
            return False
        seen_at, listed = self._now(), set()
        for row in rows:
            rate = self._rate(row['appName'], row['appId'])
            if rate is not None:
                listed.add(row['appId'])
                self._remember_app(row['appId'], row['appName'], rate, row['state'] or 'unknown', seen_at)
        for app_id, entry in self.state['apps'].items():
            if app_id not in listed and entry['state'] not in ('stopped', 'disabled'):
                entry['state'] = 'unlisted'
        self.live_apps = {app_id for app_id in listed if self.state['apps'][app_id]['state'] not in APP_DONE}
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

    def read_deadline_file(self, errors):
        """The deadline from deadlineFile, read again at every check.

        A missing file gives no deadline, also when a value was read from it before (removing the file clears its
        deadline). A file that cannot be read or understood is logged and the last good value stays.
        """
        path = self.config.deadline_file
        if path is None:
            return None
        try:
            with open(path, 'rb') as handle:
                raw = handle.read(MAX_DEADLINE_FILE_BYTES + 1)
        except FileNotFoundError:
            self.file_deadline = None
            return None
        except OSError as error:
            self._log(errors, 'deadline file', f'cannot read it ({type(error).__name__}); the last good value stays')
            return self.file_deadline
        try:
            if len(raw) > MAX_DEADLINE_FILE_BYTES:
                raise ValueError('the file is too large')
            # utf-8-sig: a file written by Windows PowerShell may start with a byte-order mark.
            data = json.loads(raw.decode('utf-8-sig'))
            if not isinstance(data, dict) or data.get('schema') != DEADLINE_SCHEMA:
                raise ValueError(f'it is not {DEADLINE_SCHEMA}')
            moment = parse_iso(data.get('stopAtUtc'))
        except (ValueError, RecursionError) as error:
            self._log(errors, 'deadline file', f'not understood ({error}); the last good value stays')
            return self.file_deadline
        self.file_deadline = moment
        return moment

    def deadline(self, errors):
        """(time, 'config' | 'file') of the deadline that applies now: the earlier of stopAtUtc and the file's."""
        found = [(self.config.stop_at, 'config')] if self.config.stop_at is not None else []
        from_file = self.read_deadline_file(errors)
        if from_file is not None:
            found.append((from_file, 'file'))
        return min(found, key=lambda item: item[0]) if found else (None, None)

    def _deadline_reason(self):
        """'deadline' when the deadline has passed, for a check that broke before it could tell; never raises."""
        try:
            moment, _ = self.deadline([])
            return 'deadline' if moment is not None and self._now() >= moment else None
        except Exception:  # noqa: BLE001 - a broken read must not hide the fail-closed rule behind it
            return None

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

    def start_command(self, command, step):
        """Start one run of a stop command (`step` 'run', 'rerun' or 'confirm') in the background. Never raises."""
        argv = command.confirm_argv if step == 'confirm' else command.argv
        job = {'command': command, 'step': step, 'began': self.ops.monotonic(), 'handle': None, 'result': None}
        try:
            job['handle'] = self.ops.start(list(argv), command.timeout_s)
        except Exception as error:  # noqa: BLE001 - one broken command must not end the stop
            job['result'] = Result(126, '', f'{type(error).__name__}: {error}')
        return job

    def poll_command(self, job, seconds=0.0):
        """Wait up to `seconds` for a started command. Returns its report entry once it is over (short and masked:
        name, step, result, exit code, seconds and the tail of the output), None while it runs. Never raises."""
        result = job['result']
        if result is None:
            try:
                result = job['handle'].wait(seconds)
            except Exception as error:  # noqa: BLE001 - one broken command must not end the stop
                result = Result(126, '', f'{type(error).__name__}: {error}')
            if result is None:
                return None
            job['result'] = result
        entry = {'name': job['command'].name, 'step': job['step'], 'result': 'ok' if result.code == 0 else 'failed',
                 'exitCode': result.code, 'seconds': round(max(0.0, self.ops.monotonic() - job['began']), 3)}
        output = (result.stderr or '').strip() or (result.stdout or '').strip()
        if output:
            entry['output'] = redact(output)
        return entry

    @staticmethod
    def _command_steps(commands, window_over):
        """The command part of a stop, one step at a time. Yields ('run' | 'rerun' | 'confirm', command), each
        answered with that step's report entry, or ('wait', seconds). Every command runs once, in list order (one
        failing command never skips the next); then each is checked; a command whose check fails is run again and
        checked again every STOP_CONFIRM_EVERY_S until it passes or the window is over. Returns the commands whose
        check has not passed."""
        for command in commands:
            yield 'run', command
        pending = list(commands)
        while True:
            for command in list(pending):
                entry = yield 'confirm', command
                if entry['exitCode'] == 0:
                    pending.remove(command)
            if not pending or window_over():
                return pending
            yield 'wait', STOP_CONFIRM_EVERY_S
            for command in pending:
                yield 'rerun', command

    def stop_all(self, reason):
        """Stop every watched app that is not stopped, the local containers and processes, then run the stop
        commands made for this reason; then confirm."""
        errors = []
        report = {'reason': reason, 'startedAt': iso(self._now()), 'modal': [], 'docker': [], 'pids': [],
                  'commands': []}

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
            return [results[0] and not self.vanished, results[1]]

        reads()                                 # find watched apps and containers started since the last check
        each(self.stop_app, self.stop_targets(), 'modal', 'appId')
        each(self.stop_docker, self.config.docker_containers, 'docker', 'name')
        # The processes end before the commands run, so nothing can start new work while the commands stop it.
        each(self.stop_pid_file, self.config.pid_files, 'pids', 'pidFile')
        # An app that left the list without being seen stopped is most likely gone, but only Modal knows: one extra
        # stop, which the confirmation does not wait for.
        each(self.stop_app, sorted(app_id for app_id, entry in self.state['apps'].items()
                                   if entry['state'] == 'unlisted'), 'modal', 'appId')
        active = []                             # the commands made for this reason
        for command in self.config.commands:
            if reason in command.reasons:
                active.append(command)
            else:
                report['commands'].append({'name': command.name, 'step': 'skipped', 'result': 'skipped'})
        # The confirm window starts before the commands. The commands run in the background, one after another,
        # while Modal is read every STOP_CONFIRM_EVERY_S and what it still shows is stopped again: a slow command
        # never holds back the next Modal stop.
        window_end = self.ops.monotonic() + STOP_CONFIRM_S
        steps = self._command_steps(active, lambda: self.ops.monotonic() >= window_end)
        job, wait_until, unconfirmed = None, None, None

        def next_step(answer):
            nonlocal job, wait_until, unconfirmed
            try:
                step, item = steps.send(answer)
            except StopIteration as done:
                unconfirmed = done.value
                return
            if step == 'wait':
                wait_until = self.ops.monotonic() + item
            else:
                job = self.start_command(item, step)

        next_tick, ticks = self.ops.monotonic(), 0
        containers_ok = apps_ok = False
        remaining = self.stop_targets()
        next_step(None)
        while True:
            if self.ops.monotonic() >= next_tick:
                if ticks:
                    each(self.stop_app, self.stop_targets(), 'modal', 'appId')
                containers_ok, apps_ok = reads()
                remaining = self.stop_targets()
                ticks += 1
                self.save()
                next_tick = self.ops.monotonic() + STOP_CONFIRM_EVERY_S
            while unconfirmed is None:          # move the commands on as far as they go without waiting
                if job is not None:
                    entry = self.poll_command(job)
                    if entry is None:
                        break
                    report['commands'].append(entry)
                    job = None
                    next_step(entry)
                elif self.ops.monotonic() >= wait_until:
                    wait_until = None
                    next_step(None)
                else:
                    break
            modal_done = containers_ok and apps_ok and not remaining
            if unconfirmed is not None and ((modal_done and not unconfirmed)
                                            or self.ops.monotonic() >= window_end):
                break
            pause = next_tick - self.ops.monotonic()
            if wait_until is not None:
                pause = min(pause, wait_until - self.ops.monotonic())
            if job is not None:
                self.poll_command(job, max(0.0, pause))
            elif pause > 0:
                self.ops.sleep(pause)
        modal_done = containers_ok and apps_ok and not remaining
        commands_left = [command.name for command in unconfirmed]
        report.update(confirmed=modal_done and not commands_left, remaining=remaining, remainingCommands=commands_left,
                      endedAt=iso(self._now()), errors=errors[-20:])
        self.state['stops'].append({'at': report['startedAt'], 'reason': reason, 'confirmed': report['confirmed'],
                                    'remaining': remaining, 'remainingCommands': commands_left})
        if not report['confirmed']:
            problems = [] if modal_done else ['Modal does not show every watched app stopped']
            if commands_left:
                problems.append(f'the check of these stop commands still fails: {", ".join(commands_left)}')
            self.ops.err(json.dumps({'schema': 'factory.spend-watch.error/1', 'call': 'stop',
                                     'error': '; '.join(problems) + '; stop them by hand now '
                                              '(the watchdog stops again at every check while the reason holds)',
                                     'remaining': remaining, 'remainingCommands': commands_left}))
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
        containers_read = containers_read and not self.vanished
        self.read_billing(errors, force=mode == 'once')
        deadline, deadline_from = self.deadline(errors)
        unmatched = self.unmatched_rules()
        if apps_read and set(unmatched) - self.reported_unmatched:
            # A misspelt deployment name watches nothing and so never stops it: say so once.
            self.reported_unmatched |= set(unmatched)
            self.ops.err(json.dumps({'schema': 'factory.spend-watch.error/1', 'at': iso(self.ops.now()), 'call': 'app list',
                                     'error': 'no app has these exact names; check the names', 'rules': unmatched}))
        totals = self._totals()
        at = self.last_now
        level = self._level(totals)
        deadline_passed = deadline is not None and at >= deadline
        action = 'warn' if level == 'warn' else 'error' if not containers_read else 'none'
        stop = None
        if mode == 'once':
            action = 'limit' if level == 'limit' else 'deadline' if deadline_passed else action
        elif level == 'limit':
            stop, action = self.stop_all('limit'), 'stopped'
        elif deadline_passed:
            stop, action = self.stop_all('deadline'), 'deadline'
        elif not containers_read and self.ops.monotonic() - self.last_ok >= FAIL_CLOSED_S:
            stop, action = self.stop_all('fail-closed'), 'fail-closed'
        elif self.pending_stop is not None and self.pending_commands:
            # The last stop left a command whose check still fails (for example the machines it deletes may still
            # run). The stop is tried again until that check passes, even when its reason no longer holds.
            stop, action = self.stop_all(self.pending_stop), ACTION_BY_REASON[self.pending_stop]
        record = self._record(at, mode, totals, level, action, containers_read, errors)
        record['unmatchedRules'] = unmatched
        record['stopAtUtc'] = iso(deadline) if deadline is not None else None
        record['deadlineFrom'] = deadline_from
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
        if mode == 'once':
            self.save_once()
        else:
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
        if record['level'] == 'limit':
            return EXIT_LIMIT
        return EXIT_DEADLINE if record['action'] == 'deadline' else EXIT_OK

    def modal_profile(self):
        """The active Modal profile, shown at the start so a wrong workspace is easy to spot."""
        result = self.ops.run(self.modal + ['profile', 'current'], LIST_TIMEOUT_S)
        name = result.stdout.strip() if result.code == 0 else ''
        return name if APP_NAME.fullmatch(name) else None

    def watch(self):
        config = self.config
        # Every later call uses the profile shown here: `modal profile activate` in another terminal would
        # otherwise make the watchdog look (and stop) in another workspace from then on.
        profile = self.modal_profile()
        if profile is not None:
            self.ops.pin_profile(profile)
        self.ops.out(json.dumps({'schema': STARTED_SCHEMA, 'at': iso(self.ops.now()), 'since': iso(config.since),
                                 'modalProfile': profile,
                                 'limitUsd': config.limit_usd, 'warnUsd': config.warn_usd,
                                 'apps': [{'match': rule.match, 'usdPerHour': rule.usd_per_hour} for rule in config.apps],
                                 'intervalS': config.interval_s, 'billingEveryS': config.billing_every_s,
                                 'ledger': str(config.ledger), 'state': str(config.state),
                                 'countFrom': config.count_from, 'startAllowanceS': config.start_allowance_s,
                                 'stopAtUtc': iso(config.stop_at) if config.stop_at is not None else None,
                                 'deadlineFile': str(config.deadline_file) if config.deadline_file is not None else None,
                                 # Names only: command lines stay out of the output.
                                 'commands': [{'name': command.name, 'reasons': list(command.reasons)}
                                              for command in config.commands]}))
        while True:
            began = self.ops.monotonic()
            stop = None
            try:
                record = self.check('watch')
                stop = record.get('stop')
            except Exception as error:  # noqa: BLE001 - a bug must not leave a paid run unwatched
                self.ops.err(json.dumps({'schema': 'factory.spend-watch.error/1', 'call': 'check',
                                         'error': redact(f'{type(error).__name__}: {error}')}))
                # A stop still pending is tried again at once; a passed deadline stops; otherwise the run fails
                # closed after FAIL_CLOSED_S.
                reason = self.pending_stop or self._deadline_reason() or (
                    'fail-closed' if self.ops.monotonic() - self.last_ok >= FAIL_CLOSED_S else None)
                if reason is not None:
                    stop = self._stop_after_broken_check(reason)
            if stop is None:
                self.pending_stop, self.pending_commands = None, []
            elif stop.get('confirmed'):
                return EXIT_BY_REASON[stop['reason']]
            else:
                # Not confirmed: a GPU may still run. Keep watching; the next check stops again while the limit
                # (or the deadline, or the fail-closed condition) still holds. A whole interval first: the stop
                # itself took minutes.
                self.pending_stop = stop['reason']
                self.pending_commands = list(stop.get('remainingCommands') or [])
                self.ops.sleep(config.interval_s)
                continue
            delay = config.interval_s - (self.ops.monotonic() - began)
            if delay > 0:
                self.ops.sleep(delay)

    def _stop_after_broken_check(self, reason):
        """The stop when check() itself failed; a stop that breaks counts as unconfirmed. Ledger and state either way."""
        action = ACTION_BY_REASON[reason]
        try:
            stop = self.stop_all(reason)
        except Exception as again:  # noqa: BLE001 - a broken stop is tried again like an unconfirmed one
            error = redact(f'{type(again).__name__}: {again}')
            self.ops.err(json.dumps({'schema': 'factory.spend-watch.error/1', 'call': 'stop', 'error': error}))
            at = iso(self._now())
            stop = {'reason': reason, 'startedAt': at, 'endedAt': at, 'confirmed': False, 'remaining': [],
                    'remainingCommands': [], 'error': error}
            self.state['stops'].append({'at': at, 'reason': reason, 'confirmed': False, 'remaining': [],
                                        'remainingCommands': [], 'error': error})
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


def _release_output():
    """Python ends with exit code 120 when it cannot write out what a broken pipe still holds, which would hide the
    exit codes above. A stream that cannot be written any more goes to the null device instead."""
    for stream in (sys.stdout, sys.stderr):
        try:
            if stream is not None:
                stream.flush()
        except (OSError, ValueError):
            try:
                os.dup2(os.open(os.devnull, os.O_WRONLY), stream.fileno())
            except (OSError, ValueError):
                pass


if __name__ == '__main__':
    exit_code = main()
    _release_output()
    sys.exit(exit_code)
