"""Optional browser rendering for public list pages.

Only the pages an operator explicitly enables per channel are rendered. The
session is shared, serial and restarted after a crash, mirroring the desktop
implementation that already worked against these portals: same UA pool, same
automation flags, same read-only usage. Nothing here clicks, types or logs in.
"""
import logging
import os
import random
import threading
import time
from urllib.parse import urlsplit

from . import egress, transport

try:
    from selenium import webdriver
    from selenium.webdriver.chrome.options import Options
    from selenium.webdriver.chrome.service import Service
    from selenium.common.exceptions import TimeoutException, WebDriverException
    SELENIUM_AVAILABLE = True
    IMPORT_ERROR = None
except ImportError as error:  # pragma: no cover - depends on the installation
    SELENIUM_AVAILABLE = False
    IMPORT_ERROR = str(error)

try:  # optional: a system chrome/chromedriver makes this unnecessary
    from webdriver_manager.chrome import ChromeDriverManager
except ImportError:  # pragma: no cover
    ChromeDriverManager = None

USER_AGENTS = (
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:121.0) Gecko/20100101 Firefox/121.0',
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
)
RENDER_WAIT = 8.0
HONEST_UA = 'BidMonitor/2.3 (+https://github.com/zhiqianzheng/BidMonitor-AI)'
_lock = threading.RLock()
_driver = None
_audit = None


class RenderUnavailable(RuntimeError):
    """Rendering was requested but the installation cannot provide it."""


def stealth_enabled(environ=None):
    """`BIDMONITOR_STEALTH=0` is the global kill switch for UA/automation masking."""
    environ = os.environ if environ is None else environ
    return environ.get('BIDMONITOR_STEALTH', '1') != '0'


def set_audit(callback):
    """Record one render attempt in the account audit log."""
    global _audit
    _audit = callback


def _reason(kind):
    return kind if stealth_enabled() else kind + '_no_stealth'


def _record(host, reason):
    if _audit is not None:
        try:
            _audit(host, reason)
        except Exception:
            logging.getLogger('bidmonitor.browser').exception('render_audit_failed')


def _browser_proxy_arguments(environ=None):
    """Force all Chrome traffic through the controlled egress guard/operator proxy."""
    proxy = egress.browser_proxy_url(environ)
    return [
        f'--proxy-server={proxy}',
        # Chrome otherwise bypasses proxies for localhost; every request must pass the guard.
        '--proxy-bypass-list=<-loopback>',
        '--disable-quic',
        '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
    ]


def _create_driver(timeout):
    stealth = stealth_enabled()
    options = Options()
    options.add_argument('--headless=new')
    options.add_argument('--window-size=1920,1080')
    options.add_argument('--disable-extensions')
    if stealth:
        options.add_argument('--disable-blink-features=AutomationControlled')
        options.add_experimental_option('excludeSwitches', ['enable-automation'])
        options.add_experimental_option('useAutomationExtension', False)
    else:
        options.add_argument(f'--user-agent={HONEST_UA}')
    if os.environ.get('BIDMONITOR_CHROME_NO_SANDBOX') == '1':
        # Containers run as root without the kernel namespaces Chrome expects.
        options.add_argument('--no-sandbox')
        options.add_argument('--disable-dev-shm-usage')
    options.page_load_strategy = 'eager'
    driver = None
    try:
        for argument in _browser_proxy_arguments():
            options.add_argument(argument)
        try:
            driver = webdriver.Chrome(options=options)
        except WebDriverException:
            if ChromeDriverManager is None:
                raise
            driver = webdriver.Chrome(service=Service(ChromeDriverManager().install()), options=options)
        if stealth:
            user_agent = driver.execute_script('return navigator.userAgent').replace('HeadlessChrome/', 'Chrome/')
            driver.execute_cdp_cmd('Network.setUserAgentOverride', {'userAgent': user_agent})
            driver.execute_cdp_cmd('Page.addScriptToEvaluateOnNewDocument', {
                'source': "Object.defineProperty(navigator, 'webdriver', {get: () => undefined})"
            })
        driver.set_page_load_timeout(timeout)
        return driver
    except Exception as error:
        logging.getLogger('bidmonitor.browser').error('Chrome启动失败: %s', error)
        if driver:
            try:
                driver.quit()
            except Exception:
                pass
        return None


def _get_driver(timeout=30):
    global _driver
    if _driver is not None:
        try:
            _driver.execute_script('return 1')
        except Exception:
            close()
    if _driver is None:
        _driver = _create_driver(timeout)
    return _driver


def close():
    global _driver
    with _lock:
        driver, _driver = _driver, None
        if driver:
            try:
                driver.quit()
            except Exception:
                pass


def _wait_ready(driver, wait, stop=None):
    """Wait until the link count stops changing; SPA lists render well after load."""
    deadline = time.monotonic() + wait
    previous, stable = None, 0
    while time.monotonic() < deadline:
        if stop is not None and stop.wait(0.5):
            break
        elif stop is None:
            time.sleep(0.5)
        try:
            signature = driver.execute_script(
                'return [document.readyState, document.querySelectorAll("a[href]").length]')
        except Exception:
            return
        stable = stable + 1 if signature == previous and signature[1] > 0 else 0
        previous = signature
        if stable >= 3:
            return


def click_title_rows(url, source, stop=None, limit=80, wait=RENDER_WAIT):
    """Open a configured portal list and resolve the URLs behind its click handlers."""
    from .browser_titles import profile_for, resolve_titles
    egress.validate_public_target(url)
    profile = profile_for(url)
    if not profile:
        return [], 0
    if not SELENIUM_AVAILABLE:
        raise RenderUnavailable('本机未安装 Selenium，无法点击解析公告标题')
    with _lock:
        driver = _get_driver()
        if driver is None:
            raise RenderUnavailable('Chrome 或驱动启动失败，无法点击解析公告标题')
        host = (urlsplit(url).hostname or '').removeprefix('www.')
        try:
            transport.acquire_host(host)
        except transport.SourceConnectionCooldown as error:
            raise RenderUnavailable(str(error)) from None
        _record(host, _reason('click_titles'))
        # A previous portal can leave the shared session on its own route; reset first.
        for attempt in range(2):
            try:
                driver.get('about:blank')
                driver.get(url)
            except TimeoutException:
                driver.execute_script('window.stop()')
            target_url = driver.current_url
            if urlsplit(target_url).scheme in ('http', 'https'):
                try:
                    egress.validate_public_target(target_url)
                except ValueError:
                    raise RenderUnavailable('浏览器跳转到非公开或无效地址，已阻止') from None
            if (urlsplit(driver.current_url).hostname or '') == (urlsplit(url).hostname or ''):
                break
        # List panels sometimes mount late; a selector with zero hits is worth waiting for.
        for _ in range(3):
            _wait_ready(driver, wait, stop)
            if driver.find_elements('css selector', profile['selector']):
                break
            if stop is not None and stop.is_set():
                break
        return resolve_titles(driver, url, source, stop=stop, limit=limit)


def rendered_page(url, *, wait=RENDER_WAIT, stop=None):
    """Return (html, final_url) after the list has rendered; raise RenderUnavailable."""
    if not SELENIUM_AVAILABLE:
        raise RenderUnavailable('本机未安装 Selenium，无法使用浏览器渲染')
    egress.validate_public_target(url)
    host = (urlsplit(url).hostname or '').removeprefix('www.')
    with _lock:
        try:
            transport.acquire_host(host)
        except transport.SourceConnectionCooldown as error:
            raise RenderUnavailable(str(error)) from None
        driver = _get_driver()
        if driver is None:
            raise RenderUnavailable('Chrome 或驱动启动失败，无法使用浏览器渲染')
        _record(host, _reason('channel_render'))
        try:
            driver.get(url)
        except TimeoutException:
            driver.execute_script('window.stop()')
        deadline = time.monotonic() + wait
        previous, stable = None, 0
        while time.monotonic() < deadline:
            if stop is not None and stop.wait(0.5):
                break
            elif stop is None:
                time.sleep(0.5)
            signature = driver.execute_script(
                'return [document.readyState, document.querySelectorAll("a[href]").length]')
            stable = stable + 1 if signature == previous and signature[1] > 0 else 0
            previous = signature
            if stable >= 3:
                break
        final_url = driver.current_url
        try:
            egress.validate_public_target(final_url)
        except ValueError:
            raise RenderUnavailable('浏览器跳转到非公开或无效地址，已阻止') from None
        return driver.page_source, final_url
