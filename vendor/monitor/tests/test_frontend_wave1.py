"""Static / Node-sandbox contract tests for the Wave 0/1 frontend fixes (task-14).

These tests never start a workbench server or touch the running 8766 data; they pin the
browser-side contracts that back P1-19 (timezone), P1-20 (audit button) and the related
permission / race hardening.
"""
from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

try:
    import pytest
except ImportError:  # Docker/CI unittest discovery may not install pytest
    pytest = None

ROOT = Path(__file__).resolve().parents[1]
ASSETS = ROOT / "apps" / "workbench" / "bidmonitor_workbench" / "web"
APP = (ASSETS / "assets" / "app.js").read_text(encoding="utf-8")
AWARDS = (ASSETS / "assets" / "awards.js").read_text(encoding="utf-8")
OPS = (ASSETS / "assets" / "collection-ops.js").read_text(encoding="utf-8")
HTML = (ASSETS / "index.html").read_text(encoding="utf-8")
APP_CSS = (ASSETS / "assets" / "app.css").read_text(encoding="utf-8")
ACCOUNT_CSS = (ASSETS / "assets" / "account.css").read_text(encoding="utf-8")
NODE = shutil.which("node")


def run_node(script: str) -> str:
    assert NODE, "node is required to execute front-end contract checks"
    completed = subprocess.run([NODE, "-e", script], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30)
    assert completed.returncode == 0, completed.stderr
    return completed.stdout.strip()


def test_javascript_syntax():
    if not NODE:
        pytest.skip("node is not installed")
    for name in ("app.js", "awards.js", "collection-ops.js"):
        completed = subprocess.run([NODE, "--check", str(ASSETS / "assets" / name)], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30)
        assert completed.returncode == 0, f"{name}: {completed.stderr}"


def test_audit_button_is_wired_to_admin_audit_endpoint_with_states():
    assert "id=\"auditButton\"" in HTML and "id=\"auditList\"" in HTML
    assert "aria-controls=\"auditList\"" in HTML
    assert "/api/admin/audit?limit=100" in APP
    assert "正在读取最近操作…" in APP
    assert "最近操作读取失败：" in APP
    assert "data-audit-retry" in APP
    # every dynamic field rendered through esc(...)
    audit_fn = APP[APP.index("async function loadAudit()"): APP.index("$('#auditButton')?.addEventListener('click', loadAudit)")]
    for value in ("item.action", "item.target", "item.status", "item.username", "error.message"):
        assert f"esc({value}" in audit_fn, value


def test_guizhou_profile_owns_legacy_schedule_form():
    assert "managed_by === 'guizhou_profile'" in APP
    assert "profile_active" in APP and "/api/collection/ops/guizhou" in APP
    assert "scheduleManagedByProfile" in APP
    assert "id=\"scheduleManagedNote\"" in HTML and "贵州采集监控」Profile 接管" in HTML
    assert "form.hidden = managed" in APP
    assert "window.workbenchSyncOpsProfile" in OPS
    # submit guard prevents PUT /api/schedule while the profile is active
    submit = APP[APP.index("$('#scheduleForm').addEventListener('submit'"):]
    assert "if (scheduleManagedByProfile()) throw new Error" in submit
    assert "请到贵州采集监控页调整" in submit


def test_ops_actions_are_gated_and_non_admin_route_falls_back():
    assert "opsDenied = hash === 'collection-ops' && !opsAllowed" in APP
    assert "history.replaceState(null, '', '#search')" in APP
    assert "无权访问「贵州采集监控」" in APP
    assert "['admin','operator'].includes(currentAccount?.role)" in APP
    # source row actions depend on per-source can_manage
    assert "const manageable = canManageSource(s)" in APP
    assert "manageable ? `<div class=\"source-actions library-write-only\">" in APP
    assert "只能管理自己添加的来源" in APP
    # members cannot add members: form is admin-only and CSS hides it for non-admins
    assert '<form id="memberForm" class="inline-form admin-only library-write-only">' in HTML
    assert 'body:not([data-role="admin"]) .admin-only{display:none!important}' in ACCOUNT_CSS
    assert 'body[data-role="member"] #memberForm' in ACCOUNT_CSS


def test_realtime_identity_refresh_updates_dataset_and_route():
    assert "async function syncIdentity(force = false)" in APP
    assert "await syncIdentity()" in APP
    assert "await syncIdentity(true)" in APP
    assert "identityView(currentAccount)" in APP
    assert "currentAccount = {...currentAccount, ...next};" in APP
    assert "document.body.dataset.role = currentAccount.role;" in APP
    assert "if (!wasConfig) { configPanelLoaded = false; templatesLoadedAt = 0; catalogueLoadedAt = 0; }" in APP
    assert "if (accessChanged && hasSourceAccess()) catalogueLoadedAt = 0;" in APP
    assert "await loadCatalogue(true); if (state.page === 'settings') renderSources();" in APP


def test_collection_status_poll_keeps_scope_prefix():
    assert "function formatCollectionStatus(collection)" in APP
    assert "!message.includes('范围：') ? '范围：' + label + '；' : ''" in APP
    assert APP.count("$('#collectionStatus').textContent = formatCollectionStatus(") >= 2
    assert "$('#collectionStatus').textContent = status.collection.message" not in APP


def test_ops_poll_race_and_post_dedupe():
    assert "if (state.loading && silent && !force) return false;" in OPS
    assert "const seq = ++state.seq;" in OPS
    assert "if (seq !== state.seq) return false;" in OPS
    assert "if (state.actionBusy || button?.dataset.busy === 'true') return;" in OPS
    assert "await refresh({force:true});" in OPS
    assert "refresh({silent:true})" in OPS


def test_awards_invalid_date_and_failure_clear_all_views():
    assert 'id="awardsError"' in HTML
    assert "function clearResults(message)" in AWARDS
    clear_fn = AWARDS[AWARDS.index("function clearResults(message)"): AWARDS.index("async function loadAwardsPage()")]
    for target in ("awardsStats", "awardsRanking", "awardsResults", "awardsCount", "awardsPageInfo"):
        assert target in clear_fn, target
    assert "awardsPrev" in clear_fn and "awardsNext" in clear_fn
    catch_fn = AWARDS[AWARDS.index("} catch (error) {"): AWARDS.index("window.loadAwardsPage = loadAwardsPage;")]
    assert "clearResults(error.message || '查询失败，请稍后重试');" in catch_fn
    assert "if (invalid) { clearResults(invalid); return; }" in AWARDS


def test_focus_and_contrast_polish_present():
    assert "*:focus-visible" not in APP_CSS  # explicit controls only
    assert "button:focus-visible,a:focus-visible,summary:focus-visible,[tabindex]:focus-visible{outline:3px solid #1f55c9" in APP_CSS
    assert "input:focus-visible,select:focus-visible,textarea:focus-visible{outline:2px solid #1f55c9" in APP_CSS
    assert ".button.primary{background:#2559d3;border-color:#2559d3}" in APP_CSS
    assert ".text-button{color:#1d4fc4}" in APP_CSS


def test_ops_time_is_formatted_in_shanghai_time_not_sliced():
    if not NODE:
        pytest.skip("node is not installed")
    code = OPS + "\nconsole.log(JSON.stringify([window.collectionOps.formatTime('2026-12-24T12:00:00+00:00'), window.collectionOps.formatTime('2026-12-24T16:30:45Z'), window.collectionOps.formatTime('2026-12-24T23:30:00+00:00'), window.collectionOps.formatTime('2026-12-24 12:00:00'), window.collectionOps.formatTime('')]));"
    harness = (
        "const vm=require('vm');const fs=require('fs');"
        f"const ctx={{window:{{}},document:{{querySelector:()=>null,readyState:'loading',addEventListener:()=>{{}},hidden:false}},location:{{hash:''}},setInterval:()=>0,Intl,Date,Number,String,Math,Promise,console}};"
        "vm.createContext(ctx);vm.runInContext(fs.readFileSync(process.argv[1],'utf8'),ctx);"
    )
    script = harness.replace("fs.readFileSync(process.argv[1],'utf8')", json.dumps(code))
    out = subprocess.run([NODE, "-e", script], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30)
    assert out.returncode == 0, out.stderr
    lines = [line for line in out.stdout.strip().splitlines() if line.startswith("[")]
    values = json.loads(lines[-1])
    assert values == [
        "2026-12-24 20:00:00",  # 12:00 UTC -> 20:00 Beijing (old slice showed 12:00)
        "2026-12-25 00:30:45",  # Z suffix crosses midnight
        "2026-12-25 07:30:00",  # +00:00 crosses midnight
        "2026-12-24 20:00:00",  # naive server timestamp treated as UTC
        "—",
    ]


def test_awards_safe_url_and_date_validation():
    if not NODE:
        pytest.skip("node is not installed")
    code = AWARDS + "\nconst i=window.awardsInternals;console.log(JSON.stringify({js:i.safeURL('javascript:alert(1)'),data:i.safeURL('data:text/html,x'),rel:i.safeURL('/relative'),ok:i.safeURL('https://example.gov.cn/a?b=1'),bad:i.dateError('2026-12-25','2026-12-24'),invalid:i.dateError('2026-02-31',''),good:i.dateError('2026-12-01','2026-12-24')}));"
    harness = (
        "const vm=require('vm');const fs=require('fs');"
        "const ctx={window:{},document:{querySelector:()=>null,readyState:'loading',addEventListener:()=>{}},URL,URLSearchParams,Intl,Date,Number,String,Math,Promise,console};"
        "vm.createContext(ctx);"
    )
    script = harness + f"vm.runInContext({json.dumps(code)},ctx);"
    out = subprocess.run([NODE, "-e", script], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=30)
    assert out.returncode == 0, out.stderr
    lines = [line for line in out.stdout.strip().splitlines() if line.startswith("{")]
    values = json.loads(lines[-1])
    assert values["js"] == "" and values["data"] == "" and values["rel"] == ""
    assert values["ok"] == "https://example.gov.cn/a?b=1"
    assert values["bad"] and values["invalid"] and values["good"] == ""
