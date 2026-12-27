# 构建说明（BUILD）

> 本文只讲「怎么在这台机器上产出可安装的 Windows 包」，以及两条路径的差别与原因。
> 架构与规划见 [INTEGRATION_PLAN.md](INTEGRATION_PLAN.md)，阶段验证见 `PHASE*-REPORT.md`。

---

## 1. 前置条件

| 依赖 | 用途 | 备注 |
| --- | --- | --- |
| Node.js **22** | 渲染层与 Electron 主进程 | 仓库已提供 `.nvmrc` / `.node-version`（与上游 CI 一致） |
| Python **3.10+**（建独立 venv） | 构建内置监测引擎 `engine.exe` | `vendor/monitor/.venv` 或由 `ANTS_MONITOR_PYTHON` 指定 |
| PyInstaller 6.x | 同上 | 装进监测引擎的 venv 即可 |
| **.NET 10 SDK** | 发布 Word/Open XML 助手 | `prepare-openxml-helper.cjs` 调 `dotnet publish`；`dotnet --list-sdks` 须含 `10.x` |
| Git | 导出诊断资料（`git archive HEAD`） | 需在仓库内且有提交 |
| 网络 | 首次会下载 Electron 工具链 / NSIS / NuGet 包 | 之后走缓存 |

---

## 2. 标准路径：`npm run dist:win`

```powershell
cd client
npm ci
npm run dist:win
```

该脚本等价于：

```
npm run build                                   # tsc --noEmit && vite build
node scripts/prepare-monitor-engine.cjs --platform win32 --arch x64   # PyInstaller -> packaging/monitor-engine/out/engine/engine.exe（存在性断言）
node scripts/prepare-openxml-helper.cjs --platform win32 --arch x64
node scripts/prepare-diagnosis-source.cjs       # git archive HEAD -> resources/diagnosis-source
electron-builder --win --x64                    # dir -> rcedit 盖章 -> NSIS 安装包
```

产物：`client/release/AntsClouds-<version>-win-x64.exe`

`dist:mac` 同理：先在当前 macOS 宿主架构原生构建引擎（`--platform darwin`，PyInstaller 不支持交叉编译；x64 用 `macos-15-intel`、arm64 用 `macos-15`），再 `electron-builder --mac --<宿主 arch>`。通用 `dist` 也先走 `prepare-monitor-engine.cjs`。
`prepare-monitor-engine.cjs` 的参数：`--platform win32|darwin|linux`、`--arch x64|arm64`、`--python <解释器>`；Python 解释器也可用环境变量 `BIDMONITOR_PYTHON` 指定。目标平台/架构必须等于宿主，否则直接失败。缺少 PyInstaller 时先执行 `python -m pip install -r vendor/monitor/requirements.txt pyinstaller`。

**前提**：账户已提权，或已开启 Windows「开发者模式」。原因见 §3。

---

## 3. 未提权路径：`packaging/win-dist.ps1`

```powershell
pwsh -File packaging/win-dist.ps1          # 完整构建
pwsh -File packaging/win-dist.ps1 -SkipPrep  # 仅重打安装包
```

**产出与边界（与 `npm run dist:win` 对齐）**：在 `client/` 下执行（脚本自行切到 `client/`），产物为 `client/release/win-unpacked/蚁创云智慧标书系统.exe` 与 `client/release/AntsClouds-<version>-win-x64.exe`（NSIS 安装包）。两条路径都是 **unsigned**、都**不构建/不发布 MSI**（WiX 1252 无法编码中文产品名，暂不发布），ZIP 仅由 `release.yml` 的 Windows job 产出；`win-dist.ps1` 不生成 `SHA256SUMS-windows-x64.txt` 也不上传 Release，需按 [CODE-SIGNING-POLICY.md](CODE-SIGNING-POLICY.md) 自行生成校验和。

### 为什么需要它

`electron-builder --win` 默认会下载 `winCodeSign` 工具链并解包。该归档**内含 macOS 符号链接**，未提权账户创建符号链接会被拒绝：

```
ERROR: Cannot create symbolic link : 客户端没有所需的权限 :
  ...\Cache\winCodeSign\<hash>\darwin\10.12\lib\libcrypto.dylib
```

并且该缓存目录名**每次运行都随机**（实测 `552081943` / `578623487` / `771…` / `825597771` / `456652359`），
所以「预热缓存」无效 —— 必须绕开这一步，而不是修补缓存。

### 绕法做了什么（三步，等价产出）

1. `--config.electronDist=node_modules/electron/dist`：复用已解包的 Electron，省掉 electron zip 下载；
2. `--dir` + `--config.win.signAndEditExecutable=false`：跳过 rcedit → 不再需要 winCodeSign；
3. 用 winCodeSign 归档里**已存在的** `rcedit-x64.exe` 自行盖章（产品名/版本/公司/版权/图标），
   再 `--prepackaged` 用已就绪目录打 NSIS 安装包。

不写「盖章」那一步会得到元数据为 `Electron` / `GitHub, Inc.` / `41.10.2` 的可执行文件 —— 见 §5 对照表。

---

## 4. 安装包里应包含什么（验收清单）

安装后 `<安装目录>\resources\` 下必须有：

| 路径 | 内容 | 缺失后果 |
| --- | --- | --- |
| `app.asar` | 渲染层 + 主进程 | 应用无法启动 |
| `monitor\engine\engine.exe`（+ `_internal`） | 内置监测引擎（约 52.7 MB） | 「商机监测」页显示引擎启动失败 |
| `openxml-tools\win32-x64\openxmlhelper.exe` | Word/OpenXML 助手（约 111.8 MB） | 标书导出 Word 失败 |
| `diagnosis-source\source.zip` + `VERSION` | 空转诊断资料（约 15.9 MB） | 启动日志出现 `[diagnosis-source] 同步诊断资料失败` |
| `agent-tools\win32-x64` | Pi Agent 命令工具 | Agent 任务不可用 |

安装目录默认 `%LOCALAPPDATA%\Programs\antsclouds-bidding`（由 `package.json` 的 `name` 决定；
中文产品名不匹配 electron-builder 的 ASCII 正则，会回落到 `name`）。

用户数据目录为 `%APPDATA%\蚁创云智慧标书系统`（由**根级** `productName` 决定，`build.productName` 不参与运行时）。

---

## 5. 盖章前后对照（判断是否成功的最快方法）

```powershell
(Get-Item "release\win-unpacked\蚁创云智慧标书系统.exe").VersionInfo
```

| 字段 | 未盖章 | 正确盖章 |
| --- | --- | --- |
| ProductName | Electron | 蚁创云智慧标书系统 |
| FileVersion | 41.10.2 | 0.1.0 |
| CompanyName | GitHub, Inc. | AntsClouds contributors |
| LegalCopyright | Copyright (C) 2015 GitHub, Inc. | 上游作者 + 整合声明 |

---

## 6. 内置监测引擎（单独重建）

`npm run dist:win` / `dist:mac` / `dist` 已自动重建引擎，无需单独执行；只改引擎时可单独重建（改了 `vendor/monitor` 后必须重建，否则安装包里仍是旧的）：

```powershell
# 推荐：带宿主机平台/架构校验与存在性断言（Windows 下可用 BIDMONITOR_PYTHON 指定构建用 venv）
$env:BIDMONITOR_PYTHON = 'E:\path\to\venv\Scripts\python.exe'
node client/scripts/prepare-monitor-engine.cjs --platform win32 --arch x64

# 或直接调用底层脚本（无架构校验）
python packaging/monitor-engine/build.py
```

产物 `packaging/monitor-engine/out/engine/`（Windows 实测约 82.9 MB，含 `engine.exe`），由 `client/package.json` 的
`build.win/mac.extraResources` 复制进安装包。

发布工作流 `.github/workflows/release.yml` 在 Windows / macOS 每个架构 job 中都会：安装 `vendor/monitor/requirements.txt` 与 `pyinstaller` → 运行 `npm run prepare-monitor-engine -- --platform <p> --arch <a>` → 断言 `out/engine/engine.exe`（Windows）或可执行 `out/engine/engine`（macOS）存在，之后才交给 electron-builder。`monitor-ci.yml` 的 `monitor-engine-linux` job 与新增的 `client-pr-ci.yml` 也会在 ubuntu 上用同一脚本做 PyInstaller 构建验证。

---

## 7. 代码签名（当前暂缓，unsigned 构建）

**当前策略：签名暂缓。** 发布工作流显式设置 `CSC_IDENTITY_AUTO_DISCOVERY=false`，Windows/macOS 产物均为 **unsigned**；`release.yml` 不再调用 `sign-windows.yml`。每个 Release 由构建 job 生成并上传校验和：`SHA256SUMS-windows-x64.txt`（`*.exe/*.zip`；MSI 因 WiX 1252 无法编码中文产品名暂不发布）、`SHA256SUMS-macos-x64.txt` 与 `SHA256SUMS-macos-arm64.txt`（各自的 `*.dmg/*.zip`），可用 `sha256sum -c SHA256SUMS-*.txt`（macOS：`shasum -a 256 -c ...`）核对。详见 [CODE-SIGNING-POLICY.md](CODE-SIGNING-POLICY.md)。

未来启用签名时（用户批准后）：保留的手工入口是 `.github/workflows/sign-windows.yml`（SignPath，见 [SIGNPATH-APPLICATION.md](SIGNPATH-APPLICATION.md)），或取得代码签名证书（OV/EV，私钥在硬件 token 或云 HSM）后手工执行：

```powershell
# 1) 证书装入系统「个人」证书库后，查指纹：
Get-ChildItem Cert:\CurrentUser\My | Where-Object { $_.HasPrivateKey } | Select Subject, Thumbprint

# 2) 对主程序与安装包签名：
pwsh -File packaging/sign.ps1 -SignThumbprint "<指纹>"
```

`sign.ps1` 会自动定位 Windows Kits 的 `signtool.exe`（本机已具备），对
`release/win-unpacked/*.exe` 与 `release/AntsClouds-*.exe` 做 SHA256 + RFC3161 时间戳签名。
云 HSM（DigiCert KeyLocker / Azure Artifact Signing）请用其官方工具，不走本脚本。

启用签名后需要同步更新发布工作流（移除 `CSC_IDENTITY_AUTO_DISCOVERY=false` / 接入 SignPath 或证书步骤），并在 Release 中说明签名范围与校验和。证书购买渠道与 OV/EV 取舍见 [AUDIT.md](AUDIT.md) 与 §8。

---

## 8. 已知限制

1. **签名暂缓（unsigned）**：安装包 `AuthenticodeStatus = NotSigned`，Windows 会提示未知发布者；完整性靠 Release 附带的 `SHA256SUMS-*.txt` 校验。未来启用签名按 §7。
2. **图标已接入正式 LOGO**：`images/logo.png` 生成的 `client/assets/icon_*`（`icon.ico`/`icon.icns`/多尺寸 png），换图重跑 `packaging/gen_icons.py` 再打包。
3. **macOS 未在本地验证**：配置已就位（`build.mac.extraResources` 含引擎，release 工作流在 macos-15-intel / macos-15 上原生构建对应架构引擎）；本地无 macOS 环境，macOS 构建只能由 CI 验证。.NET 助手需 .NET 10 SDK。
4. **`npm run dist:win` 在未提权机器上会在 electron-builder 阶段失败**，用 §3 的脚本。
