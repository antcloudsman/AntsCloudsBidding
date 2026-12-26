"""Wave 1 award-analysis regressions: units, columns, totals, categories, cursor, cooldown."""
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from email.utils import format_datetime
from pathlib import Path
from unittest.mock import patch

from apps.workbench.bidmonitor_workbench import awards
from apps.workbench.bidmonitor_workbench.awards import (
    AwardFetcher, AwardRateLimitError, AwardStore, _extract_amount, _parse_retry_after,
    collect_awards, is_award_result, parse_zcy_detail,
)


def _table(headers, row):
    head = ''.join(f'<th>{h}</th>' for h in headers)
    body = ''.join(f'<td>{c}</td>' for c in row)
    return f'<table><tr>{head}</tr><tr>{body}</tr></table>'


def _detail(article_id, amount='100元', supplier='测试供应商有限公司', title='某项目中标（成交）结果公告',
            publish=1767225600000, headers=('中标供应商名称', '中标（成交）金额（元）')):
    html = _table(headers, [supplier, amount] if headers[0].startswith('中标供应商') else [amount, supplier])
    return {'articleId': article_id, 'title': title, 'content': html, 'publishDate': publish}


class AmountWave1Tests(unittest.TestCase):
    def test_header_wan_and_yi_units_are_converted(self):
        parsed = parse_zcy_detail({'title': '结果公告', 'content': _table(
            ['中标（成交）金额（万元）', '中标供应商名称'], ['44.8', '某公司'])}, {})
        entry = parsed['entries'][0]
        self.assertEqual(entry['amount_value_cents'], 44_800_000)
        self.assertEqual(entry['amount_kind'], 'total_price')
        self.assertEqual(entry['amount_components'][0]['unit'], '万元')

        parsed = parse_zcy_detail({'title': '结果公告', 'content': _table(
            ['中标金额（亿元）', '中标供应商名称'], ['1.5', '某公司'])}, {})
        self.assertEqual(parsed['entries'][0]['amount_value_cents'], 15_000_000_000)

    def test_header_yuan_handles_bare_number(self):
        parsed = parse_zcy_detail({'title': '结果公告', 'content': _table(
            ['中标金额（元）', '中标供应商名称'], ['448000', '某公司'])}, {})
        self.assertEqual(parsed['entries'][0]['amount_value_cents'], 44_800_000)

    def test_missing_unit_is_unknown_with_warning_not_yuan(self):
        self.assertEqual(_extract_amount('448000'), (None, 'unknown', []))
        parsed = parse_zcy_detail({'title': '结果公告', 'content': _table(
            ['中标金额', '中标供应商名称'], ['448000', '某公司'])}, {})
        entry = parsed['entries'][0]
        self.assertIsNone(entry['amount_value_cents'])
        self.assertEqual(entry['amount_kind'], 'unknown')
        self.assertIn('amount_unit_missing', entry['amount_warnings'])
        self.assertTrue(any(w['code'] == 'amount_unit_missing' for w in parsed['warnings']))

    def test_cell_explicit_unit_overrides_header_unit(self):
        parsed = parse_zcy_detail({'title': '结果公告', 'content': _table(
            ['中标金额（万元）', '中标供应商名称'], ['448000元', '某公司'])}, {})
        self.assertEqual(parsed['entries'][0]['amount_value_cents'], 44_800_000)

    def test_award_column_beats_bid_price_column_regardless_of_order(self):
        parsed = parse_zcy_detail({'title': '结果公告', 'content': _table(
            ['投标报价（元）', '中标（成交）金额（元）', '供应商名称'], ['1658000', '1500000', '某公司'])}, {})
        self.assertEqual(parsed['entries'][0]['amount_value_cents'], 150_000_000)
        self.assertEqual(parsed['entries'][0]['amount_text'], '1500000')

        parsed = parse_zcy_detail({'title': '结果公告', 'content': _table(
            ['中标价（万元）', '投标报价（万元）', '供应商名称'], ['150', '165.8', '某公司'])}, {})
        self.assertEqual(parsed['entries'][0]['amount_value_cents'], 150_000_000)

    def test_total_with_breakdown_takes_total_only_and_keeps_breakdown(self):
        cents, kind, parts = _extract_amount('总价：448000元，其中管理服务费：300000元，劳动用工费用：148000元')
        self.assertEqual(cents, 44_800_000)
        self.assertEqual(kind, 'total_price')
        self.assertEqual([p['label'] for p in parts], ['总价', '管理服务费', '劳动用工费用'])
        self.assertEqual([p['role'] for p in parts], ['total', 'breakdown', 'breakdown'])

        cents, kind, parts = _extract_amount('管理服务费：300000元，劳动用工费用：148000元，合计：448000元')
        self.assertEqual((cents, kind), (44_800_000, 'total_price'))
        self.assertEqual(parts[-1]['role'], 'total')

    def test_unlabelled_components_still_sum_as_composite(self):
        cents, kind, parts = _extract_amount('管理服务费：1662500（元），护理员劳动用工费用：35950000（元）')
        self.assertEqual((cents, kind), ((1662500 + 35950000) * 100, 'composite_total'))

    def test_any_rate_component_makes_whole_amount_non_summable(self):
        for text in ('100元 + 下浮率5%', '总价：100元，其中费率：1.5%', '中标金额：100元，折扣率：5％'):
            cents, kind, parts = _extract_amount(text)
            self.assertIsNone(cents, text)
            self.assertEqual(kind, 'rate', text)
            self.assertEqual(parts, [], text)


class CategoryWave1Tests(unittest.TestCase):
    def test_fullwidth_bracket_result_variants(self):
        for title in ('某项目中标（成交）公告', '某项目中标(成交)公告', '某项目中标（成交）结果公告'):
            self.assertTrue(is_award_result({'title': title}), title)
        self.assertFalse(is_award_result({'title': '某项目合同公告'}))
        self.assertFalse(is_award_result({'title': '某项目中标候选人公示'}))

    def test_contract_category_allows_contract_notices_only_rejects_hard_negatives(self):
        self.assertTrue(is_award_result({'title': '某项目政府采购合同公告'}, category='contract'))
        self.assertTrue(is_award_result({'title': '某项目合同公示'}, category='contract'))
        for title in ('某项目中标候选人公示', '某项目合同公告更正公告', '某项目采购终止公告'):
            self.assertFalse(is_award_result({'title': title}, category='contract'), title)

    def test_both_category_accepts_result_and_contract(self):
        self.assertTrue(is_award_result({'title': '某项目中标（成交）结果公告'}, category='both'))
        self.assertTrue(is_award_result({'title': '某项目合同公告'}, category='both'))
        self.assertFalse(is_award_result({'title': '某项目中标候选人公示'}, category='both'))
        self.assertFalse(is_award_result({'title': '某项目更正公告'}, category='both'))


class FakeFetcher:
    def __init__(self, pages, details=None, fail_detail_on=()):
        self.pages = pages
        self.details = details or {}
        self.fail_detail_on = set(fail_detail_on)
        self.category_calls = []
        self.detail_calls = []

    def category(self, source, *, category, page, page_size, keyword='', start='', end='', purchaser=''):
        self.category_calls.append({'category': category, 'page': page, 'page_size': page_size,
                                    'keyword': keyword, 'start': start, 'end': end, 'purchaser': purchaser})
        category_pages = self.pages.get(category) or []
        rows = category_pages[page - 1] if 0 < page <= len(category_pages) else []
        total = sum(len(p) for p in category_pages)
        return {'data': rows, 'total': total}

    def detail(self, source, article_id):
        self.detail_calls.append(article_id)
        if article_id in self.fail_detail_on:
            raise AwardRateLimitError('Award source returned HTTP 429', status_code=429, retry_after=60,
                                      cooldown_until='2026-12-25T00:00:00+00:00')
        return self.details[article_id]


def _item(index, category='result'):
    title = '某项目中标（成交）结果公告' if category == 'result' else '某项目政府采购合同公告'
    return {'articleId': f'a{index}', 'title': title,
            'publishDate': 1767225600000 - index * 86400 * 1000}


class CursorAndCooldownTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.addCleanup(self.temp.cleanup)
        self.store = AwardStore(Path(self.temp.name) / 'awards.db')

    def _notices(self, count, category='result', amount='100元'):
        items = [_item(i, category) for i in range(count)]
        details = {f'a{i}': _detail(f'a{i}', amount=amount) for i in range(count)}
        return items, details

    def test_incremental_cursor_resumes_pages_and_persists_state(self):
        items, details = self._notices(6)
        fetcher = FakeFetcher({'result': [items[0:2], items[2:4], items[4:6]]}, details)
        reports = [collect_awards(self.store, fetcher, categories=('result',), max_pages=1, page_size=2)
                   for _ in range(3)]
        self.assertEqual([r['saved'] for r in reports], [2, 2, 2])
        self.assertEqual([c['page'] for c in fetcher.category_calls], [1, 2, 3])
        self.assertTrue(reports[1]['resumed'])
        self.assertTrue(reports[2]['cursors']['result']['exhausted'])
        self.assertEqual(self.store.search(limit=20)['total'], 6)
        self.assertEqual(len(fetcher.detail_calls), 6)

        # Persisted in the store's own table and survives a fresh AwardStore instance.
        self.assertEqual(AwardStore(self.store.path).search(limit=20)['total'], 6)
        scope = awards._collect_scope('zhejiang', 'result', '', '', 2, '', '')
        state = self.store.get_collect_state(scope)
        self.assertTrue(state['exhausted'])
        self.assertEqual(state['watermark'], datetime.now(awards.CHINA_TZ).strftime('%Y-%m-%d'))

        # After exhaustion a new rolling window is opened and already-saved notices are skipped.
        report = collect_awards(self.store, fetcher, categories=('result',), max_pages=1, page_size=2)
        last_call = fetcher.category_calls[-1]
        self.assertTrue(last_call['start'])
        self.assertTrue(last_call['end'])
        self.assertEqual(last_call['page'], 1)
        self.assertEqual(report['skipped'], 2)
        self.assertEqual(len(fetcher.detail_calls), 6)

    def test_rate_limit_aborts_round_keeps_cursor_and_resumes_without_loss(self):
        items, details = self._notices(3)
        fetcher = FakeFetcher({'result': [items[0:2], items[2:3]]}, details, fail_detail_on=('a1',))
        first = collect_awards(self.store, fetcher, categories=('result',), max_pages=2, page_size=2,
                               start='2026-01-01', end='2026-01-31')
        self.assertTrue(first['aborted'])
        self.assertTrue(first['rate_limited'])
        self.assertEqual(first['http_status'], 429)
        self.assertEqual(first['saved'], 1)
        # No blind retries: the interrupted item is the last detail call, page 2 was never requested.
        self.assertEqual(fetcher.detail_calls, ['a0', 'a1'])
        self.assertEqual([c['page'] for c in fetcher.category_calls], [1])
        scope = awards._collect_scope('zhejiang', 'result', '', '', 2, '2026-01-01', '2026-01-31')
        state = self.store.get_collect_state(scope)
        self.assertEqual(state['next_page'], 1)
        self.assertEqual((state['window_start'], state['window_end']), ('2026-01-01', '2026-01-31'))

        fetcher.fail_detail_on.clear()
        second = collect_awards(self.store, fetcher, categories=('result',), max_pages=2, page_size=2,
                                start='2026-01-01', end='2026-01-31')
        self.assertFalse(second['aborted'])
        self.assertEqual(second['saved'], 2)
        self.assertEqual(self.store.search(limit=20)['total'], 3)
        # Window persisted across the aborted run; a0 was skipped, a1 retried, then page 2 collected.
        self.assertEqual([(c['page'], c['start'], c['end']) for c in fetcher.category_calls],
                         [(1, '2026-01-01', '2026-01-31'), (1, '2026-01-01', '2026-01-31'),
                          (2, '2026-01-01', '2026-01-31')])
        self.assertEqual(fetcher.detail_calls, ['a0', 'a1', 'a1', 'a2'])

    def test_rate_limit_on_listing_aborts_before_next_category(self):
        items, details = self._notices(2)
        fetcher = FakeFetcher({'result': [items], 'contract': [[_item(9, 'contract')]]}, details)
        original = fetcher.category

        def failing_category(source, **kwargs):
            original(source, **kwargs)
            raise AwardRateLimitError('Award source returned HTTP 403', status_code=403, retry_after=300)

        fetcher.category = failing_category
        report = collect_awards(self.store, fetcher, categories=('result', 'contract'), max_pages=1, page_size=10)
        self.assertTrue(report['aborted'])
        self.assertEqual(report['http_status'], 403)
        self.assertEqual([c['category'] for c in fetcher.category_calls], ['result'])

    def test_fetch_429_and_403_raise_dedicated_error_and_record_cooldown(self):
        class Response:
            def __init__(self, status, headers=None):
                self.status_code = status
                self.headers = headers or {}

            def raise_for_status(self):
                raise AssertionError('rate-limit status must not reach raise_for_status')

            def json(self):
                return {}

        class Session:
            def __init__(self, response):
                self.response = response

            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

            def request(self, *args, **kwargs):
                return self.response

        def run(response):
            fetcher = AwardFetcher(session_factory=lambda: Session(response))
            with patch.object(awards, 'public_url', return_value=''), \
                    patch.object(awards.transport, 'acquire_host', return_value=None), \
                    patch.object(awards.transport, 'record_host_cooldown') as record:
                with self.assertRaises(AwardRateLimitError) as caught:
                    fetcher._request(awards.ZHEJIANG_BASE, 'portal/category', method='POST', body={})
            return caught.exception, record

        error, record = run(Response(429, {'Retry-After': '120'}))
        self.assertEqual(error.status_code, 429)
        self.assertEqual(error.retry_after, 120)
        self.assertTrue(error.cooldown_until)
        record.assert_called_once_with('zfcg.czt.zj.gov.cn', 120)

        error, record = run(Response(403))
        self.assertEqual(error.status_code, 403)
        self.assertEqual(error.retry_after, awards.RATE_LIMIT_DEFAULT_COOLDOWN[403])
        record.assert_called_once_with('zfcg.czt.zj.gov.cn', awards.RATE_LIMIT_DEFAULT_COOLDOWN[403])

        # Retry-After as an HTTP-date is accepted as well.
        when = datetime.now(timezone.utc) + timedelta(seconds=90)
        error, _ = run(Response(429, {'Retry-After': format_datetime(when, usegmt=True)}))
        self.assertGreaterEqual(error.retry_after, 80)
        self.assertLessEqual(error.retry_after, 95)
        self.assertEqual(_parse_retry_after('45'), 45)
        self.assertEqual(_parse_retry_after('not-a-date'), 0)


class AnalyzeWave1Tests(unittest.TestCase):
    def test_analyze_uses_total_not_breakdown_and_excludes_rate(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            store = AwardStore(Path(tmp) / 'awards.db')
            parsed = parse_zcy_detail({'title': '结果公告', 'content': _table(
                ['中标（成交）金额（元）', '中标供应商名称'], ['448000', '某公司'])}, {})
            store.save_notice('n1', '浙江政府采购网', parsed, '{}')
            parsed = parse_zcy_detail({'title': '结果公告', 'content': _table(
                ['中标（成交）金额（元）', '中标供应商名称'], ['448000元，其中管理服务费：300000元', '某公司'])}, {})
            store.save_notice('n2', '浙江政府采购网', parsed, '{}')
            parsed = parse_zcy_detail({'title': '结果公告', 'content': _table(
                ['中标（成交）金额（元）', '中标供应商名称'], ['投标报价（下浮率）：20.00%', '某公司'])}, {})
            store.save_notice('n3', '浙江政府采购网', parsed, '{}')
            stats = store.analyze(q='')
            self.assertEqual(stats['entry_count'], 3)
            self.assertEqual(stats['entry_with_amount_count'], 2)
            self.assertEqual(stats['total_amount_cents'], 44_800_000 * 2)


if __name__ == '__main__':
    unittest.main()
