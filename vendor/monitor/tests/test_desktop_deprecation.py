"""Desktop collection migration text, help resource lookup, and notification config merging."""
import tempfile
import unittest
from pathlib import Path

from apps.desktop.bidmonitor_desktop import deprecation


class DeprecationTests(unittest.TestCase):
    def test_collection_is_disabled_by_default(self):
        self.assertFalse(deprecation.collection_enabled({}))

    def test_only_the_exact_opt_in_enables_it(self):
        self.assertTrue(deprecation.collection_enabled({'BIDMONITOR_DESKTOP_COLLECT': '1'}))
        self.assertFalse(deprecation.collection_enabled({'BIDMONITOR_DESKTOP_COLLECT': 'true'}))

    def test_user_message_points_at_the_workbench_without_python_commands(self):
        message = deprecation.refusal_message()
        self.assertIn('团队工作台', message)
        self.assertIn('管理员', message)
        self.assertIn('历史查询', message)
        self.assertIn('来源配置导出', message)
        for forbidden in ('python', 'import-desktop', 'run_workbench', 'BIDMONITOR_DESKTOP_COLLECT'):
            self.assertNotIn(forbidden, message)
            self.assertNotIn(forbidden, deprecation.MESSAGE)
            self.assertNotIn(forbidden, deprecation.HELP_FALLBACK)

    def test_server_migration_hint_is_kept_out_of_user_text(self):
        self.assertIn('import-desktop', deprecation.ADMIN_IMPORT_HINT)
        self.assertNotIn(deprecation.ADMIN_IMPORT_HINT, deprecation.refusal_message())


class HelpPathTests(unittest.TestCase):
    def test_bundled_meipass_resource_wins_over_checkout_copy(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / 'app'
            bundle = Path(tmp) / 'bundle'
            root.mkdir()
            bundle.mkdir()
            (root / deprecation.HELP_FILENAME).write_text('dev copy', encoding='utf-8')
            bundled = bundle / deprecation.HELP_FILENAME
            bundled.write_text('bundled copy', encoding='utf-8')
            self.assertEqual(deprecation.help_path(root, bundle), bundled)

    def test_falls_back_to_project_root_and_returns_none_when_absent(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / 'app'
            root.mkdir()
            self.assertIsNone(deprecation.help_path(root, Path(tmp) / 'missing-bundle'))
            document = root / deprecation.HELP_FILENAME
            document.write_text('help', encoding='utf-8')
            self.assertEqual(deprecation.help_path(root, Path(tmp) / 'missing-bundle'), document)


class NotificationConfigMergeTests(unittest.TestCase):
    def test_sms_merge_preserves_phone_list_unknown_keys_and_unedited_fields(self):
        old = {
            'provider': 'aliyun',
            'access_key_id': 'old-id',
            'access_key_secret': 'old-secret',
            'sign_name': '旧签名',
            'template_code': 'OLD_TPL',
            'phone_list': ['13800000000', '13900000000'],
            'extension': {'keep': [1, 2]},
        }
        edited = {
            'provider': 'aliyun',
            'access_key_id': 'new-id',
            'access_key_secret': '',
            'sign_name': '新签名',
            'template_code': '',
        }
        merged = deprecation.merge_sms_config(old, edited)
        self.assertEqual(merged['phone_list'], ['13800000000', '13900000000'])
        self.assertEqual(merged['extension'], {'keep': [1, 2]})
        self.assertEqual(merged['access_key_id'], 'new-id')
        self.assertEqual(merged['sign_name'], '新签名')
        # Empty inputs must not erase previously stored credentials/templates.
        self.assertEqual(merged['access_key_secret'], 'old-secret')
        self.assertEqual(merged['template_code'], 'OLD_TPL')
        # Inputs are not mutated.
        self.assertEqual(old['access_key_id'], 'old-id')
        self.assertEqual(old['phone_list'], ['13800000000', '13900000000'])

    def test_switching_provider_keeps_old_provider_fields_and_phone_list(self):
        old = {
            'provider': 'aliyun',
            'access_key_id': 'ali-id',
            'access_key_secret': 'ali-secret',
            'sign_name': '阿里签名',
            'template_code': 'ALI_TPL',
            'phone_list': ['13800000000'],
            'custom_footer': 'keep me',
        }
        edited = {
            'provider': 'tencent',
            'secret_id': 'tx-id',
            'secret_key': 'tx-key',
            'app_id': '1400000000',
            'sign_name': '',
            'template_id': 'TX_TPL',
        }
        merged = deprecation.merge_sms_config(old, edited)
        self.assertEqual(merged['provider'], 'tencent')
        self.assertEqual(merged['secret_id'], 'tx-id')
        self.assertEqual(merged['secret_key'], 'tx-key')
        self.assertEqual(merged['app_id'], '1400000000')
        self.assertEqual(merged['template_id'], 'TX_TPL')
        # Old provider's keys and shared empty sign_name are not deleted.
        self.assertEqual(merged['access_key_id'], 'ali-id')
        self.assertEqual(merged['access_key_secret'], 'ali-secret')
        self.assertEqual(merged['sign_name'], '阿里签名')
        self.assertEqual(merged['template_code'], 'ALI_TPL')
        self.assertEqual(merged['phone_list'], ['13800000000'])
        self.assertEqual(merged['custom_footer'], 'keep me')

    def test_sms_merge_never_lets_dialog_overwrite_phone_list(self):
        old = {'phone_list': ['13800000000'], 'provider': 'aliyun'}
        merged = deprecation.merge_sms_config(old, {'phone_list': [], 'provider': 'tencent'})
        self.assertEqual(merged['phone_list'], ['13800000000'])
        self.assertEqual(merged['provider'], 'tencent')

    def test_voice_merge_preserves_phone_list_and_empty_inputs(self):
        old = {
            'provider': 'aliyun',
            'access_key_id': 'voice-id',
            'access_key_secret': 'voice-secret',
            'called_show_number': '0571-12345678',
            'tts_code': 'TTS_OLD',
            'phone_list': ['13800000000'],
            'extra_flag': True,
        }
        edited = {
            'provider': 'aliyun',
            'access_key_id': 'voice-id-2',
            'access_key_secret': '',
            'called_show_number': '',
            'tts_code': 'TTS_NEW',
        }
        merged = deprecation.merge_voice_config(old, edited)
        self.assertEqual(merged['phone_list'], ['13800000000'])
        self.assertEqual(merged['extra_flag'], True)
        self.assertEqual(merged['access_key_id'], 'voice-id-2')
        self.assertEqual(merged['tts_code'], 'TTS_NEW')
        self.assertEqual(merged['access_key_secret'], 'voice-secret')
        self.assertEqual(merged['called_show_number'], '0571-12345678')

    def test_merge_tolerates_missing_or_malformed_config(self):
        self.assertEqual(deprecation.merge_sms_config(None, {'provider': 'aliyun'}), {'provider': 'aliyun'})
        self.assertEqual(deprecation.merge_voice_config({'phone_list': ['1']}, None), {'phone_list': ['1']})


if __name__ == '__main__':
    unittest.main()
