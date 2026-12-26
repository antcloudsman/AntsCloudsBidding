"""Follow-up privacy cleanup for legacy award raw_json rows."""
import json
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

from apps.workbench.bidmonitor_workbench.awards import AwardStore


class LegacyAwardRawJsonTests(unittest.TestCase):
    def test_legacy_raw_json_is_minimized_once_and_idempotent(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            store = AwardStore(Path(folder) / 'awards.db')
            stamp = datetime.now(timezone.utc).isoformat(timespec='seconds')
            with store.connection() as db:
                db.execute(
                    '''INSERT INTO award_notices(id,source,title,url,project_code,project_name,purchaser,agency,
                       published_at,notice_kind,content,raw_json,parse_status,fetched_at)
                       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)''',
                    ('legacy-1', 'zhejiang', '某消防维保项目中标结果公告', 'https://example.invalid/a',
                     'ZJ-1', '某消防维保项目', '采购人', '代理机构', '2026-01-02 10:00', '中标(成交)结果公告',
                     '正文', json.dumps({'articleId': 'x', 'title': '某项目',
                                         'contact': '张三 13800138000 test@example.com',
                                         'content': '<p>13900139000</p>'}, ensure_ascii=False), 'parsed', stamp))
            first = store.sanitize_legacy_raw_json()
            self.assertEqual(first, {'scanned': 1, 'sanitized': 1})
            with store.connection() as db:
                raw = db.execute("SELECT raw_json FROM award_notices WHERE id='legacy-1'").fetchone()['raw_json']
            self.assertNotIn('13800138000', raw)
            self.assertNotIn('13900139000', raw)
            self.assertNotIn('test@example.com', raw)
            self.assertNotIn('<p>', raw)
            self.assertTrue(json.loads(raw)['minimized'])
            second = store.sanitize_legacy_raw_json()
            self.assertEqual(second, {'scanned': 1, 'sanitized': 0})


if __name__ == '__main__':
    unittest.main()
