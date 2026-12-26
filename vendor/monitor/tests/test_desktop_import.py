"""Desktop-to-workbench source migration."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from apps.workbench.bidmonitor_workbench.manage import import_desktop
from apps.workbench.bidmonitor_workbench.storage.workbench import WorkbenchStore

CONFIG = {
    'enabled_sites': ['chinabidding', 'dlzb'],
    'custom_sites': [{'name': '自建采购网', 'url': 'https://custom.example.com/notices/'}],
}


class ImportDesktopTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.desktop = Path(self.tmp.name) / 'desktop'
        self.desktop.mkdir()
        (self.desktop / 'user_config.json').write_text(json.dumps(CONFIG, ensure_ascii=False), encoding='utf-8')
        self.db = Path(self.tmp.name) / 'bids.db'

    def tearDown(self):
        self.tmp.cleanup()

    def run_import(self, **kwargs):
        # The maintained catalogue must not decide this test's duplicates.
        with patch('apps.workbench.bidmonitor_workbench.collectors.collection.catalogue', return_value=[]):
            return import_desktop(self.desktop, self.db, **kwargs)

    def test_dry_run_reports_without_writing(self):
        report = self.run_import(dry_run=True)
        self.assertEqual(report['would_add'], 3)
        self.assertFalse(self.db.exists(), 'dry-run must not create or migrate the database')
        store = WorkbenchStore(self.db)
        self.assertEqual(len(store.setting('custom_sources', [])), 0)

    def test_dry_run_reads_existing_sources_without_migrating(self):
        import sqlite3
        from contextlib import closing
        self.db.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(self.db)) as db, db:
            db.execute('CREATE TABLE workbench_settings(key TEXT PRIMARY KEY, value TEXT)')
            db.execute('INSERT INTO workbench_settings VALUES (?,?)',
                       ('custom_sources', json.dumps([{'id': 'existing-custom', 'name': '自建采购网',
                                                       'url': 'https://custom.example.com/notices/'}])))
        before = self.db.read_bytes()
        report = self.run_import(dry_run=True)
        self.assertEqual(report['duplicates'], 1)
        self.assertEqual(report['would_add'], 2)
        self.assertEqual(self.db.read_bytes(), before, 'dry-run must not alter an existing database')

    def test_imported_sources_start_disabled_with_provenance(self):
        report = self.run_import()
        self.assertEqual(report['added'], 3)
        store = WorkbenchStore(self.db)
        rows = {source['name']: source for source in store.setting('custom_sources', [])}
        self.assertIn('自建采购网', rows)
        with store.connection() as db:
            health = {row['id']: row for row in db.execute('SELECT * FROM workbench_sources')}
        imported = [row for row in health.values() if row['origin'] == 'customer']
        self.assertEqual(len(imported), 3)
        self.assertTrue(all(not row['enabled'] for row in imported))
        self.assertIn('添加栏目', imported[0]['message'])
        self.assertTrue(any('自建采购网' in name for name in report['names']))

    def test_second_import_is_idempotent(self):
        self.run_import()
        report = self.run_import()
        self.assertEqual(report['added'], 0)
        self.assertEqual(report['duplicates'], 3)

    def test_missing_config_is_reported(self):
        with self.assertRaises(ValueError):
            import_desktop(Path(self.tmp.name) / 'nowhere', self.db)


if __name__ == '__main__':
    unittest.main()
