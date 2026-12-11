"""Garbled-answer check for a served model (P1 of "swarm as one model").

Some fast vLLM settings can garble a small share of answers. This module looks for the signs of a
garbled answer in what the server sent back. Every rule is conservative: it should stay quiet on
ordinary answers (code listings, separator lines, repeated test cases, JSON, Markdown tables,
thinking in Chinese) and fire on the shapes garbled output takes. A flagged answer is only a
candidate: a person or a reviewer reads it before it counts as garbled.

Rules (the thresholds are the named constants below):

- empty: no content, no reasoning and no tool call.
- no_answer: reasoning but neither content nor a tool call, although the request offered tools and the
  answer was not cut by the token limit. vLLM issue 53912 reports empty content (`content: null`)
  with a normal finish; with a thinking model that is this shape.
- char_run: the same non-space character CHAR_RUN_MIN (400) or more times in a row in the content or
  the reasoning, outside fenced code blocks and outside separator lines (a line made only of that
  character, which must be a usual separator character, plus comment or table marks). A punctuation
  mark or symbol that is no usual separator (`!`, `?`, `)`, `,`, emoji...) needs only SYMBOL_RUN_MIN
  (100) in a row, and such a run also counts inside the string values of tool-call arguments: the
  garbling reported in vLLM issue 53912 is a word followed by 300 to 390 `!` and a normal stop, and
  no ordinary answer or command holds 100 of these marks in a row.
- loop: the last LOOP_TAIL_CHARS (2,000) characters of the content or the reasoning are one phrase
  of up to LOOP_MAX_PHRASE (400) characters repeated LOOP_MIN_REPEATS (8) or more times (a phrase
  shorter than 20 characters counts, since a few copies of it make a phrase of 20 or more); or the
  answer stopped at its token limit (finish_reason 'length') and the last LENGTH_TAIL_CHARS (1,000)
  characters of the part written last are a phrase repeated LENGTH_MIN_REPEATS (4) or more times.
- script_switch: SCRIPT_RUN_MIN (30) or more letters in a row (spaces, digits and punctuation may sit
  between them) from a writing system that does not occur anywhere in the request, inside content or
  reasoning that is English-language (at least ENGLISH_MIN_LATIN Latin letters, and no fewer Latin
  letters than letters of other writing systems outside such long runs). Chinese or Japanese
  inside the reasoning is only a note, because Qwen models think in Chinese at times; a run inside a
  field that is not English-language is a note too.
- salad (added for token salad, which the rules above miss when its pieces are short): letters from
  SALAD_MIN_SCRIPTS (3) or more writing systems that do not occur in the request, SALAD_MIN_CHARS (30)
  or more such letters in one field (Chinese in the reasoning is not counted); or SALAD_MIN_ODD_CHARS
  (3) or more replacement characters (U+FFFD, the mark of broken byte sequences) or control
  characters, when the request holds none.
- tool_call: a tool call whose arguments are not valid JSON or not a JSON object, whose name is
  missing or was not offered in the request, or tool-call markup (for example `<tool_call>`) left in
  the content outside code blocks. A tool call cut off by the token limit is a note, not a flag.
- chat_markup: chat-template tokens (`<|im_start|>`, `<|im_end|>`, `<|endoftext|>`) in the content
  outside code blocks; or the end-of-thinking tag `</think>` THINK_END_MIN (2) or more times in the
  content and the reasoning together, outside code blocks (vLLM issue 53912 reports repeated
  `</think>` tags; one stray tag is a known template slip and is left alone).

The request's writing systems come from its strings (scripts_of), not from its JSON text: JSON text
escapes control characters, so ANSI colours in a tool output would otherwise look new in the answer.

Use it as a module (check_answer, context_from_request, answers_from_response, scripts_in, scripts_of, and the
metrics helpers parse_metrics, metrics_sample, metrics_window, acceptance_alarm) or scan a file:

    python -I selfhost/bench/integrity.py scan <responses.jsonl | answers.jsonl.gz> \
        [--requests <requests.jsonl>] [--out flagged.json]

The file is the router's response log (`factory.router.response/1` lines; with `--requests` the
matching request log gives each answer its request's writing systems and tools) or the answers file
of the replay client (`factory.replay.answer/1` lines). The scan prints counts as one JSON line and
writes the flagged answers to `--out` (default: next to the input, `<name>.flagged.json`).

A router response record with an error (for example ROUTER_CLIENT_CLOSED: the agent closed the
connection, or an upstream failure) is counted as `incomplete`, by its error code
(`incompleteByError`), and never flagged or counted among the answers. Its answer, if any, is only the
part that arrived before the break, so a cut-off tool call or a missing finish reason says nothing
there. That part is still read (check_answer with cut=True) for the signs that do not need a whole
answer (a run of one character, a loop, chat markup, salad, a script switch); an incomplete record
with such signs counts under `incompleteWithSigns` and its entry in `--out` carries the signs and the
partial answer. A ROUTER_UPSTREAM_BROKE or ROUTER_IDLE_TIMEOUT record without an answer can also hide
an answer the router got but could not collect (an error event in the stream, an Anthropic tool call
whose input is not JSON), so these are worth a look. Records without an error are checked as usual,
also when their finish_reason is null. The replay client already leaves failed requests out: their
lines carry no answer and count as `noAnswer` (the replay's own error kind `incomplete`, a stream
without [DONE] or a finish reason, is one of them, not this count).

Standard library only, Python 3.11+. Answers are data: nothing here runs or follows them.
"""
import argparse
import gzip
import json
import math
import pathlib
import re
import statistics
import sys

RULES = 'integrity/1'
ANSWER_SCHEMA = 'factory.replay.answer/1'
REQUEST_SCHEMA = 'factory.router.request/1'
RESPONSE_SCHEMA = 'factory.router.response/1'
FLAGGED_SCHEMA = 'factory.integrity.flagged/1'
SCAN_SCHEMA = 'factory.integrity.scan/1'

# --- Rule thresholds -------------------------------------------------------------------------------
# One-character runs: separator lines of this length are common enough to exempt, prose runs are not.
CHAR_RUN_MIN = 400
# Punctuation and symbols that are no separator characters (below): vLLM issue 53912 shows garbled
# answers as 300 to 390 '!' in a row, under CHAR_RUN_MIN; ordinary text never repeats these 100 times.
SYMBOL_RUN_MIN = 100
# Characters a separator line may be made of, and the marks such a line may also carry
# (comment starts and ends, table borders, whitespace).
SEPARATOR_CHARS = frozenset('-=_*#~+.:/\\|<>^') | frozenset(chr(c) for c in range(0x2500, 0x2580)) | {'\u2014', '\u2013', '\u00b7', '\u2022'}
SEPARATOR_EXTRAS = frozenset(' \t\r#/*;%<>!|+:-')
# Loops: the tail must repeat one phrase exactly; ordinary answers end with something else.
LOOP_TAIL_CHARS = 2000
LOOP_MIN_PHRASE = 20  # documented minimum; shorter periods are found as their 20+ character multiples
LOOP_MAX_PHRASE = 400
LOOP_MIN_REPEATS = 8
# An answer cut by the token limit: a shorter repeated tail is enough.
LENGTH_TAIL_CHARS = 1000
LENGTH_MAX_PHRASE = 250
LENGTH_MIN_REPEATS = 4
# Writing systems.
SCRIPT_RUN_MIN = 30
ENGLISH_MIN_LATIN = 20
SALAD_MIN_SCRIPTS = 3
SALAD_MIN_CHARS = 30
SALAD_MIN_ODD_CHARS = 3
# Markup that the server's parsers should have taken out of the content.
TOOL_MARKUP = ('<tool_call>', '</tool_call>', '<function=', '<parameter=', '<|tool_call', '<tool_response>')
CHAT_MARKUP = ('<|im_start|>', '<|im_end|>', '<|endoftext|>')
# The end-of-thinking tag: once may be a template slip, repeated it is garbling.
THINK_END = '</think>'
THINK_END_MIN = 2
# At most this many findings of one rule in one field (the first ones are enough to judge).
MAX_FINDINGS = 3
EXCERPT_CHARS = 160

# --- Writing systems -------------------------------------------------------------------------------
SCRIPT_RANGES = {
    'cjk': [(0x2E80, 0x2FDF), (0x3005, 0x3007), (0x3021, 0x3029), (0x3031, 0x3035), (0x3038, 0x303C),
            (0x3040, 0x30FF), (0x3100, 0x312F), (0x31A0, 0x31BF), (0x31F0, 0x31FF), (0x3400, 0x4DBF),
            (0x4E00, 0x9FFF), (0xF900, 0xFAFF), (0xFF66, 0xFF9F), (0x20000, 0x3134F)],
    'hangul': [(0x1100, 0x11FF), (0x3130, 0x318F), (0xA960, 0xA97F), (0xAC00, 0xD7AF), (0xD7B0, 0xD7FF),
               (0xFFA0, 0xFFDC)],
    'cyrillic': [(0x0400, 0x052F), (0x1C80, 0x1C8F), (0x2DE0, 0x2DFF), (0xA640, 0xA69F)],
    'greek': [(0x0370, 0x03FF), (0x1F00, 0x1FFF)],
    'armenian': [(0x0531, 0x058F)],
    'hebrew': [(0x0591, 0x05FF), (0xFB1D, 0xFB4F)],
    'arabic': [(0x0600, 0x06FF), (0x0750, 0x077F), (0x0870, 0x08FF), (0xFB50, 0xFDFF), (0xFE70, 0xFEFC)],
    'syriac': [(0x0700, 0x074F)],
    'thaana': [(0x0780, 0x07BF)],
    'devanagari': [(0x0900, 0x097F), (0xA8E0, 0xA8FF)],
    'bengali': [(0x0980, 0x09FF)],
    'gurmukhi': [(0x0A00, 0x0A7F)],
    'gujarati': [(0x0A80, 0x0AFF)],
    'oriya': [(0x0B00, 0x0B7F)],
    'tamil': [(0x0B80, 0x0BFF)],
    'telugu': [(0x0C00, 0x0C7F)],
    'kannada': [(0x0C80, 0x0CFF)],
    'malayalam': [(0x0D00, 0x0D7F)],
    'sinhala': [(0x0D80, 0x0DFF)],
    'thai': [(0x0E00, 0x0E7F)],
    'lao': [(0x0E80, 0x0EFF)],
    'tibetan': [(0x0F00, 0x0FFF)],
    'myanmar': [(0x1000, 0x109F)],
    'georgian': [(0x10A0, 0x10FF), (0x1C90, 0x1CBF)],
    'ethiopic': [(0x1200, 0x139F)],
    'khmer': [(0x1780, 0x17FF)],
    'mongolian': [(0x1800, 0x18AF)],
}
# Characters that may sit inside a run of letters: whitespace, digits, ASCII and general punctuation,
# CJK punctuation and full-width forms.
COMMON_RANGES = [(0x21, 0x40), (0x5B, 0x60), (0x7B, 0x7E), (0xA0, 0xBF), (0x2000, 0x206F), (0x3000, 0x3004),
                 (0x3008, 0x3020), (0x3030, 0x3030), (0x303D, 0x303F), (0xFF01, 0xFF65)]
# Pseudo writing systems for the salad rule.
ODD_PATTERNS = {'replacement': re.compile('\ufffd'),
                'control': re.compile('[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]')}


def _class(ranges):
    return ''.join(re.escape(chr(lo)) if lo == hi else f'{re.escape(chr(lo))}-{re.escape(chr(hi))}'
                   for lo, hi in ranges)


_COMMON = _class(COMMON_RANGES) + r'\s'
SCRIPT_CHAR = {name: re.compile(f'[{_class(r)}]') for name, r in SCRIPT_RANGES.items()}
SCRIPT_RUN = {name: re.compile(f'[{_class(r)}][{_class(r)}{_COMMON}]*') for name, r in SCRIPT_RANGES.items()}
ANY_SCRIPT = re.compile('[' + ''.join(_class(r) for r in SCRIPT_RANGES.values()) + ']')
LATIN = re.compile('[A-Za-z]')
CHAR_RUN = re.compile(r'(\S)\1{%d,}' % (min(CHAR_RUN_MIN, SYMBOL_RUN_MIN) - 1))
FENCE = re.compile(r'^[ \t]*(`{3,}|~{3,})')


def scripts_in(text):
    """The writing systems (and odd characters) that occur in `text`, as a sorted list of names."""
    if not isinstance(text, str) or not text:
        return []
    found = [name for name, rx in ODD_PATTERNS.items() if rx.search(text)]
    if ANY_SCRIPT.search(text):
        found += [name for name, rx in SCRIPT_CHAR.items() if rx.search(text)]
    return sorted(found)


def scripts_of(value):
    """scripts_in over every string inside parsed JSON (keys and values) of a request or a message.
    Use this rather than scripts_in on JSON text, where control characters appear only as escapes."""
    parts, stack = [], [value]
    while stack:
        item = stack.pop()
        if isinstance(item, str):
            parts.append(item)
        elif isinstance(item, dict):
            stack.extend(item.keys())
            stack.extend(item.values())
        elif isinstance(item, (list, tuple)):
            stack.extend(item)
    return scripts_in('\n'.join(parts))


def _excerpt(text, limit=EXCERPT_CHARS):
    text = text if isinstance(text, str) else str(text)
    return text if len(text) <= limit else text[:limit] + '...'


def prose_lines(text):
    """The lines of `text` outside fenced code blocks (``` or ~~~, closed by a fence of the same kind
    at least as long). An unclosed fence runs to the end."""
    fence = None
    out = []
    for line in text.split('\n'):
        m = FENCE.match(line)
        if fence is None:
            if m:
                fence = m.group(1)
            else:
                out.append(line)
        elif m and m.group(1)[0] == fence[0] and len(m.group(1)) >= len(fence) \
                and not line.strip()[len(m.group(1)):].strip():
            fence = None
    return out


# --- Normalising answers ---------------------------------------------------------------------------
def _text(value):
    """A content value as text: a string, or a list of parts with text."""
    if value is None:
        return ''
    if isinstance(value, str):
        return value
    if isinstance(value, list):
        parts = []
        for part in value:
            if isinstance(part, str):
                parts.append(part)
            elif isinstance(part, dict) and isinstance(part.get('text'), str):
                parts.append(part['text'])
        return ''.join(parts)
    return str(value)


def normalize_answer(answer):
    """`answer` with content and reasoning as text and tool calls as [{name, arguments}]."""
    if not isinstance(answer, dict):
        raise TypeError('an answer must be an object with content, reasoning, tool_calls and finish_reason')
    reasoning = _text(answer.get('reasoning'))
    if not reasoning:
        reasoning = _text(answer.get('reasoning_content'))
    calls = []
    for call in answer.get('tool_calls') or []:
        if not isinstance(call, dict):
            calls.append({'name': '', 'arguments': call})
            continue
        fn = call.get('function') if isinstance(call.get('function'), dict) else call
        calls.append({'name': fn.get('name') or '', 'arguments': fn.get('arguments')})
    return {'content': _text(answer.get('content')), 'reasoning': reasoning, 'tool_calls': calls,
            'finish_reason': answer.get('finish_reason')}


def answers_from_response(api, response):
    """The answers inside a collected response: a chat.completion (one per choice), a Responses API
    response or an Anthropic message. Each is {content, reasoning, tool_calls, finish_reason}."""
    if not isinstance(response, dict):
        return []
    if api == 'chat':
        out = []
        for choice in response.get('choices') or []:
            message = choice.get('message') or {}
            first, second = _text(message.get('reasoning_content')), _text(message.get('reasoning'))
            out.append(normalize_answer({'content': message.get('content'),
                                         'reasoning': first if len(first) >= len(second) else second,
                                         'tool_calls': message.get('tool_calls'),
                                         'finish_reason': choice.get('finish_reason')}))
        return out
    if api == 'responses':
        content, reasoning, calls = [], [], []
        for item in response.get('output') or []:
            kind = item.get('type')
            if kind == 'message':
                content += [_text(p.get('text')) for p in item.get('content') or [] if isinstance(p, dict)]
            elif kind == 'reasoning':
                for key in ('content', 'summary'):
                    reasoning += [_text(p.get('text')) for p in item.get(key) or [] if isinstance(p, dict)]
            elif kind == 'function_call':
                calls.append({'name': item.get('name') or '', 'arguments': item.get('arguments')})
        status = response.get('status')
        reason = (response.get('incomplete_details') or {}).get('reason')
        finish = ('length' if reason == 'max_output_tokens' else reason or status) if status == 'incomplete' \
            else ('tool_calls' if calls else 'stop') if status == 'completed' else status
        return [normalize_answer({'content': ''.join(content), 'reasoning': ''.join(reasoning),
                                  'tool_calls': calls, 'finish_reason': finish})]
    if api == 'anthropic':
        content, reasoning, calls = [], [], []
        for block in response.get('content') or []:
            kind = block.get('type')
            if kind == 'text':
                content.append(_text(block.get('text')))
            elif kind == 'thinking':
                reasoning.append(_text(block.get('thinking')))
            elif kind in ('tool_use', 'server_tool_use'):
                calls.append({'name': block.get('name') or '', 'arguments': json.dumps(block.get('input', {}))})
        stop = response.get('stop_reason')
        finish = {'end_turn': 'stop', 'stop_sequence': 'stop', 'max_tokens': 'length', 'tool_use': 'tool_calls'}.get(stop, stop)
        return [normalize_answer({'content': ''.join(content), 'reasoning': ''.join(reasoning),
                                  'tool_calls': calls, 'finish_reason': finish})]
    return []


def tool_names(api, tools):
    """Names of the tools a request offered ([] when it offered none)."""
    names = []
    for tool in tools or []:
        if not isinstance(tool, dict):
            continue
        if api == 'chat':
            fn = tool.get('function')
            name = fn.get('name') if isinstance(fn, dict) else tool.get('name')
        else:
            name = tool.get('name')
        if isinstance(name, str) and name:
            names.append(name)
    return names


def context_from_request(body, api='chat'):
    """What the rules need to know about a request body: its writing systems and offered tools."""
    if not isinstance(body, dict):
        return None
    return {'request_scripts': scripts_of(body), 'tools': tool_names(api, body.get('tools'))}


# --- Rules -----------------------------------------------------------------------------------------
def _is_symbol(ch):
    """A punctuation mark or symbol that is no usual separator character (the lower run limit)."""
    return not ch.isalnum() and ch not in SEPARATOR_CHARS


def _line_run(line, symbols_only=False):
    """(character, length) of the first run in `line` that the char_run rule flags, or None."""
    if len(line) < SYMBOL_RUN_MIN:
        return None
    for m in CHAR_RUN.finditer(line):
        ch, length = m.group(1), len(m.group())
        if _is_symbol(ch):
            if length >= SYMBOL_RUN_MIN:
                return ch, length
            continue
        if symbols_only or length < CHAR_RUN_MIN:
            continue
        if ch in SEPARATOR_CHARS and set(line) <= SEPARATOR_EXTRAS | {ch}:
            continue
        return ch, length
    return None


def _run_item(field, ch, length, line, **extra):
    return {'rule': 'char_run', 'field': field, **extra, 'char': ch, 'length': length,
            'detail': f'{length} times {ch!r} in a row', 'sample': _excerpt(line)}


def _char_runs(field, text):
    out = []
    if len(text) < SYMBOL_RUN_MIN:
        return out
    for line in prose_lines(text):
        found = _line_run(line)
        if found:
            out.append(_run_item(field, *found, line))
        if len(out) >= MAX_FINDINGS:
            break
    return out


def _strings(value, depth=0):
    """The string values (not the keys) inside parsed JSON."""
    if isinstance(value, str):
        yield value
    elif depth < 20 and isinstance(value, dict):
        for item in value.values():
            yield from _strings(item, depth + 1)
    elif depth < 20 and isinstance(value, list):
        for item in value:
            yield from _strings(item, depth + 1)


def _argument_runs(calls):
    """Runs of punctuation or symbols (SYMBOL_RUN_MIN) inside the string values of tool-call arguments.
    Letters, digits and separator characters are left alone there: commands write fixtures and files."""
    out = []
    for i, call in enumerate(calls):
        args = call.get('arguments')
        if isinstance(args, str):
            try:
                args = json.loads(args)
            except ValueError:
                continue  # the tool_call rule reports arguments that are not JSON
        for text in _strings(args):
            for line in text.split('\n') if len(text) >= SYMBOL_RUN_MIN else ():
                found = _line_run(line, symbols_only=True)
                if found:
                    out.append(_run_item('tool_call', *found, line, call=i))
                    break
            if out and out[-1].get('call') == i:
                break
        if len(out) >= MAX_FINDINGS:
            break
    return out


def tail_period(text, window, max_period, min_repeats):
    """(period, window) when the last max(window, min_repeats * period) characters of `text` (trailing
    whitespace removed) repeat one phrase of `period` characters exactly; the smallest such period."""
    t = text.rstrip()
    n = len(t)
    if n < window:
        return None
    last = t[-1]
    for p in range(1, max_period + 1):
        w = max(window, min_repeats * p)
        if w > n:
            return None
        if t[n - 1 - p] != last:
            continue
        tail = t[n - w:]
        if tail[p:] == tail[:-p]:
            return p, w
    return None


def _loop(field, text, window, max_period, min_repeats, why):
    found = tail_period(text, window, max_period, min_repeats)
    if not found:
        return None
    p, w = found
    t = text.rstrip()
    return {'rule': 'loop', 'field': field, 'period': p, 'repeats': w // p,
            'detail': f'{why}: the last {w} characters repeat a {p}-character phrase {w // p} times',
            'sample': _excerpt(t[len(t) - p:] if p >= LOOP_MIN_PHRASE else t[len(t) - LOOP_MIN_PHRASE:])}


def _scripts(field, text, request_scripts):
    reasons, notes = [], []
    if not text:
        return reasons, notes
    known = set(request_scripts or ())
    for name, rx in ODD_PATTERNS.items():
        if name not in known:
            count = len(rx.findall(text))
            if count >= SALAD_MIN_ODD_CHARS:
                reasons.append({'rule': 'salad', 'field': field, 'detail': f'{count} {name} characters, none in the request'})
    if not ANY_SCRIPT.search(text):
        return reasons, notes
    found = {}  # writing system -> (letters, longest run, its text, letters in long runs)
    for name, rx in SCRIPT_CHAR.items():
        count = len(rx.findall(text))
        if not count:
            continue
        longest, sample, in_long = 0, '', 0
        if name not in known and count >= SCRIPT_RUN_MIN:
            for m in SCRIPT_RUN[name].finditer(text):
                letters = len(rx.findall(m.group()))
                if letters >= SCRIPT_RUN_MIN:
                    in_long += letters
                if letters > longest:
                    longest, sample = letters, m.group()
        found[name] = (count, longest, sample, in_long)
    latin = len(LATIN.findall(text))
    english = latin >= ENGLISH_MIN_LATIN and latin >= sum(count - in_long for count, _, _, in_long in found.values())
    foreign = {name: v[0] for name, v in found.items() if name not in known}
    for name, (count, longest, sample, _) in found.items():
        if name in known or longest < SCRIPT_RUN_MIN:
            continue
        item = {'rule': 'script_switch', 'field': field, 'script': name, 'length': longest,
                'detail': f'{longest} {name} letters in a row; the request has none', 'sample': _excerpt(sample)}
        if field == 'reasoning' and name == 'cjk':
            notes.append({**item, 'rule': 'cjk_reasoning'})
        elif english:
            reasons.append(item)
        else:
            notes.append({**item, 'rule': 'other_language'})
    counted = {name: n for name, n in foreign.items() if not (field == 'reasoning' and name == 'cjk')}
    if len(counted) >= SALAD_MIN_SCRIPTS and sum(counted.values()) >= SALAD_MIN_CHARS:
        reasons.append({'rule': 'salad', 'field': field, 'scripts': sorted(counted),
                        'detail': f'{sum(counted.values())} letters from {len(counted)} writing systems the '
                                  'request does not use: ' + ', '.join(sorted(counted))})
    return reasons, notes


def _cut_detail(finish_reason, what):
    return f'{what} cut by the token limit' if finish_reason == 'length' else f'{what} cut off when the answer broke'


def _tool_calls(calls, context, finish_reason, broke=False):
    """`broke`: the answer broke off at an unknown point, so its last call may be cut like at the token limit."""
    reasons, notes = [], []
    offered = None
    if isinstance(context, dict) and context.get('tools') is not None:
        offered = set(context['tools'])
    for i, call in enumerate(calls):
        name, args = call.get('name'), call.get('arguments')
        cut = (finish_reason == 'length' or broke) and i == len(calls) - 1
        if not name:
            (notes if cut else reasons).append({'rule': 'tool_call', 'call': i, 'detail': 'a tool call without a name'})
        elif offered is not None and name not in offered:
            item = {'rule': 'tool_call', 'call': i, 'detail': f'tool {_excerpt(name, 80)!r} was not offered',
                    'offered': sorted(offered)[:20]}
            # A name cut off by a break is the start of an offered name.
            (notes if broke and cut and any(tool.startswith(name) for tool in offered) else reasons).append(item)
        if isinstance(args, (dict, list)):
            parsed = args
        elif args is None or (isinstance(args, str) and not args.strip()):
            notes.append({'rule': 'tool_args_empty', 'call': i, 'detail': 'a tool call with empty arguments'})
            continue
        else:
            try:
                parsed = json.loads(args)
            except (TypeError, ValueError):
                item = {'rule': 'tool_call', 'call': i, 'detail': 'arguments are not valid JSON',
                        'sample': _excerpt(args)}
                if cut:
                    notes.append({**item, 'rule': 'tool_call_cut', 'detail': _cut_detail(finish_reason, 'the last tool call was')})
                else:
                    reasons.append(item)
                continue
        if not isinstance(parsed, dict):
            reasons.append({'rule': 'tool_call', 'call': i, 'detail': 'arguments are not a JSON object'})
    return reasons, notes


def _markup(content, finish_reason, broke=False):
    reasons, notes = [], []
    if '<' not in content:
        return reasons, notes
    prose = '\n'.join(prose_lines(content))
    tools = [m for m in TOOL_MARKUP if m in prose]
    chat = [m for m in CHAT_MARKUP if m in prose]
    if chat:
        reasons.append({'rule': 'chat_markup', 'field': 'content', 'detail': 'chat-template tokens in the content: ' + ', '.join(chat)})
    if tools:
        item = {'rule': 'tool_call', 'field': 'content', 'detail': 'tool-call markup left in the content: ' + ', '.join(tools),
                'sample': _excerpt(prose[max(0, prose.find(tools[0]) - 40):])}
        if (finish_reason == 'length' or broke) and prose.count('<tool_call>') == 1 and '</tool_call>' not in prose:
            notes.append({**item, 'rule': 'tool_call_cut', 'detail': _cut_detail(finish_reason, 'an unfinished tool call')})
        else:
            reasons.append(item)
    return reasons, notes


def _think_ends(content, reasoning):
    """The end-of-thinking tag repeated in the content and the reasoning (outside code blocks)."""
    if THINK_END not in content and THINK_END not in reasoning:
        return []
    counts = {field: '\n'.join(prose_lines(text)).count(THINK_END) for field, text in (('reasoning', reasoning), ('content', content))}
    total = sum(counts.values())
    if total < THINK_END_MIN:
        return []
    return [{'rule': 'chat_markup', 'field': ', '.join(f for f, n in counts.items() if n),
             'detail': f'the end-of-thinking tag {THINK_END} {total} times'}]


def check_answer(answer, context=None, cut=False):
    """Verdict for one answer: {'verdict': 'clean'|'flagged', 'reasons': [...], 'notes': [...]}.

    `answer` holds content, reasoning, tool_calls ([{name, arguments}] as returned) and finish_reason.
    `context` (optional) holds `request_scripts` (writing systems of the request, see scripts_in) and
    `tools` (names the request offered); without it every writing system but Latin counts as new and
    tool names are not checked. `cut=True` reads the part of an answer that broke off (a router record
    with an error): what only a whole answer shows (empty, no_answer, the last tool call's JSON or a name
    that starts an offered one, one unfinished tool-call tag) becomes a note."""
    a = normalize_answer(answer)
    context = context if isinstance(context, dict) else None
    content, reasoning, calls, finish = a['content'], a['reasoning'], a['tool_calls'], a['finish_reason']
    reasons, notes = [], []
    if not content.strip() and not reasoning.strip() and not calls:
        (notes if cut else reasons).append({'rule': 'empty', 'detail': 'no content, no reasoning and no tool call'})
    elif not cut and not content.strip() and not calls and finish not in (None, 'length') and context and context.get('tools'):
        reasons.append({'rule': 'no_answer', 'detail': 'only reasoning: no content and no tool call, although tools were offered',
                        'finishReason': finish})
    scripts = context.get('request_scripts') if context else None
    looped = set()
    for field, text in (('reasoning', reasoning), ('content', content)):
        reasons += _char_runs(field, text)
        loop = _loop(field, text, LOOP_TAIL_CHARS, LOOP_MAX_PHRASE, LOOP_MIN_REPEATS, 'repeated tail')
        if loop:
            reasons.append(loop)
            looped.add(field)
        r, n = _scripts(field, text, scripts)
        reasons += r
        notes += n
    if finish == 'length' and not calls:
        field = 'content' if content.strip() else 'reasoning'
        if field not in looped:
            loop = _loop(field, content if field == 'content' else reasoning, LENGTH_TAIL_CHARS, LENGTH_MAX_PHRASE,
                         LENGTH_MIN_REPEATS, 'stopped at the token limit with a repeated tail')
            if loop:
                reasons.append(loop)
    r, n = _tool_calls(calls, context, finish, cut)
    reasons += r + _argument_runs(calls)
    notes += n
    r, n = _markup(content, finish, cut)
    reasons += r + _think_ends(content, reasoning)
    notes += n
    return {'verdict': 'flagged' if reasons else 'clean', 'reasons': reasons, 'notes': notes}


# --- Server metrics (speculative decoding acceptance) ----------------------------------------------
METRIC_NAMES = {
    'kv_cache_usage': ('vllm:kv_cache_usage_perc', 'vllm:gpu_cache_usage_perc'),
    'running': ('vllm:num_requests_running',),
    'waiting': ('vllm:num_requests_waiting',),
    'prompt_tokens': ('vllm:prompt_tokens_total', 'vllm:prompt_tokens'),
    'cached_prompt_tokens': ('vllm:prompt_tokens_cached_total', 'vllm:prompt_tokens_cached'),
    'generation_tokens': ('vllm:generation_tokens_total', 'vllm:generation_tokens'),
    'prefix_queries': ('vllm:prefix_cache_queries_total', 'vllm:prefix_cache_queries', 'vllm:gpu_prefix_cache_queries_total'),
    'prefix_hits': ('vllm:prefix_cache_hits_total', 'vllm:prefix_cache_hits', 'vllm:gpu_prefix_cache_hits_total'),
    'drafts': ('vllm:spec_decode_num_drafts_total', 'vllm:spec_decode_num_drafts'),
    'draft_tokens': ('vllm:spec_decode_num_draft_tokens_total', 'vllm:spec_decode_num_draft_tokens'),
    'accepted_tokens': ('vllm:spec_decode_num_accepted_tokens_total', 'vllm:spec_decode_num_accepted_tokens'),
    'preemptions': ('vllm:num_preemptions_total', 'vllm:num_preemptions'),
}
# A window needs this many draft tokens before its acceptance rate counts.
MIN_DRAFT_TOKENS_PER_WINDOW = 2000
# Alarm: at least this many earlier windows, and the window's rate below this share of their median
# and at least this much lower in absolute terms.
ALARM_MIN_WINDOWS = 4
ACCEPTANCE_ALARM_RATIO = 0.8
ACCEPTANCE_ALARM_MIN_DROP = 0.1


def parse_metrics(text):
    """Prometheus text format -> {metric name: value summed over its label sets}."""
    out = {}
    for line in (text or '').splitlines():
        line = line.strip()
        if not line or line.startswith('#'):
            continue
        if '{' in line:
            name, _, rest = line.partition('{')
            rest = rest.rpartition('}')[2]
        else:
            name, _, rest = line.partition(' ')
        parts = rest.split()
        if not parts or name.endswith('_created'):
            continue
        try:
            value = float(parts[0])
        except ValueError:
            continue
        if math.isnan(value):
            continue
        out[name.strip()] = out.get(name.strip(), 0.0) + value
    return out


def metrics_sample(parsed, t):
    """The values the replay keeps, by short name (None when the server does not report one)."""
    sample = {'t': t}
    for key, names in METRIC_NAMES.items():
        sample[key] = next((parsed[n] for n in names if n in parsed), None)
    return sample


def _rate(a, b):
    return round(a / b, 4) if a is not None and b else None


def metrics_window(prev, cur):
    """What happened between two samples: tokens per second, cache hits, draft acceptance."""
    dt = cur['t'] - prev['t']

    def delta(key):
        a, b = prev.get(key), cur.get(key)
        return None if a is None or b is None or b < a else b - a
    window = {'t': round(cur['t'], 1), 'dt': round(dt, 1), 'kvCacheUsage': cur.get('kv_cache_usage'),
              'running': cur.get('running'), 'waiting': cur.get('waiting')}
    for key, name in (('prompt_tokens', 'promptTps'), ('generation_tokens', 'genTps')):
        d = delta(key)
        window[name] = round(d / dt, 1) if d is not None and dt > 0 else None
    window['prefixHitRate'] = _rate(delta('prefix_hits'), delta('prefix_queries'))
    if window['prefixHitRate'] is None:
        window['prefixHitRate'] = _rate(delta('cached_prompt_tokens'), delta('prompt_tokens'))
    drafted = delta('draft_tokens')
    window['draftTokens'] = drafted
    window['acceptance'] = _rate(delta('accepted_tokens'), drafted) if drafted and drafted >= MIN_DRAFT_TOKENS_PER_WINDOW else None
    window['preemptions'] = delta('preemptions')
    return window


def acceptance_alarm(history, rate):
    """An alarm dict when `rate` is well below the median of the earlier window rates, else None."""
    rates = [r for r in history if r is not None]
    if rate is None or len(rates) < ALARM_MIN_WINDOWS:
        return None
    median = statistics.median(rates)
    if rate < median * ACCEPTANCE_ALARM_RATIO and median - rate >= ACCEPTANCE_ALARM_MIN_DROP:
        return {'rate': rate, 'median': round(median, 4), 'windows': len(rates)}
    return None


# --- Scanning files --------------------------------------------------------------------------------
def read_jsonl(path):
    """(line number, object or None) for each non-empty line of a JSON-lines file (.gz allowed).
    A cut-off gzip stream (a run that was stopped) ends the reading without an error."""
    path = pathlib.Path(path)
    opener = gzip.open if path.name.endswith('.gz') else open
    with opener(path, 'rt', encoding='utf-8', errors='replace') as f:
        number = 0
        while True:
            try:
                line = f.readline()
            except (EOFError, OSError):
                return
            if not line:
                return
            number += 1
            if not line.strip():
                continue
            try:
                yield number, json.loads(line)
            except ValueError:
                yield number, None


class Segments:
    """Keys for router log lines. `seq` counts per router process from 1, so a router restarted on the
    same log files repeats numbers: a number seen before in the current segment starts a new one."""

    def __init__(self):
        self.segment, self.seen = 0, set()

    def key(self, seq):
        if seq in self.seen:
            self.segment += 1
            self.seen = set()
        self.seen.add(seq)
        return self.segment, seq


def request_contexts(path):
    """{(segment, seq): (taskId, context)} from a router request log (see Segments)."""
    contexts, scripts, segments = {}, {}, Segments()
    for _, rec in read_jsonl(path):
        if not isinstance(rec, dict) or rec.get('schema') != REQUEST_SCHEMA or not isinstance(rec.get('seq'), int):
            continue
        key = segments.key(rec['seq'])
        own = set(scripts_of(rec.get('messages') or []))
        base = rec.get('base')
        if base is not None:
            parent = scripts.get((key[0], base))
            if parent is None:
                continue
            own |= parent
        scripts[key] = own
        params = rec.get('params') if isinstance(rec.get('params'), dict) else {}
        api = rec.get('api') or 'chat'
        contexts[key] = (rec.get('taskId'), {
            'request_scripts': sorted(own | set(scripts_of(params))),
            'tools': tool_names(api, params.get('tools'))})
    return contexts


def error_code(error):
    """The error code of a router response record ('' when it has none): the router writes null or a
    code such as ROUTER_CLIENT_CLOSED; an object gives its code or kind."""
    if error is None or error is False:
        return ''
    if isinstance(error, dict):
        error = error.get('code') or error.get('kind') or error.get('type') or (json.dumps(error, sort_keys=True) if error else '')
    return _excerpt(str(error).strip(), 80)


def answer_size(answer):
    """Characters of content, reasoning and tool-call arguments in a normalized answer."""
    size = len(answer['content']) + len(answer['reasoning'])
    for call in answer['tool_calls']:
        args = call.get('arguments')
        size += len(args) if isinstance(args, str) else len(json.dumps(args)) if args is not None else 0
    return size


def incomplete_entry(ref, code, status, items, context):
    """An incomplete router record: its error, the size of the partial answer and the signs of garbling
    that do not need a whole answer (check_answer with cut=True). The partial answers come along only
    when there are signs."""
    signs, size = [], 0
    for i, answer in enumerate(items):
        size += answer_size(answer)
        signs += [dict(item, choice=i) for item in check_answer(answer, context, cut=True)['reasons']]
    entry = {'ref': ref, 'error': code, 'status': status, 'partialChars': size, 'signs': signs}
    if signs:
        entry['answers'] = items
    return entry


def scan(path, requests=None):
    """Check every answer in a router response log or a replay answers file. A router record with an
    error is incomplete: counted by error code, never flagged, and its partial answer is only read for
    signs that do not need a whole answer (see incomplete_entry)."""
    contexts = request_contexts(requests) if requests else None
    counts = {'answers': 0, 'clean': 0, 'flagged': 0, 'unreadable': 0, 'noAnswer': 0, 'noContext': 0, 'incomplete': 0,
              'incompleteWithSigns': 0}
    rules, notes, flagged, incomplete, by_error = {}, {}, [], [], {}
    segments = Segments()
    for number, rec in read_jsonl(path):
        if not isinstance(rec, dict):
            counts['unreadable'] += 1
            continue
        schema = rec.get('schema')
        if schema == RESPONSE_SCHEMA:
            key = segments.key(rec.get('seq'))  # also for an incomplete record, so later lines stay paired
            context = None
            if contexts is not None:
                task, context = contexts.get(key, (None, None))
                if task != rec.get('taskId'):
                    context = None
            ref = {'line': number, 'seq': rec.get('seq'), 'taskId': rec.get('taskId'), 'api': rec.get('api')}
            code = error_code(rec.get('error'))
            if code:
                try:
                    partial = answers_from_response(rec.get('api'), rec.get('response'))
                except (AttributeError, TypeError):  # a partial response of an odd shape
                    partial = []
                entry = incomplete_entry(ref, code, rec.get('status'), partial, context)
                counts['incomplete'] += 1
                counts['incompleteWithSigns'] += bool(entry['signs'])
                by_error[code] = by_error.get(code, 0) + 1
                incomplete.append(entry)
                continue
            if contexts is not None and context is None:
                counts['noContext'] += 1
            items = answers_from_response(rec.get('api'), rec.get('response'))
            pairs = [(dict(ref, choice=i), answer, context) for i, answer in enumerate(items)]
        elif schema == ANSWER_SCHEMA:
            answer = rec.get('answer')
            pairs = [({'line': number, 'n': rec.get('n'), **(rec.get('ref') or {})}, answer, rec.get('context'))] \
                if isinstance(answer, dict) else []
        else:
            counts['unreadable'] += 1
            continue
        if not pairs:
            counts['noAnswer'] += 1
        for ref, answer, context in pairs:
            result = check_answer(answer, context)
            counts['answers'] += 1
            counts[result['verdict']] += 1
            for item in result['reasons']:
                rules[item['rule']] = rules.get(item['rule'], 0) + 1
            for item in result['notes']:
                notes[item['rule']] = notes.get(item['rule'], 0) + 1
            if result['verdict'] == 'flagged':
                flagged.append({'ref': ref, 'answer': normalize_answer(answer), **result})
    return {'counts': counts, 'rules': rules, 'notes': notes, 'incompleteByError': by_error,
            'flagged': flagged, 'incomplete': incomplete}


def main(argv=None):
    p = argparse.ArgumentParser(description='Garbled-answer check (rules ' + RULES + ').')
    sub = p.add_subparsers(dest='command', required=True)
    s = sub.add_parser('scan', help='check every answer in a router response log or a replay answers file')
    s.add_argument('file')
    s.add_argument('--requests', help='the router request log that belongs to a response log')
    s.add_argument('--out', help='where the flagged answers go (default: <file>.flagged.json)')
    a = p.parse_args(argv)
    source = pathlib.Path(a.file)
    if not source.is_file():
        print(json.dumps({'error': f'no such file: {source.name}'}), file=sys.stderr)
        return 2
    if a.requests and not pathlib.Path(a.requests).is_file():
        print(json.dumps({'error': f'no such file: {pathlib.Path(a.requests).name}'}), file=sys.stderr)
        return 2
    found = scan(source, a.requests)
    out = pathlib.Path(a.out) if a.out else source.with_name(source.name + '.flagged.json')
    out.write_text(json.dumps({'schema': FLAGGED_SCHEMA, 'rules': RULES, 'source': source.name, **found},
                              ensure_ascii=False, indent=1), encoding='utf-8')
    print(json.dumps({'schema': SCAN_SCHEMA, 'rules': RULES, 'source': source.name, **found['counts'],
                      'byRule': found['rules'], 'notes': found['notes'], 'incompleteByError': found['incompleteByError'],
                      'out': str(out)}))
    return 0


if __name__ == '__main__':
    sys.exit(main())
