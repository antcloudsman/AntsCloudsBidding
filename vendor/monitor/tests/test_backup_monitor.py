import json
import os
import shutil
import sqlite3
import tempfile
import time
import unittest
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path

from apps.workbench.bidmonitor_workbench.manage import backup, verify_snapshot
from apps.workbench.bidmonitor_workbench.ops import recent_backup
from apps.workbench.bidmonitor_workbench.security import SecurityStore
from apps.workbench.bidmonitor_workbench.storage.workbench import WorkbenchStore


def make_v3_workspace(root):
    home = root / 'home'
    data = home / 'data'
    data.mkdir(parents=True)
    WorkbenchStore(data / 'bids.db')
    SecurityStore(data / 'security.db')
    customer = data / 'customer_access.db'
    with closing(sqlite3.connect(customer)) as db, db:
        db.execute('CREATE TABLE customers(id TEXT)')
        db.execute("INSERT INTO customers VALUES ('c1')")
    priority = root / 'priority'
    priority.mkdir()
    with closing(sqlite3.connect(priority / 'pilot.db')) as db, db:
        db.execute('CREATE TABLE observations(project TEXT)')
        db.execute("INSERT INTO observations VALUES ('p1')")
    with closing(sqlite3.connect(priority / 'pilot.db.pages')) as db, db:
        db.execute('CREATE TABLE listing_pages(url TEXT)')
        db.execute("INSERT INTO listing_pages VALUES ('https://official.example/list')")
    attachments = home / 'attachments'
    (attachments / 'ab').mkdir(parents=True)
    (attachments / 'ab' / 'abc.pdf').write_bytes(b'%PDF-1.7 attachment body')
    return {
        'home': home, 'data': data,
        'files': {'bids.db': data / 'bids.db', 'security.db': data / 'security.db'},
        'customer': customer, 'priority': priority / 'pilot.db', 'attachments': attachments,
    }


def make_v3_backup(root):
    layout = make_v3_workspace(root)
    snapshot = backup(root / 'backups', layout['files'], customer_access_db=layout['customer'],
                      priority_db=layout['priority'], attachments_root=layout['attachments'])
    return layout, snapshot


def component(manifest, name):
    return next(item for item in manifest['components'] if item['name'] == name)


class BackupMonitorV3Tests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        _, self.snapshot = make_v3_backup(self.root)
        self.now = time.time() + 1
        self.manifest = json.loads((self.snapshot / 'manifest.json').read_text(encoding='utf-8'))

    def clone(self, name):
        """Copy the snapshot into an isolated backup root so one case cannot mask another."""
        root = self.root / ('case-' + name)
        target = root / self.snapshot.name
        shutil.copytree(self.snapshot, target)
        return root, target

    def test_complete_v3_snapshot_passes(self):
        self.assertTrue(recent_backup(self.snapshot.parent, self.now))
        manifest = verify_snapshot(self.snapshot)
        self.assertEqual(manifest['format'], 3)
        names = {item['name'] for item in manifest['components']}
        self.assertEqual(names, {'attachments', 'customer_access.db', 'priority_pilot'})

    def test_missing_or_truncated_sqlite_component_fails(self):
        for case, mutate in (
            ('missing', lambda path: path.unlink()),
            ('short', lambda path: path.write_bytes(path.read_bytes()[:-10])),
            ('long', lambda path: path.write_bytes(path.read_bytes() + b'xx')),
        ):
            root, snapshot = self.clone(case)
            target = snapshot / 'components' / 'customer_access.db'
            mutate(target)
            self.assertFalse(recent_backup(root, self.now), case)

    def test_missing_or_short_tree_files_fail(self):
        attachment = component(self.manifest, 'attachments')
        relative = attachment['files'][0]['path']
        for case, mutate in (
            ('missing-tree-file', lambda path: path.unlink()),
            ('short-tree-file', lambda path: path.write_bytes(path.read_bytes()[:-1])),
        ):
            root, snapshot = self.clone(case)
            mutate(snapshot / 'components' / 'attachments' / relative)
            self.assertFalse(recent_backup(root, self.now), case)
        # Missing priority component file inside its tree fails too.
        root, snapshot = self.clone('missing-priority')
        (snapshot / 'components' / 'priority_pilot' / 'pilot.db.pages').unlink()
        self.assertFalse(recent_backup(root, self.now))

    def test_missing_component_directory_fails(self):
        root, snapshot = self.clone('missing-dir')
        shutil.rmtree(snapshot / 'components' / 'attachments')
        self.assertFalse(recent_backup(root, self.now))

    def test_symlinked_component_or_member_is_rejected(self):
        root, snapshot = self.clone('symlink-tree-member')
        attachment = component(self.manifest, 'attachments')
        relative = attachment['files'][0]['path']
        member = snapshot / 'components' / 'attachments' / relative
        original = root / 'moved-attachment.pdf'
        original.write_bytes(member.read_bytes())
        member.unlink()
        try:
            member.symlink_to(original)
        except (OSError, NotImplementedError):
            return  # creating symlinks needs extra privileges on some Windows hosts
        self.assertFalse(recent_backup(root, self.now))

        root, snapshot = self.clone('symlink-component-dir')
        external = root / 'external-attachments'
        shutil.copytree(snapshot / 'components' / 'attachments', external)
        shutil.rmtree(snapshot / 'components' / 'attachments')
        link = snapshot / 'components' / 'attachments'
        try:
            link.symlink_to(external, target_is_directory=True)
        except (OSError, NotImplementedError):
            return
        self.assertFalse(recent_backup(root, self.now))

    def test_extra_symlink_inside_tree_component_is_rejected(self):
        root, snapshot = self.clone('symlink-extra')
        tree = snapshot / 'components' / 'attachments'
        try:
            (tree / 'sneaky-link').symlink_to(tree / 'ab' / 'abc.pdf')
        except (OSError, NotImplementedError):
            return
        self.assertFalse(recent_backup(root, self.now))

    def test_traversal_component_manifest_is_rejected(self):
        root, snapshot = self.clone('traversal')
        manifest = dict(self.manifest)
        components = [dict(item) for item in self.manifest['components']]
        for item in components:
            if item['kind'] == 'sqlite':
                item['path'] = '../outside.db'
        manifest['components'] = components
        (snapshot / 'manifest.json').write_text(json.dumps(manifest), encoding='utf-8')
        self.assertFalse(recent_backup(root, self.now))

    def test_monitor_checks_sizes_but_does_not_recompute_sha256(self):
        root, snapshot = self.clone('same-size-corruption')
        customer = snapshot / 'components' / 'customer_access.db'
        original = customer.read_bytes()
        customer.write_bytes(bytes([original[0] ^ 0xff]) + original[1:])
        self.assertEqual(customer.stat().st_size, len(original))
        # Same-size content corruption is left for verify-backup (sha256), not the monitor.
        self.assertTrue(recent_backup(root, self.now))
        with self.assertRaisesRegex(ValueError, '校验失败'):
            verify_snapshot(snapshot)

    def test_v1_and_v2_inventories_keep_working(self):
        # Format 1/2 have no components and only check declared files and sizes.
        for fmt, names in ((1, ('bids.db', 'security.db')),
                           (2, ('bids.db', 'security.db', 'alerts.db'))):
            root = self.root / f'legacy-{fmt}'
            snap = root / 'snapshot-legacy'
            snap.mkdir(parents=True)
            files = {}
            for name in names:
                (snap / name).write_bytes(b'abc')
                files[name] = {'bytes': 3, 'sha256': '0' * 64}
            manifest = {'format': fmt, 'created_at': datetime.now(timezone.utc).isoformat(),
                        'files': files}
            (snap / 'manifest.json').write_text(json.dumps(manifest), encoding='utf-8')
            self.assertTrue(recent_backup(root, time.time() + 1), fmt)
            (snap / names[-1]).write_bytes(b'a')
            self.assertFalse(recent_backup(root, time.time() + 1), fmt)

        # Format 3 without valid components is rejected even when base files exist.
        root = self.root / 'bad-v3'
        snap = root / 'snapshot-bad'
        snap.mkdir(parents=True)
        for name in ('bids.db', 'security.db'):
            (snap / name).write_bytes(b'abc')
        manifest = {'format': 3, 'created_at': datetime.now(timezone.utc).isoformat(),
                    'files': {'bids.db': {'bytes': 3}, 'security.db': {'bytes': 3}},
                    'components': [{'name': 'x', 'kind': 'sqlite', 'path': '../escaped.db',
                                    'sha256': 'a' * 64, 'bytes': 3}]}
        (snap / 'manifest.json').write_text(json.dumps(manifest), encoding='utf-8')
        self.assertFalse(recent_backup(root, time.time() + 1))


if __name__ == '__main__':
    unittest.main()
