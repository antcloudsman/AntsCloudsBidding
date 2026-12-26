"""Offline contract tests for the Guizhou award-result source."""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from apps.workbench.bidmonitor_workbench import awards
from apps.workbench.bidmonitor_workbench.awards import (
    AwardFetcher, AwardRateLimitError, AwardStore, collect_awards, parse_zcy_detail,
)


class FakeResponse:
    def __init__(self, status=200, payload=None, headers=None):
        self.status_code = status
        self._payload = payload if payload is not None else {}
        self.headers = headers or {}

    def raise_for_status(self):
        if self.status_code >= 400:
            raise RuntimeError(f'HTTP {self.status_code}')

    def json(self):
        return self._payload


class FakeSession:
    def __init__(self, responses):
        self.responses = list(responses)
        self.calls = []
        self.closed = False

    def _next(self, method, url, **kwargs):
        self.calls.append((method, url, kwargs))
        return self.responses.pop(0)

    def get(self, url, **kwargs):
        return self._next('GET', url, **kwargs)

    def request(self, method, url, **kwargs):
        return self._next(method, url, **kwargs)

    def close(self):
        self.closed = True


ITEM = {'articleId': 'a/b+c==', 'title': '贵阳市某项目 中标(成交)结果公告',
        'pathName': '中标(成交)结果公告', 'publishDate': 1798197248000,
        'purchaseName': '贵阳市某采购人', 'projectCode': 'GZ-2026-001'}
HTML = '''<table><tr><td>序号</td><td>中标（成交）金额</td><td>中标供应商名称</td><td>中标供应商地址</td></tr>
<tr><td>1</td><td>报价: 591320.00元</td><td>贵州数安达信息安全技术有限公司</td><td>贵阳市</td></tr>
<tr><td>2</td><td>报价: 6311500.00元</td><td>贵州大数据产业集团有限公司</td><td>贵阳市</td></tr></table>'''


class GuizhouAwardTests(unittest.TestCase):
    def test_detail_parser_reads_guizhou_result_table(self):
        parsed = parse_zcy_detail({'title': ITEM['title'], 'content': HTML, 'projectCode': 'GZ-2026-001'},
                                  ITEM, source='guizhou')
        self.assertEqual([e['supplier'] for e in parsed['entries']],
                         ['贵州数安达信息安全技术有限公司', '贵州大数据产业集团有限公司'])
        self.assertEqual(parsed['entries'][0]['amount_value_cents'], 59132000)
        self.assertEqual(parsed['entries'][1]['amount_value_cents'], 631150000)
        self.assertEqual(parsed['purchaser'], '贵阳市某采购人')
        self.assertEqual(
            parsed['url'],
            'http://www.ccgp-guizhou.gov.cn/portal/detail?articleId=a%2Fb%2Bc%3D%3D')
        zj = parse_zcy_detail({'title': ITEM['title'], 'content': HTML, 'articleId': 'zj-1'}, {})
        self.assertEqual(zj['url'], 'https://zfcg.czt.zj.gov.cn/site/detail?articleId=zj-1')

    def test_fetcher_warms_once_and_reuses_cookie_session(self):
        session = FakeSession([
            FakeResponse(200, {}),
            FakeResponse(200, {'success': True, 'result': {'data': {'total': 1, 'data': [ITEM]}}}),
            FakeResponse(200, {'success': True, 'result': {'data': {'title': ITEM['title'], 'content': HTML}}}),
        ])
        created = []
        def factory():
            created.append(session)
            return session
        with patch.object(awards, 'public_url', lambda url: None), \
                patch.object(awards.transport, 'acquire_host', lambda host: None), \
                patch.object(awards.transport, 'record_host_cooldown', lambda host, seconds: None), \
                patch.object(awards.time, 'sleep', lambda seconds: None):
            fetcher = AwardFetcher(session_factory=factory)
            data = fetcher.category('guizhou', category='result', page=1, page_size=10)
            self.assertEqual(data['data'][0]['articleId'], ITEM['articleId'])
            detail = fetcher.detail('guizhou', ITEM['articleId'])
            self.assertIn('中标供应商名称', detail['content'])
        self.assertEqual(len(created), 1)
        self.assertEqual([c[0] for c in session.calls], ['GET', 'POST', 'GET'])
        self.assertEqual(session.calls[0][1], awards.GUIZHOU_BASE)
        self.assertIn('Referer', session.calls[1][2]['headers'])
        self.assertEqual(session.calls[1][2]['headers']['Origin'], 'http://www.ccgp-guizhou.gov.cn')

    def test_captcha_response_is_cooldown_and_forces_rewarm(self):
        session = FakeSession([
            FakeResponse(200, {}),
            FakeResponse(200, {'success': False, 'result': 'sp', 'code': 'NEED_CAPTCHA', 'error': 'captcha.ticket.error'}),
        ])
        recorded = []
        with patch.object(awards, 'public_url', lambda url: None), \
                patch.object(awards.transport, 'acquire_host', lambda host: None), \
                patch.object(awards.transport, 'record_host_cooldown', lambda host, seconds: recorded.append((host, seconds))), \
                patch.object(awards.time, 'sleep', lambda seconds: None):
            fetcher = AwardFetcher(session_factory=lambda: session)
            with self.assertRaises(AwardRateLimitError) as ctx:
                fetcher.category('guizhou', category='result', page=1, page_size=10)
        self.assertEqual(ctx.exception.status_code, 429)
        self.assertTrue(session.closed)
        self.assertIsNone(fetcher._guizhou_session)
        self.assertEqual(recorded[0][0], 'www.ccgp-guizhou.gov.cn')
        self.assertGreaterEqual(recorded[0][1], 300)

    def test_collect_guizhou_saves_gz_notice_with_entries_and_is_idempotent(self):
        class FakeFetcher:
            def __init__(self):
                self.pages = []
            def category(self, source, *, category, page, page_size, keyword='', start='', end='', purchaser=''):
                self.pages.append((source, category, page))
                if page == 1:
                    return {'total': 1, 'data': [ITEM]}
                return {'total': 1, 'data': []}
            def detail(self, source, article_id):
                return {'title': ITEM['title'], 'content': HTML, 'projectCode': 'GZ-2026-001',
                        'purchaseName': '贵阳市某采购人', 'publishDate': ITEM['publishDate']}
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            store = AwardStore(Path(folder) / 'awards.db')
            fetcher = FakeFetcher()
            report = collect_awards(store, fetcher=fetcher, source='guizhou', categories=('result',),
                                    start='2026-12-01', end='2026-12-31', max_pages=1, page_size=10)
            self.assertEqual((report['saved'], report['entries'], report['errors']), (1, 2, []))
            self.assertTrue(all(n['id'].startswith('gz-') for n in report['notices']))
            found = store.search(supplier='贵州数安达')
            self.assertEqual(found['total'], 1)
            self.assertEqual(found['items'][0]['source'], '贵州政府采购网')
            self.assertEqual(found['items'][0]['entries'][0]['amount_value_cents'], 59132000)
            with store.connection() as db:
                row = db.execute("SELECT url FROM award_notices WHERE id LIKE 'gz-%'").fetchone()
            self.assertTrue(row['url'].startswith(
                'http://www.ccgp-guizhou.gov.cn/portal/detail?articleId='))
            second = collect_awards(store, fetcher=FakeFetcher(), source='guizhou', categories=('result',),
                                    start='2026-12-01', end='2026-12-31', max_pages=1, page_size=10)
            self.assertEqual(second['saved'], 0)
            self.assertGreaterEqual(second['skipped'], 1)

    def test_stored_content_redacts_pii_and_legacy_repair(self):
        pii_html = ('<div>联系人：张三 联系电话：13812345678 座机：0851-88886666 '
                    '邮箱：zhangsan@example.com 身份证号：330106199001011234</div>' + HTML)
        class FakeFetcher:
            def category(self, source, **kwargs):
                return {'total': 1, 'data': [ITEM]}
            def detail(self, source, article_id):
                return {'title': ITEM['title'], 'content': pii_html, 'projectCode': 'GZ-2026-001'}
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            store = AwardStore(Path(folder) / 'awards.db')
            collect_awards(store, fetcher=FakeFetcher(), source='guizhou', categories=('result',),
                           start='2026-12-01', end='2026-12-31', max_pages=1, page_size=10)
            with store.connection() as db:
                row = db.execute("SELECT id,content,url FROM award_notices").fetchone()
            for value in ('13812345678', '0851-88886666', 'zhangsan@example.com', '330106199001011234'):
                self.assertNotIn(value, row['content'])
            self.assertIn('贵州数安达信息安全技术有限公司', row['content'])
            # Simulate a legacy row with the wrong Zhejiang URL and raw PII content.
            with store.connection() as db:
                db.execute('UPDATE award_notices SET url=?, content=? WHERE id=?',
                           ('https://zfcg.czt.zj.gov.cn/site/detail?articleId=a%2Fb%2Bc%3D%3D',
                            pii_html, row['id']))
            result = store.repair_legacy_notices()
            self.assertEqual((result['url_fixed'], result['content_sanitized']), (1, 1))
            with store.connection() as db:
                repaired = db.execute('SELECT content,url FROM award_notices WHERE id=?', (row['id'],)).fetchone()
            self.assertIn('/portal/detail?articleId=', repaired['url'])
            self.assertNotIn('13812345678', repaired['content'])

    def test_warmup_429_closes_session_with_short_cooldown_and_403_long(self):
        for status, expected in ((429, 60), (403, 300)):
            session = FakeSession([FakeResponse(status)])
            recorded = []
            with patch.object(awards, 'public_url', lambda url: None), \
                    patch.object(awards.transport, 'acquire_host', lambda host: None), \
                    patch.object(awards.transport, 'record_host_cooldown',
                                 lambda host, seconds: recorded.append(seconds)):
                fetcher = AwardFetcher(session_factory=lambda s=session: s)
                with self.assertRaises(AwardRateLimitError) as ctx:
                    fetcher.category('guizhou', category='result', page=1, page_size=10)
            self.assertEqual(ctx.exception.status_code, status)
            self.assertTrue(session.closed)
            self.assertIsNone(fetcher._guizhou_session)
            self.assertEqual(recorded, [expected])

    def test_non_rate_limit_detail_failure_keeps_cursor_for_retry(self):
        items = [ITEM, dict(ITEM, articleId='gz-2')]
        class FakeFetcher:
            def __init__(self):
                self.fail = True
                self.pages = []
                self.details = []
            def category(self, source, *, category, page, page_size, **kwargs):
                self.pages.append(page)
                return {'total': 2, 'data': items if page == 1 else []}
            def detail(self, source, article_id):
                self.details.append(article_id)
                if article_id == 'gz-2' and self.fail:
                    raise RuntimeError('detail timeout')
                return {'title': ITEM['title'], 'content': HTML, 'projectCode': 'GZ-2026-001'}
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
            store = AwardStore(Path(folder) / 'awards.db')
            fetcher = FakeFetcher()
            first = collect_awards(store, fetcher=fetcher, source='guizhou', categories=('result',),
                                   start='2026-12-01', end='2026-12-31', max_pages=1, page_size=2)
            self.assertFalse(first['aborted'])
            self.assertEqual(len(first['errors']), 1)
            scope = awards._collect_scope('guizhou', 'result', '', '', 2, '2026-12-01', '2026-12-31')
            state = store.get_collect_state(scope)
            self.assertFalse(state['exhausted'])
            self.assertEqual(state['next_page'], 1)
            self.assertIn('gz-2', state['failed_items'])
            fetcher.fail = False
            second = collect_awards(store, fetcher=fetcher, source='guizhou', categories=('result',),
                                    start='2026-12-01', end='2026-12-31', max_pages=1, page_size=2)
            self.assertEqual(second['saved'], 1)
            self.assertEqual(store.search(limit=10)['total'], 2)
            self.assertNotIn('failed_items', store.get_collect_state(scope))


if __name__ == '__main__':
    unittest.main()
