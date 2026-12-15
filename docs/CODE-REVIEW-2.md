# 源码审查结论复审报告（基于当前源码）

| 项目 | 内容 |
|---|---|
| 复审时间 | 2026-12-15 |
| 复审对象 | 对 [`CODE-REVIEW.md`](CODE-REVIEW.md) 中 18 条结论 + 更正/新增，基于当前提交（`b45e005`，业务源码与审查时一致的 `3f278fd`） |
| 复审方法 | ① 逐条回到源码核对（行号、代码语义）；② 关键行为在 Electron 运行时用**内存 SQLite** 实测复现；③ 复核 JS 语义（可选链/路径解析）；④ 检查上次未覆盖的相邻入口（存档页、收件箱、扫描器、IPC 原始入参） |
| 总体结论 | **17 条确认、1 条撤回（L-2 误报）、新增 9 条（高 3 / 中 3 / 低 3）**；修订后共 **高 6 / 中 11 / 低 9**。上次报告对 H-1 的可利用性估计偏高、对 H-2 的文档引用不准确，本报告已更正 |
| 复现脚本 | [`docs/qa/review-verify.cjs`](qa/review-verify.cjs)（内存 DB 验证检查问题累积、级联删除、必查项可削、路径解析） |

> 说明：本次复审**没有修改任何业务源码**，仅对结论做核对与修正。

---

## 一、原结论复审判定总览

| 编号 | 原级别 | 复审判定 | 修订说明 |
|---|---|---|---|
| H-1 | 高 | **确认（修订可利用性）** | 后门与暴露路径无误；但主窗口 `contextIsolation:true / nodeIntegration:false`，且挂主 preload 的 3 个窗口（主窗口、Token 统计、Agent 监视器）都是本地页面；**利用前提是渲染层被攻破或未来新增调用方**，不是远端攻击面 |
| H-2 | 高 | **确认（更正文档引用）** | 代码事实无误；但 `docs/P3-CHECK-GATE.md` **并未写过**"换版失效"承诺（仅早期交接计划提过），应表述为"计划未实现/验收会漏"，而非"违背 P3 文档" |
| H-3 | 高 | **确认** | 守卫只覆盖导出与 `bid-document-adjustment`；`P0-STATE-MACHINE.md:81` 确有"有后台任务运行时拒绝切换"的承诺 |
| M-1 | 中 | **确认** | `SLOT_TABLES` 9 张表无 `technical_plan_tasks`；`loadTechnicalPlan` 会读它（`technicalPlanStore.cjs:1262-1321`），切项目会串任务状态 |
| M-2 | 中 | **确认（补充实测）** | 内存复现：`remove()` 后残留 `event=11 / checkRun=6 / checkIssue=3`；另槽位/存档目录与 `tender-*.md` 快照也不清理 |
| M-3 | 中 | **确认（条件性）** | 需与 H-3 同时成立（任务运行中允许切项目）；`checkAutoSync.cjs:48/63` 取当前工作区归属无误 |
| M-4 | 中 | **确认** | `clauseGapService.cjs:72` 请求 5000，`rejectionClauseStore.cjs:218` 硬上限 500，超限静默截断 |
| M-5 | 中 | **确认** | `BidMonitorPage.tsx:197-252` 四轮 4×N IPC，列表上限 50 → 最多 200 次/刷新 |
| M-6 | 中 | **确认** | 内存复现：`setRequiredChecks(['blind'])` 后门禁 `required=['blind']`；前端仅校验"至少一项"，无确认/告警 |
| M-7 | 中 | **确认（并新增 N-6）** | `readFileSync` 整文件哈希属实；另发现 `payload.fileHash` 可被调用方信任（见 N-6） |
| M-8 | 中 | **确认** | 资信库 `bank_account_number` 等明文入库；全仓 `safeStorage` 仅用于侧车账号与打赏标记 |
| L-1 | 低 | **确认** | `allowedActions` 中 `uploadBlocked` 会把 `blockedReason` 置空（`:463`），实际影响有限但语义错误 |
| L-2 | 低 | **撤回（误报）** | Node 实测：`a?.b?.loadState().catch(...)` 在 `b` 缺失时整条可选链短路为 `undefined`，**不抛错**；仅当 `b` 存在但 `loadState` 不是函数时才会抛，本应用不成立 |
| L-3 | 低 | **确认** | `ipc.ts:846` 仍声明 `string[]`，后端 `matchOutlineNodes:69` 已兼容对象入参 |
| L-4 | 低 | **确认** | `isDuplicate` 只比 status 与高/中/低计数；另 `recordCheckRun` 对未知 severity 只计入 total 不计入桶，加剧该风险 |
| L-5 | 低 | **确认** | `checkAutoSync.cjs:31/61`、`clauseAutoHarvest.cjs:49/71` 的 `handled` Set 无清理 |
| L-6 | 低 | **确认** | `Sidebar.tsx:71` 与 `BidMonitorPage.tsx:268` 同时 30s 轮询 `inbox.unreadCount` |
| L-7 | 低 | **确认（与 N-4 合并描述）** | 单次扫描上限 5×100=500 条、`noticeKey` 缺失时 `insertInbox` 返回 false 静默丢弃 |

---

## 二、高危结论核对明细

### H-1 状态机直通后门（确认，修订可利用性）

```js
// client/electron/services/bidProjectStore.cjs:541
function setStage(projectId, stage, note) {
  if (!STAGES.includes(stage)) throw new Error(`未知阶段：${stage}`);
  ...
  db.prepare('UPDATE bid_project SET stage = ?, note = ?, updated_at = ? WHERE project_id = ?')
```
- 暴露链：`bidProjectIpc.cjs:21`（`bidproject:set-stage`）→ `preload.cjs:48` → `ipc.ts:807`。渲染层**无调用方**（全仓搜 `setStage(` 仅 IPC 与 store 自身）。
- 安全前提核对：`main.cjs:343-345` / `:417-419` / `:464-466` 均为 `contextIsolation:true, nodeIntegration:false, sandbox:false`；挂主 preload 的窗口（主界面、Token 统计、Pi Agent 监视器）都加载本地页面；引擎工作台与登录窗口**没有**复用主 preload（`bidMonitorIpc.cjs:58` 注释确认）。
- **结论**：问题成立；但"任何渲染层代码"指的是被攻破/被注入/未来新增的渲染层逻辑，不是普通用户或远端页面可直接利用。定位为门禁完整性的高危设计缺口仍合理，建议按原计划删除该通道。

### H-2 检查结果不随招标版本失效（确认，更正文档引用）

- 复审确认：`bid_check_run` 实际列（DB `PRAGMA`）：`run_id, project_id, check_type, status, issue_total, issue_high, issue_medium, issue_low, summary_json, note, created_at`，**无版本字段**。
- `checkModuleBridge.cjs:171-176` 调 `recordCheckRun` 未带版本；`recordTenderVersion`（`bidProjectStore.cjs:859-888`）只写版本链并把阶段重置回 `tender_uploaded`，不触碰检查记录。
- 全仓无 `DELETE FROM bid_check_run`；唯一的版本相关失效是 `bid_project_outline_stale`（章节失效），与检查无关。
- **更正**：已提交文档 `docs/P3-CHECK-GATE.md` 的"本轮未做"清单里**没有**出现该承诺；此前的"换版旧报告失效"仅见于早期阶段计划/交接摘要。因此应说"**计划中的能力尚未实现，且当前验收口径没有覆盖它**"，而不是"违背 P3 文档"。
- **与新发现 N-2 的关系**：即使重跑检查全部通过，旧问题的阻塞也不会解除（见 N-2），因此 H-2 的实际后果比"旧记录满足门禁"更宽。

### H-3 切工作区保护范围与承诺不符（确认）

```js
// taskService.cjs:389-393
function assertDocumentMutationIdle() {
  if (exportOccupied || isActiveTaskStatus(activeTasks.get('bid-document-adjustment')?.status)) {
    throw new Error('投标文件正在调整或导出，请完成后再操作');
  }
}
```
- `projectWorkspaceService.ensureLoaded`（`:36-39`）只调用该函数；`workspaceSlotIpc.cjs:9-13` 的 `assertIdle` 同样只调它。
- 现存 5 个任务组：`technical-plan`、`duplicate-check`、`blind-check`、`rejection-check`、`feasibility-report`——均不在守卫内。
- `P0-STATE-MACHINE.md:81` 承诺"有后台任务运行时拒绝切换"，`:137` 也自认"依赖 assertDocumentMutationIdle，未做并发压力测试"。
- **后果链**：切到新槽位走 `resetWorkspace()` → `clearTechnicalPlan()`（`technicalPlanStore.cjs:2810-2817` 删除 8 张表）；切到已有槽位走 `workspaceSlotStore.load()`（删除 9 张表）；正在运行的正文/解析/查重任务下一次 checkpoint 会把结果写进**新项目**的表。确认成立，级别维持高。
- 顺带确认：`workspaceSlotIpc.cjs` 顶部注释也声称"避免在解析/生成任务进行中被覆盖"，实际同样达不到。

---

## 三、中危结论核对要点

- **M-1**：`workspaceSlotStore.cjs:34-44`（9 张表）、`:152-162`（snapshotTables 只遍历这 9 张）、`:230-245`（load 只 DELETE 这 9 张）；`technical_plan_tasks` 在本机 DB 存在（当前 0 行），`technicalPlanStore.cjs:2220/2311/2372/2375/2400` 分别保存 `outline-generation`、`content-generation`、`global-facts-generation`、`bid-document-adjustment` 任务。切换后 `loadTechnicalPlan()` 会把 A 的 `contentGenerationTask.success` 读成 B 的状态。确认。
- **M-2**：`bidProjectStore.cjs:552-558` 只删 `bid_project` 且**删完后**写事件；内存复现见附节。另 `writeTenderSnapshot`（`:283-298`）在 userData/bid-projects 下写 `tender-*.md`，`remove()` 不清理；项目槽位目录也不清理。确认。
- **M-3**：`checkAutoSync.cjs:48` 取 `projectWorkspaceService.describe()`，`:63` 调 `syncFromModules(current.projectId)`；三检查 store 单例（`index.cjs:363/385/386`）。归属风险以 H-3 成立为前提；确认（条件性）。
- **M-4**：`clauseGapService.cjs:72` 与 `rejectionClauseStore.cjs:218` 数值确认；`list()` 返回的 `total` 是全量，而 `items` 被截到 500，库超过 500 条后 `libraryCount` 会与 `stats().total` 不一致（QA 的 CLAUSE-01 断言届时会失败）。
- **M-5**：四段 `Promise.all` 分别在 `BidMonitorPage.tsx:205-212`、`217-224`、`229-236`、`241-248`；`list({ limit: 50 })` 在 `:200`。确认。
- **M-6**：store `bidProjectStore.cjs:739-747` 只过滤未知类型、无最小集合约束；内存复现 `required=['blind']`；`CheckDialog.tsx:134-146` 仅挡空列表。确认。
- **M-7**：`bidProjectStore.cjs:772-776`；补充：`fileHash/fileBytes` 来自 `payload`（见 N-6）。
- **M-8**：`credentialLibraryService.cjs:104/363` 直接映射 `bank_account_number`；全仓 `safeStorage` 出现在 `bidMonitorSidecar.cjs`、`donationService.cjs`，与资信库无关。确认为上游遗留（AUDIT R5），非我方新增，但真实存在。

---

## 四、低危结论核对

| 编号 | 核对结果 | 证据 |
|---|---|---|
| L-1 | 确认 | `bidProjectStore.cjs:452-463` 行为如述；注意其仅在 `uploadBlocked` 且动作是 `start-analysis` 时清空原因，当前阶段 `tender_uploaded` 通常已有版本，实际影响小 |
| **L-2** | **撤回** | `TenderVersionsDialog.tsx:55` / `BidMonitorPage.tsx:547` 写法为 `a?.b?.loadState().catch(...)`；Node 实测 `a={}` 时结果为 `undefined` 不抛错（可选链短路覆盖后续 `.catch`）。仅"`b` 存在但方法缺失"才会抛，不构成本项目缺陷 |
| L-3 | 确认 | `ipc.ts:846` 类型 `string[]`；`tenderImpactService.cjs:69-73` 注释+实现兼容对象；两处 UI 传 `{nodeId,title}[]` |
| L-4 | 确认 | `checkModuleBridge.cjs:150-162` 只比 counts/status；`bidProjectStore.cjs:600-604` 未知 severity 计入 total 不计入三档 |
| L-5 | 确认 | `checkAutoSync.cjs:31,61`、`clauseAutoHarvest.cjs:49,71` |
| L-6 | 确认 | `Sidebar.tsx:71`（全页面）、`BidMonitorPage.tsx:268`（页面挂载期间），同页时两份 30s 轮询 |
| L-7 | 确认 | `subscriptionScanner.cjs:16-18,107-123`；`subscriptionStore.cjs:238-240` 键缺失返回 false；细节并入 N-4 |

---

## 五、复审新增发现

> 级别按"对产品门禁/数据完整性/合规的影响"评定；利用前提与 H-1 相同（需要渲染层或未来新调用方）的情形会标注。

### N-1【高】工作区槽位标识路径穿越：`slotId='..'` 可删除/替换整个 userData

- **证据**【代码 + Node 解析验证】：
  - `workspaceSlotStore.cjs:54-60`：`safeSlotId` 正则为 `^[A-Za-z0-9._-]{1,64}$`，**`'..'` 与 `'.'` 均通过**；
  - `:95-96`：`slotDir(id) = path.join(rootDir, id)`，`rootDir = userData/workspace-slots` → `slotDir('..') = userData`；
  - `:283-287`：`remove()` 直接 `fs.rmSync(slotDir(id), { recursive: true, force: true })`；
  - `:165-198`：`save()` 先 `fs.rmSync(target)` 再 `renameSync(staging, target)`，`target=userData` 同样会先清空；
  - 暴露面：`workspaceSlotIpc.cjs:17-29`、`preload.cjs:473-478`（`workspaceSlots.save/load/remove` 渲染层可直接调）；
  - Node 验证：`path.join('.../App/workspace-slots', '..')` → `.../App`。
- **影响**：任何渲染层调用 `workspaceSlots.remove('..')` 都会递归删除 `%APPDATA%/<产品>/`（含 `workspace/yibiao.sqlite`、`bidmonitor` 引擎数据、配置、日志）；`save('..')` 会先删后写。属数据安全级缺陷，且修复成本极低。
- **建议**：`safeSlotId` 拒绝 `.`/`..`（并只允许 `[A-Za-z0-9_-]`）；`slotDir` 增加 `path.resolve` 后 `startsWith(rootDir + path.sep)` 断言；`remove/save` 前同样断言。

### N-2【高】检查问题只增不减：重跑通过仍被旧高风险阻塞，问题计数无限累积

- **证据**【代码 + 内存实测】：
  - `bidProjectStore.cjs:612-625` 每次 `recordCheckRun` 把 issue 以 `resolution='open'` 插入；
  - `:722-727` `checkGate` 取的是**全项目所有 open** 的高风险 / 中低风险，**不按最新一次 run 过滤**；全仓只有 `resolveCheckIssue` 会改 resolution，重跑检查不会关闭旧 issue；
  - 内存实测（`docs/qa/review-verify.cjs`）：
    ```
    run1 后门禁: {"ok":false,"blocking":1,"pendingMedium":0}
    重跑通过后门禁: {"ok":false,"blocking":["旧问题"],"runs":3}
    重复检查两次后 pendingMedium: 2
    ```
- **影响**：用户修复问题后重跑暗标/查重，门禁仍被历史问题卡住，必须手工逐条"已修复/可接受"；多次重跑会让问题列表与 `pendingMedium` 不断膨胀；与 `isDuplicate` 只比计数叠加还可能产生"重复记录"。这使"重跑检查即可通过"的核心工作流失效。
- **建议**：门禁按"每类最新一次 run"的 issue 计算（或在新 run 写入时自动把同类型旧 open issue 置为 superseded）；`pendingMedium` 同样按最新 run 统计。

### N-3【高】"项目存档"载入绕过工作区绑定且不保存当前状态（跨项目覆盖）

- **证据**【代码】：
  - `ProjectArchivePage.tsx:108-120` 载入时直接 `bridge.load(slot.slotId)`；
  - `workspaceSlotIpc.cjs:25-28` 只 `assertIdle()` 后 `workspaceSlotStore.load(slotId)`，**不保存当前工作区、不更新 `current.json`、不校验项目绑定**；
  - `workspaceSlotStore.load`（`:219-281`）只替换 9 张表与文件目录，不写 current；
  - `projectWorkspaceService.ensureLoaded`（`:43-48`）在 `current.slotId === project.workspaceSlotId` 时**直接 return**，不会重新加载项目槽位；
  - `workspaceSlotStore.list()`（`:201-216`）列出所有含 manifest 的目录，包含项目绑定的 `proj-*` 槽位（存档页也能看到并删除它们）。
- **影响**：载入存档后，实时工作区变成存档内容，但系统仍认为它属于当前项目；此前未保存到槽位的改动直接丢失；下一次对当前项目调用 `ensureLoaded` 会因"已绑定"而跳过恢复；切换项目时会把存档内容保存进当前项目的槽位——数据串项目。存档页也可删除项目正在使用的槽位。
- **建议**：存档载入/删除必须走 `projectWorkspaceService`（保存当前→校验绑定→更新 current 或解绑）；或在有项目绑定时禁止直接 load；项目槽位与普通存档槽位在列表与操作上分开。

### N-4【中】`includeHistory` 回填实际无效 + 单次扫描 500 条静默截断

- **证据**【代码】：`subscriptionScanner.cjs:163-166` 无论订阅是否 `includeHistory`，`dateFrom` 恒为"当前时间 − 6 小时"；`:129` 的 `since = includeHistory ? 0 : createdStamp` 只是不过滤发布时间，**查询窗口本身仍只有近 6 小时**；`MAX_PAGES=5`、`PAGE_SIZE=100`（`:17-18`）超过 500 条的部分被静默丢弃且不记日志。UI 文案（`SubscriptionPanel.tsx:368-369`）写的是"回填历史公告"。
- **影响**：用户勾选"回填历史公告"后仍只能拿到近 6 小时内的公告，与文案不符；公告密集日超过 500 条时可能漏推且无提示。
- **建议**：`includeHistory` 为真时查询起始时间取更早窗口（或按订阅最早时间/不分时间）；对达到分页上限的情况记录告警；循环拉取直到不足一页或达到真实上限。

### N-5【中】收件箱"舍弃原因"校验后被丢弃，没有落库或事件

- **证据**【代码】：`subscriptionIpc.cjs:76-82` 读取 `reason` 并校验非空，随后只调 `subscriptionStore.updateInboxStatus(itemId, 'ignored')`（`subscriptionStore.cjs:295-300`），签名里没有 reason；`bid_inbox` 列中无原因字段，也没有项目事件可查（收件箱未链接项目前无事件表）。
- **影响**：强制填写的舍弃原因永久丢失，无法审计"为什么舍弃"；与 `approveToProject` 会保留 `reviewNote` 的行为不一致。
- **建议**：给 `bid_inbox` 增加 `discard_reason`（或独立事件表），`updateInboxStatus` 支持原因参数并落库。

### N-6【中】导出产物的 `fileHash/fileBytes` 可由调用方伪造

- **证据**【代码】：`bidProjectStore.cjs:772-776` 优先采用 `payload.fileHash`、`payload.fileBytes`，只有为空时才自己计算；`bidProjectIpc.cjs:51-55` 把渲染层 `payload` 原样传入；TS 类型（`ipc.ts:827`）虽未列 `fileHash`，但预加载 IPC 不做运行时校验，JS 可直接带该字段。
- **影响**：审计用的产物哈希可以与真实文件不一致（可伪造/错配）；"导出留痕"的可信度被削弱。当前 UI 调用不传该字段，因此是潜在缺陷。
- **建议**：主进程始终从 `filePath` 计算哈希（改流式，顺带解决 M-7），忽略或拒绝调用方传入的 `fileHash/fileBytes`；校验字节数与 stat 一致。

### N-7【低】风险补全默认阈值下当前库没有结果

- **证据**：`ClauseLibraryDialog.tsx:35` 默认 `minSourceCount='2'`、`:66` 传 `Number(minSourceCount) || 2`；本机条款库当前 34 条，`stats().repeated = 0`（全部 `sourceCount=1`）。QA 的 CLAUSE-01 也只有在显式传 `minSourceCount:1` 时才得到结果。
- **影响**：用户打开"条款库→风险补全"直接点"开始比对"，默认得到"条款库里还没有出现 ≥2 次的条款"的空态；功能看起来"没效果"。
- **建议**：默认改为 1，或在 `repeated === 0` 时自动提示并把阈值降到 1。

### N-8【低】向导轮询内自动推进 `mark-checked`（副作用 + 每轮 IPC 异常）

- **证据**：`ProjectPipelineDialog.tsx:67-87` 的 `refreshGate` 在 `status.ok` 时调用 `transition('mark-checked')`，`:162-166` 每 2.5 秒轮询一次；阶段已为 `checked` 后每次调用都会被状态机拒绝并被 `.catch(()=>undefined)` 吞掉。
- **影响**：阶段推进无用户确认；"检查完成"事件由轮询产生；每轮产生一次必然失败的 IPC。虽与设计意图"阶段与真实检查结果一致"相符，但实现方式粗糙。
- **建议**：只在门禁从 false→true 的跳变时触发一次，或在后端 `recordCheckRun`/`resolveCheckIssue` 成功后自动推进。

### N-9【低】商机监测页项目列表不随外部变化刷新（QA 已观察到）

- **证据**：`BidMonitorPage.tsx` 无 `focus`/`visibilitychange` 监听，`loadProjects` 只在挂载与自身动作后调用；QA 用例 UI-02 首轮失败即因此（切"设置"再切回才重新挂载）。结合 M-5 的 4×N 查询成本，不宜直接轮询。
- **建议**：提供显式"刷新"按钮，或在窗口获得焦点时轻量刷新（配合 M-5 的聚合接口）。

---

## 六、修订后的风险清单与建议顺序

| 级别 | 原确认 | 新增 | 合计 |
|---|---|---|---|
| 高 | H-1、H-2、H-3 | N-1、N-2、N-3 | **6** |
| 中 | M-1…M-8 | N-4、N-5、N-6 | **11** |
| 低 | L-1、L-3、L-4、L-5、L-6、L-7 | N-7、N-8、N-9 | **9** |
| 撤回 | L-2 | — | 1 |

**建议修复顺序（复审修订）**：

1. **N-1**：槽位 ID 校验（几行代码，阻止删除 userData 的灾难性路径）
2. **H-1**：删除 `setStage` 暴露（一行清理）
3. **H-2 + N-2**：检查记录加版本绑定 + 门禁问题按最新 run 计算（一起改，否则"重跑通过"不生效）
4. **H-3 + N-3**：统一任务守卫范围；存档载入/删除必须走项目绑定流程
5. **M-1 + M-2**：把 `technical_plan_tasks` 纳入槽位快照、`remove()` 级联清理（含槽位目录与招标快照文件）
6. **M-3**（随 3/4 修复）、**M-4、M-5、M-6、M-7 + N-6**
7. **N-4、N-5**：回填窗口/分页上限；舍弃原因落库
8. **M-8**：资信库字段级加密（需密钥方案，单独排期）
9. 其余低风险与 N-7/N-8/N-9 随发版清理

---

## 七、对测试与文档结论的修正

1. **测试**：QA 的 30/30 通过结论不变，但"覆盖范围"应排除本次新增的 N-1（存档/槽位 IPC）、N-2（重跑检查后的门禁）、N-3（存档页载入）、N-4（回填）、N-5（舍弃原因）——这些均未被已有用例覆盖。建议补的断言在上一版报告 §5 基础上再增加：
   - `workspaceSlots.remove('..')` 应被拒绝（不实际执行删除，只断言校验）；
   - 重跑通过后 `gate.ok === true`（当前会失败，修 N-2 后通过）；
   - `includeHistory=true` 时查询窗口是否真的覆盖历史（需引擎侧桩数据或日期参数断言）。
2. **文档**：`CODE-REVIEW.md` 中两处不准确表述（H-2 引用了并未写过该承诺的文档、L-2 误报）以本报告为准；`CODE-REVIEW.md` 已加指向本复审的说明。

---

## 八、复审方法、证据与局限

- 结论依据全部来自**当前源码**（未改业务代码），关键行号已复核；`b45e005` 与 `3f278fd` 之间 `client/electron`、`client/src` 无差异（`git diff` 为空）。
- 内存实测通过 `ELECTRON_RUN_AS_NODE=1` 运行 `docs/qa/review-verify.cjs`，使用 `better-sqlite3(':memory:')` 与真实 `createBidProjectStore`，输出见 N-2/M-2/M-6 与脚本。
- 路径解析与可选链语义用 Node 直接验证。
- **局限**：未实际执行 `workspaceSlotStore.remove('..')`（破坏性操作，仅以路径解析与代码路径证明）；未对 N-3 做真实"载入存档→切项目"的端到端复现（会改用户数据）；N-4 依赖阅读代码与 UI 文案（未构造 >500 条公告的引擎样本）；上游非我方模块仍只做接缝审查。
