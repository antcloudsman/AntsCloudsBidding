"""Read-only / temp-dir checks backing docs/AUDIT-2026-12-23.md.

This script never writes to runtime/ and never starts the web server. Run:
    .\\.venv\\Scripts\\python.exe -X utf8 scripts/ops/audit_findings_check.py
"""
import json
import hashlib
import pathlib
import re
import sqlite3
import sys
import tarfile
import tempfile
import threading
from datetime import datetime, timedelta, timezone

ROOT = pathlib.Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from apps.workbench.bidmonitor_workbench.collectors.browser_titles import build_row
from apps.workbench.bidmonitor_workbench.collectors.detail import extract_detail
from apps.workbench.bidmonitor_workbench.collectors.provincial_more import collect_window
from apps.workbench.bidmonitor_workbench.storage.source_visibility import SourceAccess
from apps.workbench.bidmonitor_workbench.storage.workbench import EDITABLE_PROJECT_FIELDS, WorkbenchStore


results = {}


def record(name, **facts):
    results[name] = facts


def check_edit_revision_oracle():
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
        store = WorkbenchStore(pathlib.Path(folder) / "bids.db")
        key, _ = store.upsert_project({
            "title": "某市第一人民医院智慧病房信息系统采购项目公告",
            "url": "https://example.gov.cn/verify/1",
            "notice_type": "招标公告",
            "published_at": "2026-12-01",
            "deadline": "2026-12-31 17:00:00",
            "purchaser": "某市第一人民医院",
            "content": "正文",
        })
        locked = store.project(key, source_access=SourceAccess(states={}))
        with store.connection() as db:
            raw = db.execute("SELECT * FROM projects WHERE id=?", (key,)).fetchone()
        old_digest = hashlib.sha256(json.dumps(
            [raw[field] for field in EDITABLE_PROJECT_FIELDS], ensure_ascii=False).encode()).hexdigest()
        record(
            "edit_revision_opaque",
            fixed=locked.get("edit_revision") != old_digest and not re.fullmatch(r"[0-9a-f]{64}", str(locked.get("edit_revision"))),
            hidden_fields_present_in_locked_response=sorted(set(locked) & {"purchaser", "agency", "project_no", "content"}),
            revision_returned="edit_revision" in locked,
            edit_revision=str(locked.get("edit_revision")),
            old_digest_matches=locked.get("edit_revision") == old_digest,
        )


def check_date_filter_timezone():
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
        store = WorkbenchStore(pathlib.Path(folder) / "bids.db")
        store.upsert_project({
            "title": "跨时区测试采购项目公告",
            "url": "https://example.gov.cn/verify/tz",
            "notice_type": "招标公告",
            "published_at": "2026-12-06T16:15:00Z",
        })
        date_from = store.search(date_from="2026-12-07")["total"]
        date_to = store.search(date_to="2026-12-06")["total"]
        record("custom_date_timezone", bug_present=date_from == 0 and date_to == 1,
               date_from_2026_12_07_total=date_from, date_to_2026_12_06_total=date_to,
               expected_beijing_day="2026-12-07")


def check_collect_window_duplicate():
    today = datetime.now(timezone(timedelta(hours=8))).date()
    yesterday = (today - timedelta(days=1)).isoformat()
    start = (today - timedelta(days=7)).isoformat()
    calls = []

    def read(number, bounds):
        calls.append((number, bool(bounds)))
        return ([{"url": "https://example.gov.cn/verify/same", "published_at": yesterday,
                  "title": "重复页公告标题测试"}], 50, 10)

    source = {"name": "测试来源", "checkpoint": {"window": {
        "start": start, "end": yesterday, "page": 2, "done": False, "signature": None}}}
    result = collect_window(source, threading.Event(), 1, read)
    window = result["checkpoint"]["window"]
    record("collect_window_first_duplicate", bug_present=not result["warnings"] or window["page"] != 2,
           calls=calls, warnings=result["warnings"], page_after=window["page"],
           signature_after=window.get("signature"))


def check_browser_titles_date():
    row = build_row(
        "https://example.gov.cn/verify/n1",
        "某医院设备采购公告",
        "开标时间：2026-12-31 09:00\n发布时间：2026-12-01",
        {"name": "测试来源", "province": "全国"},
    )
    record("browser_titles_publication_label", bug_present=row["published_at"] != "2026-12-01",
           chosen_published_at=row["published_at"], expected_labelled="2026-12-01")


def check_detail_shell():
    html = (
        '<html><head><title>某市公共资源交易平台</title></head><body><div id="app">'
        "正在加载公告数据，请稍候。如果长时间未显示，请检查网络或刷新页面。本页面为单应用容器，"
        "当前接口未返回公告内容，请稍后重试或返回列表重新打开目标公告。当前位置：首页 交易信息 "
        "政府采购 结果公示 帮助中心 用户指南 联系我们 网站地图 主办单位 某市公共资源交易中心 "
        "版权所有 技术支持 某某科技发展有限公司 服务热线 000-0000000。</div></body></html>"
    )
    try:
        result = extract_detail(html, "https://example.gov.cn/verify/list")
        record("detail_shell_accepted", bug_present=True, accepted=True,
               content_length=len(result["content"]), head=result["content"][:60])
    except ValueError as error:
        record("detail_shell_accepted", bug_present=False, accepted=False, error=str(error))


def check_browser_ssrf_static():
    browser = (ROOT / "apps/workbench/bidmonitor_workbench/collectors/browser.py").read_text(encoding="utf-8")
    api = (ROOT / "apps/workbench/bidmonitor_workbench/api.py").read_text(encoding="utf-8")
    record(
        "browser_egress_guard",
        guard_present=("egress.validate_public_target(url)" in browser
                       and "egress.validate_public_target(final_url)" in browser
                       and "egress.validate_public_target(target_url)" in browser
                       and "egress.browser_proxy_url" in browser
                       and "transport.acquire_host(host)" in browser),
        browser_imports_egress="from . import egress, transport" in browser,
        rendered_page_checks_start_and_final="egress.validate_public_target(url)" in browser and "egress.validate_public_target(final_url)" in browser,
        proxy_arguments_present="--proxy-bypass-list=<-loopback>" in browser,
        api_probe_calls_rendered_page="rendered_page(body.url)" in api,
    )


def check_release_archive():
    archives = sorted((ROOT / "dist").glob("BidMonitor-Enterprise-*.tar.gz"))
    if not archives:
        record("release_archive", reproduced=False, reason="no dist archive")
        return
    archive = archives[-1]
    with tarfile.open(archive) as stream:
        names = stream.getnames()
    required = [
        "collectors/channels.py", "collectors/browser.py", "collectors/templates.py",
        "collectors/detail_service.py", "storage/details.py",
    ]
    record(
        "release_archive",
        reproduced=True,
        archive=str(archive.relative_to(ROOT)).replace("\\", "/"),
        entries=len(names),
        missing_required=[item for item in required if not any(n.endswith(item) for n in names)],
    )


def runtime_snapshot():
    db_path = ROOT / "runtime/workbench/data/bids.db"
    if not db_path.is_file():
        record("runtime_snapshot", available=False)
        return
    db = sqlite3.connect(db_path.resolve().as_uri() + "?mode=ro", uri=True)
    db.row_factory = sqlite3.Row
    try:
        def scalar(sql, args=()):
            return db.execute(sql, args).fetchone()[0]
        record(
            "runtime_snapshot", available=True, database="runtime/workbench/data/bids.db",
            projects=scalar("SELECT count(*) FROM projects"),
            visible_projects=scalar("SELECT count(*) FROM projects WHERE search_visible=1"),
            sources=scalar("SELECT count(*) FROM workbench_sources"),
            enabled_sources=scalar("SELECT count(*) FROM workbench_sources WHERE enabled=1"),
            source_status=dict(db.execute("SELECT status,count(*) FROM workbench_sources GROUP BY status").fetchall()),
            exact_local_address_error=scalar("SELECT count(*) FROM workbench_sources WHERE last_error='不能采集本机或内网地址'"),
            combined_local_address_error=scalar("SELECT count(*) FROM workbench_sources WHERE last_error LIKE '%不能采集本机或内网地址%'"),
            channels=scalar("SELECT count(*) FROM source_channels"),
            exact_run_error=scalar("SELECT count(*) FROM collection_runs WHERE message='不能采集本机或内网地址；新增 0 条'"),
            combined_run_error=scalar("SELECT count(*) FROM collection_runs WHERE status!='success' AND message LIKE '%不能采集本机或内网地址%'"),
            ready_details=scalar("SELECT count(*) FROM projects WHERE detail_status='ready'"),
            pending_details=scalar("SELECT count(*) FROM projects WHERE detail_status='pending'"),
            missing_budget=scalar("SELECT count(*) FROM projects WHERE search_visible=1 AND budget=''"),
            missing_purchaser=scalar("SELECT count(*) FROM projects WHERE search_visible=1 AND purchaser=''"),
            missing_project_no=scalar("SELECT count(*) FROM projects WHERE search_visible=1 AND project_no=''"),
        )
    finally:
        db.close()


if __name__ == "__main__":
    check_edit_revision_oracle()
    check_date_filter_timezone()
    check_collect_window_duplicate()
    check_browser_titles_date()
    check_detail_shell()
    check_browser_ssrf_static()
    check_release_archive()
    runtime_snapshot()
    print(json.dumps(results, ensure_ascii=False, indent=2, default=str))
