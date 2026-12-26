import getpass
import io
import json
import os
import sqlite3
import sys
import tempfile
import unittest
from contextlib import closing, redirect_stdout
from pathlib import Path
from unittest.mock import patch

from apps.workbench.bidmonitor_workbench import manage
from apps.workbench.bidmonitor_workbench.collectors.collection import CollectionService
from apps.workbench.bidmonitor_workbench.security import SecurityStore
from apps.workbench.bidmonitor_workbench.storage.channels import create_channel, publish_channel
from apps.workbench.bidmonitor_workbench.storage.migrations import (
    migrate_channels, migrate_sources_verification)
from apps.workbench.bidmonitor_workbench.storage.workbench import WorkbenchStore


CHANNEL_CONFIG = {'pagination': {'mode': 'head_only', 'max_pages': 1},
                  'list': {'row': 'ul > li', 'link': 'a[href]'}}


def make_sources(n):
    return [dict(id=f's{i}', name=f'来源{i}', adapter='crcc', province='全国', channel='企业直采',
                 url=f'https://s{i}.example.com/list/') for i in range(n)]


def empty_runner(calls):
    def runner(source, stop, pages):
        calls.append(source['id'])
        return dict(rows=[], empty_ok=True, warnings=[], message='空窗口')
    return runner


def columns(db):
    return {row[1] for row in db.execute('PRAGMA table_info(workbench_sources)')}


class MigrationTests(unittest.TestCase):
    def test_additive_columns_are_idempotent_and_preserve_values(self):
        with tempfile.TemporaryDirectory() as folder:
            legacy = Path(folder) / 'legacy.db'
            with closing(sqlite3.connect(legacy)) as setup, setup:
                setup.execute('CREATE TABLE workbench_sources(id TEXT PRIMARY KEY, name TEXT)')
                setup.execute("INSERT INTO workbench_sources(id,name) VALUES('s0','旧来源')")
            db = sqlite3.connect(legacy)
            try:
                migrate_sources_verification(db)
                migrate_sources_verification(db)
                db.commit()
                self.assertTrue({'auto_verified', 'auto_verified_by', 'auto_verified_at'} <= columns(db))
                row = db.execute("SELECT auto_verified,auto_verified_by,auto_verified_at FROM workbench_sources WHERE id='s0'").fetchone()
                self.assertEqual(row, (0, None, None))
                db.execute("UPDATE workbench_sources SET auto_verified=1,auto_verified_by='alice',"
                           "auto_verified_at='2026-12-23T00:00:00+00:00' WHERE id='s0'")
                migrate_sources_verification(db)
                db.commit()
                row = db.execute("SELECT auto_verified,auto_verified_by,auto_verified_at FROM workbench_sources WHERE id='s0'").fetchone()
                self.assertEqual(row, (1, 'alice', '2026-12-23T00:00:00+00:00'))
                versions = {r[0] for r in db.execute("SELECT version FROM schema_migrations")}
                self.assertIn('source-verification-v1', versions)
            finally:
                db.close()

    def test_workbench_store_startup_applies_and_reapplies_migration(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'bids.db'
            store = WorkbenchStore(path)
            service = CollectionService(store, sources=make_sources(2))
            manage.set_source_approval(store, ['s0'], actor_id='operator')
            # Re-running the migration chain (e.g. an older release restarted)
            # keeps the approval columns, values and schema marker.
            with store.connection() as db:
                migrate_channels(db)
                migrate_channels(db)
                migrate_sources_verification(db)
                self.assertTrue({'auto_verified', 'auto_verified_by', 'auto_verified_at'} <= columns(db))
                row = db.execute("SELECT auto_verified,auto_verified_by FROM workbench_sources WHERE id='s0'").fetchone()
                self.assertEqual((row['auto_verified'], row['auto_verified_by']), (1, 'operator'))
            self.assertEqual({s['id']: s['auto_verified'] for s in service.sources()}, {'s0': 1, 's1': 0})


class StrictSchedulingTests(unittest.TestCase):
    def test_default_env_keeps_legacy_behaviour(self):
        with tempfile.TemporaryDirectory() as folder:
            store = WorkbenchStore(Path(folder) / 'bids.db')
            calls = []
            service = CollectionService(store, runner=empty_runner(calls), sources=make_sources(3))
            service.configure(True, 60, 3)
            with patch.dict(os.environ, {}, clear=False):
                os.environ.pop('BIDMONITOR_STRICT_AUTO', None)
                service.start(automatic=True)
                service.worker.join(15)
            self.assertFalse(service.worker.is_alive())
            self.assertEqual(set(calls), {'s0', 's1', 's2'})
            job = service.snapshot()
            self.assertFalse(job['strict_auto'])
            self.assertEqual(job['auto_verified'], 0)

    def test_strict_auto_only_schedules_approved_or_verified_rule_channel(self):
        with tempfile.TemporaryDirectory() as folder:
            store = WorkbenchStore(Path(folder) / 'bids.db')
            sources = make_sources(4)
            calls = []
            service = CollectionService(store, runner=empty_runner(calls), sources=sources)
            # s0: explicitly approved; s1: verified rule channel; s2/s3: unapproved.
            manage.set_source_approval(store, ['s0'], actor_id='operator')
            channel = create_channel(store, 's1', 'https://s1.example.com/list/', '工程采购', CHANNEL_CONFIG)
            publish_channel(store, channel['id'])
            service.configure(True, 60, 3)
            with patch.dict(os.environ, {'BIDMONITOR_STRICT_AUTO': '1'}):
                service.start(automatic=True)
                service.worker.join(15)
                self.assertFalse(service.worker.is_alive())
                self.assertEqual(set(calls), {'s0', 's1'})
                job = service.snapshot()
                self.assertTrue(job['strict_auto'])
                self.assertEqual(job['auto_verified'], 1)
                self.assertEqual(job['strict_skipped'], 2)
                # Manual single-source runs still work for unapproved sources.
                calls.clear()
                service.start('s3')
                service.worker.join(15)
                self.assertFalse(service.worker.is_alive())
                self.assertEqual(calls, ['s3'])

    def test_strict_auto_without_approved_sources_refuses_round(self):
        with tempfile.TemporaryDirectory() as folder:
            store = WorkbenchStore(Path(folder) / 'bids.db')
            service = CollectionService(store, runner=empty_runner([]), sources=make_sources(2))
            service.configure(True, 60, 3)
            with patch.dict(os.environ, {'BIDMONITOR_STRICT_AUTO': '1'}):
                with self.assertRaisesRegex(ValueError, '严格模式'):
                    service.start(automatic=True)
            self.assertIsNone(service.worker)
            # Manual bulk and single-source runs remain available.
            calls = []
            service.runner = empty_runner(calls)
            service.start('s0')
            service.worker.join(15)
            self.assertEqual(calls, ['s0'])

    def test_revoked_source_is_excluded_again_in_strict_mode(self):
        with tempfile.TemporaryDirectory() as folder:
            store = WorkbenchStore(Path(folder) / 'bids.db')
            calls = []
            service = CollectionService(store, runner=empty_runner(calls), sources=make_sources(2))
            manage.set_source_approval(store, from_success=False, source_ids=['s0'])
            service.configure(True, 60, 3)
            with patch.dict(os.environ, {'BIDMONITOR_STRICT_AUTO': '1'}):
                service.start(automatic=True)
                service.worker.join(15)
                self.assertEqual(calls, ['s0'])
                calls.clear()
                manage.set_source_approval(store, ['s0'], revoke=True)
                with self.assertRaisesRegex(ValueError, '严格模式'):
                    service.start(automatic=True)
                self.assertEqual(calls, [])


class SourceApprovalTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.store = WorkbenchStore(Path(self.temp.name) / 'bids.db')
        self.service = CollectionService(self.store, sources=make_sources(4))

    def row(self, key):
        with self.store.connection() as db:
            return dict(db.execute('SELECT * FROM workbench_sources WHERE id=?', (key,)).fetchone())

    def test_explicit_approval_records_actor_and_time(self):
        ids = manage.set_source_approval(self.store, ['s1', 's0'], actor_id='alice')
        self.assertEqual(ids, ['s1', 's0'])
        for key in ('s0', 's1'):
            row = self.row(key)
            self.assertEqual(row['auto_verified'], 1)
            self.assertEqual(row['auto_verified_by'], 'alice')
            self.assertTrue(row['auto_verified_at'])
        self.assertEqual(self.row('s2')['auto_verified'], 0)
        # Numeric actor ids survive the NO-AFFINITY column unchanged.
        manage.set_source_approval(self.store, ['s2'], actor_id=7)
        self.assertEqual(self.row('s2')['auto_verified_by'], 7)

    def test_from_success_only_selects_enabled_successful_sources(self):
        with self.store.connection() as db:
            db.execute("UPDATE workbench_sources SET status='success',enabled=1 WHERE id IN ('s0','s3')")
            db.execute("UPDATE workbench_sources SET status='success',enabled=0 WHERE id='s1'")
            db.execute("UPDATE workbench_sources SET status='partial',enabled=1 WHERE id='s2'")
        ids = manage.set_source_approval(self.store, from_success=True, actor_id='ops')
        self.assertEqual(ids, ['s0', 's3'])
        flags = {key: self.row(key)['auto_verified'] for key in ('s0', 's1', 's2', 's3')}
        self.assertEqual(flags, {'s0': 1, 's1': 0, 's2': 0, 's3': 1})

    def test_revoke_clears_columns_and_selection_is_required(self):
        manage.set_source_approval(self.store, ['s0'], actor_id='alice')
        self.assertEqual(manage.set_source_approval(self.store, ['s0'], revoke=True), ['s0'])
        row = self.row('s0')
        self.assertEqual((row['auto_verified'], row['auto_verified_by'], row['auto_verified_at']), (0, None, None))
        with self.assertRaises(ValueError):
            manage.set_source_approval(self.store)
        with self.assertRaisesRegex(ValueError, '未知来源'):
            manage.set_source_approval(self.store, ['missing'])
        with self.assertRaisesRegex(ValueError, '没有符合条件'):
            manage.set_source_approval(self.store, from_success=True)

    def test_cli_approve_revoke_and_audit(self):
        database = Path(self.temp.name) / 'bids.db'
        security_path = Path(self.temp.name) / 'security.db'
        with self.store.connection() as db:
            db.execute("UPDATE workbench_sources SET status='success' WHERE id='s2'")
        env = {'BIDMONITOR_DB': str(database), 'BIDMONITOR_SECURITY_DB': str(security_path)}

        def run_cli(*argv):
            output = io.StringIO()
            old_umask = os.umask(0o022)
            try:
                with patch.dict(os.environ, env), patch.object(sys, 'argv', ['manage', *argv]), \
                        redirect_stdout(output):
                    manage.main()
            finally:
                os.umask(old_umask)
            return output.getvalue()

        self.assertEqual(json.loads(run_cli('approve-sources', '--source', 's0', '--source', 's1'))['ids'],
                         ['s0', 's1'])
        actor = getpass.getuser()
        for key in ('s0', 's1'):
            row = self.row(key)
            self.assertEqual((row['auto_verified'], row['auto_verified_by']), (1, actor))
            self.assertTrue(row['auto_verified_at'])
        events = SecurityStore(security_path).audit_events(20)
        self.assertEqual({(e['action'], e['target'], e['status']) for e in events},
                         {('source_approved', 's0', 200), ('source_approved', 's1', 200)})

        self.assertEqual(json.loads(run_cli('approve-sources', '--from-success'))['ids'], ['s2'])
        self.assertEqual(self.row('s2')['auto_verified'], 1)
        self.assertEqual(self.row('s0')['auto_verified'], 1)

        self.assertEqual(json.loads(run_cli('approve-sources', '--source', 's0', '--revoke'))['ids'], ['s0'])
        row = self.row('s0')
        self.assertEqual((row['auto_verified'], row['auto_verified_by'], row['auto_verified_at']), (0, None, None))
        events = SecurityStore(security_path).audit_events(20)
        self.assertIn(('source_revoked', 's0'), {(e['action'], e['target']) for e in events})

        self.assertEqual(json.loads(run_cli('approve-sources', '--all', '--revoke'))['count'], 4)
        self.assertEqual({self.row(key)['auto_verified'] for key in ('s0', 's1', 's2', 's3')}, {0})

        with self.assertRaises(SystemExit) as missing:
            run_cli('approve-sources')
        self.assertNotEqual(missing.exception.code, 0)
        with self.assertRaises(SystemExit) as unknown:
            run_cli('approve-sources', '--source', 'missing')
        self.assertNotEqual(unknown.exception.code, 0)


if __name__ == '__main__':
    unittest.main()
