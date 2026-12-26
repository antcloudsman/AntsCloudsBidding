"""Static checks for the Wave2 CI additions in the workbench workflow.

CI runs ``unittest discover``; PyYAML is not part of the locked test
requirements, so YAML parsing is only an optional extra check here. The core
assertions read the workflow as text and verify the commands that must exist
for the gate to be real.
"""
import importlib.util
import re
import shlex
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / '.github' / 'workflows' / 'workbench.yml'
COMPOSE = 'docker/compose.yaml'
ENV_EXAMPLE = 'docker/.env.example'
APP_JS = 'apps/workbench/bidmonitor_workbench/web/assets/app.js'
JOB_HEADER = re.compile(r'^  ([a-z0-9][a-z0-9_-]*):\s*$', re.M)
DOCKER_SHA256 = re.compile(r'^[0-9a-f]{40}$')


def _workflow_text():
    return WORKFLOW.read_text(encoding='utf-8').replace('\r\n', '\n')


def _job_blocks():
    """Split the ``jobs:`` mapping into top-level two-space-indented jobs."""
    text = _workflow_text()
    start = text.index('\njobs:\n')
    body = text[start:]
    headers = list(JOB_HEADER.finditer(body))
    blocks = {}
    for index, header in enumerate(headers):
        end = headers[index + 1].start() if index + 1 < len(headers) else len(body)
        blocks[header.group(1)] = body[header.start():end]
    return blocks


def _compose_commands(block):
    return [
        match.group(1).strip()
        for match in re.finditer(r'^\s*run:\s*(docker compose[^\n]*)$', block, re.M)
    ]


class Wave2WorkflowTests(unittest.TestCase):
    def test_workflow_keeps_both_jobs_and_the_existing_triggers(self):
        text = _workflow_text()
        self.assertRegex(text, r'(?m)^on:\s*\[push, pull_request\]\s*$')
        blocks = _job_blocks()
        self.assertEqual(sorted(blocks), ['acceptance', 'windows-unit'])
        self.assertIn('runs-on: ubuntu-24.04', blocks['acceptance'])
        self.assertIn('runs-on: windows-latest', blocks['windows-unit'])

    def test_workflow_is_parseable_yaml_when_pyyaml_is_installed(self):
        if importlib.util.find_spec('yaml') is None:
            self.skipTest('PyYAML 不在锁定测试依赖内；YAML 结构由文本断言覆盖')
        import yaml

        data = yaml.safe_load(_workflow_text())
        self.assertIsInstance(data, dict)
        self.assertTrue('on' in data or True in data, 'workflow 缺少 on 触发器')
        self.assertEqual(sorted(data.get('jobs', {})), ['acceptance', 'windows-unit'])
        for job_name, job in data['jobs'].items():
            with self.subTest(job=job_name):
                self.assertIsInstance(job, dict)
                self.assertIsInstance(job.get('steps'), list)
                self.assertTrue(job['steps'])
                for step in job['steps']:
                    self.assertIsInstance(step, dict)
                    if 'run' in step:
                        self.assertIsInstance(step['run'], str)
                        self.assertTrue(step['run'].strip())

    def test_actions_are_pinned_to_full_commit_shas(self):
        refs = re.findall(r'(?m)^\s*-?\s*uses:\s*([^@\s]+)@(\S+)', _workflow_text())
        self.assertTrue(refs, 'workflow 应通过 uses: 引用 actions')
        for action, ref in refs:
            with self.subTest(action=action):
                self.assertRegex(ref.strip('\'"'), DOCKER_SHA256)

    def test_ubuntu_job_validates_compose_config_for_all_profiles_from_repo_root(self):
        block = _job_blocks()['acceptance']
        # The compose paths are relative to the repository root, which is the
        # default working directory of a GitHub-hosted runner. A job-level or
        # step-level working-directory override would silently break them.
        self.assertNotIn('working-directory:', block)
        commands = _compose_commands(block)
        self.assertEqual(len(commands), 1, 'ubuntu job 应恰好包含一条 docker compose 校验命令')
        command = commands[0]
        tokens = shlex.split(command)
        self.assertEqual(tokens[:2], ['docker', 'compose'])
        pairs = {tokens[i]: tokens[i + 1] for i in range(len(tokens) - 1)
                 if tokens[i] in ('-f', '--env-file', '--profile')}
        self.assertEqual(pairs.get('-f'), COMPOSE)
        self.assertEqual(pairs.get('--env-file'), ENV_EXAMPLE)
        self.assertEqual(pairs.get('--profile'), '*')
        self.assertIn('config', tokens)
        self.assertIn('--quiet', tokens)
        self.assertLess(tokens.index('config'), tokens.index('--quiet'),
                        '--quiet 必须作为 config 子命令的选项出现在 config 之后')
        self.assertEqual(tokens[-1], '--quiet')
        self.assertTrue((ROOT / COMPOSE).is_file(), COMPOSE)
        self.assertTrue((ROOT / ENV_EXAMPLE).is_file(), ENV_EXAMPLE)
        compose_text = (ROOT / COMPOSE).read_text(encoding='utf-8')
        self.assertIn('name: bidmonitor-ai-build', compose_text)

    def test_both_jobs_run_node_syntax_check_and_full_unit_suite(self):
        blocks = _job_blocks()
        self.assertTrue((ROOT / APP_JS).is_file(), APP_JS)
        for job_name, block in blocks.items():
            with self.subTest(job=job_name):
                self.assertIn('node --check ' + APP_JS, block)
                self.assertIn('python -m unittest discover -s tests -q', block)
                self.assertIn(
                    'python -m pip install --require-hashes -r deploy/test-requirements.lock',
                    block,
                )

    def test_release_inventory_gate_is_explicit_and_part_of_test_discovery(self):
        inventory_test = ROOT / 'tests' / 'test_release_inventory.py'
        self.assertTrue(inventory_test.is_file())
        self.assertRegex(inventory_test.name, r'^test.*\.py$')
        ubuntu = _job_blocks()['acceptance']
        self.assertIn(
            'python -m unittest discover -s tests -p "test_release_inventory.py" -q',
            ubuntu,
        )

    def test_both_jobs_build_and_verify_the_release(self):
        blocks = _job_blocks()
        self.assertTrue((ROOT / 'scripts' / 'build_release.py').is_file())
        self.assertTrue((ROOT / 'scripts' / 'ops' / 'verify_release.py').is_file())
        for job_name, block in blocks.items():
            with self.subTest(job=job_name):
                self.assertIn('python scripts/build_release.py --destination dist', block)
        ubuntu = blocks['acceptance']
        for expected in (
            'sha256sum --check --strict BidMonitor-Enterprise-*.tar.gz.sha256',
            'tar -xzf "${archives[0]}" -C "$scratch"',
            'RELEASE-MANIFEST.json',
            'deploy/install_native.py',
            'verify-backup "$snapshot"',
        ):
            with self.subTest(job='acceptance', expected=expected):
                self.assertIn(expected, ubuntu)
        windows = blocks['windows-unit']
        for expected in (
            'from scripts.build_release import REQUIRED_RUNTIME_FILES',
            'from scripts.ops.verify_release import verify',
            'assert prefix + required in names, required',
            "print('Windows release verified:', verify(root))",
        ):
            with self.subTest(job='windows-unit', expected=expected):
                self.assertIn(expected, windows)
        self.assertTrue((ROOT / 'deploy' / 'install_native.py').is_file())


if __name__ == '__main__':
    unittest.main()
