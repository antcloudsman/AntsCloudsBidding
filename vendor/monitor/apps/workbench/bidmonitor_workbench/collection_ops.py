"""Guizhou collection profile, run metrics, rate-limit ledger and ops alerts.

This module is intentionally independent from the business notice alert tables:
it tracks collection reliability (schedules, 429 cooldowns, source health).
"""
import json
import os
import shutil
import sqlite3
import threading
import time
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

CHINA_TZ = timezone(timedelta(hours=8))
DEFAULT_WEBHOOK_MAX_ATTEMPTS = 5
DEFAULT_WEBHOOK_RETRY_BASE_SECONDS = 30
DEFAULT_WEBHOOK_TIMEOUT_SECONDS = 5
WEBHOOK_LEVELS = ('warning', 'critical')
DEFAULT_PROFILE_ID = 'guizhou'
DEFAULT_GUIZHOU_PROFILE = {
    'profile_id': 'guizhou',
    'region': '贵州',
    'enabled': True,
    'primary_only': True,
    'timezone': 'Asia/Shanghai',
    'sources': {
        'direct-trade-52': {'enabled': True, 'interval_minutes': 10, 'pages': 3, 'max_rpm': 12,
                            'cooldown_minutes': 60},
        'direct-gov-52': {'enabled': True, 'interval_minutes': 15, 'pages': 2, 'max_rpm': 8,
                          'cooldown_minutes': 60},
    },
}


def _now():
    return datetime.now(timezone.utc)


def _iso(value=None):
    return (value or _now()).astimezone(timezone.utc).isoformat(timespec='seconds')


def _parse(value):
    if not value:
        return None
    try:
        text = str(value).replace('Z', '+00:00')
        parsed = datetime.fromisoformat(text)
        return parsed.replace(tzinfo=timezone.utc) if parsed.tzinfo is None else parsed.astimezone(timezone.utc)
    except (ValueError, TypeError):
        return None


def profile_scheduler_active():
    """Compose enables the Guizhou profile by default; tests/other regions opt in."""
    explicit = (os.environ.get('BIDMONITOR_GUIZHOU_OPS') or '').strip()
    if explicit == '0':
        return False
    if explicit == '1':
        return True
    return (os.environ.get('BIDMONITOR_COLLECT_REGION') or '').strip() == '贵州'


def _validate_source_config(config):
    if not isinstance(config, dict):
        raise ValueError('来源配置格式无效')
    result = {}
    for key in ('enabled', 'interval_minutes', 'pages', 'max_rpm', 'cooldown_minutes'):
        if key not in config:
            continue
        value = config[key]
        if key == 'enabled':
            result[key] = bool(value)
        else:
            try:
                number = int(value)
            except (TypeError, ValueError):
                raise ValueError(f'{key} 必须是整数') from None
            limits = {'interval_minutes': (1, 1440), 'pages': (1, 20), 'max_rpm': (1, 600),
                      'cooldown_minutes': (1, 1440)}
            low, high = limits[key]
            if not low <= number <= high:
                raise ValueError(f'{key} 须在 {low}–{high} 之间')
            result[key] = number
    return result


def get_profile(store, profile_id=DEFAULT_PROFILE_ID):
    with store.connection() as db:
        row = db.execute('SELECT config FROM collection_profiles WHERE profile_id=?', (profile_id,)).fetchone()
        if row is not None:
            return json.loads(row['config'])
        profile = json.loads(json.dumps(DEFAULT_GUIZHOU_PROFILE))
        profile['profile_id'] = profile_id
        if getattr(store, 'read_only', False):
            # Read-only previews/share instances must be able to open the ops page
            # without seeding (writing) the default row into the database.
            return profile
        db.execute('INSERT OR IGNORE INTO collection_profiles(profile_id,region,enabled,config,updated_at) '
                   'VALUES (?,?,?,?,?)',
                   (profile_id, profile['region'], int(profile['enabled']),
                    json.dumps(profile, ensure_ascii=False), _iso()))
        return profile


def update_profile(store, patch, profile_id=DEFAULT_PROFILE_ID):
    profile = get_profile(store, profile_id)
    patch = patch or {}
    for key in ('enabled', 'primary_only'):
        if key in patch:
            profile[key] = bool(patch[key])
    if 'sources' in patch:
        if not isinstance(patch['sources'], dict):
            raise ValueError('sources 必须是对象')
        for source_id, changes in patch['sources'].items():
            current = profile.setdefault('sources', {}).setdefault(source_id, {})
            current.update(_validate_source_config(changes))
    with store.connection() as db:
        db.execute('UPDATE collection_profiles SET region=?,enabled=?,config=?,updated_at=? WHERE profile_id=?',
                   (profile.get('region', '贵州'), int(bool(profile.get('enabled'))),
                    json.dumps(profile, ensure_ascii=False), _iso(), profile_id))
    return profile


def due_source_ids(sources, profile, now=None):
    """Return enabled profile sources whose interval/cooldown has elapsed."""
    current = _parse(now) if isinstance(now, (str, datetime)) else (now or _now())
    rows = {s['id']: s for s in sources}
    due = []
    for source_id, config in (profile.get('sources') or {}).items():
        if not config.get('enabled', True):
            continue
        source = rows.get(source_id)
        if not source or not source.get('enabled'):
            continue
        if source.get('status') == 'needs_adapter':
            continue
        interval = int(config.get('interval_minutes') or 10)
        last_attempt = _parse(source.get('last_attempt'))
        retry_at = _parse(source.get('retry_at'))
        next_due = last_attempt + timedelta(minutes=interval) if last_attempt else current
        if retry_at and retry_at > next_due:
            next_due = retry_at
        if next_due <= current:
            due.append((next_due, source_id))
    return [source_id for _, source_id in sorted(due)]


def next_due_at(source, config, now=None):
    current = now or _now()
    interval = int((config or {}).get('interval_minutes') or 10)
    last_attempt = _parse((source or {}).get('last_attempt'))
    retry_at = _parse((source or {}).get('retry_at'))
    next_due = last_attempt + timedelta(minutes=interval) if last_attempt else current
    if retry_at and retry_at > next_due:
        next_due = retry_at
    return next_due


def record_run(db, *, run_id, source_id, started_at, finished_at, status, listed_count, new_count,
               duration_ms, http_status=None, rate_limited=False, window_start='', window_end='', message=''):
    db.execute('''INSERT INTO collection_run_stats(run_id,source_id,started_at,finished_at,status,listed_count,
                  new_count,duration_ms,http_status,rate_limited,window_start,window_end,message)
                  VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)''',
               (run_id, source_id, started_at, finished_at, status, int(listed_count or 0), int(new_count or 0),
                int(duration_ms or 0), http_status, int(bool(rate_limited)), window_start or '', window_end or '',
                (message or '')[:1000]))


def record_rate_limit(db, *, source_id, host, kind, http_status=None, retry_after_seconds=0,
                      detected_at=None, cooldown_until='', message='', run_id=''):
    db.execute('''INSERT INTO collection_rate_limits(source_id,host,kind,http_status,retry_after_seconds,
                  detected_at,cooldown_until,message,run_id) VALUES(?,?,?,?,?,?,?,?,?)''',
               (source_id, host or '', kind, http_status, int(retry_after_seconds or 0),
                detected_at or _iso(), cooldown_until or '', (message or '')[:500], run_id or ''))


def cooldown_minutes(store, source_id, retry_after=0, base_minutes=60, now=None):
    """429/blocked cooldown grows with repeated events in the last hour."""
    current = now or _now()
    cutoff = _iso(current - timedelta(hours=1))
    with store.connection() as db:
        count = db.execute('SELECT count(*) FROM collection_rate_limits WHERE source_id=? AND detected_at>=?',
                           (source_id, cutoff)).fetchone()[0]
    return max(int(base_minutes), int((retry_after or 0) / 60), 30 * (2 ** min(int(count), 3)))


def effective_interval_seconds(max_rpm, *, fallback_seconds=1.0, backoff=1.0, minimum=1.0):
    """Per-request interval derived from the profile's max_rpm and 429 backoff.

    ``max_rpm`` <= 0 (or invalid) leaves pacing at the caller's fallback; a
    non-positive fallback is floored to ``minimum`` (1s) so a bad profile can
    never turn the collector into an unbounded request loop.
    """
    try:
        rpm = float(max_rpm or 0)
    except (TypeError, ValueError):
        rpm = 0.0
    try:
        base = 60.0 / rpm if rpm > 0 else float(fallback_seconds or 0)
    except (TypeError, ValueError, ZeroDivisionError):
        base = 0.0
    if base <= 0:
        base = float(minimum or 0.0)
    try:
        factor = max(1.0, float(backoff or 1.0))
    except (TypeError, ValueError):
        factor = 1.0
    return max(float(minimum or 0.0), base * factor)


def rate_limit_backoff(store, source_id, now=None, *, window_minutes=60, base=1.5, cap=4.0):
    """Adaptive pacing multiplier from recent HTTP 429 events for one source.

    ``base ** n`` where n is the count in the last hour, capped at ``cap``.
    Successful runs do not write 429 rows, so the multiplier decays naturally
    as old events leave the window (and returns to 1.0 after recovery).
    """
    current = _parse(now) if isinstance(now, (str, datetime)) else (now or _now())
    cutoff = _iso(current - timedelta(minutes=int(window_minutes)))
    with store.connection() as db:
        count = db.execute("SELECT count(*) FROM collection_rate_limits WHERE source_id=? AND kind='http_429' "
                           "AND detected_at>=?", (source_id, cutoff)).fetchone()[0]
    return min(float(cap), float(base) ** min(int(count), 8))


def _upsert_alert(db, *, alert_key, source_id, level, kind, title, message='', details=None, now=None):
    stamp = _iso(now)
    row = db.execute('SELECT id,state,occurrences,level FROM collection_alerts WHERE alert_key=?', (alert_key,)).fetchone()
    if row is None:
        cursor = db.execute('''INSERT INTO collection_alerts(alert_key,source_id,level,kind,title,message,details,
                               state,occurrences,first_seen_at,last_seen_at,updated_at)
                               VALUES(?,?,?,?,?,?,?,?,?,?,?,?)''',
                            (alert_key, source_id, level, kind, title[:200], message[:1000],
                             json.dumps(details or {}, ensure_ascii=False), 'open', 1, stamp, stamp, stamp))
        _enqueue_alert_webhook(db, {'level': level, 'kind': kind, 'source_id': source_id, 'title': title,
                                    'message': message, 'time': stamp, 'alert_key': alert_key}, now)
        return cursor.lastrowid
    state = row['state']
    if state == 'resolved':
        db.execute('''UPDATE collection_alerts SET level=?,kind=?,title=?,message=?,details=?,state='open',
                      occurrences=1,first_seen_at=?,last_seen_at=?,acked_by=NULL,acked_at=NULL,resolved_at=NULL,
                      updated_at=? WHERE id=?''',
                   (level, kind, title[:200], message[:1000], json.dumps(details or {}, ensure_ascii=False),
                    stamp, stamp, stamp, row['id']))
        _enqueue_alert_webhook(db, {'level': level, 'kind': kind, 'source_id': source_id, 'title': title,
                                    'message': message, 'time': stamp, 'alert_key': alert_key,
                                    'reopened': True, 'escalated': level == 'critical'}, now)
    else:
        escalated = level == 'critical' and row['level'] != 'critical'
        reopened = state == 'acked'
        if reopened:
            # A new event after acknowledgement reopens the alert and notifies again;
            # it is also reset from acked so operators see it needs attention.
            db.execute('''UPDATE collection_alerts SET level=CASE WHEN ?='critical' THEN 'critical' ELSE level END,
                          state='open',acked_by=NULL,acked_at=NULL,message=?,details=?,
                          occurrences=occurrences+1,last_seen_at=?,updated_at=? WHERE id=?''',
                       (level, message[:1000], json.dumps(details or {}, ensure_ascii=False), stamp, stamp, row['id']))
        else:
            db.execute('''UPDATE collection_alerts SET level=CASE WHEN ?='critical' THEN 'critical' ELSE level END,
                          message=?,details=?,occurrences=occurrences+1,last_seen_at=?,updated_at=? WHERE id=?''',
                       (level, message[:1000], json.dumps(details or {}, ensure_ascii=False), stamp, stamp, row['id']))
        if escalated or reopened:
            payload = {'level': 'critical' if escalated or row['level'] == 'critical' else level,
                       'kind': kind, 'source_id': source_id, 'title': title, 'message': message, 'time': stamp,
                       'alert_key': alert_key}
            if escalated:
                payload['escalated'] = True
            if reopened:
                payload['reopened'] = True
            _enqueue_alert_webhook(db, payload, now)
    return row['id']


def _resolve(db, alert_key, now=None):
    db.execute("UPDATE collection_alerts SET state='resolved',resolved_at=?,updated_at=? "
               "WHERE alert_key=? AND state<>'resolved'", (_iso(now), _iso(now), alert_key))


def _webhook_url():
    return (os.environ.get('BIDMONITOR_OPS_ALERT_WEBHOOK') or '').strip()


def _clock_now(clock=None):
    value = clock() if callable(clock) else (clock if clock is not None else _now())
    if isinstance(value, str):
        parsed = _parse(value)
        return parsed or _now()
    if isinstance(value, datetime):
        return value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)
    if isinstance(value, (int, float)):
        return datetime.fromtimestamp(value, timezone.utc)
    return _now()


def _db_file(db):
    try:
        for row in db.execute('PRAGMA database_list').fetchall():
            name, filename = row[1], row[2]
            if name == 'main' and filename:
                return filename
    except Exception:
        pass
    return ''


def _post_webhook(url, payload, timeout=DEFAULT_WEBHOOK_TIMEOUT_SECONDS):
    """Default outbox sender: one HTTP POST, raising on any non-2xx response."""
    request = urllib.request.Request(url, data=json.dumps(payload, ensure_ascii=False).encode('utf-8'),
                                     headers={'Content-Type': 'application/json'}, method='POST')
    with urllib.request.urlopen(request, timeout=timeout) as response:
        status = int(getattr(response, 'status', 0) or 0)
        if status and not 200 <= status < 300:
            raise RuntimeError(f'webhook returned HTTP {status}')


def enqueue_webhook(db, payload, *, url=None, now=None, max_attempts=DEFAULT_WEBHOOK_MAX_ATTEMPTS):
    """Persist one webhook delivery inside the caller's transaction (no network I/O).

    The row only becomes visible to the drainer after the caller commits; if the
    transaction rolls back the notification is rolled back with the alert.
    """
    target = (url if url is not None else _webhook_url() or '').strip()
    if not target or payload.get('level') not in WEBHOOK_LEVELS:
        return None
    stamp = _iso(now)
    cursor = db.execute(
        '''INSERT INTO alert_webhook_outbox(alert_key,url,payload,status,attempts,max_attempts,
           last_error,next_attempt_at,created_at) VALUES(?,?,?,?,?,?,?,?,?)''',
        (payload.get('alert_key') or '', target, json.dumps(payload, ensure_ascii=False), 'pending', 0,
         max(1, int(max_attempts)), '', stamp, stamp))
    return cursor.lastrowid


def _notify_webhook(payload):
    """Legacy in-memory observer seam kept for existing escalation tests.

    Production delivery never goes through this function: ``_enqueue_alert_webhook``
    writes the persistent outbox row inside the caller's transaction. Tests may
    still patch ``_notify_webhook`` to observe notification payloads without
    touching the outbox or the network.
    """
    return None


_default_notify_webhook = _notify_webhook


def _enqueue_alert_webhook(db, payload, now=None):
    if _notify_webhook is not _default_notify_webhook:
        try:
            _notify_webhook(payload)
        except Exception:
            pass
        return None
    try:
        row_id = enqueue_webhook(db, payload, now=now)
    except Exception:
        return None
    if row_id is not None:
        _schedule_webhook_drain(db, row_id)
    return row_id


_webhook_lock = threading.Lock()
_webhook_worker_alive = False
_webhook_pending = {}


def _schedule_webhook_drain(db, row_id=None, *, timeout=DEFAULT_WEBHOOK_TIMEOUT_SECONDS):
    """Wake the single background drainer after a transaction enqueues a row.

    The drainer polls briefly until the row becomes visible (commit) so it never
    sends inside the writing transaction and never sends a rolled-back alert.
    """
    global _webhook_worker_alive
    path = _db_file(db)
    if not path or path == ':memory:':
        return False
    deadline = time.monotonic() + max(0.5, float(timeout))
    with _webhook_lock:
        entry = _webhook_pending.setdefault(path, {'ids': {}, 'deadline': deadline})
        if row_id is not None:
            entry['ids'][int(row_id)] = deadline
        entry['deadline'] = max(entry['deadline'], deadline)
        if _webhook_worker_alive:
            return True
        _webhook_worker_alive = True
    try:
        threading.Thread(target=_webhook_worker, daemon=True, name='bidmonitor-ops-webhook').start()
    except Exception:
        with _webhook_lock:
            _webhook_worker_alive = False
        return False
    return True


def _webhook_worker():
    global _webhook_worker_alive
    while True:
        try:
            with _webhook_lock:
                if not _webhook_pending:
                    _webhook_worker_alive = False
                    return
                snapshot = {path: {'ids': dict(entry['ids']), 'deadline': entry['deadline']}
                            for path, entry in _webhook_pending.items()}
            for path, entry in snapshot.items():
                rows, pending_due, error = [], False, False
                try:
                    conn = sqlite3.connect(path, timeout=30)
                    conn.row_factory = sqlite3.Row
                    try:
                        drain_webhooks(conn)
                        current = _now()
                        rows = [dict(r) for r in conn.execute(
                            'SELECT id,status,next_attempt_at FROM alert_webhook_outbox').fetchall()]
                        pending = [r for r in rows if r['status'] == 'pending']
                        pending_due = any((_parse(r['next_attempt_at']) or current) <= current for r in pending)
                    finally:
                        conn.close()
                except Exception:
                    error = True
                with _webhook_lock:
                    live = _webhook_pending.get(path)
                    if live is None:
                        continue
                    by_id = {r['id']: r for r in rows}
                    stamp = time.monotonic()
                    for rid, deadline in list(live['ids'].items()):
                        row = by_id.get(rid)
                        if row is None:
                            if stamp >= deadline:
                                live['ids'].pop(rid, None)
                            continue
                        due = (_parse(row['next_attempt_at']) or _now()) <= _now()
                        if row['status'] != 'pending' or not due:
                            live['ids'].pop(rid, None)
                    if error:
                        if stamp >= live['deadline']:
                            _webhook_pending.pop(path, None)
                        continue
                    if live['ids'] or pending_due:
                        if stamp >= live['deadline'] and not pending_due:
                            _webhook_pending.pop(path, None)
                        continue
                    _webhook_pending.pop(path, None)
            time.sleep(0.05)
        except Exception:
            time.sleep(0.05)


def _drain_db(db, *, sender=None, clock=None, limit=50, retry_base_seconds=None):
    if getattr(db, 'row_factory', None) is None:
        db.row_factory = sqlite3.Row
    current = _clock_now(clock)
    now_iso = _iso(current)
    send = sender or _post_webhook
    if retry_base_seconds is None:
        try:
            retry_base_seconds = float(os.environ.get('BIDMONITOR_OPS_WEBHOOK_RETRY_SECONDS')
                                       or DEFAULT_WEBHOOK_RETRY_BASE_SECONDS)
        except (TypeError, ValueError):
            retry_base_seconds = DEFAULT_WEBHOOK_RETRY_BASE_SECONDS
    retry_base_seconds = max(0.0, float(retry_base_seconds))
    rows = db.execute("SELECT * FROM alert_webhook_outbox WHERE status='pending' AND next_attempt_at<=? "
                      "ORDER BY id LIMIT ?", (now_iso, max(1, int(limit)))).fetchall()
    summary = {'processed': 0, 'sent': 0, 'retried': 0, 'dead': 0, 'ids': []}
    for row in rows:
        attempts = int(row['attempts'] or 0) + 1
        max_attempts = max(1, int(row['max_attempts'] or DEFAULT_WEBHOOK_MAX_ATTEMPTS))
        # Lease the row before any network I/O so a concurrent drainer skips it;
        # a crash mid-send leaves the row pending and retryable after the lease.
        lease = _iso(current + timedelta(seconds=max(30, DEFAULT_WEBHOOK_TIMEOUT_SECONDS * 2)))
        claimed = db.execute("UPDATE alert_webhook_outbox SET next_attempt_at=? WHERE id=? AND status='pending' "
                             "AND next_attempt_at=?", (lease, row['id'], row['next_attempt_at']))
        if not claimed.rowcount:
            continue
        db.commit()
        try:
            payload = json.loads(row['payload'])
            send(row['url'], payload)
        except Exception as error:
            message = f'{type(error).__name__}: {error}'[:500]
            if attempts >= max_attempts:
                db.execute("UPDATE alert_webhook_outbox SET status='dead',attempts=?,last_error=?,"
                           "next_attempt_at=? WHERE id=?", (attempts, message, now_iso, row['id']))
                summary['dead'] += 1
            else:
                delay = min(3600.0, retry_base_seconds * (2 ** (attempts - 1)))
                db.execute("UPDATE alert_webhook_outbox SET attempts=?,last_error=?,next_attempt_at=? WHERE id=?",
                           (attempts, message, _iso(current + timedelta(seconds=delay)), row['id']))
                summary['retried'] += 1
        else:
            db.execute("UPDATE alert_webhook_outbox SET status='sent',attempts=?,last_error='',sent_at=?,"
                       "next_attempt_at=? WHERE id=?", (attempts, now_iso, now_iso, row['id']))
            summary['sent'] += 1
        db.commit()
        summary['processed'] += 1
        summary['ids'].append(row['id'])
    return summary


def drain_webhooks(source, *, sender=None, clock=None, limit=50, retry_base_seconds=None):
    """Deliver due outbox rows from a committed database (safe to call anytime).

    ``source`` may be a WorkbenchStore, an open sqlite3.Connection, or a DB path.
    ``sender(url, payload)`` and ``clock()`` are injectable for offline tests.
    """
    if hasattr(source, 'connection'):
        with source.connection() as db:
            return _drain_db(db, sender=sender, clock=clock, limit=limit, retry_base_seconds=retry_base_seconds)
    if isinstance(source, sqlite3.Connection):
        return _drain_db(source, sender=sender, clock=clock, limit=limit, retry_base_seconds=retry_base_seconds)
    conn = sqlite3.connect(str(source), timeout=30)
    conn.row_factory = sqlite3.Row
    try:
        return _drain_db(conn, sender=sender, clock=clock, limit=limit, retry_base_seconds=retry_base_seconds)
    finally:
        conn.close()


def kick_webhook_drain(store, *, timeout=DEFAULT_WEBHOOK_TIMEOUT_SECONDS):
    """Periodic hook (scheduler tick): drain rows left pending by earlier retries."""
    path = getattr(store, 'db_path', None) or (str(store) if isinstance(store, (str, os.PathLike)) else '')
    if not path or getattr(store, 'read_only', False) or str(path) == ':memory:':
        return False
    return _schedule_webhook_drain_path(os.fspath(Path(path)), timeout=timeout)


def _schedule_webhook_drain_path(path, *, timeout=DEFAULT_WEBHOOK_TIMEOUT_SECONDS):
    global _webhook_worker_alive
    deadline = time.monotonic() + max(0.5, float(timeout))
    with _webhook_lock:
        entry = _webhook_pending.setdefault(path, {'ids': {}, 'deadline': deadline})
        entry['deadline'] = max(entry['deadline'], deadline)
        if _webhook_worker_alive:
            return True
        _webhook_worker_alive = True
    try:
        threading.Thread(target=_webhook_worker, daemon=True, name='bidmonitor-ops-webhook').start()
    except Exception:
        with _webhook_lock:
            _webhook_worker_alive = False
        return False
    return True


def list_webhook_outbox(store, status='', limit=100):
    """Observability helper: recent outbox rows including attempts/last_error."""
    with store.connection() as db:
        if status:
            rows = db.execute('SELECT * FROM alert_webhook_outbox WHERE status=? ORDER BY id DESC LIMIT ?',
                              (status, min(500, max(1, int(limit))))).fetchall()
        else:
            rows = db.execute('SELECT * FROM alert_webhook_outbox ORDER BY id DESC LIMIT ?',
                              (min(500, max(1, int(limit))),)).fetchall()
    return [dict(r) for r in rows]


def evaluate_source(db, *, source_id, status, message='', now=None, store=None, retryable=True):
    """Update per-source alerts after one run; dedupe by alert_key."""
    stamp = now or _now()
    iso = _iso(stamp)
    source = db.execute('SELECT enabled,status,failures,retry_at FROM workbench_sources WHERE id=?', (source_id,)).fetchone()
    if source is None:
        return
    if status in ('success', 'empty'):
        for kind in ('rate_limited', 'source_failing', 'source_blocked', 'stale'):
            _resolve(db, f'{source_id}:{kind}', stamp)
    elif status == 'partial':
        # A partial run is not a successful recovery: keep source_failing open and
        # raise/refresh it while retryable failures persist. Other alerts (rate
        # limit/block/stale) may still clear because the source did make progress.
        for kind in ('rate_limited', 'source_blocked', 'stale'):
            _resolve(db, f'{source_id}:{kind}', stamp)
        failures = int(source['failures'] or 0)
        if retryable or failures >= 3:
            level = 'critical' if failures >= 5 else 'warning'
            _upsert_alert(db, alert_key=f'{source_id}:source_failing', source_id=source_id, level=level,
                          kind='source_failing', title=f'{source_id} 来源连续失败/需适配',
                          message=message or f'当前状态 partial，连续失败 {failures} 次',
                          details={'status': status, 'failures': failures, 'retryable': bool(retryable)},
                          now=stamp)
    if status == 'blocked':
        cutoff = _iso(stamp - timedelta(hours=1))
        recent = db.execute('SELECT count(*) FROM collection_rate_limits WHERE source_id=? AND detected_at>=?',
                            (source_id, cutoff)).fetchone()[0]
        level = 'critical' if recent >= 3 else 'warning'
        kind = 'rate_limited'
        _upsert_alert(db, alert_key=f'{source_id}:rate_limited', source_id=source_id, level=level, kind=kind,
                      title=f'{source_id} 触发来源限流/访问限制',
                      message=message or '来源返回限流或访问限制，已进入冷却', details={'status': status, 'recent_429': recent},
                      now=stamp)
        if not source['enabled']:
            _upsert_alert(db, alert_key=f'{source_id}:source_blocked', source_id=source_id, level='critical',
                          kind='source_blocked', title=f'{source_id} 已被自动停用',
                          message='来源访问受限且非贵州主来源，需管理员核对后手动启用',
                          details={'status': status}, now=stamp)
    elif status in ('error', 'needs_adapter', 'interrupted'):
        failures = int(source['failures'] or 0)
        # ``partial`` is handled by its own branch above; this branch only sees
        # error/needs_adapter/interrupted, so a partial+retryable test here would
        # be unreachable dead code.
        if status == 'needs_adapter' or failures >= 3:
            level = 'critical' if failures >= 5 else 'warning'
            _upsert_alert(db, alert_key=f'{source_id}:source_failing', source_id=source_id, level=level,
                          kind='source_failing', title=f'{source_id} 来源连续失败/需适配',
                          message=message or f'当前状态 {status}，连续失败 {failures} 次',
                          details={'status': status, 'failures': failures}, now=stamp)


_backup_cache = {}


def _backup_healthy(backup_root, current):
    """Scan backups outside any database transaction; cache healthy results.

    An unhealthy backup is re-checked on the next call so it recovers quickly
    once the backup job succeeds. Healthy snapshots are re-validated at most
    once per BIDMONITOR_BACKUP_CHECK_SECONDS (default 300s) per root.
    """
    try:
        seconds = max(1, int(os.environ.get('BIDMONITOR_BACKUP_CHECK_SECONDS') or 300))
    except (TypeError, ValueError):
        seconds = 300
    key = os.path.abspath(backup_root)
    stamp = current.timestamp()
    cached = _backup_cache.get(key)
    if cached and cached.get('healthy') and 0 <= stamp - cached.get('at', 0) < seconds:
        return True
    try:
        from .ops import recent_backup
        healthy = bool(recent_backup(backup_root, stamp))
    except Exception:
        healthy = False
    if healthy:
        _backup_cache[key] = {'healthy': True, 'at': stamp}
    else:
        _backup_cache.pop(key, None)
    return healthy


def evaluate_periodic(store, profile, sources, now=None):
    """Check stale sources and low disk space. Called by CollectionService.tick()."""
    current = now or _now()
    rows = {s['id']: s for s in sources}
    backup_root = (os.environ.get('BIDMONITOR_BACKUP_ROOT') or '').strip()
    # The backup tree scan may stat thousands of attachments; do it before
    # opening the SQLite write transaction and cache healthy checks.
    healthy_backup = _backup_healthy(backup_root, current) if backup_root else None
    with store.connection() as db:
        for source_id, config in (profile.get('sources') or {}).items():
            source = rows.get(source_id)
            if not source or not config.get('enabled', True):
                continue
            interval = int(config.get('interval_minutes') or 10)
            last_attempt = _parse(source.get('last_attempt'))
            retry_at = _parse(source.get('retry_at'))
            if source.get('enabled') and source.get('status') not in ('needs_adapter',):
                stale = (last_attempt is None and source.get('status') not in ('pending', 'running')) or (
                    last_attempt is not None and current - last_attempt > timedelta(minutes=interval * 2)
                    and (not retry_at or current >= retry_at))
                if stale:
                    _upsert_alert(db, alert_key=f'{source_id}:stale', source_id=source_id, level='warning',
                                  kind='stale', title=f'{source_id} 到期未完成采集',
                                  message=f'超过 {interval * 2} 分钟没有完成一轮采集',
                                  details={'interval_minutes': interval, 'last_attempt': source.get('last_attempt')},
                                  now=current)
                else:
                    _resolve(db, f'{source_id}:stale', current)
        try:
            free = shutil.disk_usage(Path(store.db_path).parent).free
        except OSError:
            free = None
        if free is not None and free < 1024 ** 3:
            _upsert_alert(db, alert_key='global:disk', source_id=None, level='critical', kind='disk',
                          title='采集服务磁盘剩余空间不足', message=f'剩余 {round(free / 1024 ** 3, 2)} GB（低于 1 GB）',
                          now=current)
        elif free is not None:
            _resolve(db, 'global:disk', current)
        if backup_root and healthy_backup is not None:
            if healthy_backup:
                _resolve(db, 'global:backup', current)
            else:
                _upsert_alert(db, alert_key='global:backup', source_id=None, level='critical', kind='backup',
                              title='最近 26 小时没有完整备份',
                              message='请检查备份任务、目标目录权限和磁盘空间',
                              details={'backup_root': backup_root}, now=current)


def evaluate_budget(store, snapshot, now=None):
    """Surface deferred sources as a budget alert; resolve when a round completes without deferral."""
    snapshot = snapshot or {}
    deferred = int(snapshot.get('deferred') or 0)
    with store.connection() as db:
        if deferred > 0:
            _upsert_alert(db, alert_key='global:budget', source_id=None, level='warning', kind='budget',
                          title='采集轮次预算不足，有来源被顺延',
                          message=f"本轮有 {deferred} 个来源超出每轮预算被顺延，请检查预算或来源优先级",
                          details={'deferred': deferred, 'deferred_sources': snapshot.get('deferred_sources') or []},
                          now=now)
        elif not snapshot.get('running'):
            _resolve(db, 'global:budget', now)


def overview(store, collector, profile_id=DEFAULT_PROFILE_ID, now=None):
    current = now or _now()
    profile = get_profile(store, profile_id)
    profile_active = profile_scheduler_active()
    sources = collector.sources() if hasattr(collector, 'sources') else []
    source_map = {s['id']: s for s in sources}
    cutoff = _iso(current - timedelta(hours=24))
    with store.connection() as db:
        alerts = [dict(r) for r in db.execute("SELECT * FROM collection_alerts WHERE state IN ('open','acked') ORDER BY CASE level WHEN 'critical' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, last_seen_at DESC LIMIT 100")]
        for alert in alerts:
            try: alert['details'] = json.loads(alert.get('details') or '{}')
            except (TypeError, ValueError): alert['details'] = {}
        rate_limits = [dict(r) for r in db.execute(
            'SELECT * FROM collection_rate_limits WHERE detected_at>=? ORDER BY detected_at DESC LIMIT 50', (cutoff,))]
        rate_limits_24h = int(db.execute('SELECT count(*) FROM collection_rate_limits WHERE detected_at>=?',
                                         (cutoff,)).fetchone()[0])
        items = []
        for source_id, config in (profile.get('sources') or {}).items():
            source = source_map.get(source_id, {})
            stats = db.execute('''SELECT count(*) runs, coalesce(sum(new_count),0) new_count,
                    coalesce(sum(CASE WHEN status IN ('success','empty') THEN 1 ELSE 0 END),0) good,
                    coalesce(avg(duration_ms),0) avg_duration, coalesce(sum(rate_limited),0) limited
                    FROM collection_run_stats WHERE source_id=? AND finished_at>=?''', (source_id, cutoff)).fetchone()
            runs = int(stats['runs'] or 0)
            cooldown_until = _parse(source.get('retry_at'))
            cooldown = max(0, int((cooldown_until - current).total_seconds())) if cooldown_until and cooldown_until > current else 0
            due = next_due_at(source, config, current)
            items.append({
                'source_id': source_id, 'name': source.get('search_name') or source.get('name') or source_id,
                'adapter': source.get('adapter') or source.get('config', {}).get('adapter') if isinstance(source.get('config'), dict) else source.get('adapter'),
                'enabled': bool(source.get('enabled')), 'status': source.get('status') or 'pending',
                'last_attempt': source.get('last_attempt') or '', 'last_success': source.get('last_success') or '',
                'last_error': source.get('last_error') or '', 'failures': source.get('failures') or 0,
                'retry_at': source.get('retry_at') or '', 'cooldown_remaining_seconds': cooldown,
                'stored_count': source.get('stored_count') or 0,
                'config': config, 'next_due_at': _iso(due) if due else '',
                'runs_24h': runs, 'success_rate_24h': round((stats['good'] or 0) / runs, 3) if runs else None,
                'new_24h': int(stats['new_count'] or 0), 'avg_duration_ms_24h': int(stats['avg_duration'] or 0),
                'rate_limited_24h': db.execute('SELECT count(*) FROM collection_rate_limits WHERE source_id=? AND detected_at>=?', (source_id, cutoff)).fetchone()[0],
                'coverage': source.get('coverage') or '',
                'profile_scheduled': bool(profile_active and config.get('enabled', True)),
                'auxiliary': not bool(profile_active and config.get('enabled', True)),
            })
    snapshot = collector.snapshot() if hasattr(collector, 'snapshot') else {}
    scheduler = getattr(collector, 'scheduler', None)
    return {
        'profile': profile, 'profile_active': profile_active,
        'scheduler': {'alive': bool(scheduler and scheduler.is_alive()), 'running': bool(snapshot.get('running')),
                      'job': snapshot}, 
        'sources': items, 'alerts': alerts,
        'alerts_open': sum(1 for a in alerts if a.get('state') == 'open'),
        'alerts_acked': sum(1 for a in alerts if a.get('state') == 'acked'),
        'alerts_active': len(alerts),
        'alerts_critical': sum(1 for a in alerts if a.get('level') == 'critical'),
        'rate_limits_cutoff': cutoff,
        'rate_limits_24h': rate_limits_24h, 'rate_limits': rate_limits,
        'server_time': _iso(current),
    }


def ack_alert(store, alert_id, user_id=None, now=None):
    with store.connection() as db:
        cursor = db.execute("UPDATE collection_alerts SET state='acked',acked_by=?,acked_at=?,updated_at=? "
                            "WHERE id=? AND state='open'", (user_id, _iso(now), _iso(now), int(alert_id)))
        if not cursor.rowcount:
            raise ValueError('告警不存在或状态不允许确认')
    return True


def resolve_alert(store, alert_id, now=None):
    with store.connection() as db:
        cursor = db.execute("UPDATE collection_alerts SET state='resolved',resolved_at=?,updated_at=? "
                            "WHERE id=? AND state<>'resolved'", (_iso(now), _iso(now), int(alert_id)))
        if not cursor.rowcount:
            raise ValueError('告警不存在或已解决')
    return True


def clear_cooldown(store, source_id, now=None):
    with store.connection() as db:
        row = db.execute('SELECT id,status FROM workbench_sources WHERE id=?', (source_id,)).fetchone()
        if row is None:
            raise KeyError(source_id)
        db.execute("UPDATE workbench_sources SET retry_at=NULL,status=CASE WHEN status='blocked' THEN 'pending' ELSE status END WHERE id=?", (source_id,))
        _resolve(db, f'{source_id}:rate_limited', now)
    return True


def list_runs(store, source_id='', hours=24, limit=100, now=None):
    current = now or _now()
    cutoff = _iso(current - timedelta(hours=max(1, int(hours))))
    with store.connection() as db:
        if source_id:
            rows = db.execute('SELECT * FROM collection_run_stats WHERE source_id=? AND finished_at>=? ORDER BY finished_at DESC LIMIT ?', (source_id, cutoff, min(500, max(1, int(limit))))).fetchall()
        else:
            rows = db.execute('SELECT * FROM collection_run_stats WHERE finished_at>=? ORDER BY finished_at DESC LIMIT ?', (cutoff, min(500, max(1, int(limit))))).fetchall()
    return [dict(r) for r in rows]


def list_rate_limits(store, source_id='', hours=24, limit=100, now=None):
    current = now or _now()
    cutoff = _iso(current - timedelta(hours=max(1, int(hours))))
    with store.connection() as db:
        if source_id:
            rows = db.execute('SELECT * FROM collection_rate_limits WHERE source_id=? AND detected_at>=? ORDER BY detected_at DESC LIMIT ?', (source_id, cutoff, min(500, max(1, int(limit))))).fetchall()
        else:
            rows = db.execute('SELECT * FROM collection_rate_limits WHERE detected_at>=? ORDER BY detected_at DESC LIMIT ?', (cutoff, min(500, max(1, int(limit))))).fetchall()
    return [dict(r) for r in rows]


def list_alerts(store, state='open', level='', source_id='', limit=100):
    clauses, args = [], []
    if state and state != 'all':
        clauses.append('state=?'); args.append(state)
    if level:
        clauses.append('level=?'); args.append(level)
    if source_id:
        clauses.append('source_id=?'); args.append(source_id)
    where = (' WHERE ' + ' AND '.join(clauses)) if clauses else ''
    with store.connection() as db:
        rows = [dict(r) for r in db.execute('SELECT * FROM collection_alerts' + where + ' ORDER BY last_seen_at DESC LIMIT ?', (*args, min(500, max(1, int(limit)))))]
    for row in rows:
        try: row['details'] = json.loads(row.get('details') or '{}')
        except (TypeError, ValueError): row['details'] = {}
    return rows


def prune(store, days=30, alert_days=90, now=None):
    current = now or _now()
    run_cutoff = _iso(current - timedelta(days=days))
    alert_cutoff = _iso(current - timedelta(days=alert_days))
    with store.connection() as db:
        r1 = db.execute('DELETE FROM collection_run_stats WHERE finished_at<?', (run_cutoff,)).rowcount
        r2 = db.execute('DELETE FROM collection_rate_limits WHERE detected_at<?', (run_cutoff,)).rowcount
        r3 = db.execute("DELETE FROM collection_alerts WHERE state='resolved' AND updated_at<?", (alert_cutoff,)).rowcount
    return {'run_stats': r1, 'rate_limits': r2, 'alerts': r3}
