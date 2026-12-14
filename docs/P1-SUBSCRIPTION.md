# P1：监测订阅、站内提醒与人工审核

> 目标：**零配置可用**的"采集 → 匹配 → 提醒 → 人工审核"闭环，审核通过后接 P0 状态机。
> 代码：`subscriptionStore.cjs`（订阅+收件箱）、`subscriptionScanner.cjs`（扫描匹配）、
> `subscriptionIpc.cjs`（通道）、`SubscriptionPanel.tsx`（UI）

---

## 1. 为什么不在引擎里做

引擎已有 `alert_contacts` 预警，但它依赖 `BIDMONITOR_ALERTS_*` 环境变量（SMTP / 企业微信 / 阿里云短信），
**没配密钥就完全不工作**。而站内提醒必须开箱可用，所以：

- 站点/栏目配置 → 仍归引擎（唯一事实源）；
- **订阅规则 + 收件箱 → 产品侧 SQLite**，通过公告 id 关联，不做库级耦合；
- 上游 Python 文件零改动，季度合并无冲突。

---

## 2. 订阅模型

```ts
{
  name, includeWords[], excludeWords[], mustWords[],   // 关键词三段匹配
  regions[], noticeTypes[], sources[],                  // 结构化条件（多值任一命中）
  maxAgeOpen: 30,      // 未截止公告保留天数
  maxAgePlan: 90,      // 招标计划/采购意向保留天数
  includeExpired: false,   // 是否包含按天数已陈旧但仍未截止的
  includeHistory: false,   // 是否回填订阅创建前的历史公告
  enabled
}
```

匹配顺序（命中即入收件箱）：

```
已结束公告排除 → 订阅创建时间过滤 → 时效天数过滤
  → 地区/类型/来源 → 排除词 → 关注词 → 必须词
```

---

## 3. 扫描器设计

| 要点 | 做法 | 原因 |
|---|---|---|
| 水位 | `date_from = 上次扫描 - 6h 重叠`，按 `notice_key` 去重 | 引擎检索不返回 rowid，无法据此推进水位 |
| 取数 | `availability=active`，每页 100 条、最多 5 页 | 只取未截止/待核实，已结束的直接不取 |
| 并发 | `scanOnce()` **合并到同一个 in-flight Promise** | 首版直接返回 `skipped`，导致用户点「立即检查」看不到任何结果 |
| 失败 | 错误记到订阅 `scan_error`，不影响其他订阅 | 单站失败不应拖垮整体 |
| 调度 | 每 60s；仅在存在启用订阅时启动 | 避免冷启动就拉起 Python 引擎 |
| 退出 | `before-quit` 前 `stop()` | 退出过程中不再请求引擎 |

---

## 4. 修掉的两个真实缺陷

### 4.1 新建订阅一次灌入 924 条历史公告

首版对最近窗口全量匹配，实测新建一个「采购/招标」订阅后 **收件箱 924 条未读**，完全不可用。

修法：订阅存 `created_at`，扫描时**默认只推这之后发布的公告**；需要历史回填时由用户显式勾选「回填历史公告」。

实测：

```
默认订阅     scanned=500 → matched=0   收件箱 0
回填订阅     scanned=500 → matched=343 收件箱 343
```

### 4.2 重复审核会报错（非幂等）

同一公告可能被多个订阅命中，或用户重复点击审核。首版直接调 `transition('approve')`，
第二次会因"当前阶段不能执行该动作"抛错。

修法：按当前阶段决定动作——已推进过的只补审核意见；`discarded` 先 `reopen` 再 `approve`。

实测三条路径全部幂等：

```
首次审核      created=false stage=approved
重复审核      created=false stage=approved   （无报错）
跨订阅同公告   created=false stage=approved   （无报错）
```

---

## 5. 人工审核

- 收件箱条目显示：标题、来源、地区、类型、发布时间、命中词、时效状态；
- 「审核」弹窗可切换 **确认跟进 / 舍弃**；
- 确认跟进：建档 → `approve`（走 P0 状态机）→ 条目转 `read` 并关联项目；
- 舍弃：**必须填原因**，条目转 `ignored`；
- 建档后 `feeStatus=unknown`，因此**上传招标文件仍被 P0 门禁拦住**——审核不等于可上传。

实测：`approveToProject` 后 `stage=approved, feeStatus=unknown`，符合预期。

---

## 6. UI

- 商机监测页引擎状态条新增「监测订阅」入口，带**未读红点**（99+ 上限）；
- 未读数 30s 轻量轮询，不依赖外部通道；
- 收件箱支持 未读 / 已读 / 已忽略 / 全部 筛选；
- 订阅编辑器：关键词用顿号逗号分隔；地区、类型、来源留空表示不限。

---

## 7. 实测汇总（打包产物 + CDP）

```
引擎就绪 → ready
订阅保存 → enabled=true
扫描     → scanned=500 matched=343（回填） / matched=0（默认）
收件箱   → total=343，首条 availability=unknown，matchedWords=["采购"]
审核     → approveToProject：stage=approved, feeStatus=unknown, 条目 read + projectId
舍弃     → 空原因被拒；填原因后 status=ignored
幂等     → 首次/重复/跨订阅 三种路径均不报错
```

---

## 8. 已知边界（后续阶段处理）

1. **只匹配标题与类型，不读正文**：避免为每条公告抓详情；若需要正文级匹配，应在引擎侧提供批量摘要。
2. **审核视图仍是弹窗**，未做独立"审核工作台"（分页、批量审核、快捷键）。
3. **未接 AI 复核**：引擎的 `preview/review` 走 `BIDMONITOR_ALERTS_AI_*`，P1 未启用。
4. **外部通知（邮件/短信/微信）未接**：P4 再做，且必须默认关闭。
5. **扫描周期固定 60s**，未开放给用户配置。
6. **未读红点只在商机监测页**，侧边栏全局徽标未做。
