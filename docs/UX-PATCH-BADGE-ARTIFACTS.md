# 每日体验补丁：侧边栏未读徽标 + 导出产物列表

> 本轮不依赖真实标书，补两个每天都会碰到的缺口。
> 代码：`Sidebar.tsx`（徽标）、`BidMonitorPage.tsx`（产物列表）

---

## 1. 侧边栏未读徽标

**问题**：P1 的订阅提醒只在「商机监测」页显示未读数，用户在其他页面时完全看不到新命中。

**做法**：在 `Sidebar` 里做全局 30s 轮询 `inbox.unreadCount()`，把徽标挂在「商机监测」导航项上（`99+` 封顶）。

> 为什么放 Sidebar：它常驻所有页面，是唯一天然全局的位置；轮询很轻（一次 SQLite 计数）。

**实测**：

```
造 642 条未读后等待轮询
  [0]~[2] 徽标: NONE
  [3] 徽标: 99+        ← 约 15 秒后出现
清理订阅后未读归 0
```

---

## 2. 导出产物列表

**问题**：P0 已经建了 `bid_project_export`（项目+槽位+招标文件版本+SHA-256），但用户看不到，等于白留痕。

**做法**：

- 项目行显示「产物(N)」，`N` 来自 `listExportArtifacts`；
- 弹窗列出每次导出：文件名、时间、体积、`sha256` 前缀、是否绑定招标文件版本、完整路径；
- 「打开」按钮调用既有 `export.openFile`。

**实测**：

```
③ 产物登记 → stage=exported, sha256=c0b567d1fc
⑤ 行内按钮「产物(1)」
⑦ 条目：silent-export.docx  2026-12-14 17:48 · 74 KB · sha256 c0b567d1fc… · 已绑招标文件版本
```

---

## 3. 顺带修掉一个隐蔽的严重 bug（扫描器永久卡死）

排查徽标时发现：订阅扫描突然一直返回 `{scanned:0, matched:0}`，且 `lastScanAt` 不再更新。

**根因**（并发合并实现有误）：

```js
inFlight = (async () => {
  try { const subs = list(); if (!subs.length) return {scanned:0}; ... }
  finally { inFlight = null; }        // ← 没有订阅时整个函数体同步执行完
})();
return inFlight;
```

当**没有订阅**时，函数体不经过任何 `await`，`finally` 在赋值完成前就把 `inFlight` 置空；
紧接着赋值又把**已解析的 Promise** 写回 `inFlight`。此后每次调用都直接返回那个旧 Promise
→ 扫描永远返回 0 条、`lastScanAt` 永不更新。表现为"订阅提醒彻底失效"。

**修法**：把清理挂到赋值之后的 Promise 上：

```js
const run = (async () => { ... })();
inFlight = run;
void run.finally(() => { if (inFlight === run) inFlight = null; });
return run;
```

**修复后实测**：`scanned=500, matched=324, unread=642`，徽标正常出现。

> 这个 bug 只在"首次调用时没有启用订阅"这一种时序下触发，
> 之前几轮测试都是先建订阅再扫描，所以一直没暴露。

---

## 4. 未覆盖

1. **徽标未做"点击即跳转并清除"**：目前只显示数字，点「商机监测」进入后仍需在页内打开订阅面板；
2. **产物列表未支持删除/重新打开目录**：仅查看与打开文件；
3. **徽标刷新周期固定 30s**，未做设置项。
