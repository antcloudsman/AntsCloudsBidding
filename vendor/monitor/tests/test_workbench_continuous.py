"""Continuous collection resumes after completion and survives service recreation."""
import tempfile
import unittest
from pathlib import Path

from apps.workbench.bidmonitor_workbench.collectors.collection import CollectionService
from apps.workbench.bidmonitor_workbench.storage.workbench import WorkbenchStore

SOURCE = dict(id='test', name='测试来源', adapter='crcc', province='全国', channel='企业直采', url='https://example.com')

class ContinuousTests(unittest.TestCase):
    def test_repeats_without_interval_and_persists(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            store = WorkbenchStore(Path(folder) / 'test.db')
            calls = []
            def runner(*args):
                calls.append(1)
                return dict(rows=[], empty_ok=True, warnings=[], message='没有新公告')
            service = CollectionService(store, runner=runner, sources=[SOURCE])
            service.configure(True, 60, 3, continuous=True)
            for _ in range(2):
                service.tick()
                service.worker.join(timeout=5)
                self.assertFalse(service.worker.is_alive())
            self.assertEqual(len(calls), 2)
            restored = CollectionService(store, runner=runner, sources=[SOURCE])
            self.assertTrue(restored.schedule_snapshot()['continuous'])
            restored.configure(False, 60, 3, continuous=True)
            restored.tick()
            self.assertEqual(len(calls), 2)

    def test_timed_mode_still_waits(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            service = CollectionService(WorkbenchStore(Path(folder) / 'test.db'), sources=[SOURCE])
            service.configure(True, 60, 3)
            service.tick()
            self.assertIsNone(service.worker)

    def test_continuous_honors_retry_cooldown(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            store = WorkbenchStore(Path(folder) / 'test.db')
            service = CollectionService(store, sources=[SOURCE])
            with store.connection() as db:
                db.execute("UPDATE workbench_sources SET retry_at='2099-01-01T00:00:00+00:00'")
            service.configure(True, 60, 3, continuous=True)
            service.tick()
            self.assertIsNone(service.worker)

    def test_unsupported_sources_require_explicit_manual_retry(self):
        from unittest.mock import Mock
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            store=WorkbenchStore(Path(folder)/'test.db')
            runner=Mock(return_value=dict(rows=[],empty_ok=True,warnings=[],message='窗口内无公告'))
            service=CollectionService(store,runner=runner,sources=[SOURCE])
            with store.connection() as db:
                db.execute("UPDATE workbench_sources SET status='needs_adapter'")
            service.configure(True,60,3,continuous=True)
            service.tick()
            self.assertIsNone(service.worker)
            service.start('test');service.worker.join(timeout=5)
            runner.assert_called_once()

    def test_disk_pressure_blocks_new_round(self):
        from unittest.mock import Mock,patch
        from apps.workbench.bidmonitor_workbench.storage.workbench import ConflictError
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            service=CollectionService(WorkbenchStore(Path(folder)/'test.db'),sources=[SOURCE])
            with patch('apps.workbench.bidmonitor_workbench.collectors.collection.shutil.disk_usage',return_value=Mock(free=0)):
                with self.assertRaises(ConflictError):service.start()


def _sources(n):
    return [dict(id=f's{i}', name=f'来源{i}', adapter='crcc', province='全国', channel='企业直采',
                 url=f'https://s{i}.example.com/list/') for i in range(n)]


class RoundBudgetTests(unittest.TestCase):
    def test_schedule_budget_defaults_validation_and_persistence(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            store = WorkbenchStore(Path(folder) / 'test.db')
            service = CollectionService(store, sources=[SOURCE])
            snap = service.schedule_snapshot()
            self.assertEqual((snap['max_sources_per_round'], snap['max_pages_per_round']), (200, 600))
            for bad in ({'max_sources_per_round': 0}, {'max_sources_per_round': 1001},
                        {'max_pages_per_round': 0}, {'max_pages_per_round': 5001}):
                with self.assertRaises(ValueError):
                    service.configure(True, 60, 3, **bad)
            saved = service.configure(True, 60, 3, continuous=False,
                                      max_sources_per_round=12, max_pages_per_round=34)
            self.assertEqual((saved['max_sources_per_round'], saved['max_pages_per_round']), (12, 34))
            restored = CollectionService(WorkbenchStore(Path(folder) / 'test.db'), sources=[SOURCE])
            self.assertEqual((restored.schedule_snapshot()['max_sources_per_round'],
                              restored.schedule_snapshot()['max_pages_per_round']), (12, 34))

    def test_priority_order_truncates_to_budget_and_defers_remainder(self):
        from apps.workbench.bidmonitor_workbench.storage.channels import create_channel, publish_channel
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            store = WorkbenchStore(Path(folder) / 'test.db')
            catalogue = _sources(5)
            calls = []

            def runner(source, stop, pages):
                calls.append(source['id'])
                return dict(rows=[], warnings=[], empty_ok=True, message='空窗口')

            service = CollectionService(store, runner=runner, sources=catalogue)
            with store.connection() as db:
                db.execute("UPDATE workbench_sources SET status='success' WHERE id IN ('s2','s3')")
                db.execute("UPDATE workbench_sources SET status='error',retry_at=NULL WHERE id='s4'")
            channel = create_channel(store, 's4', 'https://s4.example.com/list/', '工程采购',
                                     {'pagination': {'mode': 'head_only', 'max_pages': 1},
                                      'list': {'row': 'ul > li', 'link': 'a[href]'}})
            publish_channel(store, channel['id'])
            service.configure(True, 60, 3, continuous=True, max_sources_per_round=2, max_pages_per_round=50)
            service.tick()
            service.worker.join(15)
            self.assertFalse(service.worker.is_alive())
            self.assertEqual(set(calls), {'s4', 's2'})
            job = service.snapshot()
            self.assertEqual((job['total'], job['deferred'], set(job['deferred_sources'])),
                             (2, 3, {'s0', 's1', 's3'}))
            calls.clear()
            service.tick()
            service.worker.join(15)
            self.assertFalse(service.worker.is_alive())
            self.assertEqual(set(calls), {'s3', 's0'})

    def test_page_budget_caps_each_source_and_defers_the_rest(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            store = WorkbenchStore(Path(folder) / 'test.db')
            pages = []

            def runner(source, stop, page_count):
                pages.append((source['id'], page_count))
                return dict(rows=[], warnings=[], empty_ok=True, message='空窗口')

            service = CollectionService(store, runner=runner, sources=_sources(3))
            service.configure(True, 60, 3, continuous=True, max_sources_per_round=10, max_pages_per_round=4)
            service.tick()
            service.worker.join(15)
            self.assertFalse(service.worker.is_alive())
            self.assertEqual(sorted(pages), [('s0', 3), ('s1', 1)])
            self.assertEqual(service.snapshot()['deferred_sources'], ['s2'])
            pages.clear()
            service.tick()
            service.worker.join(15)
            self.assertFalse(service.worker.is_alive())
            self.assertEqual(sorted(pages), [('s0', 1), ('s2', 3)])

    def test_manual_single_source_is_not_blocked_but_bulk_is_budgeted(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            store = WorkbenchStore(Path(folder) / 'test.db')
            pages = []

            def runner(source, stop, page_count):
                pages.append((source['id'], page_count))
                return dict(rows=[], warnings=[], empty_ok=True, message='空窗口')

            service = CollectionService(store, runner=runner, sources=_sources(2))
            service.configure(True, 60, 3, continuous=False,
                              max_sources_per_round=1, max_pages_per_round=1)
            service.start('s1')
            service.worker.join(15)
            self.assertEqual(pages, [('s1', 3)])
            pages.clear()
            service.start()
            service.worker.join(15)
            self.assertEqual(pages, [('s0', 1)])
            self.assertEqual(service.snapshot()['deferred_sources'], ['s1'])

    def test_discovered_sources_respect_the_remaining_round_budget(self):
        from apps.workbench.bidmonitor_workbench.collectors.registry import normalize_source
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            store = WorkbenchStore(Path(folder) / 'test.db')
            original = dict(id='orig', name='原来源', adapter='crcc', province='全国',
                            channel='企业直采', url='https://orig.example.com/list/')
            discovered = normalize_source(dict(name='新采购平台', url='https://new.example.com/list/'))
            calls = []

            def runner(source, stop, page_count):
                calls.append((source['id'], page_count))
                return dict(rows=[], warnings=[], empty_ok=True, message='空窗口',
                            discovered_sources=[discovered] if source['id'] == 'orig' else [])

            service = CollectionService(store, runner=runner, sources=[original])
            service.configure(True, 60, 2, continuous=True, max_sources_per_round=1, max_pages_per_round=10)
            service.tick()
            service.worker.join(15)
            self.assertFalse(service.worker.is_alive())
            self.assertEqual(calls, [('orig', 2)])
            job = service.snapshot()
            self.assertEqual(job['discovered'], 1)
            self.assertIn(discovered['id'], job['deferred_sources'])
            self.assertEqual(len(CollectionService(store, sources=[]).sources()), 1)
            calls.clear()
            service.tick()
            service.worker.join(15)
            self.assertFalse(service.worker.is_alive())
            self.assertEqual(calls, [(discovered['id'], 2)])
