# 低风险清单与 M-8 密钥策略：修复与验证

| 项目 | 内容 |
|---|---|
| 日期 | 2026-12-15 |
| 范围 | `CODE-REVIEW-2.md` 的 9 条低风险（L-1/3/4/5/6/7、N-7/8/9）+ M-8 密钥策略决策 |
| 结果 | **专项 10/10、整体回归 24/24** |
| 脚本 | [`docs/qa/verify-low.cjs`](qa/verify-low.cjs)（10 例，内存 DB）、[`docs/qa/qa-suite.mjs`](qa/qa-suite.mjs)（24 例，打包产物） |

---

## 一、逐项修复

### L-1 `allowedActions` 死逻辑

删除 `if (action === 'start-analysis' && uploadBlocked) blockedReason = '';`——它会把"请先上传招标文件"的阻断原因清空，让按钮看起来可点。

**验证**：`start-analysis` 现在 `blocked=true`、`blockedReason="请先上传招标文件"`。

---

### L-3 `outlineTitles` 类型与强制转换

类型改为 `Array<string | { nodeId?: string; title: string }>`（后端 `matchOutlineNodes` 早已兼容两种）；去掉 `TenderVersionsDialog`、`BidMonitorPage` 两处 `as unknown as string[]`。

**验证**：类型含联合类型；两处源码无强制转换；`tenderImpact` 回归通过（VER-01）。

---

### L-4 去重同时比较问题内容

`isDuplicate` 除状态与高/中/低计数外，再比 `summary.issuesDigest`（问题 severity+标题排序后的 sha1 前 16 位）；记录检查时写入该摘要。

**验证**：
```
同内容：1 -> 1（去重）
计数相同但内容不同：1 -> 2（写入新记录）
```

---

### L-5 `handled` 记忆有界

`checkAutoSync` / `clauseAutoHarvest` 的已处理任务集改为 `rememberHandled()`，超过 200 条丢弃最早的。

---

### L-6 未读轮询收敛为单例

新增 `src/shared/hooks/useInboxUnread.ts`：模块级 `listeners + 单 timer`，多个组件共享一份未读数。`Sidebar`（全局徽标）与 `BidMonitorPage`（页内计数）都改用它，删除各自 `setInterval(pull, 30000)`。

**验证**：两处均无独立轮询；hook 内为单例 timer。

---

### L-7 通知键兜底

`insertInbox` 在缺少 `id/key/url` 时，用「标题 + 发布时间 + 来源」生成 `synth:<sha1>` 键；完全空白才丢弃。

**验证**：无链接公告入库（`synth:0abb2e2237…`）、重复推送去重、空白公告丢弃。

---

### N-7 风险补全默认阈值

`ClauseLibraryDialog` 默认 `minSourceCount` 从 2 → **1**（新库全部条款只出现 1 次，默认 2 会直接空结果）。

**验证**：库中 1 条 ×1 次时，阈值 1 有结果、阈值 2 为空。

---

### N-8 自动「检查完成」改为边缘触发

`refreshGate` 用 `previousGateOkRef` 记录上次门禁状态，只在 `false → true` 跳变时调用一次 `mark-checked`，不再每 2.5 秒产生一次注定失败的 IPC。

**验证**：存在边缘判定；`mark-checked` 调用点唯一。

---

### N-9 窗口聚焦刷新列表

商机监测页监听 `focus`，带 5 秒节流调用 `loadProjects`。

---

## 二、M-8 密钥策略：失败关闭（fail-closed）

**决策**：密钥环（`safeStorage`）不可用时，**拒绝写入**身份证号 / 银行账号（`SENSITIVE_STORAGE_UNAVAILABLE`），而不是退化为明文。

**理由**：敏感字段一旦明文落库并被备份/复制，无法挽回；拒绝写入能让用户立即发现并处理。代价是"无密钥环环境"不能录这些字段——这是显式取舍，而不是静默降级。

**实现**：
- `encryptAtRest` 在无密钥环时抛错（带 `code`）；
- `load()` 返回 `atRestEncryption: { available }`；
- 资信库页面在不可用时显示**醒目警告条**：`当前系统密钥环不可用：身份证号、银行账号等敏感字段将无法保存…`；
- 非敏感字段（公司名、地址等）不受影响；
- 老数据迁移 `encryptExistingRows()` 仍幂等执行（有密钥环时加密存量明文）。

**验证**：
```
密钥环不可用（测试运行时）：available=false
保存 bankAccountNumber → 抛 SENSITIVE_STORAGE_UNAVAILABLE
保存 companyName → 成功
数据库 bank_account_number 为空（未写入明文）
```

**边界**：仅在 Windows（DPAPI）验证。Linux 无 keyring 时，产品表现为"敏感字段不可录"，需在交付说明中写明。

---

## 三、验证汇总

| 验证 | 结果 |
|---|---|
| 专项（`verify-low.cjs`，10 例） | **10 / 10** |
| 上一轮修复回归（`verify-fixes.cjs`，12 例） | **12 / 12** |
| 端到端回归（`qa-suite.mjs`，24 例） | **24 / 24** |

**数据清理**：测试项目已删、订阅/收件箱清空（未读 0）、条款库保留 34 条真实条款、资信库敏感字段未写入。

---

## 四、遗留

1. **无密钥环环境的可用性**：当前为"拒绝录入"，若客户环境（如部分 Linux/精简 Windows）无 DPAPI，需要在交付文档中明确；后续可考虑"导出脱敏 + 允许空值"的产品化提示。
2. **N-9 聚焦刷新未做 UI 验证**：仅代码路径与节流断言，未在真实窗口切换中观察列表更新。
3. 更早报告中的非低风险遗留仍在：H-3 真实并发未构造、N-3 存档端到端未复现、模型类任务未纳入回归、R1 签名、多标段样本。
