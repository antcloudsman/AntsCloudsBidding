"""CLI smoke test for legacy award URL/content repair (awards-repair)."""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from apps.workbench.bidmonitor_workbench.awards import AwardStore


class AwardsRepairCliTests(unittest.TestCase):
    def test_cli_repairs_legacy_guizhou_url_and_content(self):
        monitor_root = Path(__file__).resolve().parents[1]
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            db_path = Path(folder) / 'awards.db'
            store = AwardStore(db_path)
            with store.connection() as db:
                db.execute(
                    '''INSERT INTO award_notices(id,source,title,url,project_code,project_name,purchaser,agency,
                       published_at,notice_kind,content,raw_json,parse_status,fetched_at)
                       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)''',
                    ('gz-legacy', '贵州政府采购网', '某消防维保项目中标(成交)结果公告',
                     'https://zfcg.czt.zj.gov.cn/site/detail?articleId=bGVnYWN5', 'GZ-1', '某项目', '采购人',
                     '代理机构', '2026-01-02 10:00', '中标(成交)结果公告',
                     '联系人：张三 联系电话：13800138000 邮箱：test@example.com 身份证：520101199001011234',
                     '{}', 'parsed', '2026-01-01T00:00:00+00:00'))
            env = dict(os.environ)
            env.update({'PYTHONIOENCODING': 'utf-8', 'PYTHONUTF8': '1'})
            result = subprocess.run(
                [sys.executable, '-m', 'apps.workbench.bidmonitor_workbench.manage',
                 'awards-repair', '--awards-db', str(db_path)],
                cwd=str(monitor_root), env=env, capture_output=True, text=True, timeout=60)
            self.assertEqual(result.returncode, 0, result.stderr)
            payload = json.loads(result.stdout)
            self.assertEqual(payload['scanned'], 1)
            self.assertGreaterEqual(payload['url_fixed'], 1)
            self.assertGreaterEqual(payload['content_sanitized'], 1)
            with store.connection() as db:
                row = db.execute("SELECT url,content FROM award_notices WHERE id='gz-legacy'").fetchone()
            self.assertEqual(row['url'], 'http://www.ccgp-guizhou.gov.cn/portal/detail?articleId=bGVnYWN5')
            for secret in ('13800138000', 'test@example.com', '520101199001011234'):
                self.assertNotIn(secret, row['content'])
            # idempotent
            again = subprocess.run(
                [sys.executable, '-m', 'apps.workbench.bidmonitor_workbench.manage',
                 'awards-repair', '--awards-db', str(db_path)],
                cwd=str(monitor_root), env=env, capture_output=True, text=True, timeout=60)
            self.assertEqual(again.returncode, 0, again.stderr)
            self.assertEqual(json.loads(again.stdout)['url_fixed'], 0)


if __name__ == '__main__':
    unittest.main()
