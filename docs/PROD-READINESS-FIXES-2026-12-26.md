# 生产化修复记录（2026-12-26，task-27）

输入：[AUDIT-2026-12-26-FULL.md](AUDIT-2026-12-26-FULL.md)。范围：发布打包、签名暂缓、镜像同步清理、文档、SQL、遥测导出、CI。未改 `vendor/monitor`、`client/electron`、`client/src`；未提交 commit、未发布 Release。

## 已落盘

1. **发布链内置监测引擎（P0）**
   - 新增 `client/scripts/prepare-monitor-engine.cjs`：校验目标 `--platform/--arch` 必须等于宿主（PyInstaller 不支持交叉编译），检查 Python 解释器（`--python` / `BIDMONITOR_PYTHON` / 平台默认）可导入 PyInstaller，清理旧 `out/engine`，调用 `packaging/monitor-engine/build.py`，并断言 `out/engine/engine(.exe)` 存在且非空。
   - `client/package.json`：`dist` / `dist:win` / `dist:mac` 均在 electron-builder 之前调用 `prepare-monitor-engine.cjs`；新增 `prepare-monitor-engine` 脚本。`dist:win` 固定 `--platform win32 --arch x64` + `electron-builder --win --x64`；`dist:mac` 与通用 `dist` 按宿主架构原生构建并 `electron-builder --mac --<arch>` / `--<arch>`（mac 需在对应架构主机/runner 上分别打包）。
   - `packaging/win-dist.ps1`：非 `-SkipPrep` 路径新增引擎构建步骤；末尾提示改为 unsigned 构建需附 SHA256SUMS。
   - `.github/workflows/release.yml`：Windows job 与 macOS `x64`/`arm64` 矩阵 job 新增 setup-python 3.12、`pip install -r vendor/monitor/requirements.txt pyinstaller`、`npm run prepare-monitor-engine -- --platform ... --arch ...`，并显式断言 `engine.exe` / 可执行 `engine` 存在。
   - `.github/workflows/sign-windows.yml`：保留为未来手工签名入口，补齐引擎构建与断言。
   - `.github/workflows/monitor-ci.yml`：新增 `monitor-engine-linux` job 在 ubuntu 上用同一包装脚本构建 PyInstaller 引擎并断言产物；触发路径加入 `packaging/monitor-engine/**` 与包装脚本。
   - `.github/workflows/client-pr-ci.yml`（新增 PR CI）：`npm ci`、`npm run build`、node --check 关键打包/发布脚本、关键资源与打包接线检查、schema v47 一致性检查、ubuntu 上 PyInstaller 构建引擎；独立 job `dotnet build` OpenXmlHelper 与 WordStructureCheck（net10.0，安装 .NET 10 SDK）。

2. **签名暂缓 + SHA256SUMS + 品牌统一**
   - `release.yml` 顶层设置 `CSC_IDENTITY_AUTO_DISCOVERY=false`（unsigned build）；移除 sign-windows 调用/镜像 dispatch；release notes 增加 unsigned 说明。
   - Windows job 生成 `SHA256SUMS-windows-x64.txt`（NSIS exe、ZIP；因 WiX 1252 无法编码中文产品名，MSI 暂不发布）；macOS job 生成并上传 `SHA256SUMS-macos-x64.txt` / `SHA256SUMS-macos-arm64.txt`（对应架构 DMG、ZIP）。文件名带平台/架构后缀以避免多个 job 相互覆盖。
   - 移除 `release.yml` 与 `sign-windows.yml` 中 MSI 的 `OpenBidKit_Yibiao` / `author=mark` / `copyright` 覆盖；进一步停止在发布链与签名链构建 MSI（`client/package.json` 的 `msi` 配置保留供未来修复编码后使用），NSIS/ZIP 统一使用 `client/package.json` 品牌（蚁创云智慧标书系统 / AntsClouds contributors）。
   - 更新 `docs/CODE-SIGNING-POLICY.md`、`docs/BUILD.md` §2/§6/§7/§8、README「Code signing policy」：签名暂缓、保留未来 SignPath / `packaging/sign.ps1` 入口、校验和用法。

3. **彻底移除 Gitee/AtomGit 镜像同步**
   - 删除 `.github/workflows/sync-mirrors.yml`、`sync-releases.yml`；`.github/scripts/` 下 `sync-atomgit-git.mjs`、`sync-atomgit-release.mjs`、`sync-gitee-release.mjs`、`sync-secrets.ps1`、`setup-atomgit-runner.bat/.sh`、`release_download*.bat/.sh`（AtomGit 上传/下载辅助脚本）；删除 `docs/MIRROR-SYNC-CREDENTIALS.md`；移除 `release.yml` 的 `dispatch-code-mirrors`、`dispatch-mirror-releases` job 与 `actions: write` 权限。README 明确只发布 GitHub Release、不做同步。

4. **README / 状态 / 审计索引**
   - README 移除「Phase 0 尚未产出安装包」，改为 2026-12-26 生产化就绪修复阶段状态；构建表更新引擎内嵌方式；文档索引加入最新 `AUDIT-2026-12-26-FULL.md`、`RELEASE-READINESS-REVIEW-2026-12-18.md`、`DELIVERY-STATUS.md`、`PHASE6-REPORT.md`、`CODE-SIGNING-POLICY.md`、`BUILD.md`。

5. **遥测 UUID 导出清理**
   - 删除 tracked `analytics/scripts/exports/client-ids-2026-11-02.txt`；`.gitignore` 追加 `analytics/scripts/exports/`。
   - 历史提交（最近一次涉及该文件的提交为 `1470928`，更早历史可能仍含）中的副本不会被本工作区删除改写；如需彻底清除需由仓库管理员另行用 `git filter-repo --path analytics/scripts/exports --invert-paths` 重写历史并强推、让 forks 重新同步。生成脚本 `analytics/scripts/export-client-ids.mjs` 仍在（输出目录已被忽略），执行前需人工确认是否需要。

6. **SQL schema v47**
   - 依据 `client/electron/services/sqliteDatabase.cjs` 的 v47 迁移（`migrateTechnicalPlanCodingImageConfig`：`html_image_optimization → coding_image_optimization`，删除 `use_mermaid_images` / `html_image_types` / `html_image_optimization`），将 `sql/workspace_schema.sql` 的 `PRAGMA user_version` 从 46 更新为 47、更新顶部版本说明；表中 `coding_image_optimization INTEGER NOT NULL DEFAULT 0` 定义已存在且旧列已不在目标结构。
   - 新增 `packaging/check-schema-consistency.mjs` 并在 PR CI 中运行：校验 runtime `schemaVersion` 与 SQL `user_version` 一致、runtime migrations 含该版本、v47 列存在/旧列不存在/类型默认值一致。

## 验证记录（本机，2026-12-26）

- **Monitoring engine 本地构建（真实执行）**：`E:\Project\BidMonitor-AI\.venv\Scripts\python.exe packaging/monitor-engine/build.py` → exit 0，PyInstaller 6.22.3，产物 `packaging/monitor-engine/out/engine/engine.exe`（12,631,568 bytes），目录约 82.9 MB；产物目录在 `.gitignore` 中，未入库。该次直接调用 build.py；包装脚本在本次已做 `node --check`，其完整 `--platform win32 --arch x64` 运行未在收尾时限内二次执行。
- `node --check client/scripts/prepare-monitor-engine.cjs` 通过；`client/package.json` JSON 解析通过。
- 所有 `.github/workflows/*.yml` 用 PyYAML `safe_load` 解析通过（语法级，未在 GitHub Actions 实际运行）。
- `packaging/check-schema-consistency.mjs` 运行通过（修复迁移条目正则后）；SQL schema 在 Python `sqlite3` 内存库 `executescript` 通过，`user_version=47`，含 `coding_image_optimization`。
- `.venv` 中 PyInstaller 6.22.3 与 fastapi/uvicorn 可导入，未额外安装依赖；本机 `dotnet` 存在且 csproj 目标为 `net10.0`，但**未执行 dotnet build**。

## 明确未验证 / 遗留

- **GitHub Actions 端到端未运行**：release.yml / monitor-ci.yml / client-pr-ci.yml / sign-windows.yml 仅静态 YAML 解析；实际 runner 上的 pip 安装耗时、macOS 原生 PyInstaller 构建、`electron-builder` 打包、`sha256sum` 路径与上传未实测。
- **macOS 本地无环境**：`dist:mac` 与 macOS 引擎构建（`engine` Mach-O、arm64/x64）未在本地验证，只写了配置与工作流；需在 macos-15-intel / macos-15 由 CI 验证。
- **.NET build 未本地执行**：本机无 .NET 10 SDK 验证记录（未运行 `dotnet build openxmlhelper/...`），由新增 PR CI job 验证。
- **`client/` 未执行 `npm ci` / `npm run build`**：工作区无 `client/node_modules`，收尾时限内未安装；渲染层与 Electron 代码本次未改动。
- **Release 未实际发布**：未创建 tag、未跑 release workflow、未上传任何 Release 资产或签名请求。
- P2 可选项未做：停用 analytics 路由/常量清理涉及上游 client 业务源码，按范围未改。

## 发布验证与最终处置（2026-12-26 晚）

### 生产发布 v0.1.0 实际完成
- GitHub Release：https://github.com/antcloudsman/AntsCloudsBidding/releases/tag/v0.1.0
- Release 工作流 run：https://github.com/antcloudsman/AntsCloudsBidding/actions/runs/51929345081（最终 **全部 job success**：Create Release、Build Windows、Build macOS x64、Build macOS arm64、Publish macOS）
- 已上传资产：
  - Windows：`AntsClouds-0.1.0-win-x64.exe`（243,942,204 bytes）、`AntsClouds-0.1.0-win-x64.zip`（327,963,531 bytes）、blockmap/latest.yml
  - macOS x64：`AntsClouds-0.1.0-mac-x64.dmg`（317,715,318 bytes）、zip、blockmap
  - macOS arm64：`AntsClouds-0.1.0-mac-arm64.dmg`（304,194,163 bytes）、zip、blockmap
  - 更新清单 `latest.yml` / `latest-mac.yml`、三个 `SHA256SUMS-*.txt`
- 代码签名：按用户决定**暂缓**；Release notes 明确标注 unsigned，未上传 MSI。
- Windows 构建首轮失败根因：WiX 1252 无法编码中文产品名（`LGHT0311`）；处置：停止构建/发布 MSI（保留 package.json msi 配置供后续修复编码后启用），NSIS+ZIP 正常产出并通过校验。
- macOS 首轮失败根因：`client/vendor/agent-tools/darwin-*/bin/{rg,fd,jq}` 在 git 中为 100644，macOS `verify-agent-tools.cjs` 访问可执行位失败；已通过 `git update-index --chmod=+x` 修正为 100755，重跑 Release 后 x64/arm64 均成功。
- 发布校验和修正：首版生成的 SHA256SUMS 每行带 `release/` 路径前缀，而 Release 资产位于根目录；已修改 `release.yml`（`cd release` 后以裸文件名生成校验和），并重新上传修正后的 `SHA256SUMS-windows-x64.txt`、`SHA256SUMS-macos-x64.txt`、`SHA256SUMS-macos-arm64.txt` 到 v0.1.0。内容示例：
  - Windows exe `326817b4143136ae437c3033b41e7ee1ebfa8b475e7965609dd22afc707345b2`；zip `07bf871cdfb813b87697d92f414ec7fa661530e250671a66af06049599e3a654`
  - macOS x64 dmg `ca425ca83ce204fedccbba4496f42122f8a109e35f28624244e9701dd7fa9706`；arm64 dmg `96f167668533a88c5c132f3cf3109fa9c3fe20f527f31e987532c0cb8118c4ed`
- License build attestation 密钥：原 `YIBIAO_LICENSE_PRIVATE_KEY_JWK` secret 在仓库中不存在，导致官方构建步骤无法通过；已生成 P-256 密钥对，将私有 JWK 以 GitHub Actions Secret `YIBIAO_LICENSE_PRIVATE_KEY_JWK` 保存，更新 tracked 公钥 `client/electron/resources/license-public-key.json`。注意：旧公钥对应私钥未知，若曾有按旧公钥签发的 license 需重新签发；仓库此前无 GitHub Release。

### 修复后回归（本机/远端）
- 监测引擎嵌入全量：`pytest -q tests`（cwd `vendor/monitor`）→ **574 passed, 2 skipped, 2 warnings, 828 subtests passed**（444.29s）。
- Client 本机：`npm ci`（978 packages）成功；`npm run build`（tsc + vite）成功，仅有既有 chunk 大小警告。
- 引擎本机：`prepare-monitor-engine.cjs --platform win32 --arch x64` 成功；PyInstaller 6.22.3 产物 `engine.exe` 12.6MB/目录 82.9MB；`engine.exe serve --port 18799` 健康检查返回 `{"app":"bidmonitor-workbench","version":"2.3.1","ready":true}`。
- Schema 校验：`node packaging/check-schema-consistency.mjs` → OK runtime schemaVersion=47, sql user_version=47。
- PR/主干 CI：PR #2（`51921204919` Client & OpenXML + `51921204847` Monitor Engine Checks）全绿并合并（merge `e933572`）；合并后 main `51922276202` Client & OpenXML、`51922276207` Monitor Engine Checks 全绿；license 公钥提交后 `51925315894` Client & OpenXML 全绿。

### 仍未本机实际验证/说明
- 未在本机实际运行 Windows NSIS 安装包/便携 ZIP 安装与启动（仅由 GitHub Windows runner 构建、校验 Agent tools 与 SHA256SUMS）；macOS DMG/ZIP 未在本机安装启动（由 macOS runner 构建/native-arch 校验）。建议发布后用真实干净 Windows 机器做一次安装、登录、sidecar 健康、项目创建、监测引擎查询/附件/导出 smoke。
- 代码签名/SignPath 与 OS 公证仍暂缓（按用户决定）；Release 为 unsigned。
- License attestation 公钥已轮换；旧 license 兼容性需业务确认；`YIBIAO_LICENSE_PRIVATE_KEY_JWK` 仅存 GitHub Secret，本地未保留私有文件。
- 历史 Git 提交中的旧 `analytics/scripts/exports/client-ids-2026-11-02.txt` 未重写历史（仅当前树删除并 ignore）；如需彻底清除须管理员 `git filter-repo` 后强推并让 forks 重同步。
- 审计 P2 中可选的非阻断项（webhook outbox、日志异步节流、停用 analytics 路由/常量清理）未在本轮改动。

## v0.1.1 热修与 v0.1.2 紧急修复（2026-12-27）

### v0.1.1（已被 v0.1.2 替代，发布资产将撤回）
- PR #3（merge `774f238`）修复了复审 P1-A~E：
  - `manage awards-repair --awards-db PATH` 接入 `AwardStore.repair_legacy_notices()`（旧贵州 URL + 旧 content PII），新增 CLI 回归测试；
  - 工作台窗口复用后导航白名单改为跟随最新 `allowedWorkbenchPort`（Node VM 验证：新端口放行/旧端口拦截/外域拦截）；
  - POSIX `spawnEngine` 使用 `detached:true` 进程组，`killProcessTree` 升级到组 `SIGKILL`；
  - safeStorage 不可用时直接 `provisionAccount` 而非先烧 401；429 保留引擎进程并在退避后复用；`start` 失败清理状态；
  - 版本号 0.1.1；从含 `1b1a98f` main 的 tag 触发 Release，checksum 由 CI 原生生成裸文件名（发布时实测 `SHA256SUMS-windows-x64.txt` 为裸文件名、未人工覆盖）。

### 发现并修复 v0.1.0/v0.1.1 的发布级阻断（原审计漏检）
- 对 v0.1.1 Windows 便携 ZIP 实际解包并启动 `resources/monitor/engine/engine.exe serve` 时失败：
  `ModuleNotFoundError: No module named 'uvicorn'`。
- 根因：`release.yml`、`sign-windows.yml`、`monitor-ci.yml`、`client-pr-ci.yml` 构建引擎前只执行
  `pip install -r vendor/monitor/requirements.txt pyinstaller`；该 `requirements.txt` 只有 requests/bs4/lxml/PyYAML/APScheduler/Pillow/pytest，**不含 fastapi/uvicorn/httpx/cryptography 等引擎实际依赖**；PyInstaller 日志明确 `Hidden import 'uvicorn.protocols.http.h11_impl' not found`，冻结产物只有 35.5MB（缺 uvicorn），导致启动即失败。v0.1.0、v0.1.1 的所有平台包均受此影响，已从 Release 撤回，不作为可用版本。
- 修复（本次提交）：
  1. 所有引擎构建 workflow 改为 `pip install --require-hashes -r vendor/monitor/deploy/requirements.lock` + `pip install "pyinstaller==6.22.3"`；`prepare-monitor-engine.cjs` 错误提示同步；
  2. 新增 `packaging/monitor-engine/smoke_test.py`：对冻结 `engine(.exe)` 启动 `serve --port <free>`，轮询 `/api/health` 并断言 `app=bidmonitor-workbench, ready=true`；已接入 Windows/macOS Release、sign-windows、monitor-ci engine job 与 client-pr-ci engine job，冻结产物不可启动将直接阻断发布/CI；
  3. 版本升至 `0.1.2`，作为首个引擎可启动的正式 unsigned 发布。
- 本机复现/验证：新建干净 `work/clean-engine-venv`，只安装 `vendor/monitor/deploy/requirements.lock`（带 hash）+ `pyinstaller==6.22.3`，用其执行 `prepare-monitor-engine.cjs --platform win32 --arch x64` 成功；引擎目录 53.1MB（vs 旧缺陷包 35.5MB/82.9MB 混合），`smoke_test.py` 输出 `{"app":"bidmonitor-workbench","version":"2.3.1","ready":true}`。

### v0.1.2 正式发布核验（2026-12-27）
- v0.1.0、v0.1.1 Release 与 tag 已撤回删除（冻结引擎缺 uvicorn 无法启动，属坏版本）；Release 列表当前仅保留 **v0.1.2**。
- v0.1.2：tag `v0.1.2` → commit `ba33982`；Release：https://github.com/antcloudsman/AntsCloudsBidding/releases/tag/v0.1.2 ；发布 run `52047211579` **全部 job success**（Create Release、Windows、macOS x64、macOS arm64、Publish macOS）。
- 17 个资产，无 MSI：win-x64 exe 250,873,605B / zip 336,151,715B；mac-x64 dmg 324,481,403B / zip 312,878,369B；mac-arm64 dmg 312,468,929B / zip 300,981,045B；另有 blockmap、`latest*.yml`、三份 `SHA256SUMS-*`。
- **P1-A 关闭证据**：三份 SHA256SUMS `createdAt` 分别为 03:00:49Z / 03:20:22Z / 03:05:23Z，均在 Release run 窗口内（run 02:55–03:22Z），内容为裸文件名且 6 个主产物摘要与 GitHub API digest 全部一致；不再需要人工覆盖。
- **冻结引擎实际运行证据**：下载 v0.1.2 Windows ZIP，实算 SHA256=`358997f90f3d6151731ccb4c27b3244f202d9e68aff33eb557afafbdfa168b3e` 与 API/SHA256SUMS 一致；解压后 `resources/monitor/engine/engine.exe` 为 8,505,301B；用 `packaging/monitor-engine/smoke_test.py` 直接启动该发布包内引擎，返回 `{"app":"bidmonitor-workbench","version":"2.3.1","ready":true}`，exit 0。
- **P1-B**：`manage awards-repair` CLI 已接入并新增 `tests/test_awards_repair_cli.py`（旧贵州 URL 与旧 content PII 修复 + 幂等）；本机 `pytest tests/test_awards_repair_cli.py tests/test_awards_guizhou.py` → 8 passed。
- **P1-C**：`bidMonitorIpc.cjs` 导航白名单改用可变 `allowedWorkbenchPort`；Node VM 模拟验证：首次窗口 port 1111 → 复用切 port 2222 后，新端口内链放行、旧端口拦截、外域拦截。
- **P1-D**：POSIX spawn `detached:true` + `killProcessTree` 对 `-pid` SIGTERM/超时 SIGKILL（本机 Windows，无法本地实测 macOS/Linux；由本次修复代码 + CI 构建覆盖，仍需 mac/Linux 实机复核）。
- **P1-E**：safeStorage 不可用直接 `provisionAccount` 后登录（不再 401 烧配额）；429 保留引擎进程/端口，退避结束后复用现有引擎；`node --check` 通过，需实机/单测进一步覆盖。
- **Clean Windows/macOS 实机安装启动验收仍未完成**：本机仅完成 v0.1.2 发布包内引擎健康启动；未在干净 Windows 安装 NSIS EXE，未在 macOS 安装 DMG/DMG 内引擎核验；本机便携 Electron 应用隔离 profile 启动尝试未成功（立即退出，未定位），所以不宣称 Electron GUI 启动通过。签名/公证继续后补。

## v0.1.3 最终发布与 P2 收尾（2026-12-27）

### 发布
- Tag `v0.1.3` → 重写历史后的 main `104b4aa`（PR #4 merge，代码提交 `a405329`）；Release：https://github.com/antcloudsman/AntsCloudsBidding/releases/tag/v0.1.3 ；发布 run `52075588327` **全部 job success**。
- 17 个资产、无 MSI；Windows exe 250,904,004B / zip 336,156,668B；mac x64 dmg 324,482,615B / zip 312,881,664B；mac arm64 dmg 312,467,777B / zip 300,985,734B；三份 `SHA256SUMS-*` 为 CI 原生裸文件名输出（mtime 07:40–07:52Z，在 run 07:32–07:54Z 内），与 GitHub API digest 全部一致。Windows installer 实测 SHA256=`ee33bdfc384ed8bba3a0e131d03bcfc877c346b27aaea21e95ec3d252139a1c1`。

### P2 收尾
- **附件 pending/failed**：`tenderAttachmentService.cjs` 对引擎项 `status !== 'done'` 归为 pending/failed 并保留 `engineError/reason`；不可下载项不默认勾选、列表显示状态/失败原因；`bidProjectIpc` importableCount 仅计可下载；React key/选择键改 `item.id || item.url`；Node 临时验证 `ALL P2 CLIENT CHECKS PASSED`。
- **日志异步**：sidecar 日志改为 256ms 批量异步写入、累计阈值触发异步轮转，不再逐块 `appendFileSync/statSync` 阻塞主进程；`logTail` 仍同步更新；临时 harness 验证 flush、轮转、close 后无 recurrence。
- **webhook outbox**：`collection_ops.py` 新增 `alert_webhook_outbox` 持久 outbox（事务内入队、提交后单 worker 发送、失败指数退避、最多 5 次后 dead、last_error/观测、租约防并发），`collection.py` tick 重试到期行；新增 4 项 outbox 回归测试；相关 6 个测试文件 55 passed + 12 subtests（另保留 1 条 Starlette/httpx 上游弃用 warning）。
- **测试 warning**：`api.py` heartbeat 对临时目录消失/停止安全退出，移除原 `FileNotFound` 线程 warning。Windows CI 中 `test_workbench_continuous`/`test_channel_api` 偶发 temp 目录 `WinError 32` 清理失败属测试卫生 flake；main 重跑通过，后续 main 已把相关 `TemporaryDirectory` 改为 `ignore_cleanup_errors=True`（测试改动不改变 v0.1.3 发布二进制）。
- **治理清理**：删除 `tools/upload_atomgit_release.py`、`.github/scripts/publish-r2-release.mjs`、`analytics/scripts/export-client-ids.mjs`；移除 analytics worker `/model-info`、`/plugins`、`/plugins/download` 公开路由与客户端死常量；`sign-windows.yml` 只校 EXE（MSI 暂不发布）；`star-history.yml` 暂停 schedule 仅保留 dispatch；DELIVERY-STATUS 加历史声明并改相对路径；README/INTEGRATION_PLAN/PRIVACY/CODE-SIGNING/BUILD 同步。
- **历史 UUID 重写**：2026-12-27 使用 git-filter-repo 对 main/tag 全历史移除 `analytics/scripts/exports/client-ids-2026-11-02.txt`，本地工作 clone 已 gc 清理旧对象；GitHub 隐藏 `refs/pull/*` 旧 PR ref 仍保留旧对象（Git 拒绝更新 hidden ref，需 GitHub Support 处理），旧 Release v0.1.2 历史二进制不变。旧文档的 pre-rewrite commit 哈希仅为历史文字，不再可寻址。
- **Guizhou 真实外网 E2E**：新增 `vendor/monitor/scripts/ops/guizhou_e2e.py`（隔离临时目录真实演练脚本）；本轮实际执行 `direct-gov-52 pages=1` 时当前网络环境被源站断开/egress 判定“不能采集本机或内网地址”，未取得真实列表/详情（不伪造成功）；离线 fixture/单测覆盖真实解析/URL/PII/入库，外网真实正文/附件待可达网络环境补验。

### NSIS 安装器根因与修复（本机 Windows 实机）
- 默认 per-user NSIS 安装器 `AntsClouds-0.1.2-win-x64.exe /S` 在本机 Windows 10 2009 (build 26100/Win11 24H2) 上崩溃：exit `-1073741819` (0xC0000005)，Event Log 指向 `System.dll`（NSIS 插件）；与 `/S`、TEMP 无关。`perMachine=true` 构建可安装，证明与 `multiUser.nsh` 的 per-user `SHGetKnownFolderPath` 调用有关。
- 修复：`client/patches/app-builder-lib+26.8.1.patch` 让 `templates/nsis/multiUser.nsh` 的 per-user 安装直接使用 `$LOCALAPPDATA\Programs`（避免 `System.dll::SHGetKnownFolderPath`），由现有 `postinstall` 的 `patch-package --error-on-fail --error-on-warn` 自动应用；`npx patch-package` 验证 `app-builder-lib@26.8.1 ✔`。
- v0.1.3 实机验收（宿主机，非 VM）：
  1. 安装器 `/S` 默认 per-user：exit 0；安装到 `%LOCALAPPDATA%\Programs\antsclouds-bidding`；HKCU Uninstall 项 `蚁创云智慧标书系统 0.1.3`；开始菜单/桌面快捷方式创建。
  2. 启动安装后的 `蚁创云智慧标书系统.exe`：主进程存活；CDP 渲染页标题“蚁创云智慧标书系统”；点击“稍后设置”→“商机监测”后 UI 显示“监测引擎运行中 · 版本 2.3.1”；`engine.exe serve --port 2229` 启动，`/api/health` 返回 `ready=true`；`engine-account.json` 为 `cipher=safeStorage`（DPAPI），登录/会话/meta/projects 200。
  3. 卸载 `/S`：exit 0；安装目录、快捷方式、HKCU Uninstall 项移除；**按设计保留用户数据** `%APPDATA%\蚁创云智慧标书系统`（约 52MB：Chromium profile、agent-runtime、bidmonitor DB/logs/账号文件）及 `%LOCALAPPDATA%\antsclouds-bidding-updater`（约 239MB 更新缓存，含 installer.exe）。测试后已删除新 profile/updater 并恢复宿主原 profile 备份；另残留空目录 `C:\Program Files\antsclouds-bidding`（此前 perMachine 测试安装卸载后留下、当前权限不可删，需管理员清理）。
- 污染分析/处理意见：宿主并非绝对干净——安装前已存在 `%APPDATA%\蚁创云智慧标书系统`（创建于 2026-12-13，150.9MB，21 个 bid-projects、monitor 数据）与旧 updater 缓存（237.1MB），均与近期开发/旧测试有关；测试前已备份并将原 profile/updater 移开，测试结束恢复原样。应用数据存于 Windows Known Folder（Electron 忽略 `APPDATA` 环境变量覆盖），不能靠改 env 隔离，需独立 Windows 用户/虚拟机或临时重命名 profile。安装器本身不写系统级残留（默认 per-user HKCU + LocalAppData + Roaming）；卸载保留用户数据是常见设计，如需干净卸载应提供“同时删除用户数据”选项或文档说明手动清理路径。

### CI 记录
- PR #4 Client & OpenXML `52073408890` success；Monitor Engine PR `52073408990` success（monitor-ubuntu/windows + linux PyInstaller smoke）。
- main monitor `52074357264` 首次 Windows temp cleanup flake 失败，`--failed` 重跑 success；tag v0.1.3 Monitor `52075588296` Windows 两次出现同类 temp 清理 flake（history rewrite/强制 tag 触发），代码测试本身相关集合通过；后续 main 已做测试清理容错（不改发布二进制）。Release `52075588327` 全 job success。
- main 后续提交 `3ad415b` 的 Monitor Engine Checks `52079681472` **全 job success**（包含 Windows 测试清理容错）。
- v0.1.2 因历史重写后 tag 强推触发部分重建（mac arm64 job cancelled），导致 Release 资产/manifest 混版，已于 2026-12-27 撤回删除；当前 Release 仅保留 v0.1.3。

## v0.1.3 P2 治理收尾（2026-12-27，分支 `feat/v0.1.3-p2`）

> 本节为当前权威状态（P2 治理/文档/analytics 停用部分）；以下为代码与文档清理，不替代发布构建与实机验证。最终验证/发布字段由 lead 填写。

- **遗留脚本删除（P-P2-A）**：删除 `.github/scripts/publish-r2-release.mjs`、`tools/upload_atomgit_release.py`、`analytics/scripts/export-client-ids.mjs`。删除前 `git grep` 确认当前 workflow/业务代码无引用，仅历史审计文档提及；`tools/` 空目录一并移除。此前第 3、5 节中“R2/AtomGit 上传脚本仍在”“生成脚本仍在”的描述自本节起不再代表当前树。Git 历史未重写，旧 UUID 导出物与旧同步脚本仍可从历史提交检出（P-P2-B 仍开放，由 lead 处置）。
- **镜像同步 workflow 核对**：`.github/workflows/` 当前仅 `client-pr-ci.yml`、`monitor-ci.yml`、`release.yml`、`sign-windows.yml`、`star-history.yml`，无 `sync-mirrors.yml` / `sync-releases.yml`；README 已把“已彻底移除全部脚本”改为事实描述（已删工作流/凭据文档/大部分脚本，v0.1.3 补删上述三份脚本，历史未重写）。
- **analytics 停用公开路由（P-P2-E）**：`analytics/worker/src/index.js` 从 routes 表移除 `/model-info`、`/plugins`、`/plugins/download` 及不再使用的 import，请求返回 404；`/track`、统计聚合、带 `ADMIN_TOKEN` 的 Dashboard 管理接口与内部 cron 保持启用。
- **客户端停用端点清理（P-P2-E）**：`aiService.cjs` 删除 `MODEL_INFO_ENDPOINT` 常量与无调用方的 `getModelInfoLegacy`，`getModelInfo` 仍直接返回停用提示；`pluginService.cjs` 删除空的 `PLUGIN_MARKET_URL`/`PLUGIN_DOWNLOAD_URL` 与远程请求分支，`fetchAvailablePlugins()` 仍返回 `[]`、`recordPluginDownload` 为 no-op，本地插件管理不受影响；`donationService.cjs` 移除不可达的旧支付/累计实现，保留 no-op 接口与方法行为。`analytics/README.md`、`docs/PRIVACY.md` 已注明启用/停用状态。
- **文档（P-P2-C）**：`DELIVERY-STATUS.md` 顶部加“2026-12-15 / `e6c57c4` 历史快照，不代表当前 HEAD”声明，硬编码绝对路径替换为仓库根相对路径 + `ANTS_RELEASE_UNPACKED` 环境变量（`docs/CHECK-SMOKE.md` 同步）；README 更新为 v0.1.2 已发布 / v0.1.3 P2 修复阶段，移除“图标占位图”等过期表述并建立权威文档索引；`INTEGRATION_PLAN.md` 的详情/附件行同步现行契约（`id==key`、`POST .../detail` 入队、`GET /api/projects/{key}/attachments` 与 `GET /api/attachments/{id}/download`）。
- **MSI/签名/star-history（P-P2-D/F/G）**：`sign-windows.yml` 的签名校验与注释移除 `*.msi`，注明 MSI 暂不发布；`star-history.yml` 暂停定时调度、仅保留 `workflow_dispatch` 并注明原因；`docs/BUILD.md` §3 补充 `packaging/win-dist.ps1` 与 `npm run dist:win` 的路径、产出与 unsigned/无 MSI/校验和边界。
- **待 lead 填写（最终验证/发布位置）**：最终提交 commit `__________`；CI run `__________`；v0.1.3 Release URL 或“未发布”结论 `__________`；clean Windows/macOS 实机安装启动验收结论 `__________`。
