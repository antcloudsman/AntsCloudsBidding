import contextlib
import hashlib
import io
import json
import subprocess
import tarfile
import tempfile
import unittest
from pathlib import Path, PurePosixPath
from unittest.mock import patch

from apps.workbench.bidmonitor_workbench.version import VERSION
from scripts import build_release
from scripts.ops import verify_release

ROOT = Path(__file__).resolve().parents[1]
PREFIX = 'BidMonitor-Enterprise-' + VERSION + '/'


def make_release_repo(root, *, skip=(), extras=None, untracked=None, git_init=True):
    """Create a throwaway git repo that satisfies the runtime release gate."""
    root = Path(root)
    root.mkdir(parents=True, exist_ok=True)
    if git_init:
        subprocess.run(['git', 'init', '-q', str(root)], check=True)
    skip = set(skip)
    files = {}
    for name in build_release.REQUIRED_RUNTIME_FILES:
        if name in skip:
            continue
        files[name] = ("VERSION = " + repr(VERSION) + "\n").encode() if name.endswith('/version.py') else b'fixture\n'
    files.update(extras or {})
    for name, content in files.items():
        dest = root / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(content)
    if git_init:
        subprocess.run(['git', '-c', 'core.autocrlf=false', 'add', '.'], cwd=root,
                       check=True, capture_output=True)
    for name, content in (untracked or {}).items():
        dest = root / name
        dest.parent.mkdir(parents=True, exist_ok=True)
        dest.write_bytes(content)
    return root


class ReleaseTests(unittest.TestCase):
    def test_release_reproducible_posix_paths_and_verifiable_on_windows(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder) / 'repo'
            make_release_repo(root)
            # Runtime state and private notes never belong in the delivery.
            for name in ('runtime/bids.db', 'runtime/data.json', '.venv/pyvenv.cfg', 'local.log', 'secret.env'):
                dest = root / name
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_text('private')
            with patch.object(build_release, 'ROOT', root):
                first = build_release.build(root / 'one')
                second = build_release.build(root / 'two')
            self.assertEqual(hashlib.sha256(first.read_bytes()).digest(),
                             hashlib.sha256(second.read_bytes()).digest())
            self.assertEqual(first.name, 'BidMonitor-Enterprise-' + VERSION + '.tar.gz')
            checksum = (root / 'one' / (first.name + '.sha256')).read_text()
            self.assertEqual(checksum, hashlib.sha256(first.read_bytes()).hexdigest() + '  ' + first.name + '\n')
            with tarfile.open(first) as archive:
                names = archive.getnames()
                self.assertTrue(all('\\' not in name for name in names))
                self.assertTrue(all(name.startswith(PREFIX) for name in names))
                self.assertFalse(any('/runtime/' in name or name.endswith(('.db', '.log', '.pyc'))
                                     or '/.venv/' in name for name in names))
                manifest = json.loads(archive.extractfile(PREFIX + 'RELEASE-MANIFEST.json').read())
                self.assertTrue(manifest['files'])
                for name in manifest['files']:
                    self.assertNotIn('\\', name)
                    self.assertEqual(PurePosixPath(name).as_posix(), name)
                for required in build_release.REQUIRED_RUNTIME_FILES:
                    self.assertIn(required, manifest['files'])
                    self.assertIn(PREFIX + required, names)
                self.assertEqual(set(manifest['files']) | {'RELEASE-MANIFEST.json'},
                                 {name[len(PREFIX):] for name in names})
                archive.extractall(root / 'unpacked', filter='data')
            unpacked = next((root / 'unpacked').iterdir())
            self.assertEqual(unpacked.name, 'BidMonitor-Enterprise-' + VERSION)
            self.assertEqual(verify_release.verify(unpacked), VERSION)
            (unpacked / 'run_workbench.py').write_text('# modified')
            with self.assertRaises(ValueError):
                verify_release.verify(unpacked)

    def test_local_untracked_notes_do_not_enter_release(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder) / 'repo'
            make_release_repo(root)
            (root / 'docs').mkdir()
            (root / 'docs' / 'local-notes.json').write_text('{}')
            with patch.object(build_release, 'ROOT', root):
                archive = build_release.build(root / 'dist')
            with tarfile.open(archive) as output:
                names = output.getnames()
            self.assertFalse(any(name.endswith('local-notes.json') for name in names))
            self.assertIn(PREFIX + 'run_workbench.py', names)

    def test_missing_required_runtime_module_fails_gate_before_writing_archive(self):
        missing = 'apps/workbench/bidmonitor_workbench/collectors/channels.py'
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder) / 'repo'
            make_release_repo(root, skip=(missing,))
            output = root / 'dist'
            with patch.object(build_release, 'ROOT', root):
                with self.assertRaises(build_release.ReleaseGateError) as caught:
                    build_release.build(output)
            message = str(caught.exception)
            self.assertIn(missing, message)
            self.assertIn('工作区中不存在该文件', message)
            self.assertIn('发布门禁失败', message)
            self.assertFalse(output.exists())
            stderr = io.StringIO()
            with patch.object(build_release, 'ROOT', root):
                with contextlib.redirect_stderr(stderr):
                    code = build_release.main(['--destination', str(output)])
            self.assertEqual(code, 1)
            self.assertIn(missing, stderr.getvalue())
            self.assertFalse(output.exists())

    def test_untracked_required_module_is_not_silently_packaged(self):
        untracked = 'apps/workbench/bidmonitor_workbench/storage/details.py'
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder) / 'repo'
            make_release_repo(root, skip=(untracked,), untracked={untracked: b'# exists locally only\n'})
            with patch.object(build_release, 'ROOT', root):
                files, _ = build_release._collect_files()
                packaged = {path.relative_to(root).as_posix() for path in files}
                self.assertNotIn(untracked, packaged)
                with self.assertRaises(build_release.ReleaseGateError) as caught:
                    build_release.build(root / 'dist')
            message = str(caught.exception)
            self.assertIn(untracked, message)
            self.assertIn('未被 git 跟踪', message)
            self.assertIn('git add', message)
            self.assertFalse((root / 'dist').exists())

    def test_all_named_runtime_modules_are_required(self):
        required = set(build_release.REQUIRED_RUNTIME_FILES)
        for name in (
            'run_workbench.py',
            'apps/workbench/bidmonitor_workbench/manage.py',
            'apps/workbench/bidmonitor_workbench/api.py',
            'apps/workbench/bidmonitor_workbench/collectors/channels.py',
            'apps/workbench/bidmonitor_workbench/collectors/browser.py',
            'apps/workbench/bidmonitor_workbench/collectors/templates.py',
            'apps/workbench/bidmonitor_workbench/collectors/detail_service.py',
            'apps/workbench/bidmonitor_workbench/storage/details.py',
            'apps/workbench/bidmonitor_workbench/storage/workbench.py',
            'apps/workbench/bidmonitor_workbench/web/index.html',
            'deploy/install_native.py',
        ):
            self.assertIn(name, required)
        self.assertEqual(len(required), len(build_release.REQUIRED_RUNTIME_FILES))
        for name in required:
            self.assertNotIn('\\', name)
            self.assertEqual(PurePosixPath(name).as_posix(), name)
            self.assertFalse(name.startswith('/'))
            self.assertNotIn('..', name.split('/'))

    def test_container_context_without_git_uses_filtered_allowlist_and_still_gates(self):
        """Docker 构建上下文排除了 .git：没有 git/manifest 时按白名单打包，且门禁仍生效。"""
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder) / 'repo'
            make_release_repo(root, git_init=False)
            self.assertFalse((root / '.git').exists())
            self.assertFalse((root / 'RELEASE-MANIFEST.json').exists())
            # Untracked local state that .dockerignore keeps out of the build context.
            for name in ('work/drill/admin.pw', 'deliverables/bid.xlsx', 'runtime/bids.db',
                         'research/notes.md', 'packaging/.logs/build.log'):
                dest = root / name
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_text('private')
            with patch.object(build_release, 'ROOT', root):
                files, included = build_release._collect_files()
                packaged = {path.relative_to(root).as_posix() for path in files}
                self.assertIsNone(included)
                self.assertTrue(set(build_release.REQUIRED_RUNTIME_FILES) <= packaged)
                self.assertFalse(any(name.startswith(('work/', 'deliverables/', 'runtime/',
                                                      'research/', 'packaging/'))
                                     for name in packaged))
                archive = build_release.build(root / 'dist')
            with tarfile.open(archive) as output:
                names = output.getnames()
            self.assertFalse(any('/work/' in name or '/deliverables/' in name
                                 or name.endswith('.pw') for name in names))
            self.assertIn(PREFIX + 'run_workbench.py', names)
            # Gate still refuses a container context missing a required runtime file.
            missing = 'apps/workbench/bidmonitor_workbench/awards.py'
            (root / missing).unlink()
            with patch.object(build_release, 'ROOT', root):
                with self.assertRaises(build_release.ReleaseGateError) as caught:
                    build_release.build(root / 'dist2')
            self.assertIn(missing, str(caught.exception))
            self.assertIn('工作区中不存在该文件', str(caught.exception))
            self.assertFalse((root / 'dist2').exists())

    def test_verifier_rejects_windows_backslash_manifest_keys_on_every_platform(self):
        with tempfile.TemporaryDirectory() as folder:
            package = Path(folder) / 'package'
            (package / 'apps' / 'workbench').mkdir(parents=True)
            payload = b'x = 1\n'
            (package / 'apps' / 'workbench' / 'mod.py').write_bytes(payload)
            manifest = {
                'version': '1.0.0',
                'files': {'apps\\workbench\\mod.py': hashlib.sha256(payload).hexdigest()},
            }
            (package / verify_release.MANIFEST).write_text(json.dumps(manifest))
            with self.assertRaisesRegex(ValueError, '不允许的路径'):
                verify_release.verified_manifest(package)

    def test_verifier_rejects_non_canonical_and_parent_paths(self):
        with tempfile.TemporaryDirectory() as folder:
            package = Path(folder) / 'package'
            package.mkdir()
            payload = b'x = 1\n'
            (package / 'mod.py').write_bytes(payload)
            digest = hashlib.sha256(payload).hexdigest()
            for name in ('./mod.py', 'a/../mod.py', '/mod.py', '../mod.py'):
                with self.subTest(name=name):
                    (package / verify_release.MANIFEST).write_text(
                        json.dumps({'version': '1.0.0', 'files': {name: digest}}))
                    with self.assertRaisesRegex(ValueError, '不允许的路径'):
                        verify_release.verified_manifest(package)


if __name__ == '__main__':
    unittest.main()
