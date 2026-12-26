# 实施进展记录（2026-12-23 第二轮开发 / 12-24 凌晨收尾）

> 接续：[第一轮实施记录](IMPLEMENTATION-2026-12-23.md)。依据 [技术开发方案计划](DEV-PLAN-2026-12-23.md) 与 [复审记录](AUDIT-2026-12-23-REVIEW.md)。  
> 本轮完成后仍未 `git add`/commit；工作区原有未提交改动全部保留。所有验证仍在 Windows 本机、临时目录、合成样本与 Playwright Chromium 上完成。
>
> **状态更新（2026-12-25）**：本文是 2026-12-23/24 的历史实施记录，文中 `pytest` 数字（432/433/442/456 passed）与 Docker 测试数（446/455）均为各自时点的历史快照，不是当前计数。2026-12-25 复审基线为 **456 passed, 1 skipped, 580 subtests passed**（446→456 的变化见第 10 节）；此后 Wave0/1 新增的发布/清单测试以 `docs/WAVE01-2026-12-25.md` 为准。compose 出口默认值已在 Wave0/1 改为 `direct`（本文第 8.1/9.1 节所述“默认启用宿主 Clash 代理”是当时行为，本机现由 git-ignored 的 `docker/.env` 覆盖为 `proxy`）；`runtime-browser` 依赖已改由 `deploy/browser-requirements.lock` 锁定。发布门禁、镜像安全与待补证据的当前状态见 [WAVE0/1 整改记录](WAVE01-2026-12-25.md)。

## 1. 本轮完成内容

### WP-DATA-01：结构化列表字段、合并优先级、人工锁定与完整率

**修改文件**
- `apps/workbench/bidmonitor_workbench/collectors/feeds.py`
- `apps/workbench/bidmonitor_workbench/storage/workbench.py`
- `apps/workbench/bidmonitor_workbench/web/index.html`
- `apps/workbench/bidmonitor_workbench/web/assets/app.js`
- 测试：新增 `tests/test_data_merge.py`；更新 `tests/test_workbench_discovery.py`

**行为**
- `collect_source()` 不再剥离适配器解析出的结构化列表字段：保留 `deadline`、`purchaser`、`agency`、`project_no`、`budget`（按字段长度上限过滤，仍丢弃 `content` 等正文）；结果类公告过滤保持不变。
- `projects` 增加 `manual_fields TEXT NOT NULL DEFAULT '[]'`（启动时幂等迁移）：
  - `upsert_project()`：列表刷新不覆盖人工编辑字段（`manual_fields`），且记录已 `detail_status='ready'` 时，列表值只补空字段，不覆盖详情已有的 `title/published_at/deadline/budget/purchaser/agency/project_no/content/region/category`。
  - `set_detail()`：详情字段不覆盖人工编辑字段；保留列表已填但详情未返回的字段。
  - `edit_project()`：保存人工修改的字段并持久化到 `manual_fields`；`project()` 返回时移除内部 `manual_fields`。
- `meta()` 新增 `field_coverage`：对 `search_visible=1` 的记录统计 `purchaser/agency/project_no/budget/deadline/region/category` 非空数量与占比；不把结果类/聚合站记录算入。
- 设置页显示“可见公告字段完整率：采购人 x%（n）· …”；新样式通过 CSS 类/规则实现，不增加内联 style（满足 CSP）。
- 旧契约测试 `tests/test_workbench_discovery.py` 更新为“保留结构化列表字段”的预期；其余检索/预警/解锁/导出回归通过。

**验证**：`tests/test_data_merge.py` 4 项 + `tests/test_workbench_discovery.py` 通过；相关安全/解锁/个人订阅/提醒回归 56 项通过（见第 2 节全量结果）。

### WP-COL-01 严格调度与来源批准

**修改文件**：`storage/migrations.py`、`collectors/collection.py`、`manage.py`、`deploy/workbench.env.example`。

- `migrate_sources_verification(db)`（幂等，挂入 `migrate_channels` → `migrate_details` 后的启动迁移链）：为 `workbench_sources` 增加 `auto_verified INTEGER NOT NULL DEFAULT 0`、`auto_verified_by`、`auto_verified_at`，写迁移版本 `source-verification-v1`。
- `strict_auto_enabled()`：仅当 `BIDMONITOR_STRICT_AUTO=1` 时开启严格自动调度（默认 0，保持既有行为）。
- `source_auto_allowed(source)`：`auto_verified=1` 或 `rule_channel.status == 'verified'`。
- `CollectionService.start()`：自动轮（及自动续轮/轮内新发现来源）在严格模式下只调度被批准来源或已验证规则栏目来源；手动单源不受限；自动发现但未批准的来源落库但不入队；严格模式无可用来源时给出使用 `manage approve-sources` 或关闭开关的明确提示。
- `snapshot()` 增加 `auto_verified`（启用且批准的来源数）与 `strict_auto`。
- `manage.py` 新增 `set_source_approval(store, source_ids=(), from_success=False, revoke=False, actor_id=None) -> list[str]`；CLI：`manage approve-sources (--source ID ... | --from-success | --all) [--revoke]`。批准/撤销写 `SecurityStore` 审计（`source_approved`/`source_revoked`）；`--from-success` 只选 `status='success' AND enabled=1`。

**重要升级说明**：严格模式默认关闭。如需启用，先在目标环境执行 `manage approve-sources --from-success`（或逐个 `--source` 批准），设置 `BIDMONITOR_STRICT_AUTO=1` 后重启/重新采集；建议在目标环境先做 3 天试点再改默认配置。

### 运维恢复与监控

**priority 人工恢复**
- 修改 `priority_collector.py`、`manage.py`；新增 `tests/test_priority_recover.py`。
- 纯函数 `recover(state, *, url=None, all_channels=False, action='retry'|'drop', deadletter_dir=None, now=None) -> dict`：
  - 以 `?mode=rw` 打开已有状态库并校验 `PRAGMA application_id == APP_ID`，拒绝非试点库/损坏库；
  - 只处理 `status='needs_manual'` 的频道；
  - `retry`：恢复为 `pending`、`due=now`、`write_retries=0`，保留 `pending` 批次；
  - `drop`：先把 `pending` payload 写入死信 JSON（目录 0700/文件 0600、`O_EXCL`/`O_NOFOLLOW` 防覆盖与符号链接、文件名含 UTC 时间戳与短哈希），再清空 `pending`、置 `pending`、`write_retries=0`、`failures=0`、`due=now`；默认死信目录为状态库同级 `deadletter/`。
- CLI：`manage priority-recover --state PATH (--url URL | --all) (--retry | --drop) [--deadletter-dir DIR]`，输出 JSON。

**备份监控组件校验**
- 修改 `ops.py`；新增 `tests/test_backup_monitor.py`。
- `recent_backup(root, now)` 对 format 3 增加组件校验：组件路径须合法且位于快照内、无符号链接/穿越；sqlite 组件须为普通文件且大小等于 `bytes`；tree 组件须为真实目录、整树无符号链接、清单内每个文件存在且大小匹配。v1/v2 行为保持；按设计不重算 sha256（内容级损坏由 `manage verify-backup` 发现）。
- 修改 `deploy/systemd/bidmonitor-backup.service`：补充组件环境变量说明并增加 `ReadOnlyPaths=-/var/lib/bidmonitor-priority -/var/lib/bidmonitor-customer -/var/lib/bidmonitor/attachments`（`-` 前缀兼容未部署目录）；`deploy/workbench.env.example` 增加 `BIDMONITOR_STRICT_AUTO`、出口/备份组件注释。**systemd 未在本机实际启动验证，目标 Linux 主机需复跑。**

### 真实浏览器 UI 回归与顺带发现的产品缺陷

**新增脚本**：`scripts/ops/ui_regression_check.py`（自起临时 in-process FastAPI + 临时 SQLite，不碰 `runtime/`；用 Playwright Chromium 驱动真实页面，不访问外网）。运行：

```powershell
$env:PYTHONUTF8='1'
.\.venv\Scripts\python.exe scripts\ops\ui_regression_check.py --output docs/acceptance-evidence/ui-regression-2026-12-23.json
```

**结果**：`ok=true`，**16/16 项检查通过**，`js_errors.console=[]`、`js_errors.page=[]`。覆盖：
1. admin 新建自定义来源后下拉自动选中自身，且未保存前试采被拦截；
2. operator A 从模板复制来源后选中新来源；未保存前试采被拦截；
3. operator A 保存栏目后修改表单，未保存直接点试采不发起 `/api/channels/*/dry-run` 请求，有“未保存/先保存”提示；保存后试采请求被允许（路由返回 mock 结果）；
4. operator B 看不到 operator A 创建的来源，越权访问 API 被拒；admin 可见；
5. operator/admin 详情 dialog 有 `aria-labelledby` 且可按 role 获取；
6. 导出：注入 400 响应时页面 URL/hash 不变且 `#exportStatus` 显示错误；返回 `X-Export-Truncated:true` 时出现截断提示并触发下载；注入 401 时跳转 `/login`；
7. 390×844 移动视口：账号按钮可见可点并打开“修改密码”对话框、可关闭；搜索页/设置页无横向溢出；退出后回到 `/login` 且会话失效（`/api/auth/me` 为 401）。

**本轮通过该脚本发现并修复的真实产品缺陷**（防回归）：
- `web/index.html:143` 的 `<textarea id="sourceImportCSV" style="width:100%">` 违反现有 `style-src 'self'` CSP，浏览器每次加载都报 console error；已移除内联 style，改在 `app.css` 增加 `#sourceImportCSV{width:100%}` 与 `.source-coverage` 的移动端滚动容器。
- 390px 视口设置页 `#channelForm .form-footer` 不换行，`#channelPublish` 按钮右边界 395px 导致横向溢出 5px；已在 `@media(max-width:760px)` 增加 `#channelForm .form-footer{flex-wrap:wrap}` 与 `.source-coverage{max-width:100%;overflow-x:auto}`。
- 测试脚本自身的等待谓词曾只读 `page.url` 而不触发 Playwright 轮询（`urlsplit(page.url) == '/'`），在页面已渲染工作台后误判超时；已改为先调用 Playwright locator 再取 `page.url`（登录/导出 401/退出三处）。这不是产品缺陷。

**证据文件**：`docs/acceptance-evidence/ui-regression-2026-12-23.json`（16 项明细、console/page errors、各场景证据）。

## 2. 本轮验证命令与结果

```powershell
.\.venv\Scripts\python.exe -X utf8 -m pytest -q
# => 432 passed, 1 skipped, 1 warning, 580 subtests passed in 325.76s

.\.venv\Scripts\python.exe -X utf8 -m unittest discover -s tests -q
# => Ran 433 tests in 321.967s, OK (skipped=1)

.\.venv\Scripts\python.exe -X utf8 scripts\ops\ui_regression_check.py --output docs/acceptance-evidence/ui-regression-2026-12-23.json
# => exit 0; ok=true; 16/16 checks; 0 console errors; 0 page errors

.\.venv\Scripts\python.exe -X utf8 -m apps.workbench.bidmonitor_workbench.manage approve-sources --help
.\.venv\Scripts\python.exe -X utf8 -m apps.workbench.bidmonitor_workbench.manage priority-recover --help
# => 新命令参数正常
```

注：pytest 与 unittest 收集数差 1 是测试收集器差异；两者均全绿，唯一 skip 是 Windows 跳过的 Linux-only 原生安装测试。

## 3. 第一轮实施记录中“未完成项”的本轮更新

| 原未完成项 | 本轮状态 |
| --- | --- |
| WP-DATA-01 列表字段/合并优先级/人工锁定 | **已完成**（见第 1 节；已按计划修改 `test_workbench_discovery.py` 契约） |
| 严格调度 `auto_verified` / 批准命令 | **已完成**（默认关闭，需设置 `BIDMONITOR_STRICT_AUTO=1`） |
| `manage priority-recover` | **已完成** |
| `ops.py` v3 组件完整性检查、systemd/env | **已完成代码与注释**；systemd 实际运行仍待 Linux 目标机验证 |
| 真实浏览器 UI 回归（dirty/移动端/operator/导出） | **已完成**：16/16 通过，证据已归档 |
| 中标 AW-POC/MVP | 仍未启动（需先确定 D-01~D-04、POC 来源与合规确认） |
| 旧 `dist/` 重建、文档历史数字清理 | 仍未完成；需先评审并 `git add` 未跟踪必需模块，再重新构建与校验 |

## 4. 仍未验证/需后续处理

1. **本机 Docker 容器验证**：按 `docker/compose.yaml` 的 `test`、`runtime` / `runtime-browser` profiles 验证锁定依赖、容器内测试、发布包与运行服务；真实受控代理/直连下的来源采集、真实容器内 Chromium 的 SSRF 与渲染回归、容器卷上的备份恢复演练仍需完成。原记录提到的“Linux 服务器 / systemd”只是 `docs/DELIVERY.md` 中的另一种交付路径，不是本机 Docker 开发的前提。
2. **严格模式运营流程**：自动批准 `--from-success` 仅按采集状态筛选，不代表内容质量已验证；正式开启前应在预发/试点环境审查批准列表并监控失败率。
3. **priority-recover 死信**：`--drop` 极端情况下数据库更新失败会留下已写死信文件（payload 不丢失，原 `pending` 保留），需运维按状态核对/清理。
4. **构建门禁**：当前工作区仍存在未跟踪的必需运行模块，发布构建按设计失败；`dist/` 仍为旧包，不可用于交付。
5. **中标分析**：AW-POC（来源能力、合规前筛、200 条标注评测）尚未开始；按计划 POC 达标前不进入 MVP。
6. **文档全面校准**：README/DELIVERY/ACCEPTANCE 中的历史数字、版本标题、旧脚本引用等仍未全部清理；以本记录和验收证据为准。

## 5. 第三轮续修（2026-12-24 凌晨）

### 5.1 `import-desktop --dry-run` 去除数据库写副作用

- 修改 `manage.py` 的 `import_desktop()`：`dry_run=True` 时不再构造 `WorkbenchStore`/`CollectionService`（原逻辑会建表、迁移、回填索引）；改为只读打开已有数据库读取 `custom_sources`，合并内置来源目录做 URL 去重预览；数据库不存在时直接视为空库，不创建文件；已有数据库不被修改。
- 测试 `tests/test_desktop_import.py`：更新 dry-run 用例并新增“已有自定义来源的旧库 dry-run 后字节不变且正确计重”用例；5 项通过。

### 5.2 栏目“固定下一页地址”模板可在界面配置

- `web/index.html`：新增 `#channelNextField` / `#channelNext` 输入（仅 `mode=next` 显示，提示可填 `{page}` 模板）。
- `web/assets/app.js`：`channelConfigFromForm()` 在 `mode=next` 时写入 `pagination.next`；`fillChannelForm()` 回填、`resetChannelForm()` 清空；`syncChannelNextField()` 随分页方式切换显示/隐藏，并触发 dirty 保护。后端 `validate_channel_config()` 原有“必须包含 `{page}`”校验已生效。
- 重新运行真实 Chromium UI 回归脚本：**16/16 通过，0 console/page error**；证据已更新至 `docs/acceptance-evidence/ui-regression-2026-12-23.json`。

### 5.3 备份快照发布在 Windows 上对瞬态占用重试

- 全量回归曾偶发 `test_backup_monitor` 的 `backup()` 在 Windows `work.rename(final)` 报 `WinError 5`（SQLite 连接已关闭，属于新文件被安全软件/索引器瞬态占用的环境型抖动）。新增 `_publish_snapshot(work, final)`：POSIX 一次；Windows 最多 12 次短退避重试后仍失败才抛出，临时目录清理逻辑不变。
- `tests/test_backup_monitor.py` 连续 3 次运行均 **9 passed**。

### 5.4 第三轮验证结果（最终）

```powershell
.\.venv\Scripts\python.exe -X utf8 -m pytest -q
# => 433 passed, 1 skipped, 1 warning, 580 subtests passed in 337.24s

.\.venv\Scripts\python.exe -X utf8 -m unittest discover -s tests -q
# => Ran 434 tests in 335.476s, OK (skipped=1)

.\.venv\Scripts\python.exe scripts\ops\ui_regression_check.py --output docs/acceptance-evidence/ui-regression-2026-12-23.json
# => exit 0, ok=true, 16/16 checks, 0 JS console errors, 0 page errors
```

仍未完成项与第 4 节相同：本机 Docker 容器验证（test / runtime / runtime-browser / 真实代理与容器内 Chromium / 备份恢复）、AW-POC/MVP、旧 `dist/` 重建（需先纳入未跟踪必需文件）与历史文档全面校准。系统 systemd/Linux 原生安装仅作为可选交付路径，不是本机 Docker 开发前提。

## 6. 本机 Docker 容器验证（2026-12-24）

用户实际开发/调试环境为本机 Docker（`docker/compose.yaml`），非 Linux 服务器/systemd。已按 Docker 路径重新验证，证据见 `docs/acceptance-evidence/docker-2026-12-24.json`：

| 检查 | 命令 | 结果 |
| --- | --- | --- |
| 容器内测试镜像构建 | `docker compose -f docker/compose.yaml --profile verify build test` | **通过**：镜像构建阶段运行 `python -m unittest discover -s tests -q` → `Ran 446 tests, OK (skipped=5)`；`node --check app.js` 通过 |
| runtime 镜像健康检查 | `docker run --rm -d --name bm-runtime-check -p 18769:8765 -e BIDMONITOR_COOKIE_SECURE=0 bidmonitor-ai:runtime` + `GET /api/health` | **通过**：200，`ready=true`、`version=2.3.1`、`app=bidmonitor-workbench` |
| runtime-browser 驱动可用 | `docker run --rm bidmonitor-ai:runtime-browser python -c "browser._create_driver(15)"` | **通过**：返回 driver，Chromium `156.0.8078.159`（Selenium Manager 报无法访问 chrome-for-testing 元数据的告警，但本机 Chromium/chromedriver 正常启动） |
| runtime-browser 私网阻断 | `docker run --rm bidmonitor-ai:runtime-browser python -c "browser.rendered_page('http://127.0.0.1/secret')"` | **通过**：在创建驱动前抛 `ValueError: 不能采集本机或内网地址` |
| runtime-browser 公网渲染 | 同上把 URL 换成 `https://example.com/`，并尝试 `--dns 1.1.1.1/8.8.8.8` | **受宿主 DNS 限制未通过**：容器内 DNS 仍解析到 `198.18.0.0/15`（宿主代理 fake-IP），direct 模式按设计拒绝。需要配置 `BIDMONITOR_EGRESS_MODE=proxy` + 受控 `BIDMONITOR_EGRESS_PROXY` 后用真实官方来源复测 |
| release 镜像构建 | — | 本轮未重建：工作区仍有未跟踪必需运行模块，发布门禁按设计会失败；评审并 `git add` 后再执行 `--profile build build release` |

**说明**：
- 本轮 Docker 验证确认代码/依赖在 `python:3.12-slim-bookworm` 容器内可测试；容器内测试数 446 多于宿主 433，是因为 Linux 专属 `test_native_release_install.py` 等用例在容器内可运行，跳过 5 项（桌面 GUI/浏览器环境等相关平台用例）。
- runtime 容器已用后删除（`bm-runtime-check`），未触碰 `runtime/` 宿主数据卷；`bidmonitor-ai:test/runtime/runtime-browser` 镜像已按当前工作区重建，位于本机 Docker。
- 仍需完成：Docker 内真实受控代理配置、官方来源采集、runtime-browser 公网渲染、容器卷备份→恢复演练，以及 `runtime-browser` 镜像中的完整 UI/SSRF 场景。

## 7. 本机 Clash Verge 路由验证（2026-12-24）

按用户实际环境（本机 Clash Verge 系统代理模式）验证，证据见 `docs/acceptance-evidence/clash-routing-2026-12-24.json`：

- 系统代理已启用：`127.0.0.1:7897`；Clash 运行 `rule` 模式，Proxy 组当前选择 `vless-40673`。
- 通过 Clash API（named pipe）实时连接链确认：
  - 百度 `www.baidu.com` → `DIRECT`（规则 `GeoSite cn`，状态 200）；
  - 中国政府采购网 `www.ccgp.gov.cn` → `DIRECT`（规则 `GeoSite cn`，requests 返回 403，真实 Chromium 经 Docker+宿主 Clash 返回 200，属站点反爬/UA 拦截）；
  - Google `www.google.com` → `vless-40673` / `Proxy`（规则 `Match`，状态 200）；
  - `example.com` → `vless-40673` / `Proxy`（状态 200）。
- 结论：**Clash Verge 现有配置已是国内直连、国外代理，无需修改**；本轮没有改动任何持久化 Clash 配置（仅做过一次内存规则测试并已恢复原配置）。
- 例外：`www.ggzy.gov.cn` 在直连与强制走代理两种方式下均出现 TLS 连接重置/断开，未取得正文；属于目标站点/网络链路问题，不是 Clash 分流规则问题。
- Docker 适配：容器默认 `direct` 模式不会继承宿主系统代理；如需让容器经宿主 Clash 出网，可在 `docker/compose.yaml` 的 `runtime` / `runtime-browser` 服务取消注释：
  `BIDMONITOR_EGRESS_MODE: "proxy"`、`BIDMONITOR_EGRESS_PROXY: "http://host.docker.internal:7897"`。
  实测该配置下容器内 `manage egress-check` 为 `ok=true`，`requests` 访问百度/Google/example 成功，`runtime-browser` 真实 Chromium 渲染百度/Google/ccgp 成功。
- 注意：中国政府采购网对 `requests/curl` 直接返回 403，但浏览器渲染可 200；如自动采集该站点需要浏览器渲染通道或模拟浏览器请求头/会话，不能据此判断 Clash 路由错误。

## 8. 历史中标信息采集与挖掘 MVP（2026-12-24）

依据“解决对应标的历史信息采集和挖掘”的目标，新增独立 `awards.db` 中标模块并在 Docker + 宿主 Clash 环境完成真实采集与页面演练。证据见 `docs/acceptance-evidence/awards-drill-2026-12-24.json` 与 `docs/acceptance-evidence/awards-page-2026-12-24.png`。

### 8.1 实现内容

- 新增 `apps/workbench/bidmonitor_workbench/awards.py`：
  - `AwardStore`（独立 SQLite `awards.db`：`award_notices`、`award_entries`），记录公告、项目编号/名称、采购人、代理机构、供应商、原文金额、金额口径、归一化分、评审得分；
  - `AwardFetcher`：通过统一 `transport.public_session()` 与 HK 限速/公网校验访问官方接口；支持 `BIDMONITOR_EGRESS_MODE=proxy`（Docker 经 `host.docker.internal:7897` 走宿主 Clash）；
  - `parse_zcy_detail()`：解析浙江政府采购网结果公告 HTML 表格；区分“中标（成交）金额/报价”列与“报价得分”评审列；支持 `总价：448000（元）`、`投标报价：1658000（元）`、分项复合金额（如管理服务费+劳动用工费用），费率/下浮率不折算为总价；无中标表格的结果公告存 `no_award_data`，不臆造；
  - `is_award_result()` 过滤中标候选人公示、更正/废标/合同/验收等非最终结果公告；
  - `collect_awards()` 与 `AwardStore.search()/analyze()`：按关键词/采购人/日期范围采集、检索并汇总供应商中标次数、条目数、可汇总总金额、平均金额与最近中标时间。
- `manage.py` 新增 CLI：`awards-collect`、`awards-search`、`awards-analyze`（`--awards-db` 可指定独立库）。
- `api.py` 新增只读 API：`GET /api/awards/search`、`GET /api/awards/analyze`（登录后可用；复用现有认证中间件）。
- 前端新增“中标分析”导航页（`web/index.html`、`web/assets/awards.js`、`app.js` 路由）：关键词/采购人/日期筛选、统计卡片、供应商中标排行、结果公告卡片（供应商/原文金额/金额口径/归一化金额/得分）。
- Docker `docker/compose.yaml` 的 `runtime` / `runtime-browser` 默认启用宿主 Clash 代理：`BIDMONITOR_EGRESS_MODE=${BIDMONITOR_EGRESS_MODE:-proxy}`、`BIDMONITOR_EGRESS_PROXY=${BIDMONITOR_EGRESS_PROXY:-http://host.docker.internal:7897}`。

### 8.2 演练步骤与结果（真实数据）

1. 重建 `bidmonitor-ai:runtime-browser` 镜像（含新模块），启动容器 `bm-awards-drill`（18770→8765，挂载 `work/awards-drill-docker` 为 `/data`，配置 Clash 代理环境变量），创建临时 drilladmin 账号。
2. 在容器内执行真实采集：
   `docker exec bm-awards-drill python -m apps.workbench.bidmonitor_workbench.manage awards-collect --awards-db /data/data/awards.db --keyword 消防设施维保 --start 2025-01-01 --end 2026-12-24 --max-pages 3 --page-size 10`
   结果：来源浙江政府采购网；读取 2 页；列表 13 条；过滤候选人/更正等 3 条；有效入库 7 条含中标明细（9 个供应商-金额条目）；`no_award_data` 3 条；**errors=0**。
3. 通过容器 API 登录 drilladmin 后查询：
   - `GET /api/awards/search?q=消防设施维保&limit=5` → 200，`total=10`；
   - `GET /api/awards/analyze?q=消防设施维保` → 200，`notice_count=10`、`entry_count=9`、`entry_with_amount_count=9`、`total_amount_cents=424692503`（**¥4,246,925.03**）；排行首位：浙江鼎仁消防科技有限公司（2 条公告，¥2,018,000.00），其次浙江佳恒智能系统工程有限公司、浙江广安建筑消防设施检测有限公司等。
4. 真实 Chromium 打开 `http://127.0.0.1:18770/#awards`：4 个统计卡、6 行供应商排行、10 个结果公告卡片正常渲染；再次输入“智慧病房”无匹配时显示空状态；**0 JS console/page errors**；页面截图已归档。
5. 宿主全量回归：`pytest -q` → **442 passed, 1 skipped, 580 subtests passed**（353.83s）；新增 `tests/test_awards.py` 9 项通过（金额解析、评分表排除、复合金额、候选人过滤、存储/分析/API）。
6. Docker 测试镜像重建：`docker compose -f docker/compose.yaml --profile verify build test` → 容器内 `Ran 455 tests, OK (skipped=5)`，`node --check app.js` 通过。

### 8.3 当前限制

- 目前接入 **浙江政府采购网**（接口可用、可稳定获取结果公告与详情 HTML）；中国政府采购网当前对本机出口 403，全国公共资源交易平台 TLS 重置，未纳入本轮。
- 采集为管理员手动 CLI；尚未做定时增量、`award_access` 细粒度权限、`awards.db` 自动备份与多来源适配；`no_award_data` 公告保留但不计入金额合计。
- 中标结果公告中的候选人/更正已过滤；评审得分表不会被误当金额表（已由测试与真实数据验证）。

## 9. 贵州全域招标采集范围与可靠性（2026-12-24）

按用户要求，当前采集聚焦贵州全域（后期再扩全国）。实现与证据见 `docs/acceptance-evidence/guizhou-drill-2026-12-24.json`。

### 9.1 范围控制

- 新增环境变量 `BIDMONITOR_COLLECT_REGION`（当前 compose 默认 `贵州`）与 `BIDMONITOR_REGION_PRIMARY_ONLY`（默认 `1`）。
- `collection.py` 新增 `region_matches_source / select_region_sources / is_primary_region_source`：自动/批量轮次只调度贵州来源，且 primary-only 时只运行已核验省级主适配器 `direct-trade-52`、`direct-gov-52`；显式 `source_ids` 或手动单源仍可用于调试其他来源。
- Docker `runtime` / `runtime-browser` 默认注入上述环境变量；全国范围测试时设置 `BIDMONITOR_COLLECT_REGION=`（空）或 `BIDMONITOR_REGION_PRIMARY_ONLY=0`，或在界面手动指定来源。

### 9.2 主数据源与适配改进

- **贵州公共资源交易**（`province_guizhou`）：`https://ggzy.guizhou.gov.cn/tradeInfo/es/list`，5 类频道（工程建设/政府采购/土地/产权/其他交易），记录自带 `docSourceName` 标明贵阳/遵义/六盘水/安顺/毕节/铜仁/黔东南/黔南/黔西南等来源；一个接口即可覆盖省平台汇聚的市州公告。
- **贵州政府采购网**（`province_zcy`）：`http://www.ccgp-guizhou.gov.cn/portal/category`，新增 `ZcyAnnouncement2`（采购文件需求公示），当前覆盖采购意向/需求公示/采购公告/更正/结果与终止；请求间隔提高至 4.5 秒降低限流风险。
- **市州 generic 站点评估**：实测 9 个市州公共资源交易中心首页中，贵阳返回无法识别含日期招采列表，多数其他站点仅抓到通知/新闻（如“清退招标文件购买费的通知”“财政部发布采购情况”），不能作为高可靠主链路；当前由省平台 `docSourceName` 聚合覆盖各市州，后续可对确有缺口/独特栏目的市州站点单独编写规则适配，而非保留泛化首页抓取噪音。
- **结果噪音过滤**：`taxonomy.py` 将 `交易证明书` 归为 `中标结果`、独立 `验收` 归为 `验收公告`（均属于 `RESULT_TYPES`），不进入标讯搜索公告库；保留原 `is_result_notice` 过滤。
- **主来源限流保护**：`_one()` 对贵州主适配器遇到 `blocked/429` 时进入 `retry_at` 冷却并保持 `enabled=1`，不再自动永久停用；非主来源仍沿用自动停用策略。补充回归测试 `test_blocked_primary_source_stays_enabled_in_cooldown`。

### 9.3 Docker 实际演练（runtime 镜像 + 宿主 Clash）

```powershell
docker compose -f docker/compose.yaml --profile run build runtime
docker run --rm --add-host host.docker.internal:host-gateway \
  -e BIDMONITOR_WORKBENCH_HOME=/data \
  -e BIDMONITOR_EGRESS_MODE=proxy \
  -e BIDMONITOR_EGRESS_PROXY=http://host.docker.internal:7897 \
  -e BIDMONITOR_COLLECT_REGION=贵州 \
  -e BIDMONITOR_REGION_PRIMARY_ONLY=1 \
  -v "<work>/guizhou-drill-docker2:/data" bidmonitor-ai:runtime python /data/drill.py
```

结果（全新数据库）：
- 选中来源：2/2（`贵州公共资源交易` + `贵州政府采购网`）
- 自动轮：**2/2 完成，新增 699 条，0 个来源失败，0 个 deferred**
- `direct-trade-52` 新增 335 条，`direct-gov-52` 新增 364 条，两来源状态均为 `success`
- 公告类型分布：招标公告 155、变更公告 142、采购需求 90、采购意向 90、交易公告 69、废标终止 41、询价 34、竞争性谈判 30、竞争性磋商 29、竞价 10、招标计划 5、单一来源 4；无中标/交易证明书/验收噪音。

回归测试：`tests/test_region_scope.py` 5 项通过；相关采集/可靠性测试 43 项通过。

### 9.4 仍需注意

- 本轮 `runtime-browser` 镜像重建因容器内 `apt-get update` 访问 Debian 源失败（Docker 构建网络瞬态问题），未影响 HTTP 接口采集；后续网络恢复后可重试构建。
- 省平台 `docSourceName` 证明其汇聚了市州公告，但不保证所有市州、所有栏目 100% 推送；若发现缺口，应按“市州 → 具体栏目规则”逐个适配并用 fixture 回归，而不是恢复泛化首页抓取。
- 采集频率和限流：主来源遇 429 会冷却保留，手动重复触发仍可能导致临时限流；建议后续配合定时轮次与 `retry_at` 展示，不要连续快速重复执行。

## 10. 贵州专用定时增量与限流告警面板首版落地（2026-12-24）

已按确认的 4 项决策实现并演练，证据：`docs/acceptance-evidence/guizhou-ops-drill-2026-12-24.json`、`docs/acceptance-evidence/guizhou-ops-panel-2026-12-24.png`。

### 10.1 已实现

- 新增 `apps/workbench/bidmonitor_workbench/collection_ops.py`：贵州 Profile 默认配置（trade-52 10 分钟/3 页；gov-52 15 分钟/2 页）、到期来源选择、运行统计/限流事件/告警状态机、冷却清除、告警确认/解决、保留清理、可选 webhook 通知。
- 迁移 `storage/migrations.py` 新增 `collection_profiles`、`collection_run_stats`、`collection_rate_limits`、`collection_alerts`（幂等 additive）。
- `CollectionService` 集成：`tick()` 在贵州 Profile 激活时只走 Profile 调度入口，按每来源 `last_attempt + interval`、`retry_at` 冷却选择到期来源，调用现有 `start(automatic=True, source_ids=due)`；全局自动更新不再单独触发。`automatic_enabled()` 由 Profile 控制启停；per-source `pages` 生效；`_one()` 在每次运行后写 `collection_run_stats`，遇到 blocked/429 写 `collection_rate_limits` 并更新告警状态；主来源冷却保留 `enabled=1`；连续 429 冷却时间通过 `cooldown_minutes()` 递进。
- API（`api.py`）：`GET /api/collection/ops/guizhou`、`/runs`、`/rate-limits`、`/alerts`（admin+operator 只读）；`POST /alerts/{id}/ack|resolve`、`POST /guizhou/run`、`POST /sources/{id}/clear-cooldown`、`PATCH /guizhou/profile`（仅 admin，写审计）。
- 管理命令：`collection-ops-report --database PATH`、`collection-ops-prune --days N`。
- 前端新增“贵州采集监控”页（`web/index.html` + `web/assets/collection-ops.js` + `app.js` 路由）：总览卡片、来源状态/24h 指标/冷却剩余、告警（确认/解决）、限流事件表、最近运行表、立即采集/暂停恢复/清冷却（admin）；每 8 秒轮询，页面不可见时暂停；operator 只读，member/viewer 不可见（`ops-only` + API 403）。
- Docker `compose.yaml` 增加 `BIDMONITOR_GUIZHOU_OPS=${...:-1}`；`deploy/workbench.env.example` 增加 Profile/告警 webhook 注释。

### 10.2 真实 Docker 演练结果

镜像 `bidmonitor-ai:runtime` 重建后启动容器，配置 Clash 代理与 `BIDMONITOR_GUIZHOU_OPS=1`（自动化调度，未手动触发采集）：
- 调度线程自动为 `direct-trade-52` / `direct-gov-52` 各执行 1 轮：2/2 完成，**0 失败**，新增 **591 条**（336 + 255）；
- `direct-trade-52`：24h 运行 1、成功率 100%、新增 336、平均耗时 77.4s、限流 0、冷却 0；
- `direct-gov-52`：24h 运行 1、成功率 100%、新增 255、平均耗时 120.1s、限流 0、冷却 0；
- 活跃告警 0；`/runs` 返回 2 条运行指标；
- 真实 Chromium 打开 `/#collection-ops`：4 个统计卡、2 行来源、告警空态、2 行运行记录正常渲染，**0 JS console/page errors**；截图已归档。

### 10.3 测试

- 新增 `tests/test_collection_ops.py` 9 项通过：Profile 默认值、每来源到期/冷却/停用/需适配判断、配置校验、限流事件与告警去重/升级/恢复、连续 429 冷却增长、ack/resolve/clear-cooldown、tick 使用 Profile 到期并尊重暂停、overview 结构及 admin/operator/member/viewer API 权限矩阵、预算/备份告警/清理/webhook 实投递。
- 宿主全量 `pytest`：**456 passed, 1 skipped, 580 subtests passed**。
- CLI `collection-ops-report` 对演练库输出正常（profile=guizhou, sources=2, alerts=0）。

### 10.4 首版限制/后续

- 运行指标/限流/告警保留清理命令已实现；`docker/compose.yaml` 新增 `maintenance` 服务（`--profile maintenance up -d`），每天在容器内执行 `collection-ops-prune --days 30`。
- webhook 已通过本地 HTTP Server 单测验证实际 POST JSON（level/kind/source/title/message/time），外部投递需在目标环境填 `BIDMONITOR_OPS_ALERT_WEBHOOK`；凭据/URL 只走环境变量。
- 告警规则首版覆盖限流、来源失败/需适配、来源停用、采集停滞、磁盘、**预算顺延**（`evaluate_budget`）和**备份缺失**（`BIDMONITOR_BACKUP_ROOT` + `ops.recent_backup`）。
- 定时 profile 当前只包含 2 个已核验贵州主适配器；其他贵州来源需显式 `auto_verified` 或后续 Profile 配置加入。

### 10.5 第二轮补强（2026-12-24 晚）

- 在 `collection_ops.py` 新增 `evaluate_budget()`：当前轮次 `deferred>0` 产生 `global:budget` warning 告警；轮次完成且无顺延时自动 resolve。
- `evaluate_periodic()` 新增 `BIDMONITOR_BACKUP_ROOT` 备份健康检查：26 小时内无完整备份时产生 `global:backup` critical 告警，恢复后自动 resolve。
- `tests/test_collection_ops.py` 新增预算/备份告警、prune 清理、本地 HTTP webhook 实投递断言；9 项全部通过。
- `docker/compose.yaml` 增加 `maintenance` 服务与 `BIDMONITOR_OPS_ALERT_WEBHOOK`、`BIDMONITOR_BACKUP_ROOT` 环境变量透传。
