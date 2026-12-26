# 实施进展记录（2026-12-23 第一轮开发）

> 依据：[技术开发方案计划](DEV-PLAN-2026-12-23.md)、[复审与验证记录](AUDIT-2026-12-23-REVIEW.md)。  
> 本轮目标：完成 M1 安全/数据可靠性止血，并交付 M2 中可独立验证的采集可靠性、内容质量、前端/桌面端修复。  
> 说明：本轮未提交 Git commit，未 `git add`；工作区原有未提交改动全部保留。当前所有验证均为 Windows 本机 + 临时目录 + 合成/脱敏样本；真实 Linux 服务器、真实 Chrome、真实受控代理、真实来源站点仍需在目标环境验收（见第 6 节）。
>
> 后续进展：本记录第 5 节中的 WP-DATA-01、严格调度、priority 恢复命令、备份监控组件、真实浏览器 UI 回归已在[第二轮实施记录](IMPLEMENTATION-2026-12-24.md)中完成。**环境说明更正**：本机 Docker 开发/调试场景以 `docker/compose.yaml`（test / runtime / runtime-browser）为准；文中“Linux 服务器 / systemd”仅是 `docs/DELIVERY.md` 的另一种交付路径，不是本机 Docker 开发前提。

## 1. 总体结果

| 项 | 结果 |
| --- | --- |
| 单元/集成测试（pytest） | **396 passed, 1 skipped, 580 subtests passed**（310.76s） |
| 单元测试（unittest discover，同 CI 主命令） | **Ran 394 tests, OK (skipped=1)**（309.335s）；其后新增的 3 项 API 回归测试另行以 unittest 运行 **OK** |
| JS 语法 | `app.js`、`alerts.js`、`login.js` 均通过 `node --check` |
| 浏览器 UI 冒烟 | `scripts/ops/channel_ui_smoke.py` 通过：模板 20、栏目保存/列表、详情弹窗、**0 JS 错误** |
| 核心修复 | M1 全部代码项完成；M2 除 WP-DATA-01（产品契约变更）与严格模式待办外，本轮列出的修正已落地 |
| 发布包 | 发布门禁已修复并生效；当前工作区 8 个运行模块仍未跟踪，构建会按设计失败，需纳入 Git 后再出包 |

## 2. 已完成工作包

### WP-SEC-01 / WP-NET-01：统一出口、防 SSRF、浏览器受控代理

**新增/修改文件**：
- 新增 `apps/workbench/bidmonitor_workbench/collectors/egress.py`
- 修改 `collectors/transport.py`、`collectors/detail.py`、`collectors/browser.py`、`collectors/browser_titles.py`
- 修改 `manage.py`（新增 `egress-check`）
- `deploy/workbench.env.example`
- 测试：新增 `tests/test_egress.py`，更新 `tests/test_browser_titles.py`

**行为**：
- HTTP direct 模式继续解析并绑定公网 IP；新增 `BIDMONITOR_EGRESS_MODE=direct|proxy` 与 `BIDMONITOR_EGRESS_PROXY`。
- proxy 模式仅通过管理员配置的受控代理出网；应用仍拒绝私网/回环字面量、`localhost`、`.local`、非法 scheme/userinfo；代理地址/凭据不写入日志与审计。
- 浏览器 direct 模式强制使用应用内置的 **loopback egress guard proxy**（`PublicEgressProxy`）：Chrome 通过 `--proxy-server` + `--proxy-bypass-list=<-loopback>` 把所有请求（包括重定向、子资源、点击打开的新窗口）送入守卫代理；守卫代理在建立上游连接前解析并校验全部地址为公网，拒绝私网/混合 DNS。proxy 模式 Chrome 使用受控上游代理。
- 浏览器导航前、每次重定向后与 `rendered_page` 最终 URL 均执行 `validate_public_target`；失败抛 `RenderUnavailable`/`ValueError`，不把页面写入正文。
- 浏览器导航/点击接入与 HTTP 共享的 `transport.acquire_host` 限速与 `record_host_cooldown` 冷却；点击式解析对每次点击前执行限速，遇到验证/限流页回写 1 小时冷却。
- `browser_titles.build_row` 不再取上下文首个日期：仅接受显式 `published_at` 或带“发布时间/发布日期/公告日期/发布于”标签的日期；同名标题按出现序号逐一点击，不再静默漏采。
- `python -m apps.workbench.bidmonitor_workbench.manage egress-check --url <url>` 输出模式、DNS 地址、是否公网、失败原因；失败退出码 2。当前机器实测：`www.ggzy.gov.cn -> 198.18.1.40`，正确诊断“DNS 返回 198.18.0.0/15（常见代理 fake-IP），请配置受控代理出口”。

**测试证据**：
- `tests/test_egress.py`：私网/混合 DNS 拒绝、proxy 模式、guarded CONNECT/plain HTTP 隧道（本地 mock 目标）、`public_session` 代理配置、浏览器参数、`rendered_page` 私网起始/最终 URL 拒绝等。
- 真实 Chrome/真实上游代理未在本机运行（Selenium 非当前测试依赖）；已通过 fake driver + 本地 mock 连接验证守卫代理逻辑，**上线前必须在目标浏览器环境复跑真实 Chrome 用例**。

### WP-SEC-02：解锁摘要与统计口径

- `storage/workbench.py`：`projects` 增加 `revision` 计数列（启动迁移添加，默认 1）；`upsert_project`/`set_detail`/`edit_project` 更新时递增；`project_revision()` 返回计数字符串，不再返回隐藏字段的无盐 SHA-256。
- `api.py`：`ProjectEditInput.expected_revision` 放宽为最多 64 字符（兼容旧 64 位摘要表单返回 409 而非 422）。
- `meta.details_ready` 只统计 `search_visible=1` 的记录。
- 旧 P1-7 中 `availability`/`meta` 泄露判断已按复审降级；本轮只做上述必要加固。

### WP-OPS-01：备份/恢复 v3、附件相对路径、Windows 句柄修复

**修改文件**：`manage.py`、`storage/details.py`、`collectors/detail_service.py`、`storage/migrations.py`、测试 `test_workbench_operations.py`/`test_lifecycle_ops.py`/`test_alert_integration.py`。

**行为**：
- SQLite 备份连接显式关闭（`closing`），修复 Windows `WinError 5/32`。
- 新增强制 `format 3` 清单：核心 DB（`bids.db`/`security.db`/可选 `alerts.db`）+ 组件 `attachments`、可选 `customer_access.db`（`--customer-access-db` / `BIDMONITOR_CUSTOMER_ACCESS_DB`）、`priority_pilot`（`--priority-db` / `BIDMONITOR_PRIORITY_DB`，连同 `.pages`）。保留 v1/v2 清单校验与恢复。
- 备份前/恢复时校验 required 组件、sha256、大小、符号链接/路径安全；恢复先写临时目录，再原子发布；目标已存在拒绝覆盖；恢复后清除 sessions、暂停 alerts、在恢复后的 `security.db` 写入 `restore` 审计并输出 JSON。
- `project_attachments` 新增 `storage_key`（相对附件根），迁移为旧 `done` 记录回填（仅位于当前附件根下的路径）；下载优先使用 `storage_key` 严格根内解析，旧绝对 `path` 仅作只读兼容；`api.py` 下载端点已接入 `resolve_attachment_path`，文件缺失/越界返回 409。
- `attachments-clean` 增加 mtime 宽限、二次引用确认、过期 `.part` 清理；`manage.py` CLI 增加 `--customer-access-db/--priority-db/--attachments-root`、restore `--components-root`，`create-user` 补齐 `operator` 角色。
- 说明：恢复的外部组件默认位于 `<restored>/components/...`；若部署需要恢复到系统固定路径（如 `/var/lib/bidmonitor-priority`），恢复时应传 `--components-root` 并按部署手册布置。

### WP-OPS-02：详情任务租约与强制刷新

**修改文件**：`storage/details.py`、`collectors/detail_service.py`、`storage/migrations.py`、`api.py`。

- `detail_jobs` 新增 `claimed_at/lease_until/worker_id/claim_count`；`claim` 带 15 分钟租约，`renew`、`recover_expired`（过期回收，`claim_count>=5` 置 failed）、`release_worker`（优雅关闭释放）、`finish(worker_id=...)` 防回收后旧 worker 覆盖结果。
- `DetailService` 启动与每轮 tick 回收过期租约；`close()` 停止并释放本 worker 未完成任务；下载处理前 `renew` 剩余项。
- `storage/details.requeue(store, project_id, *, force=False)`：普通模式创建/重试 failed；`force=True` 任意状态重置 pending、attempts/claim_count=0，并重置该公告 failed 附件；旧正文保留到新正文成功替换。
- `POST /api/projects/{key}/detail?force=true` 已接入，默认 `force=false` 向后兼容；`force` 请求写审计 `detail_refresh_requested`；响应 `queued` 在任务 pending/running 时为 true（修复测试竞态）。
- 测试：租约过期回收、优雅关闭释放、强制刷新、附件重置、失败退避；`test_workbench_operations`/`test_detail_pipeline` 等 69 项通过。

### WP-OPS-03：附件重试/配额/类型/清理

**修改文件**：`storage/details.py`、`collectors/detail_service.py`、`manage.py`。

- `project_attachments` 新增 `attempts/next_at`；`fail_attachment` 区分可重试/终态，退避 15/60/240 分钟、支持 `Retry-After`（上限 24h），3 次后 failed；`pending_attachments` 只取到期项。
- `download_attachment`：单文件 50MB、单公告 200MB、每日 200 个/2GB（均可用环境变量覆盖）；流式下载到 `.incoming/*.part`，校验扩展名、Content-Type 白名单、文件头魔数、大小/配额；重定向逐跳 `public_url` 校验；按 sha256 内容寻址原子落盘并返回 `storage_key`。
- 日配额通过 `usage_daily(kind='attachment')` 记录，单 worker 串行执行；清理宽限与二次确认见 WP-OPS-01。
- 已知取舍：严格 Content-Type 白名单不接受 `application/octet-stream`；部分站点以通用二进制类型提供附件时需将其加入白名单（魔数仍校验）。

### WP-COL-01 / WP-COL-02：采集预算、调度、可靠性缺陷修复

**修改文件**：`collectors/collection.py`、`provincial_more.py`、`provincial.py`、`channels.py`、`priority_audit.py`、`priority_collector.py`、`storage/channels.py`、`api.py`、`web/index.html`、`web/assets/app.js`。

- **每轮预算**：`collection_schedule` 新增 `max_sources_per_round`（默认 200）与 `max_pages_per_round`（默认 600），自动补齐旧设置；自动轮与手动批量轮按 `verified rule_channel > status=success > 其他` 排序选源，逐源分配 `min(pages_per_source, 剩余页数)`，超出顺延并记录 `deferred/deferred_sources/budget`；发现来源也在预算内入队；手动单源不受预算限制。设置页新增两个输入并通过 `PUT /api/schedule` 持久化。
- **窗口去重**：`provincial_more.collect_window` 同时比较本轮上一页与持久化签名，重复页告警并不推进 page/signature。
- **异常隔离**：`collection._collect` 逐 future 捕获异常，所有 future 消费完后抛 `RoundInterrupted`，保留 active round/queue 行，下一次 tick 立即续跑；不再因单个来源 SQLite 错误中断整波。
- **广西 49 页上限**：`provincial.collect_public_search` 写 `done=True/capped=True/cap_reason='公开检索仅前49页'`，不重置游标，后续轮次零请求。
- **栏目规则**：新增 `validate_channel_config(config)`；保存/更新时校验 CSS 选择器、`detail_pattern`/`exclude_patterns` 正则、分页 mode、`max_pages`、`next` 模板含 `{page}`、interval；解析入口坏规则 fail-closed 抛 `needs_rule`；`pagination_state` 区分自然结束与 `max_pages` 截断并设置 `truncated`/warning；`update_channel` 支持 `expected_version` CAS，失配 `ConflictError`，API 返回 409；前端保存提交 `activeChannel.version`。
- **priority_audit**：`compare` 复用 `url_keys/existing_project_id` 查 URL 别名，并用 `is_result_notice` 排除结果类。
- **priority_collector**：状态库新增 `write_retries`，永久性数据错误 5 次后置 `needs_manual` 并保留 pending payload；瞬时 `sqlite3.OperationalError` 仍退避重试；身份校验失败时关闭状态库连接（修复 Windows 清理）。
- **正文质量门**：`detail.py` 新增 `body_fallback_problem`，仅在未命中独立正文容器时检查；拒绝过短正文、链接占比 >35%、加载壳+导航元素组合、多个模板文字+短正文的导航页；`tests/test_detail_quality.py` 3 项通过（含 171 字 SPA 壳页拒绝、无容器正例接受、article 容器正例）。
- 未做：`auto_verified` 列与 `BIDMONITOR_STRICT_AUTO` 严格调度（需新迁移/运营批准流程，见待办）；`manage priority-recover` 未实现。

### WP-UI-01 / WP-UI-02 / WP-DESK-01：前端与桌面端

**修改文件**：`web/index.html`、`web/assets/app.js`、`app.css`、`account.css`、`alerts.js`、`login.js`；`apps/desktop/bidmonitor_desktop/gui.py`、`deprecation.py`；`packaging/BidMonitorDesktop.spec`；测试 `test_desktop_deprecation.py`、新增 `test_desktop_gui_notify.py`、`test_workbench_frontend_ui.py`。

- **栏目配置**：表单 dirty 状态；修改后试采/发布提示先保存并禁用发布；试采成功后才启用发布；模板创建/新建来源后选中新来源；`loadChannels` 请求序号 + 当前来源校验；切换来源重置 activeChannel/表单/试采/发布；非管理员按 `can_manage` 或 `origin+owner_user_id` 过滤可管理来源。
- **导航与交互**：移动端新增账号区（改密/退出可达）；导出改 `fetch`+Blob，日期预检、400/500 页内错误不跳页、401 回登录页、读取 `X-Export-Truncated` 并保留 >10000 预提示；`api()` 写后刷新失败不误报写失败；设置页 `Promise.allSettled` + 当前面板错误；`loadAccounts` 健康信息失败局部处理。
- **兼容性**：`alerts.js` 使用 `randomUUID -> getRandomValues -> fallback` 生成幂等键；`login.js` 使用 `AbortController` 超时兼容封装（不再依赖 `AbortSignal.timeout`）。
- **可访问性**：三个 dialog 加 `aria-labelledby` + 可见标题 id + `.dialog-status`；详情页签加 `role=tablist/tab/tabpanel`/`aria-selected`/键盘切换；保存后焦点回到标题；`--muted` 改为 `#526177`（白底 6.30:1、`--bg` 5.87:1 等，经计算验证）；移除 `#9aa5b6` 小号文字。
- **桌面端**：迁移文案面向最终用户（不再弹 python 命令；管理命令隔离到 `ADMIN_IMPORT_HINT`）；主界面迁移横幅、采集按钮禁用/改名、日志不再打印迁移命令；`_show_help` 优先 `_MEIPASS` 打包 README，否则显示应用内迁移说明；`packaging/BidMonitorDesktop.spec` 打包 README；短信/语音保存调用 `merge_sms_config`/`merge_voice_config` 保留 `phone_list` 与未编辑字段；邮件/短信/微信/语音测试发送改后台线程 + `after(0, ...)` 回主线程更新并禁用按钮。
- 注意：`packaging/BidMonitorDesktop.spec` 被 `.gitignore` 的 `*.spec` 忽略，如需入库须 `git add -f` 或调整忽略规则。

### WP-QA-01：发布门禁与 CI

**修改文件**：`scripts/build_release.py`、`scripts/ops/verify_release.py`、`.github/workflows/workbench.yml`、`tests/test_workbench_release.py`。

- manifest key 与 tar `arcname` 全量 POSIX；`verify_release` 拒绝反斜杠、`..`、绝对路径、盘符/锚点等异常路径。
- 新增 `REQUIRED_RUNTIME_FILES`（95 项）及 `ReleaseGateError`：打包前检查必需运行文件存在且已在 git 跟踪/文件清单内，缺失时列出原因并 exit 1，不创建归档；保留“只打包 git 已跟踪文件”的安全设计。
- CI 新增 `windows-unit` job：Python 3.12、锁定依赖安装、`unittest discover`、`node --check`、构建/解包/清单/必需文件/verify_release；Ubuntu 既有 job 与原生安装步骤保留。
- 修复 Windows 测试环境问题：`scripts/import_census_sources.py` 数据库连接显式关闭；`test_alert_pipeline.py`/`test_census_import.py`/`test_customer_receipts.py` 关闭临时 SQLite，POSIX 权限位断言限定 `os.name=='posix'`；`customer_receipts.CustomerAccess` 仅在 POSIX 强制 `S_IMODE`，Windows 依赖私有目录 ACL。
- **当前工作区构建会因 8 个必需运行文件未被 git 跟踪而失败**（`browser.py`、`browser_titles.py`、`channels.py`、`detail_service.py`、`probe.py`、`templates.py`、`storage/channels.py`、`storage/details.py` 等）。这是门禁预期行为：正式出包前必须先将这些模块纳入 Git（本轮未擅自 stage）。当前 `dist/` 仍是修复前的旧包，不能作为本轮产物。

## 3. 其他本轮修复

- **自定义日期时区**：`storage/workbench.py` 的 `date_from/date_to` 改为按 `publication_day()` 的北京时间自然日筛选，并保留 ISO 前缀范围预过滤；`2026-12-06T16:15:00Z` 现在正确归属北京时间 2026-12-07。相关测试：`test_personal_workspace.py`、`test_workbench_public_region.py`、`test_notice_grouping.py`、`test_workbench_security.py` 32 项通过。
- **导出**：`/api/export` 对 `q` 增加 `max_length=300`（`refine` 原本已有 max_length=300）；返回 `X-Export-Count`、`X-Export-Truncated`，CSV 三列契约不变，前端已消费截断标记。
- **测试验证脚本**：`scripts/ops/audit_findings_check.py` 已更新为“当前状态检查”，当前输出：`edit_revision` 加固已生效、`collect_window` 首轮重复页 bug 已消失、`browser_titles` 日期 bug 已消失、`detail_shell` 已拒绝、`browser_egress_guard` 存在；旧 dist 缺模块仍如实报告（待重新出包）。

## 4. 最终验证命令与结果

```powershell
.\.venv\Scripts\python.exe -X utf8 -m compileall -q apps scripts
node --check apps/workbench/bidmonitor_workbench/web/assets/app.js
node --check apps/workbench/bidmonitor_workbench/web/assets/alerts.js
node --check apps/workbench/bidmonitor_workbench/web/assets/login.js
.\.venv\Scripts\python.exe -X utf8 -m pytest -q
# => 396 passed, 1 skipped, 1 warning, 580 subtests passed in 310.76s

.\.venv\Scripts\python.exe -X utf8 -m unittest discover -s tests -q
# => Ran 394 tests in 309.335s, OK (skipped=1)

.\.venv\Scripts\python.exe -X utf8 -m unittest tests.test_audit_fixes_api -q
# => Ran 3 tests in 2.214s, OK（新增 API 回归测试，随后并入测试集）

$env:PYTHONPATH='.'
.\.venv\Scripts\python.exe -X utf8 scripts\ops\channel_ui_smoke.py --port 18773 --output $env:TEMP\ui-smoke-after.json
# => {"templates": 20, "sources": 3137, "first_channel_label": "工程采购", "status": "栏目已保存为草稿，请先试采确认能读到带日期的公告。", "channels_listed": 1, "render_mode": "auto", "detail_dialog": true, "javascript_errors": []}

.\.venv\Scripts\python.exe -X utf8 -m apps.workbench.bidmonitor_workbench.manage egress-check --url https://www.ggzy.gov.cn/
# => 当前环境 direct 模式被 fake-IP 拒绝（退出码 2），原因提示配置受控代理出口

.\.venv\Scripts\python.exe -X utf8 scripts\ops\audit_findings_check.py
```

说明：pytest 与 unittest 收集数相差 1 是收集器对测试类/方法的差异；两项均全绿、仅 1 项 Windows 跳过的 Linux-only 原生安装测试。完整测试日志保存在 `%TEMP%\bm_full_final.txt`、`%TEMP%\bm_unittest_final.txt`（本机临时文件，不随仓库分发）。

## 5. 与计划相比的未完成项（下一轮输入）

1. **WP-DATA-01**：尚未修改 `collectors/feeds.py` 的列表字段白名单与 `projects` 合并优先级（涉及产品契约与现有 `test_workbench_discovery.py` 断言，需产品确认后实施）；人工编辑字段保护 `manual_fields` 未实现。
2. **WP-COL-01 严格模式**：`auto_verified` 列、运营批准命令、`BIDMONITOR_STRICT_AUTO` 未实现；当前预算仅限制单轮，不会自动关闭全部未验证来源。
3. **priority 运维恢复命令**：`manage priority-recover --retry|--drop` 未实现（`needs_manual` 行已保留 pending payload）。
4. **备份运维接线**：`ops.py` 健康检查尚未核对 v3 组件 sha256/大小；systemd `bidmonitor-backup.service` 未显式配置 `BIDMONITOR_PRIORITY_DB`/`BIDMONITOR_CUSTOMER_ACCESS_DB`/`ReadOnlyPaths`（按实际部署路径配置后需重新演练）。
5. **真实环境验证**：真实 Chromium + 受控代理/直连的 SSRF/渲染回归、目标 Linux 服务器上的原生安装与备份恢复演练、至少 10 个官方来源的真实采集验收；本轮未执行，不能宣称已通过。
6. **前端 E2E 深度**：已通过现有浏览器 UI 冒烟 + 32 项前端/桌面测试（含新增静态/纯函数测试）；dirty 试采、移动端改密/退出、operator 过滤、导出失败等场景的完整 Playwright 用例尚未加入 CI（CSP 下测试脚本写法待调整）。
7. **中标 AW-POC / MVP**：尚未启动；需在 M1/M2 稳定并确认 D-01/D-02/D-03/D-04 后按计划执行。
8. **旧文档/旧 dist**：`dist/` 未重建；`README.md`、`docs/DELIVERY.md`、验收数字等文档清理未全部完成；当前未提交工作区包含大量既有改动，不在本轮擅自整理或提交。

## 6. 上线前必须完成的额外验收

- 在目标 Linux 服务器按 `docs/DELIVERY.md` 升级流程（先备份并 verify）部署新版本，执行 `manage egress-check`、目标来源采集、备份→删除/隔离→恢复附件/客户库/试点状态演练。
- 在目标网络确认 `BIDMONITOR_EGRESS_MODE`/`BIDMONITOR_EGRESS_PROXY` 与 guard proxy 行为；若使用企业代理，验证代理本身拒绝内网目标。
- 安装可选 Selenium/Chromium 环境执行真实浏览器 SSRF、渲染、点击标题回归；在此之前不宣称浏览器通道已通过生产验收。
- 将当前未跟踪的必需模块 `git add` 后重新构建发布包，运行 `verify_release.py` 并更新 `dist/` 与验收证据；清理/确认旧 `dist/` 不再被误用。
- 产品确认 WP-DATA-01 的字段合并规则后再修改现有测试契约；中标 POC 达到计划门槛前不启动 MVP 对外承诺。
