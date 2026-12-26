"""Click-through title resolution: only known portals, only read-only clicks."""
import threading
import unittest
from unittest.mock import patch

from apps.workbench.bidmonitor_workbench.collectors import browser, browser_titles
from apps.workbench.bidmonitor_workbench.collectors.channels import collect_by_rules
from apps.workbench.bidmonitor_workbench.collectors.feeds import FeedUnavailable

SOURCE = {'name': '示例电力采购平台', 'province': '全国', 'url': 'https://srm.longi.com/',
          'rule_channel': {'id': 'ch-1', 'filters': {'require_date': True}}}


class FakeSwitch:
    def __init__(self, driver):
        self.driver = driver

    def window(self, handle):
        self.driver.current_handle = handle

    def default_content(self):
        pass


class FakeElement:
    def __init__(self, driver, text, navigate_to, kind='self', title=None, context='发布时间：2026-12-01'):
        self.driver, self.text, self.navigate_to = driver, text, navigate_to
        self.kind, self._title, self.context = kind, title, context

    def get_attribute(self, name):
        return {'textContent': self.text, 'title': self._title or '',
                'onclick': ''}.get(name, '')

    def find_element(self, by, value):
        if 'button' in value:
            return FakeElement(self.driver, self.text, self.navigate_to, 'self')
        return FakeElement(self.driver, self.context, self.navigate_to, 'self', context=self.context)

    def click(self):
        self.driver.navigate(self.navigate_to)

    def is_displayed(self):
        return True


class FakeDriver:
    def __init__(self, entries, list_url='https://srm.longi.com/'):
        self.entries, self.list_url = entries, list_url
        self.current_handle = 'main'
        self.current_window_handle = 'main'
        self.window_handles = ['main']
        self.current_url = list_url
        self.page_source = '<html><body>' + ''.join(entry[0] for entry in entries) + '</body></html>'
        self.switch_to = FakeSwitch(self)
        self.calls = []

    def find_elements(self, by, selector):
        return [FakeElement(self, text, target, kind='parent_button', title=title, context=context)
                for text, target, title, context in self.entries]

    def execute_script(self, script, *args):
        if 'arguments[0].click()' in script and args:
            args[0].click()
        return True

    def navigate(self, url):
        self.calls.append(url)
        self.current_url = url

    def back(self):
        self.current_url = self.list_url


class ProfileTests(unittest.TestCase):
    def test_only_known_hosts_are_clicked(self):
        self.assertIsNotNone(browser_titles.profile_for('https://srm.longi.com/'))
        self.assertIsNone(browser_titles.profile_for('https://unknown.example.com/'))

    def test_powerchina_selector_matches_the_observed_markup(self):
        """The live list uses `.field-item .item-con[onclick]`; `item-context` was stale."""
        self.assertEqual(browser_titles.PROFILES['scm.powerchina.cn']['selector'],
                         '.field-item .item-con[onclick]')
        markup = ('<li class="field-item" title="【物资类】某项目采购邀请函">'
                  '<div class="item-con" onclick="infoDetail(\'654563\', \'jcsb\', \'邀请\',\'2\')">'
                  '【物资类】某项目采购邀请函</div><div class="item-date">[2025-11-02]</div></li>')
        from bs4 import BeautifulSoup
        soup = BeautifulSoup(markup, 'lxml')
        self.assertEqual(len(soup.select('.field-item .item-con[onclick]')), 1)

    def test_checklist_covers_every_profile(self):
        import json
        from pathlib import Path
        checklist = json.loads((Path(__file__).resolve().parents[1] / 'scripts' / 'ops'
                                / 'click_through_checklist.json').read_text(encoding='utf-8'))
        hosts = {entry['host'] for entry in checklist}
        self.assertEqual(hosts, set(browser_titles.PROFILES))

    def test_cnbm_row_uses_its_title_child_and_row_text_for_context(self):
        profile = browser_titles.PROFILES['c.cnbm.com.cn']
        self.assertEqual(profile['selector'], '.trade-item.cursorPointer')
        self.assertEqual(profile['title_selector'], '.trade-title')
        self.assertTrue(profile.get('context_self'))

        class Node:
            text = '2027017四分厂405线拉丝新增E225技改项目-电气安装项目'

        class Row:
            def find_element(self, by, value):
                self.asked = (by, value)
                return Node()

        row = Row()
        self.assertEqual(browser_titles.read_title(row, 'c.cnbm.com.cn', profile),
                         '2027017四分厂405线拉丝新增E225技改项目-电气安装项目')
        self.assertEqual(row.asked, ('css selector', '.trade-title'))
        self.assertTrue(browser_titles.acceptable('c.cnbm.com.cn', '2027017四分厂405线拉丝新增E225技改项目',
                                                  profile, hint='工程 2027017四分厂405线拉丝新增E225技改项目 NEW 报名中'))

    def test_title_filter_needs_length_prefix_and_a_notice_word(self):
        profile = {'prefix': '【'}
        self.assertTrue(browser_titles.acceptable('x.com', '【采购公告】设备采购项目', profile))
        self.assertFalse(browser_titles.acceptable('x.com', '设备采购项目公告', profile))
        self.assertFalse(browser_titles.acceptable('x.com', '采购公告', profile))
        self.assertFalse(browser_titles.acceptable('x.com', '无关的新闻标题内容', profile))

    def test_powerchina_restricted_handler_is_skipped(self):
        element = FakeElement(FakeDriver([]), '邀请招标公告内容', 'https://x')
        element.get_attribute = lambda name: ("bg('1','x','邀请','2')" if name == 'onclick' else '')
        self.assertTrue(browser_titles.restricted(element, 'scm.powerchina.cn'))
        self.assertFalse(browser_titles.restricted(element, 'srm.longi.com'))

    def test_blocked_pages_are_recognised(self):
        self.assertTrue(browser_titles.page_blocked('<html><title>安全验证</title>请完成验证</html>'))
        self.assertFalse(browser_titles.page_blocked('<html><body><a href="/x">采购公告列表</a></body></html>'))


class ResolveTests(unittest.TestCase):
    def setUp(self):
        self.acquire = patch('apps.workbench.bidmonitor_workbench.collectors.browser_titles.transport.acquire_host')
        self.acquire.start()
        self.addCleanup(self.acquire.stop)

    def test_resolved_rows_keep_the_url_actually_navigated_to(self):
        entries = [('设备采购项目招标公告（重新招标）', 'https://srm.longi.com/detail/1', '设备采购项目招标公告', '发布时间：2026-12-01')]
        driver = FakeDriver(entries)
        rows, unresolved = browser_titles.resolve_titles(driver, 'https://srm.longi.com/', SOURCE)
        self.assertEqual(unresolved, 0)
        self.assertEqual(rows[0]['url'], 'https://srm.longi.com/detail/1')
        self.assertEqual(rows[0]['published_at'], '2026-12-01')
        self.assertEqual(rows[0]['notice_type'], '招标公告')
        self.assertEqual(rows[0]['evidence']['layer'], 'browser_click')

    def test_same_url_click_is_reported_as_unresolved(self):
        entries = [('设备采购项目招标公告（重新招标）', 'https://srm.longi.com/', None, '发布时间：2026-12-01')]
        rows, unresolved = browser_titles.resolve_titles(FakeDriver(entries), 'https://srm.longi.com/', SOURCE)
        self.assertEqual(rows, [])
        self.assertEqual(unresolved, 1)

    def test_unknown_host_returns_nothing_and_never_clicks(self):
        driver = FakeDriver([])
        rows, unresolved = browser_titles.resolve_titles(driver, 'https://unknown.example.com/', SOURCE)
        self.assertEqual((rows, unresolved), ([], 0))
        self.assertEqual(driver.calls, [])

    def test_duplicate_titles_are_clicked_individually(self):
        entries = [
            ('某设备采购项目招标公告', 'https://srm.longi.com/detail/1', '某设备采购项目招标公告', '发布时间：2026-12-01'),
            ('某设备采购项目招标公告', 'https://srm.longi.com/detail/2', '某设备采购项目招标公告', '发布时间：2026-12-02'),
        ]
        driver = FakeDriver(entries)
        rows, unresolved = browser_titles.resolve_titles(driver, 'https://srm.longi.com/', SOURCE)
        self.assertEqual(unresolved, 0)
        self.assertEqual([row['url'] for row in rows],
                         ['https://srm.longi.com/detail/1', 'https://srm.longi.com/detail/2'])

    def test_unlabelled_context_date_is_not_used_as_publication(self):
        row = browser_titles.build_row('https://srm.longi.com/detail/1', '某设备采购项目招标公告',
                                       '开标时间：2026-12-31 发布时间：2026-12-01', {'name': '测试', 'province': '全国'})
        self.assertEqual(row['published_at'], '2026-12-01')
        row = browser_titles.build_row('https://srm.longi.com/detail/1', '某设备采购项目招标公告',
                                       '开标时间：2026-12-31', {'name': '测试', 'province': '全国'})
        self.assertEqual(row['published_at'], '')


class CollectIntegrationTests(unittest.TestCase):
    def test_rendered_channel_falls_back_to_click_resolution(self):
        channel = {'id': 'ch-1', 'url': 'https://srm.longi.com/', 'render': 'auto',
                   'filters': {'require_date': True}}
        source = {'name': '隆基', 'province': '全国', 'url': 'https://srm.longi.com/',
                  'adapter': 'rules', 'rule_channel': channel}
        clicked = [{'title': '设备采购项目招标公告', 'url': 'https://srm.longi.com/detail/1',
                    'published_at': '2026-12-01', 'source': '隆基', 'region': '', 'notice_type': '招标公告',
                    'evidence': {'layer': 'browser_click'}}]
        with patch('apps.workbench.bidmonitor_workbench.collectors.browser.click_title_rows',
                   return_value=(clicked, 0)):
            result = collect_by_rules(source, threading.Event(), 1,
                                      lambda url: ('<html><body>脚本加载中</body></html>', url),
                                      lambda url, stop=None: ('<html><body>仍无链接</body></html>', url))
        self.assertEqual([row['url'] for row in result['rows']], ['https://srm.longi.com/detail/1'])

    def test_undated_click_rows_are_dropped_when_dates_are_required(self):
        channel = {'id': 'ch-1', 'url': 'https://srm.longi.com/', 'render': 'auto',
                   'filters': {'require_date': True}}
        source = {'name': '隆基', 'province': '全国', 'url': 'https://srm.longi.com/',
                  'adapter': 'rules', 'rule_channel': channel}
        clicked = [{'title': '设备采购项目招标公告', 'url': 'https://srm.longi.com/detail/1',
                    'published_at': '', 'source': '隆基', 'region': '', 'notice_type': '招标公告'}]
        with patch('apps.workbench.bidmonitor_workbench.collectors.browser.click_title_rows',
                   return_value=(clicked, 0)):
            with self.assertRaises(FeedUnavailable) as caught:
                collect_by_rules(source, threading.Event(), 1,
                                 lambda url: ('<html><body>空</body></html>', url),
                                 lambda url, stop=None: ('<html><body>空</body></html>', url))
        self.assertEqual(caught.exception.status, 'needs_rule')

    def test_render_unavailable_surfaces_as_a_warning(self):
        channel = {'id': 'ch-1', 'url': 'https://srm.longi.com/', 'render': 'auto',
                   'filters': {'require_date': True}}
        source = {'name': '隆基', 'province': '全国', 'url': 'https://srm.longi.com/',
                  'adapter': 'rules', 'rule_channel': channel}
        with patch('apps.workbench.bidmonitor_workbench.collectors.browser.click_title_rows',
                   side_effect=browser.RenderUnavailable('本机未安装 Selenium')):
            with self.assertRaises(FeedUnavailable) as caught:
                collect_by_rules(source, threading.Event(), 1,
                                 lambda url: ('<html><body>空</body></html>', url),
                                 lambda url, stop=None: ('<html><body>空</body></html>', url))
        self.assertEqual(caught.exception.status, 'needs_rule')


if __name__ == '__main__':
    unittest.main()
