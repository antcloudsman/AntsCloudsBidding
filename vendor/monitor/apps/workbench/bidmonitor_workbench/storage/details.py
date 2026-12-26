"""Detail-fetch jobs and attachment bookkeeping.

A project keeps its own ``detail_status``; this module only tracks the work queue
so a slow portal cannot block list collection.

Job leases let a crashed worker's claims be recovered.  Attachment rows carry
attempt/backoff bookkeeping plus a root-relative ``storage_key`` so a restored
or moved attachment directory stays downloadable.
"""
import json
import os
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path, PurePosixPath
import logging

from ..storage.availability import CHINA_TIME

MAX_ATTEMPTS = 3
DAILY_DETAIL_LIMIT = 500
DEFAULT_LEASE_SECONDS = 15 * 60
MAX_LEASE_CLAIMS = 5

# Attachment defaults (all overridable through the environment).
MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024
NOTICE_ATTACHMENT_BYTES = 200 * 1024 * 1024
DAILY_ATTACHMENT_COUNT = 200
DAILY_ATTACHMENT_BYTES = 2 * 1024 * 1024 * 1024
ATTACHMENT_MAX_ATTEMPTS = 3
ATTACHMENT_BACKOFF_MINUTES = (15, 60, 240)
ATTACHMENT_RETRY_AFTER_MAX_SECONDS = 24 * 3600
ATTACHMENT_GRACE_SECONDS = 3600
ATTACHMENT_PART_MAX_AGE_SECONDS = 24 * 3600


def _env_int(name, default):
    raw = os.environ.get(name)
    if raw is None or not str(raw).strip():
        return default
    try:
        value = int(str(raw).strip())
    except (TypeError, ValueError):
        return default
    return value if value > 0 else default


def attachment_limits():
    """Current attachment budgets; read on every call so operators can tune them."""
    return {
        'max_file_bytes': _env_int('BIDMONITOR_ATTACHMENT_MAX_BYTES', MAX_ATTACHMENT_BYTES),
        'notice_max_bytes': _env_int('BIDMONITOR_ATTACHMENT_NOTICE_MAX_BYTES', NOTICE_ATTACHMENT_BYTES),
        'daily_count': _env_int('BIDMONITOR_ATTACHMENT_DAILY_COUNT', DAILY_ATTACHMENT_COUNT),
        'daily_bytes': _env_int('BIDMONITOR_ATTACHMENT_DAILY_BYTES', DAILY_ATTACHMENT_BYTES),
        'max_attempts': _env_int('BIDMONITOR_ATTACHMENT_MAX_ATTEMPTS', ATTACHMENT_MAX_ATTEMPTS),
    }


def _today():
    return datetime.now(CHINA_TIME).date().isoformat()


def detail_budget_left(store, limit=DAILY_DETAIL_LIMIT):
    """Global per-day cap so a large backfill cannot flood a portal."""
    with store.connection() as db:
        row = db.execute("SELECT count FROM usage_daily WHERE day=? AND user_id=0 AND kind='detail'",
                         (_today(),)).fetchone()
    return limit - (row['count'] if row else 0)


def count_detail(store, amount=1):
    with store.connection() as db:
        db.execute('''INSERT INTO usage_daily(day,user_id,kind,count,bytes) VALUES(?,0,'detail',?,0)
                      ON CONFLICT(day,user_id,kind) DO UPDATE SET count=count+excluded.count''',
                   (_today(), amount))


def _as_datetime(now=None):
    if now is None:
        return datetime.now(timezone.utc)
    if isinstance(now, datetime):
        value = now if now.tzinfo is not None else now.replace(tzinfo=timezone.utc)
        return value.astimezone(timezone.utc)
    value = str(now).strip()
    if value.endswith('Z'):
        value = value[:-1] + '+00:00'
    parsed = datetime.fromisoformat(value)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _iso(now=None):
    return _as_datetime(now).isoformat(timespec='seconds')


def _stamp(minutes=0):
    return (datetime.now(timezone.utc) + timedelta(minutes=minutes)).isoformat(timespec='seconds')


def _stamp_at(now=None, *, seconds=0):
    return (_as_datetime(now) + timedelta(seconds=seconds)).isoformat(timespec='seconds')


def attachments_root(store):
    """Attachments live beside the database, never inside it."""
    return Path(store.db_path).resolve().parent.parent / 'attachments'


def relative_storage_key(root, path):
    """Return ``path`` as a posix path relative to ``root`` or '' when outside it."""
    if not path:
        return ''
    try:
        root_path = Path(root).resolve()
        candidate = Path(path).resolve()
        return candidate.relative_to(root_path).as_posix()
    except (OSError, ValueError):
        return ''


def _relative_within(root, path):
    """True when ``path`` resolves inside ``root`` (case-insensitive on Windows)."""
    try:
        root_resolved = Path(root).resolve()
        candidate = Path(path).resolve()
        candidate.relative_to(root_resolved)
        return True
    except (OSError, ValueError):
        return False


class AttachmentPathError(ValueError):
    """The attachment row points outside the current attachment root."""


def resolve_attachment_path(store, row):
    """Resolve a stored attachment row to a readable local file.

    ``storage_key`` (root-relative) always wins.  Legacy rows without a key may
    still be read from their original absolute ``path`` on this machine.

    Raises ``AttachmentPathError`` for traversal/symlink escapes and
    ``FileNotFoundError`` when the file is missing; callers translate those into
    an HTTP 409 after auditing the attempt.
    """
    logger = logging.getLogger('bidmonitor.attachments')
    root = attachments_root(store)
    try:
        root_resolved = root.resolve()
    except OSError:
        root_resolved = root
    if hasattr(row, 'keys'):
        key = row['storage_key'] if 'storage_key' in row.keys() else ''
        legacy = row['path'] if 'path' in row.keys() else ''
    else:
        key = row.get('storage_key', '')
        legacy = row.get('path', '')
    key = str(key or '').strip()
    legacy = str(legacy or '').strip()

    def safe_relative(relative):
        normalized = relative.replace('\\', '/')
        parsed = PurePosixPath(normalized)
        if (not normalized or normalized.startswith('/') or parsed.is_absolute()
                or any(part in ('', '.', '..') for part in normalized.split('/'))
                or ':' in parsed.parts[0]):
            raise AttachmentPathError('附件存储路径不合法')
        candidate = (root_resolved.joinpath(*parsed.parts)).resolve()
        try:
            candidate.relative_to(root_resolved)
        except ValueError:
            raise AttachmentPathError('附件路径越出附件根目录') from None
        return candidate

    if key:
        candidate = safe_relative(key)
        if candidate.is_file():
            return candidate
        logger.warning('attachment_missing key=%s', key)
        raise FileNotFoundError(str(candidate))
    if legacy:
        legacy_path = Path(legacy)
        if legacy_path.is_absolute():
            candidate = legacy_path.resolve()
            if candidate.is_file():
                return candidate
            logger.warning('attachment_missing legacy=%s', legacy)
            raise FileNotFoundError(str(candidate))
        candidate = safe_relative(legacy)
        if candidate.is_file():
            return candidate
        logger.warning('attachment_missing legacy_relative=%s', legacy)
        raise FileNotFoundError(str(candidate))
    logger.warning('attachment_missing no_path')
    raise FileNotFoundError('附件没有可用的存储路径')


def enqueue(store, project_ids):
    queued = 0
    with store.connection() as db:
        for key in project_ids:
            cursor = db.execute("INSERT OR IGNORE INTO detail_jobs(project_id,state,attempts,updated_at) "
                                "VALUES(?, 'pending', 0, ?)", (key, _stamp()))
            queued += cursor.rowcount
    return queued


def enqueue_pending(store, limit=50, days=90):
    """Queue recent notices that still have no body; never re-fetch a ready one."""
    cutoff = (datetime.now(timezone.utc) - timedelta(days=days)).date().isoformat()
    with store.connection() as db:
        rows = db.execute("""SELECT p.id FROM projects p
                             LEFT JOIN detail_jobs j ON j.project_id=p.id
                             WHERE p.search_visible=1 AND j.project_id IS NULL AND p.detail_status='pending'
                               AND (p.published_at='' OR p.published_at>=?)
                             ORDER BY p.published_at DESC, p.created_at DESC LIMIT ?""",
                          (cutoff, limit)).fetchall()
    return enqueue(store, [row['id'] for row in rows])


def claim(store, worker_id='worker', limit=5, now=None, lease_seconds=DEFAULT_LEASE_SECONDS):
    """Atomically take up to ``limit`` due pending jobs under a lease."""
    claimed = []
    current = _iso(now)
    lease = _stamp_at(now, seconds=max(1, int(lease_seconds)))
    with store.connection() as db:
        db.execute('BEGIN IMMEDIATE')
        rows = db.execute("""SELECT project_id FROM detail_jobs
                             WHERE state='pending' AND (next_at IS NULL OR next_at<=?)
                             ORDER BY next_at, updated_at LIMIT ?""", (current, limit)).fetchall()
        for row in rows:
            cursor = db.execute(
                """UPDATE detail_jobs SET state='running', claimed_at=?, lease_until=?, worker_id=?,
                          claim_count=claim_count+1, updated_at=?
                   WHERE project_id=? AND state='pending'""",
                (current, lease, worker_id, current, row['project_id']))
            if cursor.rowcount:
                claimed.append(row['project_id'])
    return claimed


def renew(store, worker_id, project_ids, now=None, lease_seconds=DEFAULT_LEASE_SECONDS):
    """Extend leases held by ``worker_id`` for the given running jobs."""
    ids = [str(item) for item in (project_ids or [])]
    if not ids:
        return 0
    current = _iso(now)
    lease = _stamp_at(now, seconds=max(1, int(lease_seconds)))
    placeholders = ','.join('?' for _ in ids)
    with store.connection() as db:
        cursor = db.execute(
            f"""UPDATE detail_jobs SET lease_until=?, updated_at=?
                WHERE worker_id=? AND state='running' AND project_id IN ({placeholders})""",
            (lease, current, worker_id, *ids))
        return cursor.rowcount


def recover_expired(store, now=None, max_claims=MAX_LEASE_CLAIMS):
    """Return expired running jobs to pending, or fail them after too many claims."""
    current = _iso(now)
    recovered = []
    with store.connection() as db:
        db.execute('BEGIN IMMEDIATE')
        rows = db.execute(
            """SELECT project_id, attempts, claim_count FROM detail_jobs
               WHERE state='running' AND (lease_until IS NULL OR lease_until<?)""",
            (current,)).fetchall()
        for row in rows:
            attempts = int(row['attempts'] or 0) + 1
            if int(row['claim_count'] or 0) >= int(max_claims):
                db.execute(
                    """UPDATE detail_jobs SET state='failed', attempts=?, last_error=?,
                              next_at=NULL, claimed_at=NULL, lease_until=NULL, worker_id=NULL, updated_at=?
                       WHERE project_id=?""",
                    (attempts, '任务租约过期，已回收', current, row['project_id']))
            else:
                db.execute(
                    """UPDATE detail_jobs SET state='pending', attempts=?, next_at=?,
                              last_error=?, claimed_at=NULL, lease_until=NULL, worker_id=NULL, updated_at=?
                       WHERE project_id=?""",
                    (attempts, current, '任务租约过期，已回收', current, row['project_id']))
            recovered.append(row['project_id'])
    return recovered


def release_worker(store, worker_id, now=None):
    """Release jobs still running under a closing worker without charging attempts."""
    current = _iso(now)
    with store.connection() as db:
        cursor = db.execute(
            """UPDATE detail_jobs SET state='pending', next_at=NULL, claimed_at=NULL, lease_until=NULL,
                      worker_id=NULL, updated_at=?
               WHERE state='running' AND worker_id=?""",
            (current, worker_id))
        return cursor.rowcount


def finish(store, project_id, *, ok, error='', worker_id=None, now=None):
    """Record a job outcome.  With ``worker_id`` a reclaimed job is left alone."""
    current = _iso(now)
    with store.connection() as db:
        db.execute('BEGIN IMMEDIATE')
        row = db.execute('SELECT attempts, state, worker_id FROM detail_jobs WHERE project_id=?',
                         (project_id,)).fetchone()
        if row is None:
            return False
        if worker_id is not None and row['state'] == 'running' and row['worker_id'] not in (None, '', worker_id):
            return False
        attempts = int(row['attempts'] or 0) + 1
        if ok:
            cursor = db.execute(
                """UPDATE detail_jobs SET state='done', attempts=?, last_error='', next_at=NULL,
                          claimed_at=NULL, lease_until=NULL, worker_id=NULL, updated_at=?
                   WHERE project_id=?""",
                (attempts, _stamp_at(now), project_id))
        elif attempts >= MAX_ATTEMPTS:
            cursor = db.execute(
                """UPDATE detail_jobs SET state='failed', attempts=?, last_error=?, next_at=NULL,
                          claimed_at=NULL, lease_until=NULL, worker_id=NULL, updated_at=?
                   WHERE project_id=?""",
                (attempts, error[:500], _stamp_at(now), project_id))
        else:
            next_at = _stamp_at(now, seconds=15 * 60 * attempts)
            cursor = db.execute(
                """UPDATE detail_jobs SET state='pending', attempts=?, last_error=?, next_at=?,
                          claimed_at=NULL, lease_until=NULL, worker_id=NULL, updated_at=?
                   WHERE project_id=?""",
                (attempts, error[:500], next_at, _stamp_at(now), project_id))
        return bool(cursor.rowcount)


def requeue(store, project_id, *, force=False):
    """Requeue one notice for a manual refresh and report whether it was queued.

    Without ``force`` a missing job is created pending and a ``failed`` job is
    retried from scratch; ``pending``/``running``/``done`` jobs are left alone.
    With ``force`` any state is reset to ``pending`` with attempts/claim_count
    cleared; the old body stays in ``projects`` until replaced and that notice's
    failed attachments are reset to pending as well.
    """
    current = _stamp()
    queued = False
    with store.connection() as db:
        db.execute('BEGIN IMMEDIATE')
        row = db.execute('SELECT state FROM detail_jobs WHERE project_id=?', (project_id,)).fetchone()
        if row is None:
            db.execute("INSERT INTO detail_jobs(project_id,state,attempts,updated_at) VALUES(?, 'pending',0,?)",
                       (project_id, current))
            queued = True
        elif force:
            db.execute(
                """UPDATE detail_jobs SET state='pending', attempts=0, claim_count=0, next_at=NULL,
                          claimed_at=NULL, lease_until=NULL, worker_id=NULL, last_error='', updated_at=?
                   WHERE project_id=?""", (current, project_id))
            queued = True
        elif row['state'] == 'failed':
            db.execute(
                """UPDATE detail_jobs SET state='pending', attempts=0, claim_count=0, next_at=NULL,
                          claimed_at=NULL, lease_until=NULL, worker_id=NULL, last_error='', updated_at=?
                   WHERE project_id=?""", (current, project_id))
            queued = True
        if force:
            db.execute(
                """UPDATE project_attachments SET status='pending', attempts=0, next_at=NULL,
                          error='', fetched_at=NULL WHERE project_id=? AND status='failed'""",
                (project_id,))
    return queued


def job_state(store, project_id):
    with store.connection() as db:
        row = db.execute('SELECT * FROM detail_jobs WHERE project_id=?', (project_id,)).fetchone()
    return dict(row) if row else None


def add_attachments(store, project_id, attachments):
    added = []
    with store.connection() as db:
        existing = {row['url'] for row in db.execute(
            'SELECT url FROM project_attachments WHERE project_id=?', (project_id,))}
        for item in attachments or []:
            url = str(item.get('url') or '').strip()
            if not url or url in existing:
                continue
            attachment_id = 'att-' + uuid.uuid4().hex[:20]
            db.execute('''INSERT INTO project_attachments(id,project_id,url,name,status)
                          VALUES(?,?,?,?, 'pending')''', (attachment_id, project_id, url,
                                                          str(item.get('name') or '')[:200]))
            existing.add(url)
            added.append(attachment_id)
    return added


def list_attachments(store, project_id):
    with store.connection() as db:
        rows = db.execute('SELECT * FROM project_attachments WHERE project_id=? ORDER BY rowid',
                          (project_id,)).fetchall()
    return [dict(row) | {'name': row['name'] or '公告附件'} for row in rows]


def pending_attachments(store, limit=10, now=None):
    """Pending attachments whose retry backoff has elapsed."""
    current = _iso(now)
    with store.connection() as db:
        rows = db.execute(
            """SELECT * FROM project_attachments
               WHERE status='pending' AND (next_at IS NULL OR next_at<=?)
               ORDER BY rowid LIMIT ?""", (current, limit)).fetchall()
    return [dict(row) for row in rows]


def attachment_usage(store, day=None):
    day = day or _today()
    with store.connection() as db:
        row = db.execute("SELECT count, bytes FROM usage_daily WHERE day=? AND user_id=0 AND kind='attachment'",
                         (day,)).fetchone()
    return {'count': int(row['count']) if row else 0, 'bytes': int(row['bytes']) if row else 0}


def add_attachment_usage(store, count=1, bytes_=0, day=None):
    day = day or _today()
    with store.connection() as db:
        db.execute("""INSERT INTO usage_daily(day,user_id,kind,count,bytes) VALUES(?,0,'attachment',?,?)
                      ON CONFLICT(day,user_id,kind) DO UPDATE SET count=count+excluded.count,
                                                                 bytes=bytes+excluded.bytes""",
                   (day, int(count), int(bytes_)))


def notice_attachment_bytes(store, project_id):
    with store.connection() as db:
        row = db.execute("SELECT COALESCE(SUM(size),0) FROM project_attachments "
                         "WHERE project_id=? AND status IN ('done','fetching')", (project_id,)).fetchone()
    return int(row[0] or 0)


def mark_attachment(store, attachment_id, status, *, path='', sha256='', size=0, content_type='',
                    error='', storage_key=None, attempts=None, next_at=None):
    root = attachments_root(store)
    with store.connection() as db:
        existing = db.execute('SELECT attempts, storage_key FROM project_attachments WHERE id=?',
                              (attachment_id,)).fetchone()
        if existing is None:
            return False
        if storage_key is None:
            if path:
                key = relative_storage_key(root, path)
            else:
                key = existing['storage_key'] or ''
        else:
            key = storage_key
        attempts_value = int(existing['attempts'] or 0) if attempts is None else int(attempts)
        if status == 'done':
            fetched_at = _stamp()
            next_value = None
            error_value = ''
        elif status == 'pending':
            fetched_at = _stamp() if next_at else None
            next_value = next_at
            error_value = error[:500]
        else:
            fetched_at = _stamp()
            next_value = None
            error_value = error[:500]
        db.execute("""UPDATE project_attachments SET status=?,path=?,storage_key=?,sha256=?,size=?,
                      content_type=?,error=?,fetched_at=?,attempts=?,next_at=? WHERE id=?""",
                   (status, path, key, sha256, int(size), content_type[:100], error_value,
                    fetched_at, attempts_value, next_value, attachment_id))
        if status == 'done':
            project_id = db.execute('SELECT project_id FROM project_attachments WHERE id=?',
                                    (attachment_id,)).fetchone()[0]
            rows = db.execute("SELECT name,url,size,sha256 FROM project_attachments "
                              "WHERE project_id=? AND status='done' ORDER BY rowid", (project_id,)).fetchall()
            db.execute('UPDATE projects SET attachments=? WHERE id=?',
                       (json.dumps([dict(r) for r in rows], ensure_ascii=False), project_id))
        return True


def fail_attachment(store, attachment_id, error='', *, retryable=True, retry_after=None, now=None):
    """Record a failed attachment attempt, scheduling a retry or failing it."""
    limits = attachment_limits()
    current = _as_datetime(now)
    with store.connection() as db:
        row = db.execute('SELECT attempts FROM project_attachments WHERE id=?', (attachment_id,)).fetchone()
        if row is None:
            return None
        attempts = int(row['attempts'] or 0) + 1
        if retryable and attempts < limits['max_attempts']:
            if retry_after is not None:
                delay = max(0.0, min(float(retry_after), float(ATTACHMENT_RETRY_AFTER_MAX_SECONDS)))
            else:
                backoffs = ATTACHMENT_BACKOFF_MINUTES
                delay = backoffs[min(attempts - 1, len(backoffs) - 1)] * 60
            next_at = (current + timedelta(seconds=delay)).isoformat(timespec='seconds')
            db.execute("""UPDATE project_attachments SET status='pending', attempts=?, next_at=?,
                          error=?, fetched_at=? WHERE id=?""",
                       (attempts, next_at, error[:500], current.isoformat(timespec='seconds'), attachment_id))
            return {'status': 'pending', 'attempts': attempts, 'next_at': next_at}
        db.execute("""UPDATE project_attachments SET status='failed', attempts=?, next_at=NULL,
                      error=?, fetched_at=? WHERE id=?""",
                   (attempts, error[:500], current.isoformat(timespec='seconds'), attachment_id))
        return {'status': 'failed', 'attempts': attempts, 'next_at': None}


def reset_failed_attachments(store, project_id):
    with store.connection() as db:
        cursor = db.execute(
            """UPDATE project_attachments SET status='pending', attempts=0, next_at=NULL,
                      error='', fetched_at=NULL WHERE project_id=? AND status='failed'""",
            (project_id,))
        return cursor.rowcount


def reset_for_retry(store, attachment_id):
    with store.connection() as db:
        db.execute("UPDATE project_attachments SET status='pending', attempts=0, next_at=NULL, error='' "
                   "WHERE id=?", (attachment_id,))
