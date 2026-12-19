"""Offline checks for the self-hosted model settings. No Modal import, no cloud call.

  python -B -m unittest discover -s selfhost/modal -p "test_*.py"
"""
import base64
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

import discovery  # noqa: E402
from settings import (MAX_REPLICAS, SETTINGS_ENV, client_hints, from_env, profile_names,  # noqa: E402
                      resolve)

QWEN = 'factory-qwen-0123456789ab'
NEMOTRON = 'factory-nemotron-0123456789ab'
QWEN4 = 'factory-qwen4-0123456789ab'
QWEN4ABL = 'factory-qwen4abl-0123456789ab'


class Profiles(unittest.TestCase):
    def test_both_profiles_exist_and_fit_their_gpu(self):
        self.assertEqual(profile_names(), ['nemotron', 'qwen', 'qwen4', 'qwen4abl'])
        for name, app in (('qwen', QWEN), ('nemotron', NEMOTRON), ('qwen4', QWEN4), ('qwen4abl', QWEN4ABL)):
            estimate = resolve(app, name).estimate_gib()
            self.assertTrue(estimate['fits'], (name, estimate))

    def test_gated_profile_pins_its_revision_and_quantizes_on_load(self):
        s = resolve(QWEN4ABL, 'qwen4abl')
        command = s.vllm_command()
        self.assertEqual(command[:5], ['vllm', 'serve', 'orcarouter/Qwen4-35B-A3B-abliterated', '--revision',
                                       'e21b34a6b62ace7287f2473efb86c395f5bc1823'])
        self.assertEqual(command[command.index('--quantization') + 1], 'fp8')
        self.assertEqual(command[command.index('--code-revision') + 1], s.revision)
        self.assertGreaterEqual(s.max_model_len, 200_000)
        self.assertEqual(s.hf_secret, 'hf-token')
        self.assertEqual(resolve(QWEN, 'qwen').hf_secret, '')
        with self.assertRaises(ValueError):
            resolve(QWEN4ABL, 'qwen4abl', {'hf_secret': 'bad name!'})

    def test_abliterated_qwen4_reads_images_and_its_vision_encoder_is_counted(self):
        s = resolve(QWEN4ABL, 'qwen4abl')
        command = s.vllm_command()
        self.assertEqual(s.input_modalities, ('text', 'image'))
        # Without the encoder vLLM refuses every image: "At most 0 image(s) may be provided in one prompt" (FACTORY#147).
        self.assertNotIn('--language-model-only', command)
        # A long agent thread keeps every image it read: up to 64 per request, each at most 4,096 tokens (32 x 32 pixels
        # a token), so 64 of them fill the whole 262,144-token context. No video.
        limits = json.loads(command[command.index('--limit-mm-per-prompt') + 1])
        self.assertEqual(limits, {'image': 64, 'video': 0})
        size = json.loads(command[command.index('--mm-processor-kwargs') + 1])['images_kwargs']['size']
        self.assertEqual(size, {'longest_edge': 4096 * 32 * 32, 'shortest_edge': 64 * 32 * 32})
        self.assertEqual(limits['image'] * size['longest_edge'] // (32 * 32), s.max_model_len)
        self.assertGreaterEqual(size['longest_edge'], 2560 * 1600, 'a 2560 x 1600 screenshot keeps its size')
        # The encoder (446.6M BF16 parameters, 0.83 GiB) plus room to encode an image, on every GPU the profile is placed on.
        self.assertEqual(s.vision_gib, 2.0)
        for gpu in ('H100', 'H200', 'RTX-PRO-6000'):
            estimate = resolve(QWEN4ABL, 'qwen4abl', {'gpu': gpu}).estimate_gib()
            self.assertEqual(estimate['vision'], 2.0)
            self.assertAlmostEqual(estimate['total'], round(36.5 + 2.0 + estimate['kv_cache'] + 0.07, 1))
            self.assertTrue(estimate['fits'], (gpu, estimate))
        self.assertEqual(s.max_model_len, 262_144)
        # A text-only server skips the encoder, so its memory is not counted.
        text = resolve(QWEN4, 'qwen4').estimate_gib()
        self.assertEqual(text['vision'], 0.0)
        self.assertEqual(json.loads(json.dumps(s.describe()))['inputModalities'], ['text', 'image'])

    def test_image_input_needs_the_encoder_and_its_memory(self):
        with self.assertRaisesRegex(ValueError, 'cannot be served with --language-model-only'):
            resolve(QWEN4ABL, 'qwen4abl', {'extra_args': ['--language-model-only']})
        with self.assertRaisesRegex(ValueError, 'needs vision_gib'):
            resolve(QWEN4ABL, 'qwen4abl', {'vision_gib': 0})
        with self.assertRaisesRegex(ValueError, 'vision_gib must be within'):
            resolve(QWEN4ABL, 'qwen4abl', {'vision_gib': -1})
        # Text only again: the encoder is skipped and costs nothing.
        text = resolve(QWEN4ABL, 'qwen4abl', {'input_modalities': ['text'], 'extra_args': ['--language-model-only']})
        self.assertEqual(text.estimate_gib()['vision'], 0.0)
        self.assertEqual(resolve(QWEN, 'qwen').estimate_gib()['vision'], 2.0)

    def test_qwen_command_uses_its_parsers_without_remote_code(self):
        s = resolve(QWEN, 'qwen')
        command = s.vllm_command()
        self.assertEqual(command[:3], ['vllm', 'serve', 'Qwen/Qwen3.8-27B-FP8'])
        for pair in (('--tool-call-parser', 'qwen3_xml'), ('--reasoning-parser', 'qwen3'), ('--max-model-len', '262144'),
                     ('--served-model-name', 'qwen3.8-27b')):
            self.assertEqual(command[command.index(pair[0]) + 1], pair[1])
        self.assertIn('--enable-prefix-caching', command)
        self.assertNotIn('--trust-remote-code', command)
        self.assertEqual(json.loads(command[command.index('--default-chat-template-kwargs') + 1]), {'enable_thinking': True})
        self.assertEqual(s.gpu, 'H100')
        self.assertEqual(s.usd_per_hour(), 5.18)
        self.assertEqual(client_hints('qwen'), {'compact_tokens': 80000, 'efforts': ['low', 'medium', 'xhigh']})

    def test_qwen4_command_uses_its_image_parsers_nvfp4_cache_and_mtp(self):
        s = resolve(QWEN4, 'qwen4')
        command = s.vllm_command()
        self.assertEqual(command[:3], ['vllm', 'serve', 'Qwen/Qwen4-35B-A3B-FP8'])
        self.assertEqual(s.gpu, 'B300')
        self.assertRegex(s.image, r'^vllm/vllm-openai@sha256:[a-f0-9]{64}$')
        for pair in (('--tool-call-parser', 'qwen4'), ('--reasoning-parser', 'qwen4'), ('--kv-cache-dtype', 'nvfp4'),
                     ('--attention-config.indexer_kv_dtype', 'fp8'), ('--served-model-name', 'qwen4-35b-a3b'),
                     ('--max-model-len', '524288'), ('--max-num-seqs', '512'), ('--mamba-ssm-cache-dtype', 'float16')):
            self.assertEqual(command[command.index(pair[0]) + 1], pair[1])
        for flag in ('--trust-remote-code', '--language-model-only', '--async-scheduling', '--enable-prefix-caching',
                     '--enable-mamba-cache-stochastic-rounding'):
            self.assertIn(flag, command)
        for flag in ('--revision', '--code-revision', '--tokenizer-revision'):
            self.assertEqual(command[command.index(flag) + 1], s.revision, flag)
        self.assertEqual(s.variant, 'mtp1-fp16')
        self.assertEqual(json.loads(command[command.index('--speculative-config') + 1]),
                         {'method': 'mtp', 'num_speculative_tokens': 1, 'index_share_for_mtp_iteration': True})
        full = resolve(QWEN4, 'qwen4', {'variant': 'mtp1'}).vllm_command()
        self.assertNotIn('--mamba-ssm-cache-dtype', full)
        self.assertIn('--speculative-config', full)
        self.assertNotIn('--speculative-config', resolve(QWEN4, 'qwen4', {'variant': 'fast'}).vllm_command())
        million = resolve(QWEN4, 'qwen4', {'max_model_len': 1_048_576})
        self.assertTrue(million.estimate_gib()['fits'])
        self.assertIn('1048576', million.vllm_command())
        with self.assertRaises(ValueError):
            resolve(QWEN4, 'qwen4', {'max_model_len': 1_048_577})
        self.assertEqual(s.usd_per_hour(), 10.33)
        self.assertEqual(client_hints('qwen4'), {'compact_tokens': 240000, 'efforts': ['low', 'high', 'xhigh']})

    def test_nemotron_command_uses_the_release_image_mtp_and_hybrid_prefix_caching(self):
        s = resolve(NEMOTRON, 'nemotron')
        command = s.vllm_command()
        self.assertEqual(s.gpu, 'B300')
        self.assertRegex(s.image, r'^vllm/vllm-openai@sha256:[a-f0-9]{64}$')
        self.assertEqual(s.variant, 'mtp1')
        for pair in (('--tool-call-parser', 'qwen3_coder'), ('--reasoning-parser', 'nemotron_v3'),
                     ('--mamba-cache-mode', 'align'), ('--mamba-backend', 'flashinfer'), ('--mamba-ssm-cache-dtype', 'float32')):
            self.assertEqual(command[command.index(pair[0]) + 1], pair[1])
        for flag in ('--trust-remote-code', '--language-model-only', '--async-scheduling', '--enable-mamba-shared-prefix-checkpoint'):
            self.assertIn(flag, command)
        # remote code and tokenizer from the same pinned revision as the weights
        for flag in ('--revision', '--code-revision', '--tokenizer-revision'):
            self.assertEqual(command[command.index(flag) + 1], s.revision, flag)
        self.assertNotIn('--code-revision', resolve(QWEN, 'qwen').vllm_command(), 'no remote code, nothing to pin')
        self.assertEqual(json.loads(command[command.index('--speculative-config') + 1]), {'method': 'mtp', 'num_speculative_tokens': 1})
        self.assertEqual(s.env, {'OMP_NUM_THREADS': '1'})
        self.assertEqual(s.input_modalities, ('text',))
        self.assertEqual(s.usd_per_hour(), 10.33)

    def test_variants_change_only_the_speed_flags(self):
        fast = resolve(NEMOTRON, 'nemotron', {'variant': 'fast'}).vllm_command()
        self.assertNotIn('--speculative-config', fast)
        self.assertIn('--async-scheduling', fast)
        fp16 = resolve(NEMOTRON, 'nemotron', {'variant': 'mtp1-fp16'}).vllm_command()
        self.assertEqual(fp16[fp16.index('--mamba-ssm-cache-dtype') + 1], 'float16')
        self.assertIn('--enable-mamba-cache-stochastic-rounding', fp16)

    def test_overrides_are_explicit_and_validated(self):
        s = resolve(QWEN, 'qwen', {'enable_thinking': False, 'replicas': 2, 'scaledown_minutes': 1})
        self.assertEqual(s.endpoint_functions(), ['serve', 'serve_b'])
        self.assertEqual(json.loads(s.vllm_command()[s.vllm_command().index('--default-chat-template-kwargs') + 1]), {'enable_thinking': False})
        bad = [{'gpu': 'TPU'}, {'replicas': MAX_REPLICAS + 1}, {'scaledown_minutes': 30}, {'variant': 'turbo'},
               {'unknown': 1}, {'app_name': NEMOTRON}, {'image': 'vllm/vllm-openai:latest'}, {'input_modalities': ['image']}]
        for override in bad:
            with self.assertRaises(ValueError, msg=override):
                resolve(QWEN, 'qwen', override)
        with self.assertRaises(ValueError):
            resolve(NEMOTRON, 'qwen')
        with self.assertRaises(ValueError):
            resolve('Bad-Name', 'qwen')
        with self.assertRaises(ValueError):
            resolve(QWEN, 'missing')

    def test_request_limit_is_one_the_starter_plan_schedules(self):
        # Modal's starter plan never gives a GPU to a function with a request limit of 45 minutes or more.
        for name, app in (('qwen', QWEN), ('nemotron', NEMOTRON)):
            s = resolve(app, name)
            self.assertLess(s.request_timeout_minutes, 45, name)
            self.assertEqual(s.describe()['requestTimeoutMinutes'], s.request_timeout_minutes)
        self.assertEqual(resolve(QWEN, 'qwen', {'request_timeout_minutes': 60}).request_timeout_minutes, 60)
        for bad in (0, 1441):
            with self.assertRaises(ValueError):
                resolve(QWEN, 'qwen', {'request_timeout_minutes': bad})

    def test_an_earlier_volume_can_hold_the_weights_and_is_never_owned(self):
        own = resolve(NEMOTRON, 'nemotron').volumes()
        self.assertEqual(own, {'weights': {'name': NEMOTRON + '-hf-cache', 'owned': True},
                               'compile': {'name': NEMOTRON + '-vllm-cache', 'owned': True}})
        reused = resolve(NEMOTRON, 'nemotron', {'weights_volume': 'earlier-hf-cache', 'compile_volume': 'earlier-vllm-cache'})
        self.assertEqual(reused.describe()['volumes'], {'weights': {'name': 'earlier-hf-cache', 'owned': False},
                                                        'compile': {'name': 'earlier-vllm-cache', 'owned': False}})
        for bad in (' x', 'a/b', 'x' * 64, NEMOTRON + '-hf-cache'):
            with self.assertRaises(ValueError, msg=bad):
                resolve(NEMOTRON, 'nemotron', {'weights_volume': bad})

    def test_frozen_settings_round_trip_through_the_image_environment(self):
        s = resolve(NEMOTRON, 'nemotron', {'replicas': 2})
        restored = from_env({SETTINGS_ENV: s.to_b64()})
        self.assertEqual(restored, s)
        self.assertNotIn('"', s.to_b64())
        self.assertIn('num_speculative_tokens', base64.b64decode(s.to_b64()).decode())
        with self.assertRaises(ValueError):
            from_env({})


class Discovery(unittest.TestCase):
    def test_catalogue_gets_context_length_and_honest_modalities(self):
        catalogue = discovery.enrich({'data': [{'id': 'm', 'max_model_len': 262144}]}, discovery.input_modalities({'FACTORY_SELFHOST_INPUT_MODALITIES': 'text'}))
        model = catalogue['data'][0]
        self.assertEqual(model['context_length'], 262144)
        self.assertEqual(model['architecture']['input_modalities'], ['text'])
        self.assertIn('tools', model['supported_parameters'])


class DeployScript(unittest.TestCase):
    def run_script(self, request, **env):
        return subprocess.run([sys.executable, '-B', str(HERE / 'deploy.py')], input=json.dumps(request), capture_output=True,
                              text=True, check=False,
                              # Never the real account file of this computer.
                              env={**os.environ, 'MODAL_CONFIG_PATH': str(HERE / 'no-such-file.toml'), **env})

    def test_describe_needs_no_modal_and_prints_one_json_line(self):
        result = self.run_script({'action': 'describe', 'appName': NEMOTRON, 'profile': 'nemotron', 'overrides': {'variant': 'fast'}})
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        lines = result.stdout.strip().splitlines()
        self.assertEqual(len(lines), 1)
        described = json.loads(lines[0])
        self.assertEqual(described['settings']['model'], 'nemotron-3.5-super-vl')
        self.assertEqual(described['settings']['variant'], 'fast')
        self.assertEqual(described['hints']['compact_tokens'], 80000)

    def test_describe_names_the_modal_environment(self):
        # The caller keeps it, so `stop` and `retire` look where the model was deployed. A stand-in package: no account.
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder) / 'modal').mkdir()
            (Path(folder) / 'modal' / '__init__.py').write_text('', encoding='utf-8')
            for value, expected in (("'staging'", 'staging'), ('None', '')):
                (Path(folder) / 'modal' / 'config.py').write_text(f'config = {{"environment": {value}}}\n', encoding='utf-8')
                described = self.run_script({'action': 'describe', 'appName': QWEN, 'profile': 'qwen'}, PYTHONPATH=folder)
                self.assertEqual(json.loads(described.stdout)['environment'], expected)
            (Path(folder) / 'modal' / 'config.py').write_text('raise RuntimeError("no profile")\n', encoding='utf-8')
            described = self.run_script({'action': 'describe', 'appName': QWEN, 'profile': 'qwen'}, PYTHONPATH=folder)
            self.assertIsNone(json.loads(described.stdout)['environment'])

    def test_refusals_are_one_safe_json_line(self):
        result = self.run_script({'action': 'describe', 'appName': QWEN, 'profile': 'qwen', 'overrides': {'gpu': 'TPU'}})
        self.assertEqual(result.returncode, 1)
        self.assertIn('unknown gpu', json.loads(result.stdout)['error'])
        result = self.run_script({'action': 'erase'})
        self.assertEqual(json.loads(result.stdout), {'error': 'Unknown action.'})


if __name__ == '__main__':
    unittest.main()
