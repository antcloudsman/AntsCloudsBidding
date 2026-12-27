"""Additive, transactionally versioned migrations; never delete customer records."""
import hashlib
from ..source_policy import EXCLUDED_AGGREGATOR_DOMAINS


def migrate_search(db):
    db.execute('CREATE TABLE IF NOT EXISTS schema_migrations(version TEXT PRIMARY KEY,applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)')
    columns = {r[1] for r in db.execute('PRAGMA table_info(projects)')}
    if 'search_visible' not in columns:
        db.execute('ALTER TABLE projects ADD COLUMN search_visible INTEGER NOT NULL DEFAULT 0')
    version = 'search-visible-v1-' + hashlib.sha256('|'.join(sorted(EXCLUDED_AGGREGATOR_DOMAINS)).encode()).hexdigest()[:12]
    if not db.execute('SELECT 1 FROM schema_migrations WHERE version=?',(version,)).fetchone():
        db.execute('UPDATE projects SET search_visible=(is_result_notice(title,notice_type)=0 AND excluded_aggregator_url(url)=0)')
        db.execute('INSERT INTO schema_migrations(version) VALUES (?)',(version,))
    db.executescript('''
        CREATE INDEX IF NOT EXISTS projects_visible_date ON projects(search_visible,published_at DESC,created_at DESC,id);
        CREATE INDEX IF NOT EXISTS projects_visible_source ON projects(search_visible,source);
        CREATE INDEX IF NOT EXISTS projects_visible_region ON projects(search_visible,region);
        CREATE TRIGGER IF NOT EXISTS projects_visible_insert AFTER INSERT ON projects BEGIN
            UPDATE projects SET search_visible=(is_result_notice(NEW.title,NEW.notice_type)=0 AND excluded_aggregator_url(NEW.url)=0) WHERE id=NEW.id;
        END;
        CREATE TRIGGER IF NOT EXISTS projects_visible_update AFTER UPDATE OF title,notice_type,url ON projects BEGIN
            UPDATE projects SET search_visible=(is_result_notice(NEW.title,NEW.notice_type)=0 AND excluded_aggregator_url(NEW.url)=0) WHERE id=NEW.id;
        END;
    ''')


def migrate_fulltext(db):
    """Use SQLite's Unicode trigram index for contains searches of >=3 chars."""
    db.executescript('''
        CREATE INDEX IF NOT EXISTS projects_industry ON projects(industry);
        CREATE INDEX IF NOT EXISTS projects_detail_status ON projects(detail_status);
        CREATE INDEX IF NOT EXISTS projects_visible_title ON projects(search_visible,title,id);
        CREATE VIRTUAL TABLE IF NOT EXISTS projects_fts USING fts5(title,content='projects',content_rowid='rowid',tokenize='trigram');
    ''')
    if not db.execute("SELECT 1 FROM schema_migrations WHERE version='fulltext-v1'").fetchone():
        db.execute("INSERT INTO projects_fts(projects_fts) VALUES ('rebuild')")
        db.execute("INSERT INTO schema_migrations(version) VALUES ('fulltext-v1')")
    db.executescript('''
        CREATE TRIGGER IF NOT EXISTS projects_fts_insert AFTER INSERT ON projects BEGIN
            INSERT INTO projects_fts(rowid,title) VALUES (NEW.rowid,NEW.title);
        END;
        CREATE TRIGGER IF NOT EXISTS projects_fts_delete AFTER DELETE ON projects BEGIN
            INSERT INTO projects_fts(projects_fts,rowid,title) VALUES ('delete',OLD.rowid,OLD.title);
        END;
        CREATE TRIGGER IF NOT EXISTS projects_fts_update AFTER UPDATE OF title ON projects BEGIN
            INSERT INTO projects_fts(projects_fts,rowid,title) VALUES ('delete',OLD.rowid,OLD.title);
            INSERT INTO projects_fts(rowid,title) VALUES (NEW.rowid,NEW.title);
        END;
    ''')


def migrate_source_counts(db):
    columns={r[1] for r in db.execute('PRAGMA table_info(workbench_sources)')}
    if 'stored_count' not in columns:
        db.execute('ALTER TABLE workbench_sources ADD COLUMN stored_count INTEGER NOT NULL DEFAULT 0')
    if not db.execute("SELECT 1 FROM schema_migrations WHERE version='source-visible-counts-v1'").fetchone():
        db.execute('CREATE INDEX IF NOT EXISTS idx_project_sources_project_source ON project_sources(project_id,source_id)')
        counts=db.execute('''SELECT ps.source_id,count(*) FROM projects p INDEXED BY projects_visible_title
            CROSS JOIN project_sources ps INDEXED BY idx_project_sources_project_source ON ps.project_id=p.id
            WHERE p.search_visible=1 GROUP BY ps.source_id''').fetchall()
        db.execute('UPDATE workbench_sources SET stored_count=0')
        db.executemany('UPDATE workbench_sources SET stored_count=? WHERE id=?',[(row[1],row[0]) for row in counts])
        db.execute("INSERT INTO schema_migrations(version) VALUES ('source-visible-counts-v1')")
    db.executescript('''
        CREATE TRIGGER IF NOT EXISTS source_count_insert AFTER INSERT ON project_sources
        WHEN (SELECT search_visible FROM projects WHERE id=NEW.project_id)=1 BEGIN
            UPDATE workbench_sources SET stored_count=stored_count+1 WHERE id=NEW.source_id;
        END;
        CREATE TRIGGER IF NOT EXISTS source_count_delete AFTER DELETE ON project_sources
        WHEN (SELECT search_visible FROM projects WHERE id=OLD.project_id)=1 BEGIN
            UPDATE workbench_sources SET stored_count=stored_count-1 WHERE id=OLD.source_id;
        END;
        CREATE TRIGGER IF NOT EXISTS source_count_visibility AFTER UPDATE OF search_visible ON projects
        WHEN NEW.search_visible<>OLD.search_visible BEGIN
            UPDATE workbench_sources SET stored_count=stored_count+NEW.search_visible-OLD.search_visible
            WHERE id IN (SELECT source_id FROM project_sources WHERE project_id=NEW.id);
        END;
    ''')


def migrate_channels(db):
    """Add channel-level configuration, probe evidence, detail jobs and attachments.

    Additive only: a source without a channel row keeps the legacy adapter path,
    and the new columns are ignored by the previous release if it is started again.
    """
    db.execute('CREATE TABLE IF NOT EXISTS schema_migrations(version TEXT PRIMARY KEY,'
               'applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)')
    columns = {r[1] for r in db.execute('PRAGMA table_info(workbench_sources)')}
    for name, declaration in (
        ('config', "TEXT NOT NULL DEFAULT '{}'"),
        ('origin', "TEXT NOT NULL DEFAULT 'platform'"),
        ('template_id', 'TEXT'),
        ('template_version', 'TEXT'),
        ('owner_user_id', 'INTEGER'),
        ('version', 'INTEGER NOT NULL DEFAULT 1'),
        ('updated_at', 'TEXT'),
    ):
        if name not in columns:
            db.execute(f'ALTER TABLE workbench_sources ADD COLUMN {name} {declaration}')
    db.executescript('''
        CREATE TABLE IF NOT EXISTS source_channels (
            id TEXT PRIMARY KEY,
            source_id TEXT NOT NULL REFERENCES workbench_sources(id),
            url TEXT NOT NULL,
            label TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'draft',
            adapter TEXT NOT NULL DEFAULT 'rules',
            config TEXT NOT NULL DEFAULT '{}',
            version INTEGER NOT NULL DEFAULT 1,
            created_by INTEGER, updated_by INTEGER,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
            last_probe_at TEXT, last_verified_at TEXT, last_published_at TEXT,
            UNIQUE(source_id, url)
        );
        CREATE TABLE IF NOT EXISTS channel_revisions (
            channel_id TEXT NOT NULL REFERENCES source_channels(id),
            version INTEGER NOT NULL,
            config TEXT NOT NULL,
            status TEXT NOT NULL,
            note TEXT NOT NULL DEFAULT '',
            created_by INTEGER, created_at TEXT NOT NULL,
            PRIMARY KEY(channel_id, version)
        );
        CREATE TABLE IF NOT EXISTS channel_probes (
            id TEXT PRIMARY KEY, channel_id TEXT, url TEXT NOT NULL,
            http_status INTEGER, final_url TEXT, bytes INTEGER, encoding TEXT,
            needs_render INTEGER NOT NULL DEFAULT 0,
            candidate_rows INTEGER NOT NULL DEFAULT 0,
            dated_rows INTEGER NOT NULL DEFAULT 0,
            sample TEXT NOT NULL DEFAULT '[]',
            blocked INTEGER NOT NULL DEFAULT 0,
            error TEXT NOT NULL DEFAULT '',
            created_by INTEGER, created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS channel_health (
            channel_id TEXT PRIMARY KEY REFERENCES source_channels(id),
            rows_seen INTEGER NOT NULL DEFAULT 0,
            dated_ratio REAL NOT NULL DEFAULT 0,
            new_count INTEGER NOT NULL DEFAULT 0,
            dup_ratio REAL NOT NULL DEFAULT 0,
            duration_ms INTEGER NOT NULL DEFAULT 0,
            http_status INTEGER,
            consecutive_failures INTEGER NOT NULL DEFAULT 0,
            retry_at TEXT, last_run_at TEXT, baseline TEXT NOT NULL DEFAULT '{}',
            message TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS project_channels (
            project_id TEXT NOT NULL REFERENCES projects(id),
            channel_id TEXT NOT NULL REFERENCES source_channels(id),
            PRIMARY KEY(project_id, channel_id)
        );
        CREATE TABLE IF NOT EXISTS detail_jobs (
            project_id TEXT PRIMARY KEY REFERENCES projects(id),
            state TEXT NOT NULL DEFAULT 'pending',
            attempts INTEGER NOT NULL DEFAULT 0,
            next_at TEXT, last_error TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL,
            claimed_at TEXT, lease_until TEXT, worker_id TEXT,
            claim_count INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS project_attachments (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL REFERENCES projects(id),
            url TEXT NOT NULL,
            name TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'pending',
            path TEXT NOT NULL DEFAULT '',
            sha256 TEXT NOT NULL DEFAULT '',
            size INTEGER NOT NULL DEFAULT 0,
            content_type TEXT NOT NULL DEFAULT '',
            error TEXT NOT NULL DEFAULT '',
            fetched_at TEXT,
            attempts INTEGER NOT NULL DEFAULT 0,
            next_at TEXT,
            storage_key TEXT,
            UNIQUE(project_id, url)
        );
        CREATE TABLE IF NOT EXISTS usage_daily (
            day TEXT NOT NULL, user_id INTEGER NOT NULL, kind TEXT NOT NULL,
            count INTEGER NOT NULL DEFAULT 0, bytes INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY(day, user_id, kind)
        );
        CREATE TABLE IF NOT EXISTS round_channels (
            round_id TEXT NOT NULL,
            channel_id TEXT NOT NULL REFERENCES source_channels(id),
            status TEXT NOT NULL DEFAULT '', added INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY(round_id, channel_id)
        );
        CREATE INDEX IF NOT EXISTS source_channels_source ON source_channels(source_id);
        CREATE INDEX IF NOT EXISTS source_channels_status ON source_channels(status);
        CREATE INDEX IF NOT EXISTS channel_probes_channel ON channel_probes(channel_id, created_at);
        CREATE INDEX IF NOT EXISTS detail_jobs_state ON detail_jobs(state, next_at);
        CREATE INDEX IF NOT EXISTS project_attachments_project ON project_attachments(project_id);
        CREATE INDEX IF NOT EXISTS project_attachments_status ON project_attachments(status);
    ''')
    if not db.execute("SELECT 1 FROM schema_migrations WHERE version='channels-v1'").fetchone():
        db.execute("INSERT INTO schema_migrations(version) VALUES ('channels-v1')")
    health_columns = {r[1] for r in db.execute('PRAGMA table_info(channel_health)')}
    if 'next_run_at' not in health_columns:
        db.execute('ALTER TABLE channel_health ADD COLUMN next_run_at TEXT')
    migrate_details(db)
    migrate_sources_verification(db)
    migrate_collection_ops(db)


def migrate_sources_verification(db):
    """Add operator approval columns used by strict automatic scheduling.

    Additive and idempotent: existing sources default to ``auto_verified=0``
    (legacy behaviour unless ``BIDMONITOR_STRICT_AUTO=1``).  ``auto_verified_by``
    keeps the caller's value as-is (user id or name); ``auto_verified_at`` is an
    ISO timestamp.  The migration hangs off ``migrate_channels`` so every
    ``WorkbenchStore`` start applies it without changing the call chain.
    """
    db.execute('CREATE TABLE IF NOT EXISTS schema_migrations(version TEXT PRIMARY KEY,'
               'applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)')
    columns = {r[1] for r in db.execute('PRAGMA table_info(workbench_sources)')}
    if not columns:
        return
    for name, declaration in (
        ('auto_verified', 'INTEGER NOT NULL DEFAULT 0'),
        ('auto_verified_by', ''),
        ('auto_verified_at', 'TEXT'),
    ):
        if name not in columns:
            sql = f'ALTER TABLE workbench_sources ADD COLUMN {name}'
            if declaration:
                sql += ' ' + declaration
            db.execute(sql)
    if not db.execute("SELECT 1 FROM schema_migrations WHERE version='source-verification-v1'").fetchone():
        db.execute("INSERT INTO schema_migrations(version) VALUES ('source-verification-v1')")


def _main_database_file(db):
    try:
        rows = db.execute('PRAGMA database_list').fetchall()
    except Exception:
        return None
    for row in rows:
        name, filename = row[1], row[2]
        if name == 'main' and filename and filename != ':memory:':
            return filename
    return None


def migrate_details(db):
    """Add detail-job lease columns and attachment retry/storage key columns.

    Additive and idempotent: existing done jobs and attachment rows are kept.
    Legacy ``done`` attachment rows whose absolute path lives under the current
    attachments root get a relative ``storage_key`` backfilled.
    """
    db.execute('CREATE TABLE IF NOT EXISTS schema_migrations(version TEXT PRIMARY KEY,'
               'applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)')
    job_columns = {r[1] for r in db.execute('PRAGMA table_info(detail_jobs)')}
    if job_columns:
        for name, declaration in (
            ('claimed_at', 'TEXT'),
            ('lease_until', 'TEXT'),
            ('worker_id', 'TEXT'),
            ('claim_count', 'INTEGER NOT NULL DEFAULT 0'),
        ):
            if name not in job_columns:
                db.execute(f'ALTER TABLE detail_jobs ADD COLUMN {name} {declaration}')
        db.execute('CREATE INDEX IF NOT EXISTS detail_jobs_lease ON detail_jobs(state, lease_until)')
    attachment_columns = {r[1] for r in db.execute('PRAGMA table_info(project_attachments)')}
    if attachment_columns:
        for name, declaration in (
            ('attempts', 'INTEGER NOT NULL DEFAULT 0'),
            ('next_at', 'TEXT'),
            ('storage_key', 'TEXT'),
        ):
            if name not in attachment_columns:
                db.execute(f'ALTER TABLE project_attachments ADD COLUMN {name} {declaration}')
        db.execute('CREATE INDEX IF NOT EXISTS project_attachments_due '
                   'ON project_attachments(status, next_at)')
        filename = _main_database_file(db)
        if filename:
            from pathlib import Path
            from .details import relative_storage_key
            root = Path(filename).resolve().parent.parent / 'attachments'
            rows = db.execute(
                """SELECT id, path FROM project_attachments
                   WHERE status='done' AND (storage_key IS NULL OR storage_key='')
                     AND path IS NOT NULL AND path<>''""").fetchall()
            for row in rows:
                key = relative_storage_key(root, row[1])
                if key:
                    db.execute('UPDATE project_attachments SET storage_key=? WHERE id=?', (key, row[0]))
    if not db.execute("SELECT 1 FROM schema_migrations WHERE version='detail-ops-v1'").fetchone():
        db.execute("INSERT INTO schema_migrations(version) VALUES ('detail-ops-v1')")


def migrate_collection_ops(db):
    """Additive tables for Guizhou profile scheduling, run metrics, rate limits and alerts."""
    db.executescript('''
        CREATE TABLE IF NOT EXISTS collection_profiles (
            profile_id TEXT PRIMARY KEY, region TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
            config TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS collection_run_stats (
            id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, source_id TEXT NOT NULL,
            started_at TEXT NOT NULL, finished_at TEXT NOT NULL, status TEXT NOT NULL,
            listed_count INTEGER NOT NULL DEFAULT 0, new_count INTEGER NOT NULL DEFAULT 0,
            duration_ms INTEGER NOT NULL DEFAULT 0, http_status INTEGER,
            rate_limited INTEGER NOT NULL DEFAULT 0, window_start TEXT, window_end TEXT,
            message TEXT NOT NULL DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS collection_run_stats_source_time
            ON collection_run_stats(source_id, finished_at DESC);
        CREATE TABLE IF NOT EXISTS collection_rate_limits (
            id INTEGER PRIMARY KEY AUTOINCREMENT, source_id TEXT NOT NULL, host TEXT NOT NULL DEFAULT '',
            kind TEXT NOT NULL, http_status INTEGER, retry_after_seconds INTEGER NOT NULL DEFAULT 0,
            detected_at TEXT NOT NULL, cooldown_until TEXT NOT NULL DEFAULT '',
            message TEXT NOT NULL DEFAULT '', run_id TEXT NOT NULL DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS collection_rate_limits_source_time
            ON collection_rate_limits(source_id, detected_at DESC);
        CREATE TABLE IF NOT EXISTS collection_alerts (
            id INTEGER PRIMARY KEY AUTOINCREMENT, alert_key TEXT NOT NULL UNIQUE, source_id TEXT,
            level TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, message TEXT NOT NULL DEFAULT '',
            details TEXT NOT NULL DEFAULT '{}', state TEXT NOT NULL DEFAULT 'open',
            occurrences INTEGER NOT NULL DEFAULT 1, first_seen_at TEXT NOT NULL,
            last_seen_at TEXT NOT NULL, acked_by INTEGER, acked_at TEXT, resolved_at TEXT,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS collection_alerts_state_time
            ON collection_alerts(state, last_seen_at DESC);
        CREATE TABLE IF NOT EXISTS alert_webhook_outbox (
            id INTEGER PRIMARY KEY AUTOINCREMENT, alert_key TEXT NOT NULL DEFAULT '',
            url TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
            attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 5,
            last_error TEXT NOT NULL DEFAULT '', next_attempt_at TEXT NOT NULL,
            created_at TEXT NOT NULL, sent_at TEXT
        );
        CREATE INDEX IF NOT EXISTS alert_webhook_outbox_due
            ON alert_webhook_outbox(status, next_attempt_at);
    ''')
    if not db.execute("SELECT 1 FROM schema_migrations WHERE version='collection-ops-v1'").fetchone():
        db.execute("INSERT INTO schema_migrations(version) VALUES ('collection-ops-v1')")
    if not db.execute("SELECT 1 FROM schema_migrations WHERE version='collection-ops-outbox-v1'").fetchone():
        db.execute("INSERT INTO schema_migrations(version) VALUES ('collection-ops-outbox-v1')")
