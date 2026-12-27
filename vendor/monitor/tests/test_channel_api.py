"""API checks for channel configuration, probe/dry-run and template instantiation."""
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlsplit

from fastapi.testclient import TestClient

from apps.workbench.bidmonitor_workbench.api import create_app
from apps.workbench.bidmonitor_workbench.collectors.templates import templates
from apps.workbench.bidmonitor_workbench.security import SecurityStore

PASSWORD = 'test-Only-long-password-42'
HTML = '''
<html><body><ul class="list">
  <li><a href="/notice/1.html">实验室设备采购公告</a><span class="date">2020-11-16</span></li>
</ul></body></html>
'''
RULE = {
    'pagination': {'mode': 'head_only', 'max_pages': 1},
    'list': {'row': 'ul.list > li', 'link': 'a[href]', 'date': 'span.date',
             'detail_pattern': r'^/notice/\d+\.html$'},
    'filters': {'require_date': True, 'exclude_results': True},
}


def _client(folder, security=False, sources=None):
    with patch('apps.workbench.bidmonitor_workbench.collectors.collection.catalogue',
               return_value=[] if sources is None else sources):
        app = create_app(Path(folder) / 'bids.db', security=security)
    app.state.collector.configure(False, 60, 3)
    client = TestClient(app, base_url='https://testserver')
    client.__enter__()
    return client


class ChannelApiTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.client = _client(self.tmp.name)

    def tearDown(self):
        self.client.__exit__(None, None, None)
        self.tmp.cleanup()

    def template(self):
        rows = self.client.get('/api/templates')
        self.assertEqual(rows.status_code, 200, rows.text)
        return rows.json()['items'][0]

    def instantiate(self):
        template = self.template()
        response = self.client.post(f"/api/templates/{template['id']}/instantiate")
        self.assertEqual(response.status_code, 201, response.text)
        return template, response.json()

    def test_templates_are_listed_and_instantiated_as_drafts(self):
        template = self.template()
        self.assertEqual(len(self.client.get('/api/templates').json()['items']), 20)
        source = self.client.post(f"/api/templates/{template['id']}/instantiate").json()['source']
        self.assertEqual(source['origin'], 'template')
        channels = self.client.get(f"/api/sources/{source['id']}/channels").json()['items']
        self.assertEqual(len(channels), 1)
        self.assertEqual(channels[0]['status'], 'draft')
        self.assertEqual(self.client.post(f"/api/templates/{template['id']}/instantiate").status_code, 409)
        self.assertTrue(any(row['id'] == source['id'] for row in self.client.get('/api/sources').json()['items']))

    def test_dry_run_records_evidence_and_publish_requires_it(self):
        _, created = self.instantiate()
        source = created['source']
        host = urlsplit(source['url']).hostname
        response = self.client.post(f"/api/sources/{source['id']}/channels",
                                    json={'url': f'https://{host}/list/', 'label': '工程采购', 'config': RULE})
        self.assertEqual(response.status_code, 201, response.text)
        channel = response.json()
        self.assertEqual(self.client.post(f"/api/channels/{channel['id']}/publish").status_code, 400)
        with patch('apps.workbench.bidmonitor_workbench.api.fetch_page',
                   return_value=(HTML, f'https://{host}/list/')):
            dry = self.client.post(f"/api/channels/{channel['id']}/dry-run")
        self.assertEqual(dry.status_code, 200, dry.text)
        self.assertEqual(dry.json()['rows'], 1)
        published = self.client.post(f"/api/channels/{channel['id']}/publish")
        self.assertEqual(published.status_code, 200, published.text)
        self.assertEqual(published.json()['status'], 'verified')
        channels = self.client.get(f"/api/sources/{source['id']}/channels").json()['items']
        self.assertIn('verified', {row['status'] for row in channels})

    def test_probe_reports_dated_rows_and_rejects_non_public_url(self):
        with patch('apps.workbench.bidmonitor_workbench.api.fetch_page',
                   return_value=(HTML, 'https://example.com/list/')):
            response = self.client.post('/api/channels/probe', json={'url': 'https://example.com/list/'})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()['dated_rows'], 1)
        self.assertIn('probe_id', response.json())
        self.assertEqual(self.client.post('/api/channels/probe', json={'url': 'file:///etc/passwd'}).status_code, 422)

    def test_probe_can_request_browser_rendering(self):
        from apps.workbench.bidmonitor_workbench.collectors.browser import RenderUnavailable
        with patch('apps.workbench.bidmonitor_workbench.collectors.browser.rendered_page',
                   return_value=(HTML, 'https://example.com/list/')):
            rendered = self.client.post('/api/channels/probe',
                                        json={'url': 'https://example.com/list/', 'render': True})
        self.assertEqual(rendered.status_code, 200, rendered.text)
        self.assertTrue(rendered.json()['rendered'])
        with patch('apps.workbench.bidmonitor_workbench.collectors.browser.rendered_page',
                   side_effect=RenderUnavailable('本机未安装 Selenium')):
            failed = self.client.post('/api/channels/probe',
                                      json={'url': 'https://example.com/list/', 'render': True})
        self.assertEqual(failed.status_code, 409)

    def test_dry_run_renders_when_the_channel_asks_for_it(self):
        _, created = self.instantiate()
        source = created['source']
        channel = self.client.get(f"/api/sources/{source['id']}/channels").json()['items'][0]
        config = dict(RULE, render='always')
        self.assertEqual(self.client.patch(f"/api/channels/{channel['id']}", json={'config': config}).status_code, 200)
        with patch('apps.workbench.bidmonitor_workbench.collectors.browser.rendered_page',
                   return_value=(HTML, channel['url'])):
            response = self.client.post(f"/api/channels/{channel['id']}/dry-run")
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()['rows'], 1)

    def test_channel_must_stay_on_the_registered_host(self):
        _, created = self.instantiate()
        source = created['source']
        response = self.client.post(f"/api/sources/{source['id']}/channels",
                                    json={'url': 'https://other.example.com/list/', 'label': '外部', 'config': RULE})
        self.assertEqual(response.status_code, 400)

    def test_invalid_rule_configs_are_rejected_before_saving(self):
        _, created = self.instantiate()
        source = created['source']
        host = urlsplit(source['url']).hostname
        channel = self.client.get(f"/api/sources/{source['id']}/channels").json()['items'][0]
        original_pagination = channel['config']['pagination']
        bad_rules = [
            {'list': {'row': 'ul.list > li', 'detail_pattern': '['}},
            {'list': {'row': 'ul.list[', 'link': 'a[href]'}},
            {'pagination': {'mode': 'link', 'max_pages': 0}, 'list': RULE['list']},
            {'pagination': {'mode': 'next', 'max_pages': 2}, 'list': RULE['list']},
            {'filters': {'require_date': True, 'exclude_patterns': ['(']}, 'list': RULE['list']},
        ]
        for index, bad in enumerate(bad_rules):
            with self.subTest(bad=bad):
                created_bad = self.client.post(f"/api/sources/{source['id']}/channels",
                                               json={'url': f'https://{host}/bad-{index}/', 'label': '坏规则',
                                                     'config': bad})
                self.assertEqual(created_bad.status_code, 400, created_bad.text)
                patched = self.client.patch(f"/api/channels/{channel['id']}", json={'config': bad})
                self.assertEqual(patched.status_code, 400, patched.text)
        channels = self.client.get(f"/api/sources/{source['id']}/channels").json()['items']
        self.assertEqual(len(channels), 1)
        self.assertEqual(channels[0]['config']['pagination']['max_pages'], original_pagination['max_pages'])
        self.assertEqual(channels[0]['version'], channel['version'])
        good = RULE | {'pagination': {'mode': 'next', 'max_pages': 2,
                                      'next': f'https://{host}/list/index_{{page}}.html'}}
        saved = self.client.patch(f"/api/channels/{channel['id']}", json={'config': good})
        self.assertEqual(saved.status_code, 200, saved.text)
        self.assertEqual(saved.json()['pagination']['next'], f'https://{host}/list/index_{{page}}.html')
        self.assertIn('/assets/app.js?v=', self.client.get('/').text)

    def test_channel_history_and_rollback_restore_the_earlier_rule(self):
        _, created = self.instantiate()
        source = created['source']
        channel = self.client.get(f"/api/sources/{source['id']}/channels").json()['items'][0]
        original_mode = channel['pagination']['mode']
        edited = dict(RULE, pagination={'mode': 'single'})
        self.assertEqual(self.client.patch(f"/api/channels/{channel['id']}",
                                           json={'config': edited}).status_code, 200)
        with patch('apps.workbench.bidmonitor_workbench.api.fetch_page',
                   return_value=(HTML, channel['url'])):
            self.assertEqual(self.client.post(f"/api/channels/{channel['id']}/dry-run").status_code, 200)
        self.assertEqual(self.client.post(f"/api/channels/{channel['id']}/publish").status_code, 200)
        history = self.client.get(f"/api/channels/{channel['id']}/history")
        self.assertEqual(history.status_code, 200, history.text)
        self.assertGreaterEqual(len(history.json()['items']), 2)
        restored = self.client.post(f"/api/channels/{channel['id']}/rollback")
        self.assertEqual(restored.status_code, 200, restored.text)
        self.assertEqual(restored.json()['status'], 'draft')
        self.assertEqual(restored.json()['pagination']['mode'], original_mode)
        self.assertEqual(self.client.post(f"/api/channels/{channel['id']}/rollback").status_code, 200)


class ChannelPermissionTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.security = SecurityStore(Path(self.tmp.name) / 'security.db')
        for name, role in (('admin', 'admin'), ('operator', 'operator'), ('member', 'member')):
            self.security.create_user(name, PASSWORD, role)
        platform = {'id': 'platform', 'name': '平台来源', 'adapter': 'generic', 'url': 'https://platform.example.com/',
                    'province': '全国', 'channel': '网站直采', 'kind': '行业平台', 'origin': 'platform'}
        self.client = _client(self.tmp.name, self.security, [platform])

    def tearDown(self):
        self.client.__exit__(None, None, None)
        self.tmp.cleanup()

    def login(self, name):
        response = self.client.post('/api/auth/login', json={'username': name, 'password': PASSWORD})
        self.assertEqual(response.status_code, 200, response.text)
        return {'X-CSRF-Token': response.json()['csrf']}

    def test_operator_manages_own_sources_but_not_platform_ones(self):
        csrf = self.login('operator')
        template = self.client.get('/api/templates').json()['items'][0]
        created = self.client.post(f"/api/templates/{template['id']}/instantiate", headers=csrf)
        self.assertEqual(created.status_code, 201, created.text)
        self.assertEqual(created.json()['source']['origin'], 'template')
        self.assertEqual(self.client.patch('/api/sources/platform', json={'enabled': False}, headers=csrf).status_code, 403)
        self.assertEqual(self.client.post('/api/sources/import', json={'csv': '名称,网址\n新来源,https://new.example.com/'},
                                          headers=csrf).status_code, 403)
        self.assertEqual(self.client.get('/api/sources').status_code, 200)

    def test_member_cannot_open_source_management(self):
        csrf = self.login('member')
        self.assertEqual(self.client.get('/api/templates').status_code, 403)
        template = templates()[0]
        self.assertEqual(self.client.post(f"/api/templates/{template['id']}/instantiate", headers=csrf).status_code, 403)
        self.assertEqual(self.client.get('/api/sources').status_code, 200)
        self.assertEqual(self.client.get('/api/sources').json()['items'], [])

    def test_me_reports_source_config_access_separately(self):
        self.login('operator')
        user = self.client.get('/api/auth/me').json()['user']
        self.assertTrue(user['source_config_access'])
        self.assertFalse(user['source_access'])
        self.client.cookies.clear()
        self.login('member')
        user = self.client.get('/api/auth/me').json()['user']
        self.assertFalse(user['source_config_access'])

    def test_one_operator_cannot_touch_another_operators_channel(self):
        owner = self.login('operator')
        template = self.client.get('/api/templates').json()['items'][0]
        created = self.client.post(f"/api/templates/{template['id']}/instantiate", headers=owner).json()
        source = created['source']
        channel = self.client.get(f"/api/sources/{source['id']}/channels").json()['items'][0]
        self.security.create_user('operator2', PASSWORD, 'operator')
        self.client.cookies.clear()
        other = self.login('operator2')
        self.assertEqual(self.client.patch(f"/api/channels/{channel['id']}", json={'label': '改名'},
                                           headers=other).status_code, 403)
        self.assertEqual(self.client.post(f"/api/channels/{channel['id']}/publish", headers=other).status_code, 403)
        self.assertEqual(self.client.post(f"/api/sources/{source['id']}/channels",
                                          json={'url': source['url'], 'label': '外部栏目', 'config': RULE},
                                          headers=other).status_code, 403)

    def test_workspace_page_exposes_the_channel_panel(self):
        self.login('admin')
        page = self.client.get('/')
        self.assertEqual(page.status_code, 200)
        self.assertIn('来源模板与栏目规则', page.text)
        self.assertIn('data-source-config="false"', page.text)
        self.assertIn('/assets/app.js?v=', page.text)


if __name__ == '__main__':
    unittest.main()
