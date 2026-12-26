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
from apps.workbench.bidmonitor_workbench.priority_collector import APP_ID, open_state, recover


PAYLOAD = {'rows': [{'url': 'https://school.example.cn/notices/1',
                     'title': '设备采购公告', 'published_at': '2026-12-20 09:00'}],
           'head': ['https://school.example.cn/notices/1'], 'status': 'success', 'seen': 1000,
           'cursor': {'last': 'one'}, 'warnings': [], 'existing': [], 'began': 900, 'pages': 1,
           'retry_after': 0}


class PriorityRecoverTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.state = self.root / 'state' / 'pilot.db'
        self.url = 'https://school.example.cn/purchase/'
        with closing(open_state(self.state)) as db, db:
            self.insert(db, self.url, 'college', '采购', status='needs_manual',
                        pending=json.dumps(PAYLOAD, ensure_ascii=False), failures=5, write_retries=5,
                        due=100.0)

    def insert(self, db, url, source_id, name, *, status='pending', pending=None, failures=0,
               write_retries=0, due=200.0):
        db.execute('''INSERT INTO channels(url,source_id,name,host,status,pending,failures,
                      write_retries,due,message) VALUES(?,?,?,?,?,?,?,?,?,?)''',
                   (url, source_id, name, 'school.example.cn', status, pending, failures,
                    write_retries, due, '原始批次已保留'))

    def row(self, url):
        with closing(sqlite3.connect(self.state)) as db:
            db.row_factory = sqlite3.Row
            return dict(db.execute('SELECT * FROM channels WHERE url=?', (url,)).fetchone())

    def test_retry_rearms_pending_and_keeps_preserved_batch(self):
        result = recover(self.state, url=self.url, action='retry', now=5000)
        self.assertEqual(result['action'], 'retry')
        self.assertEqual(result['channels'], [{'url': self.url, 'source_id': 'college', 'deadletter': None}])
        row = self.row(self.url)
        self.assertEqual(row['status'], 'pending')
        self.assertEqual(row['due'], 5000)
        self.assertEqual(row['write_retries'], 0)
        self.assertEqual(row['pending'], json.dumps(PAYLOAD, ensure_ascii=False))
        self.assertEqual(row['failures'], 5)

    def test_drop_writes_private_deadletter_before_clearing_pending(self):
        directory = self.root / 'dead-letters'
        result = recover(self.state, url=self.url, action='drop', deadletter_dir=directory, now=1700000000.25)
        entry = result['channels'][0]
        self.assertEqual(entry['url'], self.url)
        path = Path(entry['deadletter'])
        self.assertEqual(path.parent, directory.resolve())
        self.assertTrue(path.name.startswith('deadletter-'))
        self.assertTrue(path.name.endswith('.json'))
        self.assertIn('20231114T221320', path.name)  # UTC timestamp embedded in the file name
        self.assertRegex(path.name, r'-[0-9a-f]{12}\.json$')
        dead = json.loads(path.read_text(encoding='utf-8'))
        self.assertEqual(dead['url'], self.url)
        self.assertEqual(dead['source_id'], 'college')
        self.assertEqual(dead['pending'], PAYLOAD)
        row = self.row(self.url)
        self.assertIsNone(row['pending'])
        self.assertEqual((row['status'], row['due'], row['write_retries'], row['failures']),
                         ('pending', 1700000000.25, 0, 0))
        if os.name == 'posix':
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            self.assertEqual(directory.stat().st_mode & 0o777, 0o700)
            self.assertEqual(directory.parent.stat().st_mode & 0o777, 0o700)

    def test_drop_uses_default_deadletter_directory(self):
        result = recover(self.state, url=self.url, action='drop', now=5000)
        path = Path(result['channels'][0]['deadletter'])
        self.assertEqual(path.parent, self.state.parent.resolve() / 'deadletter')
        self.assertTrue(path.is_file())
        self.assertIsNone(self.row(self.url)['pending'])

    def test_drop_without_pending_writes_no_file(self):
        other = 'https://school.example.cn/empty/'
        with closing(sqlite3.connect(self.state)) as db, db:
            self.insert(db, other, 'college', '空栏目', status='needs_manual', pending=None)
        result = recover(self.state, url=other, action='drop', deadletter_dir=self.root / 'dl', now=5000)
        self.assertIsNone(result['channels'][0]['deadletter'])
        self.assertFalse((self.root / 'dl').exists())
        row = self.row(other)
        self.assertEqual((row['status'], row['pending'], row['write_retries'], row['failures']),
                         ('pending', None, 0, 0))

    def test_all_only_touches_needs_manual_rows(self):
        pending_url = 'https://school.example.cn/locked/'
        locked_url = 'https://school.example.cn/transient/'
        with closing(sqlite3.connect(self.state)) as db, db:
            self.insert(db, pending_url, 'college', '待重试', status='needs_manual',
                        pending=json.dumps({'rows': [], 'marker': 'pending'}), failures=2, write_retries=5)
            self.insert(db, locked_url, 'college', '锁等待', status='write_retry',
                        pending=json.dumps({'rows': [], 'marker': 'locked'}), failures=1, write_retries=0)
        result = recover(self.state, all_channels=True, action='retry', now=8000)
        self.assertEqual({item['url'] for item in result['channels']}, {self.url, pending_url})
        self.assertEqual(self.row(locked_url)['status'], 'write_retry')
        self.assertEqual(self.row(locked_url)['write_retries'], 0)
        self.assertIsNotNone(self.row(locked_url)['pending'])
        # Repeating the command is a no-op: no row remains in needs_manual.
        again = recover(self.state, all_channels=True, action='retry', now=8001)
        self.assertEqual(again['channels'], [])

    def test_all_drop_writes_distinct_deadletters(self):
        pending_url = 'https://school.example.cn/second/'
        with closing(sqlite3.connect(self.state)) as db, db:
            self.insert(db, pending_url, 'college', '第二栏目', status='needs_manual',
                        pending=json.dumps({'rows': [{'url': 'https://school.example.cn/n/2'}]}))
        directory = self.root / 'dl'
        result = recover(self.state, all_channels=True, action='drop', deadletter_dir=directory, now=9000)
        paths = {item['url']: Path(item['deadletter']) for item in result['channels']}
        self.assertEqual(set(paths), {self.url, pending_url})
        self.assertNotEqual(paths[self.url], paths[pending_url])
        self.assertTrue(all(path.is_file() for path in paths.values()))
        self.assertIsNone(self.row(self.url)['pending'])
        self.assertIsNone(self.row(pending_url)['pending'])

    def test_wrong_status_missing_url_and_invalid_arguments(self):
        with closing(sqlite3.connect(self.state)) as db, db:
            self.insert(db, 'https://school.example.cn/ok/', 'college', '正常', status='success')
        with self.assertRaisesRegex(ValueError, 'success'):
            recover(self.state, url='https://school.example.cn/ok/', action='retry')
        self.assertEqual(self.row('https://school.example.cn/ok/')['status'], 'success')
        with self.assertRaisesRegex(ValueError, '不存在'):
            recover(self.state, url='https://school.example.cn/missing/', action='retry')
        for kwargs in ({}, {'url': self.url, 'all_channels': True}, {'all_channels': False}):
            with self.assertRaises(ValueError):
                recover(self.state, **kwargs)
        with self.assertRaisesRegex(ValueError, 'retry 或 drop'):
            recover(self.state, url=self.url, action='delete')
        self.assertEqual(self.row(self.url)['status'], 'needs_manual')

    def test_rejects_non_pilot_databases_before_any_write(self):
        plain = self.root / 'business.db'
        with closing(sqlite3.connect(plain)) as db, db:
            db.execute('CREATE TABLE channels(url TEXT, status TEXT, pending TEXT)')
            db.execute("INSERT INTO channels VALUES('u','needs_manual','{}')")
        with self.assertRaisesRegex(ValueError, 'application_id'):
            recover(plain, url='u', action='retry')
        with closing(sqlite3.connect(plain)) as db:
            self.assertEqual(db.execute('SELECT status FROM channels').fetchone()[0], 'needs_manual')

        foreign = self.root / 'foreign.db'
        with closing(sqlite3.connect(foreign)) as db, db:
            db.execute('CREATE TABLE channels(url TEXT, status TEXT, pending TEXT)')
            db.execute("INSERT INTO channels VALUES('u','needs_manual','{}')")
            db.execute('PRAGMA application_id=12345')
        with self.assertRaisesRegex(ValueError, 'application_id'):
            recover(foreign, all_channels=True, action='drop')
        with closing(sqlite3.connect(foreign)) as db:
            self.assertEqual(db.execute('SELECT status FROM channels').fetchone()[0], 'needs_manual')
        with self.assertRaisesRegex(ValueError, '不存在'):
            recover(self.root / 'missing.db', all_channels=True)

    def test_deadletter_directory_security(self):
        blocker = self.root / 'not-a-dir'
        blocker.write_bytes(b'x')
        with self.assertRaisesRegex(ValueError, '死信目录'):
            recover(self.state, url=self.url, action='drop', deadletter_dir=blocker, now=5000)
        self.assertEqual(self.row(self.url)['status'], 'needs_manual')
        self.assertIsNotNone(self.row(self.url)['pending'])
        link = self.root / 'linked-dir'
        try:
            link.symlink_to(self.root, target_is_directory=True)
        except (OSError, NotImplementedError):
            return
        with self.assertRaisesRegex(ValueError, '死信目录'):
            recover(self.state, url=self.url, action='drop', deadletter_dir=link, now=5000)
        self.assertEqual(self.row(self.url)['status'], 'needs_manual')


class PriorityRecoverCliTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.state = self.root / 'pilot.db'
        self.url = 'https://school.example.cn/purchase/'
        with closing(open_state(self.state)) as db, db:
            db.execute('''INSERT INTO channels(url,source_id,name,host,status,pending,failures,
                          write_retries,due) VALUES(?,?,?,?,?,?,?,?,?)''',
                       (self.url, 'college', '采购', 'school.example.cn', 'needs_manual',
                        json.dumps(PAYLOAD, ensure_ascii=False), 5, 5, 100.0))

    def run_cli(self, *argv):
        output = io.StringIO()
        old_umask = os.umask(0o022)
        try:
            with patch.object(sys, 'argv', ['manage', 'priority-recover', *argv]), redirect_stdout(output):
                manage.main()
        finally:
            os.umask(old_umask)
        return json.loads(output.getvalue())

    def row(self):
        with closing(sqlite3.connect(self.state)) as db:
            db.row_factory = sqlite3.Row
            return dict(db.execute('SELECT * FROM channels WHERE url=?', (self.url,)).fetchone())

    def test_cli_retry_then_drop_outputs_json(self):
        result = self.run_cli('--state', str(self.state), '--url', self.url, '--retry')
        self.assertEqual(result['action'], 'retry')
        self.assertEqual(result['channels'][0]['url'], self.url)
        self.assertEqual(self.row()['status'], 'pending')
        # Park it again, then drop through the CLI with an explicit dead-letter dir.
        with closing(sqlite3.connect(self.state)) as db, db:
            db.execute("UPDATE channels SET status='needs_manual' WHERE url=?", (self.url,))
        directory = self.root / 'letters'
        dropped = self.run_cli('--state', str(self.state), '--all', '--drop',
                               '--deadletter-dir', str(directory))
        path = Path(dropped['channels'][0]['deadletter'])
        self.assertTrue(path.is_file())
        self.assertEqual(path.parent, directory.resolve())
        row = self.row()
        self.assertEqual((row['status'], row['pending'], row['failures'], row['write_retries']),
                         ('pending', None, 0, 0))

    def test_cli_requires_selection_and_reports_errors(self):
        with self.assertRaises(SystemExit) as missing:
            self.run_cli('--state', str(self.state), '--retry')
        self.assertEqual(missing.exception.code, 2)
        with self.assertRaises(SystemExit) as unknown:
            self.run_cli('--state', str(self.state), '--url', 'https://school.example.cn/none/', '--retry')
        self.assertNotEqual(unknown.exception.code, 0)
        self.assertIn('不存在', str(unknown.exception.code))

    def test_cli_rejects_wrong_channel_state(self):
        with closing(sqlite3.connect(self.state)) as db, db:
            db.execute("UPDATE channels SET status='write_retry' WHERE url=?", (self.url,))
        with self.assertRaises(SystemExit) as wrong:
            self.run_cli('--state', str(self.state), '--url', self.url, '--retry')
        self.assertNotEqual(wrong.exception.code, 0)
        self.assertIn('write_retry', str(wrong.exception.code))
        self.assertEqual(self.row()['status'], 'write_retry')

    def test_cli_rejects_non_pilot_state(self):
        foreign = self.root / 'foreign.db'
        with closing(sqlite3.connect(foreign)) as db, db:
            db.execute('CREATE TABLE channels(url TEXT)')
        with self.assertRaises(SystemExit) as error:
            self.run_cli('--state', str(foreign), '--url', self.url, '--retry')
        self.assertNotEqual(error.exception.code, 0)
        self.assertIn('application_id', str(error.exception.code))


if __name__ == '__main__':
    unittest.main()
