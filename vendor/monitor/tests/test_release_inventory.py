"""Static + runtime inventory checks for the release gate (Wave 0/1).

These tests tie the hand-maintained ``REQUIRED_RUNTIME_FILES`` allowlist to reality:
the files on disk, the modules that can actually be imported, the ``<script>`` /
stylesheet references in the HTML pages, and (on a git checkout) the set of files
that are tracked and therefore eligible to enter a release archive.
"""
import ast
import re
import shutil
import subprocess
import sys
import unittest
from pathlib import Path, PurePosixPath

from scripts import build_release

ROOT = Path(__file__).resolve().parents[1]
PACKAGE = ROOT / 'apps' / 'workbench' / 'bidmonitor_workbench'
PACKAGE_REL = 'apps/workbench/bidmonitor_workbench'
REQUIRED = set(build_release.REQUIRED_RUNTIME_FILES)
RESOURCE_SUFFIXES = {'.py', '.json', '.css', '.js', '.html'}


def _posix(path):
    return path.relative_to(ROOT).as_posix()


def _package_files():
    return sorted(
        p for p in PACKAGE.rglob('*')
        if p.is_file() and '__pycache__' not in p.parts and not p.name.endswith(('.pyc', '.pyo'))
    )


class ReleaseInventoryTests(unittest.TestCase):
    def test_required_list_matches_every_workbench_package_file(self):
        on_disk = {_posix(path) for path in _package_files()}
        required_in_package = {name for name in REQUIRED if name.startswith(PACKAGE_REL + '/')}
        self.assertEqual(sorted(on_disk - required_in_package), [],
                         '工作台包内存在未纳入发布必需清单的文件')
        self.assertEqual(sorted(required_in_package - on_disk), [],
                         '发布必需清单列出的工作台文件在磁盘上不存在')

    def test_required_entrypoints_and_new_wave_modules_exist(self):
        for name in (
            'run_workbench.py',
            PACKAGE_REL + '/awards.py',
            PACKAGE_REL + '/collection_ops.py',
            PACKAGE_REL + '/collectors/egress.py',
            PACKAGE_REL + '/collectors/channels.py',
            PACKAGE_REL + '/collectors/browser.py',
            PACKAGE_REL + '/collectors/detail_service.py',
            PACKAGE_REL + '/collectors/templates.py',
            PACKAGE_REL + '/storage/details.py',
            PACKAGE_REL + '/storage/channels.py',
            PACKAGE_REL + '/web/assets/awards.js',
            PACKAGE_REL + '/web/assets/collection-ops.js',
            'deploy/browser-requirements.lock',
        ):
            with self.subTest(name=name):
                self.assertIn(name, REQUIRED)
                self.assertTrue((ROOT / name).is_file(), name)

    def test_every_required_file_is_a_unique_canonical_posix_path(self):
        self.assertEqual(len(REQUIRED), len(build_release.REQUIRED_RUNTIME_FILES))
        for name in REQUIRED:
            with self.subTest(name=name):
                self.assertEqual(PurePosixPath(name).as_posix(), name)
                self.assertNotIn('\\', name)
                self.assertFalse(name.startswith('/'))
                self.assertNotIn('..', name.split('/'))
                self.assertTrue((ROOT / name).is_file(), '发布必需文件不存在: ' + name)

    def test_every_workbench_module_imports_for_real(self):
        modules = []
        for path in _package_files():
            if path.suffix != '.py':
                continue
            rel = path.relative_to(ROOT).with_suffix('')
            parts = list(rel.parts)
            if parts[-1] == '__init__':
                parts = parts[:-1]
            modules.append('.'.join(parts))
        self.assertTrue(modules)
        script = (
            'import importlib, sys\n'
            'failed = []\n'
            'for name in sys.argv[1:]:\n'
            '    try:\n'
            '        importlib.import_module(name)\n'
            '    except Exception as exc:\n'
            '        failed.append(f"{name}: {type(exc).__name__}: {exc}")\n'
            'print("\\n".join(failed))\n'
            'sys.exit(1 if failed else 0)\n'
        )
        completed = subprocess.run(
            [sys.executable, '-c', script, *modules],
            cwd=ROOT, capture_output=True, text=True, timeout=180,
        )
        self.assertEqual(completed.returncode, 0,
                         '导入发布必需模块失败:\n' + completed.stdout + completed.stderr)

    def test_intra_package_imports_resolve_to_required_files(self):
        missing = []
        for path in _package_files():
            if path.suffix != '.py':
                continue
            tree = ast.parse(path.read_text(encoding='utf-8'), filename=str(path))
            package_parts = list(path.relative_to(ROOT).parent.parts)
            for node in ast.walk(tree):
                targets = []
                if isinstance(node, ast.ImportFrom) and node.level:
                    base = package_parts[:len(package_parts) - (node.level - 1)]
                    if node.module:
                        base = base + node.module.split('.')
                    targets.append('.'.join(base))
                    for alias in node.names:
                        if alias.name != '*':
                            targets.append('.'.join(base + [alias.name]))
                elif isinstance(node, ast.ImportFrom) and node.module and \
                        node.module.startswith(PACKAGE_REL.replace('/', '.')):
                    targets.append(node.module)
                    for alias in node.names:
                        if alias.name != '*':
                            targets.append(node.module + '.' + alias.name)
                elif isinstance(node, ast.Import):
                    for alias in node.names:
                        if alias.name.startswith(PACKAGE_REL.replace('/', '.')):
                            targets.append(alias.name)
                for target in targets:
                    rel = target.replace('.', '/')
                    candidates = [rel + '.py', rel + '/__init__.py']
                    if not any((ROOT / c).is_file() for c in candidates):
                        continue  # imported attribute/symbol, not a module
                    if not any(c in REQUIRED for c in candidates):
                        missing.append(f'{_posix(path)} -> {target}')
        self.assertEqual(sorted(set(missing)), [],
                         '模块内部导入了未纳入发布清单的模块')

    def test_html_asset_references_are_required_and_exist(self):
        pattern = re.compile(r'(?:src|href)="([^"]+)"')
        referenced = set()
        for html in sorted(PACKAGE.glob('web/*.html')):
            text = html.read_text(encoding='utf-8')
            for raw in pattern.findall(text):
                if raw.startswith(('http://', 'https://', '//', '#', 'data:')):
                    continue
                asset = re.sub(r'\?.*$', '', raw).replace('$base/', '/assets/')
                if not asset.startswith('/assets/'):
                    continue  # page route, not a static asset
                candidate = 'web' + asset
                referenced.add(candidate)
                with self.subTest(html=html.name, asset=raw):
                    self.assertTrue((PACKAGE / candidate.lstrip('/')).is_file(),
                                    'HTML 引用的静态资源不存在: ' + candidate)
                    self.assertIn(PACKAGE_REL + '/' + candidate.lstrip('/'), REQUIRED,
                                  'HTML 引用的静态资源未纳入发布清单: ' + candidate)
        self.assertIn('web/assets/awards.js', referenced)
        self.assertIn('web/assets/collection-ops.js', referenced)

    def test_git_tracked_files_cover_required_runtime_inventory(self):
        if not (ROOT / '.git').exists():
            self.skipTest('Docker/源码压缩包内没有 .git；跟踪一致性只在 git 检出上校验')
        if shutil.which('git') is None:
            self.skipTest('git 不可用')
        tracked = subprocess.check_output(
            ['git', 'ls-files', '--cached', '-z'], cwd=ROOT).split(b'\0')
        tracked = {path.decode('utf-8') for path in tracked if path}
        untracked_required = sorted(REQUIRED - tracked)
        self.assertEqual(untracked_required, [],
                         '以下发布必需文件尚未被 git 跟踪（请 git add 后再构建发布包）: '
                         + ', '.join(untracked_required))

    def test_docker_context_excludes_secrets_and_runtime_state(self):
        lines = [line.strip() for line in (ROOT / '.dockerignore').read_text(encoding='utf-8').splitlines()]
        rules = {line for line in lines if line and not line.startswith('#')}
        for expected in (
            '.git', 'runtime', 'work', 'deliverables', 'research', 'packaging/.logs',
            '*.pw', '*.db', '*.db-wal', '*.db-shm', '.env', 'docker/.env',
            'docker/.build-logs', '*.log', '.venv', 'dist',
        ):
            with self.subTest(rule=expected):
                self.assertIn(expected, rules)
        dockerfile = (ROOT / 'docker' / 'Dockerfile').read_text(encoding='utf-8')
        self.assertIn('deploy/browser-requirements.lock', dockerfile)
        self.assertIn('--require-hashes', dockerfile)
        self.assertNotIn("selenium>=4.15,<5", dockerfile)
        # runtime-browser 的 apt 包必须走不可变 snapshot 并精确 pin 版本。
        self.assertIn('ARG DEBIAN_SNAPSHOT=', dockerfile)
        self.assertIn('https://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT}', dockerfile)
        self.assertIn('Acquire::Check-Valid-Until=false', dockerfile)
        self.assertIn('"chromium=${CHROMIUM_VERSION}" "chromium-driver=${CHROMIUM_VERSION}"', dockerfile)
        self.assertNotIn('apt-get install -y --no-install-recommends chromium chromium-driver', dockerfile)

    def test_compose_portability_and_reproducible_browser_deps(self):
        compose = (ROOT / 'docker' / 'compose.yaml').read_text(encoding='utf-8')
        self.assertEqual(compose.count('"host.docker.internal:host-gateway"'), 2)
        self.assertEqual(compose.count('BIDMONITOR_EGRESS_MODE: "${BIDMONITOR_EGRESS_MODE:-direct}"'), 2)
        self.assertEqual(compose.count('BIDMONITOR_EGRESS_PROXY: "${BIDMONITOR_EGRESS_PROXY:-}"'), 2)
        self.assertEqual(compose.count('BIDMONITOR_COOKIE_SECURE: "${BIDMONITOR_COOKIE_SECURE:-0}"'), 2)
        self.assertNotIn(':7897}', compose)
        # maintenance / artifact must be buildable from a clean checkout.
        for service in ('maintenance', 'artifact'):
            block = compose.split('\n  ' + service + ':', 1)[1].split('\n\n  # ', 1)[0]
            self.assertIn('build:', block, service + ' 缺少 build 定义')
            self.assertIn('dockerfile: docker/Dockerfile', block)
        maintenance = compose.split('\n  maintenance:', 1)[1]
        self.assertIn('target: runtime', maintenance)
        artifact = compose.split('\n  artifact:', 1)[1]
        self.assertIn('target: release', artifact)
        lock = (ROOT / 'deploy' / 'browser-requirements.lock').read_text(encoding='utf-8')
        self.assertIn('selenium==4.55.0', lock)
        entries = re.findall(r'^([A-Za-z0-9_.-]+)==([^\s\\]+) \\$', lock, re.M)
        self.assertGreaterEqual(len(entries), 10)
        hashes = re.findall(r'--hash=sha256:[0-9a-f]{64}', lock)
        self.assertGreaterEqual(len(hashes), len(entries))


if __name__ == '__main__':
    unittest.main()
