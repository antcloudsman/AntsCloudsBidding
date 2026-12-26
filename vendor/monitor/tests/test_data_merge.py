"""WP-DATA-01: structured list fields, source precedence and coverage metrics."""
import tempfile
import unittest
from pathlib import Path

from apps.workbench.bidmonitor_workbench.storage.workbench import WorkbenchStore


class DataMergeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(self.temp.cleanup)
        self.store = WorkbenchStore(Path(self.temp.name) / 'bids.db')

    def _upsert(self, **values):
        data = {'title': '设备采购公告', 'url': 'https://example.org/notice/1', 'published_at': '2026-12-01'}
        data.update(values)
        return self.store.upsert_project(data)[0]

    def test_structured_list_fields_are_stored_and_detail_is_authoritative(self):
        key = self._upsert(project_no='P-1', purchaser='列表采购人',
                           budget='100 万元', deadline='2026-12-20')
        first = self.store.project(key)
        self.assertEqual(first['project_no'], 'P-1')
        self.assertEqual(first['purchaser'], '列表采购人')
        self.assertEqual(first['budget'], '100 万元')

        self.store.set_detail(key, {'project_no': 'P-DETAIL', 'purchaser': '详情采购人',
                                    'budget': '120 万元', 'content': '完整公告正文'})
        self._upsert(project_no='P-LIST', purchaser='刷新采购人', agency='详情补全代理',
                     budget='99 万元', deadline='2026-12-25', region='北京市')
        after = self.store.project(key)
        self.assertEqual(after['project_no'], 'P-DETAIL')
        self.assertEqual(after['purchaser'], '详情采购人')
        self.assertEqual(after['budget'], '120 万元')
        self.assertEqual(after['agency'], '详情补全代理')
        self.assertEqual(after['region'], '北京市')
        self.assertEqual(after['detail_status'], 'ready')
        self.assertIn('完整公告正文', after['content'])

    def test_manual_edit_locks_field_against_list_and_detail(self):
        key = self._upsert(purchaser='列表采购人', budget='100 万元')
        self.store.edit_project(key, {'purchaser': '人工确认采购人'})
        self._upsert(purchaser='列表更新采购人', budget='110 万元')
        self.store.set_detail(key, {'purchaser': '详情采购人', 'budget': '120 万元', 'content': '正文'})
        after = self.store.project(key)
        self.assertEqual(after['purchaser'], '人工确认采购人')
        self.assertEqual(after['budget'], '120 万元')
        with self.store.connection() as db:
            locked = db.execute('SELECT manual_fields FROM projects WHERE id=?', (key,)).fetchone()[0]
        self.assertIn('purchaser', locked)
        self.assertNotIn('manual_fields', after)

    def test_pending_record_accepts_list_refresh_before_detail(self):
        key = self._upsert(purchaser='旧采购人')
        self._upsert(purchaser='新采购人', project_no='P-NEW')
        current = self.store.project(key)
        self.assertEqual(current['purchaser'], '新采购人')
        self.assertEqual(current['project_no'], 'P-NEW')
        self.assertEqual(current['detail_status'], 'pending')

    def test_field_coverage_counts_only_visible_rows(self):
        self._upsert(purchaser='采购人甲', budget='100 万元', project_no='A-1', url='https://example.org/a/1')
        self._upsert(title='设备服务采购公告', url='https://example.org/a/2',
                     deadline='2026-12-31', region='上海市')
        # Excluded result notice must not affect the visible coverage metrics.
        self.store.upsert_project({'title': '设备采购中标结果公告', 'notice_type': '中标结果',
                                   'url': 'https://example.org/a/result'})
        meta = self.store.meta()
        self.assertEqual(meta['projects'], 2)
        self.assertEqual(meta['field_coverage']['purchaser']['count'], 1)
        self.assertEqual(meta['field_coverage']['purchaser']['ratio'], 0.5)
        self.assertEqual(meta['field_coverage']['budget']['count'], 1)
        self.assertEqual(meta['field_coverage']['project_no']['count'], 1)
        self.assertEqual(meta['field_coverage']['deadline']['count'], 1)
        self.assertEqual(meta['field_coverage']['region']['count'], 1)


if __name__ == '__main__':
    unittest.main()
