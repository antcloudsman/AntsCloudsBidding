"""Wave2 frontend contract + temporary-server/headless-Chromium checks (task-19).

Static / Node-sandbox tests pin the frontend contracts:
* awards nav/page/route/loadAwardsPage are admin/operator only, other roles fall back to #search;
* Guizhou auxiliary-source identification prefers backend ``profile_scheduled`` and falls back to
  id/channel/province rules, with an explanatory tag and top-of-list notice.

The optional browser test starts a throw-away workbench on a random loopback port with temporary
SQLite files (never touching the running 8766 instance) and re-checks the Wave1 repairs plus the
new admin/operator/member permission behaviour in headless Chromium.
"""
from __future__ import annotations

import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlsplit

try:
    import pytest
except ImportError:  # Docker/CI unittest discovery may not install pytest
    pytest = None

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

WEB = ROOT / "apps" / "workbench" / "bidmonitor_workbench" / "web"
ASSETS = WEB / "assets"
APP = (ASSETS / "app.js").read_text(encoding="utf-8")
AWARDS = (ASSETS / "awards.js").read_text(encoding="utf-8")
HTML = (WEB / "index.html").read_text(encoding="utf-8")
APP_CSS = (ASSETS / "app.css").read_text(encoding="utf-8")
NODE = shutil.which("node")


def run_node(script: str) -> str:
    assert NODE, "node is required to execute front-end contract checks"
    completed = subprocess.run(
        [NODE, "-e", script], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30
    )
    assert completed.returncode == 0, completed.stderr
    return completed.stdout


def _awards_env(role: str, *, calls: list[str]) -> str:
    """Build a VM harness for awards.js with a fake DOM keyed by selector."""
    return f"""
const vm = require('vm');
const src = fs.readFileSync({json.dumps(str(ASSETS / 'awards.js'))}, 'utf8');
function node() {{
  return {{ value: '', innerHTML: '', textContent: '', hidden: false, disabled: false, checked: false,
           addEventListener() {{}}, classList: {{ add() {{}}, remove() {{}}, toggle() {{}} }} }};
}}
const els = new Map();
const document = {{
  readyState: 'complete', addEventListener() {{}},
  body: {{ dataset: {{ role: {json.dumps(role)} }} }},
  querySelector(selector) {{
    if (!els.has(selector)) els.set(selector, node());
    return els.get(selector);
  }},
}};
const ctx = {{
  window: {{ workbenchCurrentRole: () => {json.dumps(role)} }}, document, URL, URLSearchParams, Intl, Date,
  Number, String, Math, Promise, console,
  api: async (path) => {{
    calls.push(path);
    if (path.includes('/search?')) return {{ items: [], total: 0 }};
    return {{ notice_count: 0, entry_count: 0, total_amount_cents: 0, top_suppliers: [] }};
  }},
}};
vm.createContext(ctx);
vm.runInContext(src, ctx);
const internals = ctx.window.awardsInternals;
"""


def test_javascript_syntax_wave2():
    if not NODE:
        pytest.skip("node is not installed")
    for name in ("app.js", "awards.js", "collection-ops.js"):
        completed = subprocess.run(
            [NODE, "--check", str(ASSETS / name)],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30,
        )
        assert completed.returncode == 0, f"{name}: {completed.stderr}"


def test_awards_nav_page_and_route_are_admin_operator_only():
    assert '<a href="#awards" data-page="awards" class="awards-only">' in HTML
    assert '<section class="page awards-only" id="page-awards">' in HTML
    # Only member/viewer are hidden; admin and operator remain visible.
    assert 'body[data-role="member"] .awards-only,body[data-role="viewer"] .awards-only{display:none!important}' in APP_CSS
    assert 'body[data-role="admin"] .awards-only' not in APP_CSS
    assert 'body[data-role="operator"] .awards-only' not in APP_CSS
    # Router guard: falls back to #search with a toast, analogous to collection-ops.
    assert "const opsAllowed = ['admin','operator'].includes(currentAccount?.role);" in APP
    assert "const awardsDenied = hash === 'awards' && !opsAllowed;" in APP
    assert "state.page = showAlerts ? 'settings' : (awardsDenied || opsDenied) ? 'search' : valid ? hash : 'search';" in APP
    route_fn = APP[APP.index("async function route()"): APP.index("function navigateProject(")]
    assert "if (awardsDenied) {" in route_fn
    assert "if (location.hash === '#awards') history.replaceState(null, '', '#search');" in route_fn
    assert "toast('当前账号无权访问「中标分析」，已返回标讯搜索', true);" in route_fn
    # Role changes while on awards rerun the guarded route.
    assert "if (['collection-ops','awards'].includes(state.page) && !['admin','operator'].includes(currentAccount.role)) await route();" in APP
    assert "window.workbenchCurrentRole = () => currentAccount?.role || '';" in APP
    assert "if (!roleAllowed()) {" in AWARDS
    guard = AWARDS[AWARDS.index("async function loadAwardsPage()"): AWARDS.index("const seq = ++state.seq;")]
    assert "clearResults('当前账号无权访问「中标分析」，请使用管理员或来源运营账号。');" in guard
    assert "return false;" in guard


def test_load_awards_page_guard_blocks_member_and_allows_admin_operator():
    if not NODE:
        pytest.skip("node is not installed")
    # Member/viewer: guard clears every derived view and never calls the awards API.
    for role in ("member", "viewer"):
        out = run_node(
            "const fs=require('fs');\n"
            + _awards_env(role, calls=[]).replace("const els = new Map();", "const calls = [];\nconst els = new Map();")
            + "const allowed=internals.roleAllowed();\n"
            + "ctx.window.loadAwardsPage().then(result=>console.log(JSON.stringify({allowed,result,calls,"
            + "error:els.get('#awardsError').textContent,errorHidden:els.get('#awardsError').hidden,"
            + "results:els.get('#awardsResults').innerHTML,count:els.get('#awardsCount').textContent,"
            + "prev:els.get('#awardsPrev').disabled,next:els.get('#awardsNext').disabled})));\n"
        )
        values = json.loads(out.strip().splitlines()[-1])
        assert values["allowed"] is False
        assert values["result"] is False
        assert values["calls"] == []
        assert "无权访问「中标分析」" in values["error"]
        assert values["errorHidden"] is False
        assert values["results"] == "" and values["count"] == ""
        assert values["prev"] is True and values["next"] is True

    # Admin/operator: guard allows and calls both awards APIs.
    for role in ("admin", "operator"):
        out = run_node(
            "const fs=require('fs');\n"
            + _awards_env(role, calls=[]).replace("const els = new Map();", "const calls = [];\nconst els = new Map();")
            + "const allowed=internals.roleAllowed();\n"
            + "ctx.window.loadAwardsPage().then(result=>console.log(JSON.stringify({allowed,result,calls,"
            + "error:els.get('#awardsError').textContent,hidden:els.get('#awardsError').hidden})));\n"
        )
        values = json.loads(out.strip().splitlines()[-1])
        assert values["allowed"] is True
        assert values.get("result") is not False
        assert any(path.startswith("/api/awards/search?") for path in values["calls"])
        assert any(path.startswith("/api/awards/analyze?") for path in values["calls"])
        assert values["error"] == ""


def test_invalid_awards_date_clears_views_without_calling_api():
    if not NODE:
        pytest.skip("node is not installed")
    out = run_node(
        "const fs=require('fs');\n"
        + _awards_env("admin", calls=[]).replace("const els = new Map();", "const calls = [];\nconst els = new Map();")
        + "els.set('#awardsFrom', Object.assign(node(), {value:'2026-12-25'}));\n"
        + "els.set('#awardsTo', Object.assign(node(), {value:'2026-12-24'}));\n"
        + "els.set('#awardsStats', Object.assign(node(), {innerHTML:'stale-stats'}));\n"
        + "els.set('#awardsRanking', Object.assign(node(), {innerHTML:'stale-ranking'}));\n"
        + "els.set('#awardsResults', Object.assign(node(), {innerHTML:'stale-results'}));\n"
        + "els.set('#awardsCount', Object.assign(node(), {textContent:'9 条'}));\n"
        + "els.set('#awardsPageInfo', Object.assign(node(), {textContent:'第 2 页'}));\n"
        + "els.set('#awardsPrev', Object.assign(node(), {disabled:false}));\n"
        + "els.set('#awardsNext', Object.assign(node(), {disabled:false}));\n"
        + "ctx.window.loadAwardsPage().then(()=>console.log(JSON.stringify({calls,error:els.get('#awardsError').textContent,"
        + "stats:els.get('#awardsStats').innerHTML,ranking:els.get('#awardsRanking').innerHTML,"
        + "results:els.get('#awardsResults').innerHTML,count:els.get('#awardsCount').textContent,"
        + "page:els.get('#awardsPageInfo').textContent,prev:els.get('#awardsPrev').disabled,next:els.get('#awardsNext').disabled})));\n"
    )
    values = json.loads(out.strip().splitlines()[-1])
    assert values["calls"] == []
    assert "开始日期不能晚于结束日期" in values["error"]
    assert values["stats"] == "" and values["ranking"] == "" and values["results"] == ""
    assert values["count"] == "" and values["page"] == ""
    assert values["prev"] is True and values["next"] is True


def _source_helpers_script() -> str:
    start = APP.index("// wave2-source-schedule-helpers:start")
    end = APP.index("// wave2-source-schedule-helpers:end") + len("// wave2-source-schedule-helpers:end")
    helpers = APP[start:end]
    return (
        "const vm=require('vm');const ctx={};vm.createContext(ctx);"
        f"vm.runInContext({json.dumps(helpers)},ctx);"
        "const H=ctx;const cases={"
        "primaryTrade:H.isAuxiliaryGuizhouSource({id:'direct-trade-52',province:'贵州',channel:'省站直采',enabled:true}),"
        "primaryGov:H.isAuxiliaryGuizhouSource({id:'direct-gov-52',province:'贵州',channel:'省站直采',enabled:true}),"
        "auxWebsite:H.isAuxiliaryGuizhouSource({id:'extra-1',province:'贵州',channel:'网站直采',enabled:true}),"
        "auxRuleChannel:H.isAuxiliaryGuizhouSource({id:'extra-2',province:'贵州',channel:'网站直采',enabled:true,rule_channel:{id:'c1'}}),"
        "auxProvincialNonPrimary:H.isAuxiliaryGuizhouSource({id:'extra-3',province:'贵州',channel:'省站直采',enabled:true}),"
        "disabled:H.isAuxiliaryGuizhouSource({id:'extra-4',province:'贵州',channel:'网站直采',enabled:false}),"
        "otherProvince:H.isAuxiliaryGuizhouSource({id:'extra-5',province:'云南',channel:'网站直采',enabled:true}),"
        "backendScheduled:H.isAuxiliaryGuizhouSource({id:'extra-6',province:'贵州',channel:'网站直采',enabled:true,profile_scheduled:true}),"
        "backendUnscheduledPrimary:H.isAuxiliaryGuizhouSource({id:'direct-trade-52',province:'贵州',channel:'省站直采',enabled:true,profile_scheduled:false}),"
        "backendUnscheduledSite:H.isAuxiliaryGuizhouSource({id:'extra-7',province:'贵州省',channel:'省站直采',enabled:true,profile_scheduled:false}),"
        "backendNullFallsBack:H.isAuxiliaryGuizhouSource({id:'extra-8',province:'贵州',channel:'网站直采',enabled:true,profile_scheduled:null}),"
        "nameOnlyGuizhou:H.isAuxiliaryGuizhouSource({id:'extra-9',name:'贵州某交易平台',province:'',channel:'网站直采',enabled:true})"
        "};console.log(JSON.stringify(cases));"
    )


def test_guizhou_auxiliary_source_helper_contract():
    if not NODE:
        pytest.skip("node is not installed")
    values = json.loads(run_node(_source_helpers_script()).strip().splitlines()[-1])
    assert values == {
        "primaryTrade": False,
        "primaryGov": False,
        "auxWebsite": True,
        "auxRuleChannel": False,
        "auxProvincialNonPrimary": False,
        "disabled": False,
        "otherProvince": False,
        "backendScheduled": False,
        "backendUnscheduledPrimary": True,
        "backendUnscheduledSite": True,
        "backendNullFallsBack": True,
        "nameOnlyGuizhou": True,
    }


def test_sources_ui_marks_auxiliary_sources_and_explains_schedule():
    assert "辅助来源（未纳入贵州自动调度）" in APP
    assert "该来源不在贵州自动调度范围内：可手动采集，或经管理员批准后单独启用/调度。" in APP
    assert "const auxiliary = isAuxiliaryGuizhouSource(s);" in APP
    assert "${auxiliary ? '<span class=\"tag orange source-auxiliary\">辅助来源（未纳入贵州自动调度）</span>' : ''}" in APP
    assert "${auxiliary ? '<p class=\"source-auxiliary-note\">该来源不在贵州自动调度范围内：可手动采集，或经管理员批准后单独启用/调度。</p>' : ''}" in APP
    assert "贵州自动采集仅运行已核验省级主适配器，其他来源需手动或批准" in HTML
    assert 'id="sourceScheduleNote"' in HTML
    assert 'class="notice source-schedule-note"' in HTML
    assert "typeof source.profile_scheduled === 'boolean'" in APP
    assert "return !source.profile_scheduled;" in APP


# ---------------------------------------------------------------------------
# Optional real-browser verification against a temporary workbench server
# ---------------------------------------------------------------------------

ADMIN_USER = "wave2_admin"
ADMIN_PASSWORD = "wave2-admin-pass-42"
OPERATOR_USER = "wave2_operator"
OPERATOR_PASSWORD = "wave2-operator-pass-42"
MEMBER_USER = "wave2_member"
MEMBER_PASSWORD = "wave2-member-pass-42"


@contextmanager
def local_workbench():
    """Start a throw-away workbench on a random port; never touches runtime/ or 8766."""
    import uvicorn

    from apps.workbench.bidmonitor_workbench.api import create_app
    from apps.workbench.bidmonitor_workbench.security import SecurityStore

    saved = {key: os.environ.get(key) for key in ("BIDMONITOR_COOKIE_SECURE", "BIDMONITOR_GUIZHOU_OPS", "BIDMONITOR_COLLECT_REGION")}
    folder = tempfile.TemporaryDirectory(prefix="bidmonitor-wave2-ui-")
    server = None
    thread = None
    try:
        os.environ["BIDMONITOR_COOKIE_SECURE"] = "0"
        os.environ.pop("BIDMONITOR_GUIZHOU_OPS", None)
        os.environ.pop("BIDMONITOR_COLLECT_REGION", None)
        root = Path(folder.name)
        security = SecurityStore(root / "security.db")
        security.create_user(ADMIN_USER, ADMIN_PASSWORD, "admin")
        security.create_user(OPERATOR_USER, OPERATOR_PASSWORD, "operator")
        security.create_user(MEMBER_USER, MEMBER_PASSWORD, "member")
        app = create_app(root / "bids.db", security=security)
        app.state.collector.configure(False, 60, 3)
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        config = uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning", access_log=False)
        server = uvicorn.Server(config)
        thread = threading.Thread(target=server.run, daemon=True, name="wave2-ui-server")
        thread.start()
        deadline = time.monotonic() + 25
        while not getattr(server, "started", False):
            if not thread.is_alive():
                raise RuntimeError("temporary workbench server exited before startup")
            if time.monotonic() > deadline:
                raise RuntimeError("temporary workbench server did not start within 25s")
            time.sleep(0.05)
        yield f"http://127.0.0.1:{port}"
    finally:
        if server is not None:
            server.should_exit = True
        if thread is not None:
            thread.join(timeout=10)
            if thread.is_alive() and server is not None:
                server.force_exit = True
                thread.join(timeout=5)
        for key, value in saved.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        folder.cleanup()


def _browser_login(page, base, username, password):
    page.goto(base + "/", wait_until="domcontentloaded")
    page.wait_for_url(re.compile(r".*/login.*"), timeout=20000)
    page.locator("#loginForm [name=username]").fill(username)
    page.locator("#loginForm [name=password]").fill(password)
    page.locator("#loginForm button[type=submit]").click()
    page.wait_for_function(
        "() => location.pathname === '/' && document.querySelector('#page-search')?.classList.contains('active')",
        timeout=25000,
    )
    page.wait_for_function(
        "(name) => (document.querySelector('#accountName')?.textContent || '').trim() === name",
        arg=username, timeout=15000,
    )


def test_headless_chromium_wave2_and_wave1_repairs():
    sync_playwright = pytest.importorskip("playwright.sync_api").sync_playwright
    with local_workbench() as base, sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=True)
        try:
            # --- admin: both restricted pages, Beijing time, audit, managed schedule, invalid date
            admin_ctx = browser.new_context(viewport={"width": 1440, "height": 1000})
            admin = admin_ctx.new_page()
            js_errors = []
            admin.on("pageerror", lambda error: js_errors.append(str(error)))
            _browser_login(admin, base, ADMIN_USER, ADMIN_PASSWORD)
            assert admin.locator('[data-page="awards"]').is_visible()
            assert admin.locator('[data-page="collection-ops"]').is_visible()

            admin.goto(base + "/#awards")
            admin.wait_for_function("() => document.querySelector('#page-awards')?.classList.contains('active')")
            admin.wait_for_function("() => { const a=document.querySelector('#awardsPageInfo'); const info=a?.textContent||''; return info.length > 0 || (document.querySelector('#awardsError')?.hidden===false); }")
            assert admin.locator("#awardsError").is_hidden(), admin.locator("#awardsError").inner_text()
            # Invalid date range: clear stats/ranking/results/count/pager and show the validation error.
            admin.fill("#awardsFrom", "2026-12-25")
            admin.fill("#awardsTo", "2026-12-24")
            admin.locator("#awardsSearchForm button[type=submit]").click()
            admin.wait_for_function("() => (document.querySelector('#awardsError')?.textContent || '').includes('开始日期不能晚于结束日期')")
            assert admin.locator("#awardsStats").inner_html() == ""
            assert admin.locator("#awardsRanking").inner_html() == ""
            assert admin.locator("#awardsResults").inner_html() == ""
            assert admin.locator("#awardsCount").inner_text() == ""
            assert admin.locator("#awardsPageInfo").inner_text() == ""
            assert admin.locator("#awardsPrev").is_disabled()
            assert admin.locator("#awardsNext").is_disabled()

            # Guizhou ops: timeline label and Shanghai (Beijing) conversion, not a UTC slice.
            admin.goto(base + "/#collection-ops")
            admin.wait_for_function("() => document.querySelector('#page-collection-ops')?.classList.contains('active')")
            admin.wait_for_function("() => (document.querySelector('#opsProfileNote')?.textContent || '').includes('北京时间')")
            assert admin.evaluate("window.collectionOps.formatTime('2026-12-24T12:00:00+00:00')") == "2026-12-24 20:00:00"
            assert admin.evaluate("window.collectionOps.formatTime('2026-12-24T16:30:45Z')") == "2026-12-25 00:30:45"

            # Settings: audit button now loads the admin audit endpoint (with retry affordance on errors).
            admin.goto(base + "/#settings")
            admin.wait_for_function("() => document.querySelector('#page-settings')?.classList.contains('active')")
            admin.locator("#auditButton").scroll_into_view_if_needed()
            admin.locator("#auditButton").click()
            admin.wait_for_function(
                "() => { const t=document.querySelector('#auditList')?.textContent || ''; return t.includes('时间（本地）') || t.includes('暂无操作记录') || t.includes('最近操作读取失败'); }"
            )
            audit_text = admin.locator("#auditList").inner_text()
            assert "最近操作读取失败" not in audit_text
            assert admin.locator("#auditButton").get_attribute("aria-expanded") == "true"

            # Legacy auto-update form is hidden and disabled when the Guizhou profile owns scheduling.
            assert admin.locator("#scheduleForm").is_visible()

            def managed_meta(route):
                response = route.fetch()
                data = response.json()
                data["schedule"] = {**(data.get("schedule") or {}), "managed_by": "guizhou_profile"}
                route.fulfill(response=response, body=json.dumps(data), headers={**response.headers, "content-type": "application/json"})

            admin.route("**/api/meta?**", managed_meta)
            admin.reload(wait_until="domcontentloaded")
            admin.wait_for_function("() => document.querySelector('#page-settings')?.classList.contains('active')")
            admin.wait_for_function("() => document.querySelector('#scheduleManagedNote') && !document.querySelector('#scheduleManagedNote').hidden")
            assert "Profile 接管" in admin.locator("#scheduleManagedNote").inner_text()
            assert not admin.locator("#scheduleForm").is_visible()
            assert admin.locator("#scheduleOwnerTag").inner_text() == "由贵州采集监控管理"
            for control_id in ("scheduleEnabled", "scheduleContinuous", "scheduleInterval", "schedulePages", "scheduleMaxSources", "scheduleMaxPages"):
                assert admin.locator("#" + control_id).is_disabled(), control_id
            assert admin.locator("#scheduleForm button").first.is_disabled()
            assert js_errors == [], js_errors
            admin_ctx.close()

            # --- operator: awards + ops remain available
            operator_ctx = browser.new_context(viewport={"width": 1440, "height": 1000})
            operator = operator_ctx.new_page()
            _browser_login(operator, base, OPERATOR_USER, OPERATOR_PASSWORD)
            assert operator.locator('[data-page="awards"]').is_visible()
            assert operator.locator('[data-page="collection-ops"]').is_visible()
            operator.goto(base + "/#awards")
            operator.wait_for_function("() => document.querySelector('#page-awards')?.classList.contains('active')")
            operator.wait_for_function("() => (document.querySelector('#awardsPageInfo')?.textContent || '').length > 0 || document.querySelector('#awardsError')?.hidden === false")
            assert operator.locator("#awardsError").is_hidden()
            operator.goto(base + "/#collection-ops")
            operator.wait_for_function("() => document.querySelector('#page-collection-ops')?.classList.contains('active')")
            operator.wait_for_function("() => (document.querySelector('#opsProfileNote')?.textContent || '').includes('北京时间')")
            operator_ctx.close()

            # --- member: hidden nav/sections, both direct routes fall back with a toast, APIs 403
            member_ctx = browser.new_context(viewport={"width": 1440, "height": 1000})
            member = member_ctx.new_page()
            _browser_login(member, base, MEMBER_USER, MEMBER_PASSWORD)
            assert not member.locator('[data-page="awards"]').is_visible()
            assert not member.locator('[data-page="collection-ops"]').is_visible()
            member.goto(base + "/#awards")
            member.wait_for_function("() => location.hash === '#search' && document.querySelector('#page-search')?.classList.contains('active')")
            member.wait_for_function("() => (document.querySelector('#toast')?.textContent || '').includes('无权访问「中标分析」')")
            assert not member.locator("#page-awards").is_visible()
            assert not member.locator("#page-awards").evaluate("el => el.classList.contains('active')")
            member.goto(base + "/#collection-ops")
            member.wait_for_function("() => location.hash === '#search'")
            member.wait_for_function("() => (document.querySelector('#toast')?.textContent || '').includes('无权访问「贵州采集监控」')")
            assert not member.locator("#page-collection-ops").evaluate("el => el.classList.contains('active')")
            assert member.evaluate("fetch('/api/awards/search?limit=1').then(r => r.status)") == 403
            assert member.evaluate("fetch('/api/collection/ops/guizhou').then(r => r.status)") == 403
            member_ctx.close()
        finally:
            browser.close()
