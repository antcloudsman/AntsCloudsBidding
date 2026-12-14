# P3：标书检查、问题复核与导出门禁

> 目标：让「检查完成」和「导出」变成**真实门禁**，而不是点一下就过的状态标记。
> 代码：`bidProjectStore.cjs`（报告模型 + 门禁）、`bidProjectIpc.cjs`（通道）、
> `CheckDialog.tsx`（检查与门禁 UI）、`pipelineView.ts`（新增检查步骤）

---

## 1. 之前的问题

P2 结束时存在一个明确的洞：

- 从 `drafting` 可以直接导出，**不要求任何检查报告**；
- `mark-checked` 只是把阶段改一下，检查页面跑没跑、结果如何，系统一概不知；
- 导出产物虽然记录了哈希，但无法回答"导出前检查过吗、问题处理了吗"。

---

## 2. 新增的报告模型

```sql
bid_check_run    # 一次检查一条
  run_id, project_id, check_type, status(pass|issues|failed),
  issue_total/high/medium/low, summary_json, note, created_at

bid_check_issue  # 问题逐条，可处理
  issue_id, run_id, project_id, check_type, severity(high|medium|low),
  title, detail, resolution(open|fixed|accepted), decided_at
```

必查项默认 `['blind','rejection','duplicate']`（暗标合规 / 废标项 / 查重），可按项目覆盖。

---

## 3. 门禁规则

`checkGate(projectId)` 判定三件事：

1. 每个必查项都有**最新一次**检查记录；
2. 该记录不能是 `failed`；
3. **不存在 `high` 且 `open` 的问题**。

中/低风险问题允许存在（由人判断），但会计数展示（`pendingMedium`）。

门禁在两个地方强制执行：

| 入口 | 行为 |
|---|---|
| `transition('mark-checked')` | 不通过 → 拒绝，列出缺什么、哪个未通过、几个高风险未处理 |
| `recordExportArtifact` | 不通过 → **阻止导出**；如确需导出必须填 `overrideReason`，原因写入产物备注与项目事件 |

> 关键设计：门禁放在 **store 层**，IPC、批处理、脚本都绕不过去；
> "跳过检查"只能作为**显式记录的事实**存在，不能静默发生。

---

## 4. 实测（打包产物 + CDP）

```
① 项目就绪（approved → tender_uploaded → analyzing → drafting）
② 未检查标记完成   → 拒绝：还不能标记检查完成：缺少检查：暗标合规、废标项、查重
③ 未检查导出       → 拒绝：检查未通过，已阻止导出：缺少检查：…。如确需导出，请填写跳过原因
④ 初始门禁         → ok=false, missing=[blind, rejection, duplicate]
⑤ 记录三类检查 + 暗标含 1 个高风险
                   → ok=false, blocking=["封面出现公司名称"], pendingMedium=1
⑥ 高风险未处理导出 → 拒绝：有 1 个高风险问题未处理
⑦ 填写跳过原因导出 → stage=exported，note="跳过检查门禁：客户要求先出初稿"
⑧ 处理高风险(fixed) → ok=true, blocking=0, pendingMedium=1（中风险允许存在）

UI：
③ 六步渲染：准备招标文件|已完成 / 解析|待开始 / 目录|未就绪 /
           正文|未就绪 / 标书检查|未就绪 / 导出 Word|未就绪
④ 打开检查弹窗 → 成功
⑤ 弹窗展示：「门禁未通过：缺少检查：暗标合规 / 废标项 / 查重」
```

---

## 5. 联动：门禁通过后阶段自动推进

`refreshGate` 在门禁通过时自动调 `transition('mark-checked')`（失败静默忽略）。

理由：阶段应反映真实检查结果，而不是让用户再点一次"检查完成"。重复调用会被状态机拒绝且已捕获。

---

## 6. 本轮**未做**的部分（必须说清）

1. **三个真实检查模块尚未自动回写**：暗标、废标、查重各自跑在独立页面、各有自己的结果存储。
   本轮落地的是**报告模型 + 门禁**，检查结果目前通过「记录本次检查」手动录入。
   自动适配需要分别读三套 store 并映射到 `bid_check_run`，是下一步工作。
2. **未跑真实检查样本**：本轮没有真的执行暗标/废标/查重，因此门禁验证用的是构造的问题数据。
3. **必查项未做项目级 UI 配置**：后端已支持 `setRequiredChecks`，界面暂未暴露。
4. **导出仍走原生另存为对话框**：门禁已生效，但未做"导出前预览门禁摘要"的二次确认页。

---

## 7. UI 说明

- 向导新增第 ⑤ 步「标书检查」，显示门禁状态与未处理问题数（含高风险数）；
- 「打开检查与门禁」按钮**随时可打开**（门禁本身保护导出，界面不提前禁用）；
- 弹窗内可：查看门禁缺项 / 逐条处理问题（已修复 / 可接受）/ 记录一次检查结果；
- 记录支持：选择检查类型、标记执行失败、逐条录入问题（严重级 + 描述）。
