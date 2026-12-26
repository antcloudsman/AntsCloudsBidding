"""Wave 2 award regressions: supplier normalization/merging and raw_json privacy."""
import json
import tempfile
import unittest
from decimal import Decimal
from pathlib import Path

from apps.workbench.bidmonitor_workbench.awards import (
    AwardStore, normalize_supplier,
)


def _parsed(rows, title='某项目中标（成交）结果公告', code='ZJ-2026-001'):
    entries = []
    for supplier, amount in rows:
        cents = int(Decimal(amount) * 100) if amount else None
        entries.append({
            'supplier': supplier, 'amount_text': amount,
            'amount_kind': 'total_price' if cents is not None else 'rate',
            'amount_value_cents': cents, 'amount_components': [], 'score': '', 'lot_name': '',
        })
    return {
        'title': title, 'url': 'https://zfcg.czt.zj.gov.cn/site/detail?articleId=abc',
        'project_code': code, 'project_name': '某医院智慧病房项目', 'purchaser': '某市第一人民医院',
        'agency': '某招标代理有限公司', 'published_at': '2026-01-01 08:00',
        'notice_kind': '中标（成交）结果公告', 'content': '公告正文', 'entries': entries, 'warnings': [],
    }


class NormalizeSupplierTests(unittest.TestCase):
    def test_whitespace_brackets_and_legal_suffix_variants_collapse(self):
        canonical = normalize_supplier('卫宁健康科技集团有限公司')
        for variant in (' 卫宁健康科技集团有限公司 ', '卫宁健康 科技集团\u3000有限公司',
                        '卫宁健康科技集团\n有限公司', '卫宁健康科技集团有限责任公司'):
            self.assertEqual(normalize_supplier(variant), canonical, repr(variant))
        self.assertEqual(normalize_supplier('某某电子（杭州）有限公司'),
                         normalize_supplier('某某电子(杭州)有限公司'))
        self.assertEqual(normalize_supplier('某某电子（杭州）有限公司'),
                         normalize_supplier('某某电子（杭州）有限责任公司'))
        self.assertEqual(normalize_supplier('ABC Technology Co., Ltd.'),
                         normalize_supplier('abc technology co., ltd'))
        self.assertEqual(normalize_supplier(None), '')
        self.assertEqual(normalize_supplier(' \u3000 '), '')

    def test_distinct_entities_are_not_over_merged(self):
        self.assertNotEqual(normalize_supplier('华创电子股份有限公司'), normalize_supplier('华创电子有限公司'))
        self.assertNotEqual(normalize_supplier('某科技有限公司'), normalize_supplier('某科技有限公司杭州分公司'))
        self.assertNotEqual(normalize_supplier('甲电子（杭州）有限公司'), normalize_supplier('甲电子有限公司'))
        self.assertNotEqual(normalize_supplier('甲电子有限公司'), normalize_supplier('乙电子有限公司'))


class SupplierMergeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(self.temp.cleanup)
        self.store = AwardStore(Path(self.temp.name) / 'awards.db')

    def test_analyze_merges_normalized_variants_and_keeps_display_name(self):
        self.store.save_notice('n1', '浙江政府采购网', _parsed([
            ('卫宁健康科技集团有限公司', '100000'),
            ('卫宁健康科技集团有限责任公司', '50000'),
        ]))
        self.store.save_notice('n2', '浙江政府采购网', _parsed([
            ('卫宁健康科技集团有限公司', '300000'),
            ('卫宁健康科技集团有限公司 ', '200000'),
        ]))
        self.store.save_notice('n3', '浙江政府采购网', _parsed([('华创电子股份有限公司', '200000')]))

        stats = self.store.analyze(q='')
        self.assertEqual(stats['notice_count'], 3)
        self.assertEqual(stats['entry_count'], 5)
        self.assertEqual(stats['total_amount_cents'], 85_000_000)
        by_supplier = {s['supplier']: s for s in stats['top_suppliers']}
        merged = by_supplier['卫宁健康科技集团有限公司']
        self.assertEqual(merged['win_count'], 4)
        self.assertEqual(merged['notice_count'], 2)
        self.assertEqual(merged['amount_count'], 4)
        self.assertEqual(merged['total_amount_cents'], 65_000_000)
        self.assertEqual(merged['avg_amount_cents'], 16_250_000)
        self.assertEqual(merged['max_amount_cents'], 30_000_000)
        self.assertEqual(merged['min_amount_cents'], 5_000_000)
        self.assertEqual(merged['latest'], '2026-01-01 08:00')
        self.assertEqual(by_supplier['华创电子股份有限公司']['win_count'], 1)
        self.assertEqual(by_supplier['华创电子股份有限公司']['notice_count'], 1)
        self.assertEqual(len(stats['top_suppliers']), 2)

        # The normalized key is persisted on every entry, including the new variant.
        with self.store.connection() as db:
            norms = {row['supplier']: row['supplier_norm'] for row in db.execute(
                'SELECT supplier, supplier_norm FROM award_entries')}
        self.assertEqual(norms['卫宁健康科技集团有限责任公司'], '卫宁健康科技集团有限公司')
        self.assertEqual(norms['卫宁健康科技集团有限公司 '], '卫宁健康科技集团有限公司')

    def test_display_name_tie_prefers_first_seen(self):
        self.store.save_notice('n1', '浙江政府采购网', _parsed([
            ('乙电子有限公司', '10000'), ('乙电子有限公司 ', '10000'),
        ]))
        stats = self.store.analyze(q='')
        self.assertEqual(len(stats['top_suppliers']), 1)
        self.assertEqual(stats['top_suppliers'][0]['supplier'], '乙电子有限公司')
        self.assertEqual(stats['top_suppliers'][0]['win_count'], 2)
        self.assertEqual(stats['top_suppliers'][0]['notice_count'], 1)

    def test_search_supplier_matches_normalized_variants(self):
        self.store.save_notice('n1', '浙江政府采购网', _parsed([('卫宁健康科技集团有限公司', '100000')]))
        self.store.save_notice('n2', '浙江政府采购网', _parsed([('某某电子（杭州）有限公司', '200000')]))
        self.store.save_notice('n3', '浙江政府采购网', _parsed([('旧名称有限责任公司', '300000')]))

        def ids(result):
            return sorted(item['id'] for item in result['items'])

        self.assertEqual(ids(self.store.search(supplier='卫宁健康科技集团有限责任公司')), ['n1'])
        self.assertEqual(ids(self.store.search(supplier='卫宁健康 科技集团有限公司')), ['n1'])
        self.assertEqual(ids(self.store.search(supplier='卫宁健康科技集团')), ['n1'])
        self.assertEqual(ids(self.store.search(supplier='某某电子(杭州)有限责任公司')), ['n2'])
        self.assertEqual(self.store.search(supplier='不存在公司')['total'], 0)
        self.assertEqual(self.store.search(supplier='%')['total'], 0)

        # Simulate a pre-Wave2 row whose supplier_norm was produced by the old
        # normalization (no legal-suffix folding, brackets removed).
        with self.store.connection() as db:
            db.execute("UPDATE award_entries SET supplier_norm=? WHERE notice_id='n3'",
                       ('旧名称有限责任公司',))
        self.assertEqual(ids(self.store.search(supplier='旧名称有限责任公司')), ['n3'])
        self.assertEqual(ids(self.store.search(supplier='旧名称有限公司')), ['n3'])
        stats = self.store.analyze(q='旧名称')
        self.assertEqual(len(stats['top_suppliers']), 1)
        self.assertEqual(stats['top_suppliers'][0]['win_count'], 1)


class RawJsonPrivacyTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(self.temp.cleanup)
        self.store = AwardStore(Path(self.temp.name) / 'awards.db')
        self.raw_payload = {
            'list': {
                'articleId': 'abc==', 'title': '某医院智慧病房项目中标（成交）结果公告',
                'projectCode': 'ZJ-2026-001', 'projectName': '某医院智慧病房项目',
                'publishDate': 1767225600000, 'pathName': '中标（成交）结果公告',
                'purchaseName': '某市第一人民医院', 'author': '某招标代理有限公司',
                'contactPerson': '张三', 'phone': '13812345678', 'email': 'zhangsan@example.com',
            },
            'detail': {
                'articleId': 'abc==', 'projectCode': 'ZJ-2026-001', 'projectName': '某医院智慧病房项目',
                'content': ('<div>联系人：张三 联系电话：13812345678 0571-88886666 '
                            '邮箱：zhangsan@example.com 身份证号：330106199001011234</div>'),
                'contact': {'name': '张三', 'mobile': '13900001111', 'email': 'a@b.com',
                            'idCard': '330106199001011234'},
                'attachments': ['招标文件.pdf'],
            },
        }
        self.pii_values = ('13812345678', '13900001111', '0571-88886666', 'zhangsan@example.com',
                           'a@b.com', '330106199001011234', '张三')

    def _stored_raw(self, notice_id):
        with self.store.connection() as db:
            return db.execute('SELECT raw_json FROM award_notices WHERE id=?', (notice_id,)).fetchone()['raw_json']

    def test_save_notice_stores_only_minimized_whitelisted_metadata(self):
        self.store.save_notice('zj-abc', '浙江政府采购网', _parsed([('某公司', '100000')]),
                               json.dumps(self.raw_payload, ensure_ascii=False))
        stored_text = self._stored_raw('zj-abc')
        stored = json.loads(stored_text)
        self.assertIs(stored['minimized'], True)
        self.assertEqual(stored['articleId'], 'abc==')
        self.assertEqual(stored['projectCode'], 'ZJ-2026-001')
        self.assertEqual(stored['publishedAt'], '2026-01-01 08:00')
        self.assertEqual(stored['source'], '浙江政府采购网')
        self.assertLess(len(stored_text), 2000)
        for key in ('list', 'detail', 'content', 'contact', 'attachments', 'phone', 'email', 'author'):
            self.assertNotIn(key, stored)
        for value in self.pii_values + ('联系人', '联系电话', '身份证', '邮箱'):
            self.assertNotIn(value, stored_text)

    def test_pii_in_whitelisted_metadata_is_redacted_and_non_json_never_persisted(self):
        polluted_title = ('结果公告 联系人：张三 联系电话：13812345678 邮箱：zhangsan@example.com '
                          '身份证号：330106199001011234')
        self.store.save_notice('zj-pii', '浙江政府采购网', _parsed(
            [('某公司', '100000')], title=polluted_title), json.dumps({'detail': self.raw_payload['detail']},
                                                                      ensure_ascii=False))
        stored_text = self._stored_raw('zj-pii')
        stored = json.loads(stored_text)
        self.assertIn('结果公告', stored['title'])
        for value in self.pii_values + ('联系人', '联系电话', '身份证', '邮箱'):
            self.assertNotIn(value, stored_text)

        self.store.save_notice('zj-html', '浙江政府采购网', _parsed([('某公司', '100000')]),
                               '<div>联系人：张三 手机 13812345678 邮箱 zs@example.com</div>')
        html_stored = self._stored_raw('zj-html')
        self.assertEqual(json.loads(html_stored)['minimized'], True)
        for value in ('13812345678', 'zs@example.com', '张三', '联系人', '<div>'):
            self.assertNotIn(value, html_stored)

    def test_legacy_rows_remain_readable_without_exposing_raw_json(self):
        self.store.save_notice('zj-abc', '浙江政府采购网', _parsed([('某公司', '100000')]),
                               json.dumps(self.raw_payload, ensure_ascii=False))
        legacy_raw = json.dumps(self.raw_payload, ensure_ascii=False)
        # Simulate an old database row written before minimization existed.
        with self.store.connection() as db:
            db.execute("UPDATE award_notices SET raw_json=? WHERE id='zj-abc'", (legacy_raw,))
        found = self.store.search(q='智慧病房')
        self.assertEqual(found['total'], 1)
        self.assertNotIn('raw_json', found['items'][0])
        self.assertNotIn('content', found['items'][0])
        stats = self.store.analyze(q='智慧病房')
        self.assertEqual(stats['notice_count'], 1)
        self.assertEqual(stats['entry_count'], 1)
        self.assertEqual(stats['total_amount_cents'], 10_000_000)
        # Old rows are intentionally left in place (no migration on read).
        self.assertEqual(self._stored_raw('zj-abc'), legacy_raw)


if __name__ == '__main__':
    unittest.main()
