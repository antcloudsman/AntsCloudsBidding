# Phase 3 执行报告（投标项目主档 bid_project）

> 仓库：<https://github.com/antcloudsman/AntsCloudsBidding>
> 执行时间：2026-12-13　环境：Windows / Electron 41.10.2
> 结论：**「公告 → 投标项目 → 阶段流转」在真实应用里跑通**（CDP 实操验证）。
> 这是"监测"与"标书"之间第一个真正的业务闭环，也是后续所有模块（解析/编写/检查/导出）的挂载点。

---

## 1. 设计决策：不改上游 schema

`docs/INTEGRATION_PLAN.md` §3.1 原计划「在 `sql/workspace_schema.sql` 末尾追加」。实施时改为**更保守的做法**：

| 方案 | 取舍 |
| --- | --- |
| 改 `sql/workspace_schema.sql` + 抬 `PRAGMA user_version` | 与上游 v1→v46 migration 链共享版本号，季度合并必然冲突 |
| **本模块启动时幂等建表（`CREATE TABLE IF NOT EXISTS`）** ← 采用 | 不碰上游任何文件与版本号；表结构演进只在本文件内完成；上游升级不影响本表 |

依据：上游 `sqliteDatabase.cjs` 负责上游表的 migration，本表由 `bidProjectStore.cjs` 自身维护，两者互不干涉。

---

## 2. 数据模型（已落地）

```sql
bid_project(
  project_id PK, source_engine, source_key,        -- source_key 唯一（空值不参与）
  title, url, notice_type, region, published_at, deadline, purchaser,
  origin_notice_json,                               -- 建档时的公告快照，供溯源
  stage, note, tender_version_id, workspace_slot_id,
  created_at, updated_at
)
bid_project_event(id, project_id, action, detail, created_at)   -- 阶段流转留痕
```

**阶段（用户给定的主脊梁流程）**：

```
candidate 待判断 → reviewing 评估中 → discarded 已舍弃
                                    └→ approved 已确认跟进 → tender_uploaded 招标文件已上传
                                        → analyzing 深度分析 → drafting 编写 → checked 检查 → exported 导出
                                        → won 已中标 / lost 未中标
```

**幂等性**：同一 `source_key`（= 监测引擎公告 id）重复建档返回既有记录且 `created:false`，
**不会把用户已推进的阶段重置回 candidate**。

---

## 3. 交付内容

| 文件 | 说明 |
| --- | --- |
| `client/electron/services/bidProjectStore.cjs`（新） | 建表 + 增删改查 + 阶段校验 + 事件留痕 + 统计 |
| `client/electron/ipc/bidProjectIpc.cjs`（新） | 8 条通道：create-from-notice / list / get / set-stage / remove / stats / events / stages |
| `client/electron/ipc/index.cjs` | 在数据库就绪段创建 store 并注册（与既有 store 同一位置） |
| `client/electron/preload.cjs` | 暴露 `window.yibiao.bidprojects` |
| `client/src/shared/types/bidProject.ts`（新） | 字段与 `mapRow` 一一对应 |
| `client/src/features/bidmonitor/pages/BidMonitorPage.tsx` | 公告行加「转为投标项目」；新增「投标项目」区块（阶段下拉、打开原文） |
| `client/src/styles/feature-bid-monitor.css` | 操作区与阶段标签样式 |

---

## 4. 验证证据（真实应用 CDP 实操）

```
engine: 监测引擎运行中 · 版本 2.3.1
notice rows: 3
projects head before: 投标项目 0 个
create click: CLICKED
projects head after: 投标项目 1 个
project stage tag: 待判断
stage change: SET:approved
project stage tag after: 已确认跟进
```

静态校验：`node --check`（store / ipc / index / preload）全通过；`npm run build`（含 `tsc --noEmit`）exit 0。

---

## 5. 与监测引擎的边界（重要，后续别混淆）

| 数据 | 归属 |
| --- | --- |
| 公告正文、线索、来源、采集计划 | 监测引擎自己的 SQLite（`<dataHome>/data/bids.db`） |
| 投标项目、阶段、后续标书工作区绑定 | 客户端工作区 SQLite 的 `bid_project` |
| 两者关联 | `bid_project.source_key` ↔ `GET /api/projects` 返回的公告 `id`；`origin_notice_json` 存快照 |

**没有共享数据库**，符合 `docs/INTEGRATION_PLAN.md` §3.2 的"不用共享数据库做集成"原则。

---

## 6. 下一步（P4 候选）

1. **招标文件上传挂到项目上**：`tender_version_id` 现为空占位，需接 OpenBidKit 既有解析链，并在解析前写入 `tender_version`（hash + 版本链）。
2. **workspace_slot 存档槽位**：支撑"多项目切换"（上游单例表 `CHECK(id=1)` 的便宜解法，见计划 §4.4）。
3. **变更公告影响分析**：把监测引擎识别出的「变更/澄清」公告绑定到项目，标注失效章节。
4. **完整安装包**：见 `docs/PHASE2-REPORT.md` §5.1（工具链下载受阻，需换环境验证）。
