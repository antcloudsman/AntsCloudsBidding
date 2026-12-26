# AntsCloudsBidding 架构中的监测引擎与本次变更位置（2026-12-26）

## 1. 仓库与模块边界

`antcloudsman/AntsCloudsBidding` 是整合工程（monorepo），不是单一 BidMonitor 仓库：

- **统一壳 / 标书侧**：`client/`（Electron Main + preload + React Renderer）、`openxmlhelper/`、`sql/`、`analytics/`、`scripts/`、`tools/` 属于 OpenBidKit 来源区（AGPL-3.0）。
- **监测引擎（本次变更所在）**：`vendor/monitor/` 来自 BidMonitor-AI（原 MIT，并入后保留 `THIRD-PARTY-MIT.txt`），是独立 Python 3.10+ / FastAPI 工作台，拥有自己的 `apps/`、`tests/`、`deploy/`、`docker/`、`docs/` 与独立 SQLite 数据目录。
- **跨区规则**（根 `AGENTS.md`）：两个来源区不得直接 `import` 对方源码；只能通过 **localhost HTTP / IPC 转发** 或 **共享文件契约**。标书侧不直接读写监测侧数据库。

## 2. 运行时装配

```text
Electron 主进程 (client/electron)
  └─ services/bidMonitorSidecar.cjs
       ├─ 开发态 monitorRoot = <repo>/vendor/monitor（或打包后的 extraResources/monitor）
       ├─ 启动 vendor/monitor 的 Python 工作台（headless，动态端口）
       ├─ 轮询 /api/health → {"app":"bidmonitor-workbench","ready":true,"version":"2.3.1"}
       ├─ 管理管理员初始化（manage.py init-admin）、登录 /api/auth/login、持有 cookie + CSRF
       └─ 把 window.yibiao.bidmonitor.* 的 IPC 请求转发到 sidecar localhost HTTP

React Renderer (client/src/features/bidmonitor 等)
  └─ 只通过 preload window.yibiao / sidecar API 访问监测能力

监测引擎自身（vendor/monitor）
  ├─ apps/workbench/bidmonitor_workbench/api.py     HTTP / 认证 / 采集 / 分析接口
  ├─ visitors/collectors/                          省级/全国来源、浏览器、解析
  ├─ storage/                                      独立工作台 SQLite（bids.db）
  ├─ awards.py + awards.db                         历史中标公告/供应商/金额分析（独立库）
  ├─ collection_ops.py                             贵州 Profile 调度、指标、限流告警
  ├─ web/                                          监测引擎自带静态管理页（fallback/排障直连）
  └─ deploy/ docker/ tests/ docs/                  引擎独立部署、容器与测试
```

**数据边界**：
- 标书侧权威存储：`client` 的 `userData/workspace/yibiao.sqlite`（`bid_project` 等，schema 以壳体为准）。
- 监测侧权威存储：`vendor/monitor` 的 `bids.db`、`awards.db`、`security.db`、`alerts.db` 等（路径由 `paths.py`/`BIDMONITOR_WORKBENCH_HOME`/`BIDMONITOR_AWARDS_DB` 决定）。
- 壳体只在 `bid_project.origin_notice_json` 存公告快照 + `source_key` 引用；**不共享监测侧 SQLite**。
- 能力降级：监测引擎不可用不应阻断标书侧；标书侧失败也不应让监测采集停止。

## 3. 本次变更应落在哪里

历史招标信息采集（含贵州全域、历史中标分析、限流告警、Docker 运行时、浏览器依赖）全部是 **监测引擎 `vendor/monitor/` 的能力**，不是独立的新产品仓库：

- `vendor/monitor/apps/workbench/bidmonitor_workbench/collectors/*`：省级/全国采集、贵州交易采集器、浏览器/代理/详情解析。
- `vendor/monitor/apps/workbench/bidmonitor_workbench/collection_ops.py` + `collectors/collection.py`：贵州 Profile 调度（trade-52 10min/3页、gov-52 15min/2页）、限流/冷却、告警、指标。
- `vendor/monitor/apps/workbench/bidmonitor_workbench/awards.py`：历史中标库（浙江源 + 贵州源），贵州 ZCY 需首页预热会话/Cookie/浏览器头 + 节流 + 429/验证码冷却。
- `vendor/monitor/apps/workbench/bidmonitor_workbench/web/*`：监测引擎自带静态页（含贵州采集监控、中标分析）；统一壳的产品 UI 仍在 `client/src/features/bidmonitor/`，通过 sidecar API 接入，不应直接把 Python 静态页 iframe 进 React 壳。
- `vendor/monitor/docker/Dockerfile` + `deploy/browser-requirements.lock`：Chromium/ChromeDriver apt snapshot 硬 pin、Selenium hash lock、宿主 Clash 代理构建。
- `vendor/monitor/tests/*`：引擎单元测试/浏览器回归/发布清单检查；远端 CI 应作为 AntsCloudsBidding 根仓库的新增 `monitor-ci.yml` 工作流运行（或按项目约定并入根 CI），而不是仅存在独立 `BidMonitor-AI-team` 仓库。

## 4. 上游纪律（继续开发前必须遵守）

- `client/electron/services/*.cjs`、`sql/workspace_schema.sql` 的既有 v1→v46 链**不改**；新增走「壳体新目录 + schema 末尾追加」。
- 修改 `client/` 必先读 `client/开发说明.md`；Renderer 不直接访问 Node/fs/ipcRenderer，只走 `window.yibiao`。
- `vendor/monitor/` 内部按监测引擎自己的 `README`/测试规则维护；跨区依赖只能进程边界/共享文件契约。
- 两份 AGPL/MIT 归属（根 `NOTICE`、`vendor/monitor/THIRD-PARTY-MIT.txt`）必须保留；对外网络服务按 AGPL-3.0 §13 提供根仓库完整对应源码。

## 5. 之前的误操作与纠正

- 此前在 `antcloudsman/BidMonitor-AI-team` 新建了独立私有仓库并推送了 Wave0-3 的监测引擎改动；这不符合整合工程架构。
- 纠正：把同一份监测引擎源码同步到 `AntsCloudsBidding/vendor/monitor/` 的分支 `feat/guizhou-awards-monitor`，在 AntsCloudsBidding 根仓库新增 `monitor-ci.yml` 运行引擎测试/发布校验，由 AntsCloudsBidding 作为联合开发与 CI 的权威仓库；`BidMonitor-AI-team` 仅作为误建的临时仓库清理/归档，不再作为开发入口。
