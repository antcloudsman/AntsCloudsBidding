# 批量 / 静默导出 Word —— 技术方案

> 目标：让「整本导出 Word」从必须人工点「另存为」变成可程序化指定输出路径，进而支持批量导出与后台静默导出。
> 状态：**阶段 A（单文件静默导出）+ 阶段 B（批量调度器）已实现并实测通过**；阶段 C 仍为方案。

---

## 0.1 阶段 B 实施记录（2026-12-13 已完成）

新增 `client/electron/services/batchExportService.cjs`，通道 `export:word-batch`，
进度事件 `export:word-batch-progress`，桥方法 `window.yibiao.export.exportWordBatch(request)`。

```js
await window.yibiao.export.exportWordBatch({
  batchId: 'b1',
  overwrite: false,                      // 整批默认覆盖策略
  tasks: [
    { source: 'technical-plan', output_path: 'D:\\out\\A.docx', label: 'A 项目' },
    { source: 'technical-plan', output_path: 'D:\\out\\B.docx', export_format: {...} },
    { source: 'payload', output_path: 'D:\\out\\C.docx', payload: { outline: [...], export_format: {...} } },
  ],
})
// → { success, total, successCount, failedCount, successItems[], failedItems[] }
```

实现要点：

| 要点 | 处理 |
| --- | --- |
| 互斥 | 导出会占用 `technicalExport.beginExport()` 锁，因此**串行**执行；服务自带 `isRunning` 防重入 |
| 失败隔离 | 每项独立 try/catch，失败只进 `failedItems`，不中断整批 |
| 失败分类 | `phase: 'validate' | 'conflict' | 'export'`，便于调用方区分「参数错 / 文件已存在 / 导出出错」 |
| 进度聚合 | `started → item-started → item-success/item-failed → done`，带 `done/total` |
| 规模上限 | 单批最多 100 项 |
| 任务形态 | `technical-plan`（读当前工作区）或 `payload`（调用方自带快照，不读工作区） |

### 实测（打包产物 + CDP）

```
三项批量（1 正常 + 1 同路径冲突 + 1 空路径）：
  结果: success=false, 成功 1 项 / 失败 2 项
  failed[0]: 冲突项  phase=conflict  「目标文件已存在，未覆盖…」
  failed[1]: 第 3 项 phase=validate  「缺少 output_path」
  进度: started 0/3 → item-started 0/3 → item-success 1/3 → item-started 1/3
        → item-failed 2/3 → item-failed 3/3 → done 3/3
  产物: 74 KB，python-docx 读出 567 段落 / 4 表格  ← 前两项失败未影响第一项

overwrite:true 重跑：两项全部成功（覆盖 + 新建）
空任务：{"success":false,"message":"没有要导出的任务"}  ← 守卫生效
```

### 已知边界

~~跨项目批量导出需要「存档槽位」，尚未实现~~ → **已实现**（`workspaceSlotStore`，见
`docs/INTEGRATION_PLAN.md` §4.4）。现在跨项目批量的做法是：`workspaceSlots.load(slotId)` 载入项目 →
`exportWordBatch({ tasks: [{ source: 'technical-plan', output_path }] })` → 下一个项目，循环即可。

`technical-plan` 任务的 `prepare()` 仍读**当前**工作区状态，所以一批 `technical-plan` 任务
只对应当前载入的项目；跨项目请按上面的循环，或直接用 `source: 'payload'` 自带快照。

---

## 0. 阶段 A 实施记录（2026-12-13 已完成）

`exportService.cjs` 的 `exportWord(payload, onProgress)` 已支持 `output_path` 旁路：

```js
window.yibiao.export.exportWord({
  source: 'technical-plan',
  output_path: 'D:\\导出\\某项目标书.docx',   // 不传则仍弹原生「另存为」
  overwrite: false,                          // 目标已存在时默认拒绝覆盖
})
```

实现要点（对应 §1 的约束）：

| 约束 | 处理 |
| --- | --- |
| `technicalExport.prepare()` 会整体替换 `payload` | 在 prepare **之前**读取 `output_path` / `overwrite` 存为局部变量 |
| 目标目录不存在 | `fs.mkdirSync(dirname, { recursive: true })`，失败返回结构化错误 |
| 同名覆盖 | 默认拒覆盖，返回 `{ success:false, conflict:true, target_path }`；显式 `overwrite:true` 才写 |
| 无 `output_path` 的旧路径 | 保留原 `showSaveDialog` 分支，双轨兼容 |
| 返回值 | 成功时带 `path` 与 `target_path`，便于批量调用方直接取用 |

**实测证据**（打包产物 + CDP）：

```
静默导出: {"success":true,"path":"…\\silent2.docx","target_path":"…","message":"Word 已导出…","warnings":[]}
首次不覆盖: {"success":false,"message":"目标文件已存在，未覆盖：…（如确认覆盖请传 overwrite: true）","conflict":true}
overwrite:true 重导: {"success":true,...}
产物核验: 74 KB，python-docx 读出 567 段落 / 4 表格，首段「第一章 项目概述」
全程无「另存为」对话框
```

> 注意：dev 模式下导出助手是**框架依赖**构建（需本机 .NET 10 运行时）；打包产物用**自包含单文件**助手，不受影响。

---

## 1. 现状与根因

导出入口在 `electron/services/exportService.cjs` 的 `createExportService().exportWord(payload, onProgress)`（`exportService.cjs:2745`）。

流程（实测）：

```
exportWord(payload)
  → technicalPlan 来源: technicalExport.prepare()            # 组装目录+正文
  → technicalExport.inspect() 预检                           # 结构问题拦截
  → defaultFilename = `${项目名}_${时间戳}.docx`              # :2811
  → dialog.showSaveDialog({ defaultPath })                   # :2813 ← 硬编码的「另存为」
  → result.filePath                                         # 用户选择的目标路径
  → technicalExport.build() / buildDocxResult() 生成 buffer  # :2829-2831
  → fs 写入 result.filePath（含图片资源、目录、页码回填）
```

**根因单一**：`:2813` 的 `dialog.showSaveDialog` 是唯一决定输出路径的地方，`exportWord` 不接受目标路径入参。

附带约束（改前必须知道，实测自源码）：

1. `payload.source === 'technical-plan'` 时 `payload` 会被 `technicalExport.prepare(...)` **整体替换**（`:2753`）——外部传入的 `output_path` 若放在 `payload` 上会被丢弃，必须放在 `prepare` 之后的载荷或单独通道。
2. `technicalExport.beginExport()` / 失败时 `releaseExport()`（`:2749` / `:2781`）——导出与后台任务互斥锁。
3. 预检 `issues.length` 时可能走 `handOverFailure`（进入「AI 调整」流程）而非直接导出（`:2808`）——批量语境下需要决定「跳过 UI 修复、只记录失败清单」。
4. build 后的写文件阶段有 `writeFileAtomic`/失败回滚（`:2831` 之后，`writingOutput = true`）。

---

## 2. 方案：加 `output_path` 旁路 + 批量调度器

### 2.1 单文件静默导出（第一步，改动最小）

给 `exportWord` 增加**目标路径参数**，绕过 `showSaveDialog`：

```js
// exportService.cjs 内（伪代码）
async exportWord(payload = {}, onProgress) {
  // ...（prepare / inspect 不变）
  let targetPath = '';
  if (payload.output_path) {                 // ← 新增旁路
    targetPath = path.resolve(payload.output_path);
    if (!targetPath.endsWith('.docx')) targetPath += '.docx';
  }
  // prepare 若替换 payload，须把 output_path 保留下来（见 §1 约束 1）
  const outputPath = targetPath || await (async () => {
    const result = await dialog.showSaveDialog({ ... });       // 兼容旧交互
    if (result.canceled) return null;
    return result.filePath;
  })();
  if (!outputPath) return { success: false, canceled: true, message: '已取消导出' };
  // ...（后续 build + 写文件原样，用 outputPath 替换 result.filePath）
}
```

**关键接线**：`technical-plan` 来源务必让 `prepare` 保留透传字段——

```js
const prepared = technicalExport.prepare({ exportFormat: payload.export_format });
payload = { ...prepared, output_path: payload.output_path };   // 把输出路径带过去
```

**通道**：`electron/ipc/exportIpc.cjs:5` 的 `export:word` 原样透传 `payload`，无需改 —— 直接传 `{ source:'technical-plan', output_path:'...' }` 即可。

### 2.2 批量导出（第二步）

新增**批量调度器**（不放 `exportService` 里，独立模块更清晰），推荐 `electron/services/batchExportService.cjs`：

| 职责 | 说明 |
| --- | --- |
| 输入清单 | `[{ projectId 或 source:'technical-plan', output_path, export_format? }]` |
| 串行调度 | 与 `technicalExport.beginExport()` 锁协调，一次一个（避免并发写同一工作区） |
| 单文件失败隔离 | 某个失败只记入结果，不中断整批（预检 `issues` 走「记录失败清单」而非进入 AI 调整） |
| 进度聚合 | `{ total, done, current, currentMessage }` 经既有 `export:word-progress` 风格事件回传 |
| 产物清单 | 返回 `{ success: [{path, size}], failed: [{reason, issues}] }` |

**数据来源**：批量对象来自 `bidProjectStore`（投标项目）或监测引擎的标段列表。每项导出的 `payload` 由 `technicalPlanExport.prepare` 按各自 `export_format`/工作区快照组装。

### 2.3 后台静默 / 服务化（第三步，可选）

若要做「定时批量导出」或「命令行导出」，把批处理器接到既有**后台任务框架**（`taskService` 的 `startXxx` + SQLite 任务表 + 落盘恢复），或独立 `engine` 侧不依赖 Electron `dialog` 的路径。此时 `dialog` 完全不可用，`output_path` 成为唯一路径来源。

---

## 3. 需处理的边界与风险

| # | 问题 | 处理 |
| --- | --- | --- |
| 1 | `output_path` 目录不存在 / 无写权限 | 写前 `fs.mkdirSync(dirname, {recursive:true})` + 预检可写；失败进 failed 清单 |
| 2 | 目标文件被占用（Word 打开中） | 写文件阶段已有失败回滚；批量语境改为「重命名 .part 再原子替换」或报 conflict，不静默覆盖 |
| 3 | 同名覆盖 | 批量时加 `overwrite:false` 默认拒覆盖，返回已存在清单；显式 `overwrite:true` 才覆盖 |
| 4 | 预检 `issues`（结构问题）自动进入 AI 调整 | 批量时禁用 `repairable` 分支，改为记录 `issues` 到 failed 清单（避免无头环境卡在修复弹窗） |
| 5 | 原生另存为被移除后，普通 UI 导出路径 | 保留 `showSaveDialog` 只有当无 `output_path` 时触发，双轨兼容 |
| 6 | 与后台写任务互斥 | 复用 `beginExport()/releaseExport()`；批量循环内确保每项结束后 `releaseExport()` |
| 7 | 图片资源 / 目录 / 页码回填 | 这些在 `build()` 内部，不受 `output_path` 影响，原样复用 |

---

## 4. 分阶段落地计划

| 阶段 | 内容 | 验证 |
| --- | --- | --- |
| A（0.5 天） | `exportWord` 增加 `output_path` 旁路 + `prepare` 透传；保留对话框双轨 | 单文件静默导出成一真实 docx，路径正确、图片/目录/页码齐全 |
| B（1–1.5 天） | 新增 `batchExportService` + `batch-export` IPC + 进度事件 + 失败隔离 | 3 个项目批量导出，1 个故意破坏验证失败隔离 |
| C（按需） | 接入后台任务框架 / 命令行入口 | 定时导出或 `--export` 参数跑通 |

---

## 5. 建议验收口径

- A：`export:word` 传 `output_path` 不弹窗；产物用 python-docx 打开段落/表格/图片齐全。
- B：批量清单每个成功项路径可写、失败项带可读 `reason`；总进度 0→100。
- 性能：单文件导出耗时与正文体量相关（实测小样 23 节约 4.5 分钟生成，导出本身秒级）；批量先串行，观察是否需要并发上限（默认 1，防止峰值内存）。
