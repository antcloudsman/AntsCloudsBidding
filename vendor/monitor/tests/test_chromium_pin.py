"""Hard-pin checks for the runtime-browser apt Chromium/ChromiumDriver packages.

These are static, hermetic checks: ordinary ``pytest`` / ``unittest`` runs never
invoke Docker. Real build and Selenium evidence is recorded in
``docs/WAVE03-APT-PIN-2026-12-26.md`` and referenced below.
"""
import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DOCKERFILE = ROOT / 'docker' / 'Dockerfile'
BROWSER_LOCK = ROOT / 'deploy' / 'browser-requirements.lock'
PIN_DOC = ROOT / 'docs' / 'WAVE03-APT-PIN-2026-12-26.md'

SNAPSHOT_RE = re.compile(r'^(\d{8}T\d{6}Z)$')
VERSION_RE = re.compile(r'^(\d+\.\d+\.\d+\.\d+-\d+~deb12u\d+)$')
SELENIUM = '4.55.0'


def _dockerfile():
    return DOCKERFILE.read_text(encoding='utf-8')


def _runtime_browser_stage(text):
    marker = 'FROM runtime AS runtime-browser'
    assert marker in text, 'Dockerfile 缺少 runtime-browser 阶段'
    return text.split(marker, 1)[1]


def _pin_args(text):
    snapshot = re.search(r'^ARG DEBIAN_SNAPSHOT=(\S+)\s*$', text, re.M)
    version = re.search(r'^ARG CHROMIUM_VERSION=(\S+)\s*$', text, re.M)
    return snapshot, version


class ChromiumPinTests(unittest.TestCase):
    def test_runtime_browser_declares_valid_snapshot_and_version_defaults(self):
        snapshot, version = _pin_args(_dockerfile())
        self.assertIsNotNone(snapshot, '缺少带默认值的 ARG DEBIAN_SNAPSHOT')
        self.assertIsNotNone(version, '缺少带默认值的 ARG CHROMIUM_VERSION')
        self.assertRegex(snapshot.group(1), SNAPSHOT_RE)
        self.assertRegex(version.group(1), VERSION_RE)

    def test_stage_redeclares_args_and_apt_sources_point_only_to_snapshot(self):
        text = _dockerfile()
        stage = _runtime_browser_stage(text)
        declared = set(re.findall(r'^ARG\s+([A-Z0-9_]+)\s*$', stage, re.M))
        self.assertIn('DEBIAN_SNAPSHOT', declared)
        self.assertIn('CHROMIUM_VERSION', declared)
        self.assertIn(
            '"URIs: https://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT}"', stage)
        self.assertIn(
            '"URIs: https://snapshot.debian.org/archive/debian-security/${DEBIAN_SNAPSHOT}"',
            stage)
        self.assertIn('> /etc/apt/sources.list.d/debian.sources', stage)
        self.assertIn("'Suites: bookworm bookworm-updates'", stage)
        self.assertIn("'Suites: bookworm-security'", stage)
        self.assertIn('Signed-By: /usr/share/keyrings/debian-archive-keyring.gpg', stage)
        # The live Debian mirrors must not be written into the image's sources.
        self.assertNotIn('deb.debian.org', stage)
        self.assertNotIn('security.debian.org', stage)
        # Snapshot Release files keep their original Valid-Until; relax only that check.
        self.assertIn('apt-get -o Acquire::Check-Valid-Until=false update', stage)

    def test_apt_install_pins_exact_chromium_and_driver_versions(self):
        stage = _runtime_browser_stage(_dockerfile())
        self.assertIn(
            '"chromium=${CHROMIUM_VERSION}" "chromium-driver=${CHROMIUM_VERSION}"', stage)
        self.assertIn('apt-get install -y --no-install-recommends', stage)
        self.assertNotIn(
            'apt-get install -y --no-install-recommends chromium chromium-driver', stage)
        self.assertNotIn('apt-get upgrade', stage)
        install = re.search(r'apt-get install[^;]*', stage)
        self.assertIsNotNone(install, '未找到 apt-get install 命令')
        # 任何未带 =版本 的裸包名（chromium / chromium-driver）都不允许出现在安装命令里。
        self.assertIsNone(re.search(r'\bchromium(?![\w-]|=)', install.group(0)))
        self.assertIsNone(re.search(r'\bchromium-driver(?![\w-]|=)', install.group(0)))
        # Build-time assertions: installed dpkg versions must equal the pinned ARG.
        self.assertIn('test "$cver" = "${CHROMIUM_VERSION}"', stage)
        self.assertIn('test "$dver" = "${CHROMIUM_VERSION}"', stage)
        self.assertIn('dpkg-query -W chromium', stage)
        self.assertIn('dpkg-query -W chromium-driver', stage)
        self.assertLess(stage.index('Check-Valid-Until=false'), stage.index('apt-cache policy'))
        self.assertLess(stage.index('apt-cache policy'), stage.index('dpkg-query -W chromium'))

    def test_selenium_lock_and_runtime_browser_contract_are_preserved(self):
        stage = _runtime_browser_stage(_dockerfile())
        self.assertIn(
            'pip install --require-hashes --only-binary=:all: -r deploy/browser-requirements.lock',
            stage)
        self.assertIn('pip check', stage)
        self.assertIn("assert selenium.__version__ == '4.55.0'", stage)
        self.assertNotIn('selenium>=', stage)
        self.assertIn('ENV BIDMONITOR_CHROME_BIN=/usr/bin/chromium', stage)
        self.assertIn('BIDMONITOR_CHROME_NO_SANDBOX=1', stage)
        lock = BROWSER_LOCK.read_text(encoding='utf-8')
        self.assertIn('selenium==%s' % SELENIUM, lock)
        entries = re.findall(r'^([A-Za-z0-9_.-]+)==([^\s\\]+) \\$', lock, re.M)
        hashes = re.findall(r'--hash=sha256:[0-9a-f]{64}', lock)
        self.assertGreaterEqual(len(entries), 10)
        self.assertGreaterEqual(len(hashes), len(entries))

    def test_pin_doc_records_verified_defaults_and_reproducible_build_evidence(self):
        snapshot, version = _pin_args(_dockerfile())
        self.assertTrue(PIN_DOC.is_file(), '缺少 pin 验证记录文档')
        doc = PIN_DOC.read_text(encoding='utf-8')
        chrom_version = version.group(1).split('-', 1)[0]
        for expected in (
            snapshot.group(1), version.group(1), chrom_version,
            'selenium==%s' % SELENIUM,
            'bidmonitor-ai:runtime-browser-pinned',
            'snapshot.debian.org/archive/debian/',
            'host.docker.internal:7897',
            '--add-host=host.docker.internal:host-gateway',
            'apt-cache policy',
            'chromium --version',
            'chromedriver --version',
            'pip check',
            'SMOKE_A_OK',
            'SMOKE_B_OK',
            '遗留风险',
        ):
            with self.subTest(expected=expected):
                self.assertIn(expected, doc)


if __name__ == '__main__':
    unittest.main()
