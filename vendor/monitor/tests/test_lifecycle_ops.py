"""Lifecycle operations that older releases lacked: rollback and attachment cleanup."""
import os
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

from apps.workbench.bidmonitor_workbench import manage
from apps.workbench.bidmonitor_workbench.collectors import browser
from apps.workbench.bidmonitor_workbench.manage import clean_attachments
from apps.workbench.bidmonitor_workbench.storage import details as store_details
from apps.workbench.bidmonitor_workbench.storage.channels import (
    channel_history, create_channel, get_channel, publish_channel, rollback_channel)
from apps.workbench.bidmonitor_workbench.storage.workbench import WorkbenchStore

NOTICE = {'title': '实验室设备采购公告', 'url': 'https://example.com/notice/1.html',
          'published_at': '2026-12-01', 'source': '示例采购网'}


class StealthSwitchTests(unittest.TestCase):
    def test_default_is_on_and_only_zero_disables(self):
        self.assertTrue(browser.stealth_enabled({}))
        self.assertTrue(browser.stealth_enabled({'BIDMONITOR_STEALTH': '1'}))
        self.assertFalse(browser.stealth_enabled({'BIDMONITOR_STEALTH': '0'}))

    def _fake_selenium(self, captured):
        class FakeOptions:
            def __init__(self):
                self.arguments = []
                self.experimental = {}

            def add_argument(self, value):
                self.arguments.append(value)

            def add_experimental_option(self, key, value):
                self.experimental[key] = value

        class FakeDriver:
            def __init__(self, **kwargs):
                captured['options'] = kwargs['options']

            def execute_script(self, script):
                captured.setdefault('scripts', []).append(script)
                return 'HeadlessChrome/120'

            def execute_cdp_cmd(self, command, payload):
                captured.setdefault('cdp', []).append(command)

            def set_page_load_timeout(self, timeout):
                pass

            def quit(self):
                pass

        return FakeOptions, FakeDriver

    def test_driver_skips_masking_when_the_switch_is_off(self):
        from types import SimpleNamespace
        captured = {}
        FakeOptions, FakeDriver = self._fake_selenium(captured)
        with patch.object(browser, 'Options', FakeOptions, create=True), \
             patch.object(browser, 'webdriver', SimpleNamespace(Chrome=FakeDriver), create=True), \
             patch.object(browser, 'WebDriverException', RuntimeError, create=True), \
             patch.dict(browser.os.environ, {'BIDMONITOR_STEALTH': '0'}):
            driver = browser._create_driver(10)
        self.assertIsInstance(driver, FakeDriver)
        self.assertIn('--user-agent=' + browser.HONEST_UA, captured['options'].arguments)
        self.assertNotIn('cdp', captured, '关闭伪装后不得覆盖 UA/webdriver 标记')

    def test_driver_masks_by_default(self):
        from types import SimpleNamespace
        captured = {}
        FakeOptions, FakeDriver = self._fake_selenium(captured)
        environ = {key: value for key, value in browser.os.environ.items() if key != 'BIDMONITOR_STEALTH'}
        with patch.object(browser, 'Options', FakeOptions, create=True), \
             patch.object(browser, 'webdriver', SimpleNamespace(Chrome=FakeDriver), create=True), \
             patch.object(browser, 'WebDriverException', RuntimeError, create=True), \
             patch.dict(browser.os.environ, environ, clear=True):
            browser._create_driver(10)
        self.assertIn('Network.setUserAgentOverride', captured['cdp'])
        self.assertIn('Page.addScriptToEvaluateOnNewDocument', captured['cdp'])


class RollbackTests(unittest.TestCase):
    def test_rollback_restores_the_previous_revision_as_a_draft(self):
        with tempfile.TemporaryDirectory() as folder:
            store = WorkbenchStore(Path(folder) / 'bids.db')
            with store.connection() as db:
                db.execute("INSERT INTO workbench_sources(id) VALUES('s1')")
            channel = create_channel(store, 's1', 'https://example.com/list/', '工程采购',
                                     {'pagination': {'mode': 'head_only'}, 'list': {'row': 'ul > li'}})
            publish_channel(store, channel['id'])
            first = get_channel(store, channel['id'])
            self.assertEqual(first['version'], 2)
            self.assertEqual(channel_history(store, channel['id'])[0]['version'], 2)
            restored = rollback_channel(store, channel['id'])
            self.assertEqual(restored['status'], 'draft')
            self.assertEqual(restored['config']['list']['row'], 'ul > li')
            self.assertEqual(restored['version'], 3)
            history = channel_history(store, channel['id'])
            self.assertEqual(history[0]['status'], 'rolled_back')
            self.assertIn('回滚', history[0]['note'])
            self.assertIn(1, [row['version'] for row in history])

    def test_rollback_without_history_is_rejected(self):
        with tempfile.TemporaryDirectory() as folder:
            store = WorkbenchStore(Path(folder) / 'bids.db')
            with store.connection() as db:
                db.execute("INSERT INTO workbench_sources(id) VALUES('s1')")
            channel = create_channel(store, 's1', 'https://example.com/list/', '工程采购', {})
            with self.assertRaises(ValueError):
                rollback_channel(store, channel['id'])


class AttachmentCleanupTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.home = Path(self.tmp.name) / 'home'
        self.data = self.home / 'data'
        self.data.mkdir(parents=True)
        self.db = self.data / 'bids.db'
        self.store = WorkbenchStore(self.db)
        self.key, _ = self.store.upsert_project(NOTICE)
        self.root = store_details.attachments_root(self.store)
        self.assertEqual(self.root, (self.home / 'attachments').resolve())

    def tearDown(self):
        self.tmp.cleanup()

    def write(self, relative, content=b'%PDF-1.4 file', age_hours=0):
        path = self.root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
        if age_hours:
            stamp = time.time() - age_hours * 3600
            os.utime(path, (stamp, stamp))
        return path

    def test_orphans_are_removed_and_referenced_files_kept(self):
        kept = self.write('ab/kept.pdf', b'%PDF-1.4 keep', age_hours=48)
        orphan = self.write('cd/orphan.pdf', b'%PDF-1.4 orphan', age_hours=48)
        attachment = store_details.add_attachments(
            self.store, self.key, [{'name': 'a.pdf', 'url': 'https://example.com/a.pdf'}])[0]
        store_details.mark_attachment(self.store, attachment, 'done', path=str(kept),
                                      sha256='a' * 64, size=12)
        preview = clean_attachments(self.db, 30, dry_run=True)
        self.assertEqual(preview['orphans'], 1)
        self.assertTrue(orphan.exists(), 'dry-run 不得删除文件')
        report = clean_attachments(self.db, 30)
        self.assertEqual(report['orphans'], 1)
        self.assertEqual(report['deleted'], 1)
        self.assertFalse(orphan.exists())
        self.assertTrue(kept.exists(), '被引用文件必须保留')
        self.assertEqual(report['referenced'], 1)

    def test_recent_unreferenced_files_are_protected_by_grace_window(self):
        recent = self.write('cd/recent.pdf', age_hours=0)
        preview = clean_attachments(self.db, 30, dry_run=True)
        self.assertEqual((preview['orphans'], preview['recent_unreferenced_kept']), (0, 1))
        report = clean_attachments(self.db, 30)
        self.assertEqual(report['deleted'], 0)
        self.assertTrue(recent.exists(), '一小时宽限期内的新文件不得被清理')
        # Once the mtime is older than the grace window the orphan is removable.
        stamp = time.time() - 2 * 3600
        os.utime(recent, (stamp, stamp))
        report = clean_attachments(self.db, 30)
        self.assertEqual((report['orphans'], report['deleted']), (1, 1))
        self.assertFalse(recent.exists())

    def test_expired_parts_are_removed_but_recent_parts_are_kept(self):
        old_part = self.write('.incoming/old.pdf.part', b'%PDF- partial', age_hours=25)
        new_part = self.write('.incoming/new.pdf.part', b'%PDF- partial', age_hours=1)
        preview = clean_attachments(self.db, 30, dry_run=True)
        self.assertEqual(preview['stale_parts'], 1)
        self.assertTrue(old_part.exists() and new_part.exists())
        report = clean_attachments(self.db, 30)
        self.assertEqual(report['deleted_parts'], 1)
        self.assertFalse(old_part.exists())
        self.assertTrue(new_part.exists(), '未超过 24 小时的 .part 不得删除')

    def test_reference_appearing_after_scan_prevents_deletion(self):
        orphan = self.write('cd/late.pdf', b'%PDF-1.4 late', age_hours=48)
        real = manage._attachment_references
        calls = {'count': 0}

        def racing_references(store, root):
            calls['count'] += 1
            if calls['count'] == 2:
                attachment = store_details.add_attachments(
                    store, self.key, [{'name': 'late.pdf', 'url': 'https://example.com/late.pdf'}])[0]
                store_details.mark_attachment(store, attachment, 'done', path=str(orphan),
                                              sha256='b' * 64, size=orphan.stat().st_size)
            return real(store, root)

        with patch.object(manage, '_attachment_references', side_effect=racing_references):
            report = clean_attachments(self.db, 30)
        self.assertGreaterEqual(calls['count'], 2)
        self.assertEqual(report['deleted'], 0)
        self.assertTrue(orphan.exists(), '二次确认发现新引用后不得删除')

    def test_stale_attachment_rows_are_removed_only_after_retention(self):
        attachment = store_details.add_attachments(
            self.store, self.key, [{'name': 'old.pdf', 'url': 'https://example.com/old.pdf'}])[0]
        store_details.fail_attachment(self.store, attachment, error='bad', retryable=False)
        preview = clean_attachments(self.db, 30, dry_run=True)
        self.assertEqual(preview['stale_rows'], 0)
        old_stamp = (store_details._as_datetime() - __import__('datetime').timedelta(days=40)).isoformat(
            timespec='seconds')
        with self.store.connection() as db:
            db.execute('UPDATE project_attachments SET fetched_at=? WHERE id=?', (old_stamp, attachment))
        report = clean_attachments(self.db, 30)
        self.assertEqual((report['stale_rows'], report['deleted_rows']), (1, 1))
        self.assertEqual(store_details.list_attachments(self.store, self.key), [])


if __name__ == '__main__':
    unittest.main()
