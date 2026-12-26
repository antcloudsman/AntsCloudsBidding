# BidMonitor 监测引擎在 AntsCloudsBidding 中的架构位置（2026-12-26）

上游仓库 `zhiqianzheng/BidMonitor-AI`（本目录的独立源）在整合工程
[`antcloudsman/AntsCloudsBidding`](https://github.com/antcloudsman/AntsCloudsBidding) 中以
[`vendor/monitor/`](https://github.com/antcloudsman/AntsCloudsBidding/tree/main/vendor/monitor)
子目录形式内置，不是独立部署的产品仓库。

- 壳侧：`client/`（Electron Main/preload + React Renderer）、`openxmlhelper/`、`analytics/`、`sql/` 等（OpenBidKit 来源区，AGPL-3.0）。
- 监测引擎：`vendor/monitor/`（Python 3.10+ / FastAPI 工作台；BidMonitor-AI 来源区，保留原 MIT/AGPL 归属 `THIRD-PARTY-MIT.txt`）。
- 跨区规则（根 `AGENTS.md`）：两个来源区不得直接 import 对方源码；只能经 localhost HTTP / IPC 或共享文件契约。
- 进程装配：`client/electron/services/bidMonitorSidecar.cjs` 负责定位/启动/健康检查/登录/会话/CSRF/端口协商与 `window.yibiao.bidmonitor.*` 转发；`client/src/features/bidmonitor/` 是统一壳内的 React 页面。
- 数据边界：监测侧独立 SQLite（`bids.db`、`awards.db`、`security.db`、`alerts.db` 等，位于 `vendor/monitor` 数据目录/`BIDMONITOR_WORKBENCH_HOME`）；标书侧 `yibiao.sqlite`；壳体只在 `bid_project.origin_notice_json` 存公告快照 + `source_key` 引用。
- 能力降级：sidecar 不可用不影响标书侧，标书侧故障也不阻断监测采集。
- 历史中标/贵州采集/限流告警/Docker/浏览器 pin 的改动都归 `vendor/monitor/`；统一壳产品 UI 改在 `client/src/features/bidmonitor/`，Python 工作台 `web/` 仅作 fallback/排障直连。
- 联合开发：在 AntsCloudsBidding 根仓库建分支/PR，并运行根仓库新增的 `monitor-ci.yml`（Ubuntu/Windows 上执行 `vendor/monitor` 单测、Compose 校验与发布校验）；不再使用此前误建的独立 `BidMonitor-AI-team` 仓库。
