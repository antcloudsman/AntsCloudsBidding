import sqlite3
import tempfile
import threading
import unittest
from pathlib import Path

from apps.workbench.bidmonitor_workbench.collectors.channels import (
    collect_by_rules, next_page_url, pagination_state, parse_by_rules, validate_channel_config)
from apps.workbench.bidmonitor_workbench.collectors.feeds import FeedUnavailable, collect_source
from apps.workbench.bidmonitor_workbench.collectors.probe import dry_run, probe_html
from apps.workbench.bidmonitor_workbench.storage.channels import (
    create_channel, due_channels, get_channel, publish_channel, recent_probe, record_channel_run,
    record_probe, reserve_usage, update_channel, usage_today, verified_channels)
from apps.workbench.bidmonitor_workbench.storage.workbench import ConflictError, WorkbenchStore

SOURCE = {'name': '示例采购网', 'province': '江苏', 'url': 'https://example.com/list/'}
CHANNEL = {
    'id': 'ch-1',
    'url': 'https://example.com/list/',
    'pagination': {'mode': 'link', 'max_pages': 3},
    'list': {'row': 'ul.list > li', 'link': 'a[href]', 'date': 'span.date',
             'detail_pattern': r'^/notice/\d+\.html$'},
    'filters': {'require_date': True, 'exclude_results': True},
}
HTML = '''
<html><body><ul class="list">
  <li><a href="/notice/1.html">实验室设备采购公告</a><span class="date">2020-11-16</span></li>
  <li><a href="/news/2.html">平台操作指南</a><span class="date">2020-11-16</span></li>
  <li><a href="/notice/3.html">实验室设备中标结果公告</a><span class="date">2020-11-16</span></li>
  <li><a href="https://other.example.com/notice/4.html">外来设备采购公告</a><span class="date">2020-11-16</span></li>
  <li><a href="/notice/5.html">无日期设备采购公告</a></li>
</ul><a href="/list/index_2.html">下一页</a></body></html>
'''


class ParseRulesTests(unittest.TestCase):
    def test_only_dated_first_party_opportunities_survive(self):
        rows = parse_by_rules(HTML, 'https://example.com/list/', CHANNEL, SOURCE)
        self.assertEqual([row['title'] for row in rows], ['实验室设备采购公告'])
        self.assertEqual(rows[0]['published_at'], '2020-11-16')
        self.assertEqual(rows[0]['notice_type'], '招标公告')
        self.assertEqual(rows[0]['region'], '江苏')
        self.assertEqual(rows[0]['evidence']['date_source'], 'selector')
        self.assertEqual(rows[0]['evidence']['layer'], 'rules')

    def test_undated_row_can_be_allowed(self):
        channel = CHANNEL | {'filters': {'require_date': False, 'exclude_results': True}}
        titles = [row['title'] for row in parse_by_rules(HTML, 'https://example.com/list/', channel, SOURCE)]
        self.assertIn('无日期设备采购公告', titles)

    def test_explicit_publication_label_is_used_when_no_selector(self):
        html = '<ul class="list"><li><a href="/notice/9.html">设备维保服务采购公告</a> 发布日期：2020-12-01</li></ul>'
        channel = CHANNEL | {'list': {**CHANNEL['list'], 'date': ''}}
        rows = parse_by_rules(html, 'https://example.com/list/', channel, SOURCE)
        self.assertEqual(rows[0]['published_at'], '2020-12-01')
        self.assertEqual(rows[0]['evidence']['date_source'], 'label')

    def test_notice_type_filter_is_applied(self):
        channel = CHANNEL | {'filters': {'require_date': True, 'notice_types': ['变更公告']}}
        self.assertEqual(parse_by_rules(HTML, 'https://example.com/list/', channel, SOURCE), [])

    def test_title_attribute_wins_over_visible_text(self):
        html = ('<ul class="list"><li><a href="/notice/7.html" title="实验室设备采购公告（二次）">'
                '详情</a><span class="date">2020-11-16</span></li></ul>')
        rows = parse_by_rules(html, 'https://example.com/list/', CHANNEL, SOURCE)
        self.assertEqual(rows[0]['title'], '实验室设备采购公告（二次）')

    def test_future_date_is_dropped(self):
        html = ('<ul class="list"><li><a href="/notice/8.html">实验室设备采购公告</a>'
                '<span class="date">2099-01-01</span></li></ul>')
        self.assertEqual(parse_by_rules(html, 'https://example.com/list/', CHANNEL, SOURCE), [])


class PaginationTests(unittest.TestCase):
    def test_link_mode_finds_next_page(self):
        from bs4 import BeautifulSoup
        soup = BeautifulSoup(HTML, 'lxml')
        self.assertEqual(next_page_url(soup, 'https://example.com/list/', CHANNEL, 1),
                         'https://example.com/list/index_2.html')

    def test_param_mode_builds_query(self):
        channel = CHANNEL | {'pagination': {'mode': 'param', 'param': 'pageNo', 'max_pages': 3}}
        from bs4 import BeautifulSoup
        url = next_page_url(BeautifulSoup('<ul></ul>', 'lxml'), 'https://example.com/list/?kind=1', channel, 1)
        self.assertIn('pageNo=2', url)
        self.assertIn('kind=1', url)

    def test_head_only_and_single_stop_after_first_page(self):
        from bs4 import BeautifulSoup
        for mode in ('head_only', 'single'):
            channel = CHANNEL | {'pagination': {'mode': mode}}
            self.assertEqual(next_page_url(BeautifulSoup(HTML, 'lxml'), 'https://example.com/list/', channel, 1), '')

    def test_pagination_state_distinguishes_max_pages_from_no_next_page(self):
        from bs4 import BeautifulSoup
        soup = BeautifulSoup(HTML, 'lxml')
        channel = CHANNEL | {'pagination': {'mode': 'link', 'max_pages': 2}}
        self.assertEqual(pagination_state(soup, 'https://example.com/list/', channel, 1),
                         ('https://example.com/list/index_2.html', True))
        self.assertEqual(pagination_state(soup, 'https://example.com/list/', channel, 2), ('', True))
        empty = BeautifulSoup('<ul></ul>', 'lxml')
        self.assertEqual(pagination_state(empty, 'https://example.com/list/', channel, 1), ('', False))
        self.assertEqual(pagination_state(soup, 'https://example.com/list/', CHANNEL | {
            'pagination': {'mode': 'single'}}, 1), ('', False))

    def test_next_template_requires_page_placeholder_and_builds_urls(self):
        from bs4 import BeautifulSoup
        channel = CHANNEL | {'pagination': {'mode': 'next', 'max_pages': 2,
                                            'next': 'https://example.com/list/index_{page}.html'}}
        validate_channel_config(channel)
        soup = BeautifulSoup('<ul></ul>', 'lxml')
        self.assertEqual(next_page_url(soup, 'https://example.com/list/', channel, 1),
                         'https://example.com/list/index_2.html')
        self.assertEqual(next_page_url(soup, 'https://example.com/list/', channel, 2), '')
        for template in ('https://example.com/list/index.html', None, ''):
            broken = CHANNEL | {'pagination': {'mode': 'next', 'next': template}}
            with self.subTest(template=template):
                with self.assertRaises(ValueError):
                    validate_channel_config(broken)


def _page_html(number, has_next=True):
    link = f'<a href="/list/index_{number + 1}.html">下一页</a>' if has_next else ''
    return (f'<html><body><ul class="list"><li><a href="/notice/{number}.html">'
            f'实验室设备采购公告第{number}页</a><span class="date">2020-11-16</span></li></ul>'
            f'{link}</body></html>')


class CollectRulesTests(unittest.TestCase):
    def test_two_pages_are_deduplicated(self):
        calls = []

        def fetch(url):
            calls.append(url)
            return HTML, url

        result = collect_by_rules(SOURCE | {'adapter': 'rules', 'rule_channel': CHANNEL},
                                  threading.Event(), 2, fetch)
        self.assertEqual(len(calls), 2)
        self.assertEqual(len(result['rows']), 1)
        self.assertFalse(result['truncated'])

    def test_feeds_dispatch_prefers_a_published_channel(self):
        def fetch(url):
            return HTML, url

        source = SOURCE | {'adapter': 'generic', 'rule_channel': CHANNEL}
        result = collect_source(source, threading.Event(), 1, html_fetch=fetch)
        self.assertEqual([row['title'] for row in result['rows']], ['实验室设备采购公告'])

    def test_collection_label_is_never_mistaken_for_a_rule_channel(self):
        """`channel` already means '网站直采' on catalogue sources; keep them apart."""
        calls = []

        def fetch(url):
            calls.append(url)
            return HTML, url

        source = SOURCE | {'adapter': 'generic', 'channel': '网站直采'}
        result = collect_source(source, threading.Event(), 1, html_fetch=fetch)
        self.assertEqual(calls, ['https://example.com/list/'])
        self.assertTrue(result['rows'])
        self.assertNotIn('evidence', result['rows'][0], '通用采集不应走栏目规则')

    def test_no_rows_raises_needs_rule(self):
        def fetch(url):
            return '<html><body>没有任何公告</body></html>', url

        with self.assertRaises(FeedUnavailable) as caught:
            collect_by_rules(SOURCE | {'adapter': 'rules', 'rule_channel': CHANNEL},
                             threading.Event(), 1, fetch)
        self.assertEqual(caught.exception.status, 'needs_rule')

    def test_reaching_max_pages_reports_truncated_and_natural_end_does_not(self):
        def walk(channel, last_page):
            calls = []

            def fetch(url):
                calls.append(url)
                page = len(calls)
                return _page_html(page, has_next=page < last_page), url

            result = collect_by_rules(SOURCE | {'adapter': 'rules', 'rule_channel': channel},
                                      threading.Event(), 5, fetch)
            return result, calls

        capped = CHANNEL | {'pagination': {'mode': 'link', 'max_pages': 2}}
        result, calls = walk(capped, last_page=3)
        self.assertEqual(len(calls), 2)
        self.assertTrue(result['truncated'])
        self.assertTrue(any('最大页数' in warning for warning in result['warnings']))
        self.assertEqual(len(result['rows']), 2)

        natural = CHANNEL | {'pagination': {'mode': 'link', 'max_pages': 5}}
        result, calls = walk(natural, last_page=2)
        self.assertEqual(len(calls), 2)
        self.assertFalse(result['truncated'])
        self.assertFalse(any('最大页数' in warning for warning in result['warnings']))

        single = CHANNEL | {'pagination': {'mode': 'single', 'max_pages': 5}}
        result, calls = walk(single, last_page=3)
        self.assertEqual(len(calls), 1)
        self.assertFalse(result['truncated'])

    def test_next_template_walks_pages_and_marks_cap_as_truncated(self):
        channel = CHANNEL | {'pagination': {'mode': 'next', 'max_pages': 2,
                                            'next': 'https://example.com/list/index_{page}.html'}}
        calls = []

        def fetch(url):
            calls.append(url)
            return _page_html(len(calls), has_next=False), url

        result = collect_by_rules(SOURCE | {'adapter': 'rules', 'rule_channel': channel},
                                  threading.Event(), 5, fetch)
        self.assertEqual(calls, ['https://example.com/list/', 'https://example.com/list/index_2.html'])
        self.assertTrue(result['truncated'])
        self.assertEqual(len(result['rows']), 2)

    def test_invalid_rules_fail_closed_as_needs_rule(self):
        bad_configs = [
            CHANNEL | {'list': CHANNEL['list'] | {'detail_pattern': '['}},
            CHANNEL | {'list': CHANNEL['list'] | {'row': 'ul.list > li['}},
            CHANNEL | {'filters': {'require_date': True, 'exclude_patterns': ['(']}},
            CHANNEL | {'pagination': {'mode': 'next', 'next': 'https://example.com/list/index.html'}},
        ]
        for channel in bad_configs:
            with self.subTest(channel=channel):
                with self.assertRaises(FeedUnavailable) as caught:
                    parse_by_rules(HTML, 'https://example.com/list/', channel, SOURCE)
                self.assertEqual(caught.exception.status, 'needs_rule')
        called = []
        with self.assertRaises(FeedUnavailable) as caught:
            collect_by_rules(SOURCE | {'adapter': 'rules', 'rule_channel': bad_configs[0]},
                             threading.Event(), 1, lambda url: called.append(url) or (HTML, url))
        self.assertEqual(caught.exception.status, 'needs_rule')
        self.assertEqual(called, [])

    def test_validate_channel_config_rejects_bad_selectors_regex_and_pagination(self):
        good = {'list': CHANNEL['list'], 'pagination': {'mode': 'link', 'max_pages': 3},
                'filters': {'exclude_patterns': ['说明']}, 'schedule': {'interval_minutes': 30}}
        self.assertTrue(validate_channel_config(good))
        bad = [
            {'list': {'row': 'ul[', 'link': 'a'}},
            {'list': {'row': 'ul > li', 'detail_pattern': '('}},
            {'list': {'row': 'ul > li'}, 'filters': {'exclude_patterns': ['[']}},
            {'list': {'row': 'ul > li'}, 'pagination': {'mode': 'unknown'}},
            {'list': {'row': 'ul > li'}, 'pagination': {'mode': 'link', 'max_pages': 0}},
            {'list': {'row': 'ul > li'}, 'pagination': {'mode': 'link', 'max_pages': 21}},
            {'list': {'row': 'ul > li'}, 'pagination': {'mode': 'next', 'next': 'https://example.com/list.html'}},
            {'list': {'row': 'ul > li'}, 'schedule': {'interval_minutes': 3}},
        ]
        for config in bad:
            with self.subTest(config=config):
                with self.assertRaises(ValueError):
                    validate_channel_config(config)


class ChannelStorageTests(unittest.TestCase):
    def test_draft_publish_and_probe_evidence(self):
        with tempfile.TemporaryDirectory() as folder:
            store = WorkbenchStore(Path(folder) / 'bids.db')
            with store.connection() as db:
                db.execute("INSERT INTO workbench_sources(id) VALUES('s1')")
            channel = create_channel(store, 's1', 'https://example.com/list/', '工程采购',
                                     {'pagination': {'mode': 'head_only'}, 'list': CHANNEL['list']})
            self.assertEqual(channel['status'], 'draft')
            self.assertEqual(verified_channels(store), {})
            record_probe(store, channel['url'], {'dated_rows': 1, 'candidate_rows': 2}, channel_id=channel['id'])
            self.assertIsNotNone(recent_probe(store, channel['id']))
            published = publish_channel(store, channel['id'])
            self.assertEqual(published['status'], 'verified')
            self.assertEqual(verified_channels(store)['s1']['id'], channel['id'])
            with store.connection() as db:
                revisions = db.execute('SELECT count(*) FROM channel_revisions WHERE channel_id=?',
                                       (channel['id'],)).fetchone()[0]
            # Initial rule plus the published one: rollback needs a version to go back to.
            self.assertEqual(revisions, 2)

    def test_duplicate_and_aggregator_urls_are_rejected(self):
        with tempfile.TemporaryDirectory() as folder:
            store = WorkbenchStore(Path(folder) / 'bids.db')
            with store.connection() as db:
                db.execute("INSERT INTO workbench_sources(id) VALUES('s1')")
            create_channel(store, 's1', 'https://example.com/list/', '栏目一', {})
            with self.assertRaises(ValueError):
                create_channel(store, 's1', 'https://example.com/list/', '栏目二', {})
            with self.assertRaises(ValueError):
                create_channel(store, 's1', 'https://www.qianlima.com/zbxx/', '聚合站', {})

    def test_daily_usage_limit_is_enforced_per_action(self):
        with tempfile.TemporaryDirectory() as folder:
            store = WorkbenchStore(Path(folder) / 'bids.db')
            self.assertEqual(reserve_usage(store, 1, 'probe', limit=2), 1)
            self.assertEqual(reserve_usage(store, 1, 'probe', limit=2), 0)
            with self.assertRaises(ValueError):
                reserve_usage(store, 1, 'probe', limit=2)
            self.assertEqual(usage_today(store, 1, 'probe'), 2)
            self.assertEqual(reserve_usage(store, 1, 'dry_run', limit=2), 1)

    def _published(self, store):
        with store.connection() as db:
            db.execute("INSERT INTO workbench_sources(id) VALUES('s1')")
        channel = create_channel(store, 's1', 'https://example.com/list/', '工程采购', {})
        return publish_channel(store, channel['id'])

    def test_per_channel_cadence_defers_the_next_round(self):
        with tempfile.TemporaryDirectory() as folder:
            store = WorkbenchStore(Path(folder) / 'bids.db')
            channel = self._published(store)
            self.assertIn('s1', due_channels(store))
            record_channel_run(store, channel, rows=5, dated=5, new_count=2, duration_ms=120)
            self.assertNotIn('s1', due_channels(store))
            with store.connection() as db:
                db.execute("UPDATE channel_health SET next_run_at='2000-01-01T00:00:00+00:00' WHERE channel_id=?",
                           (channel['id'],))
            self.assertIn('s1', due_channels(store))

    def test_two_shrunken_rounds_flag_a_channel_as_drifting(self):
        with tempfile.TemporaryDirectory() as folder:
            store = WorkbenchStore(Path(folder) / 'bids.db')
            channel = self._published(store)
            for _ in range(3):
                record_channel_run(store, channel, rows=10, dated=10)
            for _ in range(2):
                result = record_channel_run(store, channel, rows=2, dated=2)
            self.assertEqual(result['drift'], 2)
            self.assertIn('连续偏低', result['message'])
            self.assertEqual(get_channel(store, channel['id'])['status'], 'drifting')
            self.assertEqual(verified_channels(store), {})
            record_channel_run(store, get_channel(store, channel['id']), rows=10, dated=10)

    def test_invalid_rules_are_never_saved_and_versioned_updates_are_atomic(self):
        with tempfile.TemporaryDirectory() as folder:
            store = WorkbenchStore(Path(folder) / 'bids.db')
            with store.connection() as db:
                db.execute("INSERT INTO workbench_sources(id) VALUES('s1')")
            for config in ({'list': {'row': 'ul[', 'link': 'a[href]'}},
                           {'list': {'row': 'ul > li', 'detail_pattern': '['}},
                           {'list': {'row': 'ul > li'}, 'pagination': {'mode': 'next', 'next': '/list.html'}},
                           {'list': {'row': 'ul > li'}, 'pagination': {'mode': 'link', 'max_pages': -1}}):
                with self.subTest(config=config):
                    with self.assertRaises(ValueError):
                        create_channel(store, 's1', 'https://example.com/list/', '坏规则', config)
            channel = create_channel(store, 's1', 'https://example.com/list/', '工程采购',
                                     {'pagination': {'mode': 'head_only', 'max_pages': 1},
                                      'list': CHANNEL['list']})
            self.assertEqual(channel['version'], 1)
            updated = update_channel(store, channel['id'], label='工程采购二', expected_version=1)
            self.assertEqual(updated['version'], 2)
            self.assertEqual(updated['label'], '工程采购二')
            with self.assertRaises(ConflictError):
                update_channel(store, channel['id'], label='旧版本覆盖', expected_version=1)
            current = get_channel(store, channel['id'])
            self.assertEqual((current['label'], current['version']), ('工程采购二', 2))
            with self.assertRaises(ValueError):
                update_channel(store, channel['id'], expected_version=2,
                               config={'list': {'row': 'ul > li', 'detail_pattern': '['}})
            current = get_channel(store, channel['id'])
            self.assertEqual((current['version'], current['list']['row']), (2, 'ul.list > li'))
            legacy = update_channel(store, channel['id'], label='兼容旧调用')
            self.assertEqual(legacy['version'], 3)


class ProbeTests(unittest.TestCase):
    def test_probe_reports_dated_rows(self):
        report = probe_html(HTML, 'https://example.com/list/', SOURCE)
        self.assertEqual(report['dated_rows'], 1)
        self.assertGreater(report['candidate_rows'], 0)
        self.assertFalse(report['blocked'])
        self.assertEqual(report['sample'][0]['title'], '实验室设备采购公告')

    def test_probe_flags_spa_and_verification_pages(self):
        spa = probe_html('<html><body><div id="app"></div><script>window.__INITIAL_STATE__={}</script></body></html>',
                         'https://example.com/', SOURCE)
        self.assertTrue(spa['needs_render'])
        blocked = probe_html('<html><body><h1>安全验证</h1><p>请完成验证后继续访问</p></body></html>',
                             'https://example.com/', SOURCE)
        self.assertTrue(blocked['blocked'])

    def test_dry_run_returns_statistics_and_warnings(self):
        ok = dry_run(HTML, 'https://example.com/list/', CHANNEL, SOURCE)
        self.assertEqual((ok['rows'], ok['dated']), (1, 1))
        empty = dry_run('<html><body>空</body></html>', 'https://example.com/list/', CHANNEL, SOURCE)
        self.assertEqual(empty['rows'], 0)
        self.assertTrue(empty['warnings'])


class ChannelSchedulingTests(unittest.TestCase):
    def test_automatic_round_skips_a_channel_still_in_its_own_interval(self):
        from apps.workbench.bidmonitor_workbench.collectors.collection import CollectionService
        with tempfile.TemporaryDirectory() as folder:
            store = WorkbenchStore(Path(folder) / 'bids.db')
            base = {'id': 's1', 'name': '示例采购网', 'url': 'https://example.com/', 'province': '全国',
                    'kind': '行业平台', 'adapter': 'rules', 'channel': '网站直采',
                    'enabled': True, 'status': 'pending'}
            service = CollectionService(store, runner=lambda source, stop, pages: {}, sources=[base])
            channel = create_channel(store, 's1', 'https://example.com/list/', '工程采购', {})
            publish_channel(store, channel['id'])
            service.attach_channels()
            record_channel_run(store, get_channel(store, channel['id']), rows=5, dated=5)
            service.configure(True, 60, 3)
            with self.assertRaises(ValueError):
                service.start(automatic=True)


if __name__ == '__main__':
    unittest.main()
