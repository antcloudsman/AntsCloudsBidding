# Phase 1 执行报告（统一壳 MVP）

> 仓库：<https://github.com/antcloudsman/AntsCloudsBidding>
> 执行时间：2026-12-12/13　环境：Windows / Electron 41.10.2 / Python 3.12.10
> 结论：**P1 退出条件达成** —— 一个程序、一个窗口，标书侧既有功能与监测侧标讯视图并存；监测引擎由 Main 侧托管，Renderer 不接触端口/账号/HTTP。

---

## 1. 交付内容

### 1.1 Main 侧（Electron）

| 文件 | 职责 |
| --- | --- |
| `client/electron/services/bidMonitorSidecar.cjs` | 引擎进程与账号全生命周期：路径解析、空闲端口分配、`spawn`、`/api/health` 就绪轮询、建账号、登录、Cookie/CSRF 保持、401 自动重登、403-CSRF 刷新、日志落盘、优雅关闭 |
| `client/electron/ipc/bidMonitorIpc.cjs` | 6 条业务通道 + 原文链接协议白名单（仅 http/https） |
| `client/electron/ipc/index.cjs` | 服务创建、IPC 注册、`closeServices()` 纳入关闭序列（+9 行） |
| `client/electron/preload.cjs` | 暴露 `window.yibiao.bidmonitor`（6 方法 + `onStatus`），`appName` 改为「蚁创云智慧标书系统」 |

**可测性设计**：`bidMonitorSidecar` 额外返回 `request(method, path, body)` 通用出口，**只给 Main 侧**（例如 Phase 2 的「公告 → 投标项目」写调用），不经 preload 暴露给 Renderer。

### 1.2 Renderer 侧

| 文件 | 变更 |
| --- | --- |
| `src/features/bidmonitor/pages/BidMonitorPage.tsx` | 标讯视图：引擎状态条（含日志展开）、关键词/公告类型/发布时间筛选、分页列表、打开原文 |
| `src/shared/types/bidMonitor.ts` | 引擎状态、检索参数、公告项、响应、采集状态、meta 的类型（**字段取自实测响应**） |
| `src/shared/types/navigation.ts` | `SectionId` 增 `'bid-monitor'` |
| `src/shared/types/{index,ipc}.ts` | 类型导出 + `YibiaoBridge.bidmonitor` |
| `src/app/menuConfig.ts` | 一级菜单「商机监测」（无子项 → 直达页面） |
| `src/app/AppRouter.tsx` | `case 'bid-monitor'` |
| `src/components/Sidebar.tsx` | `RadarIcon` + 图标映射（`Record<SectionId,…>` 编译期强制补全） |
| `src/styles/feature-bid-monitor.css` + `styles.css` | 页面样式，只用 `tokens.css` 变量，`bm-` 前缀 |
| `analytics/dashboard/public/src/pages/traffic.js` | 埋点路由中文名补 `'bid-monitor': '商机监测'`（上游 AGENTS.md 要求同步） |

**未改上游核心**：`client/electron/services/*`（除新增文件）、`sql/workspace_schema.sql`、既有 IPC 业务逻辑均零改动，符合「上游零改动优先」。

---

## 2. 验证证据（全部实测，非推断）

### 2.1 静态校验

| 项目 | 结果 |
| --- | --- |
| `node --check` 四个 `.cjs` | 全部 exit 0 |
| `npm run build`（`tsc --noEmit && vite build`） | **exit 0**，8.73s，仅上游既有 chunk 体积告警 |

### 2.2 引擎与账号（纯 Node 集成，`_stage/p1-smoke.cjs`）

```
[status] starting 5982 → [status] ready 5982
start(): {"status":"ready","version":"2.3.1","user":"antsclouds-engine"}
meta keys: projects, details_ready, leads, stages, due, members, regions, sources,
           notice_types, stage_options, industries, categories, runs, collection,
           schedule, source_access, source_access_revision, uptime_seconds,
           library_read_only, source_config, source_configs, source_sectors,
           source_industry_sectors, scope, timezone
search:  keys = total, items, limit, offset, availability, checked_at, deadline_timezone
```

引擎日志证明登录链路真实走通（**先 401 再 200**，说明"无账号 → 建账号 → 重登"生效）：

```
POST /api/auth/login status=401 → (create-user) → POST /api/auth/login status=200 → GET /api/auth/me status=200
```

### 2.3 真实应用端到端（Electron + preload + IPC + Python）

`_stage/p1-e2e.cjs`（真实 Electron 进程，隐藏窗口加载 `dist/index.html`）：

| 断言 | 结果 |
| --- | --- |
| `typeof window.yibiao.bidmonitor.getStatus` | `function` ✅ |
| `getStatus()` 初始 | `{"status":"stopped",...}` ✅ |
| `start()` 经 IPC 触达引擎 | `ready`，`version 2.3.1`，`user antsclouds-engine` ✅ |
| `search({limit:3})` | 返回实测结构 ✅ |
| `getMeta()` | `notice_types` 16 项 ✅ |
| `openOriginal('file:///…')` | `{"success":false,"message":"仅支持打开 http/https 链接"}` ✅ |
| 账号文件 cipher | `safeStorage`（系统钥匙串加密生效）✅ |

### 2.4 真实 UI（CDP 操作运行中的应用）

```
sidebar contains 商机监测: true
click: CLICKED
page heading contains 招标公告监测: true
engine bar text: 监测引擎运行中 · 版本 2.3.1
filters present: true
result head: 共 3 条公告
```

即：菜单可见 → 点击进入 → 引擎自动启动并就绪 → 列表真实渲染出库内公告。

---

## 3. 两个环境坑（写给团队，务必知悉）

### 3.1 `ELECTRON_RUN_AS_NODE=1` 会让 Electron 退化成 Node

本机环境存在 `ELECTRON_RUN_AS_NODE=1`。直接跑 `electron .` 时报：

```
TypeError: Cannot read properties of undefined (reading 'registerSchemesAsPrivileged')
    at main.cjs:257
Node.js v24.18.0
```

**这不是代码问题**：该变量让 `electron.exe` 以纯 Node 运行，`require('electron')` 退化为路径字符串，`protocol`/`app` 全为 undefined。

处理：启动应用前清除该变量（本会话验证即如此）。若团队用某种 IDE/自动化环境继承到它，会表现为"应用一启动就崩"，请优先排查此项。

### 3.2 9222 端口在本机被占用（`bind() 0x271D` = WSAEACCES）

CDP 调试端口 9222 无法绑定，换 19222 正常。若后续做 UI 自动化，端口需可配置。

---

## 4. P1 退出条件核对

| # | 条件 | 状态 |
| --- | --- | --- |
| 1 | 一个程序启动，统一窗口 | ✅ 真实启动，主进程无报错 |
| 2 | 监测侧出现在统一导航且可进入 | ✅ CDP 验证 |
| 3 | Renderer 不接触 HTTP/端口/账号 | ✅ 只有 `window.yibiao.bidmonitor` 业务方法 |
| 4 | 引擎随应用托管（启动/就绪/关闭） | ✅ 惰性启动、`closeServices()` 纳入退出序列 |
| 5 | 单机认证打通（D14 不砍多角色） | ✅ 专用账号 `antsclouds-engine` + safeStorage 存储 |
| 6 | 上游核心零改动 | ✅ 仅新增文件 + 4 处必要接线 |

---

## 5. 已知限制（P2 处理，不掩盖）

1. **打包未做**：开发态依赖 `vendor/monitor/.venv`（由 `ANTS_MONITOR_PYTHON`/`ANTS_MONITOR_ROOT` 可覆盖）。安装包内置引擎（PyInstaller `--onedir` + `extraResources`）属 P2，当前 `resolvePython()` 已预留 `resources/monitor/engine/engine.exe` 分支但**未产出**。
2. **只读视图**：本阶段只有列表/筛选/打开原文；建档、转线索、采集配置均为 P2 及以后。
3. **端口占用失败即报错**：`getCollectionStatus`/`search` 依赖引擎就绪，未做离线缓存。
4. **未改 `package.json` 的 `productName`**：安装包显示名仍是上游名称，属打包阶段一并改（避免与 `appId`/用户数据目录迁移耦合）。
5. **`client/assets/icon_256.png` 仍为上游图标**：按用户要求图标后期自设计，替换后再改打包图标。

---

## 6. P2 建议入口

1. **打包 spike**：PyInstaller `--onedir`（`--collect-submodules collectors`、`--add-data` 带 `extra_sources.json`/`priority_channel.json`/`prefectures.json`/`web`），产出后验证 `resolvePython()` 的 packaged 分支。
2. **`bid_project` 项目主档**：schema 末尾追加（不碰 v1→v46 链），字段对齐实测的公告项。
3. **建档动作**：`POST /api/projects` → 生成 `bid_project` + `origin_notice_json` 快照 + `source_key`。
4. **产品名落地**：`package.json` 的 `productName`/`appId`、`appName`、窗口标题。
