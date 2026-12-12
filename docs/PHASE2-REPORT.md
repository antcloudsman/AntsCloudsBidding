# Phase 2 执行报告（引擎打包与产品化）

> 仓库：<https://github.com/antcloudsman/AntsCloudsBidding>
> 执行时间：2026-12-13　环境：Windows / Python 3.12.10 / PyInstaller 6.22.3 / Electron 41.10.2
> 结论：**内置引擎已能脱离 Python 运行**（冻结态端到端验证通过）；产品标识与更新源已改为本产品。
> **未完成**：完整安装包构建（工具链下载受阻，见 §5）、`bid_project` 项目流水线（顺延至下一步）。

---

## 1. 内置引擎打包【已完成并验证】

### 1.1 产物与命令

| 文件 | 作用 |
| --- | --- |
| `packaging/monitor-engine/engine_entry.py` | 冻结点入口，一个可执行文件两种用法：`engine serve --port N` / `engine manage <子命令>` |
| `packaging/monitor-engine/build.py` | 构建脚本（PyInstaller `--onedir`），产物 `packaging/monitor-engine/out/engine/`，**52.7 MB** |

**为什么放在 `packaging/` 而不是 `vendor/monitor/`**：`vendor/monitor` 是 BidMonitor-AI 的原样副本，季度合并上游时不应携带本地补丁。新增文件放仓库侧，`vendor/monitor` 保持 100% 未改动。

### 1.2 关键构建参数（都有具体原因）

| 参数 | 原因 |
| --- | --- |
| `--onedir` | `--onefile` 每次启动解压 1–2s，而引擎是长驻子进程；onefile 杀软误报率更高 |
| `--collect-submodules apps` | `collectors/registry.py` 等存在动态导入，静态分析覆盖不到 |
| `--collect-submodules uvicorn/starlette/anyio` + `--hidden-import uvicorn.protocols.http.h11_impl` | uvicorn 按字符串导入协议/事件循环实现，不收集则冻结后启动即失败 |
| `--add-data <file>;<父目录>` | **PyInstaller 6.x 的目标一律按目录处理**：单文件若指到文件名会多套一层同名目录，运行时报 `PermissionError` / `IsADirectoryError`（本轮真实踩到，见 §4） |

### 1.3 验证证据（实测）

**a. 冻结引擎自身**

```
engine.exe --help                      → 正确打印用法（UTF-8）
engine.exe nope                        → exit 2 + 用法到 stderr
engine.exe serve --port 8798           → GET /api/health 200
  {"app":"bidmonitor-workbench","version":"2.3.1","ready":true,"library_read_only":false}
```

**b. sidecar 驱动冻结引擎（不给任何 python 解释器）**

```
RUNNER: E:\...\monitor\engine\engine.exe
STATUS: ready  VERSION: 2.3.1  USER: antsclouds-engine
notice_types: 16
created id len: 64          （经 CSRF 保护的 POST /api/projects 写入成功）
search total: 1  first title: P2 冻结引擎验证项目
FROZEN OK
```

这条链路同时覆盖了最容易被忽略的一环：**账号初始化走 `engine.exe manage create-user`**（不是 `python -m …`），说明冻结态的管理子命令可用。

**c. dev 模式回归**（重构运行器解析后）

```
engine bar text: 监测引擎运行中 · 版本 2.3.1
result head: 共 3 条公告
```

### 1.4 sidecar 的形态解析（本轮改造）

`resolveRunner()` 现在返回统一描述，两种形态命令行严格区分：

| 形态 | 触发条件 | 服务命令 | 管理命令 |
| --- | --- | --- | --- |
| frozen | `<root>/engine/engine.exe` 或 `<root>/engine.exe` 存在且未指定 `ANTS_MONITOR_PYTHON` | `engine.exe serve --port N` | `engine.exe manage …` |
| python | 其余情况（venv 或 PATH） | `python run_workbench.py --no-browser --port N` | `python -m apps.workbench.bidmonitor_workbench.manage …` |

---

## 2. 产品化标识【已完成】

| 项 | 原值 | 现值 |
| --- | --- | --- |
| `build.appId` | `com.yibiao.openbidkit` | `com.antsclouds.bidding` |
| `build.productName` | 易标投标工具箱 | 蚁创云智慧标书系统 |
| `build.artifactName` | `Yibiao-${version}-…` | `AntsClouds-${version}-…` |
| `build.copyright` | `Copyright © 2026 mark` | 保留原作者 + 整合部分声明（AGPL 归属要求） |
| `preload` 的 `appName` | 易标投标工具箱 | 蚁创云智慧标书系统 |

安装包 `extraResources` 已加入引擎（win 与 mac 各一条）：

```json
{ "from": "../packaging/monitor-engine/out/engine", "to": "monitor/engine", "filter": ["**/*"] }
```

与 sidecar 的解析路径一致：`process.resourcesPath` + `monitor` + `engine/engine.exe`。

---

## 3. 一个必须修的安全问题：自动更新指向了上游【已修】

原版 `updateService.cjs` 与 `configStore.cjs` 硬编码上游：

```js
GITHUB_RELEASE_API = 'https://api.github.com/repos/FB208/OpenBidKit_Yibiao/releases/latest'
GITHUB_PROVIDER_OPTIONS = { owner: 'FB208', repo: 'OpenBidKit_Yibiao' }
CLOUDFLARE_RELEASE_BASE_URL = 'https://openbidkit-oss.agnet.top/release'
ATOMGIT_… = 'https://atomgit.com/FB208/OpenBidKit_Yibiao'
默认 update_channel = 'atomgit'            // 走上游镜像
asset 正则 /^Yibiao-(.+?)-(?:win-x64\.exe|…)$/
```

**后果**：本产品会把**上游的安装包**当更新下发（默认通道正好是上游 AtomGit 镜像）。

处理（最小必要改动）：

- GitHub 三处常量 → `antcloudsman/AntsCloudsBidding`；
- Cloudflare / AtomGit 常量置空，并新增 `SUPPORTED_UPDATE_CHANNELS = new Set(['github'])`，
  `normalizeUpdateChannel()` 把任何非 github 值**钳制为 github**；`getUpdateChannel()` 的兜底同样改为 github；
- `configStore.cjs`：`updateChannels = ['github']`、`update_channel` 默认 `'github'`；
- 清理旧安装包的资产正则同时接受 `AntsClouds-` 与 `Yibiao-` 前缀（历史文件也能清掉）。

**这是本仓库第一处「有意偏离上游」的既有文件改动**，已在代码注释标注 `【整合差异】`，季度合并时需保留。渲染层无频道路由引用，用户无感。

---

## 4. 本轮踩到的两个具体坑（已修，供团队参考）

### 4.1 PyInstaller `--add-data` 的目标是目录

第一次构建后，`_internal/.../storage/prefectures.json` 变成了**目录**（里面才是文件），冻结引擎启动即：

```
PermissionError: [Errno 13] Permission denied: '…\_internal\…\storage\prefectures.json'
```

修法：单文件的 dest 指向其**父目录**；目录型数据（`web/`）dest 指向自身。已在 `build.py` 注释说明。

### 4.2 中文控制台编码

`engine.exe` 默认按 GBK 输出，而 sidecar 按 UTF-8 解码 → 错误信息变乱码。已在 `engine_entry.py` 里 `stream.reconfigure(encoding='utf-8')` 统一。

---

## 5. 未完成项（不掩盖）

### 5.1 完整安装包未能在本机构建成功

`electron-builder --win --dir` 运行约 45 分钟无产物、CPU 仅 1.19s、无缓存文件 —— 卡在**首次构建需下载工具链**（本机到 GitHub/镜像约 20–45 KB/s）。已终止并清理 `client/release/`。

**已完成的替代验证**：引擎解析路径、`extraResources` 的 from/to 与 sidecar 解析路径一致（静态核对），且「冻结引擎 + sidecar」的运行时链路实测通过。

**待办**：在有工具链缓存或网络更好的机器上跑 `npm run dist:win`，核对 `resources/monitor/engine/engine.exe` 存在并启动验证。注意 `dist:win` 还会执行 `prepare-openxml-helper`（需 .NET 10）与 `prepare-agent-tools`。

### 5.2 `bid_project` 项目主档顺延

原计划本轮一并实现，因打包排障耗时顺延。设计仍按 `docs/INTEGRATION_PLAN.md` §3.1 / §4.4：
schema 末尾追加（不碰 v1→v46 链）、`workspace_slot` 存档槽位、字段对齐实测公告项。

### 5.3 图标仍是占位

`client/assets/icon.ico`、`icon.icns`、`icon_256.png` 仍为上游图标；按约定待设计方出图后替换。

---

## 6. 本轮退出条件核对

| # | 条件 | 状态 |
| --- | --- | --- |
| 1 | 引擎可脱离 Python 运行 | ✅ 冻结态端到端（含 manage 建账号） |
| 2 | 打包配置接线 | ✅ win/mac extraResources + 路径一致 |
| 3 | 产品标识统一 | ✅ appId/productName/artifactName/appName |
| 4 | 不向上游取更新 | ✅ 常量重定向 + 通道钳制 |
| 5 | 既有功能不回归 | ✅ `npm run build` exit 0；dev 模式引擎 ready |
| 6 | 完整安装包 | ⏸ 受工具链下载阻塞（§5.1） |
