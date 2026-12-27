# AntsCloudsBidding 全量深度联合审查报告（零幻觉版）

> **最终状态（2026-12-26 晚）**：本审计的 P0/P1 必须修复项已处理并通过构建/测试/CI/发布验证，v0.1.0 已以 unsigned 方式发布；逐项关闭记录见 §11 与 [PROD-READINESS-FIXES-2026-12-26.md](PROD-READINESS-FIXES-2026-12-26.md)。本文 §0–§10 保留为审查当时取证与原始结论。

> 审查日期：2026-12-26  
> 审查对象：**整合工程 `antcloudsman/AntsCloudsBidding`，main @ `5234561`（PR #1 合并后）**  
> 审查副本：`E:\Project\BidMonitor-AI\work\antsclouds-ref`（`git status` 干净）  
> 审查方式：只读静态源码审查 + 本机可执行测试 + 远端 GitHub Actions 结果核对  
> 审查团队：技术总监组织 4 条独立评审线（monitor 引擎 / client 壳与 UI / 平台发布外围 / monitor↔client 端到端契约）

---

## 0. 结论摘要

**当前不满足“正式公开发布 / 生产上线”标准，判定为 NO-GO。**

- 这是对 **AntsCloudsBidding 整合产品** 的判定，不是否定监测引擎子模块：监测引擎 `vendor/monitor` 在 `main` 上已通过本地全量单测与 GitHub Actions 双平台检查，贵州采集/中标/调度告警主链路有真实演练证据。
- 但整合产品仍有 **2 个 P0 发布阻断**：
  1. 发布/打包流程完全不构建内置监测引擎（`packaging/monitor-engine/out/engine` 缺失且被忽略）；
  2. macOS 引擎构建形态/流程不成立（同一产物目录、按构建机 OS 生成、无 mac 引擎 job）。
- 另有 **14 条 P1**（发布签名/SHA256、README 状态过期、镜像同步残留、遥测 UUID 导出、SQL schema 漂移、MSI 品牌覆盖、贵州中标 URL 错误、附件契约绕过、工作台窗口复用、429 误重置密码、凭据/WMI 安全等）与若干 P2。

### 证据等级说明

| 标记 | 含义 |
| --- | --- |
| **[静态确证]** | 直接读取源码/配置/文件系统确认，附 file:line 或命令证据 |
| **[本地测试]** | 本轮或已有真实运行的测试/构建命令，附命令与结果 |
| **[CI 实测]** | GitHub Actions 远端实际运行结果 |
| **[未验证]** | 尚未实际运行，只作为风险/待验证项，不当作缺陷结论 |

---

## 1. 审查范围、团队与限制

| 评审线 | 覆盖范围 | 本轮实际执行 |
| --- | --- | --- |
| 监测引擎 | `vendor/monitor/` 全部模块、测试、Docker、认证、采集、中标、调度/告警、备份 | 源码审查 + embedded 全量 pytest |
| Client 壳与 UI | `client/` Electron Main/preload/IPC、React bidmonitor 功能、sidecar、打包配置 | 源码审查 + `node --check` 5 个 CJS；npm 构建未执行 |
| 平台/发布/外围 | `analytics/`、`openxmlhelper/`、`sql/`、`scripts/`、`.github/workflows/`、docs、LICENSE/NOTICE | 源码/配置审查；dotnet、analytics 构建未执行 |
| 端到端契约 | `bidMonitorSidecar.cjs` ↔ `vendor/monitor/api.py` ↔ `features/bidmonitor` ↔ 标书 SQLite/附件/打包 | 静态逐项对读；未启动 Electron/打包产物 |

**限制声明（零幻觉边界）**：
- 未执行：`client npm ci && npm run build`、Electron 运行、Windows/macOS 安装包构建、PyInstaller `monitor-engine` 实际构建、`openxmlhelper` dotnet 编译、analytics worker/dashboard 构建、代码签名/公证、真实生产安装升级。
- 未触碰：运行中的 8766 数据卷、用户私有数据、真实签名/镜像凭据。
- 未验证项在文末单独列出，不作为确证缺陷计数。

---

## 2. P0 — 发布阻断（必须先修）

### P0-1 发布/打包流程不构建内置监测引擎，安装包缺失“找标”核心
**[静态确证]**
- `client/package.json:52-58`、`:112-118`：win/mac 的 `extraResources.from` 均指向 `../packaging/monitor-engine/out/engine`；
- 实际 `packaging/monitor-engine/out/engine` 目录 **不存在**，仅存在 `build.py`、`engine_entry.py`；
- `.gitignore:307-310` 忽略 `packaging/monitor-engine/out/`；
- `client/package.json:10-25` 的 `dist/dist:win/dist:mac` 均无调用 `packaging/monitor-engine/build.py` 的步骤；
- `.github/workflows/release.yml` 全文无 `monitor`/`engine`/`build.py` 构建步骤；
- `.github/workflows/monitor-ci.yml` 只构建 `vendor/monitor/scripts/build_release.py` 的 Python tar 包，不产出 `out/engine`；
- 打包态 sidecar `client/electron/services/bidMonitorSidecar.cjs:75-91` 查找 `resources/monitor/engine/engine(.exe)`，缺失即无法启动监测引擎。
**影响**：干净 CI 构建会因 extraResources 源缺失失败，或产出无引擎的安装包，产品“找标”主链整体不可用。  
**修复**：在 `dist:win` / release Windows job 构建对应平台 PyInstaller 引擎并放入 `out/engine`；macOS job 在 macOS runner 上分别构建对应架构；构建后断言 `engine(.exe)` 存在并做打包态启动 smoke。

### P0-2 macOS 目标与引擎构建形态/流程不一致
**[静态确证]**
- `packaging/monitor-engine/build.py:29,78` 按当前构建机 `os.name` 生成 `engine` 或 `engine.exe`，输出为平台相关二进制；
- `client/package.json:112-118` mac 的 extraResources 仍取同一 `../packaging/monitor-engine/out/engine`；
- `client/electron/services/bidMonitorSidecar.cjs:91-106` 在 darwin 只接受无扩展名 `engine`；
- `.github/workflows/release.yml` 的 mac job 没有引擎构建步骤，且 mac 目标含 x64/arm64。
**影响**：macOS 发行包要么构建失败，要么带入 Windows `engine.exe` 导致 sidecar 找不到可执行文件；arm64 原生依赖也未验证。  
**修复**：macOS runner 上按架构构建 darwin 引擎并上传 artifact，mac extraResources 使用 darwin 产物；补打包后存在性检查。

---

## 3. P1 — 上线前必须关闭的问题

### 3.1 发布、签名与仓库卫生

#### P1-1 签名未接入正式发布链，政策承诺的 SHA-256 校验文件不存在
**[静态确证]**
- `.github/workflows/sign-windows.yml:15-26` 仅 `workflow_dispatch` 手工触发；
- `.github/workflows/release.yml:93-196,198-372` 的 build jobs 无签名/证书调用；
- `release.yml:191,372` 上传清单只有 `exe/msi/zip/blockmap/yml`，没有 `SHA256SUMS`；
- `docs/CODE-SIGNING-POLICY.md:7-8` 写明“Every release also publishes SHA-256 checksums”；`README.md:114` 承认未签名。
**影响**：推 `v*` tag 直接生成未签名包且无校验文件，与签名政策/供应链完整性冲突，企业客户可能拒绝安装。  
**修复**：签名作为 release 前置 job/受保护环境审批门；上传 `SHA256SUMS`；未签名时在 Release notes 和文档显式标注。

#### P1-2 README 状态严重过期，与真实完成度/NO-GO 结论矛盾
**[静态确证]**
- `README.md:68` 仍称“当前处于 Phase 0（落库与环境基线），尚未产出可运行安装包”；
- 实际 `docs/PHASE1/3/6-REPORT.md`、`docs/DELIVERY-STATUS.md:5-9` 记录已有 0.1.0 安装包与 24/24 回归、真模型主链打通；
- `docs/RELEASE-READINESS-REVIEW-2026-12-18.md:24` 历史判定为 NO-GO，但 README 未提示；
- `README.md:81-88` 文档索引仅列 3 篇，缺少 PHASE/DELIVERY/RELEASE-READINESS/PRIVACY 等。
**影响**：用户/贡献者得到错误完成度与发布信号。  
**修复**：README 增加“当前状态/发布就绪”段落并引用最新报告，公开未关闭的 P0 项。

#### P1-3 Gitee/AtomGit 同步工作流与脚本仍残留（用户已明确“不做同步”）
**[静态确证]**
- `.github/workflows/sync-mirrors.yml:3-5` 仍每次 push 触发两个镜像 job（当前仅在缺凭据时 notice 跳过）；
- `.github/workflows/release.yml:19-29,447-464` 仍 dispatch `sync-mirrors.yml` / `sync-releases.yml`；
- `sync-releases.yml:20-117` 仍含自托管 runner `[self-hosted, atomgit-upload]`、Gitee Release、R2 上传（`npm install --no-save @aws-sdk/client-s3` 未锁版本，第 81 行）；
- `.github/scripts/sync-atomgit-git.mjs`、`sync-atomgit-release.mjs`、`sync-gitee-release.mjs`、`sync-secrets.ps1`、`setup-atomgit-runner.*`、`docs/MIRROR-SYNC-CREDENTIALS.md` 均保留；
- `sync-mirrors.yml:88-90` 旧逻辑把 `GITEE_ACCESS_TOKEN` 放 URL query（历史凭据暴露面）。
**影响**：与用户决策冲突；若历史 Secrets/Variables 被重新配置，会继续向第三方推送/触发自托管 runner；即使不配置，也在每次 push 空跑 runner。  
**修复**：删除两份 sync workflow、上述脚本/文档、`release.yml` 两个 dispatch job；如仍需 R2/更新源，单独拆分并固定依赖版本。

#### P1-4 仓库跟踪了遥测客户端 ID 导出（13,269 个 UUID）
**[静态确证]**
- `git ls-files` 包含 `analytics/scripts/exports/client-ids-2026-11-02.txt`，实测 588,175 bytes / 13,269 行 UUID；
- `analytics/README.md` 未说明该导出物。
**影响**：可关联的匿名客户端标识随公开仓库发布，违反数据最小化/隐私卫生。  
**修复**：从仓库与历史移除、加入 `.gitignore`、导出物仅落受控本地目录；评估是否需告知用户。

#### P1-5 SQL schema 快照与运行时迁移版本漂移
**[静态确证]**
- `sql/workspace_schema.sql:17` 为 `PRAGMA user_version = 46`；
- `client/electron/services/sqliteDatabase.cjs:2137-2141` 已有 `version: 47` 的 `migrateTechnicalPlanCodingImageConfig`；
- 违反 `AGENTS.md`“改表时同步根目录 sql/workspace_schema.sql”。
**影响**：以 schema 文件为基线的新库/外部工具缺少 v47 变更，版本不一致。  
**修复**：同步 v47 到 `sql/workspace_schema.sql` 并升到 47，增加自动化版本一致性测试。

#### P1-6 Windows MSI 被覆盖为上游品牌/版权，与产品/NOTICE/签名不一致
**[静态确证]**
- `.github/workflows/release.yml:179-180` 与 `sign-windows.yml:121-122` 使用 `-c.productName=OpenBidKit_Yibiao`、`-c.extraMetadata.author=mark`、`-c.copyright="Copyright (c) 2026 mark"`；
- NSIS/ZIP 使用 `client/package.json:4,27-29` 的“蚁创云智慧标书系统”与整合版权；
- 产物名仍为 `AntsClouds-*-win-x64.msi`；`sign-windows.yml:134,140` / `packaging/sign.ps1:76` 只匹配 EXE，MSI 未纳入签名。
**影响**：MSI 元数据/版权与产品主体不一致；签名目标硬编码文件名，一旦改名会漏签或失败。  
**修复**：移除 MSI 品牌覆盖，用 `upgradeCode` 保持升级兼容；统一从 package.json 推导签名目标，明确 MSI 是否签名/发布。

### 3.2 监测引擎（vendor/monitor）

#### P1-7 贵州中标公告落库 URL 始终指向浙江站
**[静态确证]**
- `vendor/monitor/apps/workbench/bidmonitor_workbench/awards.py:337`：`url = ZHEJIANG_BASE + 'site/detail?' + urlencode(...)`，函数无 source 分支；
- `SOURCES['guizhou']['base']` 为 `http://www.ccgp-guizhou.gov.cn/`，`collect_awards` 对贵州仍调用同一 `parse_zcy_detail`（`awards.py:1114` 附近）；
- 现有 `tests/test_awards_guizhou.py` 未断言 URL，因此全量单测未拦截。
**影响**：已入库贵州中标公告的原文链接指向浙江站（大概率 404），无法回溯核验；这是贵州中标源上线前的功能正确性缺陷。  
**修复**：`parse_zcy_detail` 增加 `source` 参数，按来源构造详情 URL（贵州 `http://www.ccgp-guizhou.gov.cn/portal/detail?articleId=...`），`collect_awards` 传入 source；补 URL 断言单测，并清理/修正现有试用库中已入库贵州记录的 URL。

#### P1-8 监测引擎 ↔ 客户端附件契约断裂，服务端附件无法进入客户端
**[静态确证]**
- `client/electron/services/tenderAttachmentService.cjs:58-64` 只调 `GET /api/projects/{key}` 读取 `project.attachments` JSON；
- 引擎现行契约 `vendor/monitor/.../api.py:777-785` 为 `GET /api/projects/{key}/attachments`（`project_attachments` 表，含 id/status/size/error），`:787-804` 为 `GET /api/attachments/{attachment_id}/download`（校验解锁，服务端携带登录态返回已落盘文件）；
- `bidProjectIpc.cjs:157-166` 注释仍称“detail 固定 410、attachments 通常为空”，catch 静默吞掉引擎错误后回退 HTML 抓取；
- 客户端对 `projects.attachments` 的 URL 直接 fetch，没有引擎凭据/解锁审计/已落盘复用。
**影响**：只在 `project_attachments` 的附件（尤其需解锁/Cookie 的）不会出现在客户端；直链抓取易拿登录页，绕过引擎权限与审计。  
**修复**：客户端改走 attachments list + download 路由；按 status/error 展示状态；仅空清单且无错误时才回退 HTML 发现；同步注释/类型/文档。

#### P1-9 工作台窗口复用不刷新 Cookie/端口
**[静态确证]**
- `client/electron/ipc/bidMonitorIpc.cjs:46-50`：窗口存在即 `show/focus` 返回，不重新写 Cookie/不 `loadURL`；
- `bidMonitorSidecar.cjs:521-528` 每次重启随机新端口，`:552-555` 401 重登生成新 Cookie；`security.py:269-276` reset_password 删全部 session。
**影响**：引擎重启或会话刷新后，已打开工作台窗口指向旧端口/旧 Cookie，表现为 401/空白，重开仍被判 `reused`。  
**修复**：复用前绑定最新 `{port,cookie}`，端口变化 `loadURL`，Cookie 变化 reload；补重启→重开测试。

#### P1-10 429 被当密码失效处理，重置密码但不解除登录限流，反而踢掉已有会话
**[静态确证]**
- `client/electron/services/bidMonitorSidecar.cjs:492-499` 对 401 与 429 都执行 `provisionAccount`→失败后 `reset-password`；
- `vendor/monitor/.../security.py:129-139` 登录失败按 15 分钟窗口计数，10 次后 429 `rate_limited`；`:269-276` reset_password 只改密码哈希/删 sessions，不清 `login_attempts`。
**影响**：触发限流后 sidecar 改密码、踢掉已有会话，但下一次登录仍被限流，`start()` 失败并 kill 引擎，形成“越修越坏”。  
**修复**：仅对 401 且确认证凭据失效才重置；429 进入退避/UI 提示；提供清除限流记录的管理命令；重置失败保留原会话。

#### P1-11 账号凭据降级为可逆 Base64 落盘，Windows 下 0o600 无 ACL 保护
**[静态确证]**
- `client/electron/services/bidMonitorSidecar.cjs:134-144`：safeStorage 不可用时 `{cipher:'plain', value: base64}`；
- `:159-172` 写 `userData/bidmonitor/engine-account.json`；Windows 下 `mode:0o600` 不设置 NTFS ACL，注释“仅当前用户可读”不成立。
**影响**：同机低权限进程可还原监测引擎 admin 密码；结合 localhost 端口可操作采集/来源/数据。属本地信任边界问题，非远程可利用。  
**修复**：Windows 强制 DPAPI/safeStorage 或失败关闭/内存凭据；用 `icacls` 收紧目录 ACL；修正注释与文档。

#### P1-12 manage 临时密码文件位于共享 `os.tmpdir()`，Windows ACL 不足
**[静态确证]**
- `client/electron/services/bidMonitorSidecar.cjs:407-423` 把随机临时密码写到 `path.join(os.tmpdir(), 'ants-bidmonitor-<uuid>.txt')`，`mode:0o600` 在 Windows 不生效；子进程运行期间最长约 60s×2。
**影响**：同机其他用户可枚举/读取临时密码文件。  
**修复**：放在 `dataHome` 受限子目录（`mkdtemp` + 收紧 ACL）或改为 stdin 传递密码，finally 清理。

#### P1-13 sidecar 启动错误回调不清理 child，失败时可能空等 90 秒
**[静态确证]**
- `client/electron/services/bidMonitorSidecar.cjs:263-266` `proc.once('error')` 仅 setStatus('error')，不清 `child`；
- `waitHealthy`（`:270-305`）仅在 `!child` 时立即失败，否则轮询到 `HEALTH_TIMEOUT_MS=90s`。
**影响**：spawn ENOENT/EPERM（杀软拦截）时 UI 卡 90 秒才报“启动超时”，真实错误丢失。  
**修复**：error/exit 启动阶段置错误标记/清 child，让 waitHealthy 立即失败并透出 `error.message`。

#### 验证边界（非缺陷项）：监测引擎全量回归 570 passed / 2 skipped；高风险集成链路未全验证
**[本地测试]**（cwd `vendor/monitor`，`.venv` pytest）
```
pytest -q -p no:cacheprovider tests
→ 570 passed, 2 skipped, 2 warnings, 828 subtests passed in 453.65s
```
**[CI 实测]** GitHub Actions `Monitor Engine Checks` on `AntsCloudsBidding/main`：monitor-ubuntu + monitor-windows 均 success（run `51902380650`；PR run `51901471020` 也成功）。
但需注意：monitor CI 仅覆盖 `vendor/monitor` Python 测试/发布 tar；**不覆盖 client npm 构建、Electron 运行、PyInstaller 冻结打包、macOS、签名**。

### 3.3 其他上线相关 P1（来自 client/平台审查）

#### P1-15 429 之外：sidecar 账号配置/临时文件等安全项已列于 P1-10~P1-12；另外 sidecar close/进程树清理为风险项
**[静态确证]** `bidMonitorSidecar.cjs:45,503,610-627`：`close()` 设置不可逆 `closed=true`，不更新状态/cookie/csrf/port，`proc.kill()` 不杀进程树；当前仅在应用退出调用，若后续支持重开或退出失败可能残留子进程/端口。**修复**：杀进程树（Windows `taskkill /T /F`）、清理会话状态、区分“退出中/已停止”。（当前不是主要上线阻断，列为 P1/P2 边界。）

---

## 4. P2 — 功能/交互/可靠性/一致性/清理项

### 4.1 监测引擎 P2

| ID | 位置/证据 | 问题 | 修复建议 |
| --- | --- | --- | --- |
| M-P2-1 | `collection_ops.py:304-317` 与 `:333-340` | `partial` 状态在两段分支中重复 upsert `source_failing`，`occurrences` 一次 partial 可 +2，`last_seen_at` 重复刷新 | 合并为一个分支链；补 partial×failures×retryable 测试断言 occurrences 只 +1 |
| M-P2-2 | `awards.py:1135-1155` | 单条详情非限流异常只写 `errors` 后仍推进页游标；旧页失败公告在增量窗口下可能永久漏采 | 记录失败 item/保留当前页重试或 deadletter+告警；补中间一条 detail 抛普通异常→下一轮重试单测 |
| M-P2-3 | `awards.py:345,562` | 仅最小化 `raw_json`，`content` 正文仍原样入库，可含联系人/手机号/邮箱/身份证 | 入库前对 content 复用 `_redact_text` 或去除联系信息段；补隐私单测；清理现有历史 content |
| M-P2-4 | `awards.py:814-817` vs `:848-851` | 贵州预热 429 写死 300s（文档约定 429=120s/403=300s），且 `_warm_guizhou_session` 抛异常前未关闭 session | 按状态码区分 cooldown；抛异常前关闭 session；补测试 |
| M-P2-5 | worker/CI 注释 | 未验证贵州详情正文/附件端到端（之前文档已注明仅列表入库演练）；仅静态/dry fixture 通过 | 增加真实详情+附件 fixture/E2E，验证解锁与下载 |
| M-P2-6 | `collection_ops.py` webhook | webhook 通知仍在数据库事务内起线程（回滚可能已通知/退出可能丢失），未做 outbox | 事务外 outbox 发送；失败重试与可观测性 |

### 4.2 Client / 端到端 P2

| ID | 位置/证据 | 问题 | 修复建议 |
| --- | --- | --- | --- |
| C-P2-1 | `bidMonitorSidecar.cjs:544-568` | 通用 `request()` 对任意 HTTP 方法在 401/403 后自动重放；目前调用方仅 GET，未来写操作可能重复建线索/入队 | 仅 GET/HEAD 自动重放；写操作由调用方显式重试/幂等键 |
| C-P2-2 | `bidMonitorIpc.cjs:52-79` | 工作台子窗口无 `will-navigate`/`setWindowOpenHandler` 限制，上游内链/target=_blank 可打开外部站点 | 只允许 `http://127.0.0.1:<port>` 导航；新窗口 deny 并 `shell.openExternal` http/https |
| C-P2-3 | `BidMonitorPage.tsx:122-124,162-165` | `getStatus/getMeta` 失败静默吞掉，长期停在“正在读取/无筛选项”无错误提示 | 增加显式错误状态/toast，状态通道断连提示 |
| C-P2-4 | `bidMonitorSidecar.cjs:557-562` | CSRF 重试依赖中文文案 `/验证失败/`，文案变更即失效；刷新失败后不再刷新 | 按 403+已知错误/头判断或无条件刷新一次 CSRF 重试；统一错误映射 |
| C-P2-5 | `bidMonitorSidecar.cjs:175-189` | 日志逐块同步 `appendFileSync`+`statSync` 阻塞 Electron 主进程 | 异步流/节流批量写；轮转检查降频 |
| C-P2-6 | `bidMonitorIpc.cjs:4-12,26-30`；`SubscriptionPanel.tsx:234` | `open-original` 仅校协议不限域名，UI 调用未 catch，失败静默 unhandled rejection | IPC 返回 `{success:false}`/前端 toast；限制外链策略 |
| C-P2-7 | `bidMonitor.ts:3-5,49-77`；`docs/INTEGRATION_PLAN.md:161-163`；`bidProjectIpc.cjs:157-158` | 文档/类型注释仍称 detail 410/attachments 为空/id 非 key，与现行 api.py（detail 入队、attachments 路由、projects.id==key）不符 | 同步文档/注释；增加契约测试或锁引擎版本 |
| C-P2-8 | `BidMonitorPage.tsx` 60KB 未逐行读；`loadProjects` | 页面复杂状态/竞态/错误处理未完全审查；本轮无 npm 构建 | 后续补 `npm ci && npm run build` + 关键路径 E2E + React 状态审查 |

### 4.3 平台/发布/外围 P2

| ID | 位置/证据 | 问题 | 修复建议 |
| --- | --- | --- | --- |
| P-P2-1 | `.github/workflows/` | 无 client/openxmlhelper PR 级 CI；`monitor-ci` 只路径 `vendor/monitor/**`；发版 workflow 只在 tag/手工触发；client 无 lint/test 脚本 | 新增 PR CI：`client npm ci && npm run build`、`node --check`、`dotnet build OpenXmlHelper.sln`、发布清单/引擎产物检查 |
| P-P2-2 | `packaging/win-dist.ps1:65,93,102`；`package.json:14`；README:73 | 本地打包两条路径（`npm run dist:win` vs `win-dist.ps1`）行为/签名状态/元数据不一致，且脚本依赖缓存 rcedit | 统一打包入口并文档说明，或明确区分两条路径的用途与签名状态 |
| P-P2-3 | `docs/DELIVERY-STATUS.md:6,132-143` | 交付证据引用旧提交 `e6c57c4`、硬编码 `E:\Project\AntsCloudsBidding\...` 路径，与当前 HEAD/path 不符；12-15 通过与 12-18 NO-GO 并存无统一索引 | 改仓库相对路径/环境变量，标注证据对应 commit 与历史性质；增加最新 readiness 索引 |
| P-P2-4 | `client/electron/services/aiService.cjs:44,2935`；`pluginService.cjs:9`；`donationService.cjs:8,68`；`analytics/worker/src/index.js:44,49` | 停用的 model-info/plugins/donation 客户端常量与 Worker 公开路由残留，未来误启用可能越过 PRIVACY 默认不上报边界 | 明确公开路由启用状态；删除/集中开关停用项；加回归测试 |
| P-P2-5 | monitor pytest warning | `api.py:293` heartbeat 线程在测试临时目录清理后 `shutil.disk_usage` 抛 `FileNotFoundError`（测试卫生，不影响生产） | 测试 teardown 停止/等待 heartbeat 或捕获目录不存在；消除 warning |

---

## 5. 业务逻辑/功能模块/数据交互走通情况（按链路）

| 链路 | 结论 | 证据 |
| --- | --- | --- |
| 贵州招标/交易采集 → bids.db → 搜索 | **主链基本走通，但非全量无缺陷**：贵州双主源采集、Profile 调度、限流告警、真实 Docker 演练此前完成；本轮嵌入引擎 570 passed + CI 双平台通过；仍存在 P2 告警计数/部分失败重试等 | `vendor/monitor` tests/CI、docs/acceptance-evidence 历史演练；P1/P2 见上 |
| 历史中标（浙江+贵州）→ awards.db → 分析/API → 页面 | **主链可运行但有 P1 正确性缺陷**：贵州真实演练 4 公告/7 条目/0 错误、重复幂等；解析/金额/游标已有测试；但贵州详情 URL 错指浙江（P1-7），content 正文仍含 PII（P2），非限流详情失败可能漏采（P2） | `tests/test_awards*.py` 37 passed、真实演练 `awards-guizhou-*`、源码 `awards.py:337` |
| 贵州采集监控/调度/告警 → 面板/API | **第一/二波修复后主链通过**：控制面统一、max_rpm/429 pacing、rate_limits 24h、webhook 升级、告警重开、备份检查降频、read-only 等已有测试；浏览器复核时间/审计/接管表单通过；未发现新 P0 | Wave1-3 tests/证据；P2 仍见 M-P2-1/4/6 |
| 监测引擎 ↔ Electron sidecar ↔ React bidmonitor UI | **未走通到上线标准**：IPC/preload/类型/登录/CSRF 主路径静态自洽，无跨区 import/空壳；但打包缺引擎（P0-1/2）、附件契约断裂（P1-8）、窗口复用（P1-9）、429 误重置（P1-10）；且 client npm build/Electron 运行未验证 | `bidMonitorSidecar.cjs`、`bidMonitorIpc.cjs`、`BidMonitorPage.tsx`、`tenderAttachmentService.cjs` 静态审查；`node --check` 5 CJS 通过 |
| 标书主业务（项目/检查/导出/版本/订阅/查重） | **历史证据强，但本轮未重新运行打包产物**：`docs/DELIVERY-STATUS.md` 记录 0.1.0 打包产物 24/24 回归、PHASE6 真模型主链打通；本轮只静态检查 client/平台，未重新安装/启动 Electron、未重跑 `qa-suite.mjs`；不把历史通过当作当前 HEAD 已实测 | `docs/DELIVERY-STATUS.md`、`docs/PHASE6-REPORT.md`（历史证据）；本轮**未验证** |
| 发布/安装包/签名 | **未达上线标准**：发布流程不构建 monitor 引擎、无签名/SHA256SUMS、MSI 品牌错误、macOS 引擎缺失、README 过期；`release.yml` 只做部分门禁 | `.github/workflows/release.yml`、`client/package.json`、`packaging/monitor-engine/build.py` 静态审查 |
| Analytics / OpenXML helper | **配置/契约静态一致，未实测构建**：Worker 路由、Dashboard API base、wrangler keep_vars/6 cron、OpenXML net10.0/依赖固定/stdio 入口与 release 步骤一致；但本机无 dotnet SDK、未安装 analytics node_modules；且 tracked telemetry UUID 导出是 P1-4 | `analytics/*`、`openxmlhelper/*` 静态审查；构建未验证 |
| 许可/GitHub 仓库协作 | **基础合规具备**：AGPL-3.0 LICENSE、NOTICE 双方归属、THIRD-PARTY-MIT 存在；main 已合并 PR#1；Monitor Engine Checks main 成功；镜像同步已按用户要求不再需要但残留未清（P1-3） | `LICENSE`、`NOTICE`、CI run `51902380650`、`5234561` |

---

## 6. 已验证正常项（避免只列问题）

- **监测引擎嵌入式全量测试**：`570 passed, 2 skipped, 2 warnings, 828 subtests passed`（453.65s，cwd `vendor/monitor`，pytest no cache）。
- **GitHub Actions Monitor Engine Checks（main）**：run `51902380650` 的 monitor-ubuntu / monitor-windows 均 success；PR 及此前 push 同样成功。
- **贵州中标真实演练**：宿主机与容器均 4 公告/7 条目/0 错误，重复运行幂等，无 429；详情表格解析正确（历史演练，非本轮新跑）。
- **监测侧安全/权限基础**：`api.py:389-410` API 强制会话，非 GET CSRF 校验，viewer 写拒绝、admin 路径/来源写权限；cookie HttpOnly/SameSite=strict，secure 受 env 控制；`BIDMONITOR_SECURITY_DB` 独立并校验不同文件（静态）。
- **端口归属校验**：sidecar 健康检查后、发送凭据前用 netstat/lsof 校验监听 PID 必须为本次 child（静态）。
- **IPC/preload/类型主路径**：7 个 handle 与 preload `getStatus/start/search/getMeta/getCollectionStatus/openOriginal/openWorkbench/onStatus` 一一对应；5 个审查 CJS `node --check` 通过；feature 无 TODO/mock 空壳扫描命中。
- **跨区 import**：未发现 `client/` 直接 import `vendor/monitor` Python 源码；通过 sidecar localhost HTTP/IPC 交互；标书 SQLite `bid_project.origin_notice_json/source_key` 与监测 SQLite 不共享（静态）。
- **许可**：完整 AGPL-3.0、NOTICE 双方归属、THIRD-PARTY-MIT.txt 存在；未发现硬编码私钥/长 token（历史镜像同步 workflow 的 URL query token 风险随 P1-3 删除）。
- **Analytics/OpenXML 配置**：Worker 路由与 client 部分契约对齐、wrangler 配置符合约定、OpenXML 工程版本/入口与 release 步骤一致（静态；未构建）。

---

## 7. 明确未验证项（不得当作通过）

1. **Client 构建/运行**：`client/node_modules` 不存在；本轮未执行 `npm ci && npm run build`、Electron 启动、打包态启动、`smoke:electron-native`。`BidMonitorPage.tsx` 60KB 仅扫描 API/空壳，未逐行审全部状态竞态。
2. **安装包/打包**：未执行 `packaging/monitor-engine/build.py`、`electron-builder --win/mac`、安装/升级、Windows/macOS 签名/公证、macOS arm64/x64 引擎构建。
3. **OpenXML helper**：本机 `dotnet --list-sdks` 无输出，未编译。
4. **Analytics**：未安装 node_modules / 未 wrangler 构建或部署。
5. **生产级实测**：未在干净 CI runner 上实际构建带引擎安装包；未运行 `docs/qa/qa-suite.mjs` 于当前 HEAD 打包产物；未做真实 Windows 安装升级/数据迁移演练。
6. **部分 monitor 细节**：`collection.py` 调度主链、`security.py` 全量权限/CSRF、迁移/备份恢复、web 前端交互本轮未逐行独立复核（依赖既有单测/CI，但非独立动态验证）；贵州详情/附件未真实端到端复核。

---

## 8. 上线前最小关闭清单（建议按顺序）

### Gate A：让发行包真正包含并启动监测引擎（P0）
1. `packaging/monitor-engine/build.py` 接入 `dist:win/dist:mac` 与 release workflow；Windows/macOS 各自 runner 按架构构建；校验 `out/engine/engine(.exe)` 存在。
2. 打包态启动 sidecar 冒烟（打包 resources 路径），macOS 验证无扩展名 `engine`。
3. `client npm ci && npm run build` + `node --check` 进 PR CI。

### Gate B：修复影响业务正确性与权限的缺陷（P1）
4. 贵州中标 URL 修复（`parse_zcy_detail` source 化 + 清理试用库已有贵州 URL）；附件契约改走引擎 attachments/download；429 不触发 reset-password；窗口复用刷新端口/Cookie；凭据/temp file 加固。
5. 签名/SHA256SUMS 接入发布或显式降级标注；移除 MSI 上游品牌覆盖；清理 Gitee/AtomGit 工作流/脚本/Release dispatch；删除 telemetry UUID 导出；同步 SQL schema v47；更新 README 状态与 NO-GO 提示。

### Gate C：补上线门禁与文档
6. 新增 client/openxmlhelper PR CI；修复 monitor P2（partial occurrences、content PII、详情失败游标、warmup 429 cooldown/session leak、webhook outbox）。
7. 在干净 checkout 上跑完整发布流水线（Windows/macOS），产出安装包并做安装/启动/登录/监测引擎/项目主链/导出实测；更新 `RELEASE-READINESS` 与交付证据到当前 HEAD。

---

## 9. 审查证据与复现命令

```text
git -C work/antsclouds-ref status --short --branch   -> main...origin/main (clean)
git -C work/antsclouds-ref log -1 --oneline          -> 5234561 Merge pull request #1 ...

# 监测引擎测试（cwd work/antsclouds-ref/vendor/monitor）
.venv\Scripts\python.exe -X utf8 -m pytest -q -p no:cacheprovider tests
-> 570 passed, 2 skipped, 2 warnings, 828 subtests passed in 453.65s

# GitHub Actions（AntsCloudsBidding main）
Monitor Engine Checks run 51902380650 -> success（monitor-ubuntu + monitor-windows）

# Client CJS 语法（cwd work/antsclouds-ref/client）
node --check electron/services/bidMonitorSidecar.cjs   -> exit 0
node --check electron/ipc/bidMonitorIpc.cjs            -> exit 0
node --check electron/preload.cjs                      -> exit 0
node --check electron/ipc/index.cjs                    -> exit 0
node --check electron/ipc/bidProjectIpc.cjs            -> exit 0

# 关键缺失证据
Test-Path packaging/monitor-engine/out/engine          -> False
rg -n "monitor|engine|build.py" .github/workflows/release.yml -> 无命中
sql/workspace_schema.sql user_version=46; sqliteDatabase.cjs max version=47
```

> 说明：以上命令/结果来自审查员实际执行记录；未在本文中执行或声称成功的命令均列为“未验证”。

---

## 10. 技术总监签署意见

**当前版本不具备公开发布/生产上线条件（NO-GO）。**  
监测引擎子模块本身质量与测试基础较好，贵州采集/中标/监控运营功能已实现并有真实演练与双平台 CI；但作为 AntsCloudsBidding 整合产品，安装包缺少内置引擎、macOS 引擎未构建、签名/校验缺失、客户端附件/会话/429 处理存在确证缺陷，且 README/交付文档与当前 HEAD 状态不一致。建议按 §8 的 Gate A→B→C 关闭后再申请上线复审；在 P0/P1 关闭且完成干净 checkout 打包实测前，不应把历史 `DELIVERY-STATUS` 的 24/24 回归当作当前 HEAD 上线证明。

---

## 11. 必须修复项（P0/P1）关闭记录与验证（2026-12-26 晚）

> 本节为审查后更新：P0/P1 已按生产发布目标处理，代码签名按用户决定暂缓。原 §2/§3 保留为审查当时取证。

### 11.1 发布阻断 P0

| 项 | 状态 | 验证证据 |
| --- | --- | --- |
| P0-1 发布链不构建 monitor engine | **已修复并验证** | `client/scripts/prepare-monitor-engine.cjs` 已接入 `dist/dist:win/dist:mac` 与 `release.yml`；本机 `prepare-monitor-engine --platform win32 --arch x64` 实际构建成功（engine.exe 12.6MB/82.9MB），冻结引擎 `serve --port 18799` 健康检查 ready=true；新增 `monitor-ci` Linux engine job；Release v0.1.0 的 Windows 便携 ZIP（实测 328MB）内已核对存在 `resources/monitor/engine/engine.exe`、agent-tools、openxmlhelper、app.asar |
| P0-2 macOS 引擎形态/流程不成立 | **已修复并验证（CI 构建）** | Release run `51929345081`：Windows、macOS x64、macOS arm64 三个构建 job 全部 success，并上传对应 DMG/ZIP/校验和；macOS runner 上按架构执行 `prepare-monitor-engine --platform darwin --arch ...`。未在本机 macOS 实机安装启动（本机无 macOS） |

### 11.2 P1（上线前必须关闭）

| 项 | 状态 | 验证/说明 |
| --- | --- | --- |
| P1-1 签名/校验和 | **已处理（签名按用户暂缓）** | `release.yml` 显式 unsigned、Release notes 标注；Windows/macOS 均上传 `SHA256SUMS-*`；修正校验和为裸文件名；GitHub release asset `digest` 与校验和一致；实际 v0.1.0 发布成功 |
| P1-2 README 状态过期 | **已修复** | README 更新为 2026-12-26 生产化修复状态并加 AUDIT/PROD-READINESS/PHASE/DELIVERY 索引；Release 已产出 |
| P1-3 Gitee/AtomGit 残留 | **已修复** | sync workflows、scripts、docs、release dispatch 全部删除；`main` 推送触发已无 Sync Code to Mirrors 工作流 |
| P1-4 tracked telemetry UUID 导出 | **当前树已修复** | 文件已删除并加入 `.gitignore`；历史提交中的旧副本未重写（需要管理员 `git filter-repo` + force push，本次未做以避免破坏 v0.1.0/tag/协作历史） |
| P1-5 SQL schema v47 漂移 | **已修复并验证** | `sql/workspace_schema.sql` 为 v47；`node packaging/check-schema-consistency.mjs` 输出 OK，PR CI 执行该检查 |
| P1-6 Windows MSI 上游品牌/签名 | **已处置** | 发布链与签名链不再构建 MSI（WiX 1252 无法编码中文，`LGHT0311`）；NSIS exe + ZIP 统一使用 package.json 品牌，docs/签名政策同步说明；MSI 暂不发布 |
| P1-7 贵州中标 URL 错指浙江 | **已修复并测试** | `parse_zcy_detail(..., source=...)` 按来源构造 URL，`collect_awards` 传入 source；`tests/test_awards_guizhou.py` 断言贵州 URL 为 `ccgp-guizhou.gov.cn/portal/detail?articleId=...`；awards 相关测试通过（50 passed） |
| P1-8 附件契约断裂 | **已修复并测试（代码/Node harness/构建）** | `tenderAttachmentService.cjs` 改用 `/api/projects/{key}/attachments` + `/api/attachments/{id}/download`；sidecar 新增带 Cookie/限长/错误码的 `downloadAttachment`；`ATTACHMENT_TESTS_OK`、`SIDECAR_TESTS_OK`；`npm ci && npm run build` 通过；完整 Electron GUI 安装人工 smoke 仍需最后确认 |
| P1-9 工作台窗口复用 Cookie/端口 | **已修复（静态/构建/单测）** | 复用前刷新最新 Cookie；port/origin 变化 `loadURL`，否则 reload；校验最终 URL；`will-navigate`/新窗口限制已加；未在本机 Electron GUI 手工点验 |
| P1-10 429 误重置密码 | **已修复并测试** | 仅 401 才尝试 reset-password；429 返回 status=429 可读错误并退避，不删会话/不落盘密码；临时 Node harness `SIDECAR_TESTS_OK` 已验证未调用 manage reset |
| P1-11 凭据 Base64 落盘 | **已修复（静态/harness）** | safeStorage 不可用不再落盘明文/Base64，旧 `cipher=plain` 文件删除；改用进程内随机临时密码；Windows ACL 由 icacls 限制；harness 确认无 engine-account.json |
| P1-12 manage 临时密码文件 os.tmpdir | **已修复（静态）** | 移入 `dataHome/.tmp-account-*` mkdtemp 专属目录，chmod/icacls，递归清理 |
| P1-13 proc error 空等 90s | **已修复（静态）** | `proc.once('error')` 清 child 并使 waitHealthy 立即失败；启动失败走进程树清理 |
| P1-15 sidecar close/进程树 | **已修复（静态/harness）** | `close()`/启动失败用 `killProcessTree`（Windows taskkill /T /F），清 cookie/csrf/port/version/startedAt/error，状态 stopped；harness 验证 close 后 status=stopped/port=0 |

### 11.3 验证汇总（本轮）

- 监测引擎嵌入全量：`vendor/monitor` pytest → **574 passed, 2 skipped, 2 warnings, 828 subtests passed**（444.29s）。
- 引擎本机真实构建：PyInstaller 6.22.3 `engine.exe` 12.6MB / 目录 82.9MB；冻结 `serve` 健康检查 ready=true。
- Client 本机：`npm ci` 978 packages 成功；`npm run build`（tsc + vite）成功（仅既有 chunk size 警告）。
- GitHub Actions：PR #2 Client & OpenXML + Monitor Engine Checks 全绿并合并（`e933572`）；合并后 main CI 全绿（`51922276202`、`51922276207`）；license 公钥提交后 Client & OpenXML 全绿（`51925315894`）。
- 生产 Release：**v0.1.0** https://github.com/antcloudsman/AntsCloudsBidding/releases/tag/v0.1.0 （run `51929345081` 全部 job success）；Windows/macOS x64/arm64 构建与上传全部成功；SHA256SUMS 校验和与 GitHub asset digest 一致；Windows ZIP 实测含内置 monitor engine。
- Release 产物（unsigned，代码签名暂缓）：Windows exe 243,942,204 bytes / zip 327,963,531 bytes；mac x64 dmg 317,715,318 bytes / zip 306,185,859 bytes；mac arm64 dmg 304,194,163 bytes / zip 292,911,914 bytes。

### 11.4 仍未完成/未验证（不阻塞 P0/P1 关闭，但应知悉）

- 代码签名/SignPath、macOS 公证按用户决定暂缓；Release 为 unsigned。
- 未在干净 Windows/macOS 桌面机器上做安装包安装启动、登录、sidecar 启动、附件下载、项目创建/导出的人工 GUI smoke；当前验证为构建/CI/Node harness/资源检查。建议上线后立即执行一次真实客户端验收。
- License attestation 公钥已轮换（旧公钥私钥未知；仓库此前无 Release）；如存在旧 license 需重新签发。
- Git 历史中的 telemetry UUID 导出未重写（当前树已删除）；历史清理需管理员强制重写。
- 非阻断 P2 可选清理未全部做：webhook outbox、日志异步节流、停用 analytics 路由/常量清理、DELIVERY-STATUS 旧路径历史注记等。

---

## 12. v0.1.3 P2 治理补办（2026-12-27，分支 `feat/v0.1.3-p2`，未 commit）

> 本节记录 P2 治理/文档/analytics 停用项的后续处置，作为上文的增量状态；最终验证与发布信息由 lead 填写。

| 项 | 状态 | 证据/说明 |
| --- | --- | --- |
| 遗留 R2/AtomGit/遥测导出脚本（P-P2-A） | **已关闭（当前树）** | 删除 `.github/scripts/publish-r2-release.mjs`、`tools/upload_atomgit_release.py`、`analytics/scripts/export-client-ids.mjs`；当前 workflow/业务无引用；§11.2 P1-3 中“全部删除”现补齐为：工作流/凭据文档/大部分脚本早已删除，这三份脚本在 v0.1.3 补删 |
| 自动镜像同步 workflow | **确认不存在** | `.github/workflows/` 仅 `client-pr-ci.yml`、`monitor-ci.yml`、`release.yml`、`sign-windows.yml`、`star-history.yml` |
| 停用 analytics 公开路由/客户端死配置（P-P2-E） | **已关闭** | Worker 移除 `/model-info`、`/plugins`、`/plugins/download`（404），保留 `/track`、统计聚合、`/api/*` 管理与 cron；aiService 删除 `MODEL_INFO_ENDPOINT`+`getModelInfoLegacy`；pluginService 删除空 URL 与远程请求分支（本地插件管理不变）；donationService 清理不可达旧实现、保留 no-op 接口；PRIVACY/analytics README 注明 |
| 文档旧路径/口径（P-P2-C） | **已关闭** | README 更新为 v0.1.2 已发布、v0.1.3 P2 修复阶段，移除占位图/“正在关闭”等过期表述并加权威索引；DELIVERY-STATUS 加 2026-12-15/`e6c57c4` 历史声明并改相对路径/环境变量；INTEGRATION_PLAN:161 详情/附件契约同步现行 |
| MSI/签名未启用残留（P-P2-D） | **已关闭** | `sign-windows.yml` 校验/注释移除 `*.msi` 并注明 MSI 暂不发布；`docs/CODE-SIGNING-POLICY.md`、`docs/BUILD.md` §3 补充 `win-dist.ps1` 边界 |
| star-history 持续失败（P-P2-G） | **已处置** | `star-history.yml` 暂停定时调度，仅保留手动触发 |
| 历史 telemetry UUID/旧同步脚本（P-P2-B） | **仍开放（lead 处置）** | 本轮不重写 Git 历史，历史副本仍可检出 |

- **最终结果**：v0.1.3 已发布（Release https://github.com/antcloudsman/AntsCloudsBidding/releases/tag/v0.1.3 ，run `52075588327` success；重写历史后 main `104b4aa`）；PR #4 CI `52073408890`/`52073408990` success。Windows 宿主机默认 per-user 安装→启动→商机监测页→冻结引擎健康验收通过（NSIS System.dll 崩溃修复见 `app-builder-lib+26.8.1.patch`）；macOS 真机验收待用户稍后执行。完整 v0.1.3 状态以 `PROD-READINESS-FIXES-2026-12-26.md` 为准。
