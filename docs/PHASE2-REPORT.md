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

### 5.1 ~~完整安装包未能在本机构建成功~~ → **已于 2026-12-13 补验通过，见 §7**

首次尝试时 `electron-builder --win --dir` 运行约 45 分钟无产物、CPU 仅 1.19s、无缓存文件 —— 卡在首次构建需下载工具链（当时到 GitHub 约 20–45 KB/s）。后在同一台机器重试并改用确定性绕法成功，见 §7。

### 5.2 `bid_project` 项目主档顺延 → **已于 P3 完成，见 [PHASE3-REPORT.md](PHASE3-REPORT.md)**

### 5.3 图标仍是占位

`client/assets/icon.ico`、`client/assets/icon.icns`、`client/assets/icon_256.png` 仍为上游图标；按约定待设计方出图后替换。安装包的图标已由 `icon.ico` 盖章，因此**换图后需重新打包**。

---

## 6. 本轮退出条件核对

| # | 条件 | 状态 |
| --- | --- | --- |
| 1 | 引擎可脱离 Python 运行 | ✅ 冻结态端到端（含 manage 建账号） |
| 2 | 打包配置接线 | ✅ win/mac extraResources + 路径一致 |
| 3 | 产品标识统一 | ✅ appId/productName/artifactName/appName |
| 4 | 不向上游取更新 | ✅ 常量重定向 + 通道钳制 |
| 5 | 既有功能不回归 | ✅ `npm run build` exit 0；dev 模式引擎 ready |
| 6 | 完整安装包 | ✅ 已补验（§7）：189.5 MB 安装包，静默安装→启动→引擎 ready→卸载全通 |

---

## 7. 安装包补验（2026-12-13）

### 7.1 环境障碍与绕法

`winCodeSign` 工具链归档内含 **macOS 符号链接**，而当前账户**未提权**（`symlink: DENIED → 此操作需要管理员权限`），7-Zip 解包时报
`Cannot create symbolic link … libcrypto.dylib`，electron-builder 因此中止。且该缓存目录名每次运行都变（本轮见过
`552081943 / 573530127 / 578623487 / 761159907 / 825597771`），**补缓存无效**。

采用确定性绕法（三步，全程无需提权）：

```powershell
cd client
$dist = (Resolve-Path "node_modules\electron\dist").Path   # 复用已解包的 Electron，省掉 electron zip 下载

# 1) 出未盖章的 dir 包（跳过 rcedit，从而不需要 winCodeSign）
node node_modules\electron-builder\cli.js --win --dir "--config.electronDist=$dist" `
  "--config.win.signAndEditExecutable=false"

# 2) 本地 rcedit 盖章（winCodeSign 归档里已有的 rcedit-x64.exe）
$rcedit = "$env:LOCALAPPDATA\electron-builder\Cache\winCodeSign\552081943\rcedit-x64.exe"
& $rcedit "release\win-unpacked\蚁创云智慧标书系统.exe" --set-icon "assets\icon.ico" `
  --set-file-version 0.1.0 --set-product-version 0.1.0 `
  --set-version-string "ProductName" "蚁创云智慧标书系统" `
  --set-version-string "FileDescription" "蚁创云智慧标书系统（AntsClouds Bidding System）" `
  --set-version-string "CompanyName" "AntsClouds contributors" `
  --set-version-string "LegalCopyright" "Copyright (C) 2026 mark / yibiaoai; integration (C) AntsClouds contributors"

# 3) 由已就绪目录打安装包
node node_modules\electron-builder\cli.js --win nsis --prepackaged "release\win-unpacked" `
  "--config.win.signAndEditExecutable=false"
```

> 提权或开启 Windows「开发者模式」的机器上可直接 `npm run dist:win`，无需上述绕法。

### 7.2 盖章前后对比（证明这一步不是可选的）

| 字段 | 盖章前 | 盖章后 |
| --- | --- | --- |
| ProductName | `Electron` | `蚁创云智慧标书系统` |
| FileVersion | `41.10.2` | `0.1.0` |
| CompanyName | `GitHub, Inc.` | `AntsClouds contributors` |
| LegalCopyright | `Copyright (C) 2015 GitHub, Inc.` | 保留上游作者 + 整合声明 |

盖章后应用仍能正常启动（`asar` 完整性未破坏，页面从 `resources/app.asar/dist/index.html` 加载）。

### 7.3 产物与全链路验证

| 项 | 结果 |
| --- | --- |
| 安装包 | `client/release/AntsClouds-0.1.0-win-x64.exe`，**189.5 MB**，元数据正确 |
| 数字签名 | `NotSigned`（无证书；上游 README 亦将未签名列为已知发布约束） |
| 静默安装 | `installer.exe /S` → exit 0 |
| 安装目录 | `%LOCALAPPDATA%\Programs\antsclouds-bidding` |
| 引擎随包 | `resources\monitor\engine\engine.exe` 存在，目录 **52.7 MB**，含 `extra_sources.json`(1.89MB) 等数据文件 |
| 安装后启动 | 进程存活；CDP 读到页面正常 |
| 引擎自举 | 日志显示 `GET /api/health 200` → `POST /api/auth/login 200` → `/api/auth/me` → `/api/meta` → `/api/projects` 全 200；UI 显示「监测引擎运行中 · 版本 2.3.1」 |
| 卸载 | `Uninstall … /S` → exit 0，安装目录已移除，开始菜单无残留；用户数据保留（正常行为） |

### 7.4 本轮新修：安装目录名与用户数据目录

| 问题 | 原因 | 处理 |
| --- | --- | --- |
| 安装目录曾是 `yibiao-client`（上游包名） | electron-builder `getWindowsInstallationDirName()` 只在产品名匹配 `^[-_+0-9a-zA-Z .]+$` 时才用产品名，中文名落回 `sanitizedName`(=`package.name`) | 包名 `yibiao-client` → `antsclouds-bidding`（`package.json` 与 `package-lock.json` 同步，依赖校验无缺失），安装目录随之变为 `antsclouds-bidding` |
| 用户数据目录曾是 `%APPDATA%\yibiao-client`（dev 与打包共用） | `app.getName()` 取到的是 `package.name`；`build.productName` 不参与运行时 | `client/package.json` 增加**根级** `productName` → 用户数据目录变为 `%APPDATA%\蚁创云智慧标书系统`（已实测首次运行自动创建） |

### 7.5 已知缺口（打包相关）

> **2026-12-13 补充：正式包已产出（带真实 Word 助手与诊断资料），见 §8；构建流程见 [BUILD.md](BUILD.md)。**

1. **未做代码签名**：无证书，`NotSigned`。分发前需购入代码签名证书，否则 Windows 会弹 SmartScreen 警告。
2. **本次验证构建缺两处资源**：`vendor/openxml-tools/`（.NET Word 助手）与 `vendor/diagnosis-source/` 是构建期产物，我在验证时用空目录占位以绕开 `prepare-*` 脚本；启动日志因此出现
   `[diagnosis-source] 同步诊断资料失败`。正式发布必须跑完整 `npm run dist:win`（它会执行 `prepare-openxml-helper`（需 .NET 10）与 `prepare-diagnosis-source`）。
3. **`.ico`/`.icns` 仍为上游图标**；换图后需重新打包。

---

## 8. 正式包构建（2026-12-13，含真实依赖）

### 8.1 前置：安装 .NET 10 SDK

`openxmlhelper` 的 `TargetFramework` 是 `net10.0`，本机原先只有 .NET 8 **运行时**、无 SDK：

```
dotnet --list-sdks → No .NET SDKs were found
```

用官方脚本装到用户级目录（**无需提权**）：

```powershell
Invoke-WebRequest https://dot.net/v1/dotnet-install.ps1 -OutFile dotnet-install.ps1
./dotnet-install.ps1 -Channel 10.0 -InstallDir "$env:USERPROFILE\.dotnet"   # 2.5 分钟，303 MB
```

结果：`10.0.405 [C:\Users\Administrator\.dotnet\sdk]`。

### 8.2 原样执行 `npm run dist:win` 的结果

前三步全部通过，**唯独最后一步 electron-builder 失败**：

| 步骤 | 结果 |
| --- | --- |
| `npm run build` | ✅ exit 0 |
| `prepare-openxml-helper.cjs --platform win32 --arch x64` | ✅ 产出 `openxmlhelper.exe` **111.8 MB** + pdb |
| `prepare-diagnosis-source.cjs` | ✅ 产出 `source.zip` **15.9 MB** + `VERSION`（`0.1.0+b556fc7…`） |
| `electron-builder --win` | ❌ `Cannot create symbolic link … darwin\10.12\lib\libcrypto.dylib`（缓存目录 `456652359`） |

即：**唯一的阻塞就是 winCodeSign 解包需要符号链接权限**，与代码、依赖、网络都无关。

### 8.3 等价流程产出正式包

```powershell
pwsh -File packaging/win-dist.ps1     # 新增脚本，一条命令走完三步绕法
```

| 项 | 结果 |
| --- | --- |
| 安装包 | `client/release/AntsClouds-0.1.0-win-x64.exe`，**237.1 MB** |
| 安装后总占用 | **920.2 MB** |
| `resources\monitor\engine\engine.exe` | ✅ 52.7 MB（含数据文件） |
| `resources\openxml-tools\win32-x64\openxmlhelper.exe` | ✅ 111.8 MB，直接运行返回「缺少有效的 --workspace 目录」（助手可用） |
| `resources\diagnosis-source\source.zip` | ✅ 15.9 MB，`VERSION` = `0.1.0+b556fc7cf9b4…` |
| 静默安装 / 卸载 | ✅ exit 0 / exit 0，安装目录清除、无开始菜单残留 |
| 启动 | ✅ 进程存活；**stderr 为空**（此前占位导致的 `[diagnosis-source] 同步诊断资料失败` 已消失） |
| 引擎 | ✅ 日志 `health 200 → login 200 → auth/me → meta → projects` 全 200；UI「监测引擎运行中 · 版本 2.3.1」 |

> 注意：`diagnosis-source` 的 `VERSION` 记录的是**导出时的 HEAD**（`b556fc7`），本次构建脚本相关改动尚未提交，
> 因此下一次完整构建会更新为新的 commit —— 属预期行为。

### 8.4 交付给团队的构建入口

| 场景 | 命令 |
| --- | --- |
| 已提权 / 已开开发者模式 | `npm run dist:win` |
| 未提权 | `pwsh -File packaging/win-dist.ps1`（`-SkipPrep` 仅重打安装包） |
| 单独重建监测引擎 | `python packaging/monitor-engine/build.py` |

细节与验收清单见 [BUILD.md](BUILD.md)。
