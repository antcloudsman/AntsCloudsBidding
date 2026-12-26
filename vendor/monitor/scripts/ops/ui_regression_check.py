#!/usr/bin/env python3
r"""Real-browser UI regression for the workbench channel, mobile and export fixes.

Run from the repository root (Windows PowerShell, bundled virtualenv):

    $env:PYTHONUTF8 = '1'
    .\.venv\Scripts\python.exe scripts/ops/ui_regression_check.py

Optional JSON file copy:

    .\.venv\Scripts\python.exe scripts/ops/ui_regression_check.py --output work/ui-regression.json

The script starts a temporary in-process FastAPI workbench on a random loopback
port with throw-away SQLite files (never touches runtime/), drives real headless
Chromium through Playwright, and prints one JSON document containing ``checks``
and ``js_errors``. It exits 0 only when every check passes. External collection
is disabled; dry-run and export requests are answered by Playwright routes in
the relevant checks so the run needs no outbound network and does not depend on
the state of any live website.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import socket
import sys
import tempfile
import threading
import time
import uuid
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

import uvicorn
from playwright.sync_api import Error as PlaywrightError
from playwright.sync_api import sync_playwright

from apps.workbench.bidmonitor_workbench.api import create_app
from apps.workbench.bidmonitor_workbench.security import SecurityStore


ADMIN_USER = 'ui_admin'
ADMIN_PASSWORD = 'ui-regression-admin-pass-42'
OP_A_USER = 'ui_op_a'
OP_A_PASSWORD = 'ui-regression-operator-a-pass-42'
OP_B_USER = 'ui_op_b'
OP_B_PASSWORD = 'ui-regression-operator-b-pass-42'

DESKTOP_VIEWPORT = {'width': 1440, 'height': 1100}
MOBILE_VIEWPORT = {'width': 390, 'height': 844}
DEFAULT_TIMEOUT = 20.0
EXPORT_400_DETAIL = 'UI 回归注入的导出错误（400）'

DRY_RUN_ROUTE = re.compile(r'.*/api/channels/[^/]+/dry-run$')
EXPORT_ROUTE = re.compile(r'.*/api/export(?:\?.*)?$')

FAKE_DRY_RUN = {
    'rows': 3,
    'dated': 3,
    'dated_ratio': 1.0,
    'sample': [
        {'title': 'UI 回归模拟公告一', 'published_at': '2026-12-20', 'notice_type': '招标公告'},
        {'title': 'UI 回归模拟公告二', 'published_at': '2026-12-21', 'notice_type': '采购公告'},
        {'title': 'UI 回归模拟公告三', 'published_at': '2026-12-22', 'notice_type': '招标公告'},
    ],
    'warnings': [],
    'probe_id': 'ui-regression-mock',
}

EXPECTED_CHECKS = [
    'new_custom_source_selects_itself_and_requires_save',
    'operator_a_template_copy_selects_new_source',
    'fresh_template_source_blocks_dry_run_before_save',
    'dirty_channel_form_blocks_dry_run_without_request',
    'saved_channel_dry_run_allowed_with_new_config',
    'operator_b_cannot_see_operator_a_source',
    'operator_b_cross_access_rejected',
    'admin_sees_operator_a_source',
    'detail_dialog_role_and_aria_labelledby',
    'export_failure_400_stays_on_page',
    'export_truncated_shows_notice_and_downloads',
    'export_401_redirects_to_login',
    'mobile_account_dialog_reachable',
    'mobile_no_horizontal_overflow',
    'mobile_logout_returns_to_login',
    'no_unexpected_js_errors',
]


class Recorder:
    def __init__(self):
        self.checks = []
        self.by_id = {}
        self.evidence = {}

    def add(self, check_id, passed, detail):
        item = {'id': check_id, 'passed': bool(passed), 'detail': detail}
        self.by_id[check_id] = item
        self.checks.append(item)

    def ensure_failed(self, check_ids, detail):
        for check_id in check_ids:
            if check_id not in self.by_id:
                self.add(check_id, False, {'error': 'not reached', 'reason': detail})

    def ordered(self):
        known = [self.by_id[check_id] for check_id in EXPECTED_CHECKS if check_id in self.by_id]
        extra = [item for item in self.checks if item['id'] not in EXPECTED_CHECKS]
        return known + extra


class JsErrorCollector:
    """Collect console errors and uncaught page exceptions per browser context."""

    def __init__(self):
        self.console = []
        self.page = []
        self.expected_console = []
        self.all_console = []

    @staticmethod
    def _expected_mock_error(entry):
        # Chromium logs a generic console error for any HTTP 4xx fetch. The
        # 400/401 export responses below are deliberately injected by route().
        text = entry.get('text') or ''
        url = entry.get('url') or ''
        return bool(
            re.search(r'Failed to load resource: the server responded with a status of (400|401)', text)
            and (not url or '/api/export' in url)
        )

    def attach(self, page, context_name):
        def on_console(message):
            if message.type != 'error':
                return
            try:
                location = message.location or {}
            except PlaywrightError:
                location = {}
            entry = {
                'context': context_name,
                'text': message.text,
                'url': location.get('url', ''),
                'line': location.get('lineNumber'),
                'column': location.get('columnNumber'),
            }
            self.all_console.append(entry)
            if self._expected_mock_error(entry):
                self.expected_console.append(entry)
            else:
                self.console.append(entry)

        def on_pageerror(error):
            self.page.append({'context': context_name, 'message': str(error)})

        page.on('console', on_console)
        page.on('pageerror', on_pageerror)


def wait_until(predicate, timeout=DEFAULT_TIMEOUT, interval=0.1, description='condition'):
    deadline = time.monotonic() + timeout
    last_error = None
    while time.monotonic() < deadline:
        try:
            value = predicate()
            if value:
                return value
        except PlaywrightError as error:
            last_error = error
        time.sleep(interval)
    suffix = f'; last Playwright error: {last_error}' if last_error else ''
    raise TimeoutError(f'timed out after {timeout:.1f}s waiting for {description}{suffix}')


def wait_visible(locator, timeout=DEFAULT_TIMEOUT, description=None):
    label = description or f'element visible ({locator})'
    return wait_until(lambda: locator.is_visible(), timeout=timeout, description=label)


def wait_text_contains(locator, needle, timeout=DEFAULT_TIMEOUT, description=None):
    def check():
        if not locator.is_visible():
            return False
        return needle in (locator.inner_text() or '')

    wait_until(check, timeout=timeout, description=description or f'text contains {needle!r}')
    return locator.inner_text()


def safe_json(response):
    try:
        return response.json()
    except Exception:
        return None


def is_response(response, method, path_predicate):
    if response.request.method != method:
        return False
    try:
        path = urlsplit(response.url).path
    except Exception:
        return False
    return path_predicate(path)


def login(page, base, username, password):
    page.goto(base + '/', wait_until='domcontentloaded')
    wait_until(lambda: urlsplit(page.url).path == '/login', timeout=20, description='redirect to /login')
    wait_visible(page.locator('#loginForm'), timeout=15, description='login form')
    page.locator('#loginForm [name=username]').fill(username)
    page.locator('#loginForm [name=password]').fill(password)
    page.locator('#loginForm button[type=submit]').click()
    try:
        wait_until(
            lambda: page.locator('#page-search').is_visible() and urlsplit(page.url).path == '/',
            timeout=25,
            description=f'logged-in workbench for {username}',
        )
    except Exception as error:
        message = ''
        try:
            message = page.locator('#loginError').inner_text()
        except PlaywrightError:
            pass
        raise RuntimeError(f'login failed for {username}: url={page.url} error={message!r}') from error
    wait_until(
        lambda: (page.locator('#accountName').text_content() or '').strip() == username,
        timeout=15,
        description='account name rendered',
    )
    wait_until(
        lambda: page.locator('#stats .stat').count() == 4,
        timeout=15,
        description='meta statistics rendered',
    )


def open_settings(page):
    page.locator('.sidebar nav a[data-page="settings"]').click()
    wait_visible(page.locator('#page-settings'), timeout=15, description='settings page visible')
    wait_visible(page.locator('#channelPanel'), timeout=15, description='channel panel visible')


def wait_channel_panel_ready(page, timeout=30):
    wait_visible(page.locator('#channelPanel'), timeout=timeout, description='channel panel visible')
    wait_visible(page.locator('#templateList .template-row').first, timeout=timeout, description='templates loaded')

    def initial_sources_settled():
        if (page.locator('#channelSource').input_value() or '').strip():
            return True
        if page.locator('#channelResult .channel-row').count() > 0:
            return True
        notices = page.locator('#channelResult .notice')
        return notices.count() > 0 and notices.first.is_visible()

    wait_until(initial_sources_settled, timeout=timeout, description='channel sources initial load')


def selected_source_text(page):
    return (page.locator('#channelSource option:checked').text_content() or '').strip()


def csrf_for(context, base):
    response = context.request.get(base + '/api/auth/me')
    if response.status != 200:
        raise RuntimeError(f'/api/auth/me failed: {response.status} {response.text()[:200]}')
    return response.json()['csrf']


def layout_metrics(page, viewport_width, selectors):
    """Read document width through CDP (no page.evaluate / CSP-sensitive JS)."""
    session = page.context.new_cdp_session(page)
    try:
        raw = session.send('Page.getLayoutMetrics')
    finally:
        session.detach()
    content = raw.get('cssContentSize') or raw.get('contentSize') or {}
    layout = raw.get('cssLayoutViewport') or raw.get('layoutViewport') or {}
    visual = raw.get('cssVisualViewport') or raw.get('visualViewport') or {}
    content_width = content.get('width') or 0
    client_width = layout.get('clientWidth') or visual.get('clientWidth') or viewport_width
    containers = []
    for selector in selectors:
        locator = page.locator(selector).first
        try:
            if not locator.is_visible():
                continue
            box = locator.bounding_box()
        except PlaywrightError:
            continue
        if not box:
            continue
        right = box['x'] + box['width']
        left = box['x']
        containers.append({
            'selector': selector,
            'left': round(left, 2),
            'right': round(right, 2),
            'width': round(box['width'], 2),
            'overflow_right': round(max(0.0, right - viewport_width), 2),
            'overflow_left': round(max(0.0, -left), 2),
        })
    return {
        'viewport_width': viewport_width,
        'client_width': client_width,
        'content_width': content_width,
        'overflow_px': round(max(0.0, content_width - viewport_width), 2),
        'containers': containers,
    }


def box_inside(box, width, height, tolerance=1.0):
    if not box:
        return False
    return (
        box['x'] >= -tolerance
        and box['y'] >= -tolerance
        and box['x'] + box['width'] <= width + tolerance
        and box['y'] + box['height'] <= height + tolerance
    )


@contextmanager
def local_workbench():
    folder = tempfile.TemporaryDirectory(prefix='bidmonitor-ui-regression-')
    previous_cookie_secure = os.environ.get('BIDMONITOR_COOKIE_SECURE')
    os.environ['BIDMONITOR_COOKIE_SECURE'] = '0'  # loopback HTTP in the temporary test server
    server = None
    thread = None
    try:
        root = Path(folder.name)
        security = SecurityStore(root / 'security.db')
        security.create_user(ADMIN_USER, ADMIN_PASSWORD, 'admin')
        security.create_user(OP_A_USER, OP_A_PASSWORD, 'operator')
        security.create_user(OP_B_USER, OP_B_PASSWORD, 'operator')
        app = create_app(root / 'bids.db', security=security)
        app.state.collector.configure(False, 60, 3)
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            probe.bind(('127.0.0.1', 0))
            port = probe.getsockname()[1]
        config = uvicorn.Config(app, host='127.0.0.1', port=port, log_level='warning', access_log=False)
        server = uvicorn.Server(config)
        thread = threading.Thread(target=server.run, daemon=True, name='ui-regression-server')
        thread.start()
        deadline = time.monotonic() + 25
        while not getattr(server, 'started', False):
            if not thread.is_alive():
                raise RuntimeError('temporary workbench server exited before startup')
            if time.monotonic() > deadline:
                raise RuntimeError('temporary workbench server did not start within 25s')
            time.sleep(0.05)
        yield f'http://127.0.0.1:{port}'
    finally:
        if server is not None:
            server.should_exit = True
        if thread is not None:
            thread.join(timeout=10)
            if thread.is_alive() and server is not None:
                server.force_exit = True
                thread.join(timeout=5)
        if previous_cookie_secure is None:
            os.environ.pop('BIDMONITOR_COOKIE_SECURE', None)
        else:
            os.environ['BIDMONITOR_COOKIE_SECURE'] = previous_cookie_secure
        folder.cleanup()


def test_operator_a(browser, base, rec, errors):
    """Operator A: new custom source -> template copy -> dirty/saved dry-run."""
    context = browser.new_context(viewport=DESKTOP_VIEWPORT)
    page = context.new_page()
    errors.attach(page, 'operator_a')
    a_data = {'sources': [], 'channel_id': None, 'custom_source': None, 'template_source': None}
    evidence = {}
    try:
        login(page, base, OP_A_USER, OP_A_PASSWORD)
        open_settings(page)
        wait_channel_panel_ready(page)

        dry_run_calls = []

        def handle_dry_run(route, request):
            dry_run_calls.append({
                'method': request.method,
                'url': request.url,
                'body': request.post_data or '',
            })
            route.fulfill(
                status=200,
                headers={'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'},
                body=json.dumps(FAKE_DRY_RUN, ensure_ascii=False),
            )

        page.route(DRY_RUN_ROUTE, handle_dry_run)

        # 1) Create a custom source first, so the later template copy has a
        #    real previously-selected source it could wrongly stay on.
        tag = uuid.uuid4().hex[:8]
        custom_name = f'UI回归运营甲自建来源{tag}'
        custom_url = f'https://ui-reg-a-{tag}.example.com/'
        try:
            page.locator('#sourceName').fill(custom_name)
            page.locator('#sourceUrl').fill(custom_url)
            with page.expect_response(
                lambda response: is_response(response, 'POST', lambda path: path == '/api/sources'),
                timeout=20000,
            ) as response_info:
                page.locator('#sourceForm button[type=submit]').click()
            custom_response = response_info.value
            custom_source = safe_json(custom_response) or {}
            if custom_response.status != 201:
                raise RuntimeError(f'create source returned {custom_response.status}: {custom_response.text()[:300]}')
            custom_sid = custom_source['id']
            a_data['custom_source'] = {'id': custom_sid, 'name': custom_source['name']}
            a_data['sources'].append(a_data['custom_source'])
            wait_until(
                lambda: page.locator('#channelSource').input_value() == custom_sid,
                timeout=20,
                description='new custom source auto-selected',
            )
            selected_text = selected_source_text(page)
            wait_text_contains(page.locator('#channelStatus'), '已选中新建来源', timeout=10)
            calls_before = len(dry_run_calls)
            page.locator('#channelDryRun').click()
            blocked_status = wait_text_contains(page.locator('#channelStatus'), '保存', timeout=5)
            page.wait_for_timeout(300)
            blocked_ok = len(dry_run_calls) == calls_before and '保存' in blocked_status
            rec.add(
                'new_custom_source_selects_itself_and_requires_save',
                selected_text == custom_source['name'] and blocked_ok,
                {
                    'source_id': custom_sid,
                    'selected_option': selected_text,
                    'status_after_dry_run_click': blocked_status,
                    'dry_run_requests_sent': len(dry_run_calls) - calls_before,
                    'source_response_status': custom_response.status,
                },
            )
        except Exception as error:
            rec.add(
                'new_custom_source_selects_itself_and_requires_save',
                False,
                {'error': f'{type(error).__name__}: {error}', 'status': page.locator('#channelStatus').inner_text() if page.locator('#channelStatus').count() else ''},
            )

        # 2) Copy a template while another source exists and is selected.
        try:
            selected_before = page.locator('#channelSource').input_value()
            template_row = page.locator('#templateList .template-row').first
            wait_visible(template_row, timeout=20, description='template rows')
            template_button = template_row.locator('[data-template]')
            template_id = template_button.get_attribute('data-template')
            with page.expect_response(
                lambda response: is_response(
                    response, 'POST', lambda path: path.startswith('/api/templates/') and path.endswith('/instantiate')
                ),
                timeout=25000,
            ) as response_info:
                template_button.click()
            instantiate_response = response_info.value
            instantiate_body = safe_json(instantiate_response) or {}
            if instantiate_response.status != 201:
                raise RuntimeError(
                    f'template instantiate returned {instantiate_response.status}: {instantiate_response.text()[:300]}'
                )
            created_source = instantiate_body['source']
            created_channels = instantiate_body.get('channels') or []
            template_sid = created_source['id']
            template_name = created_source['name']
            channel_id = created_channels[0]['id'] if created_channels else None
            a_data['template_source'] = {'id': template_sid, 'name': template_name, 'template_id': template_id}
            a_data['sources'].append(a_data['template_source'])
            a_data['channel_id'] = channel_id
            wait_until(
                lambda: page.locator('#channelSource').input_value() == template_sid,
                timeout=25,
                description='new template source auto-selected',
            )
            selected_after = selected_source_text(page)
            wait_until(
                lambda: page.locator('#channelResult .channel-row').count() >= 1,
                timeout=20,
                description='template draft channels listed',
            )
            row_texts = [page.locator('#channelResult .channel-row').nth(index).inner_text()
                         for index in range(page.locator('#channelResult .channel-row').count())]
            draft_listed = any('草稿' in text for text in row_texts)
            rec.add(
                'operator_a_template_copy_selects_new_source',
                bool(
                    selected_before == (a_data.get('custom_source') or {}).get('id')
                    and selected_before != template_sid
                    and selected_after == template_name
                    and draft_listed
                    and channel_id
                ),
                {
                    'template_id': template_id,
                    'new_source_id': template_sid,
                    'new_source_name': template_name,
                    'selected_before': selected_before,
                    'selected_after': selected_after,
                    'created_channel_ids': [item.get('id') for item in created_channels],
                    'channel_rows': row_texts,
                    'response_status': instantiate_response.status,
                },
            )
            # A freshly copied template source has no active channel yet.
            calls_before = len(dry_run_calls)
            page.locator('#channelDryRun').click()
            fresh_status = wait_text_contains(page.locator('#channelStatus'), '保存', timeout=5)
            page.wait_for_timeout(300)
            rec.add(
                'fresh_template_source_blocks_dry_run_before_save',
                len(dry_run_calls) == calls_before and '保存' in fresh_status,
                {
                    'status_after_dry_run_click': fresh_status,
                    'dry_run_requests_sent': len(dry_run_calls) - calls_before,
                    'publish_enabled': page.locator('#channelPublish').is_enabled(),
                },
            )

            # 3) Load the saved template draft, edit without saving, then try.
            try:
                if not channel_id:
                    raise RuntimeError('template instantiate returned no draft channel')
                row_button = page.locator(f'#channelResult [data-channel="{channel_id}"]')
                wait_visible(row_button, timeout=10, description='template channel load button')
                row_button.click()
                wait_until(
                    lambda: page.locator('#channelLabel').input_value().strip() != '',
                    timeout=10,
                    description='template channel rule loaded into form',
                )
                original_label = page.locator('#channelLabel').input_value()
                edited_label = original_label + '-回归已改'
                page.locator('#channelLabel').fill(edited_label)
                page.locator('#channelPages').fill('5')
                wait_until(
                    lambda: page.locator('#channelPublish').is_disabled(),
                    timeout=5,
                    description='publish disabled after unsaved edit',
                )
                dirty_status = wait_text_contains(page.locator('#channelStatus'), '未保存', timeout=5)
                calls_before = len(dry_run_calls)
                page.locator('#channelDryRun').click()
                page.wait_for_timeout(350)
                status_after_dirty_click = page.locator('#channelStatus').inner_text()
                rec.add(
                    'dirty_channel_form_blocks_dry_run_without_request',
                    len(dry_run_calls) == calls_before
                    and ('未保存' in dirty_status or '先保存' in dirty_status)
                    and page.locator('#channelPublish').is_disabled(),
                    {
                        'status_before_dry_run_click': dirty_status,
                        'status_after_dry_run_click': status_after_dirty_click,
                        'dry_run_requests_sent': len(dry_run_calls) - calls_before,
                        'publish_disabled': page.locator('#channelPublish').is_disabled(),
                        'edited_label': edited_label,
                        'edited_pages': 5,
                    },
                )

                # Save then retry: the request must now be sent and use the
                # persisted label/config.
                with page.expect_response(
                    lambda response: is_response(
                        response, 'PATCH', lambda path: path == f'/api/channels/{channel_id}'
                    ),
                    timeout=20000,
                ) as save_info:
                    page.locator('#channelForm button[type=submit]').click()
                save_response = save_info.value
                wait_text_contains(page.locator('#channelStatus'), '栏目已保存为草稿', timeout=20)
                channels_response = context.request.get(base + f'/api/sources/{template_sid}/channels')
                saved_channels = channels_response.json().get('items', []) if channels_response.status == 200 else []
                saved_backend = next((item for item in saved_channels if item.get('id') == channel_id), None)
                pagination = ((saved_backend or {}).get('config') or {}).get('pagination') or {}
                backend_ok = bool(
                    saved_backend
                    and saved_backend.get('label') == edited_label
                    and pagination.get('max_pages') == 5
                )
                calls_before = len(dry_run_calls)
                page.locator('#channelDryRun').click()
                try:
                    dry_status = wait_text_contains(page.locator('#channelStatus'), '试采读到 3 条', timeout=10)
                except Exception:
                    dry_status = page.locator('#channelStatus').inner_text()
                try:
                    wait_until(lambda: page.locator('#channelPublish').is_enabled(), timeout=5, description='publish enabled')
                except Exception:
                    pass
                trial_locator = page.locator('#channelTrialResult .notice')
                trial_text = trial_locator.first.inner_text() if trial_locator.count() and trial_locator.first.is_visible() else ''
                rec.add(
                    'saved_channel_dry_run_allowed_with_new_config',
                    bool(
                        save_response.status == 200
                        and backend_ok
                        and len(dry_run_calls) == calls_before + 1
                        and '试采读到 3 条' in dry_status
                        and page.locator('#channelPublish').is_enabled()
                        and '试采结果' in trial_text
                    ),
                    {
                        'save_response_status': save_response.status,
                        'backend_label': (saved_backend or {}).get('label'),
                        'backend_max_pages': pagination.get('max_pages'),
                        'expected_label': edited_label,
                        'dry_run_requests_sent': len(dry_run_calls) - calls_before,
                        'status_after_dry_run': dry_status,
                        'publish_enabled': page.locator('#channelPublish').is_enabled(),
                        'trial_notice': trial_text,
                    },
                )
            except Exception as error:
                rec.ensure_failed(
                    ['dirty_channel_form_blocks_dry_run_without_request',
                     'saved_channel_dry_run_allowed_with_new_config'],
                    f'{type(error).__name__}: {error}',
                )
                raise
        except Exception as error:
            rec.ensure_failed(
                ['operator_a_template_copy_selects_new_source',
                 'fresh_template_source_blocks_dry_run_before_save',
                 'dirty_channel_form_blocks_dry_run_without_request',
                 'saved_channel_dry_run_allowed_with_new_config'],
                f'{type(error).__name__}: {error}',
            )
            evidence['template_or_saved_flow_error'] = f'{type(error).__name__}: {error}'
        evidence['dry_run_requests'] = dry_run_calls
        evidence['sources'] = a_data['sources']
        evidence['channel_id'] = a_data['channel_id']
    finally:
        rec.evidence['operator_a'] = evidence
        context.close()
    return a_data


def test_operator_b(browser, base, a_data, rec, errors):
    context = browser.new_context(viewport=DESKTOP_VIEWPORT)
    page = context.new_page()
    errors.attach(page, 'operator_b')
    evidence = {}
    try:
        login(page, base, OP_B_USER, OP_B_PASSWORD)
        open_settings(page)
        wait_channel_panel_ready(page)
        option_locator = page.locator('#channelSource option')
        option_count = option_locator.count()
        options = []
        for index in range(option_count):
            option = option_locator.nth(index)
            options.append({
                'value': option.get_attribute('value') or '',
                'text': (option.text_content() or '').strip(),
            })
        a_sources = a_data.get('sources') or []
        if not a_sources:
            raise RuntimeError('operator A source IDs/names are missing; cannot verify isolation')
        visible_ids = {item['value'] for item in options if item['value']}
        leaked = [
            source for source in a_sources
            if source['id'] in visible_ids or any(source['name'] in item['text'] for item in options)
        ]
        unexpected = [item for item in options if item['value']]
        rec.add(
            'operator_b_cannot_see_operator_a_source',
            not leaked and not unexpected,
            {
                'operator_a_sources': a_sources,
                'operator_b_options': options,
                'leaked_sources': leaked,
                'unexpected_nonempty_options': unexpected,
                'option_count': option_count,
                'channel_result_text': page.locator('#channelResult').inner_text()[:300],
            },
        )
        channel_id = a_data.get('channel_id')
        if not channel_id:
            raise RuntimeError('operator A template channel ID is missing; cannot verify cross-account API rejection')
        csrf = csrf_for(context, base)
        response = context.request.post(
            base + f'/api/channels/{channel_id}/dry-run',
            headers={'X-CSRF-Token': csrf, 'Content-Type': 'application/json'},
            data='{}',
        )
        rec.add(
            'operator_b_cross_access_rejected',
            response.status == 403,
            {
                'channel_id': channel_id,
                'status': response.status,
                'body': response.text()[:500],
            },
        )
        evidence['options'] = options
    except Exception as error:
        evidence['error'] = f'{type(error).__name__}: {error}'
        rec.ensure_failed(
            ['operator_b_cannot_see_operator_a_source', 'operator_b_cross_access_rejected'],
            evidence['error'],
        )
    finally:
        rec.evidence['operator_b'] = evidence
        context.close()


def test_admin(browser, base, a_data, rec, errors):
    context = browser.new_context(viewport=DESKTOP_VIEWPORT)
    page = context.new_page()
    errors.attach(page, 'admin')
    evidence = {}
    project_id = None
    project_title = None
    try:
        login(page, base, ADMIN_USER, ADMIN_PASSWORD)
        open_settings(page)
        wait_channel_panel_ready(page)

        # Admin must be able to see both sources created by operator A.
        try:
            a_sources = a_data.get('sources') or []
            if not a_sources:
                raise RuntimeError('operator A sources are missing')
            total_options = page.locator('#channelSource option').count()
            found = []
            for source in a_sources:
                option = page.locator(f'#channelSource option[value="{source["id"]}"]')
                count = option.count()
                found.append({
                    'id': source['id'],
                    'expected_name': source['name'],
                    'option_count': count,
                    'option_text': (option.first.text_content() or '').strip() if count else '',
                })
            rec.add(
                'admin_sees_operator_a_source',
                all(
                    item['option_count'] == 1 and item['option_text'] == item['expected_name']
                    for item in found
                ),
                {'option_count_total': total_options, 'operator_a_sources_in_admin_dropdown': found},
            )
        except Exception as error:
            rec.add(
                'admin_sees_operator_a_source',
                False,
                {'error': f'{type(error).__name__}: {error}'},
            )

        # Project detail dialog semantics and role-based discovery.
        try:
            csrf = csrf_for(context, base)
            project_title = f'UI回归设备采购公告{uuid.uuid4().hex[:6]}'
            create_response = context.request.post(
                base + '/api/projects',
                headers={'X-CSRF-Token': csrf, 'Content-Type': 'application/json'},
                data=json.dumps({
                    'title': project_title,
                    'url': 'https://example.com/ui-regression/notice.html',
                    'notice_type': '招标公告',
                    'source': 'UI 回归手动录入',
                }, ensure_ascii=False),
            )
            if create_response.status != 201:
                raise RuntimeError(f'create project returned {create_response.status}: {create_response.text()[:300]}')
            project_id = create_response.json()['project']['id']
            page.goto(base + f'/#project/{project_id}', wait_until='domcontentloaded')
            wait_until(lambda: f'#project/{project_id}' in page.url, timeout=10, description='project hash')
            dialog = page.locator('#detailDialog')
            wait_visible(dialog, timeout=15, description='detail dialog visible')
            wait_until(
                lambda: project_title in page.locator('#detailTitle').inner_text(),
                timeout=15,
                description='detail dialog content loaded',
            )
            labelled_by = dialog.get_attribute('aria-labelledby')
            heading = page.locator('#detailDialogTitle')
            heading_text = (heading.text_content() or '').strip() if heading.count() else ''
            role_dialog = page.get_by_role('dialog', name='项目详情', exact=True)
            role_count = role_dialog.count()
            role_visible = role_count == 1 and role_dialog.first.is_visible()
            rec.add(
                'detail_dialog_role_and_aria_labelledby',
                bool(
                    labelled_by == 'detailDialogTitle'
                    and heading.count() == 1
                    and heading_text == '项目详情'
                    and role_visible
                    and dialog.is_visible()
                ),
                {
                    'project_id': project_id,
                    'aria_labelledby': labelled_by,
                    'heading_id': 'detailDialogTitle',
                    'heading_text': heading_text,
                    'role_dialog_count': role_count,
                    'role_dialog_visible': role_visible,
                    'dialog_visible': dialog.is_visible(),
                },
            )
            page.locator('#closeDetail').click()
            wait_until(lambda: not dialog.is_visible(), timeout=10, description='detail dialog closed')
        except Exception as error:
            rec.add(
                'detail_dialog_role_and_aria_labelledby',
                False,
                {'error': f'{type(error).__name__}: {error}'},
            )
            try:
                if page.locator('#detailDialog').is_visible():
                    page.locator('#closeDetail').click()
                    wait_until(lambda: not page.locator('#detailDialog').is_visible(), timeout=5, description='detail dialog closed after error')
            except PlaywrightError:
                pass

        # Move back to search; the page must have a real result for the
        # truncation confirm branch (state.total <= 10000).
        try:
            page.locator('.sidebar nav a[data-page="search"]').click()
        except PlaywrightError:
            page.goto(base + '/#search', wait_until='domcontentloaded')
        wait_visible(page.locator('#page-search'), timeout=15, description='search page visible')
        if project_title:
            try:
                wait_until(
                    lambda: page.locator('#projectResults .project-title').filter(has_text=project_title).count() > 0,
                    timeout=15,
                    description='created project listed in search',
                )
            except Exception:
                page.wait_for_timeout(500)
            else:
                page.wait_for_timeout(200)

        export_requests = []
        export_mode = {'mode': None}

        def handle_export(route, request):
            export_requests.append({'method': request.method, 'url': request.url})
            mode = export_mode['mode']
            if mode == '400':
                route.fulfill(
                    status=400,
                    headers={'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'},
                    body=json.dumps({'detail': EXPORT_400_DETAIL}, ensure_ascii=False),
                )
            elif mode == 'truncated':
                csv_body = (
                    '\ufeff标题,原始URL,公告发布时间\r\n'
                    'UI回归模拟公告,https://example.com/ui-regression/notice.html,2026-12-22\r\n'
                )
                route.fulfill(
                    status=200,
                    headers={
                        'Content-Type': 'text/csv; charset=utf-8',
                        'Content-Disposition': 'attachment; filename=bidmonitor-projects.csv',
                        'X-Export-Truncated': 'true',
                        'X-Export-Count': '1',
                        'Cache-Control': 'no-store',
                    },
                    body=csv_body,
                )
            elif mode == '401':
                route.fulfill(
                    status=401,
                    headers={'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store'},
                    body=json.dumps({'detail': '登录已过期'}, ensure_ascii=False),
                )
            else:
                route.abort()

        page.route(EXPORT_ROUTE, handle_export)

        # 400: stay on the same URL/hash and show the error inline.
        try:
            export_mode['mode'] = '400'
            url_before = page.url
            hash_before = urlsplit(url_before).fragment
            requests_before = len(export_requests)
            page.locator('#exportButton').click()
            status_locator = page.locator('#exportStatus')
            text = wait_text_contains(status_locator, '导出失败', timeout=10)
            try:
                wait_until(lambda: page.locator('#exportButton').is_enabled(), timeout=5, description='export button enabled again')
            except Exception:
                pass
            page.wait_for_timeout(150)
            text = status_locator.inner_text()
            classes = (status_locator.get_attribute('class') or '').split()
            url_after = page.url
            rec.add(
                'export_failure_400_stays_on_page',
                bool(
                    len(export_requests) == requests_before + 1
                    and url_after == url_before
                    and urlsplit(url_after).fragment == hash_before
                    and '导出失败' in text
                    and EXPORT_400_DETAIL in text
                    and 'error' in classes
                    and 'info' not in classes
                    and status_locator.is_visible()
                ),
                {
                    'url_before': url_before,
                    'url_after': url_after,
                    'hash_before': hash_before,
                    'hash_after': urlsplit(url_after).fragment,
                    'status_text': text,
                    'status_classes': classes,
                    'status_visible': status_locator.is_visible(),
                    'export_requests': len(export_requests) - requests_before,
                },
            )
        except Exception as error:
            rec.add(
                'export_failure_400_stays_on_page',
                False,
                {'error': f'{type(error).__name__}: {error}', 'url': page.url},
            )

        # 200 with X-Export-Truncated: true -> confirm + download + inline notice.
        dialogs = []
        download_name = None
        download_failure = None
        try:
            export_mode['mode'] = 'truncated'
            url_before = page.url
            hash_before = urlsplit(url_before).fragment
            requests_before = len(export_requests)

            def accept_confirm(dialog):
                dialogs.append({'type': dialog.type, 'message': dialog.message})
                dialog.accept()

            page.once('dialog', accept_confirm)
            try:
                with page.expect_download(timeout=15000) as download_info:
                    page.locator('#exportButton').click()
                download = download_info.value
                download_name = download.suggested_filename
            finally:
                try:
                    page.remove_listener('dialog', accept_confirm)
                except Exception:
                    pass
            status_locator = page.locator('#exportStatus')
            text = wait_text_contains(status_locator, '截断', timeout=15)
            try:
                wait_until(lambda: page.locator('#exportButton').is_enabled(), timeout=5, description='export button enabled again')
            except Exception:
                pass
            page.wait_for_timeout(150)
            text = status_locator.inner_text()
            classes = (status_locator.get_attribute('class') or '').split()
            url_after = page.url
            rec.add(
                'export_truncated_shows_notice_and_downloads',
                bool(
                    len(export_requests) == requests_before + 1
                    and url_after == url_before
                    and urlsplit(url_after).fragment == hash_before
                    and download_name == 'bidmonitor-projects.csv'
                    and '截断' in text
                    and '导出已开始' in text
                    and 'info' in classes
                    and 'error' not in classes
                    and status_locator.is_visible()
                ),
                {
                    'url_before': url_before,
                    'url_after': url_after,
                    'download_filename': download_name,
                    'confirm_dialogs': dialogs,
                    'status_text': text,
                    'status_classes': classes,
                    'status_visible': status_locator.is_visible(),
                    'export_requests': len(export_requests) - requests_before,
                },
            )
        except Exception as error:
            rec.add(
                'export_truncated_shows_notice_and_downloads',
                False,
                {
                    'error': f'{type(error).__name__}: {error}',
                    'confirm_dialogs': dialogs,
                    'download_filename': download_name,
                    'url': page.url,
                    'status_text': page.locator('#exportStatus').inner_text() if page.locator('#exportStatus').count() else '',
                },
            )
            try:
                page.remove_listener('dialog', accept_confirm)
            except Exception:
                pass

        # 401: redirect to the login page and preserve the hash.
        try:
            export_mode['mode'] = '401'
            url_before = page.url
            hash_before = urlsplit(url_before).fragment
            requests_before = len(export_requests)
            page.locator('#exportButton').click()
            wait_until(lambda: page.locator('#loginForm').is_visible() and urlsplit(page.url).path == '/login',
                       timeout=10, description='redirect to /login after 401')
            wait_visible(page.locator('#loginForm'), timeout=10, description='login form after 401')
            url_after = page.url
            rec.add(
                'export_401_redirects_to_login',
                bool(
                    urlsplit(url_after).path == '/login'
                    and urlsplit(url_after).fragment == hash_before
                    and len(export_requests) == requests_before + 1
                    and page.locator('#loginForm').is_visible()
                ),
                {
                    'url_before': url_before,
                    'url_after': url_after,
                    'redirect_path': urlsplit(url_after).path,
                    'hash_before': hash_before,
                    'hash_after': urlsplit(url_after).fragment,
                    'export_requests': len(export_requests) - requests_before,
                    'login_form_visible': page.locator('#loginForm').is_visible(),
                },
            )
        except Exception as error:
            rec.add(
                'export_401_redirects_to_login',
                False,
                {'error': f'{type(error).__name__}: {error}', 'url': page.url},
            )

        evidence['export_requests'] = export_requests
        evidence['project_id'] = project_id
        page.wait_for_timeout(250)
    except Exception as error:
        evidence['error'] = f'{type(error).__name__}: {error}'
        rec.ensure_failed(
            ['admin_sees_operator_a_source', 'detail_dialog_role_and_aria_labelledby',
             'export_failure_400_stays_on_page', 'export_truncated_shows_notice_and_downloads',
             'export_401_redirects_to_login'],
            evidence['error'],
        )
    finally:
        rec.evidence['admin'] = evidence
        context.close()
    return project_id


def test_mobile(browser, base, rec, errors):
    context = browser.new_context(viewport=MOBILE_VIEWPORT)
    page = context.new_page()
    errors.attach(page, 'mobile_admin')
    evidence = {}
    account_evidence = {}
    logout_evidence = {}
    overflow_evidence = {}
    width, height = MOBILE_VIEWPORT['width'], MOBILE_VIEWPORT['height']
    container_selectors = [
        '.sidebar', '.app-shell', 'main', 'footer', '#page-search', '#page-settings',
        '#channelPanel', '#sourceForm .form-footer', '#channelForm .form-footer',
        '#templateList', '#projectResults',
    ]
    try:
        login(page, base, ADMIN_USER, ADMIN_PASSWORD)
        wait_visible(page.locator('#exportButton'), timeout=15, description='search page ready')
        page.wait_for_timeout(400)
        search_metrics = layout_metrics(page, width, container_selectors)
        evidence['search_layout'] = search_metrics

        # Account entry (mobile-only control) + password dialog.
        try:
            account_button = page.locator('.mobile-account [data-account-open]')
            wait_visible(account_button, timeout=10, description='mobile account button visible')
            account_box = account_button.bounding_box()
            account_name = (page.locator('.mobile-account [data-account-name]').text_content() or '').strip()
            account_enabled = account_button.is_enabled()
            account_inside = box_inside(account_box, width, height)
            account_button.click()
            account_dialog = page.locator('#accountDialog')
            wait_visible(account_dialog, timeout=10, description='account dialog opens')
            dialog_title = (page.locator('#accountDialogTitle').inner_text() or '').strip()
            dialog_open = account_dialog.is_visible()
            page.locator('#closeAccount').click()
            wait_until(lambda: not account_dialog.is_visible(), timeout=10, description='account dialog closes')
            account_evidence = {
                'account_button_box': account_box,
                'account_button_visible': True,
                'account_button_enabled': account_enabled,
                'account_button_inside_viewport': account_inside,
                'displayed_account_name': account_name,
                'dialog_title': dialog_title,
                'dialog_opened': dialog_open,
                'dialog_closed': not account_dialog.is_visible(),
            }
            rec.add(
                'mobile_account_dialog_reachable',
                bool(account_enabled and account_inside and account_name == ADMIN_USER
                     and dialog_open and dialog_title == '修改密码' and not account_dialog.is_visible()),
                account_evidence,
            )
        except Exception as error:
            rec.add(
                'mobile_account_dialog_reachable',
                False,
                {**account_evidence, 'error': f'{type(error).__name__}: {error}'},
            )
            try:
                if page.locator('#accountDialog').is_visible():
                    page.locator('#closeAccount').click()
            except PlaywrightError:
                pass

        # Settings page (full channel panel) layout width.
        try:
            nav_settings = page.locator('.sidebar nav a[data-page="settings"]')
            if nav_settings.count() and nav_settings.first.is_visible():
                nav_settings.first.click()
            else:
                page.goto(base + '/#settings', wait_until='domcontentloaded')
            wait_visible(page.locator('#page-settings'), timeout=15, description='mobile settings page visible')
            wait_channel_panel_ready(page, timeout=30)
            page.wait_for_timeout(300)
            settings_metrics = layout_metrics(page, width, container_selectors)
            evidence['settings_layout'] = settings_metrics
            tolerance = 2.0
            max_container_overflow = max(
                [max(item['overflow_right'], item['overflow_left'])
                 for item in search_metrics['containers'] + settings_metrics['containers']] or [0.0]
            )
            overflow_ok = (
                search_metrics['overflow_px'] <= tolerance
                and settings_metrics['overflow_px'] <= tolerance
                and max_container_overflow <= tolerance
            )
            rec.add(
                'mobile_no_horizontal_overflow',
                overflow_ok,
                {
                    'tolerance_px': tolerance,
                    'search_overflow_px': search_metrics['overflow_px'],
                    'settings_overflow_px': settings_metrics['overflow_px'],
                    'max_visible_container_overflow_px': max_container_overflow,
                    'search_layout': search_metrics,
                    'settings_layout': settings_metrics,
                },
            )
        except Exception as error:
            rec.add(
                'mobile_no_horizontal_overflow',
                False,
                {'error': f'{type(error).__name__}: {error}', 'search_layout': search_metrics, **overflow_evidence},
            )

        # Logout entry in the mobile sidebar.
        try:
            logout_button = page.locator('.mobile-account [data-logout]')
            wait_visible(logout_button, timeout=10, description='mobile logout button visible')
            logout_box = logout_button.bounding_box()
            logout_inside = box_inside(logout_box, width, height)
            logout_enabled = logout_button.is_enabled()
            logout_button.click()
            wait_until(lambda: page.locator('#loginForm').is_visible() and urlsplit(page.url).path == '/login',
                       timeout=15, description='logout redirects to /login')
            wait_visible(page.locator('#loginForm'), timeout=10, description='login form after logout')
            logout_url = page.url
            identity = context.request.get(base + '/api/auth/me')
            logout_evidence = {
                'logout_button_box': logout_box,
                'logout_button_visible': True,
                'logout_button_enabled': logout_enabled,
                'logout_button_inside_viewport_at_click': logout_inside,
                'url_after_logout': logout_url,
                'login_form_visible': page.locator('#loginForm').is_visible(),
                'auth_me_status_after_logout': identity.status,
            }
            rec.add(
                'mobile_logout_returns_to_login',
                bool(urlsplit(logout_url).path == '/login' and page.locator('#loginForm').is_visible()
                     and logout_enabled and identity.status == 401),
                logout_evidence,
            )
        except Exception as error:
            rec.add(
                'mobile_logout_returns_to_login',
                False,
                {**logout_evidence, 'error': f'{type(error).__name__}: {error}', 'url': page.url},
            )
        evidence.update({'account': account_evidence, 'logout': logout_evidence})
    except Exception as error:
        evidence['error'] = f'{type(error).__name__}: {error}'
        rec.ensure_failed(
            ['mobile_account_dialog_reachable', 'mobile_no_horizontal_overflow', 'mobile_logout_returns_to_login'],
            evidence['error'],
        )
    finally:
        rec.evidence['mobile'] = evidence
        context.close()


def run_checks(browser, base, rec, errors):
    a_data = {}
    try:
        a_data = test_operator_a(browser, base, rec, errors)
    except Exception as error:
        rec.evidence['operator_a_error'] = f'{type(error).__name__}: {error}'
        rec.ensure_failed(
            ['new_custom_source_selects_itself_and_requires_save',
             'operator_a_template_copy_selects_new_source',
             'fresh_template_source_blocks_dry_run_before_save',
             'dirty_channel_form_blocks_dry_run_without_request',
             'saved_channel_dry_run_allowed_with_new_config'],
            rec.evidence['operator_a_error'],
        )
    try:
        test_operator_b(browser, base, a_data, rec, errors)
    except Exception as error:
        rec.evidence['operator_b_error'] = f'{type(error).__name__}: {error}'
        rec.ensure_failed(['operator_b_cannot_see_operator_a_source', 'operator_b_cross_access_rejected'],
                          rec.evidence['operator_b_error'])
    try:
        test_admin(browser, base, a_data, rec, errors)
    except Exception as error:
        rec.evidence['admin_error'] = f'{type(error).__name__}: {error}'
        rec.ensure_failed(
            ['admin_sees_operator_a_source', 'detail_dialog_role_and_aria_labelledby',
             'export_failure_400_stays_on_page', 'export_truncated_shows_notice_and_downloads',
             'export_401_redirects_to_login'],
            rec.evidence['admin_error'],
        )
    try:
        test_mobile(browser, base, rec, errors)
    except Exception as error:
        rec.evidence['mobile_error'] = f'{type(error).__name__}: {error}'
        rec.ensure_failed(
            ['mobile_account_dialog_reachable', 'mobile_no_horizontal_overflow', 'mobile_logout_returns_to_login'],
            rec.evidence['mobile_error'],
        )
    rec.add(
        'no_unexpected_js_errors',
        not errors.console and not errors.page,
        {
            'unexpected_console_error_count': len(errors.console),
            'uncaught_page_error_count': len(errors.page),
            'expected_mocked_http_console_error_count': len(errors.expected_console),
        },
    )


def build_report(rec, errors, base):
    checks = rec.ordered()
    rec.ensure_failed(EXPECTED_CHECKS, 'check was not executed')
    checks = rec.ordered()
    failed = [item['id'] for item in checks if not item['passed']]
    report = {
        'ok': not failed,
        'failed_checks': failed,
        'checks': checks,
        'js_errors': {
            'console': errors.console,
            'page': errors.page,
            'expected_console_from_mocked_export': errors.expected_console,
        },
        'evidence': rec.evidence,
        'base_url': base,
    }
    return report


def parse_args(argv=None):
    parser = argparse.ArgumentParser(description='Run real Chromium UI regression against a temporary workbench.')
    parser.add_argument('--output', type=Path, help='optional path to also write the JSON report')
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(argv)
    if hasattr(sys.stdout, 'reconfigure'):
        sys.stdout.reconfigure(encoding='utf-8')
    rec = Recorder()
    errors = JsErrorCollector()
    base = None
    fatal = None
    try:
        with local_workbench() as base:
            with sync_playwright() as playwright:
                browser = playwright.chromium.launch(headless=True)
                try:
                    run_checks(browser, base, rec, errors)
                finally:
                    browser.close()
    except Exception as error:
        fatal = f'{type(error).__name__}: {error}'
        rec.evidence['fatal_error'] = fatal
    if not rec.by_id:
        rec.ensure_failed(EXPECTED_CHECKS, fatal or 'UI regression did not run')
    elif fatal:
        rec.ensure_failed(EXPECTED_CHECKS, fatal)
    report = build_report(rec, errors, base)
    if fatal:
        report['fatal_error'] = fatal
        report['ok'] = False
    serialized = json.dumps(report, ensure_ascii=False, indent=2)
    print(serialized)
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(serialized + '\n', encoding='utf-8')
    return 0 if report['ok'] else 1


if __name__ == '__main__':
    sys.exit(main())
