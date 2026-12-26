"""Wave 0/1 backend regressions: scheduling control plane, alerts, backups and restore."""
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from contextlib import closing, contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from apps.workbench.bidmonitor_workbench import collection_ops
from apps.workbench.bidmonitor_workbench.alerts import AlertService
from apps.workbench.bidmonitor_workbench.api import create_app
from apps.workbench.bidmonitor_workbench.collectors.collection import CollectionService
from apps.workbench.bidmonitor_workbench.collectors.feeds import FeedUnavailable
from apps.workbench.bidmonitor_workbench.manage import backup, restore
from apps.workbench.bidmonitor_workbench.security import SecurityStore
from apps.workbench.bidmonitor_workbench.storage.channels import (
    create_channel, publish_channel, record_channel_run,
)
from apps.workbench.bidmonitor_workbench.storage.workbench import ConflictError, WorkbenchStore

SOURCES = [
    dict(id='direct-trade-52', name='贵州公共资源交易', province='贵州', kind='公共资源',
         adapter='province_guizhou', url='https://ggzy.guizhou.gov.cn/', channel='省站直采'),
    dict(id='direct-gov-52', name='贵州政府采购网', province='贵州', kind='政府采购',
         adapter='province_zcy', url='http://www.ccgp-guizhou.gov.cn/', channel='省站直采'),
]
PROFILE_ENV = {'BIDMONITOR_GUIZHOU_OPS': '1', 'BIDMONITOR_EGRESS_MODE': 'direct'}


class Provider:
    def __init__(self):
        self.sent = []

    def ready(self, channel):
        return True

    def analyze(self, **values):
        return True, 'ok'

    def deliver(self, **values):
        self.sent.append(values)


class TempCase(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.db = self.root / 'bids.db'
        self.store = WorkbenchStore(self.db)


class ApiOpsRunTests(TempCase):
    def test_guizhou_ops_run_succeeds_when_retry_at_is_null(self):
        with patch('apps.workbench.bidmonitor_workbench.collectors.collection.catalogue', return_value=SOURCES), \
                patch.dict(os.environ, {'BIDMONITOR_GUIZHOU_OPS': '0'}):
            app = create_app(self.db, security=False)
            with TestClient(app) as client:
                with self.store.connection() as db:
                    row = db.execute("SELECT retry_at FROM workbench_sources WHERE id='direct-gov-52'").fetchone()
                    self.assertIsNone(row['retry_at'])
                calls = []
                app.state.collector.start = lambda **kwargs: calls.append(kwargs) or {'running': True}
                response = client.post('/api/collection/ops/guizhou/run', json={'source_ids': ['direct-gov-52']})
                self.assertEqual(response.status_code, 200, response.text)
                self.assertEqual(calls[-1]['source_ids'], ['direct-gov-52'])
                self.assertFalse(calls[-1]['automatic'])


class ScheduleControlPlaneTests(TempCase):
    def test_legacy_schedule_toggle_maps_to_profile_enabled(self):
        service = CollectionService(self.store, sources=SOURCES)
        with patch.dict(os.environ, PROFILE_ENV):
            self.assertTrue(service.automatic_enabled())
            saved = service.configure(False, 60, 3)
            self.assertFalse(saved['enabled'])
            self.assertEqual(saved['managed_by'], 'profile')
            self.assertFalse(collection_ops.get_profile(self.store)['enabled'])
            self.assertFalse(service.automatic_enabled())
            saved = service.configure(True, 60, 3)
            self.assertTrue(saved['enabled'])
            self.assertTrue(collection_ops.get_profile(self.store)['enabled'])
            self.assertTrue(service.automatic_enabled())

    def test_schedule_api_maps_to_profile_and_reports_managed_by(self):
        with patch('apps.workbench.bidmonitor_workbench.collectors.collection.catalogue', return_value=SOURCES), \
                patch.dict(os.environ, PROFILE_ENV):
            app = create_app(self.db, security=False)
            with TestClient(app) as client:
                body = {'enabled': False, 'continuous': False, 'interval_minutes': 60, 'pages_per_source': 3}
                saved = client.put('/api/schedule', json=body)
                self.assertEqual(saved.status_code, 200, saved.text)
                self.assertFalse(saved.json()['enabled'])
                self.assertEqual(saved.json()['managed_by'], 'profile')
                current = client.get('/api/schedule').json()
                self.assertFalse(current['enabled'])
                self.assertEqual(current['managed_by'], 'profile')
                self.assertFalse(collection_ops.get_profile(self.store)['enabled'])
                # Profile toggle is immediately visible through the legacy endpoint.
                collection_ops.update_profile(self.store, {'enabled': True})
                self.assertTrue(client.get('/api/schedule').json()['enabled'])


class ProfileSchedulingTests(TempCase):
    def test_strict_auto_runs_profile_sources_with_profile_pages(self):
        pages = []

        def runner(source, stop, page_count):
            pages.append((source['id'], page_count))
            return dict(rows=[], warnings=[], empty_ok=True, message='空窗口')

        with patch.dict(os.environ, PROFILE_ENV | {'BIDMONITOR_STRICT_AUTO': '1'}):
            service = CollectionService(self.store, runner=runner, sources=SOURCES)
            service.start(automatic=True, source_ids=['direct-gov-52'])
            service.worker.join(15)
        # strict auto did not silently drop the profile primary, and a scheduler
        # single-due run keeps the profile page count (2), not the manual default 3.
        self.assertEqual(pages, [('direct-gov-52', 2)])

    def test_verified_channel_does_not_impose_60_minute_gate_in_profile_mode(self):
        with patch.dict(os.environ, PROFILE_ENV):
            CollectionService(self.store, sources=SOURCES)
            channel = create_channel(self.store, 'direct-gov-52', 'http://www.ccgp-guizhou.gov.cn/list',
                                     '政府采购栏目', {})
            publish_channel(self.store, channel['id'])
            future = (datetime.now(timezone.utc) + timedelta(minutes=55)).isoformat(timespec='seconds')
            with self.store.connection() as db:
                db.execute('''INSERT INTO channel_health(channel_id,next_run_at,last_run_at)
                              VALUES(?,?,?)''', (channel['id'], future, datetime.now(timezone.utc).isoformat()))
            ran = []

            def runner(source, stop, page_count):
                ran.append(source['id'])
                return dict(rows=[], warnings=[], empty_ok=True, message='空窗口')

            service = CollectionService(self.store, runner=runner, sources=SOURCES)
            service.start(automatic=True, source_ids=['direct-gov-52'])
            service.worker.join(15)
            self.assertEqual(ran, ['direct-gov-52'])
            with self.store.connection() as db:
                next_run = db.execute('SELECT next_run_at FROM channel_health WHERE channel_id=?',
                                      (channel['id'],)).fetchone()['next_run_at']
            due = datetime.fromisoformat(next_run)
            delta = (due - datetime.now(timezone.utc)).total_seconds()
            self.assertLess(delta, 16 * 60)
            self.assertGreater(delta, 0)

    def test_record_channel_run_force_interval_overrides_channel_schedule(self):
        CollectionService(self.store, sources=SOURCES)
        channel = create_channel(self.store, 'direct-gov-52', 'http://www.ccgp-guizhou.gov.cn/list',
                                 '政府采购栏目', {'schedule': {'interval_minutes': 60}})
        result = record_channel_run(self.store, channel, rows=10, dated=10, force_interval_minutes=15)
        next_run = datetime.fromisoformat(result['next_run_at'])
        delta = (next_run - datetime.now(timezone.utc)).total_seconds()
        self.assertLess(delta, 16 * 60)
        self.assertGreater(delta, 10 * 60)


class PrimarySourceCooldownTests(TempCase):
    def test_primary_429_keeps_enabled_without_region_env(self):
        source = dict(SOURCES[0])

        def blocked(*args, **kwargs):
            raise FeedUnavailable('来源限制访问（HTTP 429）', 'blocked', 3600)

        env = {'BIDMONITOR_COLLECT_REGION': '', 'BIDMONITOR_GUIZHOU_OPS': '0', 'BIDMONITOR_EGRESS_MODE': 'direct'}
        with patch.dict(os.environ, env):
            service = CollectionService(self.store, runner=blocked, sources=[source])
            service._one(service.sources()[0], 1)
        with self.store.connection() as db:
            row = db.execute("SELECT enabled,status,retry_at FROM workbench_sources WHERE id='direct-trade-52'").fetchone()
        self.assertEqual(row['enabled'], 1)
        self.assertEqual(row['status'], 'blocked')
        self.assertTrue(row['retry_at'])


class ReadOnlyProfileTests(TempCase):
    def test_read_only_get_profile_and_overview_do_not_write(self):
        service = CollectionService(self.store, sources=SOURCES)
        with self.store.connection() as db:
            db.execute('DELETE FROM collection_profiles')
        read_only = WorkbenchStore(self.db, read_only=True)
        profile = collection_ops.get_profile(read_only)
        self.assertEqual(profile['profile_id'], 'guizhou')
        data = collection_ops.overview(read_only, service)
        self.assertEqual(data['profile']['profile_id'], 'guizhou')
        with self.store.connection() as db:
            remaining = db.execute('SELECT count(*) FROM collection_profiles').fetchone()[0]
        self.assertEqual(remaining, 0)


class PartialAlertTests(TempCase):
    def test_partial_keeps_and_raises_source_failing_then_success_resolves(self):
        CollectionService(self.store, sources=SOURCES)
        now = datetime.now(timezone.utc)
        with self.store.connection() as db:
            collection_ops.evaluate_source(db, source_id='direct-gov-52', status='success', now=now)
            db.execute("UPDATE workbench_sources SET failures=5 WHERE id='direct-gov-52'")
            collection_ops.evaluate_source(db, source_id='direct-gov-52', status='partial',
                                           message='部分失败', now=now + timedelta(minutes=1))
        alerts = collection_ops.list_alerts(self.store, state='open')
        failing = [a for a in alerts if a['kind'] == 'source_failing']
        self.assertEqual(len(failing), 1)
        self.assertEqual(failing[0]['level'], 'critical')
        with self.store.connection() as db:
            db.execute("UPDATE workbench_sources SET failures=1 WHERE id='direct-gov-52'")
            collection_ops.evaluate_source(db, source_id='direct-gov-52', status='partial', now=now + timedelta(minutes=2))
        self.assertEqual(len([a for a in collection_ops.list_alerts(self.store, state='open')
                              if a['kind'] == 'source_failing']), 1)
        with self.store.connection() as db:
            collection_ops.evaluate_source(db, source_id='direct-gov-52', status='success', now=now + timedelta(minutes=3))
        self.assertFalse([a for a in collection_ops.list_alerts(self.store, state='open')
                          if a['kind'] == 'source_failing'])


class ManualCooldownTests(TempCase):
    def test_manual_bulk_honours_non_429_cooldown_and_single_errors(self):
        sources = SOURCES + [dict(id='site-other', name='其他来源', province='全国', kind='公共资源',
                                  adapter='generic', url='https://other.example/list/', channel='行业')]
        ran = []

        def runner(source, stop, page_count):
            ran.append(source['id'])
            return dict(rows=[], warnings=[], empty_ok=True, message='空窗口')

        with patch.dict(os.environ, {'BIDMONITOR_GUIZHOU_OPS': '0'}):
            service = CollectionService(self.store, runner=runner, sources=sources)
            retry = (datetime.now(timezone.utc) + timedelta(minutes=30)).isoformat(timespec='seconds')
            with self.store.connection() as db:
                db.execute("UPDATE workbench_sources SET enabled=1,retry_at=?,last_error='HTTP 403 禁止访问' WHERE id='direct-gov-52'",
                           (retry,))
            service.start()
            service.worker.join(15)
            self.assertNotIn('direct-gov-52', ran)
            self.assertIn('direct-trade-52', ran)
            with self.assertRaises(ConflictError):
                service.start('direct-gov-52')
            self.assertEqual(collection_ops.clear_cooldown(self.store, 'direct-gov-52'), True)


class BackupSelectionTests(TempCase):
    def test_env_component_missing_fails_closed(self):
        SecurityStore(self.root / 'security.db')
        env = {'BIDMONITOR_CUSTOMER_ACCESS_DB': str(self.root / 'missing-customer.db'),
               'BIDMONITOR_PRIORITY_DB': ''}
        with patch.dict(os.environ, env):
            with self.assertRaisesRegex(ValueError, '缺少 customer access'):
                backup(self.root / 'backups', {'bids.db': self.db, 'security.db': self.root / 'security.db'})
        env = {'BIDMONITOR_CUSTOMER_ACCESS_DB': '', 'BIDMONITOR_PRIORITY_DB': str(self.root / 'missing-priority.db')}
        with patch.dict(os.environ, env):
            with self.assertRaisesRegex(ValueError, '缺少 priority'):
                backup(self.root / 'backups', {'bids.db': self.db, 'security.db': self.root / 'security.db'})

    def test_backup_scan_runs_outside_transaction_and_is_cached(self):
        CollectionService(self.store, sources=SOURCES)
        events = []
        real_connection = self.store.connection

        @contextmanager
        def tracked():
            events.append('txn')
            with real_connection() as db:
                yield db

        def fake_recent(root, now):
            events.append('scan')
            return True

        self.store.connection = tracked
        collection_ops._backup_cache.clear()
        profile = collection_ops.get_profile(self.store)
        events.clear()
        env = {'BIDMONITOR_BACKUP_ROOT': str(self.root / 'backups'), 'BIDMONITOR_BACKUP_CHECK_SECONDS': '600'}
        with patch.dict(os.environ, env), \
                patch('apps.workbench.bidmonitor_workbench.ops.recent_backup', side_effect=fake_recent):
            # First call scans before the write transaction; second hits the healthy cache.
            collection_ops.evaluate_periodic(self.store, profile, [])
            collection_ops.evaluate_periodic(self.store, profile, [])
        self.assertEqual(events.count('scan'), 1)
        self.assertEqual(events[0], 'scan')
        self.assertIn('txn', events)


class CollectionOpsCliTests(TempCase):
    def test_report_and_prune_cli_still_work(self):
        CollectionService(self.store, sources=SOURCES)
        repo = Path(__file__).resolve().parents[1]
        for command in ('collection-ops-report', 'collection-ops-prune'):
            result = subprocess.run(
                [sys.executable, '-m', 'apps.workbench.bidmonitor_workbench.manage', command,
                 '--database', str(self.db)],
                cwd=repo, capture_output=True, text=True, timeout=120,
                env={**os.environ, 'BIDMONITOR_GUIZHOU_OPS': '0', 'BIDMONITOR_COLLECT_REGION': ''})
            self.assertEqual(result.returncode, 0, result.stderr[-500:])
            self.assertIn('profile', result.stdout) if command.endswith('report') else self.assertIn('run_stats', result.stdout)


def _v3_layout(root):
    data = root / 'source'
    data.mkdir(parents=True)
    WorkbenchStore(data / 'bids.db')
    SecurityStore(data / 'security.db')
    customer = root / 'customer_access.db'
    with closing(sqlite3.connect(customer)) as db, db:
        db.execute('CREATE TABLE customers(id TEXT)')
    priority = root / 'priority'
    priority.mkdir()
    with closing(sqlite3.connect(priority / 'pilot.db')) as db, db:
        db.execute('CREATE TABLE observations(project TEXT)')
    attachments = root / 'attachments'
    (attachments / 'ab').mkdir(parents=True)
    (attachments / 'ab' / 'abc.pdf').write_bytes(b'%PDF-1.7 body')
    snapshot = backup(root / 'backups', {'bids.db': data / 'bids.db', 'security.db': data / 'security.db'},
                      customer_access_db=customer, priority_db=priority / 'pilot.db',
                      attachments_root=attachments)
    return snapshot


class RestoreAtomicityTests(unittest.TestCase):
    def test_restore_move_failure_rolls_back_and_can_be_retried(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            root = Path(folder)
            snapshot = _v3_layout(root)
            external = root / 'external'
            target = root / 'restored'
            real_move = shutil.move

            def flaky_move(src, dst, *args, **kwargs):
                if 'priority_pilot' in str(dst) and '.restore-stage-' not in str(dst):
                    raise OSError('injected disk full while publishing components')
                return real_move(src, dst, *args, **kwargs)

            with patch('apps.workbench.bidmonitor_workbench.manage.shutil.move', side_effect=flaky_move):
                with self.assertRaises(OSError):
                    restore(snapshot, target, components_root=external)
            self.assertFalse(target.exists())
            self.assertFalse((external / 'customer_access.db').exists())
            self.assertFalse((external / 'priority_pilot').exists())
            self.assertEqual(list(external.glob('.restore-stage-*')), [])
            # The failed restore left nothing occupied, so the same destination can be retried.
            restored = restore(snapshot, target, components_root=external)
            self.assertTrue((restored / 'data' / 'bids.db').is_file())
            self.assertTrue((external / 'customer_access.db').is_file())
            self.assertTrue((external / 'priority_pilot' / 'pilot.db').is_file())
            self.assertEqual(list(root.glob('.restore-*')), [])


class AlertContactEditTests(TempCase):
    def test_name_only_edit_keeps_cursor_and_pending(self):
        writer = {
            'title': '设备采购公告', 'source': '采购交易网站',
            'url': 'https://origin.example.org/1', 'content': '',
        }
        library = WorkbenchStore(self.db, read_only=True)
        provider = Provider()
        service = AlertService(library, self.root / 'alerts.db', provider)
        self.addCleanup(service.stop)
        contact = service.save_contact(None, dict(name='值班组', enabled=True, include_words=['设备'],
                                                   exclude_words=[], ai_prompt='', channels={'email': 'a@example.org'}))
        self.store.upsert_project(writer)
        self.assertTrue(service._scan())
        with closing(sqlite3.connect(self.root / 'alerts.db')) as db:
            cursor = db.execute('SELECT cursor FROM alert_contacts WHERE id=?', (contact['id'],)).fetchone()[0]
            pending = db.execute("SELECT count(*) FROM alert_events WHERE status='pending'").fetchone()[0]
        self.assertGreater(pending, 0)

        def save(**changes):
            values = dict(name=contact['name'], enabled=True, include_words=['设备'], exclude_words=[],
                          ai_prompt='', channels={'email': 'a@example.org'})
            current = next(c for c in service.list_contacts() if c['id'] == contact['id'])
            return service.save_contact(contact['id'], values | {'revision': current['revision']} | changes)

        save(name='新值班组')
        with closing(sqlite3.connect(self.root / 'alerts.db')) as db:
            self.assertEqual(db.execute('SELECT cursor FROM alert_contacts WHERE id=?', (contact['id'],)).fetchone()[0], cursor)
            self.assertEqual(db.execute("SELECT count(*) FROM alert_events WHERE status='pending'").fetchone()[0], pending)
        # Channel-only change cancels that channel's pending events but keeps the cursor.
        save(channels={'wechat': 'operator2'})
        with closing(sqlite3.connect(self.root / 'alerts.db')) as db:
            self.assertEqual(db.execute('SELECT cursor FROM alert_contacts WHERE id=?', (contact['id'],)).fetchone()[0], cursor)
            self.assertEqual(db.execute("SELECT count(*) FROM alert_events WHERE status='pending'").fetchone()[0], 0)
        # Rule change rewinds the cursor to the tail.
        save(include_words=['其他词'])
        with self.store.connection() as db:
            tail = db.execute('SELECT COALESCE(MAX(rowid),0) FROM projects').fetchone()[0]
        with closing(sqlite3.connect(self.root / 'alerts.db')) as db:
            self.assertEqual(db.execute('SELECT cursor FROM alert_contacts WHERE id=?', (contact['id'],)).fetchone()[0], tail)


if __name__ == '__main__':
    unittest.main()
