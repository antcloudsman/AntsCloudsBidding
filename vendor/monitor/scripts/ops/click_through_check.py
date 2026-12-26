"""Live point check for the click-through portals.

Runs inside a browser-capable image (``bidmonitor-ai:runtime-browser``) against the
real sites listed in ``click_through_checklist.json``: opens the list page, clicks a
few announcement titles, records how many real detail URLs came back.

This is the only automated check that touches external portals; it is bounded
(``--limit`` clicks per site), sequential and spaced out.
"""
import argparse
import json
import threading
import time
from pathlib import Path

from apps.workbench.bidmonitor_workbench.collectors import browser

DEFAULT_LIST = Path(__file__).with_name('click_through_checklist.json')


LOGIN_PATHS = ('/login', '/logon', '/signin', '/passport', 'logonaction')
LOGIN_TEXT = ('请登录', '用户登录', '账号登录')


def login_gate(final_url, html):
    """A detail list behind a login wall is not a selector problem."""
    lowered = (final_url or '').lower().split('?')[0]
    if any(marker in lowered for marker in LOGIN_PATHS):
        return True
    if '#/login' in lowered or '#/logon' in lowered:
        return True
    head = html[:20000].lower()
    return 'type="password"' in head or any(word in head for word in LOGIN_TEXT)


def check_one(entry, limit, stop):
    started = time.monotonic()
    source = {'name': entry['name'], 'province': '全国', 'url': entry['url'],
              'rule_channel': {'id': entry['id'], 'filters': {'require_date': False}}}
    record = {'id': entry['id'], 'host': entry['host'], 'url': entry['url'],
              'expected_candidates': entry['expected_candidates'],
              'expected_resolved': entry['expected_resolved']}
    try:
        html, final = browser.rendered_page(entry['url'], wait=12)
        record['final_url'] = final
        if login_gate(final, html):
            record.update(resolved=0, unresolved=0, candidates=0, verdict='blocked_login',
                          error='落地页进入登录或单点登录，详情需要账号')
            record['seconds'] = round(time.monotonic() - started, 1)
            return record
        rows, unresolved = browser.click_title_rows(entry['url'], source, stop, limit=limit, wait=entry.get('render_wait_seconds', 8))
        record.update(resolved=len(rows), unresolved=unresolved,
                      candidates=len(rows) + unresolved,
                      sample=[row['url'] for row in rows[:3]])
    except browser.RenderUnavailable as error:
        record.update(error=f'渲染不可用：{error}', resolved=0, unresolved=0, candidates=0)
    except Exception as error:
        record.update(error=f'{type(error).__name__}: {str(error)[:200]}', resolved=0,
                      unresolved=0, candidates=0)
    record['seconds'] = round(time.monotonic() - started, 1)
    if record.get('error'):
        record['verdict'] = 'error'
    elif record['resolved'] >= entry['expected_resolved']:
        record['verdict'] = 'pass'
    elif record['candidates'] > 0:
        record['verdict'] = 'degraded'
    else:
        record['verdict'] = 'fail'
    return record


def diagnose(entry, limit):
    """Report what the page actually offers without clicking anything."""
    from apps.workbench.bidmonitor_workbench.collectors.browser_titles import profile_for
    profile = profile_for(entry['url']) or {}
    html, final = browser.rendered_page(entry['url'], wait=12)
    from bs4 import BeautifulSoup
    soup = BeautifulSoup(html, 'lxml')
    selector = profile.get('selector', '')
    hits = soup.select(selector) if selector else []
    anchors = soup.select('a[href]')
    text = soup.get_text(' ', strip=True)
    return {'id': entry['id'], 'host': entry['host'], 'final_url': final,
            'title': soup.title.get_text(' ', strip=True)[:80] if soup.title else '',
            'selector': selector, 'selector_hits': len(hits),
            'anchors': len(anchors),
            'login_hint': any(word in text for word in ('登录', '注册', 'Sign in', '请先登录')),
            'anchor_sample': [anchor.get_text(' ', strip=True)[:40] for anchor in anchors[:8]],
            'hit_sample': [hit.get_text(' ', strip=True)[:40] for hit in hits[:5]]}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--checklist', type=Path, default=DEFAULT_LIST)
    parser.add_argument('--limit', type=int, default=3, help='每个站点最多点击的标题数')
    parser.add_argument('--timeout', type=int, default=90, help='单个站点的兜底超时（秒）')
    parser.add_argument('--gap', type=float, default=3.0, help='站点之间的间隔（秒）')
    parser.add_argument('--only', default='', help='只测某个 id，逗号分隔')
    parser.add_argument('--diagnose', action='store_true', help='只输出页面结构，不点击')
    parser.add_argument('--output', type=Path)
    args = parser.parse_args()
    entries = json.loads(args.checklist.read_text(encoding='utf-8'))
    wanted = {name.strip() for name in args.only.split(',') if name.strip()}
    if wanted:
        entries = [entry for entry in entries if entry['id'] in wanted]
    if args.diagnose:
        report = {'checked_at': time.strftime('%Y-%m-%dT%H:%M:%S%z'),
                  'items': [diagnose(entry, args.limit) for entry in entries]}
        browser.close()
        print(json.dumps(report, ensure_ascii=False, indent=2))
        if args.output:
            args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
        return
    stop = threading.Event()
    results = []
    for index, entry in enumerate(entries):
        if index:
            time.sleep(args.gap)
        holder = {}

        def work(item=entry):
            holder['value'] = check_one(item, args.limit, stop)

        thread = threading.Thread(target=work, daemon=True)
        started = time.monotonic()
        thread.start()
        thread.join(entry.get('timeout_seconds', args.timeout))
        if thread.is_alive():
            record = {'id': entry['id'], 'host': entry['host'], 'url': entry['url'],
                      'verdict': 'timeout', 'seconds': round(time.monotonic() - started, 1),
                      'resolved': 0, 'candidates': 0,
                      'error': f"超过 {entry.get('timeout_seconds', args.timeout)} 秒未完成"}
            browser.close()
        else:
            record = holder.get('value') or {'id': entry['id'], 'verdict': 'error', 'error': '无结果'}
        results.append(record)
        print(json.dumps(record, ensure_ascii=False), flush=True)
    browser.close()
    summary = {verdict: sum(1 for row in results if row['verdict'] == verdict)
               for verdict in ('pass', 'degraded', 'blocked_login', 'fail', 'timeout', 'error')}
    report = {'checked_at': time.strftime('%Y-%m-%dT%H:%M:%S%z'), 'limit': args.limit,
              'summary': summary, 'items': results}
    if args.output:
        args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
    print(json.dumps({'summary': summary}, ensure_ascii=False))
    raise SystemExit(0 if summary['pass'] + summary['blocked_login'] == len(results) else 1)


if __name__ == '__main__':
    main()


