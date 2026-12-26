import contextlib
import getpass
import io
import json
import os
import shutil
import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import Mock, patch

from apps.workbench.bidmonitor_workbench.manage import (
    BACKUP_TABLES, backup, digest, restore, valid_backup_inventory, verify_snapshot)
from apps.workbench.bidmonitor_workbench.security import SecurityStore
from apps.workbench.bidmonitor_workbench.storage import details as store_details
from apps.workbench.bidmonitor_workbench.storage.workbench import WorkbenchStore


def layout(root):
    home = Path(root) / 'home'
    data = home / 'data'
    data.mkdir(parents=True, exist_ok=True)
    return home, data


def core_files(data):
    return {'bids.db': data / 'bids.db', 'security.db': data / 'security.db'}


class OperationsTests(unittest.TestCase):
    def test_backup_restore_preserves_records_and_revokes_sessions(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            root = Path(folder)
            home, data = layout(root)
            store = WorkbenchStore(data / 'bids.db')
            key, _ = store.upsert_project({'title': '设备采购公告', 'url': 'https://official.example/1'})
            security = SecurityStore(data / 'security.db')
            security.create_user('admin', 'long-test-password-123', 'admin')
            session, _ = security.authenticate('admin', 'long-test-password-123', 'test')
            snapshot = backup(root / 'backups', core_files(data))
            manifest = verify_snapshot(snapshot)
            self.assertEqual(manifest['format'], 3)
            self.assertEqual(set(manifest['files']), {'bids.db', 'security.db'})
            restored = restore(snapshot, root / 'restored')
            self.assertEqual(WorkbenchStore(restored / 'data' / 'bids.db').project(key)['title'], '设备采购公告')
            self.assertIsNone(SecurityStore(restored / 'data' / 'security.db').session(session['token']))
            audits = SecurityStore(restored / 'data' / 'security.db').audit_events(10)
            restore_audit = [item for item in audits if item['action'] == 'restore']
            self.assertEqual(len(restore_audit), 1)
            self.assertEqual(restore_audit[0]['status'], 200)
            self.assertIn(snapshot.name, restore_audit[0]['target'])
            self.assertIn(digest(snapshot / 'manifest.json'), restore_audit[0]['target'])
            self.assertIn(getpass.getuser(), restore_audit[0]['target'])
            with self.assertRaises(ValueError):
                restore(snapshot, root / 'restored')

    def test_backup_closes_sqlite_handles_before_rename(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            root = Path(folder)
            home, data = layout(root)
            WorkbenchStore(data / 'bids.db')
            SecurityStore(data / 'security.db')
            backups = root / 'backups'
            first = backup(backups, core_files(data))
            second = backup(backups, core_files(data))
            self.assertTrue(first.is_dir() and (first / 'manifest.json').is_file())
            self.assertTrue(second.is_dir() and second != first)
            self.assertEqual(list(backups.glob('.incomplete-*')), [])
            verify_snapshot(first)
            verify_snapshot(second)
            # A held-open handle would make removing the snapshot fail on Windows.
            shutil.rmtree(first)

    def test_retention_keeps_newest_snapshots(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            root = Path(folder)
            home, data = layout(root)
            WorkbenchStore(data / 'bids.db')
            SecurityStore(data / 'security.db')
            backups = root / 'backups'
            snapshots = [backup(backups, core_files(data)) for _ in range(3)]
            snapshots.append(backup(backups, core_files(data), retention=2))
            remaining = sorted(path.name for path in backups.glob('snapshot-*'))
            self.assertEqual(len(remaining), 2)
            self.assertTrue(remaining[-1].startswith('snapshot-'))
            self.assertTrue(all(not path.is_symlink() for path in backups.glob('snapshot-*')))

    def test_corrupt_snapshot_rejected(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            root = Path(folder)
            home, data = layout(root)
            WorkbenchStore(data / 'bids.db')
            SecurityStore(data / 'security.db')
            snapshot = backup(root / 'backups', core_files(data))
            with (snapshot / 'bids.db').open('ab') as stream:
                stream.write(b'corruption')
            with self.assertRaisesRegex(ValueError, '校验失败'):
                restore(snapshot, root / 'should-not-exist')
            self.assertFalse((root / 'should-not-exist').exists())
            with self.assertRaisesRegex(ValueError, '校验失败'):
                verify_snapshot(snapshot)

    def test_restore_rejects_damaged_copy_without_publishing(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            root = Path(folder)
            home, data = layout(root)
            WorkbenchStore(data / 'bids.db')
            SecurityStore(data / 'security.db')
            snapshot = backup(root / 'backups', core_files(data))
            destination = root / 'restored'
            copyfile = shutil.copyfile

            def damaged_copy(origin, copy, **kwargs):
                self.assertFalse(destination.exists())
                copyfile(origin, copy, **kwargs)
                if Path(origin).name == 'security.db':
                    with Path(copy).open('ab') as stream:
                        stream.write(b'interrupted copy')

            with patch('apps.workbench.bidmonitor_workbench.manage.shutil.copyfile', side_effect=damaged_copy):
                with self.assertRaisesRegex(ValueError, '校验失败'):
                    restore(snapshot, destination)
            self.assertFalse(destination.exists())
            self.assertEqual(list(root.glob('.restore-*')), [])
            verify_snapshot(snapshot)

    def test_restore_preserves_competing_empty_directory_and_dangling_link(self):
        from apps.workbench.bidmonitor_workbench.manage import _publish_restore
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            root = Path(folder)
            home, data = layout(root)
            WorkbenchStore(data / 'bids.db')
            SecurityStore(data / 'security.db')
            snapshot = backup(root / 'backups', core_files(data))
            destination = root / 'recovered'

            def claim_then_publish(staged, target):
                target.mkdir()
                _publish_restore(staged, target)

            with patch('apps.workbench.bidmonitor_workbench.manage._publish_restore', side_effect=claim_then_publish):
                with self.assertRaisesRegex(ValueError, '禁止覆盖'):
                    restore(snapshot, destination)
            self.assertEqual(list(destination.iterdir()), [])
            self.assertEqual(list(root.glob('.restore-*')), [])
            link = root / 'reserved-link'
            try:
                link.symlink_to(root / 'missing-target', target_is_directory=True)
            except (OSError, NotImplementedError):
                return  # creating symlinks needs extra privileges on some Windows hosts
            with self.assertRaisesRegex(ValueError, '禁止覆盖'):
                restore(snapshot, link)
            self.assertTrue(link.is_symlink())
            self.assertFalse((root / 'missing-target').exists())

    def test_restore_refuses_insufficient_disk_space(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            root = Path(folder)
            home, data = layout(root)
            WorkbenchStore(data / 'bids.db')
            SecurityStore(data / 'security.db')
            snapshot = backup(root / 'backups', core_files(data))
            with patch('apps.workbench.bidmonitor_workbench.manage.shutil.disk_usage',
                       return_value=Mock(free=0)):
                with self.assertRaisesRegex(ValueError, '磁盘空间不足'):
                    restore(snapshot, root / 'restored')
            self.assertFalse((root / 'restored').exists())

    def test_v3_backup_restores_attachments_priority_and_customer_database(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            root = Path(folder)
            home, data = layout(root)
            store = WorkbenchStore(data / 'bids.db')
            key, _ = store.upsert_project({'title': '设备采购公告', 'url': 'https://official.example/1'})
            security = SecurityStore(data / 'security.db')
            security.create_user('admin', 'long-test-password-123', 'admin')
            session, _ = security.authenticate('admin', 'long-test-password-123', 'test')
            attachments = home / 'attachments'
            (attachments / 'ab').mkdir(parents=True)
            original = attachments / 'ab' / 'abc.pdf'
            original.write_bytes(b'%PDF-1.7 attachment body')
            attachment_id = store_details.add_attachments(
                store, key, [{'name': '采购文件.pdf', 'url': 'https://official.example/a.pdf'}])[0]
            store_details.mark_attachment(store, attachment_id, 'done', path=str(original),
                                          sha256='a' * 64, size=original.stat().st_size,
                                          content_type='application/pdf')
            priority = root / 'priority'
            priority.mkdir()
            with closing(sqlite3.connect(priority / 'pilot.db')) as db, db:
                db.execute('CREATE TABLE observations(project TEXT)')
                db.execute("INSERT INTO observations VALUES ('p1')")
            with closing(sqlite3.connect(priority / 'pilot.db.pages')) as db, db:
                db.execute('CREATE TABLE listing_pages(url TEXT)')
                db.execute("INSERT INTO listing_pages VALUES ('https://official.example/list')")
            customer = data / 'customer_access.db'
            with closing(sqlite3.connect(customer)) as db, db:
                db.execute('CREATE TABLE customers(id TEXT)')
                db.execute("INSERT INTO customers VALUES ('c1')")
            snapshots = root / 'backups'
            with patch.dict(os.environ, {'BIDMONITOR_CUSTOMER_ACCESS_DB': str(customer),
                                         'BIDMONITOR_PRIORITY_DB': str(priority / 'pilot.db')}):
                snapshot = backup(snapshots, core_files(data))
            manifest = verify_snapshot(snapshot)
            self.assertEqual(manifest['format'], 3)
            self.assertEqual(manifest['version'], __import__(
                'apps.workbench.bidmonitor_workbench.version', fromlist=['VERSION']).VERSION)
            names = [component['name'] for component in manifest['components']]
            self.assertEqual(names, ['attachments', 'customer_access.db', 'priority_pilot'])
            attachment_component = next(c for c in manifest['components'] if c['name'] == 'attachments')
            self.assertEqual([entry['path'] for entry in attachment_component['files']], ['ab/abc.pdf'])
            priority_component = next(c for c in manifest['components'] if c['name'] == 'priority_pilot')
            self.assertEqual(sorted(entry['path'] for entry in priority_component['files']),
                             ['pilot.db', 'pilot.db.pages'])
            # Move away every original: the restore must be self-contained.
            moved_home = root / 'home-moved'
            home.rename(moved_home)
            priority.rename(root / 'priority-moved')
            restored = restore(snapshot, root / 'restored')
            restored_store = WorkbenchStore(restored / 'data' / 'bids.db')
            row = store_details.list_attachments(restored_store, key)[0]
            self.assertEqual(row['storage_key'], 'ab/abc.pdf')
            resolved = store_details.resolve_attachment_path(restored_store, row)
            self.assertEqual(resolved, (restored / 'attachments' / 'ab' / 'abc.pdf').resolve())
            self.assertEqual(resolved.read_bytes(), b'%PDF-1.7 attachment body')
            self.assertFalse(original.exists())
            restored_security = SecurityStore(restored / 'data' / 'security.db')
            self.assertIsNone(restored_security.session(session['token']))
            audits = [item for item in restored_security.audit_events(10) if item['action'] == 'restore']
            self.assertEqual(len(audits), 1)
            self.assertIn(snapshot.name, audits[0]['target'])
            self.assertIn('attachments', audits[0]['target'])
            with closing(sqlite3.connect(restored / 'components' / 'priority_pilot' / 'pilot.db')) as db:
                self.assertEqual(db.execute('SELECT project FROM observations').fetchall(), [('p1',)])
            with closing(sqlite3.connect(restored / 'components' / 'priority_pilot' / 'pilot.db.pages')) as db:
                self.assertEqual(db.execute('SELECT url FROM listing_pages').fetchall(),
                                 [('https://official.example/list',)])
            with closing(sqlite3.connect(restored / 'components' / 'customer_access.db')) as db:
                self.assertEqual(db.execute('SELECT id FROM customers').fetchall(), [('c1',)])

    def test_restore_components_root_places_external_components(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            root = Path(folder)
            home, data = layout(root)
            WorkbenchStore(data / 'bids.db')
            SecurityStore(data / 'security.db')
            priority = root / 'priority'
            priority.mkdir()
            with closing(sqlite3.connect(priority / 'pilot.db')) as db:
                db.execute('CREATE TABLE t(x)')
            customer = data / 'customer_access.db'
            with closing(sqlite3.connect(customer)) as db:
                db.execute('CREATE TABLE c(x)')
            snapshot = backup(root / 'backups', core_files(data), customer_access_db=customer,
                              priority_db=priority / 'pilot.db')
            external = root / 'external-components'
            restored = restore(snapshot, root / 'restored', components_root=external)
            self.assertEqual((restored / 'data' / 'bids.db').is_file(), True)
            self.assertFalse((restored / 'components').exists())
            self.assertTrue((external / 'customer_access.db').is_file())
            self.assertTrue((external / 'priority_pilot' / 'pilot.db').is_file())
            with self.assertRaisesRegex(ValueError, '已存在'):
                restore(snapshot, root / 'restored-2', components_root=external)
            self.assertFalse((root / 'restored-2').exists())

    def test_v3_rejects_tampered_missing_and_traversal_components(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            root = Path(folder)
            home, data = layout(root)
            WorkbenchStore(data / 'bids.db')
            SecurityStore(data / 'security.db')
            attachments = home / 'attachments'
            (attachments / 'ab').mkdir(parents=True)
            (attachments / 'ab' / 'a.pdf').write_bytes(b'%PDF-1.4 content')
            snapshots = root / 'backups'
            # Tampered component content.
            snapshot = backup(snapshots, core_files(data))
            with (snapshot / 'components' / 'attachments' / 'ab' / 'a.pdf').open('ab') as stream:
                stream.write(b'tamper')
            with self.assertRaisesRegex(ValueError, '校验失败'):
                verify_snapshot(snapshot)
            with self.assertRaisesRegex(ValueError, '校验失败'):
                restore(snapshot, root / 'never-published')
            self.assertFalse((root / 'never-published').exists())
            self.assertEqual(list(root.glob('.restore-*')), [])
            shutil.rmtree(snapshot)
            # Missing component file.
            snapshot = backup(snapshots, core_files(data))
            (snapshot / 'components' / 'attachments' / 'ab' / 'a.pdf').unlink()
            with self.assertRaisesRegex(ValueError, '校验失败'):
                verify_snapshot(snapshot)
            with self.assertRaisesRegex(ValueError, '校验失败'):
                restore(snapshot, root / 'never-published')
            self.assertFalse((root / 'never-published').exists())
            shutil.rmtree(snapshot)
            # Path traversal or absolute paths in the manifest are invalid inventories.
            for bad in ('../outside', '/etc/passwd', 'components/../../outside', 'components\\attachments'):
                tampered = {'format': 3, 'files': {'bids.db': {}, 'security.db': {}},
                            'components': [{'name': 'attachments', 'kind': 'tree', 'path': bad, 'files': []}]}
                self.assertFalse(valid_backup_inventory(tampered), bad)

    def test_v3_restore_rejects_symlinked_component_when_supported(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            root = Path(folder)
            home, data = layout(root)
            WorkbenchStore(data / 'bids.db')
            SecurityStore(data / 'security.db')
            attachment_root = home / 'attachments'
            attachment_root.mkdir()
            snapshot = backup(root / 'backups', core_files(data))
            outside = root / 'outside.pdf'
            outside.write_bytes(b'%PDF-1.4 outside')
            link = snapshot / 'components' / 'attachments' / 'escape.pdf'
            try:
                link.symlink_to(outside)
            except (OSError, NotImplementedError):
                return
            with self.assertRaisesRegex(ValueError, '符号链接'):
                verify_snapshot(snapshot)
            with self.assertRaisesRegex(ValueError, '符号链接'):
                restore(snapshot, root / 'never-published')
            self.assertFalse((root / 'never-published').exists())

    def test_legacy_v1_and_v2_snapshots_still_verify_and_restore(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            root = Path(folder)
            source = root / 'source'
            data = source / 'data'
            data.mkdir(parents=True)
            store = WorkbenchStore(data / 'bids.db')
            key, _ = store.upsert_project({'title': '旧格式公告', 'url': 'https://official.example/legacy'})
            security = SecurityStore(data / 'security.db')
            security.create_user('admin', 'long-test-password-123', 'admin')
            session, _ = security.authenticate('admin', 'long-test-password-123', 'test')
            with closing(sqlite3.connect(data / 'alerts.db')) as db, db:
                db.execute('CREATE TABLE alert_contacts(id INTEGER PRIMARY KEY, enabled INTEGER NOT NULL, '
                           'revision INTEGER NOT NULL DEFAULT 1)')
                db.execute('INSERT INTO alert_contacts(id, enabled) VALUES (1, 1)')
                db.execute('CREATE TABLE alert_events(channel TEXT, status TEXT, reason TEXT, updated_at TEXT)')
                db.execute("INSERT INTO alert_events VALUES ('email','processing','', '')")
                db.execute('CREATE TABLE alert_creations(id INTEGER PRIMARY KEY)')
            for fmt in (1, 2):
                snapshot = root / f'legacy-format-{fmt}'
                snapshot.mkdir()
                names = ['bids.db', 'security.db'] + (['alerts.db'] if fmt == 2 else [])
                files = {}
                for name in names:
                    shutil.copyfile(data / name, snapshot / name)
                    files[name] = {'sha256': digest(snapshot / name),
                                   'bytes': (snapshot / name).stat().st_size, 'counts': {}}
                manifest = {'format': fmt, 'files': files}
                (snapshot / 'manifest.json').write_text(json.dumps(manifest), encoding='utf-8')
                self.assertTrue(valid_backup_inventory(manifest))
                self.assertEqual(verify_snapshot(snapshot)['format'], fmt)
                destination = root / f'restored-{fmt}'
                output = io.StringIO()
                with contextlib.redirect_stdout(output):
                    restored = restore(snapshot, destination)
                self.assertEqual(WorkbenchStore(restored / 'data' / 'bids.db').project(key)['title'], '旧格式公告')
                restored_security = SecurityStore(restored / 'data' / 'security.db')
                self.assertIsNone(restored_security.session(session['token']))
                audit = [item for item in restored_security.audit_events(10) if item['action'] == 'restore']
                self.assertEqual(len(audit), 1)
                self.assertIn('missing', audit[0]['target'])
                self.assertFalse((restored / 'attachments').exists())
                self.assertFalse((restored / 'components').exists())
                if fmt == 2:
                    with closing(sqlite3.connect(restored / 'data' / 'alerts.db')) as db:
                        self.assertEqual(db.execute('SELECT enabled FROM alert_contacts').fetchall(), [(0,)])
                        self.assertEqual(db.execute('SELECT status, reason FROM alert_events').fetchall(),
                                         [('uncertain', '快照恢复，先前处理结果待核实')])
                self.assertIn(snapshot.name, output.getvalue())

    def test_search_index_tracks_edits_and_policy_visibility(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            store = WorkbenchStore(Path(folder) / 'bids.db')
            key, _ = store.upsert_project({'title': '服务器维护采购公告', 'url': 'https://official.example/1'})
            self.assertEqual(store.search(q='服务器')['total'], 1)
            store.edit_project(key, {'title': '空调设备采购公告'})
            self.assertEqual(store.search(q='服务器')['total'], 0)
            self.assertEqual(store.search(q='空调设备')['total'], 1)
            store.edit_project(key, {'notice_type': '中标结果'})
            self.assertEqual(store.search(q='空调设备')['total'], 0)

    def test_source_counts_follow_visibility_without_losing_associations(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            store = WorkbenchStore(Path(folder) / 'bids.db')
            key, _ = store.upsert_project({'title': '设备采购公告', 'url': 'https://official.example/1'})
            with store.connection() as db:
                db.execute("INSERT INTO workbench_sources(id) VALUES ('official')")
                db.execute("INSERT INTO project_sources VALUES ('official',?)", (key,))
                self.assertEqual(db.execute('SELECT stored_count FROM workbench_sources').fetchone()[0], 1)
            store.edit_project(key, {'notice_type': '中标结果'})
            with store.connection() as db:
                self.assertEqual(db.execute('SELECT stored_count FROM workbench_sources').fetchone()[0], 0)
                self.assertEqual(db.execute('SELECT count(*) FROM project_sources').fetchone()[0], 1)

    def test_concurrent_lead_edits_do_not_overwrite_each_other(self):
        from concurrent.futures import ThreadPoolExecutor
        from apps.workbench.bidmonitor_workbench.storage.workbench import ConflictError
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            store = WorkbenchStore(Path(folder) / 'bids.db')
            key, _ = store.upsert_project({'title': '设备采购公告', 'url': 'https://official.example/1'})
            lead, _ = store.create_lead(key)

            def update(stage):
                try:
                    store.update_lead(lead, {'stage': stage}, 1)
                    return 'saved'
                except ConflictError:
                    return 'conflict'

            with ThreadPoolExecutor(max_workers=2) as pool:
                results = list(pool.map(update, ['已联系', '准备投标']))
            self.assertEqual(sorted(results), ['conflict', 'saved'])
            self.assertEqual(store.project(key)['lead']['version'], 2)

    def test_backup_disk_pressure_preserves_previous_snapshots(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            root = Path(folder)
            home, data = layout(root)
            WorkbenchStore(data / 'bids.db')
            SecurityStore(data / 'security.db')
            snapshots = root / 'backups'
            snapshots.mkdir()
            marker = snapshots / 'existing.txt'
            marker.write_text('preserve')
            with patch('apps.workbench.bidmonitor_workbench.manage.shutil.disk_usage', return_value=Mock(free=0)):
                with self.assertRaisesRegex(ValueError, '磁盘空间不足'):
                    backup(snapshots, core_files(data))
            self.assertEqual(marker.read_text(), 'preserve')
            self.assertEqual(list(snapshots.glob('snapshot-*')), [])


if __name__ == '__main__':
    unittest.main()
