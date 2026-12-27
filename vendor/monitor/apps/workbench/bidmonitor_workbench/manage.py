"""Offline administration. Never print passwords or overwrite an existing restore target."""
import argparse
import getpass
import hashlib
import json
import logging
import os
import shutil
import sqlite3
import tempfile
import time
from contextlib import closing
from datetime import datetime, timedelta, timezone
from pathlib import Path, PurePosixPath, PureWindowsPath

from .paths import database_path, runtime_home
from .security import SecurityStore
from .version import VERSION


BACKUP_TABLES = {
    'bids.db': ('projects', 'leads', 'lead_notes', 'workbench_sources', 'project_sources'),
    'security.db': ('users', 'audit_events'),
    'alerts.db': ('alert_contacts', 'alert_events', 'alert_creations'),
}
REQUIRED_DATABASES = {'bids.db', 'security.db'}
CUSTOMER_COMPONENT = 'customer_access.db'
PRIORITY_COMPONENT = 'priority_pilot'
ATTACHMENTS_COMPONENT = 'attachments'
ATTACHMENT_GRACE_SECONDS = 3600
ATTACHMENT_PART_MAX_AGE_SECONDS = 24 * 3600


def _safe_manifest_path(value):
    """Relative posix path without traversal, absolute roots or backslashes."""
    if not isinstance(value, str) or not value or '\x00' in value or '\\' in value:
        return False
    if value.startswith('/') or PureWindowsPath(value).is_absolute() or PureWindowsPath(value).drive:
        return False
    parsed = PurePosixPath(value)
    if parsed.is_absolute():
        return False
    return all(part not in ('', '.', '..') for part in value.split('/'))


def valid_backup_inventory(manifest):
    if not isinstance(manifest, dict):
        return False
    fmt = manifest.get('format')
    files = manifest.get('files')
    if not isinstance(files, dict):
        return False
    if fmt == 1:
        return set(files) == {'bids.db', 'security.db'}
    if fmt == 2:
        return set(files) == set(BACKUP_TABLES)
    if fmt == 3:
        if not REQUIRED_DATABASES <= set(files) <= set(BACKUP_TABLES):
            return False
        components = manifest.get('components', [])
        if not isinstance(components, list):
            return False
        names = set()
        for component in components:
            if not isinstance(component, dict):
                return False
            name = component.get('name')
            if not isinstance(name, str) or not name or name in names:
                return False
            names.add(name)
            if not _safe_manifest_path(component.get('path')):
                return False
            kind = component.get('kind')
            if kind == 'sqlite':
                if not isinstance(component.get('sha256'), str) or not component['sha256']:
                    return False
                if not isinstance(component.get('bytes'), int) or component['bytes'] < 0:
                    return False
            elif kind == 'tree':
                entries = component.get('files')
                if not isinstance(entries, list):
                    return False
                for entry in entries:
                    if not isinstance(entry, dict) or not _safe_manifest_path(entry.get('path')):
                        return False
                    if not isinstance(entry.get('sha256'), str) or not entry['sha256']:
                        return False
                    if not isinstance(entry.get('bytes'), int) or entry['bytes'] < 0:
                        return False
            else:
                return False
        return True
    return False


def security_path():
    return Path(os.environ.get('BIDMONITOR_SECURITY_DB', runtime_home() / 'data' / 'security.db'))


def set_source_approval(store, source_ids=(), from_success=False, revoke=False, actor_id=None):
    """Approve or revoke sources for strict automatic scheduling.

    ``source_ids`` selects explicit sources; ``from_success`` adds every enabled
    source whose last run status is ``success``.  A selection is mandatory and
    unknown source ids are rejected.  Approval records ``auto_verified=1``,
    ``auto_verified_by=actor_id`` and an ISO ``auto_verified_at`` timestamp;
    revocation clears those columns.  The updated ids are returned in selection
    order (the CLI writes the SecurityStore audit events).
    """
    if isinstance(source_ids, str):
        source_ids = [source_ids]
    requested = list(dict.fromkeys(str(key) for key in source_ids if str(key)))
    if not requested and not from_success:
        raise ValueError('请选择要更新批准状态的来源（--source、--from-success 或 --all）')
    stamp = datetime.now(timezone.utc).isoformat(timespec='seconds')
    with store.connection() as db:
        known = {row[0] for row in db.execute('SELECT id FROM workbench_sources')}
        unknown = [key for key in requested if key not in known]
        if unknown:
            raise ValueError('未知来源：' + '、'.join(unknown[:10]))
        selected = list(requested)
        if from_success:
            success_ids = [row[0] for row in db.execute(
                "SELECT id FROM workbench_sources WHERE enabled=1 AND status='success' ORDER BY id")]
            selected.extend(key for key in success_ids if key not in selected)
        if not selected:
            raise ValueError('没有符合条件且已启用的来源（--from-success 只选最近采集成功的来源）')
        if revoke:
            db.executemany('UPDATE workbench_sources SET auto_verified=0,auto_verified_by=NULL,'
                           'auto_verified_at=NULL WHERE id=?', [(key,) for key in selected])
        else:
            db.executemany('UPDATE workbench_sources SET auto_verified=1,auto_verified_by=?,'
                           'auto_verified_at=? WHERE id=?',
                           [(actor_id, stamp, key) for key in selected])
    return selected


def desktop_config_paths():
    """Where the desktop app keeps user_config.json, newest location first."""
    from .paths import project_root
    root = project_root()
    candidates = []
    override = os.environ.get('BIDMONITOR_DESKTOP_HOME')
    if override:
        candidates.append(Path(override))
    candidates += [root / 'runtime' / 'desktop', root / 'original_desktop']
    return candidates


def desktop_entries(config):
    """Turn a desktop user_config.json into (name, url) pairs to import."""
    entries, skipped = [], []
    try:
        from apps.desktop.bidmonitor_desktop.monitor_core import get_default_sites
        defaults = get_default_sites()
    except Exception:
        defaults = {}
    for key in config.get('enabled_sites') or []:
        site = defaults.get(key)
        if site:
            entries.append((site['name'], site['url'], key))
        else:
            skipped.append(key)
    for site in config.get('custom_sites') or []:
        if isinstance(site, dict) and site.get('url'):
            entries.append((str(site.get('name') or '').strip() or '桌面自定义来源', site['url'], ''))
    return entries, skipped


def import_desktop(config_dir=None, database=None, dry_run=False):
    """Bring desktop sources into the workbench as inactive drafts awaiting a channel."""
    from .collectors.collection import CollectionService
    from .collectors.registry import normalize_source, source_identity
    from .storage.workbench import WorkbenchStore

    config_path = None
    for folder in ([Path(config_dir)] if config_dir else desktop_config_paths()):
        candidate = Path(folder) / 'user_config.json'
        if candidate.is_file():
            config_path = candidate
            break
    if config_path is None:
        raise ValueError('没有找到桌面版 user_config.json，请用 --source 指定目录')
    config = json.loads(config_path.read_text(encoding='utf-8'))
    entries, skipped = desktop_entries(config)
    db_path = Path(database) if database else database_path()
    if dry_run:
        # Dry-run must stay side-effect free: never construct WorkbenchStore
        # (which migrates/creates the database); read stored sources read-only.
        from .collectors import collection as collection_module
        from .source_policy import excluded_aggregator_source
        stored = []
        if db_path.is_file():
            try:
                with closing(sqlite3.connect(db_path.resolve().as_uri() + '?mode=ro', uri=True)) as db:
                    row = db.execute("SELECT value FROM workbench_settings WHERE key='custom_sources'").fetchone()
                parsed = json.loads(row[0]) if row else []
                if isinstance(parsed, list):
                    stored = [item for item in parsed if isinstance(item, dict)]
            except (sqlite3.Error, ValueError, TypeError):
                stored = []
        candidates = [item for item in [*collection_module.catalogue(), *stored]
                      if isinstance(item, dict) and not excluded_aggregator_source(item)]
        known = {source_identity({'url': item.get(field)})
                 for item in candidates for field in ('url', 'list_url') if item.get(field)}
    else:
        store = WorkbenchStore(db_path)
        service = CollectionService(store)
        known = {source_identity({'url': item.get(field)})
                 for item in service.sources() for field in ('url', 'list_url') if item.get(field)}
    accept, duplicates = [], 0
    for name, url, key in entries:
        try:
            source = normalize_source({'name': name, 'url': url})
        except ValueError:
            skipped.append(key or name)
            continue
        identity = source_identity({'url': source['url']})
        if identity in known:
            duplicates += 1
            continue
        known.add(identity)
        source.update(origin='customer',
                      config={'imported_from': 'desktop', 'desktop_key': key,
                              'desktop_config': str(config_path)})
        accept.append(source)
    if dry_run:
        return {'config': str(config_path), 'would_add': len(accept), 'duplicates': duplicates,
                'skipped': skipped, 'names': [s['name'] for s in accept]}
    added = service.add_sources(accept)['added'] if accept else 0
    with store.connection() as db:
        for source in accept:
            db.execute("""UPDATE workbench_sources SET origin='customer', config=?, enabled=0,
                          status='pending', message=?, updated_at=? WHERE id=?""",
                       (json.dumps(source['config'], ensure_ascii=False),
                        '从桌面版导入；请在工作台为它添加栏目并试采后再启用',
                        datetime.now(timezone.utc).isoformat(timespec='seconds'), source['id']))
    return {'config': str(config_path), 'added': added, 'duplicates': duplicates,
            'skipped': skipped, 'names': [s['name'] for s in accept]}


def digest(path):
    value = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            value.update(chunk)
    return value.hexdigest()


def _fsync_file(path):
    with Path(path).open('rb+') as stream:
        stream.flush()
        os.fsync(stream.fileno())


def _backup_sqlite(source_path, target, tables=None):
    """Consistent SQLite backup with every handle closed before returning."""
    source_path = Path(source_path)
    target = Path(target)
    target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with closing(sqlite3.connect(source_path.as_uri() + '?mode=ro', uri=True)) as source, \
            closing(sqlite3.connect(target)) as output:
        # Pin one WAL read snapshot so live writes cannot restart each backup step.
        source.execute('BEGIN')
        source.execute('SELECT name FROM sqlite_master LIMIT 1').fetchone()
        source.backup(output, pages=4096, sleep=.01)
        output.commit()
        counts = {}
        if tables:
            counts = {table: source.execute('SELECT count(*) FROM ' + table).fetchone()[0]
                      for table in tables}
        if output.execute('PRAGMA quick_check').fetchone()[0] != 'ok':
            raise ValueError(f'备份完整性检查失败：{target.name}')
    os.chmod(target, 0o600)
    _fsync_file(target)
    return counts


def _copy_file_hashed(origin, target):
    target = Path(target)
    target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    value = hashlib.sha256()
    size = 0
    with Path(origin).open('rb') as reader, target.open('wb') as writer:
        for chunk in iter(lambda: reader.read(1024 * 1024), b''):
            value.update(chunk)
            size += len(chunk)
            writer.write(chunk)
        writer.flush()
        os.fsync(writer.fileno())
    os.chmod(target, 0o600)
    return {'sha256': value.hexdigest(), 'bytes': size}


def _attachment_files(root):
    files = []
    for path in sorted(Path(root).rglob('*')):
        if path.is_symlink() or not path.is_file():
            continue
        if path.name.endswith('.part'):
            continue
        files.append(path)
    return files


def _component_sources(databases, customer_access_db=None, priority_db=None, attachments_root=None):
    specs = []
    bids = Path(databases['bids.db']).resolve()
    default_attachments = bids.parent.parent / 'attachments'
    if attachments_root is not None:
        root = Path(attachments_root).expanduser().resolve()
        if not root.is_dir():
            raise ValueError(f'附件目录不存在：{root}')
        specs.append({'name': ATTACHMENTS_COMPONENT, 'kind': 'tree_dir', 'source': root})
    elif default_attachments.is_dir():
        specs.append({'name': ATTACHMENTS_COMPONENT, 'kind': 'tree_dir', 'source': default_attachments})
    env_customer = (os.environ.get('BIDMONITOR_CUSTOMER_ACCESS_DB') or '').strip()
    customer = customer_access_db if customer_access_db is not None else (env_customer or None)
    if customer:
        path = Path(customer).expanduser().resolve()
        if path.is_file():
            specs.append({'name': CUSTOMER_COMPONENT, 'kind': 'sqlite', 'source': path})
        else:
            # Configured explicitly or through the environment: a missing file is
            # a hard failure, never a silently smaller backup.
            raise ValueError(f'缺少 customer access 数据库：{path}')
    env_priority = (os.environ.get('BIDMONITOR_PRIORITY_DB') or '').strip()
    priority = priority_db if priority_db is not None else (env_priority or None)
    if priority:
        path = Path(priority).expanduser().resolve()
        if path.is_file():
            pages = Path(str(path) + '.pages')
            files = [(path.name, path)]
            if pages.is_file():
                files.append((pages.name, pages))
            specs.append({'name': PRIORITY_COMPONENT, 'kind': 'tree_sqlite', 'source': path, 'files': files})
        else:
            raise ValueError(f'缺少 priority 状态库：{path}')
    return specs


def _estimate_spec_size(spec):
    total = 0
    if spec['kind'] == 'sqlite':
        sources = [spec['source']]
    elif spec['kind'] == 'tree_sqlite':
        sources = [source for _, source in spec['files']]
    else:
        sources = _attachment_files(spec['source'])
    for source in sources:
        try:
            total += Path(source).stat().st_size
            total += Path(str(source) + '-wal').stat().st_size
        except FileNotFoundError:
            pass
    return total


def backup(destination, databases, retention=0, *, customer_access_db=None, priority_db=None,
           attachments_root=None):
    """Write a self-contained format-3 snapshot and optionally trim old snapshots."""
    databases = {name: Path(path) for name, path in databases.items()}
    if not (REQUIRED_DATABASES <= set(databases) <= set(BACKUP_TABLES)):
        raise ValueError('备份所需的数据库不齐全')
    root = Path(destination)
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    os.chmod(root, 0o700)
    specs = _component_sources(databases, customer_access_db, priority_db, attachments_root)
    for name, path in databases.items():
        resolved = Path(path).resolve()
        if not resolved.is_file():
            raise ValueError(f'缺少数据库：{name}')
        databases[name] = resolved
    estimated = sum(_estimate_spec_size({'kind': 'sqlite', 'source': path})
                    for path in databases.values())
    estimated += sum(_estimate_spec_size(spec) for spec in specs)
    if shutil.disk_usage(root).free < estimated + 1024 ** 3:
        raise ValueError('备份目标磁盘空间不足；现有完整备份保持不变')
    timestamp = datetime.now(timezone.utc).strftime('%Y%m%dT%H%M%S%fZ')
    work = Path(tempfile.mkdtemp(prefix='.incomplete-', dir=root))
    try:
        files = {}
        for name, path in databases.items():
            target = work / name
            counts = _backup_sqlite(path, target, BACKUP_TABLES[name])
            files[name] = {'sha256': digest(target), 'bytes': target.stat().st_size, 'counts': counts}
        components = []
        for spec in specs:
            rel_path = 'components/' + spec['name']
            if spec['kind'] == 'sqlite':
                target = work / rel_path
                _backup_sqlite(spec['source'], target, None)
                components.append({'name': spec['name'], 'kind': 'sqlite', 'path': rel_path,
                                   'sha256': digest(target), 'bytes': target.stat().st_size,
                                   'optional': False})
            elif spec['kind'] == 'tree_dir':
                tree_root = work / rel_path
                tree_root.mkdir(parents=True, exist_ok=True, mode=0o700)
                entries = []
                for origin in _attachment_files(spec['source']):
                    relative = origin.relative_to(spec['source']).as_posix()
                    info = _copy_file_hashed(origin, tree_root / relative)
                    entries.append({'path': relative, 'sha256': info['sha256'], 'bytes': info['bytes']})
                components.append({'name': spec['name'], 'kind': 'tree', 'path': rel_path,
                                   'files': entries, 'optional': False})
            elif spec['kind'] == 'tree_sqlite':
                tree_root = work / rel_path
                tree_root.mkdir(parents=True, exist_ok=True, mode=0o700)
                entries = []
                for filename, source in spec['files']:
                    target = tree_root / filename
                    _backup_sqlite(source, target, None)
                    entries.append({'path': filename, 'sha256': digest(target),
                                    'bytes': target.stat().st_size})
                components.append({'name': spec['name'], 'kind': 'tree', 'path': rel_path,
                                   'files': entries, 'optional': False})
        manifest = {'format': 3, 'version': VERSION,
                    'created_at': datetime.now(timezone.utc).isoformat(),
                    'files': files, 'components': components}
        manifest_path = work / 'manifest.json'
        manifest_path.write_text(json.dumps(manifest, ensure_ascii=False, indent=2) + '\n',
                                 encoding='utf-8')
        os.chmod(manifest_path, 0o600)
        _fsync_file(manifest_path)
        _sync_directory(work)
        final = root / ('snapshot-' + timestamp)
        _publish_snapshot(work, final)
        _sync_directory(root)
        if retention:
            snapshots = sorted(p for p in root.glob('snapshot-*') if (p / 'manifest.json').is_file())
            for old in snapshots[:-retention]:
                shutil.rmtree(old)
        return final
    except Exception:
        shutil.rmtree(work, ignore_errors=True)
        raise


def _publish_snapshot(work, final):
    """Rename a finished snapshot; on Windows retry a transient sharing denial."""
    attempts = 12 if os.name == 'nt' else 1
    for attempt in range(attempts):
        try:
            work.rename(final)
            return
        except PermissionError:
            if attempt + 1 >= attempts:
                raise
            # Antivirus/indexers can briefly open freshly written SQLite files.
            time.sleep(min(0.05 * (attempt + 1), 0.5))


def _snapshot_manifest(root):
    manifest_path = root / 'manifest.json'
    if manifest_path.is_symlink() or not manifest_path.is_file():
        raise ValueError('不支持的备份格式')
    manifest = json.loads(manifest_path.read_text(encoding='utf-8'))
    if not valid_backup_inventory(manifest):
        raise ValueError('不支持的备份格式')
    return manifest


def _verify_database(path, info):
    path = Path(path)
    if path.is_symlink() or not path.is_file():
        raise ValueError(f'备份校验失败：{path.name}')
    if 'bytes' in info and path.stat().st_size != info['bytes']:
        raise ValueError(f'备份校验失败：{path.name}')
    if digest(path) != info.get('sha256'):
        raise ValueError(f'备份校验失败：{path.name}')
    # Snapshot files are self-contained. Verification must not create WAL sidecars.
    with closing(sqlite3.connect(path.resolve().as_uri() + '?mode=ro&immutable=1', uri=True)) as db:
        if db.execute('PRAGMA quick_check').fetchone()[0] != 'ok':
            raise ValueError(f'数据库完整性检查失败：{path.name}')


def _verify_plain_file(path, info):
    path = Path(path)
    if (path.is_symlink() or not path.is_file()
            or path.stat().st_size != info.get('bytes') or digest(path) != info.get('sha256')):
        raise ValueError(f'备份校验失败：{path.name}')


def _safe_member(base, relative):
    """Resolve a manifest-relative member and reject traversal or symlinks."""
    if not _safe_manifest_path(relative):
        raise ValueError('备份校验失败：组件路径不合法')
    base_path = Path(base)
    base_resolved = base_path.resolve()
    current = base_path
    for part in PurePosixPath(relative).parts:
        current = current / part
        if current.is_symlink():
            raise ValueError(f'备份校验失败：组件包含符号链接（{relative}）')
    resolved = current.resolve()
    try:
        resolved.relative_to(base_resolved)
    except ValueError:
        raise ValueError('备份校验失败：组件路径越出快照目录') from None
    return current


def _verify_component(root, component):
    origin = _safe_member(root, component['path'])
    kind = component['kind']
    if kind == 'sqlite':
        _verify_database(origin, component)
    elif kind == 'tree':
        if origin.is_symlink() or not origin.is_dir():
            raise ValueError(f'备份校验失败：{component["name"]}')
        for item in origin.rglob('*'):
            if item.is_symlink():
                raise ValueError(f'备份校验失败：组件包含符号链接（{component["name"]}）')
        for entry in component.get('files', []):
            member = _safe_member(root, component['path'] + '/' + entry['path'])
            _verify_plain_file(member, entry)


def verify_snapshot(snapshot):
    root = Path(snapshot).resolve()
    manifest = _snapshot_manifest(root)
    for name, info in manifest['files'].items():
        _verify_database(root / name, info)
    if manifest.get('format') == 3:
        for component in manifest.get('components', []):
            _verify_component(root, component)
    return manifest


def _publish_restore(staged, target):
    """Atomically publish a complete directory, even if an empty target appears concurrently."""
    if os.name == 'nt':
        os.rename(staged, target)  # Windows rename refuses existing destinations.
        return
    import ctypes
    libc = ctypes.CDLL(None, use_errno=True)
    if hasattr(libc, 'renameat2'):
        # AT_FDCWD and RENAME_NOREPLACE on Linux.
        result = libc.renameat2(-100, os.fsencode(staged), -100, os.fsencode(target), 1)
    elif hasattr(libc, 'renamex_np'):
        # RENAME_EXCL on macOS.
        result = libc.renamex_np(os.fsencode(staged), os.fsencode(target), 4)
    else:
        raise OSError('此系统不支持原子发布到未占用的恢复目录')
    if result != 0:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error), str(target))


def _sync_directory(path):
    if os.name != 'nt':
        descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)


def _fsync_tree(root):
    root = Path(root)
    if not root.exists():
        return
    for path in sorted(root.rglob('*')):
        if path.is_symlink():
            continue
        if path.is_file():
            _fsync_file(path)
    if os.name != 'nt':
        directories = [root] + [path for path in root.rglob('*') if path.is_dir()]
        for directory in sorted(directories, key=lambda item: len(item.parts), reverse=True):
            _sync_directory(directory)


def _component_rel(component):
    parsed = PurePosixPath(component['path'])
    if parsed.parts and parsed.parts[0] == 'components':
        return PurePosixPath(*parsed.parts[1:])
    return parsed


def _restore_component(source, component, staged, external_base):
    rel = _component_rel(component)
    if component['name'] == ATTACHMENTS_COMPONENT:
        destination_root = staged / 'attachments'
    elif external_base is not None:
        destination_root = external_base / rel
    else:
        destination_root = staged / 'components' / rel
    if component['kind'] == 'sqlite':
        origin = _safe_member(source, component['path'])
        _verify_database(origin, component)
        destination_root.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        shutil.copyfile(origin, destination_root, follow_symlinks=False)
        _verify_database(destination_root, component)
        os.chmod(destination_root, 0o600)
        return
    if component['kind'] != 'tree':
        raise ValueError('不支持的备份格式')
    origin = _safe_member(source, component['path'])
    if origin.is_symlink() or not origin.is_dir():
        raise ValueError(f'备份校验失败：{component["name"]}')
    for item in origin.rglob('*'):
        if item.is_symlink():
            raise ValueError(f'备份校验失败：组件包含符号链接（{component["name"]}）')
    destination_root.mkdir(parents=True, exist_ok=True, mode=0o700)
    for entry in component.get('files', []):
        member = _safe_member(source, component['path'] + '/' + entry['path'])
        _verify_plain_file(member, entry)
        target = destination_root.joinpath(*PurePosixPath(entry['path']).parts)
        target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        shutil.copyfile(member, target, follow_symlinks=False)
        _verify_plain_file(target, entry)
        os.chmod(target, 0o600)


def _os_user():
    try:
        return getpass.getuser()
    except Exception:
        return os.environ.get('USERNAME') or os.environ.get('USER') or 'unknown'


def _append_restore_audit(db_path, record):
    target = json.dumps(record, ensure_ascii=False, separators=(',', ':'))
    with closing(sqlite3.connect(db_path)) as db, db:
        db.execute('''CREATE TABLE IF NOT EXISTS audit_events(
            id INTEGER PRIMARY KEY, at INTEGER NOT NULL, user_id INTEGER,
            action TEXT NOT NULL, target TEXT NOT NULL, status INTEGER NOT NULL)''')
        db.execute('INSERT INTO audit_events(at,user_id,action,target,status) VALUES (?,?,?,?,?)',
                   (int(time.time()), None, 'restore', target[:1000], 200))
    os.chmod(db_path, 0o600)


def restore(snapshot, destination, *, components_root=None):
    source = Path(snapshot).resolve()
    manifest = _snapshot_manifest(source)
    destination = Path(destination)
    target = destination.parent.resolve() / destination.name
    occupied = '恢复目录必须不存在，禁止覆盖现有运行数据'
    if os.path.lexists(target):
        raise ValueError(occupied)
    components = manifest.get('components', []) if manifest.get('format') == 3 else []
    components_root_path = Path(components_root).expanduser() if components_root is not None else None
    if components_root_path is not None:
        if os.path.lexists(components_root_path) and not components_root_path.is_dir():
            raise ValueError('恢复组件目标必须是目录，禁止覆盖现有文件')
        for component in components:
            if component['name'] == ATTACHMENTS_COMPONENT:
                continue
            if os.path.lexists(components_root_path / _component_rel(component)):
                raise ValueError('恢复组件目标已存在，禁止覆盖')
    total = sum(int(info.get('bytes', 0)) for info in manifest['files'].values())
    for component in components:
        if component['kind'] == 'sqlite':
            total += int(component.get('bytes', 0))
        else:
            total += sum(int(entry.get('bytes', 0)) for entry in component.get('files', []))
    target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if shutil.disk_usage(target.parent).free < total:
        raise ValueError('恢复目标磁盘空间不足；未改动任何现有数据')
    external_components = [component for component in components if component['name'] != ATTACHMENTS_COMPONENT]
    external_total = sum(
        int(component.get('bytes', 0)) if component['kind'] == 'sqlite'
        else sum(int(entry.get('bytes', 0)) for entry in component.get('files', []))
        for component in external_components)
    external_stage_root = None
    try:
        if components_root_path is not None and external_components:
            # Stage external components on their final filesystem first, so the
            # publish step below is a set of same-volume renames that can be
            # rolled back without leaving a half-restored target.
            components_root_path.mkdir(parents=True, exist_ok=True, mode=0o700)
            if shutil.disk_usage(components_root_path).free < external_total:
                raise ValueError('恢复组件目标磁盘空间不足；未改动任何现有数据')
            external_stage_root = Path(tempfile.mkdtemp(prefix='.restore-stage-', dir=components_root_path))
        with tempfile.TemporaryDirectory(prefix='.restore-', dir=target.parent) as staging:
            staging_path = Path(staging)
            staged = staging_path / 'workbench'
            staged.mkdir(mode=0o700)
            data = staged / 'data'
            data.mkdir(mode=0o700)
            for name, info in manifest['files'].items():
                origin = source / name
                if origin.is_symlink() or not origin.is_file():
                    raise ValueError(f'备份校验失败：{name}')
                copied = data / name
                shutil.copyfile(origin, copied, follow_symlinks=False)
                _verify_database(copied, info)
                os.chmod(copied, 0o600)
            external_base = external_stage_root
            for component in components:
                _restore_component(source, component, staged, external_base)
            with closing(sqlite3.connect(data / 'security.db')) as db, db:
                db.execute('DELETE FROM sessions')
            if 'alerts.db' in manifest['files']:
                from .alerts import pause_restored_alerts
                with closing(sqlite3.connect(data / 'alerts.db')) as db, db:
                    pause_restored_alerts(db)
            record = {'actor': _os_user(), 'snapshot': source.name,
                      'sha256': digest(source / 'manifest.json'), 'result': 'ok'}
            if manifest.get('format') == 3:
                record['components'] = [component['name'] for component in components]
            else:
                record['components'] = []
                record['missing'] = [ATTACHMENTS_COMPONENT, PRIORITY_COMPONENT, CUSTOMER_COMPONENT]
            _append_restore_audit(data / 'security.db', record)
            _fsync_tree(staged)
            if external_base is not None and external_base.exists():
                _fsync_tree(external_base)
            _sync_directory(staged)
            moved = []
            published = False
            try:
                try:
                    _publish_restore(staged, target)
                except FileExistsError as error:
                    raise ValueError(occupied) from error
                published = True
                _sync_directory(target.parent)
                if external_base is not None:
                    for child in sorted(external_base.iterdir()):
                        destination_component = components_root_path / child.name
                        if os.path.lexists(destination_component):
                            raise ValueError('恢复组件目标已存在，禁止覆盖')
                        shutil.move(str(child), str(destination_component))
                        moved.append((destination_component, child))
                    _sync_directory(components_root_path)
            except Exception:
                # Publish is all-or-nothing: put already moved components back
                # into staging and withdraw the freshly published target, so a
                # failed restore can be retried without manual cleanup.
                for destination_component, original in reversed(moved):
                    try:
                        if os.path.lexists(destination_component) and not os.path.lexists(original):
                            shutil.move(str(destination_component), str(original))
                    except OSError:
                        pass
                if published:
                    try:
                        os.rename(target, staging_path / 'published-rollback')
                    except OSError:
                        shutil.rmtree(target, ignore_errors=True)
                raise
    finally:
        if external_stage_root is not None:
            shutil.rmtree(external_stage_root, ignore_errors=True)
    print(json.dumps({'restore': record}, ensure_ascii=False))
    return target


def _attachment_references(store, root):
    """Current referenced paths from the database (re-read for the race check)."""
    with store.connection() as db:
        rows = db.execute('SELECT id,path,storage_key,status,size,project_id FROM project_attachments').fetchall()
    references = set()
    referenced_rows = 0
    for row in rows:
        row = dict(row)
        if row.get('status') not in ('done', 'fetching'):
            continue
        key = str(row.get('storage_key') or '').strip()
        legacy = str(row.get('path') or '').strip()
        reference = None
        if key:
            normalized = key.replace('\\', '/')
            parsed = PurePosixPath(normalized)
            if not parsed.is_absolute() and '..' not in normalized.split('/'):
                reference = (Path(root).joinpath(*parsed.parts)).resolve()
        if reference is None and legacy:
            candidate = Path(legacy)
            if candidate.is_absolute():
                reference = candidate.resolve()
            else:
                normalized = legacy.replace('\\', '/')
                if '..' not in normalized.split('/'):
                    reference = (Path(root).joinpath(*PurePosixPath(normalized).parts)).resolve()
        if reference is not None:
            references.add(os.path.normcase(str(reference)))
            referenced_rows += 1
    return references, rows, referenced_rows


def _env_positive_float(name, default):
    raw = os.environ.get(name)
    try:
        value = float(raw) if raw not in (None, '') else float(default)
    except (TypeError, ValueError):
        return float(default)
    return value if value >= 0 else float(default)


def clean_attachments(database=None, older_than_days=30, dry_run=False):
    """Remove orphan files and stale failed rows; never delete a referenced download.

    Orphan deletion requires the file's mtime to predate the grace window (1h by
    default) and is confirmed by re-reading live references and re-statting the
    file immediately before unlinking.  Only ``.part`` files older than 24h go.
    """
    from .storage.details import attachments_root
    from .storage.workbench import WorkbenchStore
    store = WorkbenchStore(Path(database) if database else database_path())
    root = attachments_root(store)
    now = time.time()
    grace = _env_positive_float('BIDMONITOR_ATTACHMENT_CLEANUP_GRACE_SECONDS', ATTACHMENT_GRACE_SECONDS)
    grace_cutoff = now - grace
    part_cutoff = now - ATTACHMENT_PART_MAX_AGE_SECONDS
    referenced, rows, referenced_rows = _attachment_references(store, root)
    orphans, parts = [], []
    recent_unreferenced = 0
    if root.is_dir():
        for path in root.rglob('*'):
            if path.is_symlink() or not path.is_file():
                continue
            try:
                stat = path.stat()
            except OSError:
                continue
            if path.name.endswith('.part'):
                if stat.st_mtime < part_cutoff:
                    parts.append((path, stat.st_mtime, stat.st_size))
                continue
            normalized = os.path.normcase(str(path.resolve()))
            if normalized in referenced:
                continue
            if stat.st_mtime < grace_cutoff:
                orphans.append((path, stat.st_mtime, stat.st_size))
            else:
                recent_unreferenced += 1
    cutoff = (datetime.now(timezone.utc) - timedelta(days=older_than_days)).isoformat(timespec='seconds')
    with store.connection() as db:
        stale = db.execute("""SELECT id FROM project_attachments
                              WHERE status IN ('failed','pending') AND fetched_at IS NOT NULL AND fetched_at<?""",
                           (cutoff,)).fetchall()
    report = {'root': str(root), 'orphans': len(orphans),
              'orphan_bytes': sum(size for _, _, size in orphans),
              'stale_rows': len(stale), 'referenced': referenced_rows, 'dry_run': dry_run,
              'stale_parts': len(parts), 'stale_part_bytes': sum(size for _, _, size in parts),
              'recent_unreferenced_kept': recent_unreferenced,
              'deleted': 0, 'deleted_parts': 0, 'deleted_rows': 0}
    if dry_run:
        return report
    errors = []
    for path, mtime, size in orphans:
        current_refs, _, _ = _attachment_references(store, root)
        normalized = os.path.normcase(str(path.resolve()))
        if normalized in current_refs:
            continue
        try:
            current = path.stat()
        except OSError:
            continue
        if (path.is_symlink() or not path.is_file()
                or current.st_mtime != mtime or current.st_mtime >= grace_cutoff):
            continue
        try:
            path.unlink()
            report['deleted'] += 1
        except OSError:
            errors.append(str(path))
    for path, mtime, size in parts:
        try:
            current = path.stat()
        except OSError:
            continue
        if current.st_mtime != mtime or current.st_mtime >= part_cutoff or not path.is_file():
            continue
        try:
            path.unlink()
            report['deleted_parts'] += 1
        except OSError:
            errors.append(str(path))
    with store.connection() as db:
        db.executemany('DELETE FROM project_attachments WHERE id=?', [(row['id'],) for row in stale])
    report['deleted_rows'] = len(stale)
    if errors:
        report['errors'] = errors
    return report


def main():
    parser = argparse.ArgumentParser(description='BidMonitor 管理与灾备工具')
    sub = parser.add_subparsers(dest='command', required=True)
    for name in ('init-admin', 'create-user', 'reset-password'):
        p = sub.add_parser(name)
        p.add_argument('--username', required=True)
        p.add_argument('--password-file', type=Path)
        if name == 'create-user':
            p.add_argument('--role', choices=('admin', 'operator', 'member', 'viewer'), default='member')
    p = sub.add_parser('backup')
    p.add_argument('--destination', type=Path, required=True)
    p.add_argument('--retention', type=int, default=0)
    p.add_argument('--customer-access-db', type=Path, dest='customer_access_db')
    p.add_argument('--priority-db', type=Path, dest='priority_db')
    p.add_argument('--attachments-root', type=Path, dest='attachments_root')
    p = sub.add_parser('verify-backup')
    p.add_argument('snapshot', type=Path)
    p = sub.add_parser('restore')
    p.add_argument('snapshot', type=Path)
    p.add_argument('--destination', type=Path, required=True)
    p.add_argument('--components-root', type=Path, dest='components_root')
    p = sub.add_parser('attachments-clean')
    p.add_argument('--database', type=Path)
    p.add_argument('--older-than', type=int, default=30, dest='older_than')
    p.add_argument('--dry-run', action='store_true')
    p = sub.add_parser('import-desktop')
    p.add_argument('--source', type=Path)
    p.add_argument('--database', type=Path)
    p.add_argument('--dry-run', action='store_true')
    p = sub.add_parser('approve-sources')
    p.add_argument('--source', action='append', dest='source_ids', default=[], metavar='ID')
    p.add_argument('--from-success', action='store_true', dest='from_success')
    p.add_argument('--revoke', action='store_true')
    p.add_argument('--all', action='store_true', dest='all_sources')
    p = sub.add_parser('priority-recover')
    p.add_argument('--state', type=Path, required=True)
    selection = p.add_mutually_exclusive_group(required=True)
    selection.add_argument('--url')
    selection.add_argument('--all', action='store_true', dest='all_channels')
    action = p.add_mutually_exclusive_group(required=True)
    action.add_argument('--retry', action='store_true')
    action.add_argument('--drop', action='store_true')
    p.add_argument('--deadletter-dir', type=Path, dest='deadletter_dir')
    p = sub.add_parser('egress-check')
    p.add_argument('--url', required=True)
    p = sub.add_parser('awards-collect')
    p.add_argument('--awards-db', type=Path)
    p.add_argument('--source', default='zhejiang')
    p.add_argument('--keyword', default='')
    p.add_argument('--purchaser', default='')
    p.add_argument('--start', default='')
    p.add_argument('--end', default='')
    p.add_argument('--category', choices=('result', 'contract', 'both'), default='result')
    p.add_argument('--max-pages', type=int, default=1)
    p.add_argument('--page-size', type=int, default=10)
    p = sub.add_parser('awards-search')
    p.add_argument('--awards-db', type=Path)
    p.add_argument('--q', default='')
    p.add_argument('--supplier', default='')
    p.add_argument('--purchaser', default='')
    p.add_argument('--project-code', default='')
    p.add_argument('--date-from', default='')
    p.add_argument('--date-to', default='')
    p.add_argument('--limit', type=int, default=20)
    p.add_argument('--offset', type=int, default=0)
    p = sub.add_parser('awards-analyze')
    p.add_argument('--awards-db', type=Path)
    p.add_argument('--q', default='')
    p.add_argument('--purchaser', default='')
    p.add_argument('--date-from', default='')
    p.add_argument('--date-to', default='')
    p.add_argument('--limit', type=int, default=20)
    p = sub.add_parser('awards-sanitize')
    p.add_argument('--awards-db', type=Path)
    p = sub.add_parser('awards-repair')
    p.add_argument('--awards-db', type=Path)
    p = sub.add_parser('collection-ops-report')
    p.add_argument('--database', type=Path)
    p = sub.add_parser('collection-ops-prune')
    p.add_argument('--database', type=Path)
    p.add_argument('--days', type=int, default=30)
    sub.add_parser('migrate')
    args = parser.parse_args()
    os.umask(0o077)
    if args.command in ('init-admin', 'create-user', 'reset-password'):
        password = args.password_file.read_text().rstrip('\r\n') if args.password_file else getpass.getpass('密码（至少 12 字符）: ')
        store = SecurityStore(security_path())
        if args.command == 'init-admin' and store.users():
            raise SystemExit('账号库已初始化；请使用 create-user 或 reset-password')
        if args.command == 'reset-password':
            store.reset_password(args.username, password)
        else:
            store.create_user(args.username, password, 'admin' if args.command == 'init-admin' else args.role)
        store.audit(None, 'cli_' + args.command, args.username, 200)
        print('账号操作完成：' + args.username)
    elif args.command == 'backup':
        if args.retention < 0:
            raise SystemExit('retention 不能为负数')
        databases = {'bids.db': database_path(), 'security.db': security_path()}
        alerts_path = databases['security.db'].with_name('alerts.db')
        if alerts_path.is_file():
            databases['alerts.db'] = alerts_path
        print(backup(args.destination, databases, args.retention,
                     customer_access_db=args.customer_access_db, priority_db=args.priority_db,
                     attachments_root=args.attachments_root))
    elif args.command == 'verify-backup':
        verify_snapshot(args.snapshot)
        print('备份校验通过')
    elif args.command == 'restore':
        print(restore(args.snapshot, args.destination, components_root=args.components_root))
    elif args.command == 'migrate':
        from .storage.workbench import WorkbenchStore
        WorkbenchStore(database_path())
        print('数据库迁移完成')
    elif args.command == 'attachments-clean':
        if args.older_than < 1:
            raise SystemExit('--older-than 至少为 1 天')
        print(json.dumps(clean_attachments(args.database, args.older_than, args.dry_run),
                         ensure_ascii=False, indent=2))
    elif args.command == 'import-desktop':
        report = import_desktop(args.source, args.database, dry_run=args.dry_run)
        print(json.dumps(report, ensure_ascii=False, indent=2))
    elif args.command == 'approve-sources':
        from .storage.workbench import WorkbenchStore
        if not args.source_ids and not args.from_success and not args.all_sources:
            raise SystemExit('approve-sources 需要 --source ID、--from-success 或 --all 之一')
        store = WorkbenchStore(database_path())
        source_ids = list(args.source_ids)
        if args.all_sources:
            with store.connection() as db:
                source_ids = [row[0] for row in db.execute('SELECT id FROM workbench_sources ORDER BY id')]
        try:
            updated = set_source_approval(store, source_ids, from_success=args.from_success,
                                          revoke=args.revoke, actor_id=_os_user())
        except ValueError as error:
            raise SystemExit(str(error))
        security = SecurityStore(security_path())
        action = 'source_revoked' if args.revoke else 'source_approved'
        for source_id in updated:
            security.audit(None, action, source_id, 200)
        print(json.dumps({'action': action, 'count': len(updated), 'ids': updated},
                         ensure_ascii=False, indent=2))
    elif args.command == 'priority-recover':
        from .priority_collector import recover
        try:
            result = recover(args.state, url=args.url, all_channels=args.all_channels,
                             action='drop' if args.drop else 'retry',
                             deadletter_dir=args.deadletter_dir)
        except (ValueError, OSError, sqlite3.Error) as error:
            raise SystemExit(str(error))
        print(json.dumps(result, ensure_ascii=False, indent=2))
    elif args.command == 'egress-check':
        from .collectors import egress
        report = egress.diagnose(args.url)
        print(json.dumps(report, ensure_ascii=False, indent=2))
        if not report.get('ok'):
            raise SystemExit(2)
    elif args.command == 'awards-collect':
        from .awards import AwardStore, collect_awards
        categories = ('result', 'contract') if args.category == 'both' else (args.category,)
        report = collect_awards(AwardStore(args.awards_db), source=args.source, keyword=args.keyword,
                                purchaser=args.purchaser, start=args.start, end=args.end,
                                categories=categories, max_pages=args.max_pages, page_size=args.page_size)
        print(json.dumps(report, ensure_ascii=False, indent=2))
        if report['errors'] and not report['saved']:
            raise SystemExit(1)
    elif args.command == 'awards-search':
        from .awards import AwardStore
        report = AwardStore(args.awards_db).search(q=args.q, supplier=args.supplier, purchaser=args.purchaser,
                                                   date_from=args.date_from, date_to=args.date_to,
                                                   project_code=args.project_code, limit=args.limit, offset=args.offset)
        print(json.dumps(report, ensure_ascii=False, indent=2))
    elif args.command == 'awards-analyze':
        from .awards import AwardStore
        report = AwardStore(args.awards_db).analyze(q=args.q, purchaser=args.purchaser,
                                                    date_from=args.date_from, date_to=args.date_to, limit=args.limit)
        print(json.dumps(report, ensure_ascii=False, indent=2))
    elif args.command == 'awards-sanitize':
        from .awards import AwardStore
        print(json.dumps(AwardStore(args.awards_db).sanitize_legacy_raw_json(), ensure_ascii=False, indent=2))
    elif args.command == 'awards-repair':
        from .awards import AwardStore
        print(json.dumps(AwardStore(args.awards_db).repair_legacy_notices(), ensure_ascii=False, indent=2))
    elif args.command == 'collection-ops-report':
        from .collection_ops import overview
        from .collectors.collection import CollectionService
        from .storage.workbench import WorkbenchStore
        store = WorkbenchStore(args.database or database_path())
        print(json.dumps(overview(store, CollectionService(store)), ensure_ascii=False, indent=2))
    elif args.command == 'collection-ops-prune':
        from .collection_ops import prune
        from .storage.workbench import WorkbenchStore
        if args.days < 1:
            raise SystemExit('--days 至少为 1')
        store = WorkbenchStore(args.database or database_path())
        print(json.dumps(prune(store, days=args.days), ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
