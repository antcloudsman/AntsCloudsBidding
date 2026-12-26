"""Browser acceptance for the source/channel panel.

Two modes:
  * default: starts a temporary in-process workbench (no outbound network);
  * ``--base``: drives an already running instance, e.g. the Docker container:

        python scripts/ops/channel_ui_smoke.py --base http://127.0.0.1:18790 \\
            --password-file runtime/acceptance-admin.txt --output evidence.json
"""
import argparse
import json
import tempfile
import threading
import time
import uuid
from pathlib import Path

import uvicorn
from playwright.sync_api import sync_playwright

from apps.workbench.bidmonitor_workbench.api import create_app
from apps.workbench.bidmonitor_workbench.security import SecurityStore

PASSWORD = 'smoke-only-long-password-42'


def start_local(port):
    folder = tempfile.TemporaryDirectory()
    security = SecurityStore(Path(folder.name) / 'security.db')
    security.create_user('admin', PASSWORD, 'admin')
    app = create_app(Path(folder.name) / 'bids.db', security=security)
    app.state.collector.configure(False, 60, 3)
    server = uvicorn.Server(uvicorn.Config(app, host='127.0.0.1', port=port, log_level='warning'))
    thread = threading.Thread(target=server.run, daemon=True)
    thread.start()
    for _ in range(100):
        if getattr(server, 'started', False):
            break
        time.sleep(0.1)
    return folder, server, thread, f'http://127.0.0.1:{port}'


def run(args):
    parser = argparse.ArgumentParser()
    parser.add_argument('--port', type=int, default=18765)
    parser.add_argument('--base', help='驱动已运行的服务，而不是在进程内启动')
    parser.add_argument('--username', default='admin')
    parser.add_argument('--password-file', type=Path)
    parser.add_argument('--output', type=Path)
    return parser.parse_args(args)


def main(argv=None):
    args = run(argv)
    if args.base:
        if not args.password_file:
            raise SystemExit('--base 模式需要 --password-file')
        password = args.password_file.read_text(encoding='utf-8').strip()
        base = args.base.rstrip('/')
        folder = server = thread = None
    else:
        password = PASSWORD
        folder, server, thread, base = start_local(args.port)
    try:
        errors = []
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(headless=True)
            page = browser.new_page(viewport={'width': 1440, 'height': 1100})
            page.on('pageerror', lambda error: errors.append(str(error)))
            page.goto(base, wait_until='domcontentloaded')
            page.wait_for_url('**/login')
            page.locator('[name=username]').fill(args.username)
            page.locator('[name=password]').fill(password)
            page.locator('#loginForm button').click()
            page.wait_for_url(base + '/')
            page.locator('[data-page=settings]').click()
            page.locator('#channelPanel').wait_for(state='visible', timeout=20000)
            page.locator('#templateList .template-row').first.wait_for(timeout=30000)
            templates = page.locator('#templateList .template-row').count()
            # Create one customer-owned source, then a draft channel for it.
            tag = uuid.uuid4().hex[:6]
            source_name = f'冒烟测试采购网{tag}'
            source_url = f'https://smoke-{tag}.example.com/'
            page.locator('#sourceName').fill(source_name)
            page.locator('#sourceUrl').fill(source_url)
            page.locator('#sourceForm button[type=submit]').click()
            page.locator('#sourceFormStatus').filter(has_text='已创建').wait_for(timeout=30000)
            option = page.locator('#channelSource option').filter(has_text=source_name).first
            option.wait_for(state='attached', timeout=30000)
            page.locator('#channelSource').select_option(value=option.get_attribute('value'))
            sources = page.locator('#channelSource option').count() - 1
            page.locator('#channelLabel').fill('工程采购')
            page.locator('#channelUrl').fill(source_url + 'notices/')
            page.locator('#channelRow').fill('ul.list > li')
            page.locator('#channelLink').fill('a[href]')
            page.locator('#channelDate').fill('span.date')
            page.locator('#channelRender').select_option('auto')
            page.locator('#channelForm button[type=submit]').click()
            page.locator('#channelStatus').filter(has_text='草稿').wait_for(timeout=30000)
            channel_row = page.locator('#channelResult .channel-row').filter(has_text='工程采购').first
            channel_row.wait_for(timeout=30000)
            channels = page.locator('#channelResult .channel-row').count()
            first_channel = page.locator('#channelResult .channel-row strong').first.inner_text()
            status = page.locator('#channelStatus').inner_text()
            saved = page.context.request.get(
                base + '/api/sources/' + page.locator('#channelSource').input_value() + '/channels').json()['items']
            render_mode = (saved[0].get('render') if saved else None)
            # Re-saving an existing channel must stay a draft until re-published.
            page.locator('#channelResult [data-channel]').first.click()
            page.locator('#channelForm button[type=submit]').click()
            page.wait_for_timeout(500)
            # An unlocked project must render the detail dialog with the attachment slot.
            api = page.context.request
            csrf = api.get(base + '/api/auth/me').json()['csrf']
            created = api.post(base + '/api/projects',
                               data={'title': '冒烟测试设备采购公告', 'url': 'https://example.com/notice/1.html',
                                     'notice_type': '招标公告'}, headers={'X-CSRF-Token': csrf})
            project = created.json()['project']['id']
            page.goto(base + '/#project/' + project)
            page.locator('#detailDialog').wait_for(state='visible', timeout=30000)
            page.locator('#detailBody').filter(has_text='冒烟测试设备采购公告').wait_for(timeout=30000)
            page.locator('#detailAttachments').wait_for(state='attached', timeout=30000)
            page.screenshot(path=str((args.output or Path('channel-panel.png')).with_suffix('.png')), full_page=False)
            report = {'templates': templates, 'sources': sources, 'first_channel_label': first_channel,
                      'status': status, 'channels_listed': channels, 'render_mode': render_mode,
                      'detail_dialog': True, 'javascript_errors': errors}
            browser.close()
    finally:
        if server is not None:
            server.should_exit = True
            thread.join(timeout=5)
        if folder is not None:
            folder.cleanup()
    print(json.dumps(report, ensure_ascii=False))
    if args.output:
        args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    assert not errors, errors
    assert templates == 20, templates
    assert sources >= 1, sources
    assert channels >= 1, channels
    assert first_channel == '工程采购', first_channel
    assert render_mode == 'auto', render_mode


if __name__ == '__main__':
    main()


