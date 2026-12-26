"""Wave 1: dirty-row tolerance for the Guizhou trade collector (no network)."""
import copy
import threading
import unittest
from datetime import datetime, timedelta, timezone

from apps.workbench.bidmonitor_workbench.collectors.feeds import FeedUnavailable
from apps.workbench.bidmonitor_workbench.collectors.provincial import collect_guizhou

CHANNELS = ('5904475', '5904543', '5904476', '5904477', '5904479')
CHINA_TZ = timezone(timedelta(hours=8))


def _day(offset=-1):
    return (datetime.now(CHINA_TZ).date() + timedelta(days=offset)).isoformat()


def _record(meta='1001', *, title='贵州省某单位设备采购公告', day=None, channel=CHANNELS[0], url=None, **overrides):
    record = {
        'apiUrl': url or f'https://ggzy.guizhou.gov.cn/tradeInfo/detailHtml?metaId={meta}',
        'docTitle': title,
        'docRelTime': (day if day is not None else _day()) + ' 10:00:00',
        'channelId': channel,
        'tenderProjectCode': 'GZ-' + meta,
    }
    record.update(overrides)
    return record


def _source(checkpoint=None):
    return {
        'id': 'direct-trade-52', 'name': '贵州公共资源交易', 'province': '贵州',
        'adapter': 'province_guizhou', 'url': 'https://ggzy.guizhou.gov.cn/',
        'checkpoint': copy.deepcopy(checkpoint or {}),
    }


def _collect(handler, pages=1, checkpoint=None):
    calls = []

    def fake_json_fetch(url, json_data=None):
        params = dict(json_data or {})
        calls.append((url, params))
        return handler(params)

    result = collect_guizhou(_source(checkpoint), threading.Event(), pages, fake_json_fetch)
    return result, calls


class GuizhouDirtyRowTests(unittest.TestCase):
    def test_valid_url_variants_and_numeric_channel_are_accepted(self):
        day = _day()
        numeric_ms = int(datetime.fromisoformat(day + 'T04:00:00+08:00').timestamp() * 1000)
        records = [
            _record('1001', url='https://ggzy.guizhou.gov.cn/tradeInfo/detailHtml?metaId=1001&from=search&utm=abc'),
            _record('1002', url='/tradeInfo/detailHtml?metaId=1002&source=list'),
            _record('1003', url='tradeInfo/detailHtml?metaId=1003'),
            _record('1004', docRelTime=numeric_ms),
            _record('1005', channel=int(CHANNELS[0])),
            _record('1006', url='https://ggzy.guizhou.gov.cn/tradeInfo/detailHtml?from=home&metaId=1006'),
        ]

        def handler(params):
            if params['channelId'] == CHANNELS[0]:
                return {'list': records, 'total': len(records)}
            return {'list': [], 'total': 0}

        result, calls = _collect(handler)
        rows = {row['url']: row for row in result['rows']}
        self.assertEqual(set(rows), {
            'https://ggzy.guizhou.gov.cn/tradeInfo/detailHtml?metaId=1001&from=search&utm=abc',
            'https://ggzy.guizhou.gov.cn/tradeInfo/detailHtml?metaId=1002&source=list',
            'https://ggzy.guizhou.gov.cn/tradeInfo/detailHtml?metaId=1003',
            'https://ggzy.guizhou.gov.cn/tradeInfo/detailHtml?metaId=1004',
            'https://ggzy.guizhou.gov.cn/tradeInfo/detailHtml?metaId=1005',
            'https://ggzy.guizhou.gov.cn/tradeInfo/detailHtml?from=home&metaId=1006',
        })
        self.assertTrue(rows['https://ggzy.guizhou.gov.cn/tradeInfo/detailHtml?metaId=1004']['published_at'].startswith(day))
        self.assertEqual(result['warnings'], [])
        self.assertTrue(calls)
        self.assertTrue(all(url == 'https://ggzy.guizhou.gov.cn/tradeInfo/es/list' for url, _ in calls))

    def test_dirty_rows_are_skipped_individually_with_warnings(self):
        good = [_record(str(3001 + index)) for index in range(14)]
        dirty = [
            _record('4001', title=None),
            _record('4002', title=' \t '),
            _record('4003', docRelTime=''),
            _record('4004', docRelTime='未知日期'),
            _record('4005', docRelTime=10 ** 30),
            _record('4006', docRelTime=True),
            _record('4007', channel='5904543'),
            _record('4008', channel={'id': CHANNELS[0]}),
            _record('4009', url='https://evil.example.com/tradeInfo/detailHtml?metaId=4009'),
            _record('4010', url='https://ggzy.guizhou.gov.cn/tradeInfo/other?metaId=4010'),
            _record('4011', url='https://ggzy.guizhou.gov.cn/tradeInfo/detailHtml?metaId=abc'),
            _record('4012', url='https://ggzy.guizhou.gov.cn/tradeInfo/detailHtml?id=4012'),
            'not-an-object',
        ]
        records = good + dirty

        def handler(params):
            if params['channelId'] == CHANNELS[0]:
                return {'list': records, 'total': len(records)}
            return {'list': [], 'total': 0}

        result, _ = _collect(handler)
        self.assertEqual({row['url'] for row in result['rows']},
                         {row['apiUrl'] for row in good})
        self.assertEqual(len(result['rows']), len(good))
        warnings = result['warnings']
        per_row = [warning for warning in warnings if '已跳过' in warning]
        # The mocked list is returned for both the latest pass and the dated backfill pass.
        self.assertEqual(len(per_row), 2 * len(dirty))
        self.assertTrue(any('跳过 13/27 条无效记录' in warning for warning in warnings))
        joined = '\n'.join(warnings)
        for reason in ('缺少标题', '发布时间缺失或无法识别', '频道标识不匹配', '公告链接无法识别', '记录不是对象'):
            self.assertIn(reason, joined)

    def test_excessive_dirty_rows_fail_page_and_source(self):
        cases = [
            ([_record('5001'), _record('5002', title=''), _record('5003', channel='5904543'),
              _record('5004', url='https://evil.example.com/tradeInfo/detailHtml?metaId=5004')], '3/4'),
            ([None, 'bad-record', 5], '3/3'),
        ]
        for records, fraction in cases:
            with self.subTest(fraction=fraction):
                def handler(params, records=records):
                    if params['channelId'] == CHANNELS[0]:
                        return {'list': records, 'total': len(records)}
                    return {'list': [], 'total': 0}

                with self.assertRaises(FeedUnavailable) as caught:
                    _collect(handler)
                self.assertEqual(caught.exception.status, 'needs_adapter')
                self.assertIn('无效记录比例过高', str(caught.exception))
                self.assertIn(f'（{fraction}）', str(caught.exception))

    def test_exactly_half_dirty_page_is_tolerated(self):
        records = [_record('5101'), _record('5102'), _record('5103', title=''), _record('5104', channel='5904543')]

        def handler(params):
            if params['channelId'] == CHANNELS[0]:
                return {'list': records, 'total': len(records)}
            return {'list': [], 'total': 0}

        result, _ = _collect(handler)
        self.assertEqual(len(result['rows']), 2)
        self.assertTrue(any('跳过 2/4 条无效记录' in warning for warning in result['warnings']))

    def test_malformed_top_level_structure_still_fails(self):
        payloads = [
            None, [], 'oops', {}, {'list': [], 'total': '10'}, {'list': [], 'total': -1},
            {'list': 'not-a-list', 'total': 10}, {'list': [], 'total': True},
        ]
        for payload in payloads:
            with self.subTest(payload=repr(payload)):
                def handler(params, payload=payload):
                    return payload

                with self.assertRaises(FeedUnavailable) as caught:
                    _collect(handler)
                self.assertEqual(caught.exception.status, 'needs_adapter')
                self.assertIn('结构变化', str(caught.exception))

    def test_duplicate_latest_page_is_rejected_without_advancing_cursor(self):
        records = [_record('5201'), _record('5202')]

        def handler(params):
            if params['channelId'] == CHANNELS[0] and 'startTime' not in params:
                # A non-zero tail keeps the collector reading page 2.
                return {'list': records, 'total': 60}
            return {'list': [], 'total': 0}

        result, _ = _collect(handler, pages=2)
        self.assertEqual(len(result['rows']), 2)
        self.assertTrue(any('最新列表重复返回同一页' in warning for warning in result['warnings']))
        progress = result['checkpoint'][CHANNELS[0]]
        self.assertEqual(progress['page'], 1)
        self.assertFalse(progress['done'])

    def test_duplicate_backfill_page_is_rejected_without_ingesting_it(self):
        repeated = [_record('5301'), _record('5302')]
        checkpoint = {
            '_next_category': 0,
            CHANNELS[0]: {
                'start': _day(-2), 'end': _day(), 'page': 2, 'done': False,
                'signature': '|'.join(row['apiUrl'] for row in repeated),
            },
        }
        latest = _record('5401')

        def handler(params):
            if params['channelId'] != CHANNELS[0]:
                return {'list': [], 'total': 0}
            if 'startTime' in params:
                return {'list': repeated, 'total': len(repeated)}
            return {'list': [latest], 'total': 1}

        result, _ = _collect(handler, pages=1, checkpoint=checkpoint)
        self.assertEqual([row['url'] for row in result['rows']], [latest['apiUrl']])
        self.assertTrue(any('重复返回同一补采页' in warning for warning in result['warnings']))
        progress = result['checkpoint'][CHANNELS[0]]
        self.assertEqual(progress['page'], 2)
        self.assertFalse(progress['done'])
        self.assertEqual(progress['signature'], checkpoint[CHANNELS[0]]['signature'])

    def test_out_of_window_backfill_row_still_fails_and_keeps_cursor(self):
        checkpoint = {
            '_next_category': 0,
            CHANNELS[0]: {'start': _day(-2), 'end': _day(), 'page': 1, 'done': False},
        }
        latest = _record('5501', day=_day(0))
        stale = _record('5502', day=_day(-4))

        def handler(params):
            if params['channelId'] != CHANNELS[0]:
                return {'list': [], 'total': 0}
            if 'startTime' in params:
                return {'list': [stale], 'total': 1}
            return {'list': [latest], 'total': 1}

        result, _ = _collect(handler, pages=1, checkpoint=checkpoint)
        self.assertEqual([row['url'] for row in result['rows']], [latest['apiUrl']])
        self.assertTrue(any('未按日期筛选' in warning for warning in result['warnings']))
        progress = result['checkpoint'][CHANNELS[0]]
        self.assertEqual(progress['page'], 1)
        self.assertFalse(progress['done'])

    def test_empty_page_still_fails(self):
        cases = [
            ({'list': [], 'total': 40}, '当前页为空'),
            ({'list': [], 'total': 0}, '未取得有效公告'),
        ]
        for payload, expected in cases:
            with self.subTest(expected=expected):
                def handler(params, payload=payload):
                    return payload

                with self.assertRaises(FeedUnavailable) as caught:
                    _collect(handler)
                self.assertEqual(caught.exception.status, 'needs_adapter')
                self.assertIn(expected, str(caught.exception))


if __name__ == '__main__':
    unittest.main()
