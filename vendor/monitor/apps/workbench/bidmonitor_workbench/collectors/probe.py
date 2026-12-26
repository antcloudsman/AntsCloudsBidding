"""Read-only probe and dry-run evidence for configuring a channel.

Nothing here writes to the database or changes a source. A probe fetches one
public page and reports what it can see; a dry run applies the candidate rule to
that page and returns the first rows plus coverage statistics.
"""
import re
from urllib.parse import urljoin, urlsplit

from bs4 import BeautifulSoup

from .generic import parse_listing

BLOCK_SIGNS = re.compile(r'访问频繁|请求过于频繁|安全验证|人机验证|验证码|访问被拒绝|Access Denied|Just a moment|verify you are human', re.I)
RENDER_SIGNS = ('__NUXT__', '__NEXT_DATA__', 'window.__INITIAL_STATE__', 'window.__PRELOADED_STATE__',
                'id="app"', "id='app'", 'id="root"', "id='root'")


def render_likely(html, soup, text):
    """A cheap signal, never a decision: short static body or a known SPA mount."""
    if len(text) < 200 and len(soup.select('a[href]')) < 5:
        return True
    if len(soup.select('a[href]')) <= 2 and any(sign in html for sign in RENDER_SIGNS):
        return True
    return any(sign in html for sign in RENDER_SIGNS) and len(text) < 600


def probe_html(html, final_url, source=None):
    source = source or {'name': '', 'province': '全国'}
    soup = BeautifulSoup(html, 'lxml')
    text = soup.get_text(' ', strip=True)
    host = (urlsplit(final_url).hostname or '').removeprefix('www.')
    anchors = soup.select('a[href]')
    same_host = []
    for anchor in anchors:
        href = (anchor.get('href') or '').strip()
        if not href or href.startswith(('#', 'javascript:', 'mailto:', 'tel:')):
            continue
        parsed = urlsplit(urljoin(final_url, href))
        if (parsed.hostname or '').removeprefix('www.') == host:
            same_host.append(anchor)
    rows = list(parse_listing(soup, final_url, source))
    return {
        'title': soup.title.get_text(' ', strip=True) if soup.title else '',
        'final_url': final_url,
        'bytes': len(html.encode('utf-8')),
        'text_length': len(text),
        'anchors': len(anchors),
        'candidate_rows': len(same_host),
        'dated_rows': len(rows),
        'needs_render': render_likely(html, soup, text),
        'blocked': bool(BLOCK_SIGNS.search(text[:3000])),
        'sample': [{'title': row['title'], 'url': row['url'], 'published_at': row['published_at']}
                   for row in rows[:10]],
    }


def dry_run(html, final_url, channel, source):
    """Apply a candidate rule to one page; return rows, statistics and warnings."""
    from .channels import parse_by_rules
    soup = BeautifulSoup(html, 'lxml')
    rows = parse_by_rules(soup, final_url, channel, source)
    dated = sum(bool(row['published_at']) for row in rows)
    warnings = []
    if not rows:
        warnings.append('规则在当前页面没有匹配到公告，请检查 row/link/detail_pattern')
    elif dated / len(rows) < 0.8:
        warnings.append(f'仅 {dated}/{len(rows)} 条带发布日期，日期选择器可能不对')
    return {
        'rows': len(rows),
        'dated': dated,
        'dated_ratio': round(dated / len(rows), 2) if rows else 0.0,
        'sample': [{key: row[key] for key in ('title', 'url', 'published_at', 'notice_type')}
                   for row in rows[:10]],
        'warnings': warnings,
    }


def probe_url(url, fetch=None):
    """Fetch one public page and probe it. Callers pass a fetch for tests."""
    from .detail import fetch_page
    html, final = (fetch or fetch_page)(url)
    return probe_html(html, final)
