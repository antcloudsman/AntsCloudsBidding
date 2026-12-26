"""Wave2 backend ops: 24h metrics, alert escalation/reopen, pacing, awards RBAC."""
import os
import tempfile
import threading
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from apps.workbench.bidmonitor_workbench import collection_ops
from apps.workbench.bidmonitor_workbench.api import create_app
from apps.workbench.bidmonitor_workbench.collectors import provincial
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


class PacingTests(unittest.TestCase):
    def test_effective_interval_uses_max_rpm_and_backoff_with_floor(self):
        self.assertEqual(collection_ops.effective_interval_seconds(12), 5.0)
        self.assertEqual(collection_ops.effective_interval_seconds(8), 7.5)
        self.assertAlmostEqual(collection_ops.effective_interval_seconds(12, backoff=1.5), 7.5)
        self.assertAlmostEqual(collection_ops.effective_interval_seconds(8, backoff=2.25), 16.875)
        # 0 / invalid max_rpm falls back to the caller's base; zero base floors at 1s.
        self.assertEqual(collection_ops.effective_interval_seconds(0, fallback_seconds=4.5), 4.5)
        self.assertEqual(collection_ops.effective_interval_seconds(0, fallback_seconds=0), 1.0)
        self.assertEqual(collection_ops.effective_interval_seconds(None, fallback_seconds=0.2), 1.0)
        self.assertEqual(collection_ops.effective_interval_seconds(600), 1.0)
        self.assertEqual(collection_ops.effective_interval_seconds(12, backoff=0.2), 5.0)

    def test_rate_limit_backoff_counts_only_recent_http_429(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            store = WorkbenchStore(Path(folder) / 'bids.db')
            now = datetime(2026, 12, 25, 12, 0, tzinfo=timezone.utc)
            with store.connection() as db:
                for i in range(2):
                    collection_ops.record_rate_limit(db, source_id='direct-trade-52', host='h', kind='http_429',
                                                     detected_at=(now - timedelta(minutes=10 + i)).isoformat(),
                                                     http_status=429, message='429')
                collection_ops.record_rate_limit(db, source_id='direct-trade-52', host='h', kind='captcha',
                                                 detected_at=(now - timedelta(minutes=5)).isoformat(), message='captcha')
                collection_ops.record_rate_limit(db, source_id='direct-trade-52', host='h', kind='http_429',
                                                 detected_at=(now - timedelta(hours=2)).isoformat(),
                                                 http_status=429, message='old')
            self.assertAlmostEqual(collection_ops.rate_limit_backoff(store, 'direct-trade-52', now=now), 2.25)
            with store.connection() as db:
                for i in range(4):
                    collection_ops.record_rate_limit(db, source_id='direct-trade-52', host='h', kind='http_429',
                                                     detected_at=(now - timedelta(minutes=i)).isoformat(),
                                                     http_status=429, message='429')
            # 6 recent 429s: 1.5^6 = 11.39, capped at 4.0.
            self.assertEqual(collection_ops.rate_limit_backoff(store, 'direct-trade-52', now=now), 4.0)
            # After the window passes the multiplier returns to 1.0 (natural recovery).
            later = now + timedelta(hours=2)
            self.assertEqual(collection_ops.rate_limit_backoff(store, 'direct-trade-52', now=later), 1.0)
            # Unrelated sources are unaffected.
            self.assertEqual(collection_ops.rate_limit_backoff(store, 'direct-gov-52', now=now), 1.0)

    def test_collection_passes_profile_interval_and_backoff_to_runner(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            store = WorkbenchStore(Path(folder) / 'bids.db')
            seen = []

            def runner(source, stop, pages):
                seen.append(dict(source))
                return {'rows': [], 'warnings': [], 'message': 'mock', 'empty_ok': True}

            service = CollectionService(store, runner=runner, sources=SOURCES)
            profile = collection_ops.get_profile(store)
            self.assertEqual(profile['sources']['direct-trade-52']['max_rpm'], 12)
            self.assertEqual(profile['sources']['direct-gov-52']['max_rpm'], 8)
            source = next(s for s in service.sources() if s['id'] == 'direct-trade-52')
            service._one(source, 1)
            self.assertEqual(seen[-1]['request_interval'], 5.0)
            self.assertEqual(seen[-1]['rate_limit_backoff'], 1.0)
            self.assertEqual(seen[-1]['max_rpm'], 12)
            with store.connection() as db:
                for i in range(2):
                    collection_ops.record_rate_limit(
                        db, source_id='direct-trade-52', host='ggzy.guizhou.gov.cn', kind='http_429',
                        http_status=429, detected_at=(datetime.now(timezone.utc) - timedelta(minutes=i + 1)).isoformat(),
                        message='HTTP 429')
            source = next(s for s in service.sources() if s['id'] == 'direct-trade-52')
            service._one(source, 1)
            self.assertAlmostEqual(seen[-1]['rate_limit_backoff'], 2.25)
            self.assertAlmostEqual(seen[-1]['request_interval'], 11.25)

    def test_provincial_collect_guizhou_waits_source_interval_between_requests(self):
        channel = '5904475'
        day = (datetime.now(timezone(timedelta(hours=8))).date() - timedelta(days=1)).isoformat()

        class FakeStop:
            def __init__(self):
                self.waits = []

            def is_set(self):
                return False

            def wait(self, delay):
                self.waits.append(delay)
                return False

        def fetch(url, json_data=None):
            params = dict(json_data or {})
            if params.get('channelId') == channel and 'startTime' not in params:
                return {'list': [{
                    'apiUrl': 'https://ggzy.guizhou.gov.cn/tradeInfo/detailHtml?metaId=9001',
                    'docTitle': '贵州省某单位设备采购公告', 'docRelTime': day + ' 10:00:00',
                    'channelId': channel, 'tenderProjectCode': 'GZ-9001'}], 'total': 1}
            return {'list': [], 'total': 0}

        stop = FakeStop()
        source = {'id': 'direct-trade-52', 'name': '贵州公共资源交易', 'province': '贵州', 'adapter': 'province_guizhou',
                  'url': 'https://ggzy.guizhou.gov.cn/', 'request_interval': 5.0}
        with patch.object(provincial.time, 'monotonic', return_value=100.0):
            result = provincial.collect_guizhou(source, stop, 1, fetch)
        self.assertTrue(result['rows'])
        positive = [delay for delay in stop.waits if delay > 0]
        self.assertTrue(positive, 'paced fetch never waited')
        self.assertTrue(all(abs(delay - 5.0) < 1e-6 for delay in positive), positive)
        # 429 backoff already folded into request_interval by the collector.
        stop2 = FakeStop()
        source2 = dict(source, request_interval=11.25)
        with patch.object(provincial.time, 'monotonic', return_value=100.0):
            provincial.collect_guizhou(source2, stop2, 1, fetch)
        positive2 = [delay for delay in stop2.waits if delay > 0]
        self.assertTrue(positive2)
        self.assertTrue(all(abs(delay - 11.25) < 1e-6 for delay in positive2), positive2)


class MetricsAndAlertTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(self.temp.cleanup)
        self.store = WorkbenchStore(Path(self.temp.name) / 'bids.db')
        self.service = CollectionService(self.store, sources=SOURCES)

    def test_overview_rate_limits_are_last_24h_and_alert_counts_unified(self):
        now = datetime(2026, 12, 25, 12, 0, tzinfo=timezone.utc)
        old = (now - timedelta(hours=25)).isoformat()
        recent = (now - timedelta(hours=2)).isoformat()
        with self.store.connection() as db:
            collection_ops.record_run(db, run_id='old', source_id='direct-trade-52', started_at=old,
                                      finished_at=old, status='success', listed_count=1, new_count=1, duration_ms=1)
            collection_ops.record_run(db, run_id='new', source_id='direct-trade-52', started_at=recent,
                                      finished_at=recent, status='success', listed_count=1, new_count=1, duration_ms=1)
            collection_ops.record_rate_limit(db, source_id='direct-trade-52', host='h', kind='http_429',
                                             detected_at=old, http_status=429, message='old')
            collection_ops.record_rate_limit(db, source_id='direct-trade-52', host='h', kind='http_429',
                                             detected_at=recent, http_status=429, message='recent')
            collection_ops.record_rate_limit(db, source_id='direct-gov-52', host='h', kind='captcha',
                                             detected_at=recent, message='recent')
            collection_ops._upsert_alert(db, alert_key='direct-trade-52:rate_limited', source_id='direct-trade-52',
                                         level='warning', kind='rate_limited', title='w', message='w', now=now)
            collection_ops._upsert_alert(db, alert_key='direct-gov-52:source_failing', source_id='direct-gov-52',
                                         level='critical', kind='source_failing', title='c', message='c', now=now)
            collection_ops._upsert_alert(db, alert_key='direct-gov-52:stale', source_id='direct-gov-52',
                                         level='warning', kind='stale', title='s', message='s', now=now)
        acked = next(a for a in collection_ops.list_alerts(self.store, state='all') if a['kind'] == 'stale')
        collection_ops.ack_alert(self.store, acked['id'], user_id=1, now=now)
        data = collection_ops.overview(self.store, self.service, now=now)
        # The old event (25h) is excluded from both the count and the detail list.
        self.assertEqual(data['rate_limits_24h'], 2)
        self.assertEqual(len(data['rate_limits']), 2)
        self.assertTrue(all(row['detected_at'] >= data['rate_limits_cutoff'] for row in data['rate_limits']))
        self.assertEqual(data['rate_limits_cutoff'], (now - timedelta(hours=24)).isoformat(timespec='seconds'))
        # active = open + acked; open is listed separately for the existing frontend.
        self.assertEqual(data['alerts_active'], 3)
        self.assertEqual(data['alerts_open'], 2)
        self.assertEqual(data['alerts_acked'], 1)
        self.assertEqual(data['alerts_critical'], 1)
        trade = next(item for item in data['sources'] if item['source_id'] == 'direct-trade-52')
        self.assertEqual(trade['rate_limited_24h'], 1)
        self.assertEqual(trade['runs_24h'], 1)
        self.assertTrue(trade['auxiliary'])  # profile scheduler disabled by default in tests

    def test_webhook_escalates_once_and_reopens_after_ack_or_resolve(self):
        payloads = []
        with patch.object(collection_ops, '_notify_webhook', side_effect=payloads.append):
            with self.store.connection() as db:
                collection_ops._upsert_alert(db, alert_key='direct-gov-52:rate_limited', source_id='direct-gov-52',
                                             level='warning', kind='rate_limited', title='w', message='w')
                collection_ops._upsert_alert(db, alert_key='direct-gov-52:rate_limited', source_id='direct-gov-52',
                                             level='warning', kind='rate_limited', title='w', message='w2')
                self.assertEqual(len(payloads), 1)
                collection_ops._upsert_alert(db, alert_key='direct-gov-52:rate_limited', source_id='direct-gov-52',
                                             level='critical', kind='rate_limited', title='w', message='c')
                self.assertEqual(len(payloads), 2)
                self.assertTrue(payloads[-1].get('escalated'))
                self.assertEqual(payloads[-1]['level'], 'critical')
                # Repeated critical updates must not spam the webhook.
                collection_ops._upsert_alert(db, alert_key='direct-gov-52:rate_limited', source_id='direct-gov-52',
                                             level='critical', kind='rate_limited', title='w', message='c2')
                collection_ops._upsert_alert(db, alert_key='direct-gov-52:rate_limited', source_id='direct-gov-52',
                                             level='warning', kind='rate_limited', title='w', message='w3')
                self.assertEqual(len(payloads), 2)
            alert = collection_ops.list_alerts(self.store, state='open')[0]
            self.assertEqual(alert['level'], 'critical')
            self.assertEqual(alert['occurrences'], 5)
            collection_ops.ack_alert(self.store, alert['id'], user_id=1)
            with self.store.connection() as db:
                collection_ops._upsert_alert(db, alert_key='direct-gov-52:rate_limited', source_id='direct-gov-52',
                                             level='warning', kind='rate_limited', title='w', message='reopened')
            self.assertEqual(len(payloads), 3)
            self.assertTrue(payloads[-1].get('reopened'))
            reopened = collection_ops.list_alerts(self.store, state='open')[0]
            self.assertEqual(reopened['id'], alert['id'])
            self.assertIsNone(reopened['acked_by'])
            self.assertEqual(reopened['state'], 'open')
            collection_ops.resolve_alert(self.store, alert['id'])
            with self.store.connection() as db:
                collection_ops._upsert_alert(db, alert_key='direct-gov-52:rate_limited', source_id='direct-gov-52',
                                             level='warning', kind='rate_limited', title='w', message='again')
            self.assertEqual(len(payloads), 4)
            self.assertTrue(payloads[-1].get('reopened'))
            again = collection_ops.list_alerts(self.store, state='open')[0]
            self.assertEqual(again['occurrences'], 1)
            self.assertEqual(again['state'], 'open')


class AwardsPermissionTests(unittest.TestCase):
    def test_awards_endpoints_require_admin_or_operator(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            security = SecurityStore(Path(folder) / 'security.db')
            for name in ('admin', 'operator', 'member', 'viewer'):
                security.create_user(name, PASSWORD, name if name in ('admin', 'operator') else name)
            db_path = Path(folder) / 'bids.db'
            with patch('apps.workbench.bidmonitor_workbench.collectors.collection.catalogue', return_value=SOURCES), \
                    patch.dict(os.environ, {'BIDMONITOR_GUIZHOU_OPS': '0',
                                            'BIDMONITOR_AWARDS_DB': str(Path(folder) / 'awards.db')}):
                app = create_app(db_path, security=security)
                with TestClient(app, base_url='https://testserver') as client:
                    self.assertEqual(client.get('/api/awards/search').status_code, 401)
                    self.assertEqual(client.get('/api/awards/analyze').status_code, 401)
                    for name, expected in (('admin', 200), ('operator', 200), ('member', 403), ('viewer', 403)):
                        r = client.post('/api/auth/login', json={'username': name, 'password': PASSWORD})
                        headers = {'X-CSRF-Token': r.json()['csrf']}
                        self.assertEqual(client.get('/api/awards/search?q=test').status_code, expected, name + ' search')
                        self.assertEqual(client.get('/api/awards/analyze?q=test').status_code, expected, name + ' analyze')
                        client.post('/api/auth/logout', headers=headers)


if __name__ == '__main__':
    unittest.main()
