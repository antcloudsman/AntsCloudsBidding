# AntsCloudsBidding 发布前联合深入复审报告（零幻觉版）

> 唯一权威仓库：**https://github.com/antcloudsman/AntsCloudsBidding**  
> 审查时间：2026-12-26 22:09–23:00（Asia/Shanghai）  
> 审查对象：`main @ df2876d`（本地 clone `work/antsclouds-ref`，工作树干净）  
> 已发布版本：`v0.1.0`（tag 指向 `b81a716`；Release 创建于 2026-12-26T09:05:38Z，unsigned）  
> 审查性质说明：**由于 v0.1.0 已在本次审查前发布，本报告实际是“v0.1.0 发布核验 + 下一版（建议 v0.1.1）发布前复审”**；不将历史发布误写为尚未发布。  
> 代码签名与 macOS 公证：按用户决定暂缓，不作为本轮缺陷；其余问题必须如实列出。

---

## 0. 最终结论

### 判定：**P0 已关闭；v0.1.0 产物内容完整且可做受控试用；但尚不能宣布“所有 P1/P2 清零、无条件生产上线”，建议发布 v0.1.1 热修后再全面推广。**

- **P0：无新增/未关闭阻断**。发布链已构建并打入监测引擎；v0.1.0 实际 Release 的 Windows ZIP 中已确认 `resources/monitor/engine/engine.exe` 存在；三平台（Windows x64、macOS x64、macOS arm64）产物与校验和实际存在且主产物摘要与 GitHub API digest 一致。
- **P1 残留 5 项**（详见 §3）：发布校验和可追溯性、历史中标库修复入口缺失、复用工作台导航端口陈旧、POSIX 进程树清理未真正生效、safeStorage 不可用下反复重启触发登录限流。
- **P2 残留**（详见 §4）：附件 pending/failed 前端展示与默认勾选、React `url` 作 key、日志同步阻塞、webhook 无 outbox、RMS/AtomGit 残留脚本、telemetry 导出脚本与历史未清除、文档旧路径/口径、Guizhou 详情真实 E2E 未验证、测试 warning 等。
- **未验证项**（§6）：未在干净 Windows/macOS 实机安装启动 v0.1.0；未对 macOS 产物内部引擎二进制逐项核验；未对构建 attestation 做密码学验签；未对真实生产数据升级路径做迁移演练。因此不能把 CI 成功等同于完整运行验收。

---

## 1. 团队、范围与证据等级

技术总监组织 4 条独立评审线并行审查（全部只读，不改业务代码/不重新发布/不触碰运行数据卷）：

| 评审线 | 覆盖 |
| --- | --- |
| Monitor 引擎 | `vendor/monitor/**`：awards、collection_ops、采集/调度/限流/备份/权限/隐私/前端及测试；实际重跑全量 pytest |
| Client 壳与安全 | `client/electron/**`、`client/src/**`：sidecar、底部 IPC、附件、429、safeStorage、窗口、license、UI；实际执行 `npm run build` |
| 发布产物与仓库治理 | GitHub Release v0.1.0 资产、SHA256SUMS、Windows ZIP 解包/ASAR、tag/main 差异、workflows、docs、SQL、MSI、license key、镜像同步残留 |
| 端到端契约 | monitor↔sidecar↔client 附件/登录/重试/打包路径/数据边界/运行契约静态对读与轻量验证 |

证据标记：**[静态确证]** 源码/配置直接取证；**[本地实测]** 本轮实际命令；**[Release 实测]** 实际下载/计算/解包 Release 资产；**[未验证]** 未做动态验证，不作为通过依据。

---

## 2. 已确认关闭项（逐项复核）

| 原问题 | 复核证据 | 状态 |
| --- | --- | --- |
| P0-1 发布不构建 monitor-engine | `client/package.json` 的 `dist/dist:win/dist:mac` 均调用 `client/scripts/prepare-monitor-engine.cjs`；`release.yml` Windows/macOS 构建引擎并断言存在；实际 Release run `51929345081` 全 job success；Windows ZIP 解包确认 `resources/monitor/engine/engine.exe` 存在（5,975,871 B，目录 132 条目） | **关闭（发布产物已实证）** |
| P0-2 macOS 引擎形态 | `release.yml` macOS x64/arm64 各自构建对应引擎；run `51929345081` 两个 macOS job 均 success；产物存在 `AntsClouds-0.1.0-mac-x64/arm64.{dmg,zip}`（**未解包 macOS 二进制逐字节验证，属未验证边界**） | **流程关闭；mac 产物内部未逐字节核验** |
| P1-8/P1-9 主问题：附件契约/窗口复用 Cookie+端口 | `tenderAttachmentService.cjs:71-80,181-190` 调 `/api/projects/{key}/attachments` 与 sidecar `downloadAttachment`；`bidProjectIpc.cjs:149-196,251-269` 错误不吞、空清单才回退；`bidMonitorIpc.cjs:51-95` 复用刷新 Cookie、端口变化 `loadURL`；sidecar 下载带 Cookie/流式 80MB/401 重登一次/403/404/409/429 可读错误 | **主链路关闭；发现 P1 导航白名单回归（§3-C）** |
| P1-10 429 误重置密码 | `bidMonitorSidecar.cjs:493-518` 429 只退避抛 `ENGINE_LOGIN_RATE_LIMITED`；`:576-592` 仅 401 才 provision/reset；`:647-737` 仅 GET/HEAD 自动重放、403 比对 csrf 不再依赖中文文案 | **关闭（但 safeStorage 不可用重启有 P1-E 衍生风险）** |
| P1-11/P1-12 凭据/temp 文件 | `bidMonitorSidecar.cjs:169-190` safeStorage 不可用仅进程内 `volatileCredential`，不写 Base64；`:427-463` 临时文件移入 dataHome `.tmp-account-*`，icacls/chmod + 清理 | **主风险关闭；重启行为见 P1-E** |
| P1-13 spawn error/90s 空等 | `bidMonitorSidecar.cjs:280-285` error 清 child；`:289-324` waitHealthy 立即失败 | **关闭** |
| P1-15 Windows 进程树 | `taskkill /T /F` 有效（Windows）；**POSIX 未生效（§3-D）** | **部分关闭** |
| P1-14 贵州 URL | `awards.py:293-312,1166` 按 source 生成 `/portal/detail?articleId=...`（贵州）/`site/detail`（浙江）；`test_awards_guizhou.py` URL 断言；全量引擎测试通过 | **新写入关闭；旧库修复入口缺失（§3-B）** |
| P1-15 旧 content PII | `awards.py:303-311,431-435,581` 入库 content `_redact_content`，测试覆盖 | **新写入关闭；旧库修复入口缺失（§3-B）** |
| M-P2-1 partial 告警重复 | `collection_ops.py:333` 去重分支；`test_collection_ops.py:124` 断言每次评估 occurrences 只 +1 | **关闭** |
| M-P2-2 详情失败跳页 | `awards.py:1192-1210` 失败记 `failed_items/failed_at_page`，保持 `next_page=page`，成功清失败项 | **关闭** |
| M-P2-4 warmup 429/403 | `awards.py:859-868` session.close 后按 `RATE_LIMIT_DEFAULT_COOLDOWN`（403=300s、429=60s；文档旧写 120s 与实际不一致，属文档小项） | **关闭（口径文档待同步）** |
| SQL schema v47 | 本轮 contract 评审实跑 `node packaging/check-schema-consistency.mjs` → `OK：runtime schemaVersion=47，sql user_version=47，v47 列已同步` | **关闭** |
| Gitee/AtomGit 同步 workflow 删除 | 当前树/ tag 无 `sync-mirrors.yml`、`sync-releases.yml`、sync-* 脚本、`docs/MIRROR-SYNC-CREDENTIALS.md`；Actions 无新 Sync 运行（历史旧记录仍在） | **工作流已删；残留脚本见 §4-F** |
| MSI 发布 | 实际 Release 资产无 `.msi`；Windows job 仅 nsis zip；`CODE-SIGNING-POLICY` 文档说明 WiX 1252 问题暂不发布 | **关闭（发布范围）** |
| 签名暂缓/unsigned/SHA256SUMS | Release notes 明确 unsigned；三份 SHA256SUMS 裸文件名、内容与 GitHub API digest 全部匹配；Windows ZIP 实算 SHA256 一致；无签名/公证按用户决定暂缓 | **关闭（暂缓范围）** |
| License 公钥/attestation | 公钥已轮换为新 P-256；Windows ZIP 内 ASAR 的 `license-public-key.json` 与 tracked 新公钥一致；`build-attestation.json` 含 `buildId=github-51929345081-1-v0.1.0`、`gitCommitSha=b81a716...`、signature 非空 | **产物内容一致；未做密码学验签（§6）** |

---

## 3. 剩余 P1（建议 v0.1.1 前关闭；均为确证静态/证据缺口）

### P1-A 发布校验和可追溯性：v0.1.0 的 SHA256SUMS 是 CI 后人工覆盖，tag 内 workflow 仍会生成带 `release/` 前缀的旧格式
- **[Release 实测]** v0.1.0 Release id `498226391`，tag `v0.1.0` 指向 `b81a716`；成功 run `51929345081` 结束于 2026-12-26T10:01:12Z；三份 SHA256SUMS 资产 `updated_at` 为 10:09:51–52Z（晚于 run）；tag 内 `release.yml` 仍用 `sha256sum release/*.exe ...` 会生成 `release/` 前缀；裸文件名修复在 main 的 `1b1a98f`，未包含在 tag `b81a716` 中，未重新跑 Release。
- **[Release 实测]** 当前三份 SHA256SUMS 自身 SHA256 与 API digest 一致，内容裸文件名与 6 个主产物的 GitHub digest 全部一致，Windows ZIP 实算哈希一致，**当前资产完整性成立**。
- **影响**：Release 产物不能由 tag 内 workflow 重放得到同样的校验和文件；审计/供应链可追溯性不足；若未来发布从 tag `v0.1.0` 重跑仍生成旧格式。
- **要求**：下一版打 tag 必须从含 `1b1a98f` 的 main（或更新提交）创建；Release workflow 从 tag 内产出裸文件名 checksum；保留 CI 日志与 artifacts 证明；在 Release notes/审计记录明确 v0.1.0 人工覆盖事实。

### P1-B 旧中标库修复方法 `AwardStore.repair_legacy_notices()` 未接入任何生产入口
- **[静态确证]** `vendor/monitor/apps/workbench/bidmonitor_workbench/awards.py:609-633` 定义 `repair_legacy_notices()`（修复旧贵州 URL + 旧 content PII）；全仓调用点仅测试 `tests/test_awards_guizhou.py:168`；`manage.py` 只有 `awards-sanitize`（仅 raw_json，`sanitize_legacy_raw_json`），无 `awards-repair`、无启动迁移/API/部署脚本调用。
- **影响**：从旧版本升级且已有 `awards.db` 的用户，旧贵州公告仍指向浙江站、旧 `content` 仍保留联系人/电话等 PII；新写入与全新安装不受影响。
- **修复**：新增 `manage awards-repair --awards-db PATH`（调用 `repair_legacy_notices()`，幂等并输出计数），或启动迁移；补 CLI 测试/发布说明；对现有升级演练执行一次并记录 `{'scanned','url_fixed','content_sanitized'}`。

### P1-C 窗口复用后导航白名单/新窗口策略仍捕获旧端口（P1-9 修复引入的回归残留）
- **[静态确证]** `client/electron/ipc/bidMonitorIpc.cjs:116-128` 的 `will-navigate` / `setWindowOpenHandler` 在首次创建窗口时捕获首次 `session.port`；复用路径 `:72-90` 在端口变化 `loadURL` 新端口后不更新/重建监听器。
- **影响**：引擎崩溃/重启换端口后，工作台首屏可加载，但页面内站内链接/表单导航会被 `isEngineOrigin(url, 旧端口)` 判为非引擎源并 `preventDefault`，甚至交给系统浏览器；内置工作台导航不可用，仅 SPA 内部请求不受影响。
- **修复**：用可变 `let allowedPort`/窗口级状态记录当前端口，复用前更新；或端口变化销毁重建窗口与监听器；补“重启换端口→复用→点击内链/表单”测试。

### P1-D POSIX 进程树清理在 macOS/Linux 未真正生效（P1-15 仅 Windows 闭合）
- **[静态确证]** `client/electron/services/bidMonitorSidecar.cjs:261-266` `spawnEngine` 未设 `detached:true`；`:869-899` POSIX `process.kill(-pid,'SIGTERM')` 对非进程组 leader 失败后只 `proc.kill` 直接子进程，3s 后也只杀直接进程，不能保证清理其派生的孙进程/端口。
- **影响**：v0.1.0 已发布 macOS x64/arm64；`close()`/启动失败/重启可能残留冻结引擎子进程及其采集 worker，占用端口/资源。
- **修复**：POSIX 以 `detached:true` 创建独立进程组后对 `-pid` 发 SIGTERM/升级 SIGKILL，或递归枚举子进程清理；补 POSIX 进程树测试/已知限制说明。

### P1-E safeStorage 不可用时每次重启产生 401 → reset password，可能累积登录限流并进入 429 锁定
- **[静态确证]** `bidMonitorSidecar.cjs:169-190` safeStorage 不可用时每次进程启动生成新 `volatileCredential` 且不落盘；`:576-592` 首次登录旧会话密码 401 → `provisionAccount`/`manage reset-password`；`vendor/monitor/.../security.py:129-139` 登录失败按 15 分钟窗口累计，10 次后 429；sidecar 429 分支退避并在启动 catch 杀进程（`:623-632`）。连续重启约 10 次可触发 429 锁定/启动失败；旧窗口 session 被 reset-password 清除。Windows 正常 DPAPI 可用时通常不触发，但 Linux/无安全存储/部分环境下存在。
- **修复**：无持久化凭据时直接 `create/reset` 后登录，避免先 401 烧配额；区分“凭据重建”与 403/限流；429 保留错误展示 retryAfter，不要立即杀已有引擎；补重启 N 次/429 路径测试。

---

## 4. 剩余 P2（影响完整度/体验/运维；建议排期但不应被“全关闭”表述掩盖）

### Client/端到端
| ID | 证据（file:line） | 问题 | 修复建议 |
| --- | --- | --- | --- |
| C-P2-A | `client/electron/services/tenderAttachmentService.cjs:44-58`；`client/electron/ipc/bidProjectIpc.cjs:185-195`；`BidMonitorPage.tsx:557-560,600-603,1331-1354` | 引擎 pending/failed 附件仍按扩展名归为 importable 并默认勾选；UI 未展示 `status/engineError`，点击下载逐个 409；importableCount 误导 | 分类时非 `done` 标记不可选/禁用下载；默认勾选只算 `done`；UI 展示状态/引擎错误 |
| C-P2-B | `BidMonitorPage.tsx:559,602,614,1332,1336` | React key/选中集合用 `item.url`；引擎归档项可能空/重复 url，导致重复 key/勾选串项/漏选 | 用 `item.id || item.url` 作稳定键 |
| C-P2-C | `bidMonitorSidecar.cjs:192-232` | stdout/stderr 每块 `appendFileSync` + 每块 `statSync`，采集高峰阻塞 Electron 主进程 | 异步批量写/节流，轮转检查降频 |
| C-P2-D | `bidMonitorSidecar.cjs:49,595-596,901-916` | `close()` 置不可逆 `closed=true`，后续同实例 `start()` 永久报“已关闭”；当前仅退出路径调用，但若未来引入“仅关闭监测/重启”会失效 | 将关闭语义限定退出，或提供 reset/reopen，并加测试锁定 |
| C-P2-E | `licenseService.cjs:201-208`；`release.yml:164-165,309-310`；`generate-build-attestation.cjs:112` | 新公钥替换旧公钥但 keyId 仍 `official-build-key-2026-01`；旧 build 签发的 license 因 buildId/gitSha/builtAt/keyId 全等绑定无法用于新 build，无多公钥/keyId 密钥环；旧 license 需重新签发 | 发布说明明确公告旧 license 需重签；后续引入 keyId→公钥密钥环及多版本兼容/迁移策略 |
| C-P2-F | `SubscriptionPanel.tsx:234-235` | `openOriginal` 的 `.then` 无 `.catch`（handler 多数 resolve 但异常路径仍可能 unhandled rejection） | 统一 catch/toast |
| C-P2-G | `client/src/shared/types/bidMonitor.ts:50`；`docs/INTEGRATION_PLAN.md:161` | 注释仍称 notice id 非 project key、detail 固定 410/attachments 为空，与实际 `id==key`、detail 入队、attachments 路由不符 | 同步注释/文档，补最小契约断言 |

### Monitor 引擎
| ID | 证据 | 问题 | 修复建议 |
| --- | --- | --- | --- |
| M-P2-A | `collection_ops.py:232,242,267,276-291` | webhook 在 DB 事务内启动 daemon 线程直接 POST，无 outbox/重试/送达观测；回滚可能已发、退出/网络失败丢失 | 事务提交后 outbox 发送、有限重试与记录 |
| M-P2-B | `tests/test_notice_grouping.py...`；`api.py:293` | 全量 pytest 2 warnings：Starlette httpx 弃用；`workbench-health` 线程在测试临时目录清理后 `disk_usage` FileNotFound（测试卫生，不影响生产） | 测试 teardown 停止/等待心跳线程或捕获目录不存在；依赖升级跟踪 |
| M-P2-C | `docs/WAVE03`/代码 | 贵州详情正文/附件真实外网端到端仍未在本轮动态验证（只有离线 fixture/列表演练）；仅证明主流程有历史演练 | 上线后/下版本补真实详情+附件 fixture/E2E；对源站变化保留回归 |
| M-P2-D | `awards.py:908-910` 等 | `NEED_CAPTCHA` 固定 300s、warmup 429 60s/403 300s，与文档旧口径 120s 不一致；`collection_ops.py:335` 残留死条件 `(status=='partial' and retryable)` | 统一 cooldown 口径与文档；清理死代码 |

### 平台/发布/文档/历史
| ID | 证据 | 问题 | 修复建议 |
| --- | --- | --- | --- |
| P-P2-A | `.github/scripts/publish-r2-release.mjs`、`tools/upload_atomgit_release.py` 仍在树中；`analytics/scripts/export-client-ids.mjs` 仍在 | 用户明确不做 Gitee/AtomGit/R2 镜像，但残留 R2/AtomGit 上传工具；UUID 导出脚本仍可再生成导出物（虽当前树已无导出文件且 ignore） | 删除/归档无用脚本；按需保留 R2 则文档说明用途并固定依赖；导出脚本加人工确认/文档 |
| P-P2-B | `git log -- analytics/scripts/exports/client-ids-2026-11-02.txt` → `1470928` 等 | 历史提交仍含 13,269 UUID 导出，当前树删除不等于历史清除 | 评估后用 `git filter-repo` 重写历史+强推并让 forks 重同步，或明确接受历史风险 |
| P-P2-C | `README.md:68` 等；`docs/DELIVERY-STATUS.md:6,132-143` | README 仍称“正在按任务清单关闭”，DELIVERY-STATUS 仍是 2026-12-15/e6c57c4 旧 24/24 且硬编码旧绝对路径、无历史注记；与当前 HEAD/NO-GO 闭环状态不一致 | README 更新为“v0.1.0 已发布/剩余 P1-P2 清单”；DELIVERY-STATUS 顶部标历史与相对路径；文档索引以最新审计/发布记录为准 |
| P-P2-D | `client/package.json:101`、`sign-windows.yml`（仍含 `*.msi` 校验/注释）、`docs/CODE-SIGNING-POLICY.md` 等 | MSI 已停止发布但配置/未来签名脚本仍含 MSI 字样；`sign-windows` 为未启用入口且 0 次运行 | 保留但标注“暂不发布/待修复 WiX 1252”；未来启用时统一品牌/签名目标 |
| P-P2-E | `analytics/worker/src/index.js:44,49-50`；`client/electron/services/aiService.cjs:44,2935` 等 | 已停用 model-info/plugins 公开路由/客户端常量仍残留，未来误启用可能越过 PRIVACY 默认不上报边界 | 明确启用状态/删除或集中开关/回归测试 |
| P-P2-F | `packaging/win-dist.ps1:65,93,102` vs `package.json:14` | 两条本地打包路径行为/签名状态不一致且文档分散 | 统一入口或文档明确区分；本次已将引擎构建接入 win-dist |
| P-P2-G | `star-history.yml` 历史运行失败；旧 Actions 记录 | 旧调度 workflow 失败（main 历史已存在，与本次变更无关）；历史 Action 记录保留旧 Sync 失败 | 评估是否禁用/修复 star-history；历史记录无需删除但审计说明 |

---

## 5. 发布产物核验（实查，不是推断）

### 5.1 v0.1.0 状态
- 仓库：`antcloudsman/AntsCloudsBidding`；Release id `498226391`；tag `v0.1.0`（annotated tag 对象 `7cb026cd...` 指向 `b81a716`）；`draft=false, prerelease=false`；published_at `2026-12-26T09:05:38Z`；当前 main `df2876d` 比 tag 多 `1b1a98f`、`df2876d` 两个提交（仅 release.yml 校验和修复 + docs，无业务源码/构建配置变化）。
- 资产 17 项，无 MSI：
  - `AntsClouds-0.1.0-win-x64.exe` 243,942,204B；`win-x64.zip` 327,963,531B
  - `mac-x64.dmg` 317,715,318B；`mac-x64.zip` 306,185,859B
  - `mac-arm64.dmg` 304,194,163B；`mac-arm64.zip` 292,911,914B
  - 配套 blockmap、`latest.yml`、`latest-mac.yml`、`builder-debug.yml`、3 份 SHA256SUMS
- Release notes 明确 unsigned 说明。

### 5.2 校验和/解包实测
- 三份 SHA256SUMS 重新下载：自身 SHA256 与 API digest 一致；内容为裸文件名；6 个主产物摘要与 GitHub API `digest` 全部一致。
- Windows ZIP 实测 SHA256=`07bf871c...a654` 与 API/checksum 一致；zip 492 条目、未压缩 948,793,275B；含 `resources/monitor/engine/engine.exe`（5,975,871B，engine 目录 132 条目）；含 `resources/app.asar`（314,308,888B）。
- 从 app.asar 头解析：`license-public-key.json` 为新公钥（x=`663s9cLt...`、y=`FotXwD21...`）；`build-attestation.json` 含 buildId=`github-51929345081-1-v0.1.0`、gitCommitSha=`b81a716...`、builtAt=`2026-12-26T09:42:36.444Z`、signature 非空。
- **未做**：macOS DMG/ZIP 内二进制逐字节/内容解包核验；实际安装启动；Authenticode/codesign 实查；attestation 密码学验签（无对应公钥链材料，且未读取 GitHub Secret 内容）。

### 5.3 CI 实际记录
- `Release Client` run `51929345081`（b81a716）：**success**（Create GitHub Release、Build Windows、Build macOS x64、Build macOS arm64、Publish macOS）。
- `Monitor Engine Checks`（main/PR/tag）：成功记录包括 `51921204847`、`51922276207`、`51929345102` 等；最新相关 main 运行成功。
- `Client & OpenXML PR CI`（main/PR）：`51921204919`、`51922276202`、`51929337956` 等成功（包含 client build、PyInstaller engine、.NET 10 OpenXML build）。
- 首次 v0.1.0 Release run `51925751289`（0644455）：**failure**；根因：WiX 1252 无法编码中文产品名（MSI），macOS agent-tools 可执行位 100644；已由 b81a716 修复并重跑成功。
- `Sign Windows (SignPath)`：workflow_dispatch 0 次运行；按用户决定暂缓。

---

## 6. 业务逻辑/功能模块/数据交互走通情况

| 模块/链路 | 结论 |
| --- | --- |
| 监测引擎（vendor/monitor） | 嵌入全量 pytest 实际执行：**574 passed, 2 skipped, 2 warnings, 828 subtests passed**（428.81s）。贵州/浙江中标、调度告警、采集、备份、权限等回归通过；未发现新 P0。存在 P1-B 旧库修复入口缺失、P2 告警 outbox/测试 warning/真实详情 E2E 未验证。 |
| Client Electron 壳/UI | 本机 `npm run build`（tsc --noEmit + vite）实际 exit 0（21.93s）；附件/429/凭据/窗口主链路静态闭合。存在 P1-C 导航旧端口、P1-D POSIX 进程树、P1-E safeStorage 重启限流风险；未运行 Electron GUI/打包安装包交互。 |
| 监测 ↔ Client 端到端 | 附件 list/download、sidecar Cookie/CSRF、429/401 区分、spawn/close、路径/CLI 参数静态对读基本一致；但未在真实 Electron+冻结引擎进程上动态跑完整链路，仍需 clean-machine smoke。 |
| 发布构建链 | P0 已关闭，v0.1.0 三平台产物与校验和存在且 Windows ZIP 实际含 engine；CI 全绿。P1-A 校验和人工覆盖/tag workflow 旧格式需在下一版修复；MSI 暂不发布。 |
| 数据边界/契约 | 未发现跨区 direct import；附件错误不再吞；但 pending/failed 状态 UI 与 key 使用仍 P2；真实生产升级/旧库修复未闭环（P1-B）。 |
| 许可/签名/attestation | 公钥轮换与 Windows ZIP 内 attestation 字段一致；license 旧公钥签发需重签；代码签名/公证按用户决定暂缓；未做密码学验签。 |

---

## 7. 明确未验证项（不当作通过）

1. 本轮未在干净 Windows/macOS 实机安装 v0.1.0 `win-x64.exe`、`mac-x64/arm64.dmg` 并完成启动、登录、监测引擎查询、附件下载、项目创建/导出 smoke。
2. 未下载/解包 macOS 两套产物和 Windows NSIS EXE；仅对 Windows ZIP 实际解包并确认 engine；macOS 产物仅由 CI job success/资产摘要间接确认。
3. 未运行 Electron GUI、hand 点工作台复用/导航；P1-C/P1-D/P1-E 为源码静态确证，非实机复现。
4. 未对 Release `build-attestation.json` 做密码学验签；未验证 GitHub Secret 与 tracked 公钥的实时配对（仅通过 ZIP 内 ASAR 字段一致性间接确认）。
5. 未对旧版本→v0.1.0 数据库升级路径/历史 awards 数据迁移做动态演练；`repair_legacy_notices` 未接入生产入口（P1-B）。
6. 未运行真实贵州详情/附件外网端到端；未验证 Docker/宿主机 8766 数据卷与本次 AntsCloudsBidding 发布包差异（二者是不同运行环境）。
7. 未构建/运行 analytics Worker/Dashboard；本机无 .NET SDK，OpenXML 编译由 GitHub CI 验证，但未本地复现。
8. 未彻底重写 Git 历史；旧 UUID 导出、旧镜像同步脚本/Actions 历史仍可检出。

---

## 8. 发布建议（技术总监意见）

1. **v0.1.0 状态**：作为 **unsigned 受控试用版** 可保留发布；已实际核验主产物摘要、Windows ZIP 内引擎与 attestation 字段；不要将其宣称为“完全生产就绪/签名版”。
2. **建议尽快准备 v0.1.1 热修**（不需重做全部发布链）：
   - 修 P1-C（窗口端口白名单动态更新）；
   - 修 P1-D（POSIX 进程组/detached 或递归 kill）；
   - 修 P1-E（无 safeStorage 时不先烧 401；429 保留会话/不杀引擎）；
   - 接入 P1-B `awards-repair` CLI/迁移（升级用户执行）；
   - 从含 `1b1a98f` 的 main 重新打 tag，让 CI 原生生成裸文件名 SHA256SUMS（关闭 P1-A）；
   - 同步 P2 中低成本的 UI 附件状态/key、旧文档/历史注记、残留脚本清理。
3. **正式对外推广前**：在干净 Windows 10/11 与 macOS x64/arm64 实机完成安装→启动→登录→监测引擎健康→贵州中标/查标→项目→附件→导出 smoke，并保存证据；代码签名/公证继续后补。
4. **历史 UUID 清理**：若该仓库公开且需要彻底去标识，由管理员评估 `git filter-repo` 重写历史；否则在 PDF/Release 安全说明中明确历史副本风险。

---

## 9. 本轮实测命令/结果索引

- Monitor 全量：`cd work/antsclouds-ref/vendor/monitor; E:\Project\BidMonitor-AI\.venv\Scripts\python.exe -m pytest -p no:cacheprovider --tb=short -q` → **574 passed, 2 skipped, 2 warnings, 828 subtests passed in 428.81s**。
- Client 构建：`cd work/antsclouds-ref/client; npm run build` → exit 0，vite built in 21.93s。
- Schema：`node work/antsclouds-ref/packaging/check-schema-consistency.mjs` → OK v47。
- 发布：`gh release view v0.1.0 --repo antcloudsman/AntsCloudsBidding --json ...`；三份 SHA256SUMS 下载/本地 SHA256；Windows ZIP 本地 `Get-FileHash` 与 Python zipfile/ASAR 头解析。
- Git：`git rev-parse HEAD` = `df2876d...`；`git rev-parse v0.1.0^{commit}` = `b81a716...`；工作树干净。

> 本报告所有“已修复/通过”均附证据或标记验证边界；静态确证的回归残留不作为实机复现，未验证项不作为通过。唯一权威仓库：https://github.com/antcloudsman/AntsCloudsBidding

---

## 10. v0.1.3 P2 治理关闭记录（2026-12-27，分支 `feat/v0.1.3-p2`，未 commit）

> 本节只记录 P2 治理/文档/analytics 停用项的当前处置；第 4 节表格与 §3/§5 为 2026-12-26 审计时点的历史证据。最终验证/发布信息由 lead 填写。

| ID | 状态 | 处置与证据 |
| --- | --- | --- |
| P-P2-A | **已关闭（当前树）** | 删除 `.github/scripts/publish-r2-release.mjs`、`tools/upload_atomgit_release.py`、`analytics/scripts/export-client-ids.mjs`；删除前 `git grep` 确认 workflow/业务代码无引用；历史提交未重写 |
| P-P2-B | **仍开放（lead 处置）** | 历史提交中的旧 UUID 导出物与旧镜像同步脚本/凭据残留未清除；按指令不做 `git filter-repo`/强推 |
| P-P2-C | **已关闭** | README 更新为 v0.1.2 已发布、v0.1.3 P2 修复阶段并移除占位图等过期表述；DELIVERY-STATUS 顶部加 2026-12-15/`e6c57c4` 历史声明、绝对路径改相对路径/环境变量；README 建立权威文档索引；INTEGRATION_PLAN:161 详情/附件契约同步现行 |
| P-P2-D | **已关闭** | `sign-windows.yml` 校验与注释移除 `*.msi` 并注明 MSI 暂不发布；CODE-SIGNING-POLICY/BUILD/README 同步 unsigned、无 MSI 口径 |
| P-P2-E | **已关闭** | Worker 移除公开 `/model-info`、`/plugins`、`/plugins/download` 路由（404），保留管理接口与 cron；aiService/pluginService/donationService 清理死端点配置且接口形状不变；PRIVACY 与 analytics/README 注明启用/停用状态 |
| P-P2-F | **已关闭（文档）** | BUILD §3 明确 `packaging/win-dist.ps1` 与 `npm run dist:win` 的路径、产物、unsigned、不构建 MSI、不生成校验和等边界 |
| P-P2-G | **已处置** | `star-history.yml` 暂停定时 `schedule`，仅保留 `workflow_dispatch`，注释说明历史失败与恢复条件 |
| C-P2-G（文档侧） | **文档已同步** | `id==key`、detail 入队、attachments 现行契约已写入 INTEGRATION_PLAN；客户端注释由对应代码任务处理 |

- **最终结果**：v0.1.3 已发布：tag（重写历史后）`104b4aa`；PR #4 CI `52073408890` / `52073408990` success；Release run `52075588327` success；Release https://github.com/antcloudsman/AntsCloudsBidding/releases/tag/v0.1.3 。Windows 宿主机默认 per-user 安装/启动/商机监测页/冻结引擎健康已通过（NSIS `System.dll` 崩溃已由 `app-builder-lib+26.8.1.patch` 修复）；macOS 真机验收按用户安排稍后执行（跳过本轮）。详见 `PROD-READINESS-FIXES-2026-12-26.md`「v0.1.3 最终发布与 P2 收尾」。
- **未重写 Git 历史**：旧同步脚本与旧遥测导出历史仍可检出，P-P2-B 保留开放。
