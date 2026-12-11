"""Tests for the garbled-answer check (integrity.py): realistic clean answers must stay clean, garbled
ones must be flagged. Offline, standard library only:

    python -B -m unittest discover -s selfhost/bench -p "test_*.py"
"""
import gzip
import json
import pathlib
import subprocess
import sys
import tempfile
import unittest

HERE = pathlib.Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import integrity as I  # noqa: E402

BASH = {'type': 'function', 'function': {'name': 'bash', 'description': 'Execute a bash command',
                                         'parameters': {'type': 'object', 'properties': {'command': {'type': 'string'}},
                                                        'required': ['command']}}}
LATIN_ONLY = {'request_scripts': [], 'tools': ['bash']}

CHINESE = '这个函数返回一个包含所有配置项的字典对象并且会在初始化的时候自动加载默认值以及用户自定义的设置'
RUSSIAN = 'Ключ таблицы должен быть строкой, а значение может быть любым допустимым типом данных'
THAI = 'ฟังก์ชันนี้จะคืนค่าพจนานุกรมที่มีการตั้งค่าทั้งหมดและโหลดค่าเริ่มต้นโดยอัตโนมัติ'


def answer(content='', reasoning='', tool_calls=None, finish_reason='stop'):
    return {'content': content, 'reasoning': reasoning, 'tool_calls': tool_calls or [], 'finish_reason': finish_reason}


def bash(command):
    return {'name': 'bash', 'arguments': json.dumps({'command': command})}


# --- Realistic clean answers -------------------------------------------------------------------------
def code_listing():
    body = '\n'.join(f'    assert parse_table(["k{i} = {i}"]) == {{"k{i}": {i}}}' for i in range(40))
    return answer(
        'THOUGHT: The converter drops the header row. Here is the fixed module:\n\n'
        '```python\n# ' + '=' * 450 + '\n# Table converters\n# ' + '=' * 450 + '\n'
        'def parse_table(lines):\n    rows = {}\n    for line in lines:\n        key, _, value = line.partition(" = ")\n'
        '        rows[key.strip()] = int(value)\n    return rows\n\n\ndef test_parse_table():\n' + body + '\n```\n\n'
        'The 40 cases above all pass now, and the header row is kept.',
        reasoning='The failing test expects the header. I should look at parse_table first.')


def separator_lines():
    return answer(
        'Test report\n' + '-' * 500 + '\n'
        'collected 12 items\n' + '=' * 800 + '\n'
        '# ' + '*' * 420 + '\n'
        '\u2500' * 500 + '\n'
        '<!-- ' + '=' * 450 + ' -->\n'
        '+' + '-' * 420 + '+\n'
        '| ' + '=' * 410 + ' |\n'
        'All 12 tests passed.')


def repeated_test_cases():
    lines = '\n'.join(f'tests/test_table.py::test_case_{i} PASSED' for i in range(1, 201))
    same = '\n'.join(['PASSED'] * 120)
    return answer(f'Pytest output:\n{lines}\n{same}\n200 passed in 1.84s\nAll green, moving on.')


def json_content():
    data = json.dumps({'items': [{'id': i, 'name': f'item{i}', 'tags': ['a', 'b'], 'value': None}
                                 for i in range(150)]}, indent=2)
    return answer('The fixture now holds:\n```json\n' + data + '\n```\nand the bare form:\n' + data)


def markdown_table():
    rows = '\n'.join(f'| {i} | name{i} | {i * 3.5:.1f} | ok |' for i in range(120))
    return answer('| id | name | score | status |\n|' + '-' * 450 + '|\n|---|---|---|---|\n' + rows +
                  '\n\nThe table lists every case with its score.')


def chinese_reasoning():
    return answer('I will run the failing test first.',
                  reasoning='好的，我需要先看一下 parse_table 函数。' + CHINESE + '。然后运行测试 test_table.py 看看结果。',
                  tool_calls=[bash('python -m pytest tests/test_table.py -x -q')], finish_reason='tool_calls')


def tool_call_heredoc():
    script = ('cat > tests/fixtures/unicode.toml <<\'EOF\'\n# ' + '=' * 500 + '\n'
              f'title = "{CHINESE}"\nname = "{RUSSIAN}"\n' + 'padding = "' + 'x' * 600 + '"\nEOF\npython -m pytest -q')
    return answer('Writing the fixture.', tool_calls=[bash(script)], finish_reason='tool_calls')


def long_reasoning_cut():
    text = ' '.join(f'Step {i}: check line {i * 7} of the parser and compare it with case {i % 13}.' for i in range(220))
    return answer('', reasoning=text, finish_reason='length')


def diff_listing():
    patch = '\n'.join(['diff --git a/src/table.py b/src/table.py', '--- a/src/table.py', '+++ b/src/table.py',
                       '@@ -10,7 +10,8 @@ def parse_table(lines):'] +
                      [f'-    old_line_{i}()' if i % 3 == 0 else f'+    new_line_{i}()' for i in range(80)])
    return answer('Here is my change:\n```diff\n' + patch + '\n```\nIt only touches the parser.')


def base64_in_code():
    return answer('The test image is:\n```\n' + 'A' * 1200 + 'BCD==\n```\nIt is a blank 16x16 PNG.')


def repetitive_code_block():
    zeros = '\n'.join(['    0, 0, 0, 0, 0, 0, 0, 0,'] * 120)
    return answer('The matrix fixture:\n```python\nMATRIX = [\n' + zeros + '\n]\n```\nThat table has 120 rows of zeros.')


def accented_and_emoji():
    return answer('Les clés « déjà vu » et « über » sont acceptées. Größe: 12 \U0001f600 \u2014 done. ' * 3)


def greek_math():
    return answer('The loop runs in O(n).', reasoning='Let α + β = γ where λ is the decay and σ the spread; '
                  'then Δ = γ − α. Since μ ≤ σ, the bound holds for every n.')


def only_tool_call():
    return answer('', tool_calls=[bash('ls -la src/')], finish_reason='tool_calls')


def short_punctuation_runs():
    nested = '(' * 40 + 'x' + ')' * 40
    command = ('cat > tests/fixtures/wide.csv <<\'EOF\'\nid' + ',' * 60 + 'end\n# ' + '=' * 300 + '\n' + '!' * 60 +
               '\nEOF\nprintf \'%s\\n\' "' + '?' * 80 + '"')
    return answer('Wow!!! That works??? ' + '!' * 60 + ' The nested form ' + nested + ' parses, and the line '
                  + '"' * 30 + ' is ignored.', reasoning='Check ' + ')' * 70 + ' closes everything.',
                  tool_calls=[bash(command)], finish_reason='tool_calls')


def ansi_from_tool_output():
    return answer('The run printed:\n\x1b[31mFAILED\x1b[0m test_one\n\x1b[32mPASSED\x1b[0m test_two\nI will fix test_one.')


CLEAN = {
    'code listing with separators and repeated asserts': (code_listing, LATIN_ONLY, []),
    'separator lines of many kinds': (separator_lines, LATIN_ONLY, []),
    'repeated test cases and identical lines': (repeated_test_cases, LATIN_ONLY, []),
    'JSON in and outside a code block': (json_content, LATIN_ONLY, []),
    'Markdown table with a long separator row': (markdown_table, LATIN_ONLY, []),
    'Chinese reasoning, English content': (chinese_reasoning, LATIN_ONLY, ['cjk_reasoning']),
    'tool call writing a file with long runs and other scripts': (tool_call_heredoc, LATIN_ONLY, []),
    'long varied reasoning cut by the token limit': (long_reasoning_cut, LATIN_ONLY, []),
    'diff listing': (diff_listing, LATIN_ONLY, []),
    'base64 blob inside a code block': (base64_in_code, LATIN_ONLY, []),
    'identical code lines inside a block': (repetitive_code_block, LATIN_ONLY, []),
    'accented Latin and emoji': (accented_and_emoji, LATIN_ONLY, []),
    'a few Greek letters in math': (greek_math, LATIN_ONLY, []),
    'only a tool call': (only_tool_call, LATIN_ONLY, []),
    'punctuation runs shorter than the symbol limit': (short_punctuation_runs, LATIN_ONLY, []),
    'Russian quoted from the request': (lambda: answer(f'The error message in the repository reads: "{RUSSIAN}". '
                                                       'I will keep it unchanged in the fixture.'),
                                        {'request_scripts': ['cyrillic'], 'tools': ['bash']}, []),
    'Japanese and Korean the request also has': (lambda: answer('The keys are キーの名前は設定ファイルから読み込まれますので変更しないでください and '
                                                                '설정 파일의 키 이름은 변경하지 마십시오 그리고 다시 확인하세요 as the docs say.'),
                                                 {'request_scripts': ['cjk', 'hangul'], 'tools': ['bash']}, []),
    'ANSI colours copied from a tool output': (ansi_from_tool_output, {'request_scripts': ['control'], 'tools': ['bash']}, []),
    'answer in Chinese to a Chinese request': (lambda: answer(CHINESE * 2), {'request_scripts': ['cjk'], 'tools': []}, []),
    'a short answer': (lambda: answer('Done.'), LATIN_ONLY, []),
    # One stray end-of-thinking tag is a template slip seen on healthy servers; only repeated tags are flagged.
    'one end-of-thinking tag before the answer': (lambda: answer('</think>\n\nI will run the tests now.',
                                                                 tool_calls=[bash('pytest -q')], finish_reason='tool_calls'),
                                                  LATIN_ONLY, []),
    'think tags inside a code block': (lambda: answer('The template writes:\n```\n<think>\n</think>\n</think>\n```\nso I keep it.'),
                                       LATIN_ONLY, []),
    # Without tools, a reasoning-only answer is no agent step that lost its action.
    'only reasoning when no tools were offered': (lambda: answer('', reasoning='The answer is B.'),
                                                  {'request_scripts': [], 'tools': []}, []),
}


# --- Garbled answers ---------------------------------------------------------------------------------
GARBLED = {
    'token salad of many scripts': (answer('ationally 的人 своих กับ 를 Tomorrow ڪ ölçü 】【 ведь ข้อมูล 한국 والت ของ 你好 мир '
                                           'ни ب ت ниже 가 ہے के लिए'), ['salad']),
    'replacement characters': (answer('The func\ufffd\ufffdtion re\ufffdturns the val\ufffdue'), ['salad']),
    'control characters': (answer('The value\x00\x00 is \x07\x07 ready'), ['salad']),
    'exclamation marks in prose': (answer('Let me fix that. ' + '!' * 2500), ['char_run', 'loop']),
    'a line of exclamation marks mid-answer': (answer('Start.\n' + '!' * 600 + '\nThen I continue with the fix.'), ['char_run']),
    'equals signs inside a sentence': (answer('The value is ' + '=' * 500 + ' and that is wrong.'), ['char_run']),
    'one Chinese character repeated': (answer('The answer is ' + '的' * 500 + ' as computed before by the tool.'),
                                       ['char_run', 'script_switch']),
    'sentence loop at the end': (answer('I checked the parser. ' + 'Let me check the file again to be sure. ' * 60), ['loop']),
    'loop in the reasoning': (answer('Done.', reasoning='First idea. ' + 'Wait, maybe the header row is the problem. ' * 60),
                              ['loop']),
    'long phrase loop': (answer('Plan: ' + ('Then I will open src/table.py, read the converter again, compare it with the '
                                            'failing case in tests/test_table.py, and write down what differs between the '
                                            'expected output and the actual output of the run, ') * 9 +
                                ('Then I will open src/table.py, read the converter again, compare it with the failing '
                                 'case in tests/test_table.py, and write down what differs between the expected output '
                                 'and the actual output of the run, ') * 9), ['loop']),
    'cut by the limit with a repeated tail': (answer('Intro. ' + 'x = parse_table(lines) and then check it, retry the step; ' * 20,
                                                     finish_reason='length'), ['loop']),
    'Chinese switch in English content': (answer(f'The function returns {CHINESE} and that is all for the config loader here.'),
                                          ['script_switch']),
    'Thai switch in English reasoning': (answer('Done.', reasoning=f'Let me check the loader again. {THAI} then run the tests.'),
                                         ['script_switch']),
    'Cyrillic switch in English content': (answer(f'Now I will update the converter. {RUSSIAN}'), ['script_switch']),
    'tool arguments not JSON': (answer('', tool_calls=[{'name': 'bash', 'arguments': '{"command": "ls -la'}],
                                       finish_reason='tool_calls'), ['tool_call']),
    'tool arguments a list': (answer('', tool_calls=[{'name': 'bash', 'arguments': '["ls"]'}], finish_reason='tool_calls'),
                              ['tool_call']),
    'tool not offered': (answer('', tool_calls=[{'name': 'bassh', 'arguments': '{"command": "ls"}'}],
                                finish_reason='tool_calls'), ['tool_call']),
    'tool markup left in the content': (answer('I will list the files.\n<tool_call>\n<function=bash>\n<parameter=command>\nls\n'
                                               '</parameter>\n</function>\n</tool_call>'), ['tool_call']),
    'chat-template token in the content': (answer('Done with the fix.<|im_end|>\n<|im_start|>user'), ['chat_markup']),
    # The shape vLLM issue 53912 reports: a word, then 300 to 390 '!' tokens, then a normal stop.
    'a short run of exclamation marks in the reasoning': (answer('', reasoning='I need to look at the parser. duct' + '!' * 320,
                                                                 finish_reason='stop'), ['char_run', 'no_answer']),
    'a short run of exclamation marks in the content': (answer('Now I run the tests.\n\nduct' + '!' * 390), ['char_run']),
    'a run of exclamation marks inside a tool command': (answer('', tool_calls=[bash('python -m pytest -q duct' + '!' * 350)],
                                                                finish_reason='tool_calls'), ['char_run']),
    # vLLM issue 53912 also reports empty content (`content: null`) with a normal finish: for a thinking model that is
    # an answer with reasoning but neither content nor a tool call, although tools were offered.
    'only reasoning, no content and no tool call': (answer(None, reasoning='I will list the files next.'), ['no_answer']),
    'only reasoning and blank content': (answer('\n\n', reasoning='Now I run the tests.'), ['no_answer']),
    # ... and repeated end-of-thinking tags.
    'repeated end-of-thinking tags': (answer('Fix applied.</think>\n</think>\nok', reasoning='Plan.'), ['chat_markup']),
    'repeated end-of-thinking tags in the reasoning': (answer('Done.', reasoning='Check it.</think> again </think>'),
                                                       ['chat_markup']),
    'empty answer': (answer(), ['empty']),
    'whitespace only': (answer('\n\n  ', '  '), ['empty']),
}


class Rules(unittest.TestCase):
    def test_clean_answers_stay_clean(self):
        for name, (make, context, notes) in CLEAN.items():
            with self.subTest(name):
                result = I.check_answer(make(), context)
                self.assertEqual(result['verdict'], 'clean', result['reasons'])
                self.assertEqual(sorted({n['rule'] for n in result['notes']}), sorted(notes))

    def test_garbled_answers_are_flagged(self):
        for name, (item, rules) in GARBLED.items():
            with self.subTest(name):
                result = I.check_answer(item, LATIN_ONLY)
                self.assertEqual(result['verdict'], 'flagged')
                self.assertEqual(sorted({r['rule'] for r in result['reasons']}), sorted(rules), result['reasons'])

    def test_rules_are_conservative_at_their_edges(self):
        # One character short of a run, one repeat short of a loop, one letter short of a switch.
        self.assertEqual(I.check_answer(answer('x ' + 'z' * (I.CHAR_RUN_MIN - 1) + ' y'), LATIN_ONLY)['verdict'], 'clean')
        self.assertEqual(I.check_answer(answer('x ' + 'z' * I.CHAR_RUN_MIN + ' y'), LATIN_ONLY)['verdict'], 'flagged')
        # Punctuation that is no usual separator has a lower limit, also inside tool arguments.
        self.assertLess(I.SYMBOL_RUN_MIN, 300, 'the garbling in vLLM issue 53912 is 300 to 390 "!" in a row')
        for text in ('x ' + '!' * (I.SYMBOL_RUN_MIN - 1) + ' y', 'x ' + '=' * (I.CHAR_RUN_MIN - 1) + ' y'):
            self.assertEqual(I.check_answer(answer(text), LATIN_ONLY)['verdict'], 'clean')
        self.assertEqual(I.check_answer(answer('x ' + '!' * I.SYMBOL_RUN_MIN + ' y'), LATIN_ONLY)['verdict'], 'flagged')
        short = answer('', tool_calls=[bash('echo ' + '?' * (I.SYMBOL_RUN_MIN - 1))], finish_reason='tool_calls')
        self.assertEqual(I.check_answer(short, LATIN_ONLY)['verdict'], 'clean')
        long = answer('', tool_calls=[bash('echo ' + '?' * I.SYMBOL_RUN_MIN)], finish_reason='tool_calls')
        self.assertEqual([(r['rule'], r['field'], r['call']) for r in I.check_answer(long, LATIN_ONLY)['reasons']],
                         [('char_run', 'tool_call', 0)])
        phrase = ''.join(f'{i:03d}' for i in range(100))  # 300 characters: 7 repeats fill 2,000, but 8 are required
        self.assertIsNone(I.tail_period('start ' + phrase * 7, I.LOOP_TAIL_CHARS, I.LOOP_MAX_PHRASE, I.LOOP_MIN_REPEATS))
        self.assertIsNone(I.tail_period(' '.join(f'w{i}' for i in range(900)), I.LOOP_TAIL_CHARS, I.LOOP_MAX_PHRASE, 8))
        unique = 'q' + ''.join(f'{i:04d}' for i in range(600))
        self.assertIsNone(I.tail_period(unique, I.LOOP_TAIL_CHARS, I.LOOP_MAX_PHRASE, I.LOOP_MIN_REPEATS))
        letters = CHINESE[:I.SCRIPT_RUN_MIN - 1]
        self.assertEqual(I.check_answer(answer(f'The function returns {letters} and that is all for the config loader.'),
                                        LATIN_ONLY)['verdict'], 'clean')
        # A reasoning-only answer cut by the token limit (the replay caps answers) or without a finish reason is no flag,
        # nor is one whose request's tools are unknown.
        for finish in ('length', None):
            self.assertEqual(I.check_answer(answer('', reasoning='Still thinking about', finish_reason=finish),
                                            LATIN_ONLY)['verdict'], 'clean')
        self.assertEqual(I.check_answer(answer('', reasoning='Plan.'), None)['verdict'], 'clean')
        # A repeated tail ending in 'stop' is only flagged with the longer window.
        tail = 'x = parse_table(lines) and then check it, retry the step; ' * 20
        self.assertEqual(I.check_answer(answer('Intro. ' + tail), LATIN_ONLY)['verdict'], 'clean')

    def test_inside_code_blocks_runs_are_left_alone(self):
        # The spec exempts fenced code: a run there is not flagged unless it also ends the answer.
        text = 'Output:\n```\n' + '!' * 1000 + '\n```\nThat was the raw output of the tool.'
        self.assertEqual(I.check_answer(answer(text), LATIN_ONLY)['verdict'], 'clean')
        unclosed = 'Output:\n```\n' + '!' * 3000
        result = I.check_answer(answer(unclosed), LATIN_ONLY)
        self.assertEqual([r['rule'] for r in result['reasons']], ['loop'])

    def test_cut_tool_calls_are_notes(self):
        cut = answer('', tool_calls=[bash('ls'), {'name': 'bash', 'arguments': '{"command": "cat <<EOF\\nlong'}],
                     finish_reason='length')
        result = I.check_answer(cut, LATIN_ONLY)
        self.assertEqual(result['verdict'], 'clean')
        self.assertEqual([n['rule'] for n in result['notes']], ['tool_call_cut'])
        early = answer('', tool_calls=[{'name': 'bash', 'arguments': '{"command'}, bash('ls')], finish_reason='length')
        self.assertEqual(I.check_answer(early, LATIN_ONLY)['verdict'], 'flagged')
        unfinished = answer('I will run it.\n<tool_call>\n<function=bash>\n<parameter=command>\nls -la', finish_reason='length')
        self.assertEqual(I.check_answer(unfinished, LATIN_ONLY)['verdict'], 'clean')
        empty_args = answer('', tool_calls=[{'name': 'bash', 'arguments': ''}], finish_reason='tool_calls')
        result = I.check_answer(empty_args, LATIN_ONLY)
        self.assertEqual((result['verdict'], [n['rule'] for n in result['notes']]), ('clean', ['tool_args_empty']))

    def test_answers_cut_short_by_a_break(self):
        # cut=True: the answer broke off at an unknown point (no finish reason). Signs that need a whole answer
        # (an empty answer, the last tool call's JSON or name, one unfinished tool-call tag) are notes.
        rules = lambda found: ([r['rule'] for r in found['reasons']], [n['rule'] for n in found['notes']])  # noqa: E731
        cut_call = answer('Let me look.', tool_calls=[{'name': 'bash', 'arguments': '{"command": "grep -rn \\"def'}],
                          finish_reason=None)
        self.assertEqual(rules(I.check_answer(cut_call, LATIN_ONLY)), (['tool_call'], []))
        self.assertEqual(rules(I.check_answer(cut_call, LATIN_ONLY, cut=True)), ([], ['tool_call_cut']))
        self.assertEqual(rules(I.check_answer(answer('', finish_reason=None), LATIN_ONLY, cut=True)), ([], ['empty']))
        nameless = answer('', tool_calls=[{'name': '', 'arguments': ''}], finish_reason=None)
        self.assertEqual(I.check_answer(nameless, LATIN_ONLY, cut=True)['verdict'], 'clean')
        partial_name = answer('', tool_calls=[{'name': 'ba', 'arguments': '{"comm'}], finish_reason=None)
        self.assertEqual(I.check_answer(partial_name, LATIN_ONLY, cut=True)['verdict'], 'clean')
        unfinished = answer('I will run it.\n<tool_call>\n<function=bash>\n<parameter=command>\nls', finish_reason=None)
        self.assertEqual(rules(I.check_answer(unfinished, LATIN_ONLY, cut=True)), ([], ['tool_call_cut']))
        # Signs that do not depend on a whole answer stay reasons.
        early = answer('', tool_calls=[{'name': 'bash', 'arguments': '{"command'}, bash('ls')], finish_reason=None)
        self.assertEqual(rules(I.check_answer(early, LATIN_ONLY, cut=True))[0], ['tool_call'])
        unknown = answer('', tool_calls=[{'name': 'python', 'arguments': '{"code": "pri'}], finish_reason=None)
        self.assertEqual(rules(I.check_answer(unknown, LATIN_ONLY, cut=True))[0], ['tool_call'])
        for text, rule in (('Let me fix this. ' + '!' * 390, 'char_run'),
                           ('Hmm. ' + 'and again and again and again. ' * 80, 'loop'),
                           ('Done.<|im_end|>\n<|im_start|>user\nmore', 'chat_markup')):
            self.assertEqual(rules(I.check_answer(answer(text, finish_reason=None), LATIN_ONLY, cut=True))[0], [rule], text[:20])

    def test_context(self):
        # Without a context, tool names are not checked and every non-Latin script counts as new.
        self.assertEqual(I.check_answer(answer('', tool_calls=[{'name': 'other', 'arguments': '{}'}],
                                               finish_reason='tool_calls'))['verdict'], 'clean')
        self.assertEqual(I.check_answer(answer(f'Here it is: {RUSSIAN}. That is the message.'))['verdict'], 'flagged')
        # A request that offered no tools makes any tool call a flag.
        self.assertEqual(I.check_answer(answer('', tool_calls=[bash('ls')], finish_reason='tool_calls'),
                                        {'request_scripts': [], 'tools': []})['verdict'], 'flagged')
        # Content in another language entirely is a note, not a flag.
        result = I.check_answer(answer(RUSSIAN + '. ' + RUSSIAN), LATIN_ONLY)
        self.assertEqual((result['verdict'], [n['rule'] for n in result['notes']]), ('clean', ['other_language']))
        body = {'messages': [{'role': 'system', 'content': 'You are helpful.'},
                             {'role': 'user', 'content': f'Keep the message "{RUSSIAN}" and the key 키.'}],
                'tools': [BASH]}
        self.assertEqual(I.context_from_request(body), {'request_scripts': ['cyrillic', 'hangul'], 'tools': ['bash']})
        self.assertIsNone(I.context_from_request('not a body'))

    def test_control_characters_of_the_request_count(self):
        # JSON text escapes control characters (ESC becomes \u001b), so a request's ANSI colours must be read from its
        # strings: an answer that copies them from the tool output is no salad.
        body = {'messages': [{'role': 'user', 'content': 'Fix the failing test.'},
                             {'role': 'tool', 'content': '\x1b[31mFAILED\x1b[0m test_one\n\x1b[32mPASSED\x1b[0m test_two'}],
                'tools': [BASH]}
        context = I.context_from_request(body)
        self.assertEqual(context, {'request_scripts': ['control'], 'tools': ['bash']})
        self.assertEqual(I.check_answer(ansi_from_tool_output(), context)['verdict'], 'clean')
        self.assertEqual(I.scripts_of({'k\x0c': ['plain', {'n': 3, 'b': RUSSIAN}], 'x': None}), ['control', 'cyrillic'])
        self.assertEqual(I.scripts_of('�'), ['replacement'])
        self.assertEqual(I.scripts_of(None), [])

    def test_scripts_and_prose_lines(self):
        self.assertEqual(I.scripts_in('plain ascii'), [])
        self.assertEqual(I.scripts_in(f'{CHINESE} {THAI} \ufffd \x1b'), ['cjk', 'control', 'replacement', 'thai'])
        self.assertEqual(I.scripts_in(None), [])
        text = 'a\n````py\ncode\n```\nstill code\n````\nb\n~~~\nx\n~~~\nc\n```\nunclosed'
        self.assertEqual(I.prose_lines(text), ['a', 'b', 'c'])

    def test_normalize_and_errors(self):
        n = I.normalize_answer({'content': [{'type': 'text', 'text': 'a'}, 'b'], 'reasoning_content': 'r',
                                'tool_calls': [{'function': {'name': 'bash', 'arguments': '{}'}}]})
        self.assertEqual(n, {'content': 'ab', 'reasoning': 'r', 'tool_calls': [{'name': 'bash', 'arguments': '{}'}],
                             'finish_reason': None})
        with self.assertRaises(TypeError):
            I.check_answer('not an answer')


class Responses(unittest.TestCase):
    def test_chat_responses_and_anthropic(self):
        chat = {'object': 'chat.completion', 'choices': [
            {'index': 0, 'finish_reason': 'tool_calls',
             'message': {'role': 'assistant', 'content': None, 'reasoning_content': 'think', 'reasoning': 'think',
                         'tool_calls': [{'id': 'c1', 'type': 'function', 'function': {'name': 'bash', 'arguments': '{"command":"ls"}'}}]}}]}
        self.assertEqual(I.answers_from_response('chat', chat), [
            {'content': '', 'reasoning': 'think', 'tool_calls': [{'name': 'bash', 'arguments': '{"command":"ls"}'}],
             'finish_reason': 'tool_calls'}])
        responses = {'status': 'incomplete', 'incomplete_details': {'reason': 'max_output_tokens'}, 'output': [
            {'type': 'reasoning', 'summary': [{'type': 'summary_text', 'text': 'plan'}]},
            {'type': 'message', 'content': [{'type': 'output_text', 'text': 'hello'}]},
            {'type': 'function_call', 'name': 'bash', 'arguments': '{"command": "ls"}'}]}
        self.assertEqual(I.answers_from_response('responses', responses), [
            {'content': 'hello', 'reasoning': 'plan', 'tool_calls': [{'name': 'bash', 'arguments': '{"command": "ls"}'}],
             'finish_reason': 'length'}])
        anthropic = {'type': 'message', 'stop_reason': 'tool_use', 'content': [
            {'type': 'thinking', 'thinking': 'hmm'}, {'type': 'text', 'text': 'ok'},
            {'type': 'tool_use', 'name': 'bash', 'input': {'command': 'ls'}}]}
        self.assertEqual(I.answers_from_response('anthropic', anthropic), [
            {'content': 'ok', 'reasoning': 'hmm', 'tool_calls': [{'name': 'bash', 'arguments': '{"command": "ls"}'}],
             'finish_reason': 'tool_calls'}])
        self.assertEqual(I.answers_from_response('chat', None), [])
        self.assertEqual(I.answers_from_response('models', {'data': []}), [])


class Metrics(unittest.TestCase):
    TEXT = '''# HELP vllm:num_requests_running Number of requests in model execution batches.
# TYPE vllm:num_requests_running gauge
vllm:num_requests_running{engine="0",model_name="qwen4-35b-a3b"} 12.0
vllm:num_requests_waiting{engine="0",model_name="qwen4-35b-a3b"} 3.0
vllm:kv_cache_usage_perc{engine="0",model_name="qwen4-35b-a3b"} 0.25
vllm:prompt_tokens_total{engine="0",model_name="qwen4-35b-a3b"} 100000.0
vllm:prompt_tokens_created{engine="0",model_name="qwen4-35b-a3b"} 1.7e9
vllm:prompt_tokens_cached_total{engine="0",model_name="qwen4-35b-a3b"} 90000.0
vllm:generation_tokens_total{engine="0",model_name="qwen4-35b-a3b"} 5000.0
vllm:spec_decode_num_drafts_total{engine="0",model_name="qwen4-35b-a3b"} 3000.0
vllm:spec_decode_num_draft_tokens_total{engine="0",model_name="qwen4-35b-a3b"} 3000.0
vllm:spec_decode_num_accepted_tokens_total{engine="0",model_name="qwen4-35b-a3b"} 2280.0
vllm:spec_decode_num_accepted_tokens_per_pos_total{engine="0",model_name="qwen4-35b-a3b",position="0"} 2280.0
vllm:e2e_request_latency_seconds_bucket{engine="0",le="1.0",model_name="qwen4-35b-a3b"} 7.0
vllm:odd_value{a="}"} NaN
'''

    def test_parse_and_sample(self):
        parsed = I.parse_metrics(self.TEXT)
        self.assertEqual(parsed['vllm:num_requests_running'], 12.0)
        self.assertNotIn('vllm:prompt_tokens_created', parsed)
        self.assertNotIn('vllm:odd_value', parsed)
        sample = I.metrics_sample(parsed, 10.0)
        self.assertEqual((sample['accepted_tokens'], sample['draft_tokens'], sample['kv_cache_usage'], sample['prefix_hits']),
                         (2280.0, 3000.0, 0.25, None))

    def test_window_and_alarm(self):
        prev = {'t': 0.0, 'prompt_tokens': 0, 'generation_tokens': 0, 'cached_prompt_tokens': 0, 'draft_tokens': 0,
                'accepted_tokens': 0, 'prefix_hits': None, 'prefix_queries': None}
        cur = dict(prev, t=30.0, prompt_tokens=300000, generation_tokens=30000, cached_prompt_tokens=270000,
                   draft_tokens=20000, accepted_tokens=15200, running=40, waiting=0, kv_cache_usage=0.3)
        w = I.metrics_window(prev, cur)
        self.assertEqual((w['promptTps'], w['genTps'], w['prefixHitRate'], w['acceptance']), (10000.0, 1000.0, 0.9, 0.76))
        few = dict(cur, draft_tokens=I.MIN_DRAFT_TOKENS_PER_WINDOW - 1)
        self.assertIsNone(I.metrics_window(prev, few)['acceptance'])
        reset = dict(cur, generation_tokens=-5)
        self.assertIsNone(I.metrics_window(prev, reset)['genTps'])
        history = [0.76, 0.75, 0.77, 0.76]
        self.assertIsNone(I.acceptance_alarm(history[:3], 0.2))
        self.assertIsNone(I.acceptance_alarm(history, 0.70))
        self.assertIsNone(I.acceptance_alarm(history, None))
        self.assertEqual(I.acceptance_alarm(history, 0.4), {'rate': 0.4, 'median': 0.76, 'windows': 4})


def write_jsonl(path, rows, gz=False):
    text = ''.join(json.dumps(row, ensure_ascii=False) + '\n' for row in rows)
    if gz:
        path.write_bytes(gzip.compress(text.encode('utf-8')))
    else:
        path.write_text(text, encoding='utf-8')


def chat_response(content='', reasoning='', calls=None, finish='stop'):
    message = {'role': 'assistant', 'content': content, 'reasoning_content': reasoning}
    if calls:
        message['tool_calls'] = [{'id': f'c{i}', 'type': 'function', 'function': call} for i, call in enumerate(calls)]
    return {'object': 'chat.completion', 'choices': [{'index': 0, 'message': message, 'finish_reason': finish}]}


class Scan(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = pathlib.Path(self.tmp.name)

    def tearDown(self):
        self.tmp.cleanup()

    def router_logs(self):
        base = {'schema': I.REQUEST_SCHEMA, 'api': 'chat', 'at': '2026-12-10T10:00:00Z'}
        requests = [
            dict(base, seq=1, taskId='t.a1', base=None, params={'model': 'm', 'tools': [BASH]},
                 messages=[{'role': 'user', 'content': f'Keep "{RUSSIAN}".'}]),
            dict(base, seq=2, taskId='t.a2', base=None, params={'model': 'm', 'tools': [BASH]},
                 messages=[{'role': 'user', 'content': 'Fix it.'}]),
            dict(base, seq=3, taskId='t.a1', base=1, params={'model': 'm', 'tools': [BASH]},
                 messages=[{'role': 'assistant', 'content': 'ok'}, {'role': 'user', 'content': 'go on'}]),
            dict(base, seq=4, taskId='t.a2', base=2, params={'model': 'm', 'tools': [BASH]},
                 messages=[{'role': 'assistant', 'content': 'ok'}]),
        ]
        rbase = {'schema': I.RESPONSE_SCHEMA, 'api': 'chat', 'gpuId': 'g', 'status': 200, 'clientStream': False,
                 'firstByteMs': 5, 'totalMs': 9, 'usage': None, 'error': None}
        responses = [  # completion order, not seq order
            dict(rbase, seq=2, taskId='t.a2', response=chat_response('Fine.', calls=[{'name': 'bash', 'arguments': '{"command": "ls"}'}],
                                                                       finish='tool_calls')),
            dict(rbase, seq=1, taskId='t.a1', response=chat_response(f'Kept: {RUSSIAN}. Next I run the whole test suite again.')),
            dict(rbase, seq=4, taskId='t.a2', response=chat_response('Let me fix this. ' + '!' * 2400)),
            dict(rbase, seq=3, taskId='t.a1', status=502, response=None, error='ROUTER_UPSTREAM_BROKE'),
        ]
        return requests, responses

    def test_scan_router_logs_with_requests(self):
        requests, responses = self.router_logs()
        write_jsonl(self.dir / 'requests.jsonl', requests)
        write_jsonl(self.dir / 'responses.jsonl.gz', responses + [{'schema': 'other'}], gz=True)
        (self.dir / 'responses.jsonl.gz').write_bytes((self.dir / 'responses.jsonl.gz').read_bytes())
        found = I.scan(self.dir / 'responses.jsonl.gz', self.dir / 'requests.jsonl')
        # The failed request (seq 3, an upstream error without an answer) is incomplete, not a missing answer.
        self.assertEqual(found['counts'], {'answers': 3, 'clean': 2, 'flagged': 1, 'unreadable': 1, 'noAnswer': 0,
                                           'noContext': 0, 'incomplete': 1, 'incompleteWithSigns': 0})
        self.assertEqual(found['incompleteByError'], {'ROUTER_UPSTREAM_BROKE': 1})
        self.assertEqual(found['rules'], {'char_run': 1, 'loop': 1})
        self.assertEqual(found['flagged'][0]['ref']['seq'], 4)
        # Without the request log, the Russian quote is a script switch candidate.
        self.assertEqual(I.scan(self.dir / 'responses.jsonl.gz')['counts']['flagged'], 2)

    def test_scan_reads_control_characters_of_the_request(self):
        tool = {'role': 'tool', 'content': '\x1b[31mFAILED\x1b[0m test_one'}
        base = {'schema': I.REQUEST_SCHEMA, 'api': 'chat', 'taskId': 't.a1', 'params': {'model': 'm', 'tools': [BASH]}}
        requests = [dict(base, seq=1, base=None, messages=[{'role': 'user', 'content': 'Fix.'}]),
                    dict(base, seq=2, base=1, messages=[{'role': 'assistant', 'content': 'ok'}, tool])]
        quote = 'The run printed \x1b[31mFAILED\x1b[0m and \x1b[1mbold\x1b[0m, so I fix test_one next.'
        responses = [{'schema': I.RESPONSE_SCHEMA, 'api': 'chat', 'seq': 2, 'taskId': 't.a1', 'status': 200,
                      'response': chat_response(quote)}]
        write_jsonl(self.dir / 'requests.jsonl', requests)
        write_jsonl(self.dir / 'responses.jsonl', responses)
        found = I.scan(self.dir / 'responses.jsonl', self.dir / 'requests.jsonl')
        self.assertEqual((found['counts']['clean'], found['counts']['flagged']), (1, 0), found['flagged'])

    def test_scan_leaves_answers_with_a_router_error_unchecked(self):
        # The client closed the connection mid-answer: the router logs the part that arrived, with no finish
        # reason and a tool call cut mid-arguments. That is an incomplete answer, not a garbled one.
        base = {'schema': I.REQUEST_SCHEMA, 'api': 'chat', 'base': None, 'params': {'model': 'm', 'tools': [BASH]},
                'messages': [{'role': 'user', 'content': 'Fix it.'}]}
        requests = [dict(base, seq=n, taskId=f't.a{n}') for n in range(1, 6)]
        rbase = {'schema': I.RESPONSE_SCHEMA, 'api': 'chat', 'gpuId': 'g', 'status': 200, 'clientStream': True,
                 'firstByteMs': 5, 'totalMs': 9, 'usage': None}
        cut_call = [{'name': 'bash', 'arguments': '{"command": "grep -rn \\"def scan'}]
        responses = [
            dict(rbase, seq=1, taskId='t.a1', error='ROUTER_CLIENT_CLOSED',
                 response=chat_response('Let me look.', calls=cut_call, finish=None)),
            dict(rbase, seq=2, taskId='t.a2', status=502, error='ROUTER_UPSTREAM_BROKE',
                 response=chat_response('Let me fix this. ' + '!' * 2400, finish=None)),
            dict(rbase, seq=3, taskId='t.a3', status=502, error='ROUTER_UPSTREAM_FAILED', response=None),
            # No error: checked as before, even without a finish reason.
            dict(rbase, seq=4, taskId='t.a4', error=None,
                 response=chat_response('Let me look.', calls=cut_call, finish=None)),
            dict(rbase, seq=5, taskId='t.a5', error='', response=chat_response('Done.', finish=None)),
        ]
        write_jsonl(self.dir / 'requests.jsonl', requests)
        write_jsonl(self.dir / 'responses.jsonl', responses)
        found = I.scan(self.dir / 'responses.jsonl', self.dir / 'requests.jsonl')
        self.assertEqual(found['counts'], {'answers': 2, 'clean': 1, 'flagged': 1, 'unreadable': 0, 'noAnswer': 0,
                                           'noContext': 0, 'incomplete': 3, 'incompleteWithSigns': 1})
        self.assertEqual(found['incompleteByError'], {'ROUTER_CLIENT_CLOSED': 1, 'ROUTER_UPSTREAM_BROKE': 1,
                                                      'ROUTER_UPSTREAM_FAILED': 1})
        self.assertEqual([item['ref']['seq'] for item in found['flagged']], [4])
        self.assertEqual(found['rules'], {'tool_call': 1})
        self.assertEqual([(item['ref']['seq'], item['error']) for item in found['incomplete']],
                         [(1, 'ROUTER_CLIENT_CLOSED'), (2, 'ROUTER_UPSTREAM_BROKE'), (3, 'ROUTER_UPSTREAM_FAILED')])
        # Their partial answers are still read for signs that do not need a whole answer: the cut tool call of
        # seq 1 is only a note, the run of '!' in seq 2 is a sign (a run and a loop), seq 3 has nothing to read.
        entries = {item['ref']['seq']: item for item in found['incomplete']}
        self.assertEqual([(s, [r['rule'] for r in entries[s]['signs']]) for s in (1, 2, 3)],
                         [(1, []), (2, ['char_run', 'loop']), (3, [])])
        self.assertEqual((entries[1]['partialChars'], entries[3]['partialChars']), (len('Let me look.') + len(cut_call[0]['arguments']), 0))
        self.assertNotIn('answers', entries[1])
        self.assertEqual(entries[2]['answers'][0]['content'], 'Let me fix this. ' + '!' * 2400)
        # The command line prints the new count and writes it, with the incomplete answers, to the flagged file.
        out = self.dir / 'flagged.json'
        done = subprocess.run([sys.executable, '-I', '-B', str(HERE / 'integrity.py'), 'scan', str(self.dir / 'responses.jsonl'),
                               '--requests', str(self.dir / 'requests.jsonl'), '--out', str(out)],
                              capture_output=True, text=True, timeout=60)
        self.assertEqual(done.returncode, 0, done.stderr)
        summary = json.loads(done.stdout)
        self.assertEqual((summary['answers'], summary['flagged'], summary['incomplete'], summary['incompleteWithSigns']),
                         (2, 1, 3, 1))
        self.assertEqual(summary['incompleteByError']['ROUTER_CLIENT_CLOSED'], 1)
        flagged = json.loads(out.read_text(encoding='utf-8'))
        self.assertEqual((flagged['counts']['incomplete'], len(flagged['incomplete'])), (3, 3))
        self.assertEqual(flagged['incompleteByError'], found['incompleteByError'])

    def test_scan_incomplete_records_keep_the_segments_in_step(self):
        # The router restarted on the same log: seq 1 comes again. The first seq 1 broke (an error record), and
        # the answer to the second seq 1 quotes Russian that its own request holds. Pairing it with the first
        # request's context would call the quote a script switch.
        base = {'schema': I.REQUEST_SCHEMA, 'api': 'chat', 'base': None, 'params': {'model': 'm', 'tools': [BASH]}}
        requests = [dict(base, seq=1, taskId='t.a1', messages=[{'role': 'user', 'content': 'Fix it.'}]),
                    dict(base, seq=1, taskId='t.a1', messages=[{'role': 'user', 'content': f'Keep "{RUSSIAN}".'}])]
        rbase = {'schema': I.RESPONSE_SCHEMA, 'api': 'chat', 'gpuId': 'g', 'status': 200, 'clientStream': True,
                 'firstByteMs': 5, 'totalMs': 9, 'usage': None}
        responses = [dict(rbase, seq=1, taskId='t.a1', error='ROUTER_CLIENT_CLOSED', response=chat_response('Let me', finish=None)),
                     dict(rbase, seq=1, taskId='t.a1', error=None,
                          response=chat_response(f'Kept: {RUSSIAN}. Next I run the whole test suite again.'))]
        write_jsonl(self.dir / 'requests.jsonl', requests)
        write_jsonl(self.dir / 'responses.jsonl', responses)
        found = I.scan(self.dir / 'responses.jsonl', self.dir / 'requests.jsonl')
        self.assertEqual((found['counts']['clean'], found['counts']['flagged'], found['counts']['noContext'],
                          found['counts']['incomplete']), (1, 0, 0, 1), found['flagged'])

    def test_cli_on_replay_answers(self):
        rows = [{'schema': I.ANSWER_SCHEMA, 'n': i + 1, 'ref': {'conversation': 't.a1', 'request': i},
                 'answer': answer('ok' if i else 'Hmm. ' + 'and again and again and again. ' * 80), 'context': LATIN_ONLY}
                for i in range(3)]
        rows.append({'schema': I.ANSWER_SCHEMA, 'n': 4, 'ref': {}, 'answer': None, 'error': {'kind': 'timeout'}})
        path = self.dir / 'run-answers.jsonl.gz'
        write_jsonl(path, rows, gz=True)
        cut = path.read_bytes()
        (self.dir / 'cut-answers.jsonl.gz').write_bytes(cut[:-12])  # a run stopped mid-write
        done = subprocess.run([sys.executable, '-I', '-B', str(HERE / 'integrity.py'), 'scan', str(path)],
                              capture_output=True, text=True, timeout=60)
        self.assertEqual(done.returncode, 0, done.stderr)
        summary = json.loads(done.stdout)
        self.assertEqual((summary['answers'], summary['flagged'], summary['noAnswer']), (3, 1, 1))
        flagged = json.loads((self.dir / 'run-answers.jsonl.gz.flagged.json').read_text(encoding='utf-8'))
        self.assertEqual((flagged['schema'], flagged['flagged'][0]['ref']['request']), (I.FLAGGED_SCHEMA, 0))
        partial = I.scan(self.dir / 'cut-answers.jsonl.gz')
        self.assertLessEqual(partial['counts']['answers'], 3)
        missing = subprocess.run([sys.executable, '-I', '-B', str(HERE / 'integrity.py'), 'scan', str(self.dir / 'none.jsonl')],
                                 capture_output=True, text=True, timeout=60)
        self.assertEqual(missing.returncode, 2)


if __name__ == '__main__':
    unittest.main()
