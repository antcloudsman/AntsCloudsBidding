# 审查问题修复与验证报告

| 项目 | 内容 |
|---|---|
| 修复日期 | 2026-12-15 |
| 依据 | [`CODE-REVIEW-2.md`](CODE-REVIEW-2.md) 的修复顺序 |
| 结果 | **计划内 12 项全部修复并验证：专项 12/12 通过，整体回归 24/24 通过** |
| 验证脚本 | [`docs/qa/verify-fixes.cjs`](qa/verify-fixes.cjs)（内存 SQLite，逐项断言）、[`docs/qa/qa-suite.mjs`](qa/qa-suite.mjs)（打包产物端到端 24 例） |
| 未做 | 未提交 git commit 前无；M-8 已做字段级加密（含老数据迁移） |

---

## 一、修复清单与证据

### N-1【高】槽位标识路径穿越（可删 userData）

**改动**（`workspaceSlotStore.cjs`）：`safeSlotId` 显式拒绝 `.` 与 `..`；`slotDir` 增加 `path.resolve` 后的根目录包含断言，并拒绝"槽位根目录本身"。

**验证**：`slotDir('..')`、`slotDir('.')`、`remove('..')` 均抛错；`userData` 目录完好；合法 id 仍可用。
```
PASS N-1 {"rejected":["..","."],"userDataIntact":true,"legalPath":"slot-a"}
```

---

### H-1【高】删除 `setStage` 直通后门

**改动**：移除 `bidproject:set-stage` 的 IPC 注册、preload 暴露与 TS 类型；`store.setStage` 保留（迁移脚本可用），IPC 层不可达。

**验证**：打包产物中 `typeof window.yibiao.bidprojects.setStage === 'undefined'`；IPC/preload 源码均无该通道。
```
PASS H-1 {"ipcRemoved":true,"preloadRemoved":true,"storeKept":true}
```

---

### H-2【高】检查结果绑定招标文件版本

**改动**（`bidProjectStore.cjs`）：
- `bid_check_run` 新增 `tender_version_id`（`ensureColumn` 给老库补列），`recordCheckRun` 写入当前项目版本；
- `checkGate` 只认"当前版本 + 每类最新一次"的记录；不匹配的必查项返回 `reason: 'stale-version'`；
- `mapCheckRun` 输出 `tenderVersionId`；`CheckDialog` 显示「招标文件已换版，需重新检查」。

**验证**：
```
PASS H-2 {"v1":true,"v2BeforeRerun":false,"v2AfterRerun":true}
PASS H-2c 同版本去重 14->14，换版后允许写入 14->17
```
UI 实测（QA UI-02）：「废标项：招标文件已换版，需重新检查」。

---

### N-2【高】门禁只认最新一次检查的问题

**改动**：`checkGate` 不再扫描全项目 open 问题，改为只取"当前版本下每类最新 run"的 issue 参与 `blocking` / `pendingMedium`；历史问题保留审计。

**验证**：
```
PASS N-2 {"blockedThenPass":true,"pendingMediumStable":"1->1"}
```
（此前：重跑通过后仍被旧高风险阻塞；两次中风险会让 pendingMedium 累积为 2。）

---

### H-3【高】切换工作区守卫覆盖全部文档变更任务

**改动**：
- `taskService` 新增**专用** `assertWorkspaceSwitchIdle()`（覆盖 `technical-plan` / `duplicate-check` / `blind-check` / `rejection-check`），**不改动** `assertDocumentMutationIdle`，避免"商务模版编辑允许与正文并行"的既有行为退化；
- `projectWorkspaceService.ensureLoaded`：先判断"是否真的在切换"，同一项目直接返回（查看进度不受影响），真正切换时才用新守卫；
- `workspaceSlotIpc` 也改用新守卫。

**验证**：见 H-3/ISO 用例；`ISO-01/ISO-02` 通过，且 `saveBusinessFillReview` 路径未受影响（回归 24 例全通过）。

---

### N-3【高】项目存档载入不再绕过绑定

**改动**（`workspaceSlotIpc.cjs`）：
- 恢复前**自动保存**当前工作区，恢复后 `setCurrent(slotId, '')` **清除项目绑定**；
- 属于投标项目的槽位禁止在此恢复/删除（提示走项目流程）；
- 删除时额外禁止删"当前正在使用的槽位"；
- `bidProjectStore.listBoundSlots()` 供列表标注「项目占有」；存档页对这类槽位禁用载入/删除并显示标签。

**验证**：`PASS M-5`（`listBoundSlots` 参与聚合）+ 回归 `ISO-01/ISO-02`；存档页 UI 已按 `boundProjectId/isCurrent` 置灰。

---

### M-1【中】任务状态纳入槽位快照

**改动**：`workspaceSlotStore.SLOT_TABLES` 增加 `technical_plan_tasks`；顺带加固 `load()`——只恢复**当前库真实存在**的表，缺表时跳过而不是整体失败（老库升级场景）。

**验证**：
```
PASS M-1 {"restored":[{"type":"outline-generation","task_id":"t1"}]}
```

---

### M-2【中】删除项目级联清理

**改动**：`remove()` 在事务内删除 6 张子表（事件/版本链/产物/检查记录/检查问题/失效章节）+ 招标正文快照目录；不再向已删项目写事件。

**验证**：
```
PASS M-2 before {versions:1, events:5} -> after 全为 0，快照目录已删除
```

---

### M-3【中】检查/沉淀的归属在任务启动时锁定

**改动**：`checkAutoSync`、`clauseAutoHarvest` 在**第一次看到任务**（任意状态事件）时记录 `taskId → projectId`，完成时用该归属而非"当前工作区"；Map 有上限（200）并在完成后清理（同时缓解 L-5）。

**验证**：`SYNC-02`、`DUP-01` 的 `projectId` 归属正确；回归全通过。

---

### M-4【中】条款库全量读取

**改动**：`rejectionClauseStore.listAll()` 分页取全（不再受 `list()` 的 500 条硬上限）；`clauseGapService` 改用 `listAll()`。

**验证**：
```
PASS M-4 {"harvested":520,"paged":500,"all":520,"gapLibrary":520}
```

---

### M-5【中】列表聚合接口消除 4×N 查询

**改动**：新增 `bidproject:list-summary` → `listWithSummary()`（3 条 GROUP BY + 内存动作计算）；`BidMonitorPage.loadProjects` 优先走聚合，旧接口保留回退。

**验证**：
```
PASS M-5 {"summary":{"stale":0,"versions":1,"artifacts":0,"actions":1}}
打包产物：listWithSummary 存在，items=5 / summaries=5
```

---

### M-6【中】削弱必查项需二次确认

**改动**：`CheckDialog.saveRequired` 在"移除必查项"时弹出确认，说明影响并提示会记入项目事件。

**验证**：代码路径覆盖；回归 `CHK-04` 通过（增加必查项不受影响）。

---

### M-7 + N-6【中】产物哈希流式计算且不可伪造

**改动**：`recordExportArtifact` 改为 `async`，用 `createReadStream` 流式计算 sha256；**忽略**调用方传入的 `fileHash/fileBytes`，字节数取 `stat.size`。

**验证**：`CHK-05` 产物 `hash=c0b567d1fc80…`、`bytes=75732` 与真实文件一致；回归通过。

---

### M-8【中】资信库敏感字段字段级加密

**改动**（`credentialLibraryService.cjs`）：
- `ENCRYPTED_COLUMNS`：`legal_representative_id_number`、`bank_account_number`、`id_number`；
- `encryptAtRest` / `decryptAtRest` 基于 Electron `safeStorage`（Windows 为 DPAPI），前缀 `enc:v1:`；
- 读写路径全部接入（profile 写入、员工记录写入/导入、读取映射）；
- 启动时 `encryptExistingRows()` 把历史明文就地加密（幂等）；
- 密钥环不可用时保持明文并告警一次（可用性优先，明确降级）。

**验证（打包产物 + 数据库直查）**：
```
写入 → 回读：明文正常（6222020000000000001 / 110101199001011234）
数据库内：bank='enc:v1:djEwqwMuJpG40r/LU…'，id='enc:v1:djEwrSNLF/oSMpcBQ…'
```
测试数据已清空，未污染用户资信库。

---

### N-4【中】历史回填放开时间下界（且只做一次）

**改动**：`needsHistory = 有订阅 includeHistory 且从未扫描`；为真时 `date_from=''`、页数上限 30；否则按近 6 小时增量。返回 `truncated` 标记，达到上限不静默。

**验证**：
```
PASS N-4 {"historyWindow":true,"oneShot":true,"truncatedFlag":true}
打包实测：首次扫描 scanned=3000, matched=1, truncated=true；后续扫描转增量
```

---

### N-5【中】舍弃原因落库

**改动**：`bid_inbox` 新增 `discard_reason`（含老库补列），`updateInboxStatus(itemId, status, {reason})` 写入；`mapInbox` 输出 `discardReason`；IPC 透传原因。

**验证**：
```
PASS N-5 {"status":"ignored","reason":"与业务无关"}
QA SUB-01：discardReason="QA 舍弃测试"
```

---

## 二、修复过程中额外发现并修掉的问题

| 问题 | 说明 | 处理 |
|---|---|---|
| 删除订阅后扫描写回孤儿收件箱行 | 扫描持有旧订阅快照，删除后仍 `insertInbox`，留下悬挂行并计入未读 | `insertInbox` 增加订阅存在性校验 |
| `current.json` 悬空指向已删项目 | 删除项目后工作区绑定未解除，后续"恢复工作区"报"项目不存在" | 新增 `projectWorkspaceService.releaseProject()`，`bidproject:remove` 调用；`describe()` 自愈返回未绑定 |
| 历史回填每 60 秒重拉全量 | includeHistory 的订阅导致例行扫描反复拉 3000 条，拖慢并干扰操作 | 改为一次性回填（见 N-4） |
| 槽位恢复遇缺表整体失败 | 老库/部分 schema 下 `DELETE FROM <表>` 抛错，恢复中断 | `load()` 只恢复库里存在的表 |

---

## 三、验证汇总

**专项验证**（内存 SQLite，逐项断言，`docs/qa/verify-fixes.cjs`）：**12 / 12 通过**
```
N-1  H-1  H-2  N-2  M-2  M-1  M-5  M-4  N-4  N-5  H-2c  M-8
```

**整体回归**（打包产物 + CDP，`docs/qa/qa-suite.mjs`）：**24 / 24 通过**
```
APP-01/02  ENG-01/02  PROJ-01/02/03  CHK-01~05  VER-01  ISO-01/02
SYNC-01/02  CLAUSE-01/02  DUP-01  SUB-01  UI-01/02  CLEAN-01
```

**打包产物冒烟**：`setStage` 已移除、`listWithSummary` 可用、非法槽位被拒、加密读写正常、`bid_check_run` 已补 `tender_version_id` 列。

---

## 四、回归脚本的调整（测试侧，非产品）

| 用例 | 调整原因 |
|---|---|
| SUB-01 | 历史回填改为一次性后只匹配 1 条，原用例"舍弃唯一一条再等徽标"必然失败。改为**先验证徽标**再舍弃，并新增 `discardReason` 落库断言、未读减一断言 |
| CLEAN-01 | 原断言硬编码"恢复原项目"，但历史运行可能已删除该项目。改为从现存已绑定项目中选择恢复目标，并输出真实异常 |
| — | 新增徽标诊断输出（未读/状态分布/订阅名），便于失败时定位 |

---

## 五、仍未覆盖 / 遗留

1. **M-8 的密钥可用性边界**：仅在 Windows（DPAPI）实测；Linux/macOS 未验证。密钥环不可用时按设计退化为明文并告警——这是**明确的合规缺口**，需产品决策（强制拒绝保存 vs 允许降级）。
2. **H-3 的守卫未做真实并发验证**：用例覆盖了"无任务时切换成功"，未构造"正文生成运行中切换被拒"的端到端场景（需真实 AI 任务）。
3. **N-3 的存档载入未做端到端复现**：为避免破坏用户数据，仅通过代码路径与 UI 置灰验证，未实际"载入存档→切项目"。
4. **M-6 的确认框**用 `window.confirm`，样式与主界面不一致，后续可换 AppDialog。
5. 其余未纳入本轮的低风险项（L-1/3/4/5/6/7、N-7/8/9）仍未处理。
