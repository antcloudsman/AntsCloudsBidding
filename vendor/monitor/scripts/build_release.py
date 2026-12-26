"""Build a content-addressed source delivery; never include runtime or credentials."""
import argparse
import gzip
import hashlib
import io
import json
import os
import subprocess
import sys
import tarfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

# Files without which the packaged workbench must not be published. Names are
# POSIX paths relative to the repository root. The release only contains files
# tracked by git (or listed by an existing RELEASE-MANIFEST.json), so a module
# that exists locally but has not been `git add`ed is deliberately missing from
# the archive and must fail this gate instead of shipping a broken release.
REQUIRED_RUNTIME_FILES = (
    'apps/__init__.py',
    'apps/workbench/__init__.py',
    'apps/workbench/bidmonitor_workbench/__init__.py',
    'apps/workbench/bidmonitor_workbench/__main__.py',
    'apps/workbench/bidmonitor_workbench/alert_api.py',
    'apps/workbench/bidmonitor_workbench/alert_evidence.py',
    'apps/workbench/bidmonitor_workbench/alerts.py',
    'apps/workbench/bidmonitor_workbench/alerts_providers.py',
    'apps/workbench/bidmonitor_workbench/api.py',
    'apps/workbench/bidmonitor_workbench/awards.py',
    'apps/workbench/bidmonitor_workbench/collection_ops.py',
    'apps/workbench/bidmonitor_workbench/collectors/__init__.py',
    'apps/workbench/bidmonitor_workbench/collectors/browser.py',
    'apps/workbench/bidmonitor_workbench/collectors/browser_titles.py',
    'apps/workbench/bidmonitor_workbench/collectors/ceec.py',
    'apps/workbench/bidmonitor_workbench/collectors/channels.py',
    'apps/workbench/bidmonitor_workbench/collectors/collection.py',
    'apps/workbench/bidmonitor_workbench/collectors/detail.py',
    'apps/workbench/bidmonitor_workbench/collectors/detail_service.py',
    'apps/workbench/bidmonitor_workbench/collectors/discovery.py',
    'apps/workbench/bidmonitor_workbench/collectors/egress.py',
    'apps/workbench/bidmonitor_workbench/collectors/extra_sources.json',
    'apps/workbench/bidmonitor_workbench/collectors/feeds.py',
    'apps/workbench/bidmonitor_workbench/collectors/generic.py',
    'apps/workbench/bidmonitor_workbench/collectors/government.py',
    'apps/workbench/bidmonitor_workbench/collectors/incremental.py',
    'apps/workbench/bidmonitor_workbench/collectors/listing_cache.py',
    'apps/workbench/bidmonitor_workbench/collectors/notice_identity.py',
    'apps/workbench/bidmonitor_workbench/collectors/priority_channels.json',
    'apps/workbench/bidmonitor_workbench/collectors/probe.py',
    'apps/workbench/bidmonitor_workbench/collectors/provincial.py',
    'apps/workbench/bidmonitor_workbench/collectors/provincial_more.py',
    'apps/workbench/bidmonitor_workbench/collectors/public_pager.py',
    'apps/workbench/bidmonitor_workbench/collectors/registry.py',
    'apps/workbench/bidmonitor_workbench/collectors/sectors.py',
    'apps/workbench/bidmonitor_workbench/collectors/shared_reader.py',
    'apps/workbench/bidmonitor_workbench/collectors/sources.py',
    'apps/workbench/bidmonitor_workbench/collectors/templates.py',
    'apps/workbench/bidmonitor_workbench/collectors/transport.py',
    'apps/workbench/bidmonitor_workbench/customer_catalog.py',
    'apps/workbench/bidmonitor_workbench/customer_preview.py',
    'apps/workbench/bidmonitor_workbench/customer_receipts.py',
    'apps/workbench/bidmonitor_workbench/deployment.py',
    'apps/workbench/bidmonitor_workbench/gateway.py',
    'apps/workbench/bidmonitor_workbench/launcher.py',
    'apps/workbench/bidmonitor_workbench/manage.py',
    'apps/workbench/bidmonitor_workbench/ops.py',
    'apps/workbench/bidmonitor_workbench/original_url.py',
    'apps/workbench/bidmonitor_workbench/paths.py',
    'apps/workbench/bidmonitor_workbench/personal_api.py',
    'apps/workbench/bidmonitor_workbench/priority_audit.py',
    'apps/workbench/bidmonitor_workbench/priority_collector.py',
    'apps/workbench/bidmonitor_workbench/security.py',
    'apps/workbench/bidmonitor_workbench/source_policy.py',
    'apps/workbench/bidmonitor_workbench/storage/__init__.py',
    'apps/workbench/bidmonitor_workbench/storage/availability.py',
    'apps/workbench/bidmonitor_workbench/storage/channels.py',
    'apps/workbench/bidmonitor_workbench/storage/details.py',
    'apps/workbench/bidmonitor_workbench/storage/migrations.py',
    'apps/workbench/bidmonitor_workbench/storage/notice_aliases.py',
    'apps/workbench/bidmonitor_workbench/storage/notice_groups.py',
    'apps/workbench/bidmonitor_workbench/storage/notice_title.py',
    'apps/workbench/bidmonitor_workbench/storage/prefectures.json',
    'apps/workbench/bidmonitor_workbench/storage/public_region.py',
    'apps/workbench/bidmonitor_workbench/storage/source_visibility.py',
    'apps/workbench/bidmonitor_workbench/storage/taxonomy.py',
    'apps/workbench/bidmonitor_workbench/storage/workbench.py',
    'apps/workbench/bidmonitor_workbench/version.py',
    'apps/workbench/bidmonitor_workbench/web/assets/account.css',
    'apps/workbench/bidmonitor_workbench/web/assets/alerts.css',
    'apps/workbench/bidmonitor_workbench/web/assets/alerts.js',
    'apps/workbench/bidmonitor_workbench/web/assets/app.css',
    'apps/workbench/bidmonitor_workbench/web/assets/app.js',
    'apps/workbench/bidmonitor_workbench/web/assets/awards.js',
    'apps/workbench/bidmonitor_workbench/web/assets/collection-ops.js',
    'apps/workbench/bidmonitor_workbench/web/assets/customer.css',
    'apps/workbench/bidmonitor_workbench/web/assets/login.js',
    'apps/workbench/bidmonitor_workbench/web/assets/personal.css',
    'apps/workbench/bidmonitor_workbench/web/assets/personal.js',
    'apps/workbench/bidmonitor_workbench/web/assets/source-picker.js',
    'apps/workbench/bidmonitor_workbench/web/customer.html',
    'apps/workbench/bidmonitor_workbench/web/index.html',
    'apps/workbench/bidmonitor_workbench/web/login.html',
    'deploy/browser-requirements.lock',
    'deploy/Caddyfile',
    'deploy/install_native.py',
    'deploy/requirements.in',
    'deploy/requirements.lock',
    'deploy/systemd/bidmonitor-backup.service',
    'deploy/systemd/bidmonitor-backup.timer',
    'deploy/systemd/bidmonitor-gateway.service',
    'deploy/systemd/bidmonitor-monitor.service',
    'deploy/systemd/bidmonitor-monitor.timer',
    'deploy/systemd/bidmonitor-priority-audit.service',
    'deploy/systemd/bidmonitor-priority-audit.timer',
    'deploy/systemd/bidmonitor-priority.service',
    'deploy/systemd/bidmonitor.service',
    'deploy/test-requirements.in',
    'deploy/test-requirements.lock',
    'deploy/workbench.env.example',
    'run_workbench.py',
)

# Keep the list deterministic and reject accidentally non-POSIX entries.
if len(set(REQUIRED_RUNTIME_FILES)) != len(REQUIRED_RUNTIME_FILES) or any(
        not name or '\\' in name or name.startswith('/') or '..' in name.split('/')
        for name in REQUIRED_RUNTIME_FILES):
    raise RuntimeError('REQUIRED_RUNTIME_FILES 必须是唯一的 POSIX 相对路径')


class ReleaseGateError(RuntimeError):
    """Raised when the packaged file list is missing required runtime files."""


def _candidate_files():
    files = []
    for directory in ('apps/workbench', 'deploy', 'docs', 'tests', 'scripts', '.github'):
        files.extend(
            p for p in (ROOT / directory).rglob('*')
            if p.is_file() and not p.is_symlink() and '__pycache__' not in p.parts
            and (p.suffix in ('.py', '.txt', '.md', '.json', '.in', '.lock', '.service', '.timer',
                              '.example', '.css', '.js', '.html', '.yml', '.yaml')
                 or p.name == 'Caddyfile'))
    files.extend(
        p for p in (ROOT / 'apps/__init__.py', ROOT / 'README.md', ROOT / 'run_workbench.py',
                    ROOT / 'scripts/build_release.py')
        if p.is_file()
    )
    return files


def _collect_files():
    """Return (sorted candidate files, source index or None).

    Source of truth, in order:
    1. ``git ls-files --cached`` when ``.git`` is present (developer hosts/CI):
       only staged/tracked files can ever enter a delivery, so an untracked
       module fails the gate instead of silently shipping.
    2. ``RELEASE-MANIFEST.json`` when present in an unpacked source tree.
    3. Otherwise (container ``release`` stage: ``.git`` is deliberately
       excluded from the Docker build context) fall back to the extension and
       directory allowlist below. The container context is already filtered by
       ``.dockerignore`` (no runtime data, credentials, deliverables or git
       history), and ``_check_required_runtime_files`` still refuses to build
       when any required runtime file is absent.
    """
    files = _candidate_files()
    manifest_path = ROOT / 'RELEASE-MANIFEST.json'
    included = None
    if (ROOT / '.git').exists():
        tracked = subprocess.check_output(['git', 'ls-files', '--cached', '-z'], cwd=ROOT)
        included = {os.fsdecode(path) for path in tracked.split(b'\0') if path}
        files = [path for path in files if path.relative_to(ROOT).as_posix() in included]
    elif manifest_path.exists():
        included = set(json.loads(manifest_path.read_text(encoding='utf-8'))['files'])
        files = [path for path in files if path.relative_to(ROOT).as_posix() in included]
    return sorted(set(files)), included


def _check_required_runtime_files(files, included):
    packaged = {path.relative_to(ROOT).as_posix() for path in files}
    missing = [name for name in REQUIRED_RUNTIME_FILES if name not in packaged]
    if not missing:
        return
    has_git = (ROOT / '.git').exists()
    lines = []
    for name in missing:
        if not (ROOT / name).exists():
            reason = '工作区中不存在该文件'
        elif included is not None and name not in included:
            reason = '文件存在但未被 git 跟踪' if has_git else '文件存在但未列入 RELEASE-MANIFEST.json'
        elif included is None:
            reason = '文件存在但未进入打包文件清单'
        else:
            reason = '被扩展名/目录过滤规则排除'
        lines.append('  - ' + name + '（' + reason + '）')
    hint = ('发布包只包含 git 已跟踪文件；若必需模块已存在但尚未跟踪，请先 `git add` 后再构建。'
            if has_git else '请确认必需模块存在并纳入打包清单后重试。')
    raise ReleaseGateError(
        '发布门禁失败：打包清单缺少 ' + str(len(missing)) + ' 个必需运行文件，拒绝生成发布包。\n'
        + '\n'.join(lines) + '\n' + hint)


def build(destination):
    sys.path.insert(0, str(ROOT))
    from apps.workbench.bidmonitor_workbench.version import VERSION
    files, included = _collect_files()
    _check_required_runtime_files(files, included)
    manifest = {
        'version': VERSION,
        'files': {
            path.relative_to(ROOT).as_posix(): hashlib.sha256(path.read_bytes()).hexdigest()
            for path in files
        },
    }
    destination = Path(destination)
    destination.mkdir(parents=True, exist_ok=True)
    name = 'BidMonitor-Enterprise-' + VERSION
    archive = destination / (name + '.tar.gz')
    with archive.open('wb') as raw, \
            gzip.GzipFile(filename='', mode='wb', fileobj=raw, mtime=0) as compressed, \
            tarfile.open(fileobj=compressed, mode='w') as out:
        for file in files:
            arcname = name + '/' + file.relative_to(ROOT).as_posix()
            info = out.gettarinfo(str(file), arcname=arcname)
            info.uid = info.gid = 0
            info.uname = info.gname = ''
            info.mtime = 0
            info.mode = 0o644
            with file.open('rb') as stream:
                out.addfile(info, stream)
        content = (json.dumps(manifest, ensure_ascii=False, sort_keys=True, indent=2) + '\n').encode()
        info = tarfile.TarInfo(name + '/RELEASE-MANIFEST.json')
        info.size = len(content)
        info.mode = 0o644
        out.addfile(info, io.BytesIO(content))
    checksum = hashlib.sha256(archive.read_bytes()).hexdigest()
    (destination / (archive.name + '.sha256')).write_text(checksum + '  ' + archive.name + '\n')
    return archive


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument('--destination', type=Path, default=ROOT / 'dist')
    args = parser.parse_args(argv)
    try:
        archive = build(args.destination)
    except ReleaseGateError as error:
        print(str(error), file=sys.stderr)
        return 1
    print(archive)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
