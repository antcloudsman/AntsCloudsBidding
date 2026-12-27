"""Local team workbench. Run through run_workbench.py on the loopback interface."""
import csv
import asyncio
import io
import os
import time
import uuid
import logging
import json
import shutil
import threading
from collections import deque
from contextlib import asynccontextmanager
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response, RedirectResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict, Field, field_validator
from starlette.middleware.trustedhost import TrustedHostMiddleware
from starlette.middleware.gzip import GZipMiddleware
from starlette.concurrency import run_in_threadpool

from .storage.workbench import WorkbenchStore, ConflictError, STAGES, NOTICE_TYPES
from .collectors.detail import fetch_page
from .collectors.detail_service import DetailService
from .collectors.probe import dry_run, probe_html
from .storage import details as store_details
from .collectors.templates import instantiate as instantiate_template
from .collectors.templates import templates as source_templates
from .storage.channels import (
    channel_history, create_channel, get_channel, list_channels, publish_channel, recent_probe,
    record_probe, reserve_usage, rollback_channel, update_channel)
from .collectors.ceec import parse_announcements
from .collectors.government import SOURCE as GOVERNMENT_SOURCE, parse_announcements as parse_government
from .storage.taxonomy import INDUSTRIES, CATEGORIES
from .storage.source_visibility import FULL_ACCESS, SourceAccess, locked_label, public_text
from .collectors.sectors import SECTORS, INDUSTRY_SOURCE_SECTORS, matches_industry
from .collectors.collection import CollectionService
from .collectors.shared_reader import SharedCollectionReader
from .collectors.feeds import collect_source

from .deployment import collection_command, deployment_mode, workspace_markup
from .alert_api import alert_router
from .alerts import AlertService
from .alerts_providers import AlertProviders
from .original_url import public_original_host
from .personal_api import personal_router
from .version import VERSION
from .awards import AwardStore
from . import collection_ops
from .security import SecurityStore, COOKIE, SESSION_SECONDS, RequestBodyLimitMiddleware, NoticeRequestLimitError
from .paths import database_path, runtime_home

WEB = Path(__file__).resolve().parent / "web"
SOURCE = {"name": "中国能建电子采购平台", "url": "https://ec.ceec.net.cn/"}


class Input(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class ProjectInput(Input):
    title: str = Field(min_length=4, max_length=500)
    url: str = Field(default="", max_length=2000)
    source: str = Field(default="手动录入", max_length=100)
    region: str = Field(default="", max_length=100)
    industry: str = Field(default="待分类", max_length=60)
    category: Literal["工程", "货物", "服务", "待分类"] = "待分类"
    notice_type: str = "其他"
    published_at: str = ""
    deadline: str = ""
    budget: str = Field(default="", max_length=100)
    purchaser: str = Field(default="", max_length=200)
    agency: str = Field(default="", max_length=200)
    project_no: str = Field(default="", max_length=150)
    content: str = Field(default="", max_length=200000)

    @field_validator("url")
    @classmethod
    def valid_url(cls, value):
        if value:
            parsed = urlsplit(value)
            if parsed.scheme not in ("https", "http") or not parsed.hostname or parsed.username or parsed.password:
                raise ValueError("请输入 HTTP/HTTPS 原文链接")
        return value

    @field_validator("notice_type")
    @classmethod
    def valid_type(cls, value):
        if value not in NOTICE_TYPES:
            raise ValueError("未知公告类型")
        return value

    @field_validator("published_at", "deadline")
    @classmethod
    def valid_date(cls, value):
        if value:
            datetime.fromisoformat(value)
        return value


class ProjectEditInput(ProjectInput):
    title: str | None = Field(default=None, min_length=4, max_length=500)
    expected_revision: str | None = Field(default=None, max_length=64)

    @field_validator("title")
    @classmethod
    def valid_edit_title(cls, value):
        if value is None:
            raise ValueError("项目标题不可清空")
        return value


class OwnerInput(Input):
    owner: str = Field(default="", max_length=50)


class MemberInput(Input):
    name: str = Field(min_length=1, max_length=50)


class LeadInput(OwnerInput):
    version: int = Field(ge=1)
    stage: str
    priority: Literal["普通", "重要", "紧急"] = "普通"
    next_followup: str = ""
    contact_name: str = Field(default="", max_length=100)
    contact_info: str = Field(default="", max_length=300)

    @field_validator("stage")
    @classmethod
    def valid_stage(cls, value):
        if value not in STAGES:
            raise ValueError("未知跟进阶段")
        return value

    @field_validator("next_followup")
    @classmethod
    def valid_followup(cls, value):
        if value:
            parsed = datetime.strptime(value, "%Y-%m-%dT%H:%M")
            return parsed.strftime("%Y-%m-%dT%H:%M")
        return value


class NoteInput(Input):
    body: str = Field(min_length=1, max_length=10000)


class CollectionScopeInput(Input):
    source_ids: list[str] | None = Field(default=None, max_length=100000)


class SourceImportInput(Input):
    csv: str = Field(min_length=1, max_length=2000000)


class ScheduleInput(Input):
    enabled: bool
    continuous: bool = False
    interval_minutes: int = Field(ge=15, le=1440)
    pages_per_source: int = Field(ge=1, le=20)
    max_sources_per_round: int | None = Field(default=None, ge=1, le=1000)
    max_pages_per_round: int | None = Field(default=None, ge=1, le=5000)


class SourceInput(Input):
    enabled: bool


class ChannelInput(Input):
    url: str = Field(min_length=8, max_length=2000)
    label: str = Field(min_length=1, max_length=60)
    config: dict = Field(default_factory=dict)

    @field_validator('url')
    @classmethod
    def public_url(cls, value):
        parsed = urlsplit(value)
        if parsed.scheme not in ('http', 'https') or not parsed.hostname or parsed.username or parsed.password:
            raise ValueError('请填写公开的 HTTP/HTTPS 栏目地址')
        return value


class ChannelEditInput(Input):
    label: str | None = Field(default=None, min_length=1, max_length=60)
    config: dict | None = None
    version: int | None = Field(default=None, ge=1)


class ProbeInput(Input):
    url: str = Field(min_length=8, max_length=2000)
    render: bool = False

    @field_validator('url')
    @classmethod
    def public_url(cls, value):
        parsed = urlsplit(value)
        if parsed.scheme not in ('http', 'https') or not parsed.hostname or parsed.username or parsed.password:
            raise ValueError('请填写公开的 HTTP/HTTPS 地址')
        return value


class OpsRunInput(Input):
    source_ids: list[str] | None = Field(default=None, max_length=50)


class OpsProfileInput(Input):
    enabled: bool | None = None
    primary_only: bool | None = None
    sources: dict | None = None


class NewSourceInput(Input):
    name: str = Field(min_length=2, max_length=100)
    url: str = Field(min_length=8, max_length=2000)
    province: str = Field(default='全国', max_length=40)
    kind: str = Field(default='行业平台', max_length=20)

    @field_validator('url')
    @classmethod
    def public_url(cls, value):
        parsed = urlsplit(value)
        if parsed.scheme not in ('http', 'https') or not parsed.hostname or parsed.username or parsed.password:
            raise ValueError('请填写公开的 HTTP/HTTPS 网址')
        return value


class LoginInput(Input):
    model_config = ConfigDict(extra='forbid')
    username: str = Field(min_length=2,max_length=60)
    password: str = Field(min_length=1,max_length=256)


class PasswordInput(Input):
    model_config = ConfigDict(extra='forbid')
    old_password: str = Field(min_length=1,max_length=256)
    new_password: str = Field(min_length=12,max_length=256)


class UserCreateInput(Input):
    model_config = ConfigDict(extra='forbid')
    username: str = Field(min_length=2,max_length=60)
    password: str = Field(min_length=12,max_length=256)
    role: Literal['admin','operator','member','viewer'] = 'member'


class UserUpdateInput(Input):
    active: bool
    role: Literal['admin','operator','member','viewer']


class NoticeRequestInput(Input):
    project_id: str = Field(min_length=1, max_length=128, pattern=r'^[A-Za-z0-9_-]+$')


class NoticeReviewInput(Input):
    status: Literal['approved', 'revoked']


def create_app(db_path=None, security=None, *, library_read_only=False, external_collector=False):
    started_at = time.monotonic()
    deployment = deployment_mode()
    if library_read_only and external_collector:
        raise ValueError('共享只读库与独立采集进程模式不可同时启用')
    owns_collector = not (library_read_only or external_collector)

    def workspace_page(filename):
        markup = (WEB / filename).read_text(encoding="utf-8")
        return HTMLResponse(workspace_markup(markup, deployment), headers={"Cache-Control": "no-store"})

    @asynccontextmanager
    async def collection_lifespan():
        if not owns_collector:
            yield
            return
        collector.open()
        monitor_stop = threading.Event()
        def heartbeat():
            previous, advanced = None, time.monotonic()
            directory = Path(store.db_path).parent
            while not monitor_stop.is_set():
                try:
                    job = collector.snapshot()
                    schedule = collector.schedule_snapshot()
                    progress = (job.get('started_at'), job.get('completed'))
                    if progress != previous or not job['running']:
                        previous, advanced = progress, time.monotonic()
                    try:
                        disk_free = shutil.disk_usage(directory).free
                    except OSError:
                        # The temp/test directory (or data volume) may vanish
                        # during shutdown; never let the heartbeat thread warn.
                        if monitor_stop.is_set() or not directory.exists():
                            break
                        disk_free = None
                    payload = {'at':time.time(),'disk_free_bytes':disk_free,
                               'scheduler_alive':bool(collector.scheduler and collector.scheduler.is_alive()),
                               'continuous_enabled':bool(schedule['enabled'] and schedule['continuous']),
                               'collection':job,'collection_stalled':job['running'] and time.monotonic()-advanced>1200}
                    try:
                        temporary = directory / 'health.json.tmp'
                        temporary.write_text(json.dumps(payload,ensure_ascii=False))
                        temporary.replace(directory / 'health.json')
                    except OSError:
                        if monitor_stop.is_set() or not directory.exists():
                            break
                        logging.getLogger('bidmonitor.ops').exception('heartbeat_write_failed')
                except OSError:
                    if monitor_stop.is_set():
                        break
                    logging.getLogger('bidmonitor.ops').exception('heartbeat_failed')
                except Exception:
                    if monitor_stop.is_set():
                        break
                    logging.getLogger('bidmonitor.ops').exception('heartbeat_failed')
                monitor_stop.wait(30)
        monitor = threading.Thread(target=heartbeat,daemon=True,name='workbench-health')
        monitor.start()
        detail_service.start()
        try:
            yield
        finally:
            monitor_stop.set()
            monitor.join(timeout=3)
            detail_service.close()
            collector.close()

    @asynccontextmanager
    async def lifespan(app):
        async with collection_lifespan():
            if alerts is None:
                yield
                return
            alerts.start()
            try:
                yield
            finally:
                await run_in_threadpool(alerts.stop)

    app = FastAPI(title="BidMonitor 团队工作台", docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
    app.add_middleware(GZipMiddleware, minimum_size=1000, compresslevel=3)
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=["127.0.0.1", "localhost", "testserver"])
    store_path = db_path or database_path()
    if external_collector:
        store_path = Path(store_path).resolve(strict=True)
    security_path = Path(os.environ.get('BIDMONITOR_SECURITY_DB', runtime_home() / 'data' / 'security.db'))
    if not owns_collector and security is not False:
        account_path = Path(security.path) if security is not None else security_path
        if account_path.exists() and Path(store_path).exists() and account_path.samefile(store_path):
            raise ValueError('账号库与共享公告库必须是不同文件')
    store = WorkbenchStore(store_path, read_only=library_read_only)
    if owns_collector:
        store.import_legacy()
    app.state.store = store
    _award_stores = {}
    def awards_store():
        if 'store' not in _award_stores:
            awards_path = os.environ.get('BIDMONITOR_AWARDS_DB') or Path(store.db_path).with_name('awards.db')
            _award_stores['store'] = AwardStore(Path(awards_path))
        return _award_stores['store']
    auth = None if security is False else (security or SecurityStore(security_path))
    app.state.security = auth
    from .collectors import browser
    browser.set_audit((lambda host, reason: auth.audit(None, 'render', host, 200)) if auth else None)
    alerts = None
    if auth is not None:
        alerts_path = Path(auth.path).with_name('alerts.db')
        if alerts_path.exists() and any(alerts_path.samefile(path) for path in (store.db_path, auth.path)):
            raise ValueError('预警库须与公告库和账号库分别存放')
        providers = AlertProviders()
        alerts = AlertService(WorkbenchStore(store.db_path, read_only=True), alerts_path, providers)
        app.include_router(alert_router(alerts, providers))
    password_gate = asyncio.Semaphore(2)
    app.state.request_stats = {'requests': 0, 'errors': 0, 'slow_requests': 0}
    rate_lock, rates = threading.Lock(), {}
    cache_lock, meta_cache = threading.Lock(), {}
    def cached(key, ttl, compute):
        with cache_lock:
            entry = meta_cache.get(key)
            if entry and time.monotonic() - entry[0] < ttl:
                return entry[1]
            value = compute()
            meta_cache[key] = (time.monotonic(), value)
            return value

    if not owns_collector:
        collector = SharedCollectionReader(store, user_unit=os.environ.get('BIDMONITOR_COLLECTOR_USER_UNIT') if external_collector else None)
    else:
        collector = CollectionService(store, runner=lambda source, stop, pages: collect_source(source, stop, pages, html_fetch=fetch_page))
    app.state.collector = collector
    detail_service = DetailService(store) if owns_collector else None
    app.state.detail_service = detail_service

    @app.middleware("http")
    async def access_control(request: Request, call_next):
        started = time.monotonic()
        request_id = uuid.uuid4().hex
        path, method = request.url.path, request.method
        personal = path.startswith('/api/personal/')
        user = auth.session(request.cookies.get(COOKIE)) if auth else {'id':0,'username':'local','role':'admin','source_access':True,'source_config_access':True,'source_access_revision':'0','csrf':''}
        request.state.user = user
        if auth and (path.startswith('/api/') and path not in ('/api/health','/api/auth/login')):
            if not user:
                return JSONResponse({'detail':'请先登录'},status_code=401)
            source_write = method not in ('GET','HEAD','OPTIONS') and path.startswith(
                ('/api/sources', '/api/channels', '/api/templates'))
            admin_path = path.startswith('/api/admin/') or (method not in ('GET','HEAD','OPTIONS') and path.startswith(('/api/collect','/api/schedule','/api/members')))
            if admin_path and user['role'] != 'admin':
                await run_in_threadpool(auth.audit,user['id'],'permission_denied',path,403)
                return JSONResponse({'detail':'需要管理员权限'},status_code=403)
            if source_write and not user.get('source_config_access'):
                await run_in_threadpool(auth.audit,user['id'],'permission_denied',path,403)
                return JSONResponse({'detail':'需要来源管理权限'},status_code=403)
            if path == '/api/sources/import' and user['role'] != 'admin':
                await run_in_threadpool(auth.audit,user['id'],'permission_denied',path,403)
                return JSONResponse({'detail':'批量导入来源需要管理员权限'},status_code=403)
            if method not in ('GET','HEAD','OPTIONS'):
                if not personal and path not in ('/api/auth/logout','/api/auth/password','/api/auth/source-requests') and user['role'] == 'viewer':
                    await run_in_threadpool(auth.audit,user['id'],'permission_denied',path,403)
                    return JSONResponse({'detail':'只读账号不能修改数据'},status_code=403)
                import hmac
                if not hmac.compare_digest(request.headers.get('x-csrf-token',''),user['csrf']):
                    return JSONResponse({'detail':'请求验证失败，请刷新页面'},status_code=403)
            if True:
                with rate_lock:
                    tick = time.monotonic()
                    for key in list(rates):
                        if not rates[key] or rates[key][-1] < tick - 60:
                            rates.pop(key, None)
                    timestamps = rates.setdefault(user['id'], deque())
                    while timestamps and timestamps[0] < tick - 60:
                        timestamps.popleft()
                    if len(timestamps) >= (600 if user['role']=='admin' else 120):
                        return JSONResponse({'detail':'请求过于频繁，请稍后再试'},status_code=429,headers={'Retry-After':'60'})
                    timestamps.append(tick)
        if auth and path == '/' and not user:
            return RedirectResponse('/login',status_code=303)
        if external_collector and collection_command(method, path):
            return JSONResponse({'detail': '采集由独立进程运行，请通过已连接采集进程的网关操作'}, status_code=503)
        if library_read_only and method not in ('GET', 'HEAD', 'OPTIONS') and path.startswith('/api/'):
            separate_store_operation = personal or path.startswith(('/api/auth/', '/api/admin/users', '/api/admin/source-requests/', '/api/admin/alerts/'))
            if not separate_store_operation:
                return JSONResponse({'detail': '此入口以只读方式连接服务器公告库'}, status_code=403)
        response = await call_next(request)
        if not personal and method not in ('GET','HEAD','OPTIONS') and response.status_code < 400:
            with cache_lock:
                meta_cache.clear()
        elapsed = time.monotonic() - started
        stats = app.state.request_stats
        stats['requests'] += 1
        stats['errors'] += int(response.status_code >= 500)
        stats['slow_requests'] += int(elapsed > 2)
        response.headers['X-Request-ID'] = request_id
        if auth and user and not personal and method not in ('GET','HEAD','OPTIONS') and not path.startswith('/api/auth/'):
            await run_in_threadpool(auth.audit,user['id'],method,path,response.status_code)
        logging.getLogger('bidmonitor.access').info('request id=%s method=%s path=%s status=%s seconds=%.3f',request_id,method,path,response.status_code,elapsed)
        return response

    @app.middleware("http")
    async def same_origin(request: Request, call_next):
        origin = request.headers.get("origin")
        expected = str(request.base_url).rstrip("/")
        if request.method not in ("GET", "HEAD", "OPTIONS") and (
            (origin and origin != expected) or request.headers.get("sec-fetch-site") == "cross-site"
        ):
            return JSONResponse({"detail": "请在工作台页面内操作"}, status_code=403)
        response = await call_next(request)
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "no-referrer"
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
            "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
        if request.url.path.startswith("/api/"):
            response.headers["Cache-Control"] = "no-store"
        return response

    @app.exception_handler(RequestValidationError)
    async def validation_error(request: Request, error):
        # Pydantic's default response includes rejected inputs, including passwords.
        return JSONResponse({'detail':[{k:item[k] for k in ('loc','msg','type') if k in item} for item in error.errors()]},status_code=422)

    @app.exception_handler(Exception)
    async def unexpected_error(request: Request, error):
        logging.getLogger('bidmonitor.error').exception('unhandled_request_error')
        return JSONResponse({'detail':'服务暂时异常，请稍后重试或联系管理员'},status_code=500)

    @app.exception_handler(KeyError)
    async def not_found(request, error):
        return JSONResponse({"detail": "记录不存在"}, status_code=404)

    @app.exception_handler(ConflictError)
    async def conflict(request, error):
        return JSONResponse({"detail": str(error)}, status_code=409)

    @app.exception_handler(ValueError)
    async def invalid(request, error):
        return JSONResponse({"detail": str(error)}, status_code=400)

    @app.get('/login')
    def login_page():
        return workspace_page("login.html")

    @app.post('/api/auth/login')
    async def login(request: Request, body: LoginInput):
        if not auth:
            raise HTTPException(404, '未启用账号服务')
        username, password = body.username.strip(), body.password
        if not isinstance(username,str) or not isinstance(password,str) or len(username)>60 or len(password)>256:
            raise HTTPException(400, '账号或密码格式错误')
        async with password_gate:
            result, error = await run_in_threadpool(auth.authenticate,username,password,request.client.host if request.client else 'unknown')
        if error:
            await run_in_threadpool(auth.audit,None,'login_failed','',429 if error=='rate_limited' else 401)
            raise HTTPException(429 if error=='rate_limited' else 401, '尝试次数过多，请 15 分钟后重试' if error=='rate_limited' else '账号或密码错误')
        response = JSONResponse({'user':result['user'],'csrf':result['csrf']})
        response.set_cookie(COOKIE,result['token'],httponly=True,secure=os.environ.get('BIDMONITOR_COOKIE_SECURE','1')=='1',samesite='strict',max_age=SESSION_SECONDS,path='/')
        await run_in_threadpool(auth.audit,result['user']['id'],'login','',200)
        return response

    @app.get('/api/auth/me')
    def current_user(request: Request):
        fields = ('id', 'username', 'role', 'source_access', 'source_config_access', 'source_access_revision')
        return {'user':{k:request.state.user[k] for k in fields},'csrf':request.state.user['csrf'],
                'personal_enabled': auth is not None}

    @app.get('/api/auth/source-requests/{project_id}')
    def notice_receipt(project_id: str, request: Request):
        return auth.notice_receipt(request.state.user['id'], project_id) if auth else None

    @app.post('/api/auth/source-requests')
    def request_notice_access(body: NoticeRequestInput, request: Request):
        if not auth:
            raise HTTPException(400, '未启用账号服务')
        with store.connection() as db:
            notice = db.execute('SELECT title,url FROM projects WHERE id=? AND search_visible=1', (body.project_id,)).fetchone()
        if not notice or not public_original_host(notice['url']):
            raise HTTPException(404, '没有可解锁的公告原文')
        try:
            return auth.request_notice_access(request.state.user['id'], body.project_id, notice['title'])
        except NoticeRequestLimitError as exc:
            raise HTTPException(429, str(exc)) from exc
        except PermissionError as exc:
            raise HTTPException(403, str(exc)) from exc

    @app.post('/api/auth/logout')
    def logout(request: Request):
        if auth:
            auth.logout(request.cookies.get(COOKIE))
            auth.audit(request.state.user['id'],'logout','',200)
        response = JSONResponse({'saved':True})
        response.delete_cookie(COOKIE,path='/')
        return response

    @app.post('/api/auth/password')
    async def change_password(request: Request, body: PasswordInput):
        if auth:
            async with password_gate:
                await run_in_threadpool(auth.change_password,request.state.user['id'],body.old_password,body.new_password)
            await run_in_threadpool(auth.audit,request.state.user['id'],'password_changed','',200)
        response = JSONResponse({'saved':True})
        response.delete_cookie(COOKIE,path='/')
        return response

    @app.get('/api/admin/users')
    def users():
        return {'items':auth.users() if auth else []}

    @app.post('/api/admin/users',status_code=201)
    async def add_user(body: UserCreateInput):
        if not auth:
            raise HTTPException(400,'未启用账号服务')
        async with password_gate:
            return await run_in_threadpool(auth.create_user,body.username,body.password,body.role)

    @app.patch('/api/admin/users/{key}')
    async def update_user(key: int,body: UserUpdateInput):
        if not auth:
            raise HTTPException(400,'请提供账号启用状态')
        await run_in_threadpool(auth.update_user,key,body.active,body.role)
        return {'saved':True}

    @app.get('/api/admin/audit')
    def audit_events(limit: int = Query(100,ge=1,le=500)):
        return {'items':auth.audit_events(limit) if auth else []}

    @app.get('/api/admin/source-requests')
    def notice_requests(status: Literal['pending','approved','revoked'] = 'pending',
                        limit: int = Query(50,ge=1,le=100), offset: int = Query(0,ge=0)):
        return auth.notice_requests(status, limit, offset) if auth else {'items': [], 'total': 0}

    @app.put('/api/admin/source-requests/{reference}')
    def review_notice_request(reference: str, body: NoticeReviewInput, request: Request):
        if not auth:
            raise HTTPException(400, '未启用账号服务')
        try:
            auth.review_notice_request(request.state.user['id'], reference, body.status)
        except PermissionError as exc:
            raise HTTPException(403, str(exc)) from exc
        return {'saved': True, 'id': reference, 'status': body.status}

    @app.get('/api/admin/health')
    def admin_health():
        import shutil
        free = shutil.disk_usage(Path(store.db_path).parent).free
        with store.connection() as db:
            health = [dict(r) for r in db.execute('SELECT status,enabled,count(*) AS count FROM workbench_sources GROUP BY status,enabled')]
            recent = [dict(r) for r in db.execute('SELECT status,count(*) AS count FROM (SELECT status FROM collection_runs ORDER BY id DESC LIMIT 200) GROUP BY status')]
        from .ops import observation
        return {'observation':observation(Path(store.db_path).parent/'monitor-history.jsonl'), 'requests':dict(app.state.request_stats),'disk_free_bytes':free,
                'database_bytes':Path(store.db_path).stat().st_size,'collection':collector.snapshot(),
                'source_health':health,'recent_runs':recent,
                'schedule':collector.schedule_snapshot(),'ready':free>1024**3}

    @app.get("/")
    def index():
        return workspace_page("index.html")

    @app.get("/api/health")
    def health():
        try:
            with store.connection() as db:
                db.execute('SELECT key FROM workbench_settings LIMIT 1').fetchone()
        except Exception:
            return JSONResponse({'app':'bidmonitor-workbench','ready':False},status_code=503)
        return {"app": "bidmonitor-workbench", "version": VERSION, "deployment": deployment,
                "ready": True, "library_read_only": library_read_only, **({'external_collector': True} if external_collector else {})}

    def notice_access(request):
        user = request.state.user
        if user['source_access']:
            return FULL_ACCESS
        return SourceAccess(states=auth.notice_access_states(user['id']))

    def source_or_404(key):
        for item in collector.sources():
            if item['id'] == key:
                return item
        raise HTTPException(404, '来源不存在')

    def require_source_management(request, source):
        user = request.state.user
        if user['role'] == 'admin':
            return
        if (not user.get('source_config_access') or source.get('origin') not in ('template', 'customer')
                or source.get('owner_user_id') != user['id']):
            raise HTTPException(403, '只能管理自己添加的来源')

    @app.get("/api/collection/status")
    def collection_status(request: Request):
        access = request.state.user['source_access']
        job = collector.snapshot()
        if not access:
            job = {k: job[k] for k in ('running', 'count', 'completed', 'total', 'failures', 'started_at', 'finished_at') if k in job}
            if job['running'] is None:
                job['message'] = '暂时无法确认服务器采集状态'
            else:
                job['message'] = '正在采集' if job['running'] else '等待采集'
        return {"collection": job, "schedule": schedule(request), "source_access": access,
                "source_access_revision": request.state.user.get('source_access_revision', '0'),
                "uptime_seconds": int(time.monotonic() - started_at) if owns_collector else collector.uptime_seconds()}

    @app.get("/api/meta")
    def meta(request: Request, compact: bool = False, include_sources: bool = False):
        access = request.state.user['source_access']
        sources = cached('sources',30,collector.sources) if access and include_sources else []
        if compact:
            fields = {'id', 'name', 'search_name', 'sectors', 'province', 'kind', 'channel',
                      'status', 'enabled', 'stored_count', 'coverage', 'url', 'scope',
                      'message', 'last_attempt', 'last_success', 'retry_at', 'evidence_url', 'feed_url'}
            sources = [{k: v for k, v in source.items() if k in fields} for source in sources]
        summary = cached('meta',15,store.meta)
        if not access:
            private_names = set(summary['sources'])
            summary = summary | {'sources': [], 'runs': []}
            for field, label in (('regions', 'region'), ('industries', 'industry')):
                summary[field] = [value for value in summary[field] if locked_label(label, value)]
            summary['members'] = [value for value in summary['members']
                                  if value not in private_names and public_text(value) == value]
        return summary | collection_status(request) | {"library_read_only": library_read_only, "source_config": SOURCE if access else {},
                               "source_configs": sources, "source_sectors": SECTORS, "source_industry_sectors": INDUSTRY_SOURCE_SECTORS, "scope": "all_industries",
                               "timezone": str(datetime.now().astimezone().tzinfo)}

    def get_project(request, key):
        item = store.project(key, source_access=notice_access(request))
        if not item:
            raise KeyError(key)
        return item

    def query_source_scope(industry, sector=''):
        if not industry and not sector:
            return None
        return collector.source_scope(industry, sector)

    if auth is not None:
        app.include_router(personal_router(auth, store, notice_access, query_source_scope))

    @app.get("/api/projects")
    def search(request: Request, q: str = Query("", max_length=300), region: str = "", notice_type: list[str] | None = Query(None, max_length=100),
               source: str = "", date_from: date | None = None, date_to: date | None = None,
               scope: Literal["all", "title"] = "all", limit: int = Query(20, ge=1, le=100),
               offset: int = Query(0, ge=0), tracked: bool = False, industry: str = "", category: str = "",
               availability: Literal["active", "open", "unknown", "closed", "all"] = "all",
               refine: str = Query("", max_length=300), source_sector: str = "",
               exclude: str = Query("", max_length=300), recent_days: int = 0,
               group_titles: bool = False, group_member_of: str = Query("", max_length=128),
               group_snapshot: int | None = Query(None, ge=0, le=2**63-1)):
        if date_from and date_to and date_from > date_to:
            raise ValueError("开始日期不能晚于结束日期")
        access = notice_access(request)
        if source and not access.all_sources:
            raise HTTPException(403, '解锁后可按网站来源筛选')
        sources = query_source_scope(industry, source_sector)
        return store.search(q, region, notice_type, source, str(date_from or ""), str(date_to or ""),
                            scope, limit, offset, tracked, industry, category, availability, refine,
                            source_ids=sources['ids'] if sources is not None else None,
                            source_names=sources['names'] if sources is not None else (), source_access=access,
                            exclude=exclude, recent_days=recent_days, group_titles=group_titles, group_member_of=group_member_of,
                            through_rowid=group_snapshot if group_titles else None)

    @app.get("/api/export")
    def export(request: Request, q: str = Query("", max_length=300), region: str = "", notice_type: list[str] | None = Query(None, max_length=100), source: str = "",
               date_from: date | None = None, date_to: date | None = None,
               scope: Literal["all", "title"] = "all", tracked: bool = False, industry: str = "", category: str = "",
               availability: Literal["active", "open", "unknown", "closed", "all"] = "all",
               refine: str = Query("", max_length=300), source_sector: str = "",
               exclude: str = Query("", max_length=300), recent_days: int = 0):
        if date_from and date_to and date_from > date_to:
            raise ValueError("开始日期不能晚于结束日期")
        access = notice_access(request)
        if source and not access.all_sources:
            raise HTTPException(403, '解锁后可按网站来源筛选')
        sources = query_source_scope(industry, source_sector)
        result = store.search(q, region, notice_type, source, str(date_from or ""), str(date_to or ""),
                              scope, 10000, 0, tracked, industry, category, availability, refine,
                              source_ids=sources['ids'] if sources is not None else None,
                              source_names=sources['names'] if sources is not None else (), source_access=access,
                              exclude=exclude, recent_days=recent_days)
        rows = result["items"]
        stream = io.StringIO(newline="")
        writer = csv.writer(stream)
        columns = {"title": "标题", "url": "原始URL", "published_at": "公告发布时间"}
        if not access.all_sources and not any(row.get('source_access') for row in rows):
            del columns["url"]
        writer.writerow(columns.values())
        for row in rows:
            values = [str(row.get(k) or "") for k in columns]
            writer.writerow(["'" + v if v.lstrip().startswith(("=", "+", "-", "@")) else v for v in values])
        return Response("\ufeff" + stream.getvalue(), media_type="text/csv; charset=utf-8",
                        headers={"Content-Disposition": "attachment; filename=bidmonitor-projects.csv",
                                 "X-Export-Count": str(len(rows)),
                                 "X-Export-Truncated": "true" if result["total"] > len(rows) else "false"})

    @app.post("/api/projects", status_code=201)
    def add_project(request: Request, body: ProjectInput):
        key, created = store.upsert_project(body.model_dump(), source_access=notice_access(request))
        return {"project": get_project(request, key), "created": created}

    @app.get("/api/projects/{key}")
    def detail(request: Request, key: str):
        return get_project(request, key)

    @app.patch("/api/projects/{key}")
    def edit_project(request: Request, key: str, body: ProjectEditInput):
        changes = body.model_dump(exclude_unset=True, exclude={"expected_revision"})
        access = notice_access(request)
        if not access.allows(key) and changes.keys() & {'url', 'source', 'title', 'purchaser', 'agency', 'project_no', 'content'}:
            raise HTTPException(403, '解锁后可编辑完整标题、单位及原文信息')
        return {"project": store.edit_project(key, changes, body.expected_revision, source_access=access), "created": False}

    @app.post("/api/projects/{key}/detail")
    def refresh_detail(request: Request, key: str, force: bool = False):
        get_project(request, key)
        if not notice_access(request).allows(key):
            raise HTTPException(403, '解锁后可抓取正文与附件')
        if detail_service is None:
            raise HTTPException(503, '当前入口为只读公告库，无法抓取正文')
        queued = store_details.requeue(store, key, force=force)
        state = store_details.job_state(store, key) or {}
        active = state.get('state') in ('pending', 'running')
        if force and auth is not None:
            auth.audit(request.state.user['id'], 'detail_refresh_requested', key, 200)
        if queued or active:
            message = '已重新加入正文抓取队列' if force else '已加入正文抓取队列'
        elif state.get('state') == 'done':
            message = '正文已完成；如需重新抓取请使用强制刷新'
        else:
            message = '正文已在队列或已完成'
        return {'queued': bool(queued or active), 'message': message, 'state': state.get('state', '')}

    @app.get("/api/projects/{key}/attachments")
    def project_attachments(request: Request, key: str):
        get_project(request, key)
        if not notice_access(request).allows(key):
            raise HTTPException(403, '解锁后可查看附件')
        items = store_details.list_attachments(store, key)
        return {'items': [{k: row[k] for k in ('id', 'name', 'url', 'status', 'size', 'content_type', 'error')}
                          for row in items],
                'root': '' if not items else store_details.attachments_root(store).name}

    @app.get("/api/attachments/{attachment_id}/download")
    def download_attachment(request: Request, attachment_id: str):
        with store.connection() as db:
            row = db.execute('SELECT * FROM project_attachments WHERE id=?', (attachment_id,)).fetchone()
        if not row:
            raise HTTPException(404, '附件不存在')
        if not notice_access(request).allows(row['project_id']):
            raise HTTPException(403, '解锁后可下载附件')
        if row['status'] != 'done':
            raise HTTPException(409, '附件尚未下载完成')
        try:
            attachment_path = store_details.resolve_attachment_path(store, row)
        except (store_details.AttachmentPathError, FileNotFoundError, OSError):
            raise HTTPException(409, '附件文件不可用，请重新抓取正文与附件') from None
        if auth is not None:
            auth.audit(request.state.user['id'], 'attachment_downloaded', attachment_id, 200)
        return FileResponse(attachment_path, filename=row['name'] or attachment_path.name,
                            headers={'X-Content-Type-Options': 'nosniff'})

    @app.post("/api/detail/backfill")
    def backfill_details(request: Request, days: int = Query(90, ge=1, le=365), limit: int = Query(200, ge=1, le=2000)):
        if request.state.user['role'] != 'admin':
            raise HTTPException(403, '需要管理员权限')
        if detail_service is None:
            raise HTTPException(503, '当前入口为只读公告库，无法抓取正文')
        queued = store_details.enqueue_pending(store, limit, days)
        return {'queued': queued, 'days': days}

    @app.post("/api/projects/{key}/lead")
    def convert(request: Request, key: str, body: OwnerInput):
        lead, created = store.create_lead(key, body.owner)
        return {"id": lead, "created": created, "project": get_project(request, key)}

    @app.get("/api/leads")
    def leads(request: Request, owner: str = "", stage: str = "", q: str = "", due: bool = False):
        rows = store.leads(owner, stage, q, due, source_access=notice_access(request))
        return {"items": rows, "total": len(rows)}

    @app.patch("/api/leads/{key}")
    def edit_lead(request: Request, key: str, body: LeadInput):
        return store.update_lead(key, body.model_dump(exclude_unset=True, exclude={"version"}), body.version,
                                 source_access=notice_access(request))

    @app.post("/api/leads/{key}/notes", status_code=201)
    def add_note(key: str, body: NoteInput):
        store.add_note(key, body.body)
        return {"saved": True}

    @app.post("/api/members", status_code=201)
    def add_member(body: MemberInput):
        store.add_member(body.name)
        return {"members": store.meta()["members"]}

    @app.post("/api/sources/import")
    def import_sources(body: SourceImportInput):
        return collector.import_sources(body.csv)

    @app.get("/api/sources")
    def sources(request: Request, industry: str = "", sector: str = "", summary: bool = False):
        if not request.state.user.get('source_config_access'):
            return {"items": []}
        rows = [s for s in cached('sources',30,collector.sources) if matches_industry(s, industry) and matches_industry(s, sector)]
        try:
            profile = collection_ops.get_profile(store)
            profile_sources = profile.get('sources') or {}
            profile_on = collection_ops.profile_scheduler_active()
        except Exception:
            profile_sources, profile_on = {}, False
        for row in rows:
            cfg = profile_sources.get(row.get('id')) or {}
            scheduled = bool(profile_on and profile.get('enabled', True)
                             and row.get('id') in profile_sources and cfg.get('enabled', True))
            row['profile_scheduled'] = scheduled
            row['auxiliary'] = not scheduled
        if summary:
            fields = {'id','name','search_name','sectors','province','kind','channel','status','enabled','stored_count','coverage','url','profile_scheduled','auxiliary'}
            rows = [{k:v for k,v in s.items() if k in fields} for s in rows]
        return {"items": rows}

    @app.get('/api/sources/details')
    def source_details(request: Request, ids: list[str] = Query(min_length=1,max_length=100)):
        if not request.state.user.get('source_config_access'):
            return {"items": []}
        if any(len(key)>100 for key in ids):
            raise ValueError('来源编号过长')
        wanted=set(ids)
        return {'items':[s for s in cached('sources',30,collector.sources) if s['id'] in wanted]}

    @app.patch("/api/sources/{key}")
    def configure_source(request: Request, key: str, body: SourceInput):
        require_source_management(request, source_or_404(key))
        return collector.enable(key, body.enabled)

    @app.post("/api/sources/{key}/collect")
    def collect_one(request: Request, key: str, industry: str = "", sector: str = ""):
        require_source_management(request, source_or_404(key))
        return collector.start(key, industry=industry, sector=sector)

    @app.post('/api/sources', status_code=201)
    def create_source(request: Request, body: NewSourceInput):
        if not request.state.user.get('source_config_access'):
            raise HTTPException(403, '需要来源管理权限')
        from .collectors.registry import normalize_source, source_identity
        try:
            source = normalize_source({'name': body.name, 'url': body.url,
                                       'province': body.province, 'kind': body.kind})
        except ValueError as error:
            raise HTTPException(400, str(error)) from None
        known = {source_identity({'url': item.get(field)})
                 for item in collector.sources() for field in ('url', 'list_url') if item.get(field)}
        if source_identity({'url': source['url']}) in known:
            raise HTTPException(409, '该网址已在来源库中，请直接为它添加栏目')
        source.update(origin='customer', owner_user_id=request.state.user['id'])
        if not collector.add_sources([source])['added']:
            raise HTTPException(409, '该网址已在来源库中，请直接为它添加栏目')
        with store.connection() as db:
            db.execute('UPDATE workbench_sources SET origin=?, owner_user_id=?, updated_at=? WHERE id=?',
                       ('customer', request.state.user['id'],
                        datetime.now(timezone.utc).isoformat(timespec='seconds'), source['id']))
        collector.attach_channels()
        return source_or_404(source['id'])

    @app.get('/api/sources/{key}/channels')
    def channels(request: Request, key: str):
        if not request.state.user.get('source_config_access'):
            raise HTTPException(403, '需要来源管理权限')
        source_or_404(key)
        return {'items': list_channels(store, key)}

    @app.post('/api/sources/{key}/channels', status_code=201)
    def add_channel(request: Request, key: str, body: ChannelInput):
        source = source_or_404(key)
        require_source_management(request, source)
        if len(json.dumps(body.config, ensure_ascii=False)) > 20000:
            raise HTTPException(400, '栏目规则过大')
        target = (urlsplit(body.url).hostname or '').removeprefix('www.')
        registered = (urlsplit(source.get('url') or '').hostname or '').removeprefix('www.')
        if registered and target != registered:
            raise HTTPException(400, '栏目地址必须与登记来源同一站点')
        try:
            return create_channel(store, key, body.url, body.label, body.config,
                                  user_id=request.state.user['id'])
        except ValueError as error:
            raise HTTPException(400, str(error)) from None

    @app.patch('/api/channels/{channel_id}')
    def edit_channel(request: Request, channel_id: str, body: ChannelEditInput):
        channel = get_channel(store, channel_id)
        if not channel:
            raise HTTPException(404, '栏目不存在')
        require_source_management(request, source_or_404(channel['source_id']))
        try:
            return update_channel(store, channel_id, label=body.label, config=body.config,
                                  user_id=request.state.user['id'], expected_version=body.version)
        except ConflictError as error:
            raise HTTPException(409, str(error)) from None
        except ValueError as error:
            raise HTTPException(400, str(error)) from None

    @app.post('/api/channels/probe')
    def probe(request: Request, body: ProbeInput):
        if not request.state.user.get('source_config_access'):
            raise HTTPException(403, '需要来源管理权限')
        try:
            reserve_usage(store, request.state.user['id'], 'probe')
        except ValueError as error:
            raise HTTPException(429, str(error)) from None
        from .collectors.browser import RenderUnavailable, rendered_page
        try:
            html, final = (rendered_page(body.url) if body.render else fetch_page(body.url))
            report = probe_html(html, final)
        except RenderUnavailable as error:
            raise HTTPException(409, str(error)) from None
        except ValueError as error:
            raise HTTPException(400, str(error)) from None
        report['rendered'] = bool(body.render)
        report['probe_id'] = record_probe(store, body.url, report, user_id=request.state.user['id'])
        return report

    @app.post('/api/channels/{channel_id}/dry-run')
    def channel_dry_run(request: Request, channel_id: str):
        channel = get_channel(store, channel_id)
        if not channel:
            raise HTTPException(404, '栏目不存在')
        source = source_or_404(channel['source_id'])
        require_source_management(request, source)
        try:
            reserve_usage(store, request.state.user['id'], 'dry_run')
        except ValueError as error:
            raise HTTPException(429, str(error)) from None
        from .collectors.channels import render_mode
        from .collectors.browser import RenderUnavailable, rendered_page
        mode = render_mode(channel)
        try:
            if mode in ('auto', 'always'):
                try:
                    html, final = rendered_page(channel['url'])
                except RenderUnavailable as error:
                    if mode == 'always':
                        raise HTTPException(409, str(error)) from None
                    html, final = fetch_page(channel['url'])
            else:
                html, final = fetch_page(channel['url'])
            report = dry_run(html, final, channel, source)
        except ValueError as error:
            raise HTTPException(400, str(error)) from None
        report['probe_id'] = record_probe(
            store, channel['url'],
            dict(report, final_url=final, dated_rows=report['dated'], candidate_rows=report['rows']),
            channel_id=channel_id, user_id=request.state.user['id'])
        return report

    @app.post('/api/channels/{channel_id}/publish')
    def channel_publish(request: Request, channel_id: str):
        channel = get_channel(store, channel_id)
        if not channel:
            raise HTTPException(404, '栏目不存在')
        require_source_management(request, source_or_404(channel['source_id']))
        probe_row = recent_probe(store, channel_id)
        if not probe_row or not probe_row['dated_rows']:
            raise HTTPException(400, '请先试采，确认能读到带发布日期的公告后再发布')
        published = publish_channel(store, channel_id, user_id=request.state.user['id'])
        collector.attach_channels()
        return published

    @app.get('/api/channels/{channel_id}/history')
    def channel_versions(request: Request, channel_id: str):
        channel = get_channel(store, channel_id)
        if not channel:
            raise HTTPException(404, '栏目不存在')
        require_source_management(request, source_or_404(channel['source_id']))
        return {'current': channel['version'], 'items': channel_history(store, channel_id)}

    @app.post('/api/channels/{channel_id}/rollback')
    def channel_rollback(request: Request, channel_id: str, version: int | None = None):
        channel = get_channel(store, channel_id)
        if not channel:
            raise HTTPException(404, '栏目不存在')
        require_source_management(request, source_or_404(channel['source_id']))
        try:
            restored = rollback_channel(store, channel_id, version, user_id=request.state.user['id'])
        except ValueError as error:
            raise HTTPException(400, str(error)) from None
        collector.attach_channels()
        return restored

    @app.get('/api/templates')
    def templates(request: Request):
        if not request.state.user.get('source_config_access'):
            raise HTTPException(403, '需要来源管理权限')
        return {'items': source_templates()}

    @app.post('/api/templates/{template_id}/instantiate', status_code=201)
    def instantiate(request: Request, template_id: str):
        if not request.state.user.get('source_config_access'):
            raise HTTPException(403, '需要来源管理权限')
        template = next((row for row in source_templates() if row['id'] == template_id), None)
        if not template:
            raise HTTPException(404, '模板不存在')
        from .collectors.registry import normalize_source, source_identity
        seed = instantiate_template(template)
        wanted = source_identity({'url': seed['url']})
        existing = next((item for item in collector.sources()
                         if any(item.get(field) and source_identity({'url': item[field]}) == wanted
                                for field in ('url', 'list_url'))), None)
        if existing is not None:
            user = request.state.user
            if not (user['role'] == 'admin' or (existing.get('origin') in ('template', 'customer')
                                                and existing.get('owner_user_id') == user['id'])):
                raise HTTPException(409, '该来源已在平台目录中，请联系管理员为它添加栏目；也可在下方新建自己的来源')
            try:
                created = [create_channel(store, existing['id'], channel['url'], channel['label'],
                                          {k: v for k, v in channel.items() if k not in ('url', 'label')},
                                          user_id=user['id']) for channel in seed['channels']]
            except ValueError as error:
                raise HTTPException(409, str(error)) from None
            collector.attach_channels()
            return {'source': existing, 'channels': created, 'reused': True}
        source = normalize_source({'name': seed['name'], 'url': seed['url'],
                                   'province': seed['province'], 'kind': seed['kind']})
        source.update(origin='template', template_id=template['id'],
                      template_version=template['version'], owner_user_id=request.state.user['id'],
                      adapter='rules',
                      config={'hosts': list(template.get('hosts') or seed.get('hosts') or []),
                              'policy': {'detail': True, 'stealth': True, 'render': 'never'}})
        if not collector.add_sources([source])['added']:
            raise HTTPException(409, '该来源已在来源库中，请直接在下面为它添加栏目')
        with store.connection() as db:
            db.execute('''UPDATE workbench_sources SET origin=?, template_id=?, template_version=?,
                          owner_user_id=?, config=?, updated_at=? WHERE id=?''',
                       ('template', template['id'], template['version'], request.state.user['id'],
                        json.dumps(source['config'], ensure_ascii=False),
                        datetime.now(timezone.utc).isoformat(timespec='seconds'), source['id']))
        created = [create_channel(store, source['id'], channel['url'], channel['label'],
                                  {k: v for k, v in channel.items() if k not in ('url', 'label')},
                                  user_id=request.state.user['id'])
                   for channel in seed['channels']]
        collector.attach_channels()
        return {'source': source_or_404(source['id']), 'channels': created}

    @app.get("/api/schedule")
    def schedule(request: Request):
        schedule_data = collector.schedule_snapshot()
        if request.state.user['source_access']:
            return schedule_data
        return {k: schedule_data[k] for k in ('enabled', 'continuous', 'interval_minutes', 'pages_per_source',
                                              'max_sources_per_round', 'max_pages_per_round',
                                              'next_run', 'last_run') if k in schedule_data}

    @app.put("/api/schedule")
    def configure_schedule(body: ScheduleInput):
        return collector.configure(**body.model_dump())

    @app.post("/api/collect")
    def start_collection(pending_only: bool = False, industry: str = "", sector: str = "", source: str = "", body: CollectionScopeInput | None = None):
        return collector.start(pending_only=pending_only, industry=industry, sector=sector, source_name=source,
                               source_ids=body.source_ids if body is not None else None)

    @app.post("/api/collect/provincial")
    def collect_provincial(industry: str = "", sector: str = "", body: CollectionScopeInput | None = None):
        return collector.start(provincial=True, industry=industry, sector=sector,
                               source_ids=body.source_ids if body is not None else None)

    @app.post("/api/collect/stop")
    def stop_collection():
        with collector.lock:
            if collector.schedule['continuous']:
                collector.configure(False, collector.schedule['interval_minutes'], collector.schedule['pages_per_source'], continuous=True)
            collector.stop.set()
        return {"message": "已请求停止，当前网页请求结束后生效"}

    @app.get('/api/awards/search')
    def awards_search(request: Request, q: str = Query('', max_length=200), supplier: str = Query('', max_length=100),
                      purchaser: str = Query('', max_length=100), project_code: str = Query('', max_length=150),
                      date_from: date | None = None, date_to: date | None = None,
                      limit: int = Query(20, ge=1, le=200), offset: int = Query(0, ge=0)):
        require_ops_read(request)
        if date_from and date_to and date_from > date_to:
            raise ValueError('开始日期不能晚于结束日期')
        return awards_store().search(q=q, supplier=supplier, purchaser=purchaser, project_code=project_code,
                                     date_from=str(date_from or ''), date_to=str(date_to or ''),
                                     limit=limit, offset=offset)

    @app.get('/api/awards/analyze')
    def awards_analyze(request: Request, q: str = Query('', max_length=200), purchaser: str = Query('', max_length=100),
                       date_from: date | None = None, date_to: date | None = None,
                       limit: int = Query(20, ge=1, le=100)):
        require_ops_read(request)
        if date_from and date_to and date_from > date_to:
            raise ValueError('开始日期不能晚于结束日期')
        return awards_store().analyze(q=q, purchaser=purchaser, date_from=str(date_from or ''),
                                      date_to=str(date_to or ''), limit=limit)

    def require_ops_read(request: Request):
        if request.state.user.get('role') not in ('admin', 'operator'):
            raise HTTPException(403, '仅管理员或运营账号可查看采集监控')

    def require_ops_admin(request: Request):
        if request.state.user.get('role') != 'admin':
            raise HTTPException(403, '需要管理员权限')

    @app.get('/api/collection/ops/guizhou')
    def guizhou_ops_overview(request: Request):
        require_ops_read(request)
        return collection_ops.overview(store, collector)

    @app.get('/api/collection/ops/guizhou/runs')
    def guizhou_ops_runs(request: Request, source_id: str = Query('', max_length=80),
                         hours: int = Query(24, ge=1, le=720), limit: int = Query(100, ge=1, le=500)):
        require_ops_read(request)
        return {'items': collection_ops.list_runs(store, source_id=source_id, hours=hours, limit=limit)}

    @app.get('/api/collection/ops/guizhou/rate-limits')
    def guizhou_ops_rate_limits(request: Request, source_id: str = Query('', max_length=80),
                                hours: int = Query(24, ge=1, le=720), limit: int = Query(100, ge=1, le=500)):
        require_ops_read(request)
        return {'items': collection_ops.list_rate_limits(store, source_id=source_id, hours=hours, limit=limit)}

    @app.get('/api/collection/ops/alerts')
    def guizhou_ops_alerts(request: Request, state: str = Query('open', max_length=20),
                           level: str = Query('', max_length=20), source_id: str = Query('', max_length=80),
                           limit: int = Query(100, ge=1, le=500)):
        require_ops_read(request)
        return {'items': collection_ops.list_alerts(store, state=state, level=level, source_id=source_id, limit=limit)}

    @app.post('/api/collection/ops/alerts/{alert_id}/ack')
    def guizhou_ops_ack_alert(request: Request, alert_id: int):
        require_ops_admin(request)
        collection_ops.ack_alert(store, alert_id, request.state.user['id'])
        if auth is not None:
            auth.audit(request.state.user['id'], 'collection_alert_ack', str(alert_id), 200)
        return {'saved': True}

    @app.post('/api/collection/ops/alerts/{alert_id}/resolve')
    def guizhou_ops_resolve_alert(request: Request, alert_id: int):
        require_ops_admin(request)
        collection_ops.resolve_alert(store, alert_id)
        if auth is not None:
            auth.audit(request.state.user['id'], 'collection_alert_resolve', str(alert_id), 200)
        return {'saved': True}

    @app.post('/api/collection/ops/guizhou/run')
    def guizhou_ops_run(request: Request, body: OpsRunInput | None = None):
        require_ops_admin(request)
        profile = collection_ops.get_profile(store)
        configured = [sid for sid, cfg in (profile.get('sources') or {}).items() if cfg.get('enabled', True)]
        requested = list(body.source_ids) if body and body.source_ids else configured
        unknown = [sid for sid in requested if sid not in configured]
        if unknown:
            raise HTTPException(400, '来源不在当前贵州 Profile 中：' + '、'.join(unknown))
        current = {s['id']: s for s in collector.sources()}
        current_iso = datetime.now(timezone.utc).isoformat(timespec='seconds')
        cooling = [sid for sid in requested if ((current.get(sid) or {}).get('retry_at') or '') > current_iso]
        if cooling:
            raise HTTPException(409, '以下来源仍在限流冷却中，请先确认或清冷却：' + '、'.join(cooling))
        if any(sid not in current for sid in requested):
            raise HTTPException(404, '配置的来源不存在：' + '、'.join(sid for sid in requested if sid not in current))
        job = collector.start(automatic=False, source_ids=requested)
        if auth is not None:
            auth.audit(request.state.user['id'], 'collection_ops_run', ','.join(requested), 200)
        return job

    @app.post('/api/collection/ops/sources/{source_id}/clear-cooldown')
    def guizhou_ops_clear_cooldown(request: Request, source_id: str):
        require_ops_admin(request)
        try:
            collection_ops.clear_cooldown(store, source_id)
        except KeyError:
            raise HTTPException(404, '来源不存在') from None
        if auth is not None:
            auth.audit(request.state.user['id'], 'collection_cooldown_cleared', source_id, 200)
        return {'saved': True}

    @app.patch('/api/collection/ops/guizhou/profile')
    def guizhou_ops_profile(request: Request, body: OpsProfileInput):
        require_ops_admin(request)
        profile = collection_ops.update_profile(store, body.model_dump(exclude_none=True))
        if auth is not None:
            auth.audit(request.state.user['id'], 'collection_profile_updated', 'guizhou', 200)
        return profile

    app.mount("/assets", StaticFiles(directory=WEB / "assets"), name="assets")
    app.add_middleware(RequestBodyLimitMiddleware)
    return app


def __getattr__(name):
    if name == 'app':
        app = create_app()
        globals()['app'] = app
        return app
    raise AttributeError(name)
