"""Detail queue leases, attachment storage/retry/quota and the unlock gate around them."""
import contextlib
import hashlib
import os
import sqlite3
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from apps.workbench.bidmonitor_workbench.collectors import detail_service as module
from apps.workbench.bidmonitor_workbench.collectors.detail import extract_fields
from apps.workbench.bidmonitor_workbench.collectors.detail_service import (
    AttachmentRejected, AttachmentRetryable, DetailService, OLE_MAGIC, download_attachment)
from apps.workbench.bidmonitor_workbench.storage import details as store_details
from apps.workbench.bidmonitor_workbench.storage.migrations import migrate_details
from apps.workbench.bidmonitor_workbench.storage.workbench import WorkbenchStore

NOTICE = {'title': '实验室设备采购公告', 'url': 'https://example.com/notice/1.html',
          'published_at': '2026-12-01', 'source': '示例采购网'}
CONTENT = ('一、项目基本情况\n项目编号：ABC-2026-001\n采购人名称：示例单位\n'
           '预算金额：120 万元\n投标截止时间：2026年12月20日 09:30')
DETAIL = {'content': CONTENT, **extract_fields(CONTENT),
          'attachments': [{'name': '招标文件.pdf', 'url': 'https://example.com/files/a.pdf'}]}
UTC = timezone.utc


class FakeResponse:
    def __init__(self, body=b'', status_code=200, headers=None, chunks=None):
        self.body = body
        self.status_code = status_code
        self.headers = {'Content-Type': 'application/pdf'} if headers is None else headers
        self._chunks = chunks

    def raise_for_status(self):
        pass

    def iter_content(self, size):
        if self._chunks is not None:
            yield from self._chunks
        else:
            yield self.body

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class FakeSession:
    def __init__(self, responses):
        self.responses = list(responses)
        self.calls = []

    def get(self, url, **kwargs):
        self.calls.append((url, kwargs))
        item = self.responses.pop(0) if len(self.responses) > 1 else self.responses[0]
        if isinstance(item, Exception):
            raise item
        return item

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


@contextlib.contextmanager
def patched_public(session, public=None):
    with patch.object(module, 'public_session', lambda: session), \
            patch.object(module, 'public_url', public or (lambda url: url)):
        yield


def files_under(root):
    return [path for path in Path(root).rglob('*') if path.is_file()]


def valid_body(suffix):
    return {
        '.pdf': (b'%PDF-1.7 test', 'application/pdf'),
        '.doc': (OLE_MAGIC + b'doc body', 'application/msword'),
        '.xls': (OLE_MAGIC + b'xls body', 'application/vnd.ms-excel'),
        '.docx': (b'PK\x03\x04docx body',
                  'application/vnd.openxmlformats-officedocument.wordprocessingml.document'),
        '.xlsx': (b'PK\x03\x04xlsx body',
                  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'),
        '.zip': (b'PK\x03\x04zip body', 'application/zip'),
        '.rar': (b'Rar!\x1a\x07\x00rar body', 'application/vnd.rar'),
    }[suffix]


class DetailPipelineTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.home = Path(self.tmp.name) / 'home'
        self.data = self.home / 'data'
        self.data.mkdir(parents=True)
        self.store = WorkbenchStore(self.data / 'bids.db')
        self.key, _ = self.store.upsert_project(NOTICE)

    def tearDown(self):
        self.tmp.cleanup()

    def test_detail_is_stored_and_attachments_queued(self):
        stored = {'path': str(self.home / 'attachments' / 'ab' / 'a.pdf'),
                  'storage_key': 'ab/a.pdf', 'sha256': 'b' * 64, 'size': 9,
                  'content_type': 'application/pdf'}
        service = DetailService(self.store, fetcher=lambda url: DETAIL,
                                downloader=lambda url, root: stored, root=self.home / 'attachments')
        service.tick()
        project = self.store.project(self.key)
        self.assertEqual(project['detail_status'], 'ready')
        self.assertIn('ABC-2026-001', project['content'])
        self.assertEqual(project['project_no'], 'ABC-2026-001')
        self.assertEqual(project['budget'], '120 万元')
        attachments = store_details.list_attachments(self.store, self.key)
        self.assertEqual([row['name'] for row in attachments], ['招标文件.pdf'])
        self.assertEqual(attachments[0]['status'], 'done')
        self.assertEqual(attachments[0]['storage_key'], 'ab/a.pdf')
        usage = store_details.attachment_usage(self.store)
        self.assertEqual((usage['count'], usage['bytes']), (1, 9))

    def test_failed_detail_is_retried_three_times_then_stored_as_error(self):
        def boom(url):
            raise ValueError('未获取到可用公告正文')
        service = DetailService(self.store, fetcher=boom, downloader=lambda url, root: None,
                                root=self.home / 'attachments')
        for _ in range(3):
            with self.store.connection() as db:
                db.execute("UPDATE detail_jobs SET next_at=NULL WHERE project_id=?", (self.key,))
            service.tick()
        job = store_details.job_state(self.store, self.key)
        self.assertEqual(job['state'], 'failed')
        self.assertEqual(job['attempts'], 3)
        self.assertEqual(self.store.project(self.key)['detail_status'], 'pending')

    def test_download_writes_a_content_addressed_file(self):
        root = self.home / 'attachments'
        session = FakeSession([FakeResponse(b'%PDF-1.4 test')])
        with patched_public(session):
            stored = download_attachment('https://example.com/files/a.pdf', root)
        target = Path(stored['path'])
        self.assertTrue(target.is_file())
        self.assertEqual(target.read_bytes(), b'%PDF-1.4 test')
        digest = hashlib.sha256(b'%PDF-1.4 test').hexdigest()
        self.assertEqual(stored['sha256'], digest)
        self.assertEqual(stored['storage_key'], f'{digest[:2]}/{digest}.pdf')
        self.assertEqual(target.parent.name, stored['sha256'][:2])
        self.assertEqual(session.calls[0][1]['allow_redirects'], False)

    def test_disallowed_attachment_types_are_rejected_before_any_request(self):
        root = self.home / 'attachments'
        session = FakeSession([FakeResponse(b'%PDF-1.4 test')])
        with patched_public(session):
            for url in ('https://example.com/page.html', 'https://example.com/image.svg',
                        'https://example.com/tool.exe'):
                with self.assertRaises(AttachmentRejected):
                    download_attachment(url, root)
        self.assertEqual(session.calls, [])

    def test_daily_detail_budget_blocks_further_queueing(self):
        service = DetailService(self.store, fetcher=lambda url: DETAIL,
                                downloader=lambda url, root: None, root=self.home / 'attachments',
                                queue_batch=5)
        store_details.count_detail(self.store, store_details.DAILY_DETAIL_LIMIT)
        self.assertEqual(store_details.detail_budget_left(self.store), 0)
        service.tick()
        self.assertIsNone(store_details.job_state(self.store, self.key))

    def test_unlocked_download_marks_the_project_attachment_list(self):
        service = DetailService(self.store, fetcher=lambda url: DETAIL,
                                downloader=lambda url, root: {
                                    'path': str(self.home / 'attachments' / 'ab' / 'a.pdf'),
                                    'sha256': 'a' * 64, 'size': 12,
                                    'content_type': 'application/pdf'},
                                root=self.home / 'attachments')
        service.tick()
        service.tick()
        rows = store_details.list_attachments(self.store, self.key)
        self.assertEqual(rows[0]['status'], 'done')
        project = self.store.project(self.key)
        self.assertEqual(project['attachments'][0]['name'], '招标文件.pdf')


class DetailLeaseTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.home = Path(self.tmp.name) / 'home'
        self.data = self.home / 'data'
        self.data.mkdir(parents=True)
        self.store = WorkbenchStore(self.data / 'bids.db')
        self.key, _ = self.store.upsert_project(NOTICE)

    def tearDown(self):
        self.tmp.cleanup()

    def test_claim_sets_lease_and_another_worker_gets_nothing(self):
        store_details.enqueue(self.store, [self.key])
        now = datetime(2026, 12, 23, 12, 0, tzinfo=UTC)
        claimed = store_details.claim(self.store, 'w1', 5, now, lease_seconds=900)
        self.assertEqual(claimed, [self.key])
        job = store_details.job_state(self.store, self.key)
        self.assertEqual(job['state'], 'running')
        self.assertEqual(job['worker_id'], 'w1')
        self.assertEqual(job['claim_count'], 1)
        self.assertEqual(job['claimed_at'], '2026-12-23T12:00:00+00:00')
        self.assertEqual(job['lease_until'], '2026-12-23T12:15:00+00:00')
        self.assertEqual(store_details.claim(self.store, 'w2', 5, now), [])
        self.assertEqual(store_details.renew(self.store, 'w1', [self.key], now + timedelta(minutes=5)),
                         1)
        self.assertEqual(store_details.job_state(self.store, self.key)['lease_until'],
                         '2026-12-23T12:20:00+00:00')
        self.assertEqual(store_details.renew(self.store, 'w2', [self.key], now), 0)

    def test_expired_lease_is_recovered_then_new_worker_completes(self):
        store_details.enqueue(self.store, [self.key])
        start = datetime(2026, 12, 23, 12, 0, tzinfo=UTC)
        self.assertEqual(store_details.claim(self.store, 'w1', 5, start, lease_seconds=900), [self.key])
        self.assertEqual(store_details.recover_expired(self.store, start + timedelta(seconds=899)), [])
        after = start + timedelta(seconds=901)
        recovered = store_details.recover_expired(self.store, after)
        self.assertEqual(recovered, [self.key])
        job = store_details.job_state(self.store, self.key)
        self.assertEqual(job['state'], 'pending')
        self.assertEqual(job['attempts'], 1)
        self.assertEqual(job['claim_count'], 1)
        self.assertEqual(job['worker_id'], None)
        self.assertEqual(job['claimed_at'], None)
        self.assertEqual(job['lease_until'], None)
        self.assertEqual(job['next_at'], '2026-12-23T12:15:01+00:00')
        self.assertEqual(job['last_error'], '任务租约过期，已回收')
        self.assertEqual(store_details.claim(self.store, 'w2', 5, after, lease_seconds=900), [self.key])
        self.assertEqual(store_details.job_state(self.store, self.key)['claim_count'], 2)
        self.assertTrue(store_details.finish(self.store, self.key, ok=True, worker_id='w2', now=after))
        done = store_details.job_state(self.store, self.key)
        self.assertEqual(done['state'], 'done')
        self.assertEqual(done['attempts'], 2)
        self.assertIsNone(done['worker_id'])
        self.assertIsNone(done['lease_until'])

    def test_lease_expiry_cap_fails_job_instead_of_looping(self):
        store_details.enqueue(self.store, [self.key])
        base = datetime(2026, 1, 1, 0, 0, tzinfo=UTC)
        for round_number in range(5):
            now = base + timedelta(seconds=round_number * 2000)
            self.assertEqual(store_details.claim(self.store, 'w', 5, now, lease_seconds=60), [self.key],
                             f'round {round_number}')
            recovered = store_details.recover_expired(self.store, now + timedelta(seconds=61), max_claims=5)
            self.assertEqual(recovered, [self.key])
            job = store_details.job_state(self.store, self.key)
            if round_number < 4:
                self.assertEqual(job['state'], 'pending')
            else:
                self.assertEqual(job['state'], 'failed')
        job = store_details.job_state(self.store, self.key)
        self.assertEqual(job['attempts'], 5)
        self.assertEqual(job['claim_count'], 5)
        self.assertEqual(job['last_error'], '任务租约过期，已回收')
        self.assertEqual(store_details.claim(self.store, 'w', 5, base + timedelta(days=1)), [])

    def test_release_worker_returns_running_jobs_without_attempt_increment(self):
        store_details.enqueue(self.store, [self.key])
        now = datetime(2026, 12, 23, 12, 0, tzinfo=UTC)
        store_details.claim(self.store, 'w1', 5, now)
        self.assertEqual(store_details.release_worker(self.store, 'w2'), 0)
        self.assertEqual(store_details.job_state(self.store, self.key)['state'], 'running')
        self.assertEqual(store_details.release_worker(self.store, 'w1'), 1)
        job = store_details.job_state(self.store, self.key)
        self.assertEqual(job['state'], 'pending')
        self.assertEqual(job['attempts'], 0)
        self.assertIsNone(job['worker_id'])
        self.assertIsNone(job['lease_until'])
        self.assertIsNone(job['next_at'])
        self.assertEqual(store_details.claim(self.store, 'w3', 5, now), [self.key])

    def test_requeue_default_and_force_semantics(self):
        second, _ = self.store.upsert_project({'title': '另一条公告', 'url': 'https://example.com/notice/2.html'})
        self.assertTrue(store_details.requeue(self.store, second))
        created = store_details.job_state(self.store, second)
        self.assertEqual((created['state'], created['attempts']), ('pending', 0))
        self.assertFalse(store_details.requeue(self.store, second))
        # done job: default does not overwrite; force resets and keeps the old body until replaced.
        store_details.enqueue(self.store, [self.key])
        now = datetime(2026, 12, 23, 12, 0, tzinfo=UTC)
        store_details.claim(self.store, 'w', 5, now)
        store_details.finish(self.store, self.key, ok=True, now=now)
        self.store.set_detail(self.key, {'content': '旧正文'})
        self.assertFalse(store_details.requeue(self.store, self.key))
        self.assertEqual(store_details.job_state(self.store, self.key)['state'], 'done')
        self.assertTrue(store_details.requeue(self.store, self.key, force=True))
        job = store_details.job_state(self.store, self.key)
        self.assertEqual((job['state'], job['attempts'], job['claim_count'], job['next_at']), ('pending', 0, 0, None))
        self.assertIsNone(job['worker_id'])
        self.assertEqual(self.store.project(self.key)['content'], '旧正文')
        # force also resets running jobs and failed attachments of that notice.
        store_details.claim(self.store, 'w', 5, now)
        self.assertEqual(store_details.job_state(self.store, self.key)['state'], 'running')
        attachment_id = store_details.add_attachments(
            self.store, self.key, [{'name': 'a.pdf', 'url': 'https://example.com/a.pdf'}])[0]
        for attempt in range(3):
            store_details.fail_attachment(self.store, attachment_id, error='timeout', retryable=True,
                                          now=now + timedelta(hours=attempt * 6))
        failed_attachment = store_details.list_attachments(self.store, self.key)[0]
        self.assertEqual((failed_attachment['status'], failed_attachment['attempts']), ('failed', 3))
        self.assertTrue(store_details.requeue(self.store, self.key, force=True))
        job = store_details.job_state(self.store, self.key)
        self.assertEqual((job['state'], job['attempts'], job['claim_count']), ('pending', 0, 0))
        self.assertIsNone(job['worker_id'])
        reset = store_details.list_attachments(self.store, self.key)[0]
        self.assertEqual((reset['status'], reset['attempts'], reset['next_at'], reset['error']),
                         ('pending', 0, None, ''))
        # a failed job without force is retried from scratch as well.
        store_details.claim(self.store, 'w', 5, now)
        for attempt in range(3):
            store_details.finish(self.store, self.key, ok=False, error='boom',
                                 now=now + timedelta(hours=attempt * 6))
            if attempt < 2:
                with self.store.connection() as db:
                    db.execute("UPDATE detail_jobs SET next_at=NULL WHERE project_id=?", (self.key,))
                store_details.claim(self.store, 'w', 5, now)
        self.assertEqual(store_details.job_state(self.store, self.key)['state'], 'failed')
        self.assertTrue(store_details.requeue(self.store, self.key))
        self.assertEqual(store_details.job_state(self.store, self.key)['state'], 'pending')
        self.assertEqual(store_details.job_state(self.store, self.key)['attempts'], 0)

    def test_attachment_backoff_retry_after_cap_and_terminal_failure(self):
        ids = store_details.add_attachments(self.store, self.key, [
            {'name': 'a.pdf', 'url': 'https://example.com/a.pdf'},
            {'name': 'b.pdf', 'url': 'https://example.com/b.pdf'},
            {'name': 'c.pdf', 'url': 'https://example.com/c.pdf'}])
        first, second, third = ids
        start = datetime(2026, 12, 23, 12, 0, tzinfo=UTC)
        result = store_details.fail_attachment(self.store, first, error='timeout', retryable=True, now=start)
        self.assertEqual((result['status'], result['attempts'], result['next_at']),
                         ('pending', 1, '2026-12-23T12:15:00+00:00'))
        result = store_details.fail_attachment(self.store, first, error='timeout', retryable=True,
                                               now=start + timedelta(minutes=15))
        self.assertEqual((result['status'], result['attempts'], result['next_at']),
                         ('pending', 2, '2026-12-23T13:15:00+00:00'))
        result = store_details.fail_attachment(self.store, first, error='timeout', retryable=True,
                                               now=start + timedelta(minutes=75))
        self.assertEqual((result['status'], result['attempts'], result['next_at']), ('failed', 3, None))
        result = store_details.fail_attachment(self.store, second, error='429', retryable=True,
                                               retry_after=120, now=start)
        self.assertEqual((result['status'], result['attempts'], result['next_at']),
                         ('pending', 1, '2026-12-23T12:02:00+00:00'))
        result = store_details.fail_attachment(self.store, second, error='429', retryable=True,
                                               retry_after=10 ** 7, now=start)
        self.assertEqual((result['status'], result['attempts'], result['next_at']),
                         ('pending', 2, '2026-12-24T12:00:00+00:00'))
        result = store_details.fail_attachment(self.store, third, error='403', retryable=False, now=start)
        self.assertEqual((result['status'], result['attempts'], result['next_at']), ('failed', 1, None))
        with self.store.connection() as db:
            rows = {row['id']: row for row in db.execute('SELECT * FROM project_attachments')}
        self.assertEqual(rows[first]['status'], 'failed')
        self.assertEqual((rows[first]['attempts'], rows[first]['next_at']), (3, None))
        self.assertEqual(rows[second]['next_at'], '2026-12-24T12:00:00+00:00')
        self.assertEqual(rows[third]['error'], '403')

    def test_concurrent_claims_do_not_take_the_same_job(self):
        keys = []
        for index in range(10):
            key, _ = self.store.upsert_project({'title': f'设备采购公告 {index}',
                                                'url': f'https://example.com/notice/{index + 10}.html'})
            keys.append(key)
        store_details.enqueue(self.store, keys)
        now = datetime(2026, 12, 23, 12, 0, tzinfo=UTC)
        other = WorkbenchStore(self.data / 'bids.db')
        with ThreadPoolExecutor(max_workers=2) as pool:
            first = pool.submit(store_details.claim, self.store, 'a', 5, now)
            second = pool.submit(store_details.claim, other, 'b', 5, now)
            got_a, got_b = first.result(timeout=20), second.result(timeout=20)
        self.assertEqual(len(got_a), 5)
        self.assertEqual(len(got_b), 5)
        self.assertEqual(set(got_a) & set(got_b), set())
        self.assertEqual(set(got_a) | set(got_b), set(keys))

    def test_service_recovers_expired_jobs_and_close_releases_claims(self):
        store_details.enqueue(self.store, [self.key])
        long_ago = datetime(2020, 1, 1, 0, 0, tzinfo=UTC)
        self.assertEqual(store_details.claim(self.store, 'dead', 5, long_ago, lease_seconds=60), [self.key])
        fetcher = lambda url: {'content': '正文'}
        downloader = lambda url, root: {'path': str(self.home / 'attachments' / 'ab' / 'a.pdf'),
                                        'sha256': 'a' * 64, 'size': 5, 'content_type': 'application/pdf'}
        service = DetailService(self.store, fetcher=fetcher, downloader=downloader,
                                root=self.home / 'attachments', worker_id='live')
        service.tick()
        job = store_details.job_state(self.store, self.key)
        self.assertEqual(job['state'], 'done')
        self.assertEqual(job['attempts'], 2)
        self.assertIsNone(job['worker_id'])
        # close() releases claims still held by its own worker without charging attempts.
        second_key, _ = self.store.upsert_project({'title': '第二条公告', 'url': 'https://example.com/notice/50.html'})
        store_details.enqueue(self.store, [second_key])
        now = datetime.now(UTC)
        self.assertEqual(store_details.claim(self.store, 'closing-worker', 5, now), [second_key])
        DetailService(self.store, worker_id='closing-worker').close()
        released = store_details.job_state(self.store, second_key)
        self.assertEqual((released['state'], released['attempts']), ('pending', 0))
        self.assertIsNone(released['worker_id'])
        self.assertIsNone(released['lease_until'])
        self.assertEqual(store_details.claim(self.store, 'next-worker', 5, now + timedelta(seconds=1)), [second_key])
        # start() recovers expired leases at startup and the loop completes the job.
        third_key, _ = self.store.upsert_project({'title': '第三条公告', 'url': 'https://example.com/notice/51.html'})
        store_details.enqueue(self.store, [third_key])
        store_details.claim(self.store, 'dead-again', 5, long_ago, lease_seconds=60)
        starter = DetailService(self.store, fetcher=fetcher, downloader=downloader,
                                root=self.home / 'attachments', worker_id='live-3', interval=60)
        starter.start()
        try:
            deadline = time.time() + 5
            while time.time() < deadline and store_details.job_state(self.store, third_key)['state'] != 'done':
                time.sleep(0.05)
        finally:
            starter.close()
        job = store_details.job_state(self.store, third_key)
        self.assertEqual(job['state'], 'done')
        self.assertEqual(job['attempts'], 2)


class DetailMigrationTests(unittest.TestCase):
    def test_old_detail_tables_are_upgraded_idempotently_and_storage_keys_backfilled(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            home = Path(folder) / 'home'
            data = home / 'data'
            data.mkdir(parents=True)
            db_path = data / 'bids.db'
            inside = home / 'attachments' / 'ab' / 'abc.pdf'
            outside = Path(folder) / 'old-location' / 'legacy.pdf'
            with closing(sqlite3.connect(db_path)) as db:
                db.executescript('''
                    CREATE TABLE detail_jobs(project_id TEXT PRIMARY KEY, state TEXT NOT NULL DEFAULT 'pending',
                        attempts INTEGER NOT NULL DEFAULT 0, next_at TEXT,
                        last_error TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL);
                    CREATE TABLE project_attachments(id TEXT PRIMARY KEY, project_id TEXT NOT NULL,
                        url TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending',
                        path TEXT NOT NULL DEFAULT '', sha256 TEXT NOT NULL DEFAULT '',
                        size INTEGER NOT NULL DEFAULT 0, content_type TEXT NOT NULL DEFAULT '',
                        error TEXT NOT NULL DEFAULT '', fetched_at TEXT, UNIQUE(project_id, url));
                ''')
                db.execute("INSERT INTO detail_jobs VALUES ('done-project','done',1,NULL,'','2026-01-01')")
                db.execute("INSERT INTO detail_jobs VALUES ('running-project','running',0,NULL,'','2026-01-01')")
                db.execute("INSERT INTO project_attachments(id,project_id,url,status,path) VALUES "
                           "('a1','p','https://e/1','done',?)", (str(inside),))
                db.execute("INSERT INTO project_attachments(id,project_id,url,status,path) VALUES "
                           "('a2','p','https://e/2','done',?)", (str(outside),))
                db.execute("INSERT INTO project_attachments(id,project_id,url,status,path) VALUES "
                           "('a3','p','https://e/3','failed','')")
                db.commit()
                migrate_details(db)
                migrate_details(db)
                db.commit()
                job_columns = {row[1] for row in db.execute('PRAGMA table_info(detail_jobs)')}
                attachment_columns = {row[1] for row in db.execute('PRAGMA table_info(project_attachments)')}
                self.assertTrue({'claimed_at', 'lease_until', 'worker_id', 'claim_count'} <= job_columns)
                self.assertTrue({'attempts', 'next_at', 'storage_key'} <= attachment_columns)
                done = db.execute("SELECT state, attempts FROM detail_jobs WHERE project_id='done-project'").fetchone()
                self.assertEqual(done, ('done', 1))
                running = db.execute("SELECT state FROM detail_jobs WHERE project_id='running-project'").fetchone()
                self.assertEqual(running, ('running',))
                rows = {row[0]: row for row in db.execute("SELECT id, storage_key, path, attempts FROM project_attachments")}
                self.assertEqual(rows['a1'][1], 'ab/abc.pdf')
                self.assertFalse(rows['a2'][1])
                self.assertEqual(rows['a2'][2], str(outside))
                self.assertEqual(rows['a1'][3], 0)
                count = db.execute("SELECT count(*) FROM schema_migrations WHERE version='detail-ops-v1'").fetchone()[0]
                self.assertEqual(count, 1)


class AttachmentDownloadTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.root = Path(self.tmp.name) / 'attachments'

    def tearDown(self):
        self.tmp.cleanup()

    def download(self, url, response, public=None, max_bytes=None):
        session = FakeSession(response if isinstance(response, list) else [response])
        with patched_public(session, public):
            stored = download_attachment(url, self.root, max_bytes=max_bytes)
        return stored, session

    def test_allowed_types_magic_and_content_type_positives(self):
        for suffix in ('.pdf', '.doc', '.xls', '.docx', '.xlsx', '.zip', '.rar'):
            with self.subTest(suffix=suffix):
                body, content_type = valid_body(suffix)
                stored, _ = self.download(f'https://example.com/files/a{suffix}',
                                          FakeResponse(body, headers={'Content-Type': content_type + '; charset=binary'}))
                self.assertEqual(Path(stored['path']).read_bytes(), body)
                self.assertEqual(stored['size'], len(body))
                self.assertEqual(stored['content_type'], content_type)
                self.assertEqual(stored['storage_key'],
                                 f"{stored['sha256'][:2]}/{stored['sha256']}{suffix}")
        stored, _ = self.download('https://example.com/files/empty.zip',
                                  FakeResponse(b'PK\x05\x06' + b'\x00' * 18, headers={'Content-Type': 'application/zip'}))
        self.assertEqual(stored['content_type'], 'application/zip')

    def test_fake_pdf_fake_suffix_svg_empty_and_mismatched_types_are_rejected(self):
        cases = [
            ('https://example.com/files/fake.pdf',
             FakeResponse(b'<html><body>not a pdf</body></html>', headers={'Content-Type': 'application/pdf'}),
             '文件头|不符'),
            ('https://example.com/files/served-html.pdf',
             FakeResponse(b'<html>login</html>', headers={'Content-Type': 'text/html'}),
             '网页|Content-Type|不符'),
            ('https://example.com/files/svg.pdf',
             FakeResponse(b'<svg onload=alert(1)>', headers={'Content-Type': 'image/svg+xml'}),
             '网页|Content-Type|不符'),
            ('https://example.com/files/mismatch.pdf',
             FakeResponse(b'%PDF-1.4 ok', headers={'Content-Type': 'text/plain'}),
             'Content-Type'),
            ('https://example.com/files/unknown.pdf',
             FakeResponse(b'%PDF-1.4 ok', headers={}),
             'Content-Type'),
            ('https://example.com/files/empty.pdf',
             FakeResponse(b'', headers={'Content-Type': 'application/pdf'}),
             '为空'),
            ('https://example.com/files/fake.docx',
             FakeResponse(b'%PDF-1.4 not a zip', headers={
                 'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'}),
             '文件头|不符'),
        ]
        for url, response, pattern in cases:
            with self.subTest(url=url):
                with self.assertRaisesRegex(AttachmentRejected, pattern):
                    self.download(url, response)
        self.assertEqual(files_under(self.root), [])

    def test_redirects_are_validated_on_every_hop(self):
        def public(url):
            if '127.0.0.1' in url or url.startswith('file:'):
                raise ValueError('不能连接本机、内网或非公开地址')
            return url

        private = FakeResponse(status_code=302, headers={
            'Location': 'http://127.0.0.1/secret.pdf', 'Content-Type': 'text/html'})
        with self.assertRaisesRegex(AttachmentRejected, '内网|本机|公网'):
            self.download('https://example.com/files/a.pdf', [private, FakeResponse(b'%PDF-1.4 ok')], public=public)
        file_redirect = FakeResponse(status_code=302, headers={'Location': 'file:///etc/passwd'})
        with self.assertRaisesRegex(AttachmentRejected, '内网|本机|公网|http'):
            self.download('https://example.com/files/a.pdf', [file_redirect, FakeResponse(b'%PDF-1.4 ok')], public=public)
        loop = FakeResponse(status_code=302, headers={'Location': 'https://example.com/again.pdf'})
        session = FakeSession([loop])
        with patched_public(session, public), self.assertRaisesRegex(AttachmentRejected, '重定向次数过多'):
            download_attachment('https://example.com/files/a.pdf', self.root)
        self.assertEqual(len(session.calls), 6)
        stored, session = self.download(
            'https://example.com/files/start.pdf',
            [FakeResponse(status_code=302, headers={'Location': 'https://example.com/files/final.pdf'}),
             FakeResponse(b'%PDF-1.7 redirected')], public=lambda url: url)
        self.assertEqual(stored['size'], len(b'%PDF-1.7 redirected'))
        self.assertEqual([call[0] for call in session.calls],
                         ['https://example.com/files/start.pdf', 'https://example.com/files/final.pdf'])

    def test_single_file_limit_streams_and_leaves_no_partial_file(self):
        with patch.dict(os.environ, {'BIDMONITOR_ATTACHMENT_MAX_BYTES': '100'}):
            chunks = [b'%PDF-', b'x' * 60, b'y' * 60]
            session = FakeSession([FakeResponse(chunks=chunks)])
            with patched_public(session), self.assertRaisesRegex(AttachmentRejected, '超过.*(大小|限制)'):
                download_attachment('https://example.com/files/big.pdf', self.root)
            self.assertEqual(files_under(self.root), [])
            declared = FakeSession([FakeResponse(b'%PDF-1.4 tiny', headers={
                'Content-Type': 'application/pdf', 'Content-Length': '5000'})])
            with patched_public(declared), self.assertRaisesRegex(AttachmentRejected, '超过'):
                download_attachment('https://example.com/files/big.pdf', self.root)
            self.assertEqual(files_under(self.root), [])
            stored, _ = self.download('https://example.com/files/small.pdf',
                                      FakeResponse(chunks=[b'%PDF-', b'x' * 20]))
            self.assertEqual(stored['size'], 25)

    def test_http_status_classification_and_retry_after(self):
        limited = FakeResponse(status_code=429, headers={'Content-Type': 'text/html', 'Retry-After': '120'})
        session = FakeSession([limited])
        with patched_public(session), self.assertRaises(AttachmentRetryable) as caught:
            download_attachment('https://example.com/files/a.pdf', self.root)
        self.assertTrue(caught.exception.retryable)
        self.assertEqual(caught.exception.retry_after, 120)
        capped = FakeResponse(status_code=503, headers={'Content-Type': 'text/html', 'Retry-After': '999999'})
        session = FakeSession([capped])
        with patched_public(session), self.assertRaises(AttachmentRetryable) as caught:
            download_attachment('https://example.com/files/a.pdf', self.root)
        self.assertEqual(caught.exception.retry_after, 24 * 3600)
        for status in (401, 403, 404):
            forbidden = FakeResponse(status_code=status, headers={'Content-Type': 'text/html'})
            session = FakeSession([forbidden])
            with patched_public(session), self.assertRaises(AttachmentRejected) as caught:
                download_attachment('https://example.com/files/a.pdf', self.root)
            self.assertIsInstance(caught.exception, AttachmentRejected)
            self.assertFalse(isinstance(caught.exception, AttachmentRetryable))
            self.assertFalse(caught.exception.retryable)

    def test_same_content_is_stored_once_and_parts_are_cleaned(self):
        body = b'%PDF-1.7 duplicate content'
        first, _ = self.download('https://example.com/files/a.pdf', FakeResponse(body))
        second, _ = self.download('https://example.com/files/b.pdf', FakeResponse(body))
        self.assertEqual(first['path'], second['path'])
        self.assertEqual(first['storage_key'], second['storage_key'])
        self.assertEqual(len(files_under(self.root)), 1)
        self.assertEqual(list(self.root.rglob('*.part')), [])


class AttachmentServiceRetryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.home = Path(self.tmp.name) / 'home'
        self.data = self.home / 'data'
        self.data.mkdir(parents=True)
        self.store = WorkbenchStore(self.data / 'bids.db')
        self.key, _ = self.store.upsert_project(NOTICE)
        self.root = self.home / 'attachments'
        self.start = datetime(2026, 12, 23, 12, 0, tzinfo=UTC)

    def tearDown(self):
        self.tmp.cleanup()

    def add(self, name='a.pdf', url='https://example.com/files/a.pdf'):
        return store_details.add_attachments(self.store, self.key, [{'name': name, 'url': url}])[0]

    def service(self, downloader, clock, fetcher=None):
        return DetailService(self.store, fetcher=fetcher or (lambda url: {'content': '正文'}),
                             downloader=downloader, root=self.root, clock=lambda: clock[0])

    @staticmethod
    def stored(size=12, name='a.pdf'):
        return {'path': 'unused-' + name, 'sha256': name.encode().hex().ljust(64, '0')[:64],
                'size': size, 'content_type': 'application/pdf'}

    def test_retryable_failure_backs_off_then_succeeds(self):
        attachment_id = self.add()
        calls = []

        def downloader(url, root):
            calls.append(url)
            if len(calls) == 1:
                raise TimeoutError('read timed out')
            return self.stored()

        clock = [self.start]
        service = self.service(downloader, clock)
        service.tick()
        row = store_details.list_attachments(self.store, self.key)[0]
        self.assertEqual((row['status'], row['attempts'], row['next_at']),
                         ('pending', 1, '2026-12-23T12:15:00+00:00'))
        self.assertIn('timed out', row['error'])
        service.tick()
        self.assertEqual(len(calls), 1, 'backoff not elapsed, must not retry yet')
        clock[0] = self.start + timedelta(minutes=16)
        service.tick()
        row = store_details.list_attachments(self.store, self.key)[0]
        self.assertEqual(row['status'], 'done')
        self.assertEqual(len(calls), 2)
        usage = store_details.attachment_usage(self.store)
        self.assertEqual((usage['count'], usage['bytes']), (1, 12))
        self.assertEqual(self.store.project(self.key)['attachments'][0]['name'], 'a.pdf')

    def test_three_retryable_failures_become_failed(self):
        self.add()
        calls = []

        def downloader(url, root):
            calls.append(url)
            raise TimeoutError('still down')

        clock = [self.start]
        service = self.service(downloader, clock)
        service.tick()
        clock[0] = self.start + timedelta(minutes=16)
        service.tick()
        clock[0] = self.start + timedelta(minutes=80)
        service.tick()
        row = store_details.list_attachments(self.store, self.key)[0]
        self.assertEqual((row['status'], row['attempts'], row['next_at']), ('failed', 3, None))
        self.assertIn('down', row['error'])
        self.assertEqual(len(calls), 3)
        clock[0] = self.start + timedelta(days=2)
        service.tick()
        self.assertEqual(len(calls), 3)
        self.assertEqual(store_details.attachment_usage(self.store)['count'], 0)

    def test_429_backoff_cap_and_terminal_rejection(self):
        self.add('a.pdf', 'https://example.com/a.pdf')
        self.add('b.pdf', 'https://example.com/b.pdf')
        clock = [self.start]
        mode = {'kind': 'rate'}

        def downloader(url, root):
            if url.endswith('b.pdf'):
                raise AttachmentRejected('附件需要授权或禁止访问（HTTP 403）')
            if mode['kind'] == 'rate':
                raise AttachmentRetryable('附件请求被限流（HTTP 429）', retry_after=120)
            if mode['kind'] == 'huge':
                return self._raise_retry_huge()
            raise AssertionError('unexpected')

        service = self.service(downloader, clock)
        service.tick()
        rows = {row['url']: row for row in store_details.list_attachments(self.store, self.key)}
        a = rows['https://example.com/a.pdf']
        b = rows['https://example.com/b.pdf']
        self.assertEqual((a['status'], a['attempts'], a['next_at']),
                         ('pending', 1, '2026-12-23T12:02:00+00:00'))
        self.assertEqual((b['status'], b['attempts'], b['next_at'], b['error']),
                         ('failed', 1, None, '附件需要授权或禁止访问（HTTP 403）'))
        mode['kind'] = 'huge'
        clock[0] = self.start + timedelta(minutes=3)
        service.tick()
        a = next(row for row in store_details.list_attachments(self.store, self.key)
                 if row['url'] == 'https://example.com/a.pdf')
        self.assertEqual((a['status'], a['attempts'], a['next_at']),
                         ('pending', 2, '2026-12-24T12:03:00+00:00'))
        self.assertEqual(store_details.attachment_usage(self.store)['count'], 0)

    def _raise_retry_huge(self):
        raise AttachmentRetryable('附件请求被限流（HTTP 429）', retry_after=10 ** 7)

    def test_notice_quota_blocks_before_download_and_counts_bounded(self):
        first = self.add('a.pdf', 'https://example.com/a.pdf')
        store_details.mark_attachment(self.store, first, 'done', path=str(self.root / 'ab' / 'a.pdf'),
                                      sha256='a' * 64, size=100, content_type='application/pdf')
        self.add('b.pdf', 'https://example.com/b.pdf')
        calls = []
        downloader = lambda url, root: (calls.append(url) or self.stored(size=1))
        clock = [self.start]
        with patch.dict(os.environ, {'BIDMONITOR_ATTACHMENT_NOTICE_MAX_BYTES': '100',
                                     'BIDMONITOR_ATTACHMENT_MAX_BYTES': '1000'}):
            service = self.service(downloader, clock)
            service.tick()
        rows = {row['url']: row for row in store_details.list_attachments(self.store, self.key)}
        b = rows['https://example.com/b.pdf']
        self.assertEqual((b['status'], b['attempts'], b['next_at']), ('failed', 1, None))
        self.assertIn('单公告附件配额', b['error'])
        self.assertEqual(calls, [])
        # Partial remaining budget is enforced before the downloaded file is accepted.
        self.add('c.pdf', 'https://example.com/c.pdf')
        self.add('d.pdf', 'https://example.com/d.pdf')
        downloader2 = lambda url, root: (calls.append(url) or self.stored(size=60))
        with patch.dict(os.environ, {'BIDMONITOR_ATTACHMENT_NOTICE_MAX_BYTES': '150',
                                     'BIDMONITOR_ATTACHMENT_MAX_BYTES': '1000'}):
            service2 = self.service(downloader2, clock)
            service2.tick()
        rows = {row['url']: row for row in store_details.list_attachments(self.store, self.key)}
        c = rows['https://example.com/c.pdf']
        self.assertEqual(c['status'], 'failed')
        self.assertIn('单公告附件配额', c['error'])
        self.assertEqual(store_details.attachment_usage(self.store)['count'], 0)

    def test_daily_count_quota_pauses_then_resumes(self):
        self.add()
        store_details.add_attachment_usage(self.store, count=2, bytes_=0)
        calls = []
        downloader = lambda url, root: (calls.append(url) or self.stored(size=12))
        clock = [self.start]
        with patch.dict(os.environ, {'BIDMONITOR_ATTACHMENT_DAILY_COUNT': '2'}):
            service = self.service(downloader, clock)
            service.tick()
            row = store_details.list_attachments(self.store, self.key)[0]
            self.assertEqual((row['status'], row['attempts']), ('pending', 0))
            self.assertEqual(calls, [])
        with patch.dict(os.environ, {'BIDMONITOR_ATTACHMENT_DAILY_COUNT': '3'}):
            service.tick()
            row = store_details.list_attachments(self.store, self.key)[0]
            self.assertEqual(row['status'], 'done')
            self.assertEqual(len(calls), 1)
            usage = store_details.attachment_usage(self.store)
            self.assertEqual((usage['count'], usage['bytes']), (3, 12))

    def test_daily_byte_quota_pauses_then_resumes(self):
        self.add()
        store_details.add_attachment_usage(self.store, count=0, bytes_=90)
        calls = []
        downloader = lambda url, root: (calls.append(url) or self.stored(size=20))
        clock = [self.start]
        env = {'BIDMONITOR_ATTACHMENT_DAILY_BYTES': '100', 'BIDMONITOR_ATTACHMENT_MAX_BYTES': '1000',
               'BIDMONITOR_ATTACHMENT_NOTICE_MAX_BYTES': '1000'}
        with patch.dict(os.environ, env):
            service = self.service(downloader, clock)
            service.tick()
            row = store_details.list_attachments(self.store, self.key)[0]
            self.assertEqual((row['status'], row['attempts']), ('pending', 0))
            self.assertEqual(store_details.attachment_usage(self.store)['bytes'], 90)
        with patch.dict(os.environ, env | {'BIDMONITOR_ATTACHMENT_DAILY_BYTES': '200'}):
            service.tick()
            row = store_details.list_attachments(self.store, self.key)[0]
            self.assertEqual(row['status'], 'done')
            self.assertEqual(store_details.attachment_usage(self.store)['bytes'], 110)

    def test_default_downloader_respects_remaining_daily_budget(self):
        self.add()
        clock = [self.start]
        session = FakeSession([FakeResponse(b'%PDF-1.7 ' + b'x' * 25, headers={'Content-Type': 'application/pdf'})])
        env = {'BIDMONITOR_ATTACHMENT_DAILY_BYTES': '20', 'BIDMONITOR_ATTACHMENT_MAX_BYTES': '1000',
               'BIDMONITOR_ATTACHMENT_NOTICE_MAX_BYTES': '1000'}
        with patch.dict(os.environ, env), patched_public(session):
            service = DetailService(self.store, fetcher=lambda url: {'content': '正文'},
                                    root=self.root, clock=lambda: clock[0])
            service.tick()
        row = store_details.list_attachments(self.store, self.key)[0]
        self.assertEqual(row['status'], 'failed')
        self.assertIn('配额', row['error'])
        self.assertEqual(files_under(self.root), [])
        self.assertEqual(store_details.attachment_usage(self.store)['count'], 0)


class AttachmentStorageKeyTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.base = Path(self.tmp.name)
        self.home = self.base / 'home'
        self.data = self.home / 'data'
        self.data.mkdir(parents=True)
        self.store = WorkbenchStore(self.data / 'bids.db')
        self.key, _ = self.store.upsert_project(NOTICE)
        self.root = self.home / 'attachments'

    def tearDown(self):
        self.tmp.cleanup()

    def test_storage_key_survives_relocation_and_rejects_traversal(self):
        attachment_id = store_details.add_attachments(
            self.store, self.key, [{'name': 'a.pdf', 'url': 'https://example.com/files/a.pdf'}])[0]
        body = b'%PDF-1.7 portable attachment'
        session = FakeSession([FakeResponse(body)])
        with patched_public(session):
            stored = download_attachment('https://example.com/files/a.pdf', self.root)
        store_details.mark_attachment(self.store, attachment_id, 'done', **stored)
        row = store_details.list_attachments(self.store, self.key)[0]
        self.assertEqual(row['storage_key'], f"{stored['sha256'][:2]}/{stored['sha256']}.pdf")
        self.assertEqual(store_details.resolve_attachment_path(self.store, row), Path(stored['path']).resolve())
        import shutil
        restored_home = self.base / 'restored-home'
        (restored_home / 'data').mkdir(parents=True)
        moved_attachments = self.root.rename(self.base / 'moved-attachments')
        self.home.rename(self.base / 'old-home')
        shutil.copyfile(self.base / 'old-home' / 'data' / 'bids.db', restored_home / 'data' / 'bids.db')
        shutil.copytree(moved_attachments, restored_home / 'attachments')
        relocated = WorkbenchStore(restored_home / 'data' / 'bids.db')
        row = store_details.list_attachments(relocated, self.key)[0]
        resolved = store_details.resolve_attachment_path(relocated, row)
        self.assertEqual(resolved, (restored_home / 'attachments' / row['storage_key']).resolve())
        self.assertEqual(resolved.read_bytes(), body)
        self.assertFalse(Path(stored['path']).exists())
        for bad in ('../../outside.txt', '/etc/passwd', 'C:/Windows/win.ini', 'ab/../../x.pdf', '..'):
            with self.subTest(key=bad):
                with self.assertRaises(store_details.AttachmentPathError):
                    store_details.resolve_attachment_path(relocated, dict(row) | {'storage_key': bad})
        with self.assertRaises(FileNotFoundError):
            store_details.resolve_attachment_path(relocated, dict(row) | {'storage_key': 'zz/missing.pdf'})
        outside = self.base / 'legacy.pdf'
        outside.write_bytes(b'%PDF-1.4 legacy')
        legacy_row = {'storage_key': '', 'path': str(outside)}
        self.assertEqual(store_details.resolve_attachment_path(relocated, legacy_row), outside.resolve())
        inside_legacy = restored_home / 'attachments' / 'cd' / 'legacy.pdf'
        inside_legacy.parent.mkdir(parents=True)
        inside_legacy.write_bytes(b'%PDF-1.4 legacy inside')
        legacy_id = store_details.add_attachments(
            relocated, self.key, [{'name': 'legacy.pdf', 'url': 'https://example.com/legacy.pdf'}])[0]
        store_details.mark_attachment(relocated, legacy_id, 'done', path=str(inside_legacy),
                                      sha256='c' * 64, size=inside_legacy.stat().st_size)
        self.assertEqual(store_details.list_attachments(relocated, self.key)[-1]['storage_key'], 'cd/legacy.pdf')

    def test_symlink_escape_is_rejected_when_supported(self):
        self.root.mkdir(parents=True)
        outside = self.base / 'outside.pdf'
        outside.write_bytes(b'%PDF-1.4 outside')
        link = self.root / 'link.pdf'
        try:
            link.symlink_to(outside)
        except (OSError, NotImplementedError):
            return
        with self.assertRaises(store_details.AttachmentPathError):
            store_details.resolve_attachment_path(self.store, {'storage_key': 'link.pdf', 'path': ''})


class DetailApiTests(unittest.TestCase):
    """The unlock gate must cover the queue, the listing and the download."""

    def setUp(self):
        from fastapi.testclient import TestClient
        from apps.workbench.bidmonitor_workbench.api import create_app
        from apps.workbench.bidmonitor_workbench.security import SecurityStore
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        data = Path(self.tmp.name) / 'data'
        data.mkdir(parents=True)
        security = SecurityStore(data / 'security.db')
        security.create_user('admin', 'test-Only-long-password-42', 'admin')
        security.create_user('member', 'test-Only-long-password-42', 'member')
        self.app = create_app(data / 'bids.db', security=security)
        self.app.state.collector.configure(False, 60, 3)
        self.client = TestClient(self.app, base_url='https://testserver')
        self.key, _ = self.app.state.store.upsert_project(NOTICE)

    def tearDown(self):
        self.tmp.cleanup()

    def login(self, name):
        response = self.client.post('/api/auth/login', json={'username': name,
                                                           'password': 'test-Only-long-password-42'})
        self.assertEqual(response.status_code, 200, response.text)
        return {'X-CSRF-Token': response.json()['csrf']}

    def test_locked_member_cannot_queue_list_or_download(self):
        csrf = self.login('member')
        self.assertEqual(self.client.post(f'/api/projects/{self.key}/detail', headers=csrf).status_code, 403)
        self.assertEqual(self.client.get(f'/api/projects/{self.key}/attachments').status_code, 403)
        attachment = store_details.add_attachments(self.app.state.store, self.key,
                                                  [{'name': 'a.pdf', 'url': 'https://example.com/a.pdf'}])[0]
        self.assertEqual(self.client.get(f'/api/attachments/{attachment}/download').status_code, 403)

    def test_admin_can_queue_and_list_but_download_waits_for_the_file(self):
        csrf = self.login('admin')
        queued = self.client.post(f'/api/projects/{self.key}/detail', headers=csrf)
        self.assertEqual(queued.status_code, 200, queued.text)
        self.assertTrue(queued.json()['queued'])
        attachment = store_details.add_attachments(self.app.state.store, self.key,
                                                   [{'name': 'a.pdf', 'url': 'https://example.com/a.pdf'}])[0]
        listing = self.client.get(f'/api/projects/{self.key}/attachments')
        self.assertEqual(listing.status_code, 200, listing.text)
        self.assertEqual(listing.json()['items'][0]['name'], 'a.pdf')
        self.assertEqual(self.client.get(f'/api/attachments/{attachment}/download').status_code, 409)
        self.assertEqual(self.client.get('/api/attachments/missing/download').status_code, 404)
        self.assertEqual(self.client.post('/api/detail/backfill', headers=csrf).status_code, 200)

    def test_member_cannot_backfill(self):
        csrf = self.login('member')
        self.assertEqual(self.client.post('/api/detail/backfill', headers=csrf).status_code, 403)


if __name__ == '__main__':
    unittest.main()
