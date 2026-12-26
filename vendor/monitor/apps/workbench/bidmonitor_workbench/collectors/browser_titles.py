"""Resolve announcement links for SPAs whose rows only expose click handlers.

Ported from the desktop collector that was validated against these portals. The
profiles below are the only hosts we click; every click is a read-only title
control, never a "quote", "register" or "download" button, and the real URL is
recorded instead of being constructed from ids.

A host without a profile is never clicked: its channel must expose real hrefs or
the source stays ``needs_rule``/``needs_render``.
"""
import re
import time
from html import escape
from urllib.parse import urlsplit

from bs4 import BeautifulSoup

from . import egress, transport
from .probe import BLOCK_SIGNS
from ..storage.taxonomy import classify_notice

# host -> (title selector, required title prefix, click strategy)
PROFILES = {
    'ec.minmetals.com.cn': {'selector': 'a[href="javascript:;"]', 'prefix': '【', 'click': 'self'},
    'sgccetp.com.cn': {'selector': 'span.pad', 'prefix': '', 'click': 'self'},
    'srm.longi.com': {'selector': '.title.item', 'prefix': '', 'click': 'parent_button'},
    'xdsc.xcmg.com': {'selector': 'li.pt5.pb5', 'prefix': '', 'click': 'self'},
    'zbcg.jchc.cn': {'selector': 'div[style*="text-overflow: ellipsis"]', 'prefix': '', 'click': 'self'},
    'hgcg.hghngroup.com': {'selector': '.announce-title span', 'prefix': '', 'click': 'self'},
    'ebid.espic.com.cn': {'selector': 'a:has(.z-tender-title)', 'prefix': '', 'click': 'self'},
    'c.cnbm.com.cn': {'selector': '.trade-item.cursorPointer', 'prefix': '', 'click': 'self',
                      'title_selector': '.trade-title', 'hint_selector': '.trade-main',
                      'context_self': True},
    'nsrm.dongfang.com': {'selector': '.title-text span', 'prefix': '', 'click': 'script'},
    'scm.powerchina.cn': {'selector': '.field-item .item-con[onclick]', 'prefix': '', 'click': 'self'},
    'zjzcw.iccec.cn': {'selector': '.itemBox .workDynamics-item-title span.ellipsis[title]', 'prefix': '',
                       'click': 'self'},
}
TITLE_HINTS = ('采购', '招标', '公告', '中标', '成交', '招募', '询价')
RESTRICTED_ARGS = {'6'}
PUBLISHED_LABEL = re.compile(
    r'(?:发布时间|发布日期|公告日期|发布于)\s*[:：]?\s*(20\d{2}[-/.年]\d{1,2}[-/.月]\d{1,2})')


def profile_for(url):
    host = (urlsplit(url).hostname or '').removeprefix('www.')
    return PROFILES.get(host)


def page_signals(driver):
    return driver.execute_script(
        'return [document.readyState, document.querySelectorAll("a[href]").length, '
        'document.body ? document.body.innerText.length : 0]')


def page_blocked(html):
    """A verification or rate-limit page must never be stored as an announcement."""
    soup = BeautifulSoup(html or '', 'lxml')
    heading = ' '.join(node.get_text(' ', strip=True) for node in soup.select('title,h1,h2'))
    text = soup.get_text(' ', strip=True)
    return bool(BLOCK_SIGNS.search(heading)) or (len(text) < 3000 and bool(BLOCK_SIGNS.search(text[:3000])))


def read_title(element, host, profile=None):
    profile = profile or {}
    selector = profile.get('title_selector')
    if selector:
        try:
            node = element.find_element('css selector', selector)
            return (node.text or '').strip()
        except Exception:
            pass
    value = element.get_attribute('textContent') if host == 'nsrm.dongfang.com' else element.text
    return (value or '').strip()


def acceptable(host, text, profile, hint=''):
    if not 10 <= len(text) <= 200:
        return False
    prefix = profile.get('prefix') or ''
    if prefix and not text.startswith(prefix):
        return False
    probe = hint if profile.get('hint_selector') and hint else text
    # These portals' own row containers are already the announcement list; titles
    # such as "…技改项目-电气安装项目" carry no 采购/招标 word.
    if host in ('zjzcw.iccec.cn', 'c.cnbm.com.cn'):
        return True
    return any(word in probe for word in TITLE_HINTS)


def restricted(element, host):
    """Powerchina's own handler needs a login for clarifications and invitations."""
    if host != 'scm.powerchina.cn':
        return False
    args = re.findall(r"'([^']*)'", element.get_attribute('onclick') or '')
    return len(args) == 4 and (args[3] in RESTRICTED_ARGS or (args[3] == '2' and args[2] == '邀请'))


def build_row(url, title, context, source, published_at=''):
    """Build one row; never treat an arbitrary date (e.g. opening time) as publication."""
    if not published_at:
        match = PUBLISHED_LABEL.search(context or '')
        if match:
            from .detail import normalized_date
            published_at = normalized_date(match.group(1))
    if published_at:
        from .detail import normalized_date
        published_at = normalized_date(published_at)
    return {
        'title': title, 'url': url, 'published_at': published_at,
        'source': source['name'],
        'region': '' if source.get('province') in (None, '', '全国', '待核实') else source['province'],
        'notice_type': classify_notice(title),
        'evidence': {'layer': 'browser_click', 'channel_id': (source.get('rule_channel') or {}).get('id', '')},
    }


def resolve_titles(driver, url, source, stop=None, limit=80, wait=3.0):
    """Click each announcement title and record the URL it actually navigates to."""
    host = (urlsplit(url).hostname or '').removeprefix('www.')
    profile = PROFILES.get(host)
    if not profile:
        return [], 0
    selector = profile['selector']
    elements = driver.find_elements('css selector', selector)
    candidates, restricted_count, seen_text = [], 0, {}
    for element in elements:
        if restricted(element, host):
            restricted_count += 1
            continue
        text = read_title(element, host, profile)
        hint = ''
        if profile.get('hint_selector'):
            try:
                hint = (element.find_element('css selector', profile['hint_selector']).text or '').strip()
            except Exception:
                hint = ''
        if acceptable(host, text, profile, hint):
            occurrence = seen_text.get(text, 0)
            seen_text[text] = occurrence + 1
            candidates.append((text, occurrence))
    main = driver.current_window_handle
    rows, seen = [], set()
    unresolved = restricted_count + max(0, len(candidates) - limit)
    started = time.monotonic()
    consecutive_failures = 0
    for index, (text, occurrence) in enumerate(candidates[:limit]):
        if stop is not None and stop.is_set():
            break
        if time.monotonic() - started > 45 or consecutive_failures >= 3:
            unresolved += len(candidates[:limit]) - index
            break
        before = len(rows)
        handles = set(driver.window_handles)
        original_url = driver.current_url
        try:
            transport.acquire_host(host)
            matches = [item for item in driver.find_elements('css selector', selector)
                       if read_title(item, host, profile) == text]
            element = matches[occurrence] if occurrence < len(matches) else None
            if element is None:
                unresolved += 1
                continue
            context = element.text if profile.get('context_self') else element.find_element('xpath', '..').text
            title = element.get_attribute('title') or text
            if host == 'zjzcw.iccec.cn':
                card = element.find_element('xpath', 'ancestor::*[contains(@class,"itemBox")][1]')
                context = card.text
                heading = element.find_element('xpath',
                                               'ancestor::*[contains(@class,"workDynamics-item-title")][1]')
                category = heading.find_element('css selector', '.iconTitle').text
                title = '[' + category + ']' + title
            if profile['click'] == 'parent_button':
                element.find_element('xpath', '..').find_element('css selector', 'button').click()
            elif profile['click'] == 'script':
                driver.execute_script('arguments[0].click()', element)
            else:
                element.click()
            deadline = time.monotonic() + wait
            child = None
            while time.monotonic() < deadline:
                new_handles = set(driver.window_handles) - handles
                if new_handles:
                    child = next(iter(new_handles))
                    driver.switch_to.window(child)
                    # A detail tab opens blank first; wait for it to actually load.
                    tab_deadline = time.monotonic() + max(wait, 10)
                    while time.monotonic() < tab_deadline:
                        if urlsplit(driver.current_url).scheme in ('http', 'https'):
                            break
                        if stop is not None and stop.wait(0.2):
                            break
                        elif stop is None:
                            time.sleep(0.2)
                    break
                if driver.current_url not in (original_url, 'about:blank'):
                    break
                if stop is not None and stop.wait(0.2):
                    break
                elif stop is None:
                    time.sleep(0.2)
            actual = driver.current_url
            ready_deadline = time.monotonic() + 5
            while actual != original_url and time.monotonic() < ready_deadline:
                ready = driver.execute_script(
                    'return document.readyState !== "loading" && document.body && '
                    'document.body.innerText.trim().length > 0')
                if ready:
                    break
                if stop is not None and stop.wait(0.2):
                    break
                elif stop is None:
                    time.sleep(0.2)
                actual = driver.current_url
            try:
                egress.target_host_port(actual)
                valid_target = actual != original_url
            except ValueError:
                valid_target = False
            blocked = page_blocked(driver.page_source)
            if blocked:
                transport.record_host_cooldown(host, 3600)
            if not valid_target or blocked:
                unresolved += 1
            elif actual not in seen:
                seen.add(actual)
                rows.append(build_row(actual, title, context, source))
        except Exception:
            unresolved += 1
        finally:
            for handle in set(driver.window_handles) - handles:
                driver.switch_to.window(handle)
                driver.close()
            driver.switch_to.window(main)
            if driver.current_url != original_url:
                driver.back()
                for _ in range(15):
                    if driver.current_url == original_url and driver.find_elements('css selector', selector):
                        break
                    time.sleep(0.2)
        consecutive_failures = consecutive_failures + 1 if len(rows) == before else 0
    return rows, unresolved


def markup_for(row):
    """Debug helper: render one resolved row as the anchor markup the parsers expect."""
    return ('<li><a href="' + escape(row['url'], quote=True) + '">' + escape(row['title'])
            + '</a> ' + escape(row['published_at']) + '</li>')
