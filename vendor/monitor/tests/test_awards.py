"""Award result parsing, storage, analysis and API tests (offline fixtures)."""
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from apps.workbench.bidmonitor_workbench.awards import (
    AwardStore, _extract_amount, is_award_result, parse_zcy_detail,
)
from apps.workbench.bidmonitor_workbench.api import create_app


DETAIL_HTML = '''<div>一、项目编号：ZJ-2026-001</div><div>二、项目名称：某医院智慧病房项目</div>
<h3>三、中标（成交）信息</h3>
<table><tr><th>序号</th><th>中标（成交）金额(元)</th><th>中标供应商名称</th><th>评审总得分</th></tr>
<tr><td>1</td><td>投标报价：1658000（元）</td><td>卫宁健康科技集团股份有限公司</td><td>95.0</td></tr>
<tr><td>2</td><td>总价：332200（元）</td><td>华创电子股份有限公司</td><td>91.6</td></tr></table>
<table><tr><th>序号</th><th>标的名称</th><th>数量</th><th>单价(元)</th></tr><tr><td>1</td><td>智慧病房</td><td>1批</td><td>1658000</td></tr></table>
<h3>九、联系方式</h3><div>1.采购人信息</div><div>名&nbsp;&nbsp;称：某市第一人民医院</div>
<div>2.采购代理机构信息</div><div>名&nbsp;&nbsp;称：某招标代理有限公司</div>'''


class AmountTests(unittest.TestCase):
    def test_simple_total_and_composite_amounts(self):
        cents, kind, parts = _extract_amount('总价：448000（元）')
        self.assertEqual((cents, kind), (44800000, 'total_price'))
        self.assertEqual(len(parts), 1)
        cents, kind, parts = _extract_amount('管理服务费：1662500（元），护理员劳动用工费用：35950000（元）')
        self.assertEqual(kind, 'composite_total')
        self.assertEqual(cents, (1662500 + 35950000) * 100)
        self.assertEqual([p['label'] for p in parts], ['管理服务费', '护理员劳动用工费用'])

    def test_rates_are_not_treated_as_total_price(self):
        cents, kind, parts = _extract_amount('投标报价（下浮率）：20.00%')
        self.assertIsNone(cents)
        self.assertEqual(kind, 'rate')
        self.assertEqual(parts, [])


class ParserTests(unittest.TestCase):
    def test_zcy_detail_extracts_suppliers_amounts_and_contacts(self):
        detail = {'articleId': 'abc==', 'title': '某医院智慧病房项目中标(成交)结果公告',
                  'projectCode': 'ZJ-2026-001', 'projectName': '某医院智慧病房项目',
                  'publishDate': 1767225600000, 'content': DETAIL_HTML}
        parsed = parse_zcy_detail(detail, {'articleId': 'abc==', 'pathName': '中标（成交）结果公告',
                                           'purchaseName': '某市第一人民医院', 'author': '某招标代理有限公司'})
        self.assertEqual(parsed['project_code'], 'ZJ-2026-001')
        self.assertEqual(parsed['purchaser'], '某市第一人民医院')
        self.assertEqual(parsed['agency'], '某招标代理有限公司')
        self.assertEqual(parsed['published_at'], '2026-01-01 08:00')
        self.assertEqual([e['supplier'] for e in parsed['entries']],
                         ['卫宁健康科技集团股份有限公司', '华创电子股份有限公司'])
        self.assertEqual(parsed['entries'][0]['amount_value_cents'], 165800000)
        self.assertEqual(parsed['entries'][0]['score'], '95.0')
        self.assertEqual(parsed['entries'][1]['lot_name'], '2')

    def test_notice_without_award_table_is_not_invented(self):
        parsed = parse_zcy_detail({'title': '某结果公告', 'content': '<div>一、项目编号：X-1</div><div>四、主要标的信息：无</div>'},
                                  {'pathName': '结果公告'})
        self.assertEqual(parsed['entries'], [])

    def test_scoring_table_is_not_mistaken_for_award_table(self):
        html = ('<table><tr><th>供应商名称</th><th>报价得分</th></tr>'
                '<tr><td>某供应商</td><td>23.08</td></tr></table>')
        parsed = parse_zcy_detail({'title': '某结果公告', 'content': html}, {})
        self.assertEqual(parsed['entries'], [])

    def test_amount_with_only_header_currency_is_normalized(self):
        html = ('<table><tr><th>中标（成交）金额(元)</th><th>中标供应商名称</th></tr>'
                '<tr><td>1570000 .00</td><td>某消防公司</td></tr></table>')
        parsed = parse_zcy_detail({'title': '某结果公告', 'content': html}, {})
        self.assertEqual(parsed['entries'][0]['amount_value_cents'], 157000000)

    def test_candidate_and_correction_notices_are_not_results(self):
        self.assertTrue(is_award_result({'title': '某项目中标(成交)结果公告'}))
        self.assertFalse(is_award_result({'title': '某项目中标候选人公示'}))
        self.assertFalse(is_award_result({'title': '某项目结果公告更正公告'}))


class StoreAndApiTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(self.temp.cleanup)
        self.db = Path(self.temp.name) / 'awards.db'
        self.store = AwardStore(self.db)
        parsed = parse_zcy_detail({'articleId': 'abc==', 'title': '某医院智慧病房项目中标公告',
                                   'projectCode': 'ZJ-2026-001', 'publishDate': 1767225600000,
                                   'content': DETAIL_HTML}, {'pathName': '中标（成交）结果公告',
                                                             'purchaseName': '某市第一人民医院', 'author': '某招标代理有限公司'})
        self.store.save_notice('zj-abc', '浙江政府采购网', parsed, '{}')
        self.parsed = parsed

    def test_search_and_analyze(self):
        result = self.store.search(q='智慧病房')
        self.assertEqual(result['total'], 1)
        self.assertEqual(result['items'][0]['project_code'], 'ZJ-2026-001')
        self.assertEqual(len(result['items'][0]['entries']), 2)
        stats = self.store.analyze(q='智慧病房')
        self.assertEqual(stats['notice_count'], 1)
        self.assertEqual(stats['entry_count'], 2)
        self.assertEqual(stats['total_amount_cents'], 165800000 + 33220000)
        by_supplier = {s['supplier']: s for s in stats['top_suppliers']}
        self.assertEqual(by_supplier['卫宁健康科技集团股份有限公司']['notice_count'], 1)
        self.assertEqual(self.store.analyze(q='不存在的词')['notice_count'], 0)

    def test_api_endpoints_read_awards_db(self):
        old = os.environ.get('BIDMONITOR_AWARDS_DB')
        os.environ['BIDMONITOR_AWARDS_DB'] = str(self.db)
        self.addCleanup(lambda: os.environ.__setitem__('BIDMONITOR_AWARDS_DB', old) if old is not None
                        else os.environ.pop('BIDMONITOR_AWARDS_DB', None))
        app = create_app(Path(self.temp.name) / 'bids.db', security=False)
        with TestClient(app) as client:
            response = client.get('/api/awards/search', params={'q': '智慧病房'})
            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(response.json()['total'], 1)
            stats = client.get('/api/awards/analyze', params={'q': '智慧病房'})
            self.assertEqual(stats.status_code, 200)
            self.assertEqual(stats.json()['entry_count'], 2)
            bad = client.get('/api/awards/search', params={'date_from': '2026-12-31', 'date_to': '2026-01-01'})
            self.assertEqual(bad.status_code, 400)


if __name__ == '__main__':
    unittest.main()
