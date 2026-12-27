"""Persistent source health and a single non-overlapping local collection scheduler."""
import json
import logging
import os
import shutil
import sqlite3
import threading
import time
import uuid
from pathlib import Path
from urllib.parse import urlsplit
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone

from .sources import catalogue
from ..source_policy import excluded_aggregator_source, excluded_aggregator_url
from .sectors import matches_industry, source_sectors, source_names
from .feeds import collect_source, FeedUnavailable
from ..storage.workbench import now, ConflictError
from .. import collection_ops


ROUND_SOURCE_DEFAULT = 200
ROUND_PAGES_DEFAULT = 600


class RoundInterrupted(RuntimeError):
    """A local storage error stopped consuming sources; the round queue is kept for resume."""
    def __init__(self, message, retry_soon=True):
        super().__init__(message)
        self.retry_soon = retry_soon


def source_priority(source):
    """Order sources per round: verified rule channels, recent success, then the rest."""
    status = source.get('status')
    return (0 if source.get('rule_channel') else 1,
            0 if status == 'success' else 1,
            {'pending': 0, 'needs_adapter': 1, 'error': 2}.get(status, 3),
            source.get('channel') != '省站直采')


def strict_auto_enabled():
    """Whether automatic rounds are limited to explicitly approved sources."""
    return (os.environ.get('BIDMONITOR_STRICT_AUTO') or '').strip() == '1'


def source_auto_allowed(source):
    """A strict automatic round accepts operator-approved sources or verified rule channels."""
    if source.get('auto_verified'):
        return True
    channel = source.get('rule_channel')
    return isinstance(channel, dict) and channel.get('status') == 'verified'


REGION_ALIASES = {
    '贵州': ('贵州', '贵阳', '遵义', '六盘水', '安顺', '毕节', '铜仁', '黔东南', '黔南', '黔西南'),
}
PRIMARY_REGION_SOURCES = {
    '贵州': frozenset({'direct-trade-52', 'direct-gov-52'}),
}


def collection_region_scope(environ=None):
    env = os.environ if environ is None else environ
    return (env.get('BIDMONITOR_COLLECT_REGION') or '').strip()


def region_matches_source(source, region):
    """Match sources belonging to a province scope without relying only on province."""
    if not region:
        return True
    province = str(source.get('province') or '')
    if region in province or (province and province in region and province not in ('全国', '待核实')):
        return True
    text = f"{source.get('name') or ''} {source.get('url') or ''}"
    return any(alias in text for alias in REGION_ALIASES.get(region, (region,)))


def select_region_sources(sources, region, primary_only=True):
    """Prefer verified provincial adapters; operator-approved sources may join."""
    if not region:
        return list(sources)
    matched = [s for s in sources if region_matches_source(s, region)]
    if not primary_only:
        return matched
    return [s for s in matched if is_primary_region_source(s, region) or bool(s.get('auto_verified'))]


def is_primary_region_source(source, region):
    primary = PRIMARY_REGION_SOURCES.get(region, frozenset())
    return (source.get('id') in primary
            or (source.get('adapter') in ('province_guizhou', 'province_zcy')
                and str(source.get('id') or '').startswith('direct-')))


def source_host(source):
    if source['adapter'] == 'national':
        return 'ggzy.gov.cn'
    parsed = urlsplit(source.get('list_url') or source['url'])
    port = f':{parsed.port}' if parsed.port not in (None, 80, 443) else ''
    return parsed.hostname.removeprefix('www.') + port


def future(minutes):
    return (datetime.now(timezone.utc) + timedelta(minutes=minutes)).isoformat(timespec='seconds')


def load_source_catalogue(store, sources=None):
    built_in = sources if sources is not None else catalogue()
    rows = {s['id']: dict(s) for s in built_in if not excluded_aggregator_source(s)}
    for source in store.setting('custom_sources', []):
        if not excluded_aggregator_source(source):
            rows[source['id']] = rows.get(source['id'], {}) | source
    for source in rows.values():
        source['sectors'] = source_sectors(source)
    return rows


def source_rows(store, sources):
    with store.connection() as db:
        health = {r['id']: dict(r) for r in db.execute('SELECT * FROM workbench_sources')}
    coverage = store.setting('source_coverage', {})
    rows = []
    for source in sources:
        status = health.get(source['id'])
        if status is not None:
            rows.append(source | status | coverage.get(source['id'], {}) | {
                'enabled': bool(status['enabled']), 'stored_count': status['stored_count']})
    return rows


def filter_source_scope(sources, industry, sector):
    matched = [s for s in sources if matches_industry(s, industry) and matches_industry(s, sector)]
    return {'ids': [s['id'] for s in matched],
            'names': sorted({name for s in matched for name in source_names(s)})}


class CollectionService:
    def __init__(self, store, runner=collect_source, sources=None):
        self.store, self.runner = store, runner
        self.catalogue = load_source_catalogue(store, sources)
        self.lock, self.national_lock = threading.RLock(), threading.Lock()
        self.attach_channels()
        self.stop, self.closed, self.wake = threading.Event(), threading.Event(), threading.Event()
        self.worker = self.scheduler = None
        self.discovered_candidates = []
        saved_host_blocks = store.setting('source_host_blocks', None)
        self.host_blocks = saved_host_blocks or {}
        self.job = dict(running=False, message='等待采集', count=0, completed=0, total=0, failures=0)
        self.job.update(store.setting('collection_last_job', {}))
        self.job['running'] = False
        with store.connection() as db:
            db.executemany('INSERT OR IGNORE INTO workbench_sources(id) VALUES (?)', [(k,) for k in self.catalogue])
            for source in self.catalogue.values():
                name = source['name'] + ('（全国平台汇聚）' if source['adapter'] == 'national' else '')
                if source['id'] == 'ccgp':
                    name = '中国政府采购网'
                db.execute('UPDATE workbench_sources SET search_name=? WHERE id=?', (name, source['id']))
            if saved_host_blocks is None:
                for row in db.execute("SELECT id FROM workbench_sources WHERE status='blocked'"):
                    if row['id'] in self.catalogue:
                        host = source_host(self.catalogue[row['id']])
                        self.host_blocks[host] = list(dict.fromkeys(self.host_blocks.get(host, []) + [row['id']]))[:3]
        if saved_host_blocks is None:
            self.store.set_setting('source_host_blocks', self.host_blocks)
        default = dict(enabled=True, continuous=False, interval_minutes=60, pages_per_source=3,
                       max_sources_per_round=ROUND_SOURCE_DEFAULT, max_pages_per_round=ROUND_PAGES_DEFAULT,
                       next_run=future(60), last_run=None)
        self.schedule = default | store.setting('collection_schedule', {})
        for field, upper in (('max_sources_per_round', 1000), ('max_pages_per_round', 5000)):
            try:
                value = int(self.schedule.get(field) or default[field])
            except (TypeError, ValueError):
                value = default[field]
            self.schedule[field] = min(upper, max(1, value))
        self.store.set_setting('collection_schedule', self.schedule)
        self.active_round = store.setting('collection_active_round')
        self.legacy_job = None
        if self.active_round:
            self.job = self._round_snapshot(self.active_round)
        elif not store.setting('collection_queue_initialized', False):
            saved = store.setting('collection_legacy_job', {})
            if saved and saved.get('last_run') == self.schedule['last_run']:
                self.legacy_job = saved['job']
            else:
                self.legacy_job = self._legacy_automatic_job()
                if self.legacy_job:
                    store.set_setting('collection_legacy_job', dict(last_run=self.schedule['last_run'], job=self.legacy_job))

    def _legacy_automatic_job(self):
        """The old collector saved source health but no queue. Verify the round before using it."""
        if not (self.schedule['enabled'] and self.schedule['continuous'] and self.schedule['last_run']):
            return None
        previous = self.job
        try:
            path = Path(self.store.db_path).with_name('health.json')
            heartbeat = json.loads(path.read_text(encoding='utf-8'))
            live = heartbeat.get('collection', {})
        except (OSError, ValueError, AttributeError):
            live = {}
        for job in (previous, live):
            if not isinstance(job, dict) or job.get('trigger') != '自动更新' or any(
                    job.get(field) for field in ('source_id', 'explicit_sources', 'industry', 'sector')):
                continue
            try:
                started = datetime.fromisoformat(job['started_at'])
                scheduled = datetime.fromisoformat(self.schedule['last_run'])
                if not 0 <= (scheduled - started).total_seconds() <= 1:
                    continue
                if job is previous:
                    if not job.get('finished_at'):
                        continue
                    if job.get('completed', 0) >= job['total']:
                        if not job.get('message', '').startswith('已停止'):
                            continue
                        # 2.1.0 included interrupted in-flight workers in its completed count.
                        with self.store.connection() as db:
                            if not db.execute("""SELECT 1 FROM workbench_sources WHERE status='stopped'
                                AND last_attempt>=? AND last_attempt<=? LIMIT 1""",
                                              (job['started_at'], job['finished_at'])).fetchone():
                                continue
                elif not job.get('running') or (previous.get('finished_at') and
                        previous['finished_at'] > self.schedule['last_run']):
                    continue
                elif previous.get('started_at') == job['started_at'] and previous.get('finished_at'):
                    continue
            except (KeyError, TypeError, ValueError):
                continue
            return job
        return None

    def _round_snapshot(self, state):
        with self.store.connection() as db:
            counts = db.execute("""SELECT count(*) AS total, count(nullif(status,'')) AS completed,
                       coalesce(sum(CASE WHEN status<>'' THEN added ELSE 0 END),0) AS count,
                       coalesce(sum(status NOT IN ('','empty','success','skipped')),0) AS failures
                       FROM collection_queue WHERE round_id=?""", (state['id'],)).fetchone()
        return state['job'] | dict(counts) | dict(running=False, discovered=state['discovered'],
                                                  resumed=True, message='已保存采集进度，等待继续')

    def _pending_sources(self, state, available):
        by_id = {s['id']: s for s in available}
        with self.store.connection() as db:
            ids = [r[0] for r in db.execute("""SELECT source_id FROM collection_queue
                       WHERE round_id=? AND wave=? AND status='' ORDER BY rowid""", (state['id'], state['wave']))]
            removed = [(state['id'], key) for key in ids if key not in by_id]
            db.executemany("UPDATE collection_queue SET status='skipped' WHERE round_id=? AND source_id=?", removed)
        return [by_id[key] for key in ids if key in by_id]

    def _record_host_block(self, source, db):
        host = source_host(source)
        observations = set(self.host_blocks.get(host, []))
        observations.add(source['id'])
        blocks = self.host_blocks | {host: sorted(observations)[:3]}
        self.store.set_setting('source_host_blocks', blocks, db=db)
        # Three independently blocked channels establish a site-wide skip.
        if len(blocks[host]) >= 3:
            keys = [s['id'] for s in self.catalogue.values() if source_host(s) == host]
            db.executemany("UPDATE workbench_sources SET enabled=0,status='blocked',message=? WHERE id=?",
                           [('同一站点多个频道限制访问，已停用该站点；可手动启用来源后重试', key) for key in keys])
        return blocks

    def _clear_host_block(self, source):
        with self.lock:
            if self.host_blocks.pop(source_host(source), None) is not None:
                self.store.set_setting('source_host_blocks', self.host_blocks)

    def import_sources(self, content):
        from .registry import parse_import
        return self.add_sources(parse_import(content))

    def add_sources(self, candidates, *, round_state=None):
        from .registry import source_identity
        with self.lock:
            # Treat http/https spellings and trailing slashes as the same list.
            known = {source_identity({'url': s[field]}) for s in self.catalogue.values()
                     for field in ('url', 'list_url') if s.get(field)}
            added, duplicate = [], 0
            for source in candidates:
                if excluded_aggregator_source(source):
                    continue
                keys = {source_identity({'url': source[field]}) for field in ('url', 'list_url') if source.get(field)}
                if keys & known:
                    duplicate += 1
                    continue
                known.update(keys)
                added.append(source)
            # Persist definitions and health atomically, before publishing them in memory.
            with self.store.connection() as db:
                if added:
                    custom = self.store.setting('custom_sources', [], db=db) + added
                    self.store.set_setting('custom_sources', custom, db=db)
                db.executemany('INSERT OR IGNORE INTO workbench_sources(id,search_name,enabled,status,message) VALUES (?,?,?,?,?)',
                               [(s['id'], s['name'], 0, 'blocked', '同站多个频道限制访问，新入口已跳过')
                                if len(self.host_blocks.get(source_host(s), [])) >= 3 else
                                (s['id'], s['name'], 1, 'pending', '') for s in added])
                if round_state:
                    next_wave = round_state['wave'] + 1
                    scope = round_state['job']
                    expand = next_wave < 3 and not (scope.get('source_id') or scope.get('explicit_sources'))
                    plan = dict(round_state.get('page_plan') or {})
                    budget_sources = int(round_state.get('max_sources') or self.schedule.get('max_sources_per_round')
                                         or ROUND_SOURCE_DEFAULT)
                    budget_pages = int(round_state.get('max_pages') or self.schedule.get('max_pages_per_round')
                                       or ROUND_PAGES_DEFAULT)
                    assigned_sources = int(round_state.get('assigned_sources', len(plan)))
                    assigned_pages = int(round_state.get('assigned_pages', sum(plan.values())))
                    base_pages = int(round_state.get('pages') or self.schedule['pages_per_source'])
                    queued, skipped = [], []
                    if added and expand:
                        for s in added:
                            if not (matches_industry(s, scope['industry']) and matches_industry(s, scope['sector'])):
                                continue
                            if assigned_sources >= budget_sources or budget_pages - assigned_pages <= 0:
                                skipped.append(s['id'])
                                continue
                            source_pages = min(base_pages, budget_pages - assigned_pages)
                            queued.append(s['id'])
                            plan[s['id']] = source_pages
                            assigned_sources += 1
                            assigned_pages += source_pages
                        if queued:
                            db.executemany("""INSERT OR IGNORE INTO collection_queue(round_id,source_id,wave)
                                       SELECT ?,id,? FROM workbench_sources WHERE id=? AND enabled=1""",
                                           [(round_state['id'], next_wave, key) for key in queued])
                    deferred_sources = list(round_state.get('deferred_sources') or []) + skipped
                    updated = round_state | dict(wave=next_wave if added and expand else 3,
                                                 discovered=round_state['discovered'] + len(added),
                                                 page_plan=plan, assigned_sources=assigned_sources,
                                                 assigned_pages=assigned_pages,
                                                 deferred_sources=deferred_sources,
                                                 deferred_discovered=round_state.get('deferred_discovered', 0) + len(skipped))
                    if 'job' in round_state:
                        updated['job'] = dict(round_state['job']) | dict(
                            discovered=updated['discovered'], deferred=len(deferred_sources),
                            deferred_sources=deferred_sources)
                    self.store.set_setting('collection_active_round', updated, db=db)
                    db.execute("UPDATE collection_queue SET candidates='[]' WHERE round_id=? AND wave=? AND candidates<>'[]'",
                               (round_state['id'], round_state['wave']))
            self.catalogue.update({s['id']: s for s in added})
            if round_state:
                round_state.update(updated)
        return {'added': len(added), 'duplicates': duplicate, 'total': len(self.catalogue)}

    def snapshot(self):
        with self.lock:
            job = dict(self.job)
        try:
            with self.store.connection() as db:
                approved = db.execute(
                    'SELECT count(*) FROM workbench_sources WHERE enabled=1 AND auto_verified=1').fetchone()[0]
        except sqlite3.Error:
            approved = None
        return job | {'auto_verified': approved, 'strict_auto': strict_auto_enabled()}

    def sources(self):
        with self.lock:
            catalogue = list(self.catalogue.values())
        return source_rows(self.store, catalogue)

    def attach_channels(self):
        """Give every source its newest published channel so collection uses rules."""
        from ..storage.channels import verified_channels
        channels = verified_channels(self.store)
        with self.lock:
            for key, source in self.catalogue.items():
                channel = channels.get(key)
                if channel is not None:
                    source['rule_channel'] = channel
                else:
                    source.pop('rule_channel', None)
        return len(channels)

    def channel_due(self):
        """Source ids whose published channel may run now, honouring per-channel cadence."""
        from ..storage.channels import due_channels
        return set(due_channels(self.store, self.schedule.get('interval_minutes', 60)))

    def source_scope(self, industry='', sector=''):
        with self.lock:
            return filter_source_scope(self.catalogue.values(), industry, sector)

    def schedule_snapshot(self):
        with self.lock:
            data = dict(self.schedule)
        if collection_ops.profile_scheduler_active():
            # While the profile owns automatic collection the legacy schedule
            # enabled flag must reflect (and never contradict) the profile.
            try:
                data['enabled'] = bool(collection_ops.get_profile(self.store).get('enabled', True))
            except Exception:
                data['enabled'] = False
            data['managed_by'] = 'profile'
        else:
            data['managed_by'] = 'schedule'
        return data

    def configure(self, enabled, interval_minutes, pages_per_source, continuous=False,
                  max_sources_per_round=None, max_pages_per_round=None):
        if not 15 <= interval_minutes <= 1440 or not 1 <= pages_per_source <= 20:
            raise ValueError('更新间隔须为 15–1440 分钟，每个来源 1–20 页')
        updates = {}
        if max_sources_per_round is not None:
            if isinstance(max_sources_per_round, bool) or not isinstance(max_sources_per_round, int) \
                    or not 1 <= max_sources_per_round <= 1000:
                raise ValueError('每轮来源预算须为 1–1000 个')
            updates['max_sources_per_round'] = max_sources_per_round
        if max_pages_per_round is not None:
            if isinstance(max_pages_per_round, bool) or not isinstance(max_pages_per_round, int) \
                    or not 1 <= max_pages_per_round <= 5000:
                raise ValueError('每轮页数预算须为 1–5000 页')
            updates['max_pages_per_round'] = max_pages_per_round
        with self.lock:
            self.schedule.update(enabled=enabled, continuous=continuous, interval_minutes=interval_minutes,
                                 pages_per_source=pages_per_source, **updates,
                                 next_run=(now() if continuous else future(interval_minutes)) if enabled else None)
            self.store.set_setting('collection_schedule', self.schedule)
            if collection_ops.profile_scheduler_active():
                # Single control plane: toggling the legacy "automatic update"
                # switch manages profile.enabled while the profile is active, so
                # "已暂停" can never coexist with profile-driven collection.
                try:
                    collection_ops.update_profile(self.store, {'enabled': bool(enabled)})
                except Exception:
                    logging.getLogger('bidmonitor.collection').exception('profile_schedule_sync_failed')
            self.wake.set()
        return self.schedule_snapshot()

    def automatic_enabled(self):
        """Guizhou profile owns automatic scheduling while it is active."""
        if collection_ops.profile_scheduler_active():
            try:
                return bool(collection_ops.get_profile(self.store).get('enabled', True))
            except Exception:
                return False
        return bool(self.schedule['enabled'])

    def _profile_source_ids(self):
        """Enabled source ids owned by the active collection profile."""
        if not collection_ops.profile_scheduler_active():
            return set()
        try:
            profile = collection_ops.get_profile(self.store)
        except Exception:
            return set()
        return {sid for sid, cfg in (profile.get('sources') or {}).items() if cfg.get('enabled', True)}

    def _is_primary_source(self, source):
        """A primary source keeps enabled=1 through cooldown regardless of region env.

        Identity comes from the source id/adapter set or active profile
        membership, not from BIDMONITOR_COLLECT_REGION being non-empty.
        """
        source = source or {}
        region = collection_region_scope()
        if region and is_primary_region_source(source, region):
            return True
        sid = source.get('id')
        if any(sid in ids for ids in PRIMARY_REGION_SOURCES.values()):
            return True
        return sid in self._profile_source_ids()

    def _record_tick_error(self, message):
        """Surface scheduler start failures at a bounded rate instead of silence."""
        stamp = time.monotonic()
        if stamp - getattr(self, '_tick_error_at', 0.0) < 60:
            return
        self._tick_error_at = stamp
        try:
            self.store.record_run('定时调度', 'error', 0, message[:300])
        except Exception:
            logging.getLogger('bidmonitor.collection').exception('scheduler_error_metric_failed')

    def enable(self, key, enabled):
        if key not in self.catalogue:
            raise KeyError(key)
        if enabled:
            self._clear_host_block(self.catalogue[key])
        with self.store.connection() as db:
            db.execute('UPDATE workbench_sources SET enabled=? WHERE id=?', (int(enabled), key))
        return {'saved': True}

    def start(self, key=None, automatic=False, provincial=False, pending_only=False, industry='', sector='', source_name='', source_ids=None):
        with self.lock:
            if self.job['running']:
                raise ConflictError('已有采集任务正在运行')
        self.attach_channels()
        available = self.sources()
        strict_skipped = 0
        profile_active = collection_ops.profile_scheduler_active()
        profile_sources = {}
        if profile_active:
            try:
                profile_sources = collection_ops.get_profile(self.store).get('sources') or {}
            except Exception:
                profile_sources = {}
        with self.lock:
            if self.closed.is_set():
                raise ConflictError('服务正在关闭')
            if shutil.disk_usage(Path(self.store.db_path).parent).free < 1024**3:
                raise ConflictError('磁盘剩余不足 1 GB，暂停新一轮采集，请联系管理员')
            if self.job['running']:
                raise ConflictError('已有采集任务正在运行')
            if automatic and not self.automatic_enabled():
                raise ConflictError('自动采集已暂停')
            if key and key not in self.catalogue:
                raise KeyError(key)
            if automatic and self.active_round:
                state = self.active_round
                pending = self._pending_sources(state, available)
                pending = self._strict_pending(state, pending)
                self.job = self._round_snapshot(state)
                self.job.update(running=True, message=f"接续上轮采集，已处理 {self.job['completed']}/{self.job['total']} 个来源")
                return self._launch(pending, state['pages'], state)
            sources = [s for s in available if s['id'] == key] if key else [s for s in available if s['enabled']]
            if automatic and not key and strict_auto_enabled():
                owned = {sid for sid, cfg in profile_sources.items() if cfg.get('enabled', True)}
                allowed = [s for s in sources if source_auto_allowed(s) or s['id'] in owned]
                strict_skipped = len(sources) - len(allowed)
                sources = allowed
            region_scope = collection_region_scope()
            if region_scope and not key and source_ids is None:
                primary_only = os.environ.get('BIDMONITOR_REGION_PRIMARY_ONLY', '1') != '0'
                sources = select_region_sources(sources, region_scope, primary_only=primary_only)
            sources = [s for s in sources if matches_industry(s, industry) and matches_industry(s, sector)
                       and (not source_name or source_name in source_names(s))]
            requested = None
            if source_ids is not None:
                requested = set(source_ids)
                sources = [s for s in sources if s['id'] in requested]
            if pending_only:
                sources = [s for s in sources if s['status'] in ('pending', 'interrupted', 'stopped')]
            if provincial:
                sources = [s for s in sources if s.get('channel') == '省站直采']
            sources.sort(key=source_priority)
            # A manual bulk run must not defeat a server's rate-limit cooldown.
            # Any retry_at in the future (429, 403, CAPTCHA, ...) is honoured for
            # both automatic and manual bulk runs; clearing cooldown is explicit.
            cooldown = [s for s in sources if s['retry_at'] and s['retry_at'] > now()]
            if cooldown and key and not automatic and len(sources) == 1:
                raise ConflictError('该来源仍在冷却中，请先清除冷却后再手动采集')
            sources = [s for s in sources if s not in cooldown]
            if automatic:
                sources = [s for s in sources if s['status'] != 'needs_adapter' and (not s['retry_at'] or s['retry_at'] <= now())]
                if not profile_active:
                    # Profile mode owns cadence: verified channels must not impose
                    # the global 60-minute channel gate on 10/15-minute sources.
                    due = self.channel_due()
                    sources = [s for s in sources if 'rule_channel' not in s or s['id'] in due]
            legacy_done = []
            if automatic and self.legacy_job:
                cutoff = self.schedule['last_run']
                if self.legacy_job.get('running'):
                    cutoff = max(cutoff, self.job.get('finished_at') or '')
                legacy_done = [s for s in available if (s['last_attempt'] or '') > cutoff and
                               s['status'] in ('success', 'empty', 'partial', 'error', 'needs_adapter')]
                done_ids = {s['id'] for s in legacy_done}
                sources = [s for s in sources if s['id'] not in done_ids]
            # Per-round budget. A manual single-source run is never blocked by it.
            # A scheduler-selected single due source is NOT a manual run and must
            # keep its profile page count (e.g. gov-52 uses 2 pages, not 3).
            manual_single = (not automatic) and (bool(key) or (requested is not None and len(requested) <= 1))
            budget_sources = int(self.schedule.get('max_sources_per_round') or ROUND_SOURCE_DEFAULT)
            budget_pages = int(self.schedule.get('max_pages_per_round') or ROUND_PAGES_DEFAULT)
            base_pages = self.schedule['pages_per_source']
            profile_pages = {}
            if profile_active:
                profile_pages = {sid: int(cfg.get('pages') or base_pages)
                                 for sid, cfg in profile_sources.items()}
            selected, deferred, page_plan = [], [], {}
            pages_left = budget_pages
            for source in sources:
                if not manual_single and (len(selected) >= budget_sources or pages_left <= 0):
                    deferred.append(source)
                    continue
                if manual_single:
                    source_pages = int(profile_pages.get(source['id'], base_pages))
                else:
                    source_pages = min(profile_pages.get(source['id'], base_pages), pages_left)
                selected.append(source)
                page_plan[source['id']] = source_pages
                pages_left -= source_pages
            sources = selected
            if not sources and not legacy_done:
                if automatic:
                    self.schedule['next_run'] = future(self.schedule['interval_minutes'])
                    self.store.set_setting('collection_schedule', self.schedule)
                if automatic and strict_skipped:
                    raise ValueError('严格模式下没有已批准自动采集的来源；请使用 manage approve-sources 批准来源或关闭 BIDMONITOR_STRICT_AUTO')
                raise ValueError('当前行业或来源范围内没有可采集的已启用来源，请检查来源状态或筛选条件')
            if key:
                self._clear_host_block(self.catalogue[key])
            scope_label = ' / '.join(dict.fromkeys(x for x in ((region_scope if not key and source_ids is None else ''), industry, sector, source_name) if x)) or ('当前来源筛选' if source_ids is not None else '全部行业')
            scope_message = f'正在采集：{scope_label}…'
            if deferred:
                scope_message += f'（预算内 {len(sources)} 个，顺延 {len(deferred)} 个）'
            job = dict(running=True, industry=industry, sector=sector, explicit_sources=source_ids is not None, scope_label=scope_label, message=scope_message, count=0, completed=0,
                            total=len(sources), failures=0, discovered=0,
                            deferred=len(deferred), deferred_sources=[s['id'] for s in deferred],
                            strict_skipped=strict_skipped,
                            budget=dict(max_sources_per_round=budget_sources, max_pages_per_round=budget_pages,
                                        selected=len(sources), pages=sum(page_plan.values())),
                            cooldown_skipped=[s['name'] for s in cooldown], trigger='自动更新' if automatic else '手动采集', started_at=now(), finished_at=None, source_id=key or source_name or ('省站直采' if provincial else None))
            if automatic and self.legacy_job:
                job.update(started_at=self.legacy_job['started_at'], legacy_completed=len(legacy_done),
                                completed=len(legacy_done), total=len(sources) + len(legacy_done),
                                failures=sum(s['status'] not in ('success', 'empty') for s in legacy_done))
            schedule = self.schedule | dict(last_run=job['started_at'])
            pages = base_pages
            state = None
            with self.store.connection() as db:
                if automatic:
                    state = dict(id=uuid.uuid4().hex, pages=pages, wave=0, discovered=0, job=dict(job),
                                 page_plan=dict(page_plan), assigned_sources=len(page_plan),
                                 assigned_pages=sum(page_plan.values()), max_sources=budget_sources,
                                 max_pages=budget_pages,
                                 deferred_sources=[s['id'] for s in deferred])
                    db.executemany('INSERT INTO collection_queue(round_id,source_id,wave,status) VALUES (?,?,0,?)',
                                   [(state['id'], s['id'], s['status']) for s in legacy_done] +
                                   [(state['id'], s['id'], '') for s in sources])
                    self.store.set_setting('collection_queue_initialized', True, db=db)
                    self.store.set_setting('collection_active_round', state, db=db)
                if self.legacy_job:
                    db.execute("DELETE FROM workbench_settings WHERE key='collection_legacy_job'")
                self.store.set_setting('collection_schedule', schedule, db=db)
            self.job, self.schedule = job, schedule
            if automatic:
                self.active_round = state
            self.legacy_job = None
            return self._launch(sources, pages, state, page_plan)

    def _launch(self, sources, pages, state=None, page_plan=None):
        self.stop.clear()
        self.discovered_candidates = []
        if page_plan is None and state:
            page_plan = state.get('page_plan') or {}
        self.worker = threading.Thread(target=self._collect, args=(sources, pages, state, page_plan), daemon=True, name='workbench-collector')
        try:
            self.worker.start()
        except RuntimeError:
            self.job.update(running=False, message='采集线程启动失败')
            raise
        return dict(self.job)

    def _strict_pending(self, state, pending):
        """Drop unapproved pending queue rows during a strict automatic round."""
        if not strict_auto_enabled():
            return pending
        owned = self._profile_source_ids()
        allowed = [s for s in pending if source_auto_allowed(s) or s['id'] in owned]
        if len(allowed) != len(pending):
            blocked = [s['id'] for s in pending if not source_auto_allowed(s)]
            with self.store.connection() as db:
                db.executemany("UPDATE collection_queue SET status='skipped' WHERE round_id=? AND source_id=?",
                               [(state['id'], source_id) for source_id in blocked])
        return allowed

    def _one(self, source, pages, state=None):
        if self.stop.is_set():
            return
        started = time.monotonic()
        started_at_iso = now()
        run_id = uuid.uuid4().hex[:16]
        retry_after_seconds = 0
        key, added, found, dated_found = source['id'], 0, 0, 0
        round_id = state['id'] if state else None
        with self.store.connection() as db:
            health = db.execute('SELECT enabled,status,retry_at,failures FROM workbench_sources WHERE id=?', (key,)).fetchone()
            skip = not health['enabled'] and (state is not None or self.job['total'] > 1)
            if state and (health['status'] == 'needs_adapter' or (health['retry_at'] or '') > now()):
                skip = True
            if skip:
                if state:
                    db.execute("UPDATE collection_queue SET status='skipped' WHERE round_id=? AND source_id=?", (round_id, key))
                    added = db.execute('SELECT added FROM collection_queue WHERE round_id=? AND source_id=?',
                                       (round_id, key)).fetchone()[0]
            else:
                db.execute("UPDATE workbench_sources SET status='running',last_attempt=? WHERE id=?", (now(), key))
        if skip:
            with self.lock:
                self.job['completed'] += 1
                self.job['count'] += added
            return

        result, candidates = {}, []
        status, failures, retry, last_error = 'stopped', 0, None, ''
        primary_region_source = self._is_primary_source(source)
        try:
            with self.lock:
                site_blocked = len(self.host_blocks.get(source_host(source), [])) >= 3
            if site_blocked:
                raise FeedUnavailable('同站多个频道限制访问，跳过该站点', 'blocked')
            # Profile max_rpm drives per-request pacing; recent HTTP 429 events
            # multiply the interval (decays naturally as they leave the 1h window).
            profile_cfg = {}
            try:
                profile_cfg = (collection_ops.get_profile(self.store).get('sources') or {}).get(key) or {}
            except Exception:
                profile_cfg = {}
            backoff = collection_ops.rate_limit_backoff(self.store, key, now=now())
            request_interval = collection_ops.effective_interval_seconds(
                profile_cfg.get('max_rpm'), fallback_seconds=1.0, backoff=backoff)
            source = source | {'checkpoint': self.store.setting('source_cursor_'+key, {}),
                               'request_interval': request_interval, 'rate_limit_backoff': backoff,
                               'max_rpm': profile_cfg.get('max_rpm')}
            if source['adapter'] == 'national':
                with self.national_lock:
                    if self.stop.wait(1):
                        result = {'rows': [], 'warnings': [], 'message': '已停止'}
                    else:
                        result = self.runner(source, self.stop, pages)
            else:
                result = self.runner(source, self.stop, pages)
            candidates = result.get('discovered_sources', [])
            # Rows may be a generator: count dated rows inside the same pass.
            for row in result['rows']:
                if self.stop.is_set():
                    break
                if row.get('published_at'):
                    dated_found += 1
                if excluded_aggregator_url(row.get('url')):
                    continue
                _, created = self.store.upsert_project(row, preserve_source=True, source_id=key, round_id=round_id)
                added += int(created)
                found += 1
            if not found and not result.get('empty_ok') and not self.stop.is_set():
                raise FeedUnavailable('没有有效公告，不计为采集成功', 'needs_adapter')
            warnings = result['warnings']
            status = 'partial' if warnings else 'success' if found else 'empty'
            message = result['message']
            last_error = '；'.join(warnings)[:500]
            if warnings:
                message += '；部分失败：' + '；'.join(warnings)
            if result.get('blocked'):
                status = 'blocked'
                retry_after_seconds = result.get('retry_after') or 0
                if primary_region_source:
                    retry = future(collection_ops.cooldown_minutes(
                        self.store, key, retry_after_seconds,
                        base_minutes=int(((collection_ops.get_profile(self.store).get('sources') or {}).get(key) or {}).get('cooldown_minutes') or 60)))
            elif status == 'partial' and result.get('retryable', True):
                failures = health['failures'] + 1
                retry = future(max(min(1440, 15 * 2 ** min(failures-1, 7)), result.get('retry_after', 0)/60))
        except sqlite3.Error:
            # Local write failures leave the source queued and its cursor unchanged.
            raise
        except Exception as error:
            candidates = list(candidates) + list(getattr(error, 'discovered_sources', []))
            status = getattr(error, 'status', 'error')
            message = str(error) if isinstance(error, ValueError) else f'来源采集异常（{type(error).__name__}），请重试'
            last_error = message[:500]
            failures = health['failures'] + 1
            retry_after_seconds = getattr(error, 'retry_after', 0) or 0
            retry = future(max(min(1440, 15 * 2 ** min(failures-1, 7)), getattr(error, 'retry_after', 0)/60))
            if status == 'blocked' and primary_region_source:
                retry = future(collection_ops.cooldown_minutes(
                    self.store, key, retry_after_seconds,
                    base_minutes=int(((collection_ops.get_profile(self.store).get('sources') or {}).get(key) or {}).get('cooldown_minutes') or 60)))

        with self.lock:
            stopped = self.stop.is_set()
            if stopped:
                status, message, last_error, failures, retry = 'stopped', '已停止', '', 0, None
            if status == 'blocked':
                message += ('；访问受限，已进入冷却并保留启用状态' if primary_region_source
                            else '；访问受限，已自动停用，可在来源页手动启用')
            if not state:
                self.discovered_candidates.extend(candidates)
            blocks = self.host_blocks
            with self.store.connection() as db:
                db.execute('BEGIN IMMEDIATE')
                if status == 'blocked' and not primary_region_source:
                    blocks = self._record_host_block(source, db)
                    db.execute('UPDATE workbench_sources SET enabled=0 WHERE id=?', (key,))
                if state:
                    added = db.execute('SELECT added FROM collection_queue WHERE round_id=? AND source_id=?',
                                       (round_id, key)).fetchone()[0]
                    if not stopped:
                        db.execute('UPDATE collection_queue SET status=?,candidates=? WHERE round_id=? AND source_id=?',
                                   (status, json.dumps(candidates, ensure_ascii=False), round_id, key))
                message += f'；新增 {added} 条'
                if status in ('success', 'empty', 'partial', 'blocked') and result:
                    if 'checkpoint' in result:
                        self.store.set_setting('source_cursor_'+key, result['checkpoint'], db=db)
                    coverage = self.store.setting('source_coverage', {}, db=db)
                    coverage[key] = {'coverage': result.get('coverage', 'limited' if result.get('truncated') else 'window'),
                                     'truncated': bool(result.get('truncated'))}
                    self.store.set_setting('source_coverage', coverage, db=db)
                db.execute("""UPDATE workbench_sources SET status=?,last_count=?,message=?,
                              last_success=CASE WHEN ? THEN ? ELSE last_success END,
                              last_error=?,failures=?,retry_at=? WHERE id=?""",
                           (status, found, message[:700], bool(found) and not stopped, now(), last_error, failures, retry, key))
                try:
                    finished_at = now()
                    duration_ms = int((time.monotonic() - started) * 1000)
                    http_status = 429 if '429' in (message + last_error) else None
                    rate_limited = status == 'blocked' or bool(result.get('rate_limited'))
                    collection_ops.record_run(
                        db, run_id=run_id, source_id=key, started_at=started_at_iso,
                        finished_at=finished_at, status=status, listed_count=found,
                        new_count=added, duration_ms=duration_ms, http_status=http_status,
                        rate_limited=rate_limited, message=message)
                    if rate_limited:
                        text = message + last_error
                        kind = ('http_429' if '429' in text else 'captcha' if ('验证' in text or 'captcha' in text.lower())
                                else 'waf' if ('限流' in text or '访问受限' in text or '安全验证' in text) else 'forbidden')
                        collection_ops.record_rate_limit(
                            db, source_id=key, host=source_host(source), kind=kind,
                            http_status=http_status, retry_after_seconds=retry_after_seconds,
                            detected_at=finished_at, cooldown_until=retry or future(60),
                            message=message, run_id=run_id)
                    collection_ops.evaluate_source(db, source_id=key, status=status, message=message,
                                                   retryable=bool(result.get('retryable', True)))
                except Exception:
                    logging.getLogger('bidmonitor.collection').exception('collection_ops_metric_failed')
                if not (state and stopped):
                    self.store.record_run(source['name'], status, added, message, db=db)
            self.host_blocks = blocks
            if source.get('rule_channel') and status != 'stopped':
                try:
                    from ..storage.channels import record_channel_run
                    profile_minutes = None
                    if collection_ops.profile_scheduler_active():
                        try:
                            cfg = (collection_ops.get_profile(self.store).get('sources') or {}).get(key) or {}
                            profile_minutes = int(cfg.get('interval_minutes') or 0) or None
                        except Exception:
                            profile_minutes = None
                    record_channel_run(self.store, source['rule_channel'], rows=found, dated=dated_found,
                                       new_count=added, duration_ms=int((time.monotonic() - started) * 1000),
                                       status=status, default_minutes=self.schedule.get('interval_minutes', 60),
                                       force_interval_minutes=profile_minutes)
                except Exception:
                    logging.getLogger('bidmonitor.collection').exception('channel_health_write_failed')
            if state and stopped:
                return
            self.job['count'] += added
            self.job['completed'] += 1
            self.job['failures'] += int(status not in ('success', 'empty', 'stopped'))
            self.job['message'] = f"范围：{self.job.get('scope_label', '全部行业')}；已处理 {self.job['completed']}/{self.job['total']} 个来源，新增 {self.job['count']} 条；最近：{source['name']}"

    def _collect(self, sources, pages, state=None, page_plan=None):
        retry_soon = False
        interrupted_note = ''
        plan = dict(page_plan or (state or {}).get('page_plan') or {})
        max_sources = int((state or {}).get('max_sources') or self.schedule.get('max_sources_per_round')
                          or ROUND_SOURCE_DEFAULT)
        max_pages = int((state or {}).get('max_pages') or self.schedule.get('max_pages_per_round')
                        or ROUND_PAGES_DEFAULT)
        base_pages = int((state or {}).get('pages') or pages)
        assigned_sources = int((state or {}).get('assigned_sources', len(plan)))
        assigned_pages = int((state or {}).get('assigned_pages',
                                               sum(plan.values()) if plan else pages * len(sources)))
        try:
            pending = sources
            # Continue into newly found platforms during this run; later schedules
            # revisit the full persisted registry. Bound each run to two discovery waves.
            for wave in range(state['wave'] if state else 0, 3):
                interrupted = []
                with ThreadPoolExecutor(max_workers=4, thread_name_prefix='source') as pool:
                    tasks = {pool.submit(self._one, s, plan.get(s['id'], pages), state): s for s in pending}
                    for task in as_completed(tasks):
                        try:
                            task.result()
                        except Exception as error:
                            # One bad source must never cancel the other futures in this wave.
                            interrupted.append((tasks[task], error))
                            logging.getLogger('bidmonitor.collection').error(
                                'source task failed for %s: %s', tasks[task].get('id'), type(error).__name__,
                                exc_info=(type(error), error, error.__traceback__))
                if interrupted:
                    storage = [item for item in interrupted if isinstance(item[1], sqlite3.Error)]
                    count = len(storage) if storage else len(interrupted)
                    reason = '本地存储错误' if storage else '任务异常'
                    raise RoundInterrupted(f'{count} 个来源因{reason}中断，队列已保留等待续跑',
                                           retry_soon=bool(storage))
                if state:
                    if self.stop.is_set():
                        break
                    candidates = []
                    if self.store.setting('source_discovery_enabled', True):
                        with self.store.connection() as db:
                            for row in db.execute("""SELECT candidates FROM collection_queue
                                          WHERE round_id=? AND wave=? AND candidates<>'[]' ORDER BY rowid""", (state['id'], wave)):
                                candidates.extend(json.loads(row[0]))
                    self.add_sources(candidates, round_state=state)
                    if state['wave'] < 3:
                        pending = self._pending_sources(state, self.sources())
                        pending = self._strict_pending(state, pending)
                    with self.lock:
                        self.job.update(discovered=state['discovered'],
                                        total=self._round_snapshot(state)['total'],
                                        deferred=len(state.get('deferred_sources') or []),
                                        deferred_sources=list(state.get('deferred_sources') or []))
                    if state.get('job') is not None:
                        with self.lock:
                            state['job'].update(discovered=self.job['discovered'], total=self.job['total'],
                                                deferred=self.job['deferred'],
                                                deferred_sources=list(self.job['deferred_sources']))
                    if state['wave'] == 3:
                        break
                    continue
                with self.lock:
                    candidates, self.discovered_candidates = self.discovered_candidates, []
                if not candidates or not self.store.setting('source_discovery_enabled', True):
                    break
                known = set(self.catalogue)
                imported = self.add_sources(candidates)
                with self.lock:
                    self.job['discovered'] = self.job.get('discovered', 0) + imported['added']
                if self.stop.is_set() or not imported['added'] or wave == 2 or self.job.get('source_id') or self.job.get('explicit_sources'):
                    break
                discovered = [s for s in self.sources() if s['id'] not in known and s['enabled']
                              and matches_industry(s, self.job.get('industry', ''))
                              and matches_industry(s, self.job.get('sector', ''))]
                pending, deferred_new = [], []
                for s in discovered:
                    if assigned_sources >= max_sources or max_pages - assigned_pages <= 0:
                        deferred_new.append(s)
                        continue
                    source_pages = min(base_pages, max_pages - assigned_pages)
                    plan[s['id']] = source_pages
                    assigned_sources += 1
                    assigned_pages += source_pages
                    pending.append(s)
                if deferred_new:
                    with self.lock:
                        self.job['deferred'] = self.job.get('deferred', 0) + len(deferred_new)
                        self.job['deferred_sources'] = list(self.job.get('deferred_sources') or []) + [
                            s['id'] for s in deferred_new]
                if not pending:
                    break
                with self.lock:
                    self.job['total'] += len(pending)

        except RoundInterrupted as error:
            retry_soon = bool(getattr(error, 'retry_soon', True))
            with self.lock:
                self.job['failures'] += 1
            self.store.record_run('采集调度', 'error', 0, f'任务中断：{error}')
            with self.lock:
                interrupted_note = str(error)
        except Exception as error:
            with self.lock:
                self.job['failures'] += 1
            self.store.record_run('采集调度', 'error', 0, f'任务异常：{type(error).__name__}')
        finally:
            with self.lock:
                self.job['running'] = False
                self.job['message'] = (f"{'已停止；' if self.stop.is_set() else ''}已处理 {self.job['completed']}/{self.job['total']} 个来源，"
                                       f"新增 {self.job['count']} 条，{self.job['failures']} 个来源异常或部分失败")
                if self.job.get('discovered'):
                    self.job['message'] += f"；自动发现并保存 {self.job['discovered']} 个关联来源"
                if self.job.get('cooldown_skipped'):
                    self.job['message'] += '；限流冷却跳过：' + '、'.join(self.job['cooldown_skipped'])
                if self.job.get('deferred'):
                    self.job['message'] += f"；预算内 {self.job.get('total', 0) - self.job.get('deferred', 0)} 个，顺延 {self.job['deferred']} 个"
                if not self.job.get('source_id') and not (state and state['wave'] < 3 and self.closed.is_set()):
                    self.schedule['next_run'] = (now() if self.schedule['continuous'] else future(self.schedule['interval_minutes'])) if self.schedule['enabled'] else None
                if retry_soon and self.schedule.get('enabled') and not self.job.get('source_id'):
                    # Resume the preserved round on the next scheduler tick instead of a full interval later.
                    self.schedule['next_run'] = now()
                if interrupted_note:
                    self.job['message'] += '；' + interrupted_note
                if state and state['wave'] < 3:
                    self.job['message'] += '；未完成来源已保存，恢复采集时继续'
                else:
                    self.job['finished_at'] = now()
                with self.store.connection() as db:
                    if state and state['wave'] == 3:
                        db.execute('DELETE FROM collection_queue WHERE round_id=?', (state['id'],))
                        db.execute("DELETE FROM workbench_settings WHERE key='collection_active_round'")
                    if self.job.get('finished_at'):
                        self.store.set_setting('collection_last_job', self.job, db=db)
                    self.store.set_setting('collection_schedule', self.schedule, db=db)
                if state and state['wave'] == 3:
                    self.active_round = None
                self.wake.set()

    def tick(self):
        try:
            collection_ops.kick_webhook_drain(self.store)
        except Exception:
            pass
        if collection_ops.profile_scheduler_active():
            with self.lock:
                if self.job['running']:
                    return
            try:
                profile = collection_ops.get_profile(self.store)
                available = self.sources()
                collection_ops.evaluate_periodic(self.store, profile, available)
                collection_ops.evaluate_budget(self.store, self.snapshot())
                if not profile.get('enabled', True) or not self.automatic_enabled():
                    return
                if self.active_round:
                    try:
                        self.start(automatic=True)
                    except (ValueError, ConflictError) as error:
                        self._record_tick_error(f'贵州采集调度未能接续上轮：{error}')
                    return
                due = collection_ops.due_source_ids(available, profile)
                if due:
                    try:
                        self.start(automatic=True, source_ids=due)
                    except (ValueError, ConflictError) as error:
                        self._record_tick_error(f'贵州采集调度未能启动：{error}')
            except Exception:
                self.store.record_run('定时调度', 'error', 0, '贵州采集调度异常：' + __import__('traceback').format_exc(limit=1)[-120:])
            return
        try:
            collection_ops.evaluate_budget(self.store, self.snapshot())
        except Exception:
            pass
        with self.lock:
            due = self.schedule['next_run']
            ready = self.schedule['enabled'] and (self.schedule['continuous'] or (due and due <= now())) and not self.job['running']
        if ready:
            try:
                self.start(automatic=True)
            except (ValueError, ConflictError):
                pass

    def open(self):
        if self.scheduler and self.scheduler.is_alive():
            return
        with self.store.connection() as db:
            db.execute("UPDATE workbench_sources SET status='interrupted', message='上次采集因服务退出中断，下次更新会重试' WHERE status='running'")
        def loop():
            while not self.closed.is_set():
                try:
                    self.tick()
                except Exception as error:
                    self.store.record_run('定时调度', 'error', 0, f'调度异常：{type(error).__name__}')
                self.wake.wait(5)
                self.wake.clear()
        self.scheduler = threading.Thread(target=loop, daemon=True, name='workbench-scheduler')
        self.scheduler.start()

    def close(self):
        with self.lock:
            self.closed.set()
            self.stop.set()
            self.wake.set()
        if self.scheduler:
            self.scheduler.join(timeout=2)
