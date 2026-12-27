"""Guizhou collection profile, metrics, cooldown and ops panel tests (offline)."""
import os
import json
import threading
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from apps.workbench.bidmonitor_workbench import collection_ops
from apps.workbench.bidmonitor_workbench.api import create_app
from apps.workbench.bidmonitor_workbench.collectors.collection import CollectionService
from apps.workbench.bidmonitor_workbench.security import SecurityStore
from apps.workbench.bidmonitor_workbench.storage.workbench import WorkbenchStore

PASSWORD = 'test-Only-long-password-42'
SOURCES = [
    dict(id='direct-trade-52', name='贵州公共资源交易', province='贵州', kind='公共资源',
         adapter='province_guizhou', url='https://ggzy.guizhou.gov.cn/', channel='省站直采'),
    dict(id='direct-gov-52', name='贵州政府采购网', province='贵州', kind='政府采购',
         adapter='province_zcy', url='http://www.ccgp-guizhou.gov.cn/', channel='省站直采'),
]


class ProfileAndDueTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(self.temp.cleanup)
        self.store = WorkbenchStore(Path(self.temp.name) / 'bids.db')

    def test_default_profile_intervals_and_pages(self):
        profile = collection_ops.get_profile(self.store)
        self.assertEqual(profile['sources']['direct-trade-52']['interval_minutes'], 10)
        self.assertEqual(profile['sources']['direct-trade-52']['pages'], 3)
        self.assertEqual(profile['sources']['direct-gov-52']['interval_minutes'], 15)
        self.assertEqual(profile['sources']['direct-gov-52']['pages'], 2)
        self.assertTrue(profile['enabled'])

    def test_due_uses_per_source_interval_cooldown_and_disabled(self):
        now = datetime(2026, 12, 24, 12, 0, tzinfo=timezone.utc)
        profile = collection_ops.get_profile(self.store)
        rows = [
            {'id': 'direct-trade-52', 'enabled': 1, 'status': 'success',
             'last_attempt': (now - timedelta(minutes=11)).isoformat(), 'retry_at': ''},
            {'id': 'direct-gov-52', 'enabled': 1, 'status': 'success',
             'last_attempt': (now - timedelta(minutes=14)).isoformat(), 'retry_at': ''},
        ]
        self.assertEqual(collection_ops.due_source_ids(rows, profile, now), ['direct-trade-52'])
        rows[1]['last_attempt'] = (now - timedelta(minutes=16)).isoformat()
        self.assertEqual(set(collection_ops.due_source_ids(rows, profile, now)), {'direct-trade-52', 'direct-gov-52'})
        rows[0]['retry_at'] = (now + timedelta(minutes=30)).isoformat()
        self.assertEqual(collection_ops.due_source_ids(rows, profile, now), ['direct-gov-52'])
        rows[1]['enabled'] = 0
        self.assertEqual(collection_ops.due_source_ids(rows, profile, now), [])
        rows[1]['enabled'] = 1
        rows[1]['status'] = 'needs_adapter'
        self.assertEqual(collection_ops.due_source_ids(rows, profile, now), [])

    def test_profile_update_validation(self):
        updated = collection_ops.update_profile(self.store, {'enabled': False,
                                                              'sources': {'direct-gov-52': {'interval_minutes': 20, 'pages': 2}}})
        self.assertFalse(updated['enabled'])
        self.assertEqual(updated['sources']['direct-gov-52']['interval_minutes'], 20)
        with self.assertRaises(ValueError):
            collection_ops.update_profile(self.store, {'sources': {'direct-gov-52': {'interval_minutes': 0}}})


class MetricsAndAlertTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(self.temp.cleanup)
        self.store = WorkbenchStore(Path(self.temp.name) / 'bids.db')
        service = CollectionService(self.store, sources=SOURCES)
        self.source = next(s for s in service.sources() if s['id'] == 'direct-gov-52')

    def test_rate_limit_events_create_deduplicated_alert_and_recover(self):
        now = datetime(2026, 12, 24, 12, 0, tzinfo=timezone.utc)
        with self.store.connection() as db:
            for i in range(2):
                stamp = (now + timedelta(minutes=i)).isoformat()
                db.execute("UPDATE workbench_sources SET status='blocked',failures=1,retry_at=?,last_error='来源限制访问（HTTP 429）' WHERE id='direct-gov-52'",
                           ((now + timedelta(hours=1)).isoformat(),))
                collection_ops.record_run(db, run_id=f'r{i}', source_id='direct-gov-52', started_at=stamp,
                                          finished_at=stamp, status='blocked', listed_count=0, new_count=0,
                                          duration_ms=100, http_status=429, rate_limited=True, message='HTTP 429')
                collection_ops.record_rate_limit(db, source_id='direct-gov-52', host='ccgp-guizhou.gov.cn',
                                                 kind='http_429', http_status=429, retry_after_seconds=3600,
                                                 detected_at=stamp, cooldown_until=(now + timedelta(hours=1)).isoformat(),
                                                 message='HTTP 429', run_id=f'r{i}')
                collection_ops.evaluate_source(db, source_id='direct-gov-52', status='blocked',
                                               message='HTTP 429', now=now + timedelta(minutes=i))
        alerts = collection_ops.list_alerts(self.store, state='open')
        self.assertEqual(len(alerts), 1)
        self.assertEqual(alerts[0]['kind'], 'rate_limited')
        self.assertEqual(alerts[0]['level'], 'warning')
        self.assertEqual(alerts[0]['occurrences'], 2)
        with self.store.connection() as db:
            collection_ops.record_rate_limit(db, source_id='direct-gov-52', host='ccgp-guizhou.gov.cn',
                                             kind='http_429', http_status=429, retry_after_seconds=3600,
                                             detected_at=(now + timedelta(minutes=2)).isoformat(),
                                             message='HTTP 429')
            collection_ops.evaluate_source(db, source_id='direct-gov-52', status='blocked', message='HTTP 429',
                                           now=now + timedelta(minutes=2))
        alert = collection_ops.list_alerts(self.store, state='open')[0]
        self.assertEqual(alert['level'], 'critical')
        with self.store.connection() as db:
            collection_ops.evaluate_source(db, source_id='direct-gov-52', status='success', message='ok',
                                           now=now + timedelta(minutes=20))
        self.assertEqual(collection_ops.list_alerts(self.store, state='open'), [])
        self.assertEqual(len(collection_ops.list_rate_limits(self.store, source_id='direct-gov-52', now=now + timedelta(minutes=20), hours=2)), 3)
        self.assertEqual(len(collection_ops.list_runs(self.store, source_id='direct-gov-52', now=now + timedelta(minutes=20))), 2)

    def test_cooldown_grows_with_repeated_429_in_hour(self):
        now = datetime(2026, 12, 24, 12, 0, tzinfo=timezone.utc)
        with self.store.connection() as db:
            collection_ops.record_rate_limit(db, source_id='direct-gov-52', host='h', kind='http_429',
                                             detected_at=(now - timedelta(minutes=5)).isoformat(), message='429')
        self.assertGreaterEqual(collection_ops.cooldown_minutes(self.store, 'direct-gov-52', retry_after=7200, now=now), 120)

    def test_partial_alert_occurrences_increment_once_per_evaluation(self):
        now = datetime(2026, 12, 24, 12, 0, tzinfo=timezone.utc)
        with self.store.connection() as db:
            collection_ops.evaluate_source(db, source_id='direct-gov-52', status='partial',
                                           message='detail failed', retryable=True, now=now)
        alerts = collection_ops.list_alerts(self.store, state='open')
        self.assertEqual(len(alerts), 1)
        self.assertEqual(alerts[0]['occurrences'], 1)
        with self.store.connection() as db:
            collection_ops.evaluate_source(db, source_id='direct-gov-52', status='partial',
                                           message='detail failed again', retryable=True,
                                           now=now + timedelta(minutes=1))
        alerts = collection_ops.list_alerts(self.store, state='open')
        self.assertEqual(len(alerts), 1)
        self.assertEqual(alerts[0]['occurrences'], 2)

    def test_clear_cooldown_and_ack_resolve(self):
        with self.store.connection() as db:
            db.execute("UPDATE workbench_sources SET status='blocked',retry_at=?,enabled=1 WHERE id='direct-gov-52'",
                       ((datetime.now(timezone.utc) + timedelta(hours=1)).isoformat(),))
            collection_ops.evaluate_source(db, source_id='direct-gov-52', status='blocked', message='HTTP 429')
        alert = collection_ops.list_alerts(self.store, state='open')[0]
        collection_ops.ack_alert(self.store, alert['id'], user_id=1)
        self.assertEqual(collection_ops.list_alerts(self.store, state='acked')[0]['id'], alert['id'])
        collection_ops.clear_cooldown(self.store, 'direct-gov-52')
        with self.store.connection() as db:
            row = db.execute("SELECT status,retry_at FROM workbench_sources WHERE id='direct-gov-52'").fetchone()
        self.assertEqual(row['status'], 'pending')
        self.assertIsNone(row['retry_at'])
        self.assertEqual(collection_ops.list_alerts(self.store, state='all')[0]['state'], 'resolved')

    def test_webhook_outbox_rolls_back_with_the_alert_transaction(self):
        with patch.dict(os.environ, {'BIDMONITOR_OPS_ALERT_WEBHOOK': 'http://127.0.0.1:9/never'}), \
                patch.object(collection_ops, '_schedule_webhook_drain', return_value=False):
            with self.assertRaises(RuntimeError):
                with self.store.connection() as db:
                    collection_ops._upsert_alert(db, alert_key='rollback:test', source_id='direct-gov-52',
                                                 level='critical', kind='rate_limited', title='回滚测试')
                    raise RuntimeError('abort transaction')
        self.assertEqual(collection_ops.list_webhook_outbox(self.store), [])
        self.assertEqual(collection_ops.list_alerts(self.store, state='all'), [])

    def test_webhook_outbox_retries_with_clock_backoff_then_marks_sent(self):
        now = datetime(2026, 12, 24, 12, 0, tzinfo=timezone.utc)
        with patch.dict(os.environ, {'BIDMONITOR_OPS_ALERT_WEBHOOK': 'https://hooks.example.invalid/ops'}), \
                patch.object(collection_ops, '_schedule_webhook_drain', return_value=False):
            with self.store.connection() as db:
                collection_ops._upsert_alert(db, alert_key='outbox:retry', source_id='direct-gov-52',
                                             level='warning', kind='stale', title='重试测试', now=now)
        row = collection_ops.list_webhook_outbox(self.store)[0]
        self.assertEqual((row['status'], row['attempts'], row['next_attempt_at']), ('pending', 0, now.isoformat()))
        self.assertEqual(row['max_attempts'], collection_ops.DEFAULT_WEBHOOK_MAX_ATTEMPTS)
        calls = []
        def failing(url, payload):
            calls.append((url, payload))
            raise RuntimeError('connection refused')
        first = collection_ops.drain_webhooks(self.store, sender=failing, clock=lambda: now, retry_base_seconds=30)
        self.assertEqual((first['processed'], first['retried'], first['sent']), (1, 1, 0))
        row = collection_ops.list_webhook_outbox(self.store)[0]
        self.assertEqual((row['status'], row['attempts']), ('pending', 1))
        self.assertIn('connection refused', row['last_error'])
        self.assertEqual(row['next_attempt_at'], (now + timedelta(seconds=30)).isoformat())
        # Not due yet: a second drain at the same instant must not call the sender again.
        self.assertEqual(collection_ops.drain_webhooks(self.store, sender=failing, clock=lambda: now)['processed'], 0)
        self.assertEqual(len(calls), 1)
        delivered = []
        later = now + timedelta(seconds=31)
        second = collection_ops.drain_webhooks(
            self.store, sender=lambda url, payload: delivered.append((url, payload)), clock=lambda: later)
        self.assertEqual((second['processed'], second['sent'], second['retried']), (1, 1, 0))
        row = collection_ops.list_webhook_outbox(self.store)[0]
        self.assertEqual((row['status'], row['attempts'], row['last_error']), ('sent', 2, ''))
        self.assertEqual(row['sent_at'], later.isoformat())
        self.assertEqual(delivered[0][0], 'https://hooks.example.invalid/ops')
        self.assertEqual(delivered[0][1]['alert_key'], 'outbox:retry')
        self.assertEqual(collection_ops.drain_webhooks(self.store, sender=failing, clock=lambda: later)['processed'], 0)

    def test_webhook_outbox_marks_dead_after_max_attempts(self):
        now = datetime(2026, 12, 24, 12, 0, tzinfo=timezone.utc)
        with patch.object(collection_ops, '_schedule_webhook_drain', return_value=False):
            with self.store.connection() as db:
                row_id = collection_ops.enqueue_webhook(
                    db, {'level': 'critical', 'kind': 'disk', 'alert_key': 'outbox:dead'},
                    url='https://hooks.example.invalid/ops', now=now, max_attempts=2)
                self.assertIsNotNone(row_id)
                self.assertIsNone(collection_ops.enqueue_webhook(
                    db, {'level': 'info', 'kind': 'disk'}, url='https://hooks.example.invalid/ops', now=now))
        attempts = []
        def failing(url, payload):
            attempts.append(url)
            raise OSError('timed out')
        current = now
        clock = lambda: current
        collection_ops.drain_webhooks(self.store, sender=failing, clock=clock, retry_base_seconds=10)
        row = collection_ops.list_webhook_outbox(self.store)[0]
        self.assertEqual((row['status'], row['attempts']), ('pending', 1))
        current = now + timedelta(seconds=10)
        collection_ops.drain_webhooks(self.store, sender=failing, clock=clock, retry_base_seconds=10)
        row = collection_ops.list_webhook_outbox(self.store)[0]
        self.assertEqual((row['status'], row['attempts'], row['last_error']), ('dead', 2, 'OSError: timed out'))
        self.assertEqual(len(attempts), 2)
        current = now + timedelta(hours=1)
        self.assertEqual(collection_ops.drain_webhooks(self.store, sender=failing, clock=clock)['processed'], 0)
        self.assertEqual(len(attempts), 2)

    def test_webhook_outbox_does_not_enqueue_without_url_or_for_info(self):
        with patch.dict(os.environ, {'BIDMONITOR_OPS_ALERT_WEBHOOK': ''}):
            with self.store.connection() as db:
                alert_id = collection_ops._upsert_alert(db, alert_key='no:url', source_id='direct-gov-52',
                                                        level='warning', kind='stale', title='no url')
                self.assertIsNotNone(alert_id)
        with patch.dict(os.environ, {'BIDMONITOR_OPS_ALERT_WEBHOOK': 'https://hooks.example.invalid/ops'}):
            with self.store.connection() as db:
                self.assertIsNone(collection_ops.enqueue_webhook(db, {'level': 'info', 'alert_key': 'x'}))
        self.assertEqual(collection_ops.list_webhook_outbox(self.store), [])


class ProfileSchedulerTests(unittest.TestCase):
    def test_tick_uses_profile_due_sources_and_respects_pause(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            store = WorkbenchStore(Path(folder) / 'bids.db')
            service = CollectionService(store, sources=SOURCES)
            calls = []
            service.start = lambda **kwargs: calls.append(kwargs) or {'ok': True}
            with patch.dict(os.environ, {'BIDMONITOR_GUIZHOU_OPS': '1', 'BIDMONITOR_EGRESS_MODE': 'direct'}):
                service.tick()
                self.assertEqual(calls[-1]['automatic'], True)
                self.assertEqual(set(calls[-1]['source_ids']), {'direct-trade-52', 'direct-gov-52'})
                collection_ops.update_profile(store, {'enabled': False})
                before = len(calls)
                service.tick()
                self.assertEqual(len(calls), before)

    def test_overview_shape_and_api_permissions(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            store = WorkbenchStore(Path(folder) / 'bids.db')
            service = CollectionService(store, sources=SOURCES)
            data = collection_ops.overview(store, service)
            self.assertEqual(data['profile']['profile_id'], 'guizhou')
            self.assertEqual({item['source_id'] for item in data['sources']}, {'direct-trade-52', 'direct-gov-52'})
            self.assertEqual(next(item for item in data['sources'] if item['source_id'] == 'direct-trade-52')['config']['pages'], 3)
            security = SecurityStore(Path(folder) / 'security.db')
            for name, role in [('admin', 'admin'), ('operator', 'operator'), ('member', 'member'), ('viewer', 'viewer')]:
                security.create_user(name, PASSWORD, role)
            with patch('apps.workbench.bidmonitor_workbench.collectors.collection.catalogue', return_value=SOURCES), \
                    patch.dict(os.environ, {'BIDMONITOR_GUIZHOU_OPS': '0'}):
                app = create_app(Path(folder) / 'bids.db', security=security)
                with TestClient(app, base_url='https://testserver') as client:
                    def login(name):
                        r = client.post('/api/auth/login', json={'username': name, 'password': PASSWORD})
                        return r
                    self.assertEqual(client.get('/api/collection/ops/guizhou').status_code, 401)
                    r = login('admin'); csrf = {'X-CSRF-Token': r.json()['csrf']}
                    self.assertEqual(client.get('/api/collection/ops/guizhou').status_code, 200)
                    self.assertEqual(client.post('/api/collection/ops/sources/direct-trade-52/clear-cooldown', headers=csrf).status_code, 200)
                    self.assertEqual(client.get('/api/collection/ops/guizhou/runs').status_code, 200)
                    self.assertEqual(client.get('/api/collection/ops/alerts').status_code, 200)
                    client.post('/api/auth/logout', headers=csrf)
                    for name in ('operator', 'member', 'viewer'):
                        r = login(name); headers = {'X-CSRF-Token': r.json()['csrf']}
                        expected = 200 if name == 'operator' else 403
                        self.assertEqual(client.get('/api/collection/ops/guizhou').status_code, expected, name)
                        self.assertEqual(client.post('/api/collection/ops/sources/direct-trade-52/clear-cooldown', headers=headers).status_code, 403, name)
                        client.post('/api/auth/logout', headers=headers)

    def test_budget_backup_alerts_prune_and_webhook_delivery(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            store = WorkbenchStore(Path(folder) / 'bids.db')
            service = CollectionService(store, sources=SOURCES)
            collection_ops.evaluate_budget(store, {'running': False, 'deferred': 3, 'deferred_sources': ['direct-trade-52']})
            budget = [a for a in collection_ops.list_alerts(store, state='open') if a['kind'] == 'budget']
            self.assertEqual(len(budget), 1)
            collection_ops.evaluate_budget(store, {'running': False, 'deferred': 0})
            self.assertFalse([a for a in collection_ops.list_alerts(store, state='open') if a['kind'] == 'budget'])
            with patch.dict(os.environ, {'BIDMONITOR_BACKUP_ROOT': str(Path(folder) / 'backups')}):
                with patch('apps.workbench.bidmonitor_workbench.ops.recent_backup', return_value=False):
                    collection_ops.evaluate_periodic(store, collection_ops.get_profile(store), service.sources())
                backup = [a for a in collection_ops.list_alerts(store, state='open') if a['kind'] == 'backup']
                self.assertEqual(len(backup), 1)
                self.assertEqual(backup[0]['level'], 'critical')
                with patch('apps.workbench.bidmonitor_workbench.ops.recent_backup', return_value=True):
                    collection_ops.evaluate_periodic(store, collection_ops.get_profile(store), service.sources())
                self.assertFalse([a for a in collection_ops.list_alerts(store, state='open') if a['kind'] == 'backup'])
            old = (datetime.now(timezone.utc) - timedelta(days=60)).isoformat()
            with store.connection() as db:
                collection_ops.record_run(db, run_id='old', source_id='direct-gov-52', started_at=old,
                                          finished_at=old, status='success', listed_count=1, new_count=1, duration_ms=1)
                collection_ops.record_rate_limit(db, source_id='direct-gov-52', host='h', kind='http_429',
                                                 detected_at=old, message='old')
            pruned = collection_ops.prune(store, days=30)
            self.assertGreaterEqual(pruned['run_stats'], 1)
            self.assertGreaterEqual(pruned['rate_limits'], 1)
            received = {}
            delivered = threading.Event()
            class Handler(BaseHTTPRequestHandler):
                def do_POST(self):
                    length = int(self.headers.get('Content-Length', '0'))
                    received['payload'] = json.loads(self.rfile.read(length))
                    self.send_response(204)
                    self.end_headers()
                    delivered.set()
                def log_message(self, *args):
                    pass
            server = HTTPServer(('127.0.0.1', 0), Handler)
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                url = f'http://127.0.0.1:{server.server_address[1]}/hook'
                with patch.dict(os.environ, {'BIDMONITOR_OPS_ALERT_WEBHOOK': url}):
                    with store.connection() as db:
                        collection_ops._upsert_alert(db, alert_key='webhook:test', source_id='direct-gov-52',
                                                     level='critical', kind='rate_limited', title='webhook 测试',
                                                     message='HTTP 429')
                    self.assertTrue(delivered.wait(5))
                self.assertEqual(received['payload']['level'], 'critical')
                self.assertEqual(received['payload']['kind'], 'rate_limited')
                self.assertEqual(received['payload']['source_id'], 'direct-gov-52')
            finally:
                server.shutdown()
                server.server_close()


if __name__ == '__main__':
    unittest.main()
