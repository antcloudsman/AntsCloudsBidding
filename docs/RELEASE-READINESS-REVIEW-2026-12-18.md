# 上线前全量联合复审与测试报告（零幻觉版）

- **审查日期**：2026-12-18（Asia/Shanghai）
- **审查对象**：`antclouds-bidding` 0.1.0（蚁创云智慧标书系统），Git `main` @ `11bc0e0`
- **被审产物**：`client/release/win-unpacked`（r15 打包，2026-12-17 23:54 构建）+ `client/release/AntsClouds-0.1.0-win-x64.exe`（249,507,879 字节）
- **审查环境**：Windows x64；Node v24.13.0；npm 11.6.2；Electron 41.10.2（devDependency / 运行时同版本）；Python/驱动工具未参与判定
- **证据归档**：`docs/qa/release-review/`（`environment.txt`、`test-summary.json`、`runtime-probes.txt`、`security-lifecycle-probes.txt`、`npm-audit-prod-summary.json`、`qa-suite-r15.log`）
- **前序基线**：`docs/REVIEW-FULL.md`（2026-12-17 全量复审：10 高 / 23 中 / 22 低 / 1 信息，已全部标记修复）

> **口径说明**：本报告只写本轮实际执行、实际观察或实际读取源码/文件得到的事实。凡未执行的测试、未验证的利用链、外部漏洞库的结论，均在文中明确标注「未验证 / 未做利用验证 / 工具输出」。没有为了凑结论而声称已实测的内容。

---

## 一、结论摘要（先看这里）

| 维度 | 结论 |
|---|---|
| 既有 56 条复审项闭环 | **通过**：15 套专项 102 条断言 + 闭环核对 24/24（修正 1 条过期测试断言后）+ 既有回归全绿 |
| 核心功能端到端（打包产物，真实引擎/本地 DB） | **通过**：`qa-suite` 24/24（建档、门禁、版本、隔离、同步、条款库、查重、订阅、UI 布局、清理） |
| 构建 | **通过**：`npm run build`（`tsc --noEmit && vite build`）exit 0，37.5 s |
| 运行稳定性 / 数据完整性 | **通过**：优雅退出 0.2 s 无残留进程、重启后状态保持、SQLite `integrity_check=ok`、外键 0 违规、单实例锁生效 |
| 安全加固（本轮修复项运行探针） | **通过**：转图注入被阻断、登录跨源被拒、openExternal/openFile 拒绝危险路径、远程图片有界、取消不再重试 |
| **本轮新发现（未修复）** | **6 条**：1 高（API Key 明文落盘且渲染层可读）+ 1 高（依赖已知漏洞）+ 2 中（无 CSP/`sandbox:false`、更新包完整性弱）+ 2 低（签名/构建证明占位、asar 含测试文件） |
| **发布判定** | **不建议按当前 r15 直接公开发布（NO-GO for public release）**。核心功能质量达标，但需先关闭 P0 项（见第七节）：凭据保护、依赖漏洞、签名/构建证明与更新包校验。若作为**内测/内部试用包**发布，可带已知风险说明放行。 |

**一句话**：功能与数据面“能上线”，但**凭据安全和供应链安全尚未达到公开发布标准**；这三项不关闭，就不应把 r15（未签名、API Key 明文、含已知高危依赖）当作正式版发给最终用户。

---

## 二、审查范围与方法

### 2.1 本轮实际执行的动作

1. **仓库与产物核对**：`git status/log`（工作区起始干净，HEAD=`11bc0e0`）；`package.json` 版本/构建配置；`release/` 产物、`latest.yml`、`app.asar` 内容清单与体积。
2. **干净构建**：在 `client/` 重新执行 `npm run build`，exit 0（37.5 s，tsc + vite）。
3. **静态安全扫描**（在 `client/electron`、`client/src` 源码上执行 g/regex 搜索并逐处读代码）：
   - Electron 窗口安全选项（`webPreferences`、preload、沙箱、导航、`setWindowOpenHandler`、协议注册）；
   - CSP / 原始 HTML 注入点（`dangerouslySetInnerHTML`、`markdown-it` html 选项、受限 HTML 清洗器）；
   - `shell.openExternal/openPath/showItemInFolder`、`export:open-file` 等危险出口；
   - 外联域名清单、遥测代码是否停用、日志是否脱敏密钥；
   - 动态 SQL 模板插值（表/列名来源）；
   - 插件 zip 解压（adm-zip 版本与 `sanitize` 路径保护）；
   - 依赖漏洞：`npm audit --omit=dev --json --registry=https://registry.npmjs.org`（官方源成功；镜像源不支持审计接口）。
4. **打包产物全量回归**（启动 `win-unpacked\蚁创云智慧标书系统.exe --remote-debugging-port=20170`）：
   - `docs/qa/qa-suite.mjs`（CDP，24 个用例）；
   - 15 套专项脚本（`ELECTRON_RUN_AS_NODE=1` 复用同一 Electron 运行时）；
   - `docs/qa/verify-closure.cjs`（24 条闭环静态核对）与 `docs/qa/verify-h4-asar.cjs`（包内 asar 子进程执行）。
5. **运行时探针复测**：`docs/qa/runtime-s5s6/` 下 5 个探针（转图安全、取消/503 重试、JSON 修复放大、导出远程图片、200MB 头部嗅探）、`docs/qa/runtime-s7s8/login-origin-probe.mjs`。
6. **本轮新增运行态/安全/生命周期探针**（CDP 直连打包应用）：
   - 版本/桥接命名空间/渲染器隔离/CSP 存在性/控制台异常；
   - `yibiao-asset://` 路径穿越尝试、`openExternal` 非 http(s) 拒绝、`export.openFile` 拒绝 `.exe`/不存在文件、`window.open(file:)` 拒绝；
   - 工作区项目数/QA 残留/绑定工作区/订阅数/DB 状态；
   - `window.yibiao.config.load()` 是否把 API Key 交给渲染层（只统计长度与前缀，不输出值）；
   - 第二实例退出（单实例锁）；主窗口 `CloseMainWindow` 优雅退出耗时/残留进程/WAL 状态；重启后 CDP 就绪耗时、DOM 时间、内存与状态保持；
   - 复制 `yibiao.sqlite + -wal + -shm` 做只读 `PRAGMA integrity_check` / `foreign_key_check` / `user_version`；扫描工作区残留临时文件；
   - 对运行 stderr 做异常关键字扫描；核对安装包 Authenticode 签名、`latest.yml` sha512 与安装包一致性、`build-attestation.json`、asar 是否夹带测试文件、打包的 Agent 工具与 extraResources 是否齐全。

### 2.2 本轮**未**执行的内容（详见第六节）

- 未调用任何真实大模型 API（不消耗额度）：模型生成类链路（目录生成/正文生成/生图）本轮只做代码级核对，**未做真实模型端到端**。
- 未做 macOS / Linux 构建与实机运行验证（本机 Windows x64）。
- 未执行 NSIS 安装器的安装/卸载/覆盖升级流程（验证的是 `win-unpacked` 直接运行 + 安装包文件完整性与元数据）。
- 未做真实招标平台登录/附件下载网络链路验证（仅本地同源校验逻辑与探针）。
- 未做漏洞利用验证（npm audit 为漏洞库比对；是否可利用取决于调用路径）。
- 未做外部渗透测试/代码签名验证（安装包未签名，无法验签）。
- 未做大规模并发/长时间稳定性（SOAK）与大文件压力回归（仅 200MB 单文件嗅探、2000 段复核性能冒烟）。

---

## 三、既有复审项闭环与本轮全量回归

### 3.1 既有 56 条（`docs/REVIEW-FULL.md`）

| 级别 | 数量 | 状态 | 本轮核对方式 |
|---|---|---|---|
| 高危 | 10 | 已修复 | `verify-closure` 24 项静态闭环 + `verify-h4/verify-h4-asar/verify-fixes/verify-policy` 等专项 + `qa-suite` |
| 中危 | 23 | 已修复 | 15 套专项脚本断言（含真实 store/事务/请求计数探针） |
| 低危 | 22 | 已修复 | `verify-s-lows` 12/12、`verify-s-lows2` 11/11 等 |
| 信息观察 | 1 | 已处理 | S2-08（project_name 写入） |
| **闭环核对** | 24 条检查 | **24/24 通过（见 3.3 说明）** | `docs/qa/verify-closure.cjs` |

### 3.2 回归结果（最终包 r15，全部实际运行）

| 套件 | 结果 | 说明 |
|---|---|---|
| `qa-suite.mjs`（CDP 端到端） | **24/24** | APP-01/02、ENG-01/02（真实监测引擎启动+公告检索 33644 条）、PROJ-01~03、CHK-01~05、VER-01、ISO-01/02、SYNC-01/02、CLAUSE-01/02、DUP-01（本地查重全链路）、SUB-01、UI-01/02、CLEAN-01 |
| `verify-s-lows2.cjs` | 11/11 | S1-03、S2-02~08、S3-06、S3-07、S6-11 |
| `verify-s-lows.cjs` | 12/12 | S1-04、S3-03/04/05、S4-7、S5-05、S6-04/08/09/10、S7-07、S8-06 |
| `verify-s12.cjs` | 3/3 | S1-02、S2-01 |
| `verify-s46.cjs` | 4/4 | S4-5、S4-6（真实 store + 内存 SQLite + 临时工作区回滚） |
| `verify-s7s8.cjs` | 7/7 | S7-04/05/06、S8-03/04/05/07 |
| `verify-s5s6.cjs` | 5/5 | S5-02/03/04、S6-06/07 |
| `verify-s3s6.cjs` | 7/7 | S3-01/02、S6-02/03、S7-03 |
| `verify-s4s6.cjs` | 5/5 | S4-4、S6-05 |
| `verify-h4.cjs` | 6/6 | H-4 子进程隔离 |
| `verify-h1h2.cjs` | 3/3 | H-1、H-2 数据保护 |
| `verify-fixes.cjs` | 12/12 | 第一轮高危修复 |
| `verify-low.cjs` | 10/10 | 低危批次（含 M-8 fail-closed） |
| `verify-policy.cjs` | 4/4 | 状态机/门禁策略 |
| `verify-round3.cjs` | 7/7 | 第三轮修复 |
| `qa-unit.cjs` | 6/6 | 工具函数单测（CDP 内） |
| **小计** | **126/126** | 24 + 102 |
| `verify-closure.cjs` | **24/24**（见 3.3） | 闭环静态核对 |
| `verify-h4-asar.cjs` | **通过** | 从 `app.asar` 内加载 isoScriptRunner：`ASAR_OK length=399 hasCallout=true` |
| 总计 | **151 项通过** | 126 + 24 + 1 |

### 3.3 测试资产问题（非产品缺陷，本轮已修测试脚本）

- 首次运行 `docs/qa/verify-closure.cjs` 得 **23/24**：唯一 FAIL 为 `M-8 敏感字段加密 + 失败关闭策略 :: UI 警告 credential-encryption-warning`。
- 核实：产品 UI 并未缺失警告，而是类名已更名为 `credential-encryption-bar`（不可用时带 `is-warning` 样式与文案，`client/src/features/credential-library/pages/CredentialLibraryPage.tsx:785-805`）。该脚本最后修改于 2026-12-15，断言快照过期。
- 本轮已将断言更新为检查 `credential-encryption-bar` + `is-warning`，重跑 **24/24**。该修改**仅涉及测试脚本**，见本次提交 diff。
- 结论：不是回归，但说明旧的静态闭环脚本存在快照漂移风险，建议后续以行为断言替代类名断言。

### 3.4 运行时探针复测（本轮新跑，非引用旧数据）

| 探针 | 本轮结果 |
|---|---|
| S5-03 转图安全（真实 Electron 窗口） | **5/5**：正常 HTML 转图 26963B；注入 `<script>/onerror/iframe` 后背景像素仍白（与正常一致）；SVG nonce 壳正常（23601B，中心像素 [216,78,29]）；SVG 内脚本无效；ExactHTML 正常（绿色 [0,170,0]） |
| S5-02 用户取消 | abort 于 307 ms，**317 ms 内 settle**，请求命中 **1 次**，错误 `AI 请求已取消`（name=AbortError） |
| S5-04 / S5-02 持续 503 | `chat`/JSON：**3 次**，8051 ms，retryableFlag=false（审查报告推断的 9 次未复现，与上一轮更正一致） |
| S5-04 JSON 修复遇 503 | **4 次**，8121 ms（修复前版实测 12 次/24.2s，本轮对当前代码复测 4 次） |
| S6-06 导出远程图片 | 25MB 无 content-length 流：**420 ms 被中止**，警告「远程图片过大（超过 20MB），已跳过」；正常 PNG 38 ms 无警告；挂起连接 **15.0 s 超时**后导出仍完成（buffer 10758B） |
| S6-07 200MB 文件头嗅探 | `detectFileFormat` = pdf，**2 ms**，RSS/heap 增长 **0 MB** |
| S8-03 登录同源 | 跨源 URL 被拒（“登录窗口只能打开与项目公告链接同源的地址”）；非 http(s) 被拒；QA 项目已清理 |
| H-4 包内执行（asar） | `ASAR_OK length=399 hasCallout=true` |

---

## 四、本轮新发现（上线前需处理）

> 编号 F-01 起为本轮**新增**发现，不在前序 56 条内。除 F-06 测试脚本外，以下均**未在本次审查中修改产品代码**。

### F-01【高｜安全 · 凭据保护】模型 API Key 明文落盘，且渲染进程可通过 `config.load` 直接读取完整明文

- **实测证据**：
  - 磁盘：`%APPDATA%\蚁创云智慧标书系统\user_config.json` 中 `api_key` 字段为明文（长度 35、以 `sk-` 开头；本报告不记录具体值）；`image_model` 等档案中也有密钥（`text_model_profiles` 6 个档案中 2 个带非空 key）。
  - 运行态（打包应用 CDP）：`await window.yibiao.config.load()` 返回 `apiKeyLen:35, startsWithSk:true, plain:true, profilesWithKey:2`。
- **代码证据**：
  - `client/electron/services/configStore.cjs:601-614` `persist()` 只是 `JSON.stringify(config)` 写文件，无任何加密；`633-652` `load()` 直接解析返回；
  - `client/electron/ipc/configIpc.cjs:5` `ipcMain.handle('config:load', () => configStore.load())`；
  - `client/electron/preload.cjs:139-141` 暴露 `config.load()`；
  - 对照：资信库敏感字段（身份证/银行账号）已在 `credentialLibraryService.cjs` 走 `safeStorage`/fail-closed（`verify-low` M-8 通过），**模型 API Key 未走同一保护**。
- **影响**：同机任意用户态进程/备份/同步目录/日志采集可读取；渲染层任何 XSS/恶意 DevTools/被篡改的 dist（asar 无完整性校验）都能直接读取并外发 API Key，产生额度盗刷。由于主窗口 `sandbox:false` 且无 CSP（F-05），纵深防御不足。
- **建议（P0）**：用 Electron `safeStorage`（或 DPAPI）加密 `api_key` 等敏感字段落盘，复用资信库的 `prefer-encrypt/encrypt-only` 策略与 fail-closed 错误码；`config:load` 仅返回掩码/`has_api_key`，真实 key 留在主进程由 `aiService` 读取；`config:save` 对占位符保留原 key。旧配置首次加载时迁移加密并清理明文。
- **验证边界**：明文落盘与渲染层可读均已实测确认；不涉及利用链复现。

### F-02【高｜供应链】生产依赖存在已知漏洞：`npm audit --omit=dev` 报 **36 项（2 critical / 19 high / 14 moderate / 1 low）**，其中 **11 个直接依赖**告警（另 cross-spawn 为 @earendil-works/pi-coding-agent 的传递依赖）

命令：`npm audit --omit=dev --json --registry=https://registry.npmjs.org`（镜像源 `registry.npmmirror.com` 的 advisories 接口 404，故改用官方源）。完整结构化结果见 `docs/qa/release-review/npm-audit-prod-summary.json`。

| 直接依赖 | 已装版本 | audit 级别 | 关键告警（工具输出摘要） | 修复可用性（audit 口径） |
|---|---|---|---|---|
| `@earendil-works/pi-coding-agent` | 0.80.10 | **critical** | 经 cross-spawn/glob/minimatch/semver/undici 传导 | 建议 1.10.0（major） |
| `cross-spawn`（pi 依赖） | 7.0.6 | **critical** | Windows 批处理命令注入 / 参数注入（GHSA-ghv9-86vm-4v8m 等 3 条） | 随 pi 升级或 7.0.6→7.1.1+ |
| `adm-zip` | 0.6.0 | high | 解压符号链接跟随写文件、声明未压缩大小内存耗尽、ZIP 炸弹保护绕过、保留 SUID/SGID 等 7 条 | 有修复版本 |
| `electron-updater` | 6.8.3 | high | 经 builder-util-runtime/semver：跨源重定向泄漏 `PRIVATE-TOKEN`/Authorization | 有修复版本（6.6.8，semver 判定 major） |
| `pdfjs-dist` | 5.7.284 | high | **PDF.js：打开恶意 PDF 时可执行任意 JavaScript（GHSA-hq66-cqwq-w95j）** | 6.2.108+（建议 6.5.438） |
| `markdown-it` | 14.2.0 | high | smartquotes/链接引用定义的二次复杂度 DoS 等 4 条 | 14.3.3 |
| `undici` | 7.25.0 | high | TLS 校验绕过（SOCKS5/BalancedPool）、跨源缓存信息泄漏、多类 DoS 等数十条 | 随 pi/根依赖升级 |
| `xlsx` | 0.18.5 | high | 原型污染、ReDoS | **audit 标记无修复（fix=false）** |
| `image-size` | 2.0.2 | high | JXL/HEIF/ICNS 解析器死循环 DoS | 有修复版本 |
| `js-yaml` | 4.1.1 | high | merge key/omap 二次复杂度 CPU DoS | 有修复版本 |
| `ajv` | 8.17.1 | moderate | 使用 `$data` 选项时 ReDoS | 有修复版本 |
| `cheerio` | 1.2.0 | moderate | 间接依赖问题 | 有修复版本 |

- **说明与限制**：以上是 npm 官方漏洞库在 2026-12-18 的比对结果；**本轮未对任何一条做漏洞利用验证**。实际可利用性取决于调用路径：例如 `pdfjs-dist` 在本应用承担 PDF 解析（`doc2markdown/convert.mjs` 等），`markdown-it` 渲染用户/模型文本（`renderMarkdownHtml.ts`，`linkify:false` 但 `html:true` 用于部分页面），`xlsx` 解析用户上传表格（知识库/查重），`adm-zip` 用于 docx/xlsx 读取与插件离线包解压（0.6.0 的 `extractAllTo` 已使用 `sanitize(targetPath, ...)` 防路径穿越，见 `adm-zip.js:777`、`util/utils.js:341`，但其他告警仍存在）。
- **建议（P0）**：升级 `pdfjs-dist`、`adm-zip`、`markdown-it`、`undici`、`js-yaml`、`image-size`、`cheerio`、`ajv`、`electron-updater`、`@earendil-works/pi-coding-agent` 至已修复版本；`xlsx` 无修复版本，应替换为维护中的库或在安全边界内使用（限制不可信输入/隔离进程）；升级后重跑本报告全部回归与打包验证；将 `npm audit --omit=dev` 纳入 CI 发布门禁（当前未在 workflow 中发现审计步骤）。

### F-03【中｜发布流程】本地产物 r15 未签名；打包内 `build-attestation.json` 仍为开发占位（`development-build`，签名为空）

- **实测证据**：
  - `Get-AuthenticodeSignature release\AntsClouds-0.1.0-win-x64.exe` → `NotSigned`；`win-unpacked\蚁创云智慧标书系统.exe` → `NotSigned`。
  - `app.asar` 中 `electron/resources/build-attestation.json`：`buildId:"development-build"`, `gitCommitSha:""`, `builtAt:""`, `keyId:"development-build-key"`, `signature:""`。
  - `packaging/win-dist.ps1` 末尾自行提示“未做代码签名（无证书），分发前需签名，否则 Windows 会提示未知发布者”；其 `-SkipPrep` 也会跳过准备步骤。
  - `docs/CODE-SIGNING-POLICY.md`：SignPath 免费签名“application pending”，获批前 Windows 安装包未签名；`docs/SIGNPATH-APPLICATION.md` 为申请材料。
  - `.github/workflows/release.yml` 在 CI 中有 `Generate build attestation`（159-170 行前后）与 `Verify packaged Agent tools` 步骤；`.github/workflows/sign-windows.yml` 为手工签名流程，未配置 Secrets/Variables 时不上传签名请求。
- **影响**：① 用户安装时 SmartScreen“未知发布者”警告，降低信任与转化；② 无签名则无法验证安装包来源与完整性（当前只靠 HTTPS/GitHub 与 latest.yml 哈希）；③ 占位 attestation 会使 `licenseService` 的构建信任校验得到 `trusted:false`（`licenseService.cjs:111-126, 315-327` 计算 `buildTrusted/sourceTrusted`），在线/离线授权的“构建来源可信”判断与正式包不一致；若发布版仍带占位，授权状态会显示不可信构建。
- **建议（P0，正式公开发布前）**：使用带 `YIBIAO_LICENSE_PRIVATE_KEY_JWK` 的正式流程 `npm run generate-build-attestation` 生成真实 attestation；通过 `sign-windows.yml` 完成 SignPath 签名并验证；发布说明与下载页展示签名状态与 SHA-256。**本次 r15 仅可视为未签名内测/候选包。**

### F-04【中｜安全 · 更新链路】手动更新通道仅校验文件大小，不校验摘要/签名，随后 `shell.openPath` 直接执行安装包

- **代码证据**：
  - `client/electron/services/updateService.cjs:379-389` `isDownloadedFileReady()` 只判断 `stat.isFile()/size>0/等于 expectedSize`；
  - `391-437` 下载调用 `downloadFile(installerFile.url, destinationPath, { expectedSize })`，无 `sha512`/`digest` 校验；GitHub release API 返回的 `asset.digest` 在 167 行被采集但未使用；
  - `566-584` `quitAndInstall()` 对下载文件再次只查 `isDownloadedFileReady()` 后 `shell.openPath(downloadedUpdateFilePath)` 启动安装包；
  - 对照：自动更新路径 `electron-updater` 使用 `latest.yml` 的 sha512（本次核对 `latest.yml` 的 sha512 与 r15 安装包实际 SHA-512 一致）。
- **影响**：手动更新路径的完整性只依赖 HTTPS、GitHub 账号与文件大小；若发布资产被篡改/缓存投毒，仅大小相同的恶意安装包会被直接启动（当前又无 Authenticode 可兜底）。自动更新通道虽校验 sha512，但最新版本自身未签名，仍依赖 GitHub/TLS 信任链。
- **建议（P0/P1）**：手动下载后校验 GitHub asset `digest`（sha256）或 `latest.yml` 的 sha512，失败即删除并报错；在无 Authenticode 签名前，不建议自动 `shell.openPath` 执行，改为打开所在目录由用户确认；或统一只走 `electron-updater` 已验证路径。

### F-05【中｜安全加固】渲染进程无 CSP；主窗口 `sandbox:false`（纵深防御不足，未发现直接利用链）

- **静态证据**：
  - `client/index.html` 与 `client/dist/index.html` 无 `<meta http-equiv="Content-Security-Policy">`；全仓检索 `Content-Security-Policy|onHeadersReceived|script-src` 仅命中 `localImageRenderService.cjs`（模型 HTML 转图窗口），主渲染层无 CSP；`dist/index.html` 仅 1 个 module script + 1 个 stylesheet。
  - `client/electron/main.cjs:331-372`：主窗口 `contextIsolation:true, nodeIntegration:false, sandbox:false, preload: preload.cjs`；开发者子窗口（token 统计 / Agent 监视器，`main.cjs:396-480`）同样 `sandbox:false`；`preload.cjs` 仅 `require('electron')`（contextBridge/ipcRenderer/webUtils），未用 Node 内置模块，理论上可评估 `sandbox:true`。
  - 主窗口有 `setWindowOpenHandler`（deny+外部打开）与 `will-navigate`（仅允许 app 自身 index 或 dev origin），两处均动态验证有效。
- **已做的缓解与未发现项**：
  - 运行态已验证 `window.require/process/module` 均 `undefined`，桥接通过 `contextBridge` 暴露；
  - `MarkdownRenderer.tsx` 将 markdown-it 生成的 HTML 用 `DOMParser` 解析后映射为 React 元素（未知标签降级为 `<span>`，不复制 `on*`/事件属性；`href` 经 React 19 处理，其 production build 含 `javascript:throw new Error('React has blocked a javascript: URL...')` 防护）；`RestrictedHtmlEditor` 的 `dangerouslySetInnerHTML` 内容来自 `restrictedHtml.ts` 白名单清洗（ALLOWED_TAGS、属性白名单、移除危险标签/非白名单属性，`restrictedHtml.ts:7-25, 100-161`）。
  - 本轮未找到可直接利用的 XSS 链；但一旦未来新增/遗漏任意 HTML sink，无 CSP + `sandbox:false` + 渲染层持明文 API Key（F-01）会放大为凭据泄漏甚至主进程能力滥用。
- **建议（P1，尽量 P0）**：为主窗口/子窗口加 CSP（`default-src 'none'` + 仅允许自身 bundle 与 `yibiao-asset:` 图片等最小集，按实际资源调整）；主窗口启用 `sandbox:true`（preload 只依赖 electron，通常可直接开启，需实测）；收紧 `yibiao-asset://` 可访问根目录（如渲染层根本不需要读取 `credential-library` 目录则移除该 root）与 preload 暴露面（尤其是 `config.load` 返回明文 key 与多个接受 `filePaths` 的 import 接口）。

### F-06【低｜打包卫生】生产 `app.asar` 含测试文件；asar 体积 314,288,980 字节（31,769 个条目）

- **实测**：`asar.listPackage` 显示包含 `\electron\services\pi\piParallelSearchTools.test.cjs`（`node:test` 单测文件）与 `electron/resources/build-attestation.json` 占位；`package.json` 的 `build.files` 为 `electron/**/*`，未排除 `*.test.cjs`。核心代码与依赖占比：`node_modules` 占绝大部分（如 `pdfjs-dist` 约 36MB 等），未做进一步 bundle/裁剪审计。
- **建议（P2）**：在 electron-builder `files` 中排除 `**/*.test.cjs`、`**/__tests__/**` 等开发文件；评估 asar 体积与启动加载成本（页面 1.26s DOMContentLoaded，尚可接受）；如做完整性校验可结合 asar integrity / electron fuses。

### F-07【流程改进建议｜不计缺陷】发布流水线缺少自动化测试/依赖审计门禁

- 本轮检查 `.github/workflows/release.yml`：Windows 构建有 `verify-agent-tools`、`smoke:electron-native`（Node 原生依赖冒烟）、`Generate build attestation`、`Verify packaged Agent tools`，但**未看到**运行 `qa-suite`/专项验证脚本或 `npm audit` 的步骤；测试脚本依赖本地人工执行。建议把本报告的 `verify-*.cjs`/`qa-suite` 与 `npm audit --omit=dev` 纳入 tag/release 工作流（至少阻断 critical/high）。

---

## 五、本轮通过项与证据（按领域）

### 5.1 构建与打包产物

| 检查 | 证据 |
|---|---|
| 干净构建 | `npm run build` exit 0，37.5 s；dist 最大 chunk `index-NtHaF72M.js` 3.8 MB（gzip 1.13 MB）——Vite 有 >500KB chunk 提示（性能建议，不阻断） |
| 版本一致 | 运行态 `window.yibiao.getVersion()` = `0.1.0`；`package.json` 0.1.0；`latest.yml` version 0.1.0 |
| 安装包哈希 | `AntsClouds-0.1.0-win-x64.exe` 249,507,879 bytes；SHA-256 `5E1D2290…B2CFCC`；实际 SHA-512 base64 与 `latest.yml` 一致 |
| extraResources | `monitor/engine/engine.exe`（8,161,127 bytes）、`agent-tools/win32-x64`、`openxml-tools/win32-x64`、`diagnosis-source` 均存在 |
| Agent 工具 | `verify-agent-tools.cjs` 通过；`verify-packaged-agent-tools.cjs` 通过（`win-unpacked\resources\agent-tools\win32-x64\bin`） |
| H-4 包内执行 | `verify-h4-asar` 通过（asar 内 runner 复制到 `%TEMP%\yibiao-iso-runner-v1` 并运行成功） |

### 5.2 功能与数据正确性（打包产物，真实引擎/本地 DB，无模型调用）

- `qa-suite` 24/24 覆盖并实测通过：
  - 应用标题/版本、qa-suite APP-02 断言的 13 个桥接命名空间；本轮运行态 Object.keys(window.yibiao) 共 55 个顶层键；真实监测引擎 `ENG-01` 就绪、`ENG-02` 公告检索返回 total=33644；
  - 公告建档幂等、缴费/阶段上传门禁、状态机流转与非法流转拒绝；
  - 未检查阻止标记完成/导出、记录必查项后放行、高风险问题阻塞与解除、必查项项目级配置、导出留痕/产物列表；
  - 第二版上传与影响分析（VER-01：新增 7 行，风险 4 类）；多项目工作区隔离与恢复（ISO-01/02）；
  - 检查模块桥接同步、任务完成自动同步；条款库 44 条（invalid 26 / rejection 18）与风险补全；查重任务全链路 `DUP-01`（metadata/outline/content/image 四分区 success 并自动同步）；
  - 订阅匹配/收件箱/未读徽标（`SUB-01`: scanned=3000, matched=1, truncated=true）；UI 列表布局无重叠；CLEAN-01 清理 QA 项目并恢复工作区。
- 专项动态验证（摘要）：
  - 条款库 `S3-03/04`：同名不同标书新增/更新各 1、共享条款 source_count=2；同一标书重复 skipped；同项目重复 skipped；
  - 投标文件并发导入 `S3-05`：`Promise.all` 两个并发 → 一个 added=1、一个 skipped=1、库中 1 份；
  - 存档 `S4-7`：注入 rename 失败旧存档保留、覆盖成功、模拟崩溃备份恢复；
  - 商务模版/招标导入事务 `S4-5/S4-6`：损坏清单降级留证；保存失败/注入 DB 失败后模版 6 文件+旧原件+主 markdown+DB meta 全部回滚、无暂存残留；成功后清理/替换正确；
  - 复核摘录 `S3-07`：跨段摘录自动改正目标段落、不存在摘录标记 unverified；2000 段 × 20 条引用 10–12 ms（旧实现为逐条线性重扫）；
  - 可研目录 `S2-02/07`：数字开头标题保留、编号前缀正常剥离；假 agent 验证空/坏 JSON/不合 Schema 均返回 blocking，合法结果写入且 `project_name` 写入；
  - 多标段合并 `S2-06`：合法通过、编造/扩大范围拒绝、丢失候选范围拒绝（`BID_SECTION_MERGE_MISMATCH`）。
- 说明：以上带“动态”的条目使用真实模块/真实 store + 内存 SQLite/临时工作区；其余（S1-02、S2-04、S2-05、S6-11 等）仍为**代码断言验证**，本轮未做真实 AI 任务并发端到端复现。

### 5.3 数据完整性、生命周期与持久化

| 检查 | 结果 |
|---|---|
| SQLite 完整性（对运行中 DB 副本 `yibiao.sqlite + wal + shm`） | `PRAGMA integrity_check` = `ok`；`foreign_key_check` = 0 违规；`user_version`=47；74 张表；`bid_project`=18 行 |
| 工作区临时残留 | `*.tmp / *.tmp-* / __content_word_* / *.corrupt-*`：**无** |
| 单实例锁 | 运行中再启动第二实例：8 秒内退出，exitCode 0；主实例继续运行（进程树仍为 1 个应用，4 个系统进程） |
| 优雅退出 | 主窗口 `CloseMainWindow` 后主进程 **0.2 秒内退出**，剩余进程 0；SQLite WAL 已 checkpoint（关闭后仅剩 `yibiao.sqlite`） |
| 重启后状态 | 重启后：`projects=18`、`qa=0`、工作区绑定保持 `proj-ebed8dd1…`（消防维保真实废标检查）、订阅 0、DB `phase=ready, targetVersion=47` |
| 启动与资源 | 重启后 CDP 页面目标就绪约 **2.2 s**；`DOMContentLoaded=1261 ms`、`load=1267 ms`；4 个进程总 WorkingSet ≈ **543 MB**（主进程 ≈234 MB）——作为基线记录，未做长时内存泄漏测试 |
| 运行日志 | 打包应用 stderr 54 行中 `Unhandled/Uncaught/FATAL/TypeError/ReferenceError/RangeError/SyntaxError/EADDR/EPERM/EBUSY` 命中 **0**；仅有预期负向用例的 handler 报错（record-export、transition、export:open-file、assert-workspace、inbox:discard）；渲染进程 `Runtime.exceptionThrown` 为空 |

### 5.4 安全探针（打包应用实测）

| 探针 | 结果 |
|---|---|
| 渲染器 Node 隔离 | `typeof window.require/process/module` 均 `undefined`；`window.yibiao` 桥接可用（55 个键） |
| `yibiao-asset://` 路径穿越（渲染页 `fetch`） | 4 种 `../` / `%2f` 载荷全部 `Failed to fetch`（渲染层未拿到响应，无法区分是 Chromium 对 file:// 源访问自定义协议的限制还是处理器拒绝；协议处理器代码 `main.cjs:274-278` 另有 `path.resolve` 越界 403 检查） |
| `openExternal` 非 http(s) | `file:///C:/Windows/System32/calc.exe` → 拒绝；`javascript:alert(1)` → 拒绝（“不支持的外部链接”） |
| `export:open-file` | `.exe` → 拒绝（“不允许打开该类型的文件：.exe”）；不存在的 `.docx` → 拒绝（“文件不存在或无法访问”） |
| `window.open('file:///…')` | 返回 `opened:false`，页面数 1→1（不新建窗口） |
| 登录窗口同源 | 跨源 URL 拒绝、非 http(s) 拒绝（S8-03 探针） |
| SQL 注入面（静态） | 23 处 `prepare()` 模板插值全部为内部常量表/列名、占位符拼接（`?`）或对象字段映射；未发现渲染层字符串直接拼入 SQL 的位置 |
| 插件离线包解压 | `adm-zip@0.6.0` 的 `extractAllTo` 调用 `sanitize(targetPath, canonical(entryName))`（`adm-zip.js:777`、`util/utils.js:341`），路径穿越被约束在目标目录（但该版本本身仍有 F-02 所列告警） |
| 遥测/外联（静态） | `aiService.cjs:414-421 trackAiRequest` 已置空（不再上报）；`getModelInfo` 2930-2944 停用 `analytics.agnet.top` 查询；`:2946 getModelInfoLegacy` 仍保留但非当前入口；源码中出现的 `analytics.agnet.top` 仅为停用代码/常量。未做全量网络抓包证明 |
| 日志脱敏（静态 + 文件扫描） | `aiRawLog.cjs:59-63` 删除 `authorization`、`x-api-key` 后再记录；扫描用户目录 `*.log/*.jsonl/*.json/*.txt` 中 `sk-[A-Za-z0-9]{16,}` 仅命中 `user_config.json` 两行（即 F-01 明文配置），日志与提示中未发现 key |
| 配置写入原子性 | `configStore.persist` 用临时文件 + `renameSync`（601-614）；SQLite WAL + `foreign_keys=ON` + `busy_timeout=5000`（`sqliteDatabase.cjs:2236-2238`） |

### 5.5 隐私/外联盘点（静态读取，非流量审计）

- 代码中出现的第三方/外部主机（去重计数）：`www.w3.org`、`schemas.openxmlformats.org`、`schemas.microsoft.com`（XML 命名空间，不发请求）；`127.0.0.1`（本地引擎）；`analytics.agnet.top`（已停用的遥测/模型信息，仅遗留代码）；`mineru.net`（文档解析相关可选服务）；`apihub.agnes-ai.com`、`ark.cn-beijing.volces.com`、`jlaudeapi.com`、`img-api.jlaudeapi.com`、`generativelanguage.googleapis.com`、`api.deepseek.com`、`v3.yibiao.pro`（用户选择模型服务商时的 API 端点）；`github.com` / `api.github.com` / `raw.githubusercontent.com`（更新与插件）；`zh-tw.libreoffice.org`（帮助链接）；`search.parallel.ai`（Agent 搜索工具默认端点）；`example.com`（测试/示例）。
- **未发现**应用自建的秘密上报通道；但未对运行时全部出站连接做抓包核验；模型服务商与可选工具（MinerU、Parallel Search、GitHub 更新）属于明确的外部数据流，应在隐私政策/发布说明中列明。

---

## 六、未验证 / 受限项（零幻觉边界，请勿当作已通过）

1. **真实模型调用链路**：本轮未配置/消耗任何模型额度，未实际执行目录生成、正文生成、生图、AI 复核、AI 调整、可研生成等依赖真实 LLM 的任务；因此模型 prompt/响应解析、长任务、取消/暂停恢复在真实模型下的行为**未在本轮重新验证**（仅代码级与前序轮次记录）。
2. **操作系统覆盖**：仅 Windows x64（`win-unpacked` + NSIS 安装包文件检查）；macOS（`dmg`、窗口生命周期 S8-06、`identity:null` 未签名）与 Linux 未构建/未运行；`sign-windows.yml` 的真实签名/验签未执行。
3. **安装/升级**：未执行 NSIS 安装、卸载、覆盖升级、从旧版本升级的数据迁移；`win-dist.ps1 -SkipPrep` 未执行 `prepare-openxml-helper`/`prepare-diagnosis-source`（本次打包 r15 沿用既有产物；已存在 extraResources 检查通过，但未从零全流程重打包）。
4. **网络链路**：真实招标平台登录/附件下载、GitHub Release 更新检查/下载、插件市场（代码显示远端市场已下线）、MinerU/Parallel 搜索未做真实联网验证；`npm audit` 之外未做外部服务扫描。
5. **漏洞利用**：F-02 的漏洞告警来自 npm audit 数据库比对，**未做 PoC/利用验证**；F-01/F-04/F-05 的利用链未做端到端渗透复现，仅为源码/运行态证据与影响分析。
6. **并发与长稳**：未做超过数分钟的长稳/内存泄漏/多次切换压测；S1-02（旧 runner 并发取代）、S2-04/S2-05（目录阶段门禁）、S6-11（端口归属）仍为静态/代码断言级验证，未做真实端到端时序复现。
7. **打包完整性**：asar 未启用/验证 asar integrity 或 Electron fuses（未检查 `ELECTRON_RUN_AS_NODE` 等运行时开关硬限制）；`app.asar` 为未签名/无 hash 白名单产物。
8. **性能**：仅记录启动 ≈2.2 s（CDP 就绪）/ DOM 1.26 s、WorkingSet 543 MB，以及单项探针耗时（转图、200MB 文件头 2 ms、2000 段复核 10-12 ms）；未做全面性能基准与阈值验收。
9. **UI 覆盖**：`qa-suite UI-01/02` 只做单页布局/弹窗断言，未做全页面手工视觉走查、可访问性审计（a11y）与高 DPI 显示验证。
10. **测试资产**：前序 56 条中部分闭环断言为静态源码断言（字符串/结构匹配），代码重构可能导致断言漂移（本轮已发现并修正 verify-closure M-8 一处）。建议以行为测试逐步替换。

---

## 七、上线前行动清单

### P0（建议阻断公开发布，关闭后再发正式版）

1. **F-01 API Key 保护**：`safeStorage`/DPAPI 加密落盘 + 迁移；`config:load` 不返回明文；渲染层只拿掩码/存在标记。
2. **F-02 依赖升级**：优先处理 `pdfjs-dist`（任意 JS 执行告警，且应用直接解析用户 PDF）、`adm-zip`、`markdown-it`、`undici`、`js-yaml`、`image-size`、`electron-updater`、`@earendil-works/pi-coding-agent`/`cross-spawn`；`xlsx` 无修复 → 替换或隔离。升级后重跑：`npm run build`、本报告全部回归、`verify-h4-asar`、打包后再次实跑。
3. **F-03 签名与构建证明**：发布包走 `sign-windows.yml`（SignPath）并验签；用 `YIBIAO_LICENSE_PRIVATE_KEY_JWK` 生成真实 `build-attestation.json`；发布页给出 SHA-256 与签名状态。
4. **F-04 手动更新完整性**：下载后校验 GitHub asset digest 或 latest.yml sha512；未签名前不自动执行安装包。

### P1（强烈建议同批或紧随其后）

5. **F-05 CSP + sandbox**：主窗口及开发者子窗口加 CSP；评估并启用 `sandbox:true`；收敛 `yibiao-asset://` 根目录与 preload 暴露面（尤其 `config.load`、`export.openFile`、接受 `filePaths` 的 import 通道）。
6. **F-07 CI 门禁**：release workflow 增加 `npm audit --omit=dev`（阻断 critical/high）与关键回归脚本（至少 `qa-unit`、`verify-policy`、`verify-s46`、`verify-s-lows*`、`qa-suite` 冒烟子集）。

### P2（发布后迭代）

7. **F-06 打包瘦身**：排除 `*.test.cjs` 等开发文件；评估 asar 体积与首屏性能。
8. 降低静态闭环脚本比例，补真实模型链路、macOS 构建/生命周期的 CI 验证与并发端到端测试。
9. 对隐私政策补充第三方数据流清单（模型服务商、可选 MinerU/Parallel Search、GitHub 更新）；为 API Key 加密策略增加用户可见提示与迁移说明。

---

## 八、复现命令（在 `E:\Project\AntsCloudsBidding` 下）

```powershell
# 1) 干净构建
cd client; npm run build

# 2) 启动打包应用（CDP 调试端口仅用于测试）
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
$dir = "E:\Project\AntsCloudsBidding\client\release\win-unpacked"
Start-Process "$dir\蚁创云智慧标书系统.exe" -ArgumentList "--remote-debugging-port=20170" -WorkingDirectory $dir
$env:CDP_PORT = "20170"

# 3) 端到端套件（会对本地项目数据做测试并在 CLEAN-01 清理，建议在可丢弃环境执行）
node docs\qa\qa-suite.mjs

# 4) 专项（同一 Electron 运行时，ELECTRON_RUN_AS_NODE=1）
$env:ELECTRON_RUN_AS_NODE = "1"
foreach ($s in 'verify-s-lows2','verify-s-lows','verify-s12','verify-s46','verify-s7s8','verify-s5s6','verify-s3s6','verify-s4s6','verify-h4','verify-h1h2','verify-fixes','verify-low','verify-policy','verify-round3','qa-unit','verify-closure') {
  & "$dir\蚁创云智慧标书系统.exe" "docs\qa\$s.cjs"
}
Remove-Item Env:ELECTRON_RUN_AS_NODE

# 5) 依赖漏洞（镜像源不支持审计接口，需官方源）
cd client; npm audit --omit=dev --registry=https://registry.npmjs.org

# 6) 证书/哈希核对
Get-AuthenticodeSignature "release\AntsClouds-0.1.0-win-x64.exe"
Get-FileHash "release\AntsClouds-0.1.0-win-x64.exe" -Algorithm SHA256
```

---

## 九、附：证据文件索引

| 文件 | 内容 |
|---|---|
| `docs/qa/release-review/environment.txt` | 版本、构建/耗时、安装包大小与 SHA-256、签名状态、attestation 状态 |
| `docs/qa/release-review/test-summary.json` | 各套件计数、探针数值、生命周期/DB/安全探针结构化结果 |
| `docs/qa/release-review/runtime-probes.txt` | 5 个运行时探针与登录同源探针原始输出 |
| `docs/qa/release-review/security-lifecycle-probes.txt` | 隔离、CSP、路径穿越、openExternal/openFile、window.open、config 暴露、生命周期、DB 完整性、stderr 扫描证据 |
| `docs/qa/release-review/npm-audit-prod-summary.json` | 生产依赖审计元数据与 12 个相关包的告警明细（36 项汇总） |
| `docs/qa/release-review/qa-suite-r15.log` | qa-suite 本轮 24 条逐条输出 |
| `docs/qa/verify-closure.cjs` | 本轮唯一修改的测试资产：M-8 断言更新为当前 UI 类名（`credential-encryption-bar`/`is-warning`） |

> 报告中出现的项目名称、工作区 slotId 仅来自本机真实工作区读取；API Key 具体值未写入任何报告或证据文件。


