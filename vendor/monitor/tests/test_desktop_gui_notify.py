"""Desktop notification dialogs run network tests off the Tk main thread.

These tests never start a real Tk root or make a network request: dialog methods
are called on bare instances with a fake scheduler and patched notifiers.
"""
import threading
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

try:
    from apps.desktop.bidmonitor_desktop import gui
except Exception as exc:  # pragma: no cover - depends on tkinter availability
    gui = None
    GUI_IMPORT_ERROR = exc
else:
    GUI_IMPORT_ERROR = None


class FakeButton:
    def __init__(self, events):
        self.events = events
        self.state = 'normal'

    def config(self, **kwargs):
        if 'state' in kwargs:
            self.state = kwargs['state']
            self.events.append((kwargs['state'], threading.get_ident()))


def wait_for_callbacks(scheduled, timeout=5.0):
    deadline = time.time() + timeout
    while not scheduled and time.time() < deadline:
        time.sleep(0.01)
    if not scheduled:
        raise AssertionError('background notification test did not schedule a UI callback')


@unittest.skipIf(gui is None, f'tkinter/gui unavailable: {GUI_IMPORT_ERROR}')
class NotificationDialogAsyncTests(unittest.TestCase):
    def make_dialog(self, cls):
        dialog = object.__new__(cls)
        events = []
        scheduled = []
        dialog._test_button = FakeButton(events)
        dialog._ui_schedule = lambda delay, callback: scheduled.append(callback)
        return dialog, events, scheduled

    def test_sms_test_send_uses_background_thread_and_restores_button(self):
        dialog, events, scheduled = self.make_dialog(gui.SMSConfigDialog)
        dialog._get_current_config = lambda: {
            'provider': 'aliyun', 'access_key_id': 'id', 'access_key_secret': 'secret',
            'sign_name': '签名', 'template_code': 'TPL',
        }
        network = {}

        class FakeSMS:
            def __init__(self, cfg):
                self.cfg = cfg

            def send_test(self, phone):
                network['thread'] = threading.get_ident()
                network['phone'] = phone
                network['button_during'] = dialog._test_button.state
                return True

        main = threading.get_ident()
        with patch.object(gui.simpledialog, 'askstring', return_value='13800000000'), \
             patch('apps.desktop.bidmonitor_desktop.notifier.sms.SMSNotifier', FakeSMS), \
             patch.object(gui.messagebox, 'showinfo') as info, \
             patch.object(gui.messagebox, 'showerror') as error:
            dialog._test_send()
            self.assertEqual(events[0], (gui.tk.DISABLED, main))
            wait_for_callbacks(scheduled)
            self.assertNotEqual(network['thread'], main)
            self.assertEqual(network['phone'], '13800000000')
            self.assertEqual(network['button_during'], gui.tk.DISABLED)
            # The messagebox must only run on the UI thread after the scheduled callback.
            info.assert_not_called()
            scheduled.pop(0)()
            self.assertEqual(dialog._test_button.state, gui.tk.NORMAL)
            self.assertEqual(events[-1], (gui.tk.NORMAL, main))
            info.assert_called_once()
            error.assert_not_called()

    def test_sms_exception_is_reported_on_ui_thread_and_button_restored(self):
        dialog, events, scheduled = self.make_dialog(gui.SMSConfigDialog)
        dialog._get_current_config = lambda: {
            'provider': 'aliyun', 'access_key_id': 'id', 'access_key_secret': 'secret',
            'sign_name': '签名', 'template_code': 'TPL',
        }

        class FailingSMS:
            def __init__(self, cfg):
                pass

            def send_test(self, phone):
                raise RuntimeError('network down')

        with patch.object(gui.simpledialog, 'askstring', return_value='13800000000'), \
             patch('apps.desktop.bidmonitor_desktop.notifier.sms.SMSNotifier', FailingSMS), \
             patch.object(gui.messagebox, 'showinfo') as info, \
             patch.object(gui.messagebox, 'showerror') as error:
            dialog._test_send()
            wait_for_callbacks(scheduled)
            error.assert_not_called()
            scheduled.pop(0)()
            self.assertEqual(dialog._test_button.state, gui.tk.NORMAL)
            self.assertEqual(events[-1][0], gui.tk.NORMAL)
            info.assert_not_called()
            error.assert_called_once()
            self.assertIn('network down', str(error.call_args))

    def test_voice_test_call_uses_background_thread(self):
        dialog, events, scheduled = self.make_dialog(gui.VoiceConfigDialog)
        for name in ('akid_var', 'aksecret_var', 'show_number_var', 'tts_code_var'):
            setattr(dialog, name, SimpleNamespace(get=lambda: 'value'))
        network = {}

        class FakeVoice:
            def __init__(self, cfg):
                self.cfg = cfg

            def send_test(self, phone):
                network['thread'] = threading.get_ident()
                network['button_during'] = dialog._test_button.state
                return True

        main = threading.get_ident()
        with patch.object(gui.simpledialog, 'askstring', return_value='13800000000'), \
             patch('apps.desktop.bidmonitor_desktop.gui.VoiceNotifier', FakeVoice), \
             patch.object(gui.messagebox, 'showinfo') as info, \
             patch.object(gui.messagebox, 'showerror') as error:
            dialog._test_call()
            wait_for_callbacks(scheduled)
            self.assertNotEqual(network['thread'], main)
            self.assertEqual(network['button_during'], gui.tk.DISABLED)
            scheduled.pop(0)()
            self.assertEqual(dialog._test_button.state, gui.tk.NORMAL)
            info.assert_called_once()
            error.assert_not_called()

    def test_wechat_test_send_uses_background_thread(self):
        dialog, events, scheduled = self.make_dialog(gui.WeChatConfigDialog)
        dialog.provider_var = SimpleNamespace(get=lambda: 'pushplus')
        dialog.token_var = SimpleNamespace(get=lambda: 'token')
        dialog.webhook_var = SimpleNamespace(get=lambda: '')
        network = {}

        class FakeWeChat:
            def __init__(self, cfg):
                self.cfg = cfg

            def send_test(self):
                network['thread'] = threading.get_ident()
                return True

        main = threading.get_ident()
        with patch('apps.desktop.bidmonitor_desktop.gui.WeChatNotifier', FakeWeChat), \
             patch.object(gui.messagebox, 'showinfo') as info, \
             patch.object(gui.messagebox, 'showerror') as error:
            dialog._test_send()
            wait_for_callbacks(scheduled)
            self.assertNotEqual(network['thread'], main)
            info.assert_not_called()
            scheduled.pop(0)()
            self.assertEqual(dialog._test_button.state, gui.tk.NORMAL)
            info.assert_called_once()
            error.assert_not_called()

    def test_email_test_uses_background_thread(self):
        dialog, events, scheduled = self.make_dialog(gui.EmailConfigDialog)
        dialog.email_configs = [{'receiver': 'team@example.com'}]
        dialog.email_listbox = SimpleNamespace(curselection=lambda: (0,))
        network = {}

        class FakeEmail:
            def __init__(self, cfg):
                self.cfg = cfg

            def send(self, bids):
                network['thread'] = threading.get_ident()
                return True

        main = threading.get_ident()
        with patch('apps.desktop.bidmonitor_desktop.notifier.email.EmailNotifier', FakeEmail), \
             patch.object(gui.messagebox, 'showinfo') as info, \
             patch.object(gui.messagebox, 'showerror') as error:
            dialog._test()
            wait_for_callbacks(scheduled)
            self.assertNotEqual(network['thread'], main)
            info.assert_not_called()
            scheduled.pop(0)()
            self.assertEqual(dialog._test_button.state, gui.tk.NORMAL)
            info.assert_called_once()
            error.assert_not_called()


class DesktopMigrationStaticTests(unittest.TestCase):
    def test_gui_shows_migration_banner_and_disables_collection_buttons(self):
        source = Path(gui.__file__).read_text(encoding='utf-8') if gui else \
            (Path(__file__).resolve().parents[1] / 'apps/desktop/bidmonitor_desktop/gui.py').read_text(encoding='utf-8')
        self.assertIn('self.migration_banner', source)
        self.assertIn('deprecation.MESSAGE', source)
        self.assertIn('采集已迁移至工作台', source)
        self.assertIn('state=tk.DISABLED if retired else tk.NORMAL', source)
        self.assertIn('📚 历史查询 · 规则预览 · 来源配置导出', source)
        self.assertNotIn('实时监控 · 智能筛选', source)
        self.assertNotIn('IMPORT_HINT', source)
        self.assertNotIn('请在程序目录下创建 README.md', source)
        self.assertNotIn('README.md) 不存在', source)
        self.assertIn('_MEIPASS', source)
        self.assertIn('deprecation.help_path', source)
        self.assertIn('deprecation.merge_sms_config', source)
        self.assertIn('deprecation.merge_voice_config', source)

    def test_pyinstaller_spec_bundles_help_document_as_data(self):
        root = Path(__file__).resolve().parents[1]
        spec = (root / 'packaging/BidMonitorDesktop.spec').read_text(encoding='utf-8')
        self.assertIn('README.md', spec)
        self.assertIn('datas =', spec)
        self.assertIn('datas=datas,', spec)


if __name__ == '__main__':
    unittest.main()
