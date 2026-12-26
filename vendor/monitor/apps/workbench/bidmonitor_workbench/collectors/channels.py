"""Rule-driven list parsing for configured channels.

A channel rule is the selector set verified against a public list page:

    {"url": "...", "list": {"row": "...", "link": "...", "title": "...",
                            "date": "...", "detail_pattern": "..."},
     "pagination": {"mode": "link|next|param|single|head_only", "max_pages": 3},
     "filters": {"require_date": true, "exclude_results": true}}

This module never guesses fields: a date comes from the configured node or an
explicit publication label, and a missing date drops the row unless the channel
allows undated notices. It returns the same row shape as the generic collector so
feeds and storage need no special case.
"""
import re
from datetime import datetime
from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit, urldefrag

from bs4 import BeautifulSoup

from .generic import DATE, NOISE, publication_stamp
from .notice_identity import notice_identity_url
from ..storage.availability import CHINA_TIME
from ..storage.taxonomy import RESULT_TYPES, classify_notice, is_result_notice

NEXT_LABEL = re.compile(r'^(?:下一页|下页|next(?:\s*page)?|[>›»]+)$', re.I)
PUBLICATION_LABEL = re.compile(r'(?:发布时间|发布日期|公告日期|发布于)\s*[:：]?\s*(' + DATE.pattern + ')')
PAGINATION_MODES = ('link', 'next', 'param', 'single', 'head_only')


def channel_config_problem(channel):
    """Return why a channel rule cannot be trusted, or '' when it is usable.

    Saved rules are also checked before parsing so a broken selector or regular
    expression can never silently widen (or narrow) what is collected.
    """
    if not isinstance(channel, dict):
        return '栏目配置必须是对象'
    config = channel.get('list')
    if config is None:
        config = {}
    if not isinstance(config, dict):
        return 'list 配置必须是对象'
    empty = BeautifulSoup('', 'lxml')
    for field in ('row', 'link', 'title', 'date'):
        selector = config.get(field)
        if selector in (None, ''):
            continue
        if not isinstance(selector, str):
            return f'list.{field} 选择器必须是字符串'
        try:
            empty.select(selector)
        except Exception:
            return f'list.{field} CSS 选择器无效：{selector[:80]}'
    pattern = config.get('detail_pattern')
    if pattern not in (None, ''):
        if not isinstance(pattern, str):
            return 'list.detail_pattern 必须是正则字符串'
        try:
            re.compile(pattern)
        except re.error as error:
            return f'list.detail_pattern 正则无效：{error}'
    filters = channel.get('filters')
    if filters is None:
        filters = {}
    if not isinstance(filters, dict):
        return 'filters 配置必须是对象'
    excludes = filters.get('exclude_patterns')
    if excludes not in (None, ''):
        if not isinstance(excludes, (list, tuple)):
            return 'filters.exclude_patterns 必须是正则字符串列表'
        for item in excludes:
            if not isinstance(item, str):
                return 'filters.exclude_patterns 必须是正则字符串列表'
            try:
                re.compile(item)
            except re.error as error:
                return f'filters.exclude_patterns 正则无效：{error}'
    # Discovery/list collection always excludes award, contract and acceptance
    # notices globally (see feeds.collect_source). A channel rule that asks for
    # the opposite can never be honoured and would silently collect nothing.
    if 'exclude_results' in filters and not filters.get('exclude_results'):
        return ('filters.exclude_results=false 与全局搜索排除结果类公告的契约冲突；'
                '中标/成交/合同/验收等结果类公告不会进入发现列表')
    for label, value in (('filters.notice_types', filters.get('notice_types')),
                         ('notice_types', channel.get('notice_types'))):
        if value in (None, ''):
            continue
        if isinstance(value, (str, bytes)) or not isinstance(value, (list, tuple, set, frozenset)):
            return f'{label} 必须是公告类型列表'
        conflicting = [item for item in value if isinstance(item, str) and item in RESULT_TYPES]
        if conflicting:
            return (f'{label} 含结果类公告（{"、".join(dict.fromkeys(conflicting))}），'
                    '与全局搜索排除结果类公告的契约冲突；请改为仅含非结果类公告类型')
    pagination = channel.get('pagination')
    if pagination is None:
        pagination = {}
    if not isinstance(pagination, dict):
        return 'pagination 配置必须是对象'
    mode = pagination.get('mode') or 'link'
    if mode not in PAGINATION_MODES:
        return f'pagination.mode 无效：{str(mode)[:30]}'
    max_pages = pagination.get('max_pages')
    if max_pages not in (None, ''):
        if isinstance(max_pages, bool):
            return 'pagination.max_pages 必须是 1–20 的整数'
        try:
            pages = int(max_pages)
        except (TypeError, ValueError):
            return 'pagination.max_pages 必须是 1–20 的整数'
        if not 1 <= pages <= 20 or (isinstance(max_pages, float) and max_pages != pages):
            return 'pagination.max_pages 必须是 1–20 的整数'
    if mode == 'next':
        template = pagination.get('next')
        if not isinstance(template, str) or not template.strip() or '{page}' not in template:
            return 'pagination.next 模板必须包含 {page} 占位符'
        if len(template) > 2000:
            return 'pagination.next 模板过长'
    schedule = channel.get('schedule')
    if schedule is not None and not isinstance(schedule, dict):
        return 'schedule 配置必须是对象'
    if isinstance(schedule, dict) and schedule.get('interval_minutes') not in (None, ''):
        raw = schedule['interval_minutes']
        if isinstance(raw, bool):
            return 'schedule.interval_minutes 必须是 0 或 5–1440 的整数'
        try:
            interval = int(raw)
        except (TypeError, ValueError):
            return 'schedule.interval_minutes 必须是 0 或 5–1440 的整数'
        if not (interval == 0 or 5 <= interval <= 1440):
            return 'schedule.interval_minutes 必须是 0 或 5–1440 的整数'
    return ''


def validate_channel_config(channel):
    """Raise ValueError when the channel rule set is invalid (save-time gate)."""
    problem = channel_config_problem(channel)
    if problem:
        raise ValueError(f'栏目规则无效：{problem}')
    return True


def _element(row, selector):
    if not selector or selector == ':scope':
        return row
    return row.select_one(selector)


def row_title(row, link, config):
    selector = config.get('title')
    node = _element(row, selector) if selector else link
    if node is None:
        return ''
    return re.sub(r'\s+', ' ', (node.get('title') or node.get_text(' ', strip=True))).strip()


def row_date(row, config):
    """Return (stamp, source). Never takes the first unrelated date on the row."""
    selector = config.get('date')
    if selector:
        node = _element(row, selector)
        text = node.get_text(' ', strip=True) if node else ''
        return publication_stamp(text), 'selector' if text else ''
    text = row.get_text(' ', strip=True)[:400]
    match = PUBLICATION_LABEL.search(text)
    return (publication_stamp(match[1]), 'label') if match else ('', '')


def _future(stamp):
    return bool(stamp) and stamp[:10] > datetime.now(CHINA_TIME).date().isoformat()


def parse_by_rules(html, final_url, channel, source):
    """Parse one list page with the channel's selectors; no network, no database."""
    problem = channel_config_problem(channel)
    if problem:
        from .feeds import FeedUnavailable
        raise FeedUnavailable(f'栏目规则无效，需核对选择器或配置：{problem}', 'needs_rule')
    soup = html if isinstance(html, BeautifulSoup) else BeautifulSoup(html, 'lxml')
    channel = channel or {}
    config = channel.get('list') or {}
    filters = channel.get('filters') or {}
    row_selector = config.get('row')
    if not row_selector:
        return []
    # Invalid patterns were rejected above; never silently drop the filter.
    detail_pattern = re.compile(config['detail_pattern']) if config.get('detail_pattern') else None
    base_host = (urlsplit(final_url).hostname or '').removeprefix('www.')
    include = [word for word in (filters.get('title_include') or []) if word]
    excludes = [re.compile(word) for word in (filters.get('exclude_patterns') or []) if word] or [NOISE]
    require_date = filters.get('require_date', True)
    exclude_results = filters.get('exclude_results', True)
    wanted = set(filters.get('notice_types') or channel.get('notice_types') or ())
    rows, seen = [], set()
    for row in soup.select(row_selector):
        link = _element(row, config.get('link', 'a[href]'))
        if link is None or not link.get('href'):
            continue
        href = link['href'].strip()
        if not href or href.startswith('#') or href.lower().startswith(('javascript:', 'mailto:', 'tel:')):
            continue
        url = urljoin(final_url, href)
        if not urlsplit(url).fragment.startswith(('/', '!/')):
            url = urldefrag(url)[0]
        parsed = urlsplit(url)
        if parsed.scheme not in ('http', 'https'):
            continue
        if (parsed.hostname or '').removeprefix('www.') != base_host:
            continue
        if parsed.username is not None or parsed.password is not None:
            continue
        if detail_pattern and not detail_pattern.search(parsed.path + ('?' + parsed.query if parsed.query else '')):
            continue
        title = row_title(row, link, config)
        if not 8 <= len(title) <= 500:
            continue
        if include and not any(word in title for word in include):
            continue
        if any(pattern.search(title) for pattern in excludes):
            continue
        notice_type = classify_notice(title)
        if wanted and notice_type not in wanted:
            continue
        if exclude_results and is_result_notice(title, notice_type):
            continue
        published_at, date_source = row_date(row, config)
        if _future(published_at):
            published_at = ''
        if require_date and not published_at:
            continue
        identity = notice_identity_url(url)
        if identity in seen:
            continue
        seen.add(identity)
        rows.append(dict(
            title=title, url=url, published_at=published_at,
            source=source['name'],
            region='' if source.get('province') in (None, '', '全国', '待核实') else source['province'],
            notice_type=notice_type,
            evidence={'channel_id': channel.get('id', ''),
                      'layer': 'rules',
                      'date_source': date_source,
                      'title_source': 'selector' if config.get('title') else 'link'}))
    return rows


def _next_candidate(soup, final_url, channel, page_index):
    """Build the next page URL without applying the max_pages limit."""
    pagination = (channel or {}).get('pagination') or {}
    mode = pagination.get('mode', 'link')
    if mode == 'param':
        name = pagination.get('param') or 'page'
        parsed = urlsplit(final_url)
        query = [(key, value) for key, value in parse_qsl(parsed.query, keep_blank_values=True) if key != name]
        query.append((name, str(page_index + 1)))
        return parsed._replace(query=urlencode(query)).geturl()
    if mode == 'next':
        template = pagination.get('next') or ''
        return template.replace('{page}', str(page_index + 1)) if isinstance(template, str) and '{page}' in template else ''
    if mode != 'link':
        return ''
    host = (urlsplit(final_url).hostname or '').removeprefix('www.')
    for anchor in soup.select('a[href]'):
        label = anchor.get_text(' ', strip=True)
        if not NEXT_LABEL.match(label) and 'next' not in (anchor.get('rel') or ()):
            continue
        if any(node.has_attr('disabled') or node.get('aria-disabled') == 'true'
               for node in (anchor, anchor.parent) if node is not None):
            continue
        href = anchor['href'].strip()
        if not href or href.startswith('#'):
            continue
        candidate = urldefrag(urljoin(final_url, href))[0]
        parsed = urlsplit(candidate)
        if parsed.scheme not in ('http', 'https'):
            continue
        if (parsed.hostname or '').removeprefix('www.') != host:
            continue
        if candidate != urldefrag(final_url)[0]:
            return candidate
    return ''


def next_page_url(soup, final_url, channel, page_index):
    """Return the next page URL allowed by the channel's pagination mode and max_pages."""
    pagination = (channel or {}).get('pagination') or {}
    mode = pagination.get('mode', 'link')
    try:
        max_pages = int(pagination.get('max_pages') or 3)
    except (TypeError, ValueError):
        max_pages = 3
    if mode in ('single', 'head_only') or page_index >= max_pages:
        return ''
    return _next_candidate(soup, final_url, channel, page_index)


def pagination_state(soup, final_url, channel, page_index):
    """Return (next_url, has_more): has_more is False only when the list truly ended.

    ``next_url`` is empty when the channel's max_pages cap is reached, while
    ``has_more`` stays True so callers can report truncation rather than a
    natural end of the list.
    """
    pagination = (channel or {}).get('pagination') or {}
    mode = pagination.get('mode', 'link')
    if mode in ('single', 'head_only'):
        return '', False
    candidate = _next_candidate(soup, final_url, channel, page_index)
    if not candidate:
        return '', False
    try:
        max_pages = int(pagination.get('max_pages') or 3)
    except (TypeError, ValueError):
        max_pages = 3
    if page_index >= max_pages:
        return '', True
    return candidate, True


def click_titles(final_url, source, stop, channel):
    """Resolve clickable titles for the known SPA portals; never for other hosts."""
    from .browser_titles import profile_for
    if not profile_for(final_url):
        return [], 0, ''
    from .browser import RenderUnavailable, click_title_rows
    try:
        rows, unresolved = click_title_rows(final_url, source, stop)
    except RenderUnavailable as error:
        return [], 0, str(error)
    if (channel.get('filters') or {}).get('require_date', True):
        rows = [row for row in rows if row.get('published_at')]
    return rows, unresolved, ''


def render_mode(channel):
    """'never' | 'auto' | 'always'; a dict form is accepted for older configs."""
    value = (channel or {}).get('render')
    if isinstance(value, dict):
        value = value.get('mode')
    return value if value in ('never', 'auto', 'always') else 'never'


def collect_by_rules(source, stop, pages, html_fetch, render_fetch=None):
    """Walk a configured channel and return the standard collector result."""
    from .browser import RenderUnavailable
    from .feeds import FeedUnavailable

    channel = source.get('rule_channel') or {}
    problem = channel_config_problem(channel)
    if problem:
        raise FeedUnavailable(f'栏目规则无效，需核对选择器或配置：{problem}', 'needs_rule')
    mode = render_mode(channel)
    entry = channel.get('url') or source.get('list_url') or source['url']
    visited, seen, rows = set(), set(), []
    warnings, current, read = [], entry, 0
    rendered = set()
    pagination = channel.get('pagination') or {}
    page_mode = pagination.get('mode', 'link')
    try:
        max_pages = int(pagination.get('max_pages') or 3)
    except (TypeError, ValueError):
        max_pages = 3

    def read_page(url):
        if mode == 'always':
            if render_fetch is None:
                raise FeedUnavailable('该栏目要求浏览器渲染，但当前入口未启用渲染通道', 'needs_render')
            try:
                return render_fetch(url)
            except RenderUnavailable as error:
                raise FeedUnavailable(str(error), 'needs_render') from None
        return html_fetch(url)

    try:
        while current and not stop.is_set():
            if read >= pages:
                break
            if read and stop.wait(1):
                break
            if current in visited:
                warnings.append('栏目分页出现循环，已停止')
                break
            visited.add(current)
            html, final = read_page(current)
            soup = BeautifulSoup(html, 'lxml')
            page_rows = parse_by_rules(soup, final, channel, source)
            if not page_rows and mode == 'auto' and current not in rendered and render_fetch is not None:
                rendered.add(current)
                try:
                    html, final = render_fetch(current)
                except RenderUnavailable as error:
                    warnings.append(str(error))
                else:
                    soup = BeautifulSoup(html, 'lxml')
                    page_rows = parse_by_rules(soup, final, channel, source)
            if not page_rows and mode in ('auto', 'always'):
                click_rows, unresolved, note = click_titles(final, source, stop, channel)
                if click_rows:
                    page_rows = click_rows
                if note:
                    warnings.append(note)
                elif unresolved:
                    warnings.append(f'{unresolved} 个可见标题未能解析到独立详情链接，可能漏采')
            for row in page_rows:
                identity = notice_identity_url(row['url'])
                if identity in seen:
                    continue
                seen.add(identity)
                rows.append(row)
            read += 1
            if page_mode in ('single', 'head_only'):
                current = ''
                break
            candidate = _next_candidate(soup, final, channel, read)
            if not candidate:
                current = ''
                break
            if read >= max_pages:
                warnings.append(f'已达到栏目最大页数 {max_pages}，后续分页未读取')
                current = candidate
                break
            current = candidate
    except ValueError as error:
        if not rows:
            raise
        warnings.append(str(error))
    if not rows and not stop.is_set():
        raise FeedUnavailable('栏目规则未匹配到公告，需核对选择器或原站结构', 'needs_rule')
    return dict(rows=rows, warnings=warnings, blocked=False, truncated=bool(current),
                empty_ok=False, list_url=entry, coverage='window',
                message=f'规则读取 {read} 页，收录 {len(rows)} 条；'
                        + ('已达栏目最大页数上限，' if current and read >= max_pages else '')
                        + '当前列表窗口，非历史全量')
