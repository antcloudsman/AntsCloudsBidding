# 真实数据验证：三份消防维保响应文件查重

> 用用户提供的 3 份真实响应文件（桌面）验证查重链路 + 检查门禁自动同步。
> 结果：**查重全链路通过**，并修掉一个会让任务永久卡死的 bug。

---

## 1. 输入

| 文件 | 体积 | 段落 | 表格 |
|---|---|---|---|
| 2026-2028消防维保－响应文件.docx | 44.8 MB | 493 | 57 |
| 贵阳园区消防维保采购项目－响应文件.docx | 24.1 MB | 82 | 4 |
| 正本.docx | 24.5 MB | 218 | 41 |

三份都是**响应文件（投标文件）**，没有招标文件；因此本轮验证的是"投标文件互比"（串标/雷同场景），
废标项检查仍缺招标文件。

---

## 2. 实测结果（打包产物 + CDP）

```
① 建项目并绑定工作区（自动同步需要归属）
② 保存文件（带 size/modified_at，与 UI 行为一致）
③ 启动查重 → running 1%
④ 任务结束 status=success
⑤ 相似对 3 组：none@0.05 / none@0 / none@0     ← 三份标书互不雷同
⑥ 正文重复：569 句（内部重复，无招标文件故 tenderMatched=0）
⑦ 图片重复：43 组
⑧ 自动同步触发：syncedTypes=[blind, duplicate]，gateOk=false
⑨ 门禁：missing=[rejection]，blocking=1，pendingMedium=14
⑩ 检查记录：查重|issues|高0/中1/低0；暗标合规|issues|高1/中11/低2
   问题示例：
     中 | 投标文件内部重复 569 句
     中 | 纸张大小不是 A4 ×1
     中 | 右边距不符合要求 ×1
```

要点：

- **自动同步钩子第一次被真实任务触发**（此前只验证过诊断入口）；
- 查重映射正确：内部重复 → 1 条 medium；相似对风险为 none → 不产生问题；
- 门禁阻塞原因准确：缺废标项检查 + 暗标 1 条高风险未处理。

---

## 3. 修掉的严重 bug：任务永久卡在 running/100%

**现象**：首次用真实文件跑查重时，四个分区都显示 success、进度 100%，
但任务状态永远是 `running`；自动同步因此永不触发，UI 一直显示"进行中"。

**排查**：worker 进程已退出、四个分区都已 success，说明 `run()` 已完成；
再看收尾逻辑（`duplicateCheckService.cjs`）：

```js
if (signal?.aborted || !isCurrentDuplicateCheckSignature(signature)) {
  return;   // ← 静默返回，不写任何终态
}
checkpointTask({ status: finalStatus, ... });
```

**根因**：`isCurrentDuplicateCheckSignature` 用**库里存的文件信息**重算签名
（`path|size|modified_at`）。只要调用方传入的文件对象缺少 `size/modified_at`，
或文件在分析期间被改过，签名就对不上 → 命中 `return` → **任务永远停在 running**。

**修法**：签名不一致时显式结束任务并给出可读原因：

```js
if (signal?.aborted) return;
if (!isCurrentDuplicateCheckSignature(signature)) {
  const message = '查重文件在分析期间发生变化，本次结果已作废，请重新分析';
  checkpointTask({ status: 'error', progress: 100, error: message, logs: [message] });
  return;
}
```

修复后用带完整 `size/modified_at` 的文件重跑 → `status=success`，自动同步正常触发。

> 这个 bug 只在"文件信息与库中不一致"时触发，之前的合成测试一直没踩到。

---

## 4. 仍未验证

1. **废标项检查**：需要**招标文件 + 投标文件**配对。手上只有三份响应文件，无招标文件，
   因此 `rejection` 映射仍是唯一未跑通的路径（门禁也因此一直缺该项）。
2. **图片重复未映射进门禁**：43 组重复图片目前只在查重页面展示，没有转成问题条目。
3. **标书检查页面的 UI 导航未自动化验证**（数据层已确认，页面入口需手动点）。

---

## 5. 下一步

1. 提供一份**招标文件**（任一同类项目），即可补完废标项检查 + 最后一条映射；
2. 决定图片重复是否要进门禁（建议只对"与招标文件重复的图"报 high，其余仅提示）。
