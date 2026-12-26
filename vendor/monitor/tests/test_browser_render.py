"""Browser rendering is opt-in per channel, and never silently pretends to work."""
import threading
import unittest
from unittest.mock import patch

from apps.workbench.bidmonitor_workbench.collectors import browser
from apps.workbench.bidmonitor_workbench.collectors.channels import collect_by_rules, render_mode
from apps.workbench.bidmonitor_workbench.collectors.feeds import FeedUnavailable, collect_source

SOURCE = {'name': '示例采购网', 'province': '全国', 'url': 'https://example.com/list/'}
STATIC = ('<html><body><ul class="list"><li><a href="/notice/1.html">实验室设备采购公告</a>'
          '<span class="date">2020-11-16</span></li></ul></body></html>')
RENDERED = ('<html><body><ul class="list"><li><a href="/notice/2.html">动态渲染设备采购公告</a>'
            '<span class="date">2020-12-01</span></li></ul></body></html>')
RULE = {'pagination': {'mode': 'head_only'}, 'list': {'row': 'ul.list > li', 'link': 'a[href]',
                                                      'date': 'span.date'},
        'filters': {'require_date': True}}


class RenderModeTests(unittest.TestCase):
    def test_mode_defaults_to_never_and_accepts_legacy_dict(self):
        self.assertEqual(render_mode({}), 'never')
        self.assertEqual(render_mode({'render': 'nonsense'}), 'never')
        self.assertEqual(render_mode({'render': {'mode': 'auto'}}), 'auto')
        self.assertEqual(render_mode({'render': 'always'}), 'always')


class RenderedCollectionTests(unittest.TestCase):
    def test_auto_mode_renders_only_when_the_static_page_has_no_rows(self):
        calls = []
        channel = dict(RULE, render='auto')
        source = SOURCE | {'adapter': 'rules', 'rule_channel': channel}

        def fetch(url):
            calls.append('static')
            return '<html><body>脚本加载中</body></html>', url

        def render(url, stop=None):
            calls.append('render')
            return RENDERED, url

        result = collect_by_rules(source, threading.Event(), 1, fetch, render)
        self.assertEqual(calls, ['static', 'render'])
        self.assertEqual([row['title'] for row in result['rows']], ['动态渲染设备采购公告'])

    def test_never_mode_does_not_touch_the_browser(self):
        channel = dict(RULE, render='never')
        source = SOURCE | {'adapter': 'rules', 'rule_channel': channel}
        calls = []
        result = collect_by_rules(source, threading.Event(), 1,
                                  lambda url: (calls.append(1), (STATIC, url))[1],
                                  lambda url, stop=None: (_ for _ in ()).throw(AssertionError('render called')))
        self.assertEqual(len(calls), 1)
        self.assertEqual(result['rows'][0]['title'], '实验室设备采购公告')

    def test_always_mode_without_a_render_channel_is_reported_as_needs_render(self):
        channel = dict(RULE, render='always')
        source = SOURCE | {'adapter': 'rules', 'rule_channel': channel}
        with self.assertRaises(FeedUnavailable) as caught:
            collect_by_rules(source, threading.Event(), 1, lambda url: (STATIC, url), None)
        self.assertEqual(caught.exception.status, 'needs_render')

    def test_unavailable_browser_becomes_needs_render_not_a_silent_empty_result(self):
        channel = dict(RULE, render='always')
        source = SOURCE | {'adapter': 'rules', 'rule_channel': channel}

        def unavailable(url, stop=None):
            raise browser.RenderUnavailable('本机未安装 Selenium，无法使用浏览器渲染')

        with self.assertRaises(FeedUnavailable) as caught:
            collect_by_rules(source, threading.Event(), 1, lambda url: (STATIC, url), unavailable)
        self.assertEqual(caught.exception.status, 'needs_render')

    def test_feeds_dispatch_uses_rendering_for_a_rendered_channel(self):
        channel = dict(RULE, render='always')
        source = SOURCE | {'adapter': 'generic', 'rule_channel': channel}
        with patch('apps.workbench.bidmonitor_workbench.collectors.browser.rendered_page',
                   return_value=(RENDERED, 'https://example.com/list/')):
            result = collect_source(source, threading.Event(), 1,
                                    html_fetch=lambda url: (STATIC, url))
        self.assertEqual([row['title'] for row in result['rows']], ['动态渲染设备采购公告'])


class AuditHookTests(unittest.TestCase):
    def tearDown(self):
        browser.set_audit(None)

    def test_audit_callback_receives_the_host_and_reason(self):
        recorded = []
        browser.set_audit(lambda host, reason: recorded.append((host, reason)))
        browser._record('example.com', 'channel_render')
        self.assertEqual(recorded, [('example.com', 'channel_render')])


if __name__ == '__main__':
    unittest.main()

