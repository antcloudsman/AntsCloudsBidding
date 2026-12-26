"""Offline fixtures for the two Guizhou detail-page shapes (Wave2 P2-8)."""
import unittest
from unittest import mock

from apps.workbench.bidmonitor_workbench.collectors import detail as detail_module
from apps.workbench.bidmonitor_workbench.collectors.detail import extract_detail, fetch_detail

GGZY_URL = 'https://ggzy.guizhou.gov.cn/tradeInfo/detailHtml?metaId=1296364516916989952'
GGZY_HTML = '''<!DOCTYPE html><html><head><title>贵州省黔南州某生态修复项目中标公示</title></head><body>
<div class="header"><a href="/">首页</a><a href="/tradeInfo/list">交易信息</a><a href="/jyxx">交易大厅</a></div>
<div class="title"><h3 id="title">贵州省黔南州某生态修复项目（二期）中标公示</h3></div>
<div class="tools"><span class="wzly">来源：<span class="ly" id="ly">黔南州公共资源交易中心</span></span>
发布日期：<span class="fbrq">2026-12-25</span></div>
<div class="steps"><div class="view_con" id="Zoom">
<html><head><meta http-equiv="Content-Type" content="text/html; charset=utf-8"/></head><body>
<div style="text-align:center"><strong>贵州省黔南州某生态修复项目（二期）中标结果公告</strong></div>
<p>根据法律、法规、规章和招标文件的规定，某县林业局的贵州省黔南州某生态修复项目（二期）（E52270020260004SP001001）于2026年12月16日09时30分在某公共资源交易中心开标。</p>
<table><tr><td>中标人：贵州某某生态工程有限公司</td><td>中标价：12345678.00元</td></tr>
<tr><td>项目负责人：张三</td><td>工期：365日历天</td></tr></table>
<p>公示期自2026年12月25日至2026年12月29日。投标人或者其他利害关系人对评标结果有异议的，应当在中标候选人公示期间提出。</p>
<p><a href="/material/siteFile/2026/12/招标文件.pdf">招标文件.pdf</a></p>
</body></html>
</div></div>
<div class="attach"><a href="/tradeInfo/downloadFile?fileId=9988">附件：中标结果公告.pdf</a></div>
<div class="footer"><a href="/about">版权所有</a><a href="/contact">主办单位：贵州省公共资源交易中心</a></div>
</body></html>'''

GGZY_SHELL = '''<html><body><div class="header"><a href="/">首页</a></div>
<div class="title"><h3 id="title">贵州省某项目中标公示</h3></div>
<div class="steps"><div class="view_con" id="Zoom">正在加载...</div></div></body></html>'''

CCGP_HOST_URL = 'http://www.ccgp-guizhou.gov.cn/portal/detail?articleId=ART123456'
CCGP_CONTENT = '''<div class="detail-content">
<p>一、项目编号：GZ-2026-001</p>
<p>二、项目名称：某市人民医院医疗设备采购项目</p>
<p>采购人：某市人民医院</p>
<p>代理机构：贵州某某招标有限公司</p>
<p>三、中标（成交）信息：中标供应商为贵州某某医疗科技有限公司，中标金额为1,280,000.00元，评审得分98.50分。</p>
<p>四、主要标的信息：数字化医用X射线摄影系统一套，规格型号详见附件，交货期30日历天，质保期三年。</p>
<p>五、评审专家名单：王五、赵六、钱七。</p>
<p>六、公告期限：自本公告发布之日起1个工作日。</p>
<p>七、附件：<a href="/portal/detail/download?fileId=abcd1234">采购文件</a>
<a href="http://www.ccgp-guizhou.gov.cn/material/siteFile/2026/采购清单.docx">采购清单.docx</a></p>
</div>'''


class GuizhouTradeDetailTests(unittest.TestCase):
    def test_trade_detail_extracts_body_metadata_and_attachments(self):
        result = extract_detail(GGZY_HTML, GGZY_URL)
        self.assertIn('中标人：贵州某某生态工程有限公司', result['content'])
        self.assertIn('E52270020260004SP001001', result['content'])
        self.assertNotIn('交易大厅', result['content'])
        self.assertNotIn('版权所有', result['content'])
        self.assertEqual(result['title'], '贵州省黔南州某生态修复项目（二期）中标公示')
        self.assertEqual(result['published_at'], '2026-12-25')
        urls = {item['url'] for item in result['attachments']}
        self.assertTrue(any(url.endswith('/material/siteFile/2026/12/招标文件.pdf') for url in urls))
        self.assertIn('https://ggzy.guizhou.gov.cn/tradeInfo/downloadFile?fileId=9988', urls)
        names = {item['name'] for item in result['attachments']}
        self.assertIn('附件：中标结果公告.pdf', names)

    def test_trade_detail_loading_shell_is_rejected_not_treated_as_body(self):
        for html in (GGZY_SHELL, '<html><body><div class="nav"><a href="/">首页</a></div></body></html>'):
            with self.subTest(html=html[:40]):
                with self.assertRaises(ValueError) as caught:
                    extract_detail(html, GGZY_URL)
                self.assertIn('贵州交易公告正文', str(caught.exception))

    def test_fetch_detail_routes_trade_detail_html_through_extractor(self):
        with mock.patch.object(detail_module, 'fetch_page', return_value=(GGZY_HTML, GGZY_URL)) as fetch:
            result = fetch_detail(GGZY_URL)
        fetch.assert_called_once_with(GGZY_URL)
        self.assertIn('贵州某某生态工程有限公司', result['content'])
        self.assertEqual(result['published_at'], '2026-12-25')


class GuizhouProcurementDetailTests(unittest.TestCase):
    def test_portal_detail_content_fragment_extracts_fields_and_attachments(self):
        result = extract_detail('<article>' + CCGP_CONTENT + '</article>', CCGP_HOST_URL)
        self.assertIn('GZ-2026-001', result['content'])
        self.assertIn('贵州某某医疗科技有限公司', result['content'])
        self.assertEqual(result['project_no'], 'GZ-2026-001')
        self.assertEqual(result['purchaser'], '某市人民医院')
        self.assertEqual(result['agency'], '贵州某某招标有限公司')
        urls = {item['url'] for item in result['attachments']}
        self.assertIn('http://www.ccgp-guizhou.gov.cn/material/siteFile/2026/采购清单.docx', urls)
        self.assertIn('http://www.ccgp-guizhou.gov.cn/portal/detail/download?fileId=abcd1234', urls)

    def test_fetch_detail_handles_direct_portal_detail_url_via_public_json(self):
        response = {
            'success': True,
            'result': {'data': {
                'content': CCGP_CONTENT,
                'title': '某市人民医院医疗设备采购项目中标（成交）结果公告',
                'publishDate': '2026-12-25 09:30:00',
                'projectCode': 'GZ-2026-001',
            }},
        }
        with mock.patch('apps.workbench.bidmonitor_workbench.collectors.feeds.public_json',
                        return_value=response) as public_json:
            result = fetch_detail(CCGP_HOST_URL)
        public_json.assert_called_once_with('http://www.ccgp-guizhou.gov.cn/portal/detail?articleId=ART123456')
        self.assertEqual(result['title'], '某市人民医院医疗设备采购项目中标（成交）结果公告')
        self.assertEqual(result['published_at'], '2026-12-25')
        self.assertEqual(result['project_no'], 'GZ-2026-001')
        self.assertIn('贵州某某医疗科技有限公司', result['content'])
        self.assertTrue(any('fileId=abcd1234' in item['url'] for item in result['attachments']))

    def test_fetch_detail_rejects_unavailable_portal_detail_payload(self):
        with mock.patch('apps.workbench.bidmonitor_workbench.collectors.feeds.public_json',
                        return_value={'success': True, 'result': {'data': None}}):
            with self.assertRaises(ValueError) as caught:
                fetch_detail(CCGP_HOST_URL)
        self.assertIn('省站正文未公开或需要验证', str(caught.exception))


if __name__ == '__main__':
    unittest.main()
