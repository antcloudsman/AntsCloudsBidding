import sqlite3
import tempfile
import unittest
from contextlib import closing
from pathlib import Path

from apps.workbench.bidmonitor_workbench.collectors.templates import TEMPLATE_VERSION, instantiate, templates
from apps.workbench.bidmonitor_workbench.storage.workbench import WorkbenchStore

CHANNEL_TABLES = ('source_channels', 'channel_revisions', 'channel_probes', 'channel_health',
                  'project_channels', 'detail_jobs', 'project_attachments', 'usage_daily', 'round_channels')
SOURCE_COLUMNS = ('config', 'origin', 'template_id', 'template_version', 'owner_user_id', 'version', 'updated_at')


class ChannelSchemaTests(unittest.TestCase):
    def test_migration_adds_channel_tables_and_source_columns(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'bids.db'
            WorkbenchStore(path)
            with closing(sqlite3.connect(path)) as db:
                tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
                self.assertTrue(set(CHANNEL_TABLES) <= tables)
                columns = {row[1] for row in db.execute('PRAGMA table_info(workbench_sources)')}
                self.assertTrue(set(SOURCE_COLUMNS) <= columns)
                versions = db.execute("SELECT count(*) FROM schema_migrations WHERE version='channels-v1'").fetchone()[0]
                self.assertEqual(versions, 1)

    def test_reopening_store_is_idempotent(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / 'bids.db'
            WorkbenchStore(path)
            WorkbenchStore(path)
            with closing(sqlite3.connect(path)) as db:
                versions = db.execute("SELECT count(*) FROM schema_migrations WHERE version='channels-v1'").fetchone()[0]
                self.assertEqual(versions, 1)


class TemplateTests(unittest.TestCase):
    def test_verified_priority_channels_are_templates(self):
        rows = templates()
        self.assertEqual(len(rows), 20)
        self.assertEqual(len({row['id'] for row in rows}), 20)
        for row in rows:
            self.assertEqual(row['version'], TEMPLATE_VERSION)
            self.assertTrue(row['hosts'])
            self.assertTrue(row['provenance']['source_id'])
            channel = row['channels'][0]
            self.assertTrue(channel['url'].startswith(('http://', 'https://')))
            self.assertTrue(channel['list']['row'])
            self.assertTrue(channel['list']['link'])
            self.assertIn(channel['pagination']['mode'], ('link', 'head_only'))

    def test_instantiate_returns_independent_copy(self):
        template = templates()[0]
        source = instantiate(template)
        self.assertEqual(source['origin'], 'template')
        self.assertEqual(source['template_id'], template['id'])
        self.assertEqual(source['template_version'], template['version'])
        self.assertNotEqual(instantiate(template)['id'], instantiate(template)['id'])
        source['channels'][0]['label'] = 'changed'
        self.assertNotEqual(template['channels'][0]['label'], 'changed')

    def test_instantiate_rejects_a_template_without_channels(self):
        with self.assertRaises(ValueError):
            instantiate({'id': 'tpl-empty', 'version': '1', 'name': '空模板', 'channels': []})


if __name__ == '__main__':
    unittest.main()

