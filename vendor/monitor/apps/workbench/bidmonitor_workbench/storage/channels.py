"""Persistent channel definitions, revisions and probe evidence.

Channels are the unit that carries rules, schedule and health. A source keeps
working through its legacy adapter until it has a published channel, so every
helper here is additive and safe to call on an old database.
"""
import json
import uuid
from datetime import datetime, timedelta, timezone
from urllib.parse import urlsplit

from ..source_policy import excluded_aggregator_url
from .availability import CHINA_TIME

STATUSES = ('draft', 'probing', 'verified', 'drifting', 'needs_review', 'paused')
DAILY_LIMITS = {'probe': 30, 'dry_run': 100}


def _stamp():
    return datetime.now(timezone.utc).isoformat(timespec='seconds')


def _channel(row):
    data = dict(row)
    data['config'] = json.loads(data.get('config') or '{}')
    return data | data['config']


def get_channel(store, channel_id):
    with store.connection() as db:
        row = db.execute('SELECT * FROM source_channels WHERE id=?', (channel_id,)).fetchone()
    return _channel(row) if row else None


def list_channels(store, source_id=None):
    with store.connection() as db:
        if source_id is None:
            rows = db.execute('''SELECT c.*, h.rows_seen AS health_rows, h.new_count AS health_new,
                                 h.duration_ms AS health_duration, h.last_run_at AS health_last_run,
                                 h.next_run_at AS health_next_run, h.message AS health_message
                                 FROM source_channels c LEFT JOIN channel_health h ON h.channel_id=c.id
                                 ORDER BY c.updated_at DESC''').fetchall()
        else:
            rows = db.execute('''SELECT c.*, h.rows_seen AS health_rows, h.new_count AS health_new,
                                 h.duration_ms AS health_duration, h.last_run_at AS health_last_run,
                                 h.next_run_at AS health_next_run, h.message AS health_message
                                 FROM source_channels c LEFT JOIN channel_health h ON h.channel_id=c.id
                                 WHERE c.source_id=? ORDER BY c.updated_at DESC''', (source_id,)).fetchall()
    return [_channel(row) for row in rows]


def create_channel(store, source_id, url, label, config=None, adapter='rules', user_id=None):
    """Persist a draft channel. The URL must be public and not an aggregator."""
    from ..collectors.channels import validate_channel_config
    url = str(url or '').strip()
    parsed = urlsplit(url)
    if (parsed.scheme not in ('http', 'https') or not parsed.hostname
            or parsed.username is not None or parsed.password is not None or len(url) > 2000):
        raise ValueError('栏目地址必须是公开的 HTTP/HTTPS 网页')
    if excluded_aggregator_url(url):
        raise ValueError('已排除第三方标讯聚合网站，请使用原始发布平台网址')
    label = str(label or '').strip()
    if not 1 <= len(label) <= 60:
        raise ValueError('栏目名称须为 1–60 字')
    document = dict(config or {})
    document.update(url=url, label=label)
    validate_channel_config(document)
    with store.connection() as db:
        if not db.execute('SELECT 1 FROM workbench_sources WHERE id=?', (source_id,)).fetchone():
            raise KeyError(source_id)
        if db.execute('SELECT 1 FROM source_channels WHERE source_id=? AND url=?', (source_id, url)).fetchone():
            raise ValueError('该栏目地址已存在')
        channel_id = 'ch-' + uuid.uuid4().hex[:20]
        stamp = _stamp()
        db.execute('''INSERT INTO source_channels(id,source_id,url,label,status,adapter,config,version,
                      created_by,updated_by,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)''',
                   (channel_id, source_id, url, label, 'draft', adapter,
                    json.dumps(document, ensure_ascii=False), 1, user_id, user_id, stamp, stamp))
        db.execute('''INSERT INTO channel_revisions(channel_id,version,config,status,note,created_by,created_at)
                      VALUES(?,?,?,?,?,?,?)''',
                   (channel_id, 1, json.dumps(document, ensure_ascii=False), 'initial', '初始规则', user_id, stamp))
    return get_channel(store, channel_id)


def update_channel(store, channel_id, *, label=None, config=None, user_id=None, expected_version=None):
    """Edit a channel. Any edit returns it to draft until it is published again.

    ``expected_version`` turns the edit into a compare-and-set: the UPDATE only
    matches the version the editor loaded and atomically bumps it, so two
    administrators editing the same revision cannot silently overwrite each
    other. Omitting it keeps the old unconditional behaviour for callers that
    have not adopted versioned edits yet (the version still advances).
    """
    from ..collectors.channels import validate_channel_config
    from .workbench import ConflictError
    current = get_channel(store, channel_id)
    if not current:
        raise KeyError(channel_id)
    document = current['config']
    if config is not None:
        document = dict(config)
    if label is not None:
        label = str(label).strip()
        if not 1 <= len(label) <= 60:
            raise ValueError('栏目名称须为 1–60 字')
        document['label'] = label
    document['url'] = current['url']
    validate_channel_config(document)
    stamp = _stamp()
    with store.connection() as db:
        if expected_version is None:
            changed = db.execute('''UPDATE source_channels SET label=?, config=?, status='draft',
                                    updated_by=?, updated_at=?, version=version+1 WHERE id=?''',
                                 (document.get('label', current['label']),
                                  json.dumps(document, ensure_ascii=False), user_id, stamp, channel_id))
        else:
            try:
                expected = int(expected_version)
            except (TypeError, ValueError):
                raise ValueError('栏目版本号无效') from None
            changed = db.execute('''UPDATE source_channels SET label=?, config=?, status='draft',
                                    updated_by=?, updated_at=?, version=version+1
                                    WHERE id=? AND version=?''',
                                 (document.get('label', current['label']),
                                  json.dumps(document, ensure_ascii=False), user_id, stamp,
                                  channel_id, expected))
        if changed.rowcount == 0:
            if not db.execute('SELECT 1 FROM source_channels WHERE id=?', (channel_id,)).fetchone():
                raise KeyError(channel_id)
            raise ConflictError('栏目已被其他管理员修改，请重新载入后再保存')
    return get_channel(store, channel_id)


def publish_channel(store, channel_id, user_id=None):
    """Record the current config as a revision and mark the channel verified."""
    current = get_channel(store, channel_id)
    if not current:
        raise KeyError(channel_id)
    document = dict(current['config'])
    with store.connection() as db:
        version = current['version'] + 1
        stamp = _stamp()
        db.execute('''INSERT INTO channel_revisions(channel_id,version,config,status,created_by,created_at)
                      VALUES(?,?,?,?,?,?)''',
                   (channel_id, version, json.dumps(document, ensure_ascii=False), 'published', user_id, stamp))
        db.execute('''UPDATE source_channels SET version=?, status='verified', last_published_at=?,
                      updated_at=? WHERE id=?''', (version, stamp, stamp, channel_id))
    return get_channel(store, channel_id)


def set_channel_status(store, channel_id, status, message=''):
    if status not in STATUSES:
        raise ValueError('未知栏目状态')
    with store.connection() as db:
        db.execute('UPDATE source_channels SET status=?, updated_at=? WHERE id=?', (status, _stamp(), channel_id))


def channel_history(store, channel_id):
    """Published revisions, newest first."""
    with store.connection() as db:
        rows = db.execute('''SELECT version, status, note, created_at FROM channel_revisions
                             WHERE channel_id=? ORDER BY version DESC''', (channel_id,)).fetchall()
    return [dict(row) for row in rows]


def rollback_channel(store, channel_id, version=None, user_id=None):
    """Restore an earlier revision. It only goes back into collection after a fresh dry run."""
    current = get_channel(store, channel_id)
    if not current:
        raise KeyError(channel_id)
    with store.connection() as db:
        if version is None:
            row = db.execute('''SELECT * FROM channel_revisions WHERE channel_id=? AND version<?
                                ORDER BY version DESC LIMIT 1''', (channel_id, current['version'])).fetchone()
        else:
            row = db.execute('SELECT * FROM channel_revisions WHERE channel_id=? AND version=?',
                             (channel_id, version)).fetchone()
    if not row:
        raise ValueError('没有可回滚的历史版本')
    document = json.loads(row['config'])
    document['url'] = current['url']
    with store.connection() as db:
        db.execute('''UPDATE source_channels SET label=?, config=?, status='draft', version=?, updated_by=?,
                      updated_at=? WHERE id=?''',
                   (document.get('label', current['label']), json.dumps(document, ensure_ascii=False),
                    current['version'] + 1, user_id, _stamp(), channel_id))
        db.execute('''INSERT INTO channel_revisions(channel_id,version,config,status,note,created_by,created_at)
                      VALUES(?,?,?,?,?,?,?)''',
                   (channel_id, current['version'] + 1, json.dumps(document, ensure_ascii=False),
                    'rolled_back', f"回滚到 v{row['version']}", user_id, _stamp()))
    return get_channel(store, channel_id)


def record_probe(store, url, report, *, channel_id=None, user_id=None):
    """Store the evidence of one probe/dry-run; never changes a channel."""
    probe_id = 'probe-' + uuid.uuid4().hex[:20]
    with store.connection() as db:
        db.execute('''INSERT INTO channel_probes(id,channel_id,url,http_status,final_url,bytes,encoding,
                      needs_render,candidate_rows,dated_rows,sample,blocked,error,created_by,created_at)
                      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)''',
                   (probe_id, channel_id, url, None, report.get('final_url', ''),
                    report.get('bytes', 0), '', int(bool(report.get('needs_render'))),
                    report.get('candidate_rows', 0), report.get('dated_rows', 0),
                    json.dumps(report.get('sample', []), ensure_ascii=False),
                    int(bool(report.get('blocked'))), '', user_id, _stamp()))
    return probe_id


def recent_probe(store, channel_id, hours=24):
    since = (datetime.now(timezone.utc) - timedelta(hours=hours)).isoformat(timespec='seconds')
    with store.connection() as db:
        row = db.execute('''SELECT * FROM channel_probes WHERE channel_id=? AND created_at>=?
                            ORDER BY created_at DESC LIMIT 1''', (channel_id, since)).fetchone()
    return dict(row) if row else None


def verified_channel_for(store, source_id):
    """Return the published channel a source should collect with, if any."""
    with store.connection() as db:
        row = db.execute("SELECT * FROM source_channels WHERE source_id=? AND status='verified' "
                         "ORDER BY last_published_at DESC, updated_at DESC LIMIT 1", (source_id,)).fetchone()
    return _channel(row) if row else None


def verified_channels(store):
    """Return the newest published channel per source in one query."""
    with store.connection() as db:
        rows = db.execute("SELECT * FROM source_channels WHERE status='verified' "
                          "ORDER BY last_published_at DESC, updated_at DESC").fetchall()
    channels = {}
    for row in rows:
        channels.setdefault(row['source_id'], _channel(row))
    return channels


def reserve_usage(store, user_id, kind, count=1, limit=None):
    """Count one self-service action per user per Beijing day; raise past the limit."""
    limit = DAILY_LIMITS.get(kind, 0) if limit is None else limit
    day = datetime.now(CHINA_TIME).date().isoformat()
    with store.connection() as db:
        db.execute('BEGIN IMMEDIATE')
        row = db.execute('SELECT count FROM usage_daily WHERE day=? AND user_id=? AND kind=?',
                         (day, user_id, kind)).fetchone()
        used = row['count'] if row else 0
        if limit and used + count > limit:
            raise ValueError(f'今日额度已用完（{kind} 上限 {limit} 次），请明天再试')
        db.execute('''INSERT INTO usage_daily(day,user_id,kind,count,bytes) VALUES(?,?,?,?,0)
                      ON CONFLICT(day,user_id,kind) DO UPDATE SET count=count+excluded.count''',
                   (day, user_id, kind, count))
    return (limit - used - count) if limit else None


def usage_today(store, user_id, kind):
    day = datetime.now(CHINA_TIME).date().isoformat()
    with store.connection() as db:
        row = db.execute('SELECT count FROM usage_daily WHERE day=? AND user_id=? AND kind=?',
                         (day, user_id, kind)).fetchone()
    return row['count'] if row else 0

def channel_interval(channel, default_minutes=60):
    """Per-channel cadence in minutes; 0 or missing means the global interval."""
    schedule = (channel or {}).get('schedule') or {}
    try:
        value = int(schedule.get('interval_minutes') or 0)
    except (TypeError, ValueError):
        return default_minutes
    return value if value >= 5 else default_minutes


def due_channels(store, default_minutes=60, now_value=None):
    """Return {source_id: channel} for published channels whose own cadence elapsed."""
    current = now_value or _stamp()
    with store.connection() as db:
        rows = db.execute('''SELECT c.*, h.next_run_at FROM source_channels c
                             LEFT JOIN channel_health h ON h.channel_id=c.id
                             WHERE c.status='verified'
                             ORDER BY c.last_published_at DESC, c.updated_at DESC''').fetchall()
    due = {}
    for row in rows:
        if row['source_id'] in due:
            continue
        if row['next_run_at'] and row['next_run_at'] > current:
            continue
        due[row['source_id']] = _channel(row)
    return due


def _median(values):
    ordered = sorted(values)
    if not ordered:
        return 0
    middle = len(ordered) // 2
    return ordered[middle] if len(ordered) % 2 else (ordered[middle - 1] + ordered[middle]) / 2


def record_channel_run(store, channel, *, rows=0, dated=0, new_count=0, duration_ms=0,
                       status='success', http_status=None, default_minutes=60, force_interval_minutes=None):
    """Update health, baseline and cadence; flag a channel whose list suddenly shrank."""
    channel_id = channel['id']
    if force_interval_minutes is not None:
        # The owning scheduler (e.g. the Guizhou profile) is the single source of
        # truth for cadence; a channel's own default must not slow it down.
        try:
            interval = max(5, int(force_interval_minutes))
        except (TypeError, ValueError):
            interval = channel_interval(channel, default_minutes)
    else:
        interval = channel_interval(channel, default_minutes)
    ratio = round(dated / rows, 3) if rows else 0.0
    next_run = (datetime.now(timezone.utc) + timedelta(minutes=interval)).isoformat(timespec='seconds')
    with store.connection() as db:
        previous = db.execute('SELECT * FROM channel_health WHERE channel_id=?', (channel_id,)).fetchone()
        baseline = json.loads(previous['baseline'] or '{}') if previous else {}
        sample = [value for value in baseline.get('rows', []) if isinstance(value, (int, float))][-6:] + [rows]
        drift_streak = int(baseline.get('drift', 0) or 0)
        median = _median(sample[:-1]) if len(sample) > 1 else 0
        if median:
            if rows < median * 0.5:
                drift_streak += 1
            else:
                drift_streak = 0
        message = ''
        if drift_streak >= 2:
            message = f'列表行数连续偏低（最近 {rows} 行，近 7 次中位数 {median:g} 行），规则可能失效'
        baseline = {'rows': sample, 'drift': drift_streak}
        db.execute('''INSERT INTO channel_health(channel_id,rows_seen,dated_ratio,new_count,dup_ratio,duration_ms,
                      http_status,consecutive_failures,retry_at,last_run_at,baseline,message,next_run_at)
                      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
                      ON CONFLICT(channel_id) DO UPDATE SET rows_seen=excluded.rows_seen,
                      dated_ratio=excluded.dated_ratio,new_count=excluded.new_count,duration_ms=excluded.duration_ms,
                      http_status=excluded.http_status,consecutive_failures=excluded.consecutive_failures,
                      last_run_at=excluded.last_run_at,baseline=excluded.baseline,message=excluded.message,
                      next_run_at=excluded.next_run_at''',
                   (channel_id, rows, ratio, new_count, 0.0, int(duration_ms), http_status,
                    int(status not in ('success', 'empty')),
                    (datetime.now(timezone.utc) + timedelta(minutes=max(15, interval))).isoformat(timespec='seconds')
                    if status not in ('success', 'empty') else None,
                    _stamp(), json.dumps(baseline, ensure_ascii=False), message, next_run))
        if message:
            db.execute("UPDATE source_channels SET status='drifting', updated_at=? WHERE id=? AND status='verified'",
                       (_stamp(), channel_id))
    return {'drift': drift_streak, 'message': message, 'next_run_at': next_run}
