# Phase 0 执行报告（环境基线验证）

> 仓库：<https://github.com/antcloudsman/AntsCloudsBidding>　分支：`main`　首次提交：`6491bcf`
> 执行时间：2026-12-12　执行环境：Windows / PowerShell / 本机
> 结论：**P0 全部退出条件达成**，另发现 3 处需在 P1 前处理的事实偏差（见 §4）。

---

## 1. 落库结果【已完成】

| 项 | 结果 |
| --- | --- |
| 仓库 | `antcloudsman/AntsCloudsBidding`，**PUBLIC**，默认分支 `main` |
| 首次提交 | `6491bcf`（本地 HEAD 与远端一致，工作树干净） |
| 文件规模 | 1136 个文件 / 76.51 MB（staged） |
| 推送 | pack 45.67 MB，13.54 MB/s，`* [new branch] main -> main` |

**monorepo 结构（已落库）**：

```text
AntsCloudsBidding/
├── client/ openxmlhelper/ analytics/ sql/ scripts/ tools/ assets/   ← OpenBidKit（统一壳基底）
├── vendor/monitor/                                                  ← BidMonitor-AI（监测引擎）
├── docs/  ├── INTEGRATION.md  ├── INTEGRATION_PLAN.md  ├── BRAND.md
│          ├── assets/brand/（占位图标）└── upstream/（上游 README 归档）
├── LICENSE（AGPL-3.0，沿用上游原文）
├── NOTICE（合并两上游归属声明，AGPL §7(b)）
├── README.md（顶层，重写）
└── AGENTS.md（顶部追加整合期三条约定）
```

**许可合规落地**：

- `LICENSE` 沿用上游 AGPL-3.0 原文（未改动）。
- `NOTICE` 完整保留 OpenBidKit 中文/英文归属段（**原文照抄，含作者、邮箱、版权年、§7(b) 说明**），并新增 BidMonitor-AI 段。
- `vendor/monitor/THIRD-PARTY-MIT.txt` 保留 BidMonitor-AI 原 MIT 全文（MIT 兼容并入 AGPL 的合规要求）。
- MIT→AGPL 的再许可说明写入 `NOTICE` 第二节。

**未入库的内容（有意排除，规则已写入 `.gitignore`）**：

- `vendor/monitor/` 的运行数据（`runtime/`、`data/`）、构建产物（`packaging/build`、`packaging/dist`、`dist/`）、`docker/.build-logs/`；
- 来源普查大文件（`candidates.json` 29.8MB、`candidates.csv` 7.2MB、`excluded-links.csv` 6.5MB、`hosts.csv` 1.6MB）——保留 `METHOD.md`、`PROGRESS.md`、`IMPORT.md` 等说明文档，数据按 `.gitignore` 注释指引从上游客库获取；
- `packaging/` 整个目录（158MB，纯打包产物）。
- 注：`client/vendor/openxml-tools/` 亦被上游 `.gitignore` 排除（.NET 助手为构建期产物，由 `prepare-openxml-helper` 生成），与上游一致。

---

## 2. 双端可构建性验证【已完成】

### 2.1 监测引擎（Python）

| 步骤 | 结果 |
| --- | --- |
| 独立 venv | `vendor/monitor/.venv`（Python 3.12.10） |
| 依赖安装 | `deploy/requirements.in` 全部安装成功，**10.1 分钟** |
| 关键版本 | fastapi 0.163.1 / uvicorn 0.54.0 / httpx 0.28.1 / requests 2.34.2 / beautifulsoup4 4.15.0 / lxml 6.1.3 / cryptography 50.0.2 |
| 包导入 | `from apps.workbench.bidmonitor_workbench import __main__` → OK |
| 启动 | `run_workbench.py --no-browser --port 8799` → 输出 `BidMonitor is running: http://127.0.0.1:8799` |
| **健康探针** | `GET /api/health` → **200** `{"app":"bidmonitor-workbench","version":"2.3.1","deployment":"standard","ready":true,"library_read_only":false}` |
| 首页 | `GET /` → 200（855 字节，登录页） |
| 业务接口 | `GET /api/meta` → **401 Unauthorized**（见 §4.3） |

### 2.2 统一壳（Electron + React）

| 步骤 | 结果 |
| --- | --- |
| `npm ci` | **exit 0，21 分钟，978 包** |
| patch-package | `@docx-editor.dev/core@2.15.0` ✔ 应用成功 |
| 原生模块 | `better-sqlite3` 按 **electronVersion=41.10.2 arch=x64** 重建完成（`completed installing native dependencies`） |
| `npm run build` | **exit 0，0.4 分钟**（`tsc --noEmit && vite build`，vite 构建 9.42s） |
| 产物 | `client/dist/` 生成，主包 `index-CX7bKlO8.js` 3.72MB（gzip 1.11MB） |
| 警告 | 仅 chunk >500kB 的既有告警（上游 `AGENTS.md` 明确：非失败） |
| Electron 二进制 | `node_modules/electron/dist/electron.exe`，**FileVersion/ProductVersion = 41.10.2**，`dist/version` = 41.10.2，与 `devDependencies` 一致 |

> **一处易误读**：`electron.exe --version` 在 PowerShell 下打印 `v24.18.0`，那是 Electron 内置的 Node 版本；**Electron 版本以 `dist/version` 与文件 `FileVersion` 为准 = 41.10.2**。不构成版本错配。

---

## 3. 网络实测（决定后续 CI/依赖策略）

| 通道 | 实测 | 结论 |
| --- | --- | --- |
| GitHub **git 协议**（clone） | 10 分钟停在 0.03MB，残留 `shallow.lock` | **不可用**，勿用 `git clone` 拉上游 |
| **codeload zipball** | 46.52 MB / 1023.9s ≈ **45 KB/s** | 可用但慢，`--depth 1` 不解决问题 |
| **PyPI** | fastapi 依赖树 10.1 分钟 ≈ **20 KB/s** | 可用但慢 |
| **npm registry** | 978 包 / 21 分钟 | 可用，中等速度 |
| **git push** | 45.67 MB / 3.4s ≈ **13.5 MB/s** | 快 |

**实践结论**：拉上游用 zipball；给 CI 加缓存（npm/pip）；本地开发不必反复重装。

---

## 4. 发现的事实偏差与更正（重要）

### 4.1 监测侧 API 路由此前写错，已更正【已修文档】

我此前在 `INTEGRATION_PLAN.md` 里写的 `/add_project`、`/search`、`/convert`、`/health`、`/detail` 等**裸路径均为错误推断**。实际源码（`api.py`）为：

| 旧（错） | 实际 |
| --- | --- |
| `POST /add_project` | `POST /api/projects` |
| `GET /search` | **不存在独立路径** → `GET /api/projects`（搜索参数挂在项目列表上） |
| `POST /convert` | `POST /api/projects/{key}/lead` |
| `GET /detail` | `GET /api/projects/{key}` |
| `POST /edit_project` | `PATCH /api/projects/{key}` |
| `POST /refresh_detail` | `POST /api/projects/{key}/detail` |
| `GET /health` | `GET /api/health` |
| `GET /meta` | `GET /api/meta` |
| `GET /export` | `GET /api/export` |
| `POST /edit_lead` | `PATCH /api/leads/{key}` |
| `POST /add_note` | `POST /api/leads/{key}/notes` |

`INTEGRATION_PLAN.md` §3.2 已改为**实测路由全景表**。教训：**路由必须启动实测，不能靠函数名推断**。

### 4.2 `refresh_detail` 返回 410 —— 官方确认无正文/附件

`POST /api/projects/{key}/detail` 直接 `raise HTTPException(410, "工作台仅收录标题、原始链接和发布时间，请打开原始链接查看公告")`。

**这从源码层面证实了整合方案的核心假设**：监测引擎只到"标题 + URL + 发布时间"，**招标文件本体必须靠人工下载/上传**（与 D10 工作流一致），不存在"自动抓附件"的既有能力可复用。

### 4.3 单机也必须认证（P1 桥接的硬约束）

- `GET /api/meta` → **401**，未登录不可用。
- 机制：Cookie `bidmonitor_session`；服务端 `sessions` 表（`token_hash/user_id/csrf/expires_at`）；`SESSION_SECONDS = 12*3600`；登录 `POST /api/auth/login` 返回 `{token, csrf, user}`；管理员初始化 `manage.py init-admin --username X --password-file <path>`（**密码走文件，不走命令行**）。

**对 P1 的影响**：`bidMonitorSidecar.cjs` 必须实现「首启建管理员 → 代登录 → 持有 cookie/CSRF → 401 时自动重登」，且对 Renderer 隐藏这层。这解释了 D14「不砍多角色」的额外价值：登录/角色链路本来就要走，砍掉反而要多做一套旁路。

### 4.4 Node 版本偏差（P1 前必须定）

- 本机系统 Node：**v24.13.0**；npm 11.6.2。
- 上游 `AGENTS.md` 明确 Release CI 使用 **Node 22**；`client/package.json` 未声明 `engines`。

**建议**：在仓库根加 `.nvmrc`/`.node-version` 固定 **22**，并要求开发机与 CI 一致。当前 v24 下 `npm ci` + `build` 均通过，属"未验证的额外风险"而非已知失败——但 `better-sqlite3` / `electron-builder` 在 Node 24 上的边缘问题不值得冒。

---

## 5. P0 退出条件核对

| # | 条件 | 状态 |
| --- | --- | --- |
| 1 | 仓库落库（含两源 + 许可 + 文档） | ✅ `6491bcf`，PUBLIC |
| 2 | 监测引擎可启动、健康探针通 | ✅ `/api/health` 200，v2.3.1 |
| 3 | 统一壳可装依赖、可构建 | ✅ `npm ci` + `npm run build` 均 exit 0 |
| 4 | Electron 二进制与原生模块 ABI 对齐 | ✅ 41.10.2 / better-sqlite3 已重建 |
| 5 | AGPL 合规落地 | ✅ LICENSE + 合并 NOTICE + MIT 保留 |
| 6 | 品牌资产占位到位 | ✅ 双形态 + `BRAND.md` 替换约定 |
| 7 | golden set | ⏸ 按 D16 后移（历史库后期提供），P0 不阻塞 |

---

## 6. P1 开工前置项（按优先级）

1. **定 Node 22**：加 `.nvmrc`/`engines`，避免团队环境漂移。
2. **认证桥接设计**：`bidMonitorSidecar.cjs` 的启动/建管理员/登录/cookie 保持/401 重登状态机（§4.3）。
3. **sidecar 打包 spike**：PyInstaller `--onedir` 对 `collectors/registry.py` 动态 import 的 `--collect-submodules` 兜底，与 `extra_sources.json` 等 data files 的 `--add-data` 清单（§8.2 已列）。
4. **端口协商**：`--port` 动态分配 + `/api/health` 就绪门 + 崩溃退避重启。
5. **业务快照契约**：`bid_project.origin_notice_json` 字段集，直接对齐 `GET /api/projects` 返回项（`title/url/source/published_at/region/industry/notice_type` + `key`）。
