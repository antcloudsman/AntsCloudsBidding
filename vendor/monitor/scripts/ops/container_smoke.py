"""Acceptance smoke against a running workbench container.

Uses only public HTTP endpoints and temporary data, so it is safe against a fresh
instance. Run it after starting the container, e.g.:

    python scripts/ops/container_smoke.py --base http://127.0.0.1:18790 \
        --username admin --password-file runtime/acceptance-admin.txt
"""
import argparse
import json
import sys
import uuid
from pathlib import Path

import requests


def fail(message):
    print(json.dumps({'ok': False, 'error': message}, ensure_ascii=False))
    sys.exit(1)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--base', required=True)
    parser.add_argument('--username', default='admin')
    parser.add_argument('--password-file', type=Path, required=True)
    parser.add_argument('--output', type=Path)
    parser.add_argument('--render-check', action='store_true',
                        help='探测 https://example.com/ 并断言容器内浏览器渲染可用')
    args = parser.parse_args()
    base = args.base.rstrip('/')
    password = args.password_file.read_text(encoding='utf-8').strip()
    session = requests.Session()
    report = {}

    health = session.get(base + '/api/health', timeout=20)
    if health.status_code != 200:
        fail(f'健康检查失败：{health.status_code}')
    report['health'] = health.json()
    report['login_page'] = session.get(base + '/login', timeout=20).status_code
    report['root_redirect'] = session.get(base + '/', allow_redirects=False, timeout=20).status_code

    login = session.post(base + '/api/auth/login', json={'username': args.username, 'password': password}, timeout=20)
    if login.status_code != 200:
        fail(f'登录失败：{login.status_code} {login.text[:200]}')
    csrf = login.json()['csrf']
    headers = {'X-CSRF-Token': csrf}
    me = session.get(base + '/api/auth/me', timeout=20).json()['user']
    report['account'] = {'username': me['username'], 'role': me['role'],
                         'source_config_access': me['source_config_access']}

    templates = session.get(base + '/api/templates', timeout=20)
    if templates.status_code != 200:
        fail(f'模板接口失败：{templates.status_code}')
    report['templates'] = len(templates.json()['items'])

    name = '验收临时来源-' + uuid.uuid4().hex[:6]
    url = f'https://acceptance-{uuid.uuid4().hex[:8]}.example.com/'
    created = session.post(base + '/api/sources', json={'name': name, 'url': url,
                                                       'province': '全国', 'kind': '行业平台'},
                           headers=headers, timeout=20)
    if created.status_code != 201:
        fail(f'新建来源失败：{created.status_code} {created.text[:200]}')
    source = created.json()
    report['source'] = {'origin': source['origin'], 'id': source['id']}

    channel = session.post(base + f"/api/sources/{source['id']}/channels",
                           json={'url': url + 'notices/', 'label': '验收栏目',
                                 'config': {'pagination': {'mode': 'head_only'},
                                            'list': {'row': 'ul > li', 'link': 'a[href]', 'date': 'span.date'},
                                            'filters': {'require_date': True},
                                            'render': 'auto',
                                            'schedule': {'interval_minutes': 15}}},
                           headers=headers, timeout=20)
    if channel.status_code != 201:
        fail(f'新建栏目失败：{channel.status_code} {channel.text[:200]}')
    channel = channel.json()
    report['channel'] = {'status': channel['status'], 'render': channel['render'],
                         'interval': (channel.get('schedule') or {}).get('interval_minutes')}

    early_publish = session.post(base + f"/api/channels/{channel['id']}/publish", headers=headers, timeout=20)
    report['publish_without_dry_run'] = early_publish.status_code
    if early_publish.status_code != 400:
        fail('未试采的栏目不应允许发布')

    backfill = session.post(base + '/api/detail/backfill?days=1&limit=1', headers=headers, timeout=30)
    report['backfill'] = backfill.status_code

    export = session.get(base + '/api/export', timeout=20)
    report['export_status'] = export.status_code
    report['export_header'] = export.text.lstrip('\ufeff').splitlines()[0] if export.text else ''

    search = session.get(base + '/api/projects?limit=1', timeout=20)
    report['search'] = search.status_code

    if args.render_check:
        probe = session.post(base + '/api/channels/probe',
                             json={'url': 'https://example.com/', 'render': True},
                             headers=headers, timeout=120)
        if probe.status_code != 200:
            fail(f'渲染探测失败：{probe.status_code} {probe.text[:200]}')
        body = probe.json()
        report['render_probe'] = {'rendered': body.get('rendered'), 'bytes': body.get('bytes')}
        if not body.get('rendered'):
            fail('容器内浏览器渲染未生效')

    logout = session.post(base + '/api/auth/logout', headers=headers, timeout=20)
    report['logout'] = logout.status_code
    report['ok'] = True
    if args.output:
        args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(json.dumps(report, ensure_ascii=False))


if __name__ == '__main__':
    main()
