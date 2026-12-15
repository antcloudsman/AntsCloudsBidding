# 源码全量深度审查报告

> ⚠️ **本报告已由 [`CODE-REVIEW-2.md`](CODE-REVIEW-2.md) 复审（2026-12-15）**：
> 17 条确认、**L-2 撤回（误报）**、H-2 的文档引用已更正、H-1 可利用性说明修订；
> 另新增 9 条发现（高 3 / 中 3 / 低 3）。**以复审报告的判定与清单为准**。

| 项目 | 内容 |
|---|---|
| 审查对象 | 蚁创云智慧标书系统 `0.1.0`，提交 `3f278fd`（含 P0–P4 全部落地） |
| 审查范围 | `client/electron`（主进程 148 服务 + 31 IPC，我方新增 12 个模块）+ `client/src`（渲染层我方新增 6 个模块）+ 需求文档与测试结论 |
| 审查方法 | ① 我方新增/改动源码逐行通读；② 上游被改动接缝（workspace/technicalPlan/taskService/duplicateCheck）定向核对；③ 运行时数据库与 IPC 面实测取证（只读）；④ 与 `docs/TEST-REPORT.md` 的 30 例回归结论交叉验证 |
| 证据口径 | 【代码】= 源码静态证据（附 文件:行）；【实测】= 在本机打包产物/数据库上取证；【推断】= 依赖外部条件未复现 |
| 结论 | **可用但不可对外分发**：核心链路完整、测试通过 30/30，但存在 3 个高、8 个中、7 个低风险问题，其中「检查门禁换版失效」「状态机后门」「切换工作区保护不足」直接影响合规与数据完整性 |

---

## 1. 审查范围与规模

| 层 | 我方代码 | 说明 |
|---|---|---|
| 项目主档与状态机 | `bidProjectStore.cjs`（983 行） | 11 阶段、9 动作、缴费/上传守卫、检查报告与导出门禁、版本链、失效节点 |
| 工作区绑定 | `projectWorkspaceService.cjs`（122）、`workspaceSlotStore.cjs`（261，上游文件我方加 `exists/getCurrent/setCurrent`） | 项目↔槽位强绑定、切换前保存、槽位快照 |
| 订阅与收件箱 | `subscriptionStore.cjs`（303）、`subscriptionScanner.cjs`（223）、`subscriptionIpc.cjs`（86） | 规则匹配、时间水位、站内收件箱、人工审核 |
| 检查桥接 | `checkModuleBridge.cjs`（220）、`checkAutoSync.cjs`（93） | 三模块只读映射、任务完成自动同步 |
| 条款库 | `rejectionClauseStore.cjs`（236）、`clauseGapService.cjs`（114）、`clauseAutoHarvest.cjs`（103）、`rejectionClauseIpc.cjs`（104） | 解析/去重/合并、风险补全、双来源沉淀 |
| IPC/桥接面 | `bidProjectIpc.cjs`（348）、`index.cjs`（758，接线）、`preload.cjs`（530） | 311 条通道、292 条暴露 |
| 渲染层 | `BidMonitorPage`、`ProjectPipelineDialog`、`CheckDialog`、`ClauseLibraryDialog`、`TenderVersionsDialog`、`SubscriptionPanel`、`pipelineView`、`Sidebar` | 列表/向导/检查弹窗/条款库/版本链/订阅/徽标 |

**全局一致性检查（实测）**：311 条 IPC 通道无重复注册；preload 的 292 个 invoke 全部有对应 handler（0 个死调用）；19 个注册未暴露的通道集中在官方账号/充值/双层 PDF，属有意停用。

---

## 2. 结论摘要

| 级别 | 数量 | 命中主题 |
|---|---|---|
| **高** | 3 | 状态机直通后门、检查门禁不随招标版本失效、切工作区保护范围与文档不符 |
| **中** | 8 | 槽位快照漏表、删除不级联、同步归属竞态、条款库截断、N+1 查询、必查项可自削、大文件哈希、资信库明文 |
| **低** | 7 | 死逻辑、类型撒谎、去重仅比计数、Set 无界、重复轮询、扫描上限、通知键缺失静默丢弃 |

需求符合度整体良好：P0–P4 的功能承诺基本落地，**但有 2 处"文档承诺 ≠ 实现"**（检查报告换版失效、任务运行中拒绝切工作区），这类差异比缺失更危险——按文档验收会误判为已覆盖。

---

## 3. 问题清单

### 3.1 高

#### H-1 状态机与检查门禁存在直通后门（未使用但已暴露）

- **证据**【代码】：
  - `client/electron/services/bidProjectStore.cjs:541` `setStage()` 直接写 `stage`，不做任何 `from/to` 校验、不校验缴费、不校验检查门禁，还能一步跳到 `checked`/`exported`/`won`。
  - `client/electron/ipc/bidProjectIpc.cjs:21` 注册 `bidproject:set-stage`；`client/electron/preload.cjs:48` 暴露给渲染层；`client/src/shared/types/ipc.ts:807` 有类型声明。
  - 全仓搜索：渲染层**没有任何调用方**（P0 已把 UI 换成动作按钮），属遗留未清理。
- **影响**：任何渲染层代码（含被注入的第三方页面、XSS、未来插件）都能一行调用把项目置为"已导出/检查完成"，绕过缴费门禁与 `checkGate`。这是"门禁只在 UI 层生效"的典型漏洞。
- **建议**：删除 `setStage` 的 IPC 暴露与 preload 桥（store 内保留给迁移脚本）；若确需管理用途，加 `assertAdmin` 并强制走 `transition`。

#### H-2 检查结果不随招标文件版本失效（换版后门禁仍放行）

- **证据**【代码】：
  - `bidProjectStore.cjs:212-224` `bid_check_run` 无 `tender_version_id` 字段，只有 `project_id`。
  - `bidProjectStore.cjs:859-888` `recordTenderVersion()` 只写版本链并更新 `bid_project.tender_version_id`，**没有使旧检查记录失效**。
  - 全仓 `DELETE FROM bid_check_run` / `bid_check_issue` 检索结果为空——没有任何失效路径。
- **影响**：招标文件改版（v1→v2）后，v1 上通过的"暗标/废标/查重"记录继续满足 `checkGate`，用户可直接导出基于新版本的标书而误以为已复核。**这直接违背 `docs/P3-CHECK-GATE.md` 的承诺**（"招标文件换版时旧报告自动失效（类比 `bid_project_outline_stale`）"）。
- **建议**：给 `bid_check_run` 加 `tender_version_id`，`checkGate` 只认"当前版本"的记录；`recordTenderVersion` 时把旧记录标记 `stale=1`（并让 UI 显示"检查已过期，需重跑"）。

#### H-3 切工作区的保护范围与注释/文档不符，可导致运行中任务数据被清

- **证据**【代码】：
  - `client/electron/services/taskService.cjs:389-393` `assertDocumentMutationIdle()` 只拒绝两种情况：`exportOccupied` 与 `bid-document-adjustment` 任务运行中。
  - `client/electron/services/projectWorkspaceService.cjs:34-39` 切项目前正是调它，并在注释（第 11 行）声明"有后台任务在跑 → 直接拒绝切换"。
  - 招标解析、目录生成、全局事实、正文生成、查重、暗标、废标项检查**都不在该守卫内**。
  - `projectWorkspaceService.cjs:69-77` 新槽位路径会 `resetWorkspace()` → `technicalPlanStore.clearTechnicalPlan()`（`technicalPlanStore.cjs:2804-2822`，含 `DELETE FROM technical_plan_tasks` 等 8 张表）。
- **影响**：正文生成/解析运行中切到新项目，会清空任务正在写入的表（数据丢失/任务报错）；切到已有槽位则把 A 的任务状态带进 B。
- **建议**：把"文档变更类任务"统一登记（按 task group：`technical-plan`、`bid-analysis`、`duplicate-check`、`rejection-check`、`blind-check` 任一 active 即拒绝），或让 `ensureLoaded` 显式列举禁止的任务组。

### 3.2 中

#### M-1 槽位快照漏掉 `technical_plan_tasks`（任务状态串项目/丢失）

- **证据**【代码+实测】：`workspaceSlotStore.cjs:34-44` 的 `SLOT_TABLES` 共 9 张表，**不含 `technical_plan_tasks`**；本机数据库实测该表存在且被上游使用（`technicalPlanStore.cjs:1280-1321` 持久化任务状态）。`load()`（:230-245）只 `DELETE` 这 9 张表。
- **影响**：A 的"目录生成/正文生成"任务行残留，加载 B 后 `loadTechnicalPlan()` 返回 A 的任务状态；回到 A 时 A 的进度又已丢失。与 P0 修掉的"招标文件串项目"同类，只是对象是任务表。
- **建议**：把 `technical_plan_tasks` 加入快照表清单；若担心 agent 任务 id 跨环境失效，至少切换时清空该表。

#### M-2 删除项目不级联，留下 7 张子表孤儿数据

- **证据**【代码+实测】：`bidProjectStore.cjs:552-558` 只 `DELETE FROM bid_project`，随后 `recordEvent` 还给已删项目插一条事件。QA 清理时实测孤儿行：`bid_project_event` 137、`bid_project_tender_version` 15、`bid_project_export` 10、`bid_check_run` 29、`bid_check_issue` 92、`bid_project_outline_stale` 0。
- **影响**：数据库随时间膨胀；若后续按 `project_id` 复用（UUID 不会复用）虽无害，但统计/清理脚本必须额外处理；"事件表写出已删项目"本身就是逻辑倒置。
- **建议**：`remove()` 用事务删子表（+ 删槽位目录与 `tender-*.md` 快照），事件改为删除前写入或落到项目外的审计表。

#### M-3 检查自动同步的归属依赖"当前工作区"，运行中切项目会记错项目

- **证据**【代码】：`checkAutoSync.cjs:52-56` 用 `projectWorkspaceService.describe()` 取当前项目后 `syncFromModules(projectId)`；三个检查模块是**单例**（`blindCheckStore`/`rejectionCheckStore`/`duplicateCheckStore` 各一份），其结果不含项目归属。
- **影响**：与 H-3 叠加——检查任务运行中切到 B，结果会被写进 B 的门禁记录（A 的检查结果污染 B，或反之）。合规场景下这是"证据记到错误项目"。
- **建议**：任务启动时把 `projectId` 记进任务 payload/事件，完成时按该 id 归属；或在检查任务运行中禁止切换（并入 H-3 修复）。

#### M-4 条款库规模被静默截断，风险补全漏报

- **证据**【代码】：`clauseGapService.cjs:72` 请求 `rejectionClauseStore.list({ limit: 5000 })`；但 `rejectionClauseStore.cjs:218` 硬钳制 `Math.min(..., 500)` → 最多 500 条。当前库 34 条不受影响，**长大后必然漏报**，且 `libraryCount` 会与 `stats().total` 不一致（测试里 CLAUSE-01 断言二者相等，届时会失败）。
- **影响**：库 >500 条后风险补全结果不完整，且无任何提示。
- **建议**：加专用 `listAllForGap()`（分页拉全量）或把上限提到与业务匹配并对超限告警。

#### M-5 商机监测列表 N+1 查询

- **证据**【代码】：`BidMonitorPage.tsx:197-252` 单次 `loadProjects` 依次发起 4 轮、每轮 N 个 IPC：`staleNodes`、`listTenderVersions`、`listExportArtifacts`、`allowedActions`。N=18 时 72 次；列表上限 50 时 200 次。上传/流转/审核后都会重新加载。
- **影响**：项目多时列表刷新变慢、IPC 抖动；也是 UI-02（外部数据变化后列表不刷新）反向说明——刷新成本高，所以没有轮询刷新。
- **建议**：新增 `bidproject:list-summary` 一次返回 stale/version/artifact/action 聚合（SQL 用 `LEFT JOIN`/`IN` 批量），前端一次调用。

#### M-6 必查项可被项目自行削弱且无二次确认

- **证据**【代码】：`bidProjectStore.cjs:739-747` `setRequiredChecks` 接受任意子集（仅过滤未知类型）；`CheckDialog.tsx` 保存即生效，只有一条 `required-checks` 事件记录。
- **影响**：用户可在导出受阻时把必查项从 3 项减到 1 项，门禁立即放行。设计上是"可配置"，但**没有变更告警/确认**，容易被当成绕过手段。
- **建议**：减少必查项时弹确认并记录操作人与原因；或在项目详情展示"必查项已被修改（原 3 项 → 现 1 项）"。

#### M-7 导出产物哈希整文件读入内存

- **证据**【代码】：`bidProjectStore.cjs:774-782` 用 `fs.readFileSync(filePath)` 一次性读全文件算 sha256。
- **影响**：数百页带图标的标书 docx 可达数十 MB；批量导出/大文件时会短时占用大量内存（主进程，影响全局）。
- **建议**：改流式哈希（`createHash` + `createReadStream`），并给"待登记文件"加上限与超限提示。

#### M-8 资信库敏感字段仍明文（R5 未闭环）

- **证据**【代码+实测】：`credentialLibraryService.cjs` 中 `bankAccountNumber`/身份证等字段直接落 SQLite（`bank_account_number` 列），全文件无 `safeStorage`/加密；AUDIT R5 记录该风险，本轮未变。
- **影响**：PIPL 下"身份证号、银行账号"属敏感个人信息，明文存储+随数据库文件可被复制，企业客户合规审查会卡。
- **建议**：字段级加密（`safeStorage.encryptString` 或独立密钥）、备份/导出默认脱敏。

### 3.3 低

| 编号 | 问题 | 证据 | 建议 |
|---|---|---|---|
| L-1 | `allowedActions` 死逻辑：`if (action === 'start-analysis' && uploadBlocked) blockedReason = ''` 把原因**清空**而非给出 | `bidProjectStore.cjs:463` | 删除该分支；若意图是"启动解析不受缴费影响"，应显式写 `blockedReason=''` 的注释与测试 |
| L-2 | 可选链后直接 `.catch()`：`technicalPlan` 缺失时会抛 TypeError | `TenderVersionsDialog.tsx:55`、`BidMonitorPage.tsx:547` | 改 `const tp = window.yibiao?.technicalPlan; const state = tp ? await tp.loadState().catch(()=>null) : null;` |
| L-3 | `outlineTitles` 类型声明为 `string[]`，实际传 `{nodeId,title}[]`（后端 `matchOutlineNodes:69` 已兼容两种） | `ipc.ts`、`TenderVersionsDialog.tsx:69`、`BidMonitorPage.tsx:561` | 类型改为 `Array<string \| {nodeId?:string;title:string}>`，去掉 `as unknown as` |
| L-4 | 去重仅比"状态+高/中/低计数"，不比内容 | `checkModuleBridge.cjs:150-162` | 计数相同时也比对 `summary` 哈希或首条问题标题，避免吞掉"同计数不同问题" |
| L-5 | `handled` Set 无界增长（每个任务 id 永久保留） | `checkAutoSync.cjs:23`、`clauseAutoHarvest.cjs:26` | 改 LRU/上限 200 条，或按任务终态清理 |
| L-6 | 未读数两处 30s 轮询（侧边栏 + 页面）重复 | `Sidebar.tsx:71`、`BidMonitorPage.tsx:268` | 收敛到 context/单例 hook，一次轮询多处订阅 |
| L-7 | 扫描单次最多 5×100=500 条；`noticeKey` 取 `id/key/url`，缺失时**静默丢弃** | `subscriptionScanner.cjs:18,111-121`、`subscriptionStore.cjs:238-239` | 超页上限时记日志/水位告警；key 缺失时用标题+时间兜底并记一次诊断计数 |

---

## 4. 需求符合性矩阵（对照开发需求与既有文档）

| 需求/承诺 | 实现状态 | 证据 | 结论 |
|---|---|---|---|
| P0 命令式状态机，UI 不再直接改阶段 | 已实现（UI 只用动作按钮） | `ACTION_DEFS`、`transition` | ✔ 但留 H-1 后门 |
| P0 缴费未确认禁止上传招标文件 | 已实现（store 层守卫） | `assertTenderUploadAllowed:521`；QA PROJ-02 | ✔ |
| P0 项目↔工作区强绑定，禁止串项目 | 已实现 | `ensureLoaded`/`assertBound`；QA ISO-01 | ✔ 但 H-3/M-1 削弱 |
| **P0 文档："有后台任务在跑 → 拒绝切换"** | **仅覆盖 2 类任务** | `taskService.cjs:389` | ✘ 与文档不符（H-3） |
| P1 订阅匹配/收件箱/人工审核 | 已实现 | QA SUB-01 实测 | ✔ |
| P1 "只匹配标题/类型，不读正文" | 如实限制 | `matchWords:73-83` | ✔ 已声明 |
| P2 向导每步复核工作区 | 已实现 | `ProjectPipelineDialog` | ✔ |
| P3 检查报告 + 问题复核 + 导出门禁 | 已实现 | QA CHK-01~05 | ✔ |
| **P3 文档："换版时旧报告自动失效"** | **未实现** | 无 `tender_version_id`、无失效路径 | ✘ 与文档不符（H-2） |
| P3.1 三模块结果只读映射 | 已实现 | QA SYNC-01/真实数据 | ✔ |
| P3.2 任务完成自动同步 | 已实现 | QA SYNC-02/DUP-01 | ✔ 但 M-3 归属风险 |
| P4 版本链 + 影响分析 | 已实现 | QA VER-01 | ✔ |
| P4 多项目隔离 | 已实现（数据层） | QA ISO-01 | ✔ 但 M-1 任务表未隔离 |
| 条款库/风险补全 | 已实现 | QA CLAUSE-01、UNIT-01~06 | ✔ 但 M-4 规模上限 |
| AUDIT R1 代码签名 | 未做 | — | ✘ 既定遗留（需证书） |
| AUDIT R2 导出需原生另存为 | 未变 | `exportService` | ✘ 既定遗留 |
| AUDIT R5 资信库加密 | 未做 | `credentialLibraryService.cjs` | ✘（M-8） |

---

## 5. 与功能测试结论的交叉验证

`docs/TEST-REPORT.md` 30/30 通过，但**测试通过 ≠ 需求已闭环**。本轮审查发现的问题中有 3 个是测试覆盖不到或会"假通过"的：

1. H-2（检查不随版本失效）：QA 的 `VER-01` 只验证了"换版后影响分析正确"，没有验证"换版后门禁应变红"。若补一条断言 `gate.ok === false`，当前实现会失败。
2. H-3（切工作区保护）：QA 的 `ISO-01` 在**无运行中任务**时验证切换，因此看不到该缺陷。需新增"正文/查重任务运行中切换应被拒绝"的用例。
3. M-1（任务表未快照）：QA 的 `ISO-01` 断言的是"招标文件数"，未断言"任务状态"。需加"切回后任务状态为空/独立"的断言。

建议把上述三条补进 `docs/qa/qa-suite.mjs`，作为回归的"门禁健壮性"专项。

---

## 6. 架构与代码质量观察

**做得好的地方**

1. **分层清晰**：业务规则集中在 store（`assertTenderUploadAllowed`、`checkGate` 在 store 层而非 UI），IPC 只做转发，避免了"规则散落"。
2. **参数化 SQL 全面**：所有我方查询均用绑定参数；唯一动态拼接是槽位恢复的列名（来源为本地快照 JSON，风险低）。
3. **边界设计**：检查桥接只读三模块、逐模块 try/catch、失败降级为可读原因；订阅扫描"失败只记在订阅上"；CLI/DB 写入均有事务。
4. **可观测性**：`recordEvent` 覆盖创建/缴费/流转/上传/检查/导出/跳过门禁，导出产物带 sha256 与版本绑定——审计线索完整。
5. **测试资产入库**：30 例脚本 + 原始结果随仓库提交，可复跑（`docs/qa/README.md`）。

**结构性问题**

1. **"文档承诺 vs 实现"缺少校验**：本轮两处不符（H-2/H-3）都写在文档里但没实现，建议把关键承诺转成自动化断言（见 §5）。
2. **单例模块 + 项目维度数据混用**：三个检查模块与 `technical_plan_*` 是全局单例，而产品是"多项目"；目前的隔离靠"切项目时快照/清理"，任何漏项都会变成串项目。建议长期把 `project_id` 作为这些表的显式分区键（代价是与上游 rebase 冲突，需评估）。
3. **主进程承担重活**：哈希/文件复制/快照打包都在主进程同步执行，大文件会卡 UI（M-7 是典型）。
4. **API 面偏大**：311 条通道、19 条不可达、1 条明确该删的后门（H-1）。建议每季度做一次"未调用通道"清理。

---

## 7. 未覆盖与无法验证

- **AI 任务内部逻辑**（解析/目录/正文/检查提示词、Agent 交互）只做接缝审查，未逐条审 prompt 质量与失败重试策略。
- **上游 14 万行中的非我方模块**（导出、模板、知识库、可研、双层 PDF、官方账号）未逐行审查；本报告只核对了与 P0–P4 有交界的部分。
- **并发/崩溃恢复**：H-3 的"切项目清表"是静态推断，未构造"任务运行中切换"的真实崩溃场景验证。
- **多选题**：`workspaceSlotStore` 恢复失败（磁盘满/权限）时的回滚完整性未实测。
- **macOS/Linux** 路径与 `safeStorage` 行为未验证。

---

## 8. 建议修复顺序

| 顺序 | 事项 | 理由 |
|---|---|---|
| 1 | **H-2 检查结果版本绑定与失效** | 合规核心；改动集中在 store + 迁移 + 一条 UI 提示，风险可控 |
| 2 | **H-1 删除 `setStage` 暴露** | 一行清理，立即消除门禁后门 |
| 3 | **H-3 统一"文档变更类任务"守卫** | 数据完整性；建议按 task group 判定 |
| 4 | M-1 `technical_plan_tasks` 入库快照 + M-2 级联删除 | 一并修，避免用户数据/任务状态错乱 |
| 5 | M-3 同步归属（任务 payload 带 projectId） | 与 H-3 同批 |
| 6 | M-4 条款库全量读取、M-5 列表聚合接口 | 体验与可扩展性 |
| 7 | M-6 必查项变更确认、M-7 流式哈希 | 合规与稳定性 |
| 8 | M-8 资信库字段级加密 | 法规要求，需要密钥管理方案，单独排期 |
| 9 | L-1~L-7 | 随手清理，建议随下一次发版 |

---

## 9. 本轮审查的可复现证据

- 检查记录无版本绑定：`client/electron/services/bidProjectStore.cjs:212-224`、`:859-888`。
- 后门：`client/electron/services/bidProjectStore.cjs:541-550`、`client/electron/ipc/bidProjectIpc.cjs:21-24`、`client/electron/preload.cjs:48`。
- 守卫范围：`client/electron/services/taskService.cjs:389-393`、`client/electron/services/projectWorkspaceService.cjs:34-39,69-77`。
- 槽位表清单：`client/electron/services/workspaceSlotStore.cjs:34-44`；本机 DB 实测 `technical_plan_tasks` 存在但不在清单内。
- 孤儿数据：本轮 QA 清理脚本实测删除 137/15/10/29/92 行（事件/版本/产物/检查记录/问题）。
- 截断：`client/electron/services/clauseGapService.cjs:72` vs `client/electron/services/rejectionClauseStore.cjs:218`。
- N+1：`client/src/features/bidmonitor/pages/BidMonitorPage.tsx:197-252`。
- 明文：`client/electron/services/credentialLibraryService.cjs`（`bank_account_number` 直存，无 `safeStorage`）。
