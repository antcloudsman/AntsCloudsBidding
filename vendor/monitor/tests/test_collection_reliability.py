import json
import threading
import unittest
from datetime import datetime, timedelta, timezone

from apps.workbench.bidmonitor_workbench.collectors.provincial import collect_public_search
from apps.workbench.bidmonitor_workbench.collectors.provincial_more import collect_window


TODAY = datetime.now(timezone(timedelta(hours=8))).date()
YESTERDAY = (TODAY - timedelta(days=1)).isoformat()
START = (TODAY - timedelta(days=7)).isoformat()


def _row(name):
    return {'url': f'https://example.gov.cn/verify/{name}', 'published_at': YESTERDAY,
            'title': f'公开招标采购公告{name}'}


class CollectWindowTests(unittest.TestCase):
    def _source(self, page, signature=None):
        return {'name': '测试来源', 'checkpoint': {'window': {
            'start': START, 'end': YESTERDAY, 'page': page, 'done': False, 'signature': signature}}}

    def test_first_round_duplicate_page_is_warned_and_cursor_is_not_advanced(self):
        calls = []

        def read(number, bounds):
            calls.append((number, bool(bounds)))
            return [_row('same')], 50, 10

        result = collect_window(self._source(2), threading.Event(), 1, read)
        self.assertEqual(calls, [(1, False), (2, True)])
        self.assertTrue(result['warnings'])
        self.assertIn('重复', result['warnings'][0])
        window = result['checkpoint']['window']
        self.assertEqual((window['page'], window['signature']), (2, None))
        self.assertEqual([row['url'] for row in result['rows']], ['https://example.gov.cn/verify/same'])

    def test_window_page_matching_stored_bounds_signature_is_not_advanced(self):
        stored = 'https://example.gov.cn/verify/b'

        def read(number, bounds):
            if bounds is None:
                return [_row('a')], 50, 10
            return [_row('b')], 50, 10

        result = collect_window(self._source(2, stored), threading.Event(), 1, read)
        self.assertTrue(any('重复' in warning for warning in result['warnings']))
        window = result['checkpoint']['window']
        self.assertEqual((window['page'], window['signature']), (2, stored))
        self.assertEqual([row['url'] for row in result['rows']], ['https://example.gov.cn/verify/a'])

    def test_normal_pagination_advances_without_false_duplicate_warning(self):
        calls = []
        pages = {1: 'p1', 2: 'p2', 4: 'p4', 5: 'p5'}

        def read(number, bounds):
            calls.append((number, bool(bounds)))
            return [_row(pages[number])], 100, 10

        result = collect_window(self._source(4, 'https://example.gov.cn/verify/p3'),
                                threading.Event(), 2, read)
        self.assertEqual(result['warnings'], [])
        window = result['checkpoint']['window']
        self.assertEqual(window['page'], 6)
        self.assertEqual(window['signature'], 'https://example.gov.cn/verify/p5')
        self.assertEqual(calls, [(1, False), (2, False), (4, True), (5, True)])
        self.assertEqual(len(result['rows']), 4)


class PublicSearchCapTests(unittest.TestCase):
    base = 'https://ggzyjy.qinghai.gov.cn/'

    def _record(self, page):
        identity = f'{page:08x}-0000-0000-0000-000000000000'
        return {'id': identity + '_x', 'categorynum': '001001001', 'title': f'设备采购公告第{page}页',
                'showdate': '2026-12-20'}

    def _source(self, progress):
        return {'name': '青海省公共资源交易服务平台', 'province': '青海', 'route_key': 'trade-63',
                'url': self.base, 'checkpoint': {'public_search': progress}}

    def test_page_49_cap_sets_done_and_capped_without_resetting_cursor(self):
        jsons, htmls = [], []

        def json_fetch(url, **kwargs):
            page = json.loads(kwargs['data'])['pn'] // 10 + 1
            jsons.append(page)
            return {'result': {'records': [self._record(page)], 'totalcount': 1000}}

        def html_fetch(url):
            htmls.append(url)
            return '<html><body></body></html>', url

        source = self._source({'page': 49})
        first = collect_public_search(source, threading.Event(), 1, html_fetch, json_fetch)
        progress = first['checkpoint']['public_search']
        self.assertEqual(jsons, [1, 48, 49])
        self.assertTrue(all(page <= 49 for page in jsons))
        self.assertEqual((progress['page'], progress['done'], progress['capped'], progress['cap_reason']),
                         (50, True, True, '公开检索仅前49页'))
        self.assertTrue(first['capped'])
        self.assertEqual(first['coverage'], 'capped')
        self.assertIn('49', first['message'])
        self.assertEqual(len(htmls), 1)

        jsons.clear()
        htmls.clear()
        second = collect_public_search(source | {'checkpoint': first['checkpoint']},
                                       threading.Event(), 1, html_fetch, json_fetch)
        self.assertEqual((jsons, htmls), ([], []))
        self.assertEqual(second['checkpoint']['public_search'], progress)
        self.assertEqual(second['rows'], [])
        self.assertTrue(second['empty_ok'])
        self.assertTrue(second['capped'])
        self.assertIn('49', second['message'])

    def test_legacy_cursor_beyond_49_marks_capped_without_deep_requests(self):
        jsons = []

        def json_fetch(url, **kwargs):
            page = json.loads(kwargs['data'])['pn'] // 10 + 1
            jsons.append(page)
            return {'result': {'records': [self._record(page)], 'totalcount': 1000}}

        result = collect_public_search(self._source({'page': 55}), threading.Event(), 1,
                                       lambda url: ('<html></html>', url), json_fetch)
        self.assertEqual(jsons, [1])
        progress = result['checkpoint']['public_search']
        self.assertEqual((progress['page'], progress['done'], progress['capped']), (55, True, True))
        self.assertTrue(result['capped'])
        self.assertEqual(result['coverage'], 'capped')


if __name__ == '__main__':
    unittest.main()
