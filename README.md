# 蚁创云智慧标书系统 · AntsClouds Bidding System

> 一体化标书系统（单机桌面）：**标的平台监测 → 信息挖掘 → 条件分析 → 标书编写 → 合规分析 → 废标分析 → 生成标书**
>
> 仓库：<https://github.com/antcloudsman/AntsCloudsBidding>　许可证：**AGPL-3.0**

<p align="center">
  <img src="docs/assets/brand/icon-1024.png" alt="AntsClouds Bidding System" width="128">
</p>

> 品牌资源位于 `docs/assets/brand/`（`icon-1024.png`、`logomark.svg`），命名与视觉规范见 [docs/BRAND.md](docs/BRAND.md)。

---

## 这是什么

一个**单机、开箱即用、开源**的投标全流程桌面客户端。它把「找标」和「写标」两条原本割裂的链路合成一条：

```
自动监测招标公告 → 告警推送
        ↓
人工核对察看、判断是否有价值          ← 人工硬门槛 1
        ↓
舍弃归档        有价值 → 人工缴费、人工下载标书   ← 人工硬门槛 2
        ↓
上传招标文件 → 深度解析（资格 / 评分 / 废标 / 暗标条款）
        ↓
标书编写（目录 + 正文 + 全局事实 + 知识库复用）
        ↓
合规分析（查重 / 错别字 / 逻辑 / 暗标合规）→ 废标分析（逐条款应答核对）
        ↓
生成标书（导出 Word）
```

产品定位与边界（重要）：

- **辅助工具**，不构成评标结论或法律意见；废标/合规结论必须由人工最终确认。
- 标书由**使用者自带模型的 API Key** 生成，本软件不内置、不代理、不转售模型额度。
- 缴费与下载由**人工完成**；软件负责收录、判断、解析、编写与审查。

---

## 目录结构

本仓库是一个 monorepo：以 [OpenBidKit / 易标投标工具箱](https://github.com/FB208/OpenBidKit_Yibiao) 的客户端为**统一壳基底**，[BidMonitor-AI](https://github.com/zhiqianzheng/BidMonitor-AI) 作为**内置监测引擎**纳入 `vendor/monitor/`。

```text
AntsCloudsBidding/
├── client/                    统一 Electron 壳（OpenBidKit 客户端主体：Main / preload / React Renderer）
│   ├── electron/              Main、preload、IPC 与本地服务（业务逻辑在 services/*.cjs）
│   └── src/                   Renderer（app / components / features / shared / styles）
├── openxmlhelper/             .NET 10 Word / Open XML 助手（标书导出）
├── analytics/                 Cloudflare Worker 在线服务（公告、更新日志、插件、统计等）
├── sql/                       workspace_schema.sql（标书侧 SQLite 目标结构）
├── scripts/                   壳侧构建与校验脚本
├── assets/                    客户端静态资源
├── vendor/monitor/            内置监测引擎（Python 3.10+，FastAPI 工作台，headless 运行）
├── docs/                      本项目文档（整合方案、开发计划、品牌规范）
├── LICENSE                    GNU AGPL-3.0
├── NOTICE                     上游归属声明（AGPL §7(b)，必须保留）
└── README.md                  本文件
```

---

## 构建与运行

> 当前状态（2026-12-27，v0.1.3）：**v0.1.3** 是当前唯一保留的正式 Release（unsigned；含 P2 收尾、NSIS per-user 安装修复与 UUID 历史重写；tag `v0.1.3` 指向重写后 main `104b4aa`，17 个资产、无 MSI）：https://github.com/antcloudsman/AntsCloudsBidding/releases/tag/v0.1.3 。v0.1.0、v0.1.1 因冻结引擎缺少 uvicorn 已撤回删除；v0.1.2 在历史重写后触发部分重建导致资产/manifest 混版，已一并撤回删除（旧文档中 `ba33982` 等 pre-rewrite 哈希不再可寻址）。**代码签名暂缓**（unsigned，获批后补）；每个 Release 附带 `SHA256SUMS-*.txt` 供校验（MSI 暂不发布）。Windows 宿主机已完成 v0.1.3 默认 per-user 安装、启动、监测页与冻结引擎健康验收；macOS 真机验收待用户后续执行。[docs/DELIVERY-STATUS.md](docs/DELIVERY-STATUS.md) 仅是 2026-12-15 / `e6c57c4` 的历史快照，不代表当前 HEAD。

| 子系统 | 入口 | 说明 |
| --- | --- | --- |
| 统一壳 | `cd client && npm ci && npm run dev` | 需 Node.js 22；`npm run build` = `tsc --noEmit && vite build` |
| 打包 | `cd client && npm run dist:win` / `npm run dist:mac` | 先由 `scripts/prepare-monitor-engine.cjs` 在宿主平台/架构原生构建监测引擎（PyInstaller）并断言产物存在，再调用 electron-builder；产物在 `client/release/`，详见 [docs/BUILD.md](docs/BUILD.md) |
| Word/OpenXML 助手 | `openxmlhelper/` | 需 .NET 10 SDK |
| 监测引擎 | `packaging/monitor-engine/build.py`（随安装包内置于 `resources/monitor/engine`） | 需 Python 3.12 + `vendor/monitor/requirements.txt` + `pyinstaller`；`npm run prepare-monitor-engine` 校验宿主平台/架构并断言 `out/engine/engine(.exe)`。开发态仍可 `python vendor/monitor/run_workbench.py` |

开发规范见 [AGENTS.md](AGENTS.md)；壳侧详细开发说明见 `client/开发说明.md`。

---

## 文档（权威索引）

状态与验证以以下文档为准，按优先级：`PROD-READINESS-FIXES-2026-12-26.md`（最新状态与发布核验）→ `PRE-RELEASE-AUDIT-2026-12-26.md`（发布前审计及 v0.1.3 关闭记录）→ `AUDIT-2026-12-26-FULL.md`（全量审计基线）。

| 文档 | 内容 |
| --- | --- |
| [docs/AUDIT-2026-12-26-FULL.md](docs/AUDIT-2026-12-26-FULL.md) | 最新全量审计（P0/P1/P2 分级与取证）；生产化修复的输入 |
| [docs/PROD-READINESS-FIXES-2026-12-26.md](docs/PROD-READINESS-FIXES-2026-12-26.md) | **当前权威状态**：生产化修复记录、v0.1.3 发布核验、P2 收尾、NSIS 安装器修复与 Windows 实机验收 |
| [docs/PRE-RELEASE-AUDIT-2026-12-26.md](docs/PRE-RELEASE-AUDIT-2026-12-26.md) | 发布前联合复审报告及 v0.1.3 P2 关闭记录 |
| [docs/RELEASE-READINESS-REVIEW-2026-12-18.md](docs/RELEASE-READINESS-REVIEW-2026-12-18.md) | 发布就绪复核（历史基线） |
| [docs/DELIVERY-STATUS.md](docs/DELIVERY-STATUS.md) | 历史交付快照（2026-12-15 / `e6c57c4`，不代表当前 HEAD） |
| [docs/PHASE6-REPORT.md](docs/PHASE6-REPORT.md) | Phase 6 报告（最终阶段交付） |
| [docs/CODE-SIGNING-POLICY.md](docs/CODE-SIGNING-POLICY.md) | 代码签名政策：当前 unsigned 暂缓、未来 SignPath 入口与校验和说明 |
| [docs/BUILD.md](docs/BUILD.md) | 构建、打包与监测引擎内嵌说明 |
| [docs/PRIVACY.md](docs/PRIVACY.md) | 隐私政策与已停用的联网项（模型信息查询、插件市场、打赏） |
| [analytics/README.md](analytics/README.md) | Analytics Worker/Dashboard 说明；公开 `/model-info`、`/plugins`、`/plugins/download` 已停用 |
| [docs/INTEGRATION.md](docs/INTEGRATION.md) | 整合可行性分析：两侧能力对照、三条路线取舍、六大风险与对策 |
| [docs/INTEGRATION_PLAN.md](docs/INTEGRATION_PLAN.md) | 开发计划：目标架构、领域模型（`bid_project`）、分阶段实施、代码锚点 |
| [docs/BRAND.md](docs/BRAND.md) | 品牌规范：命名、图标、色板、视觉注入点 |

---

## 许可证与来源

本项目整体以 **GNU Affero General Public License v3.0** 发布（见 [LICENSE](LICENSE)）。

它整合了两个开源项目，**其作者归属声明按 AGPL-3.0 第 7(b) 条必须保留**，详见 [NOTICE](NOTICE)：

- [OpenBidKit / 易标投标工具箱](https://github.com/FB208/OpenBidKit_Yibiao) — AGPL-3.0，作者 mark / yibiaoai（客户端主体）
- [BidMonitor-AI](https://github.com/zhiqianzheng/BidMonitor-AI) — MIT，并入后保留原版权声明（`vendor/monitor/THIRD-PARTY-MIT.txt`）

**通过网络提供服务时，须按 AGPL-3.0 第 13 条向网络用户提供完整对应源代码。**

---

## 免责声明

本软件仅提供信息聚合与文档处理辅助，不保证采集到的公告完整、及时或准确，也不保证生成内容可直接投标。使用者应自行核验招标文件原文与自身资质，并对最终提交的投标文件负全部责任。

---

## Code signing policy

Free code signing provided by [SignPath.io](https://about.signpath.io), certificate by [SignPath Foundation](https://signpath.org).

- 当前状态：**代码签名暂缓（unsigned build）**，Windows/macOS 发布产物均未签名，系统可能提示"未知发布者"；这是经确认的临时状态。SignPath 申请材料与手工签名工作流保留作为未来入口，获批后再启用。每个 Release 随附 `SHA256SUMS-windows-x64.txt`、`SHA256SUMS-macos-x64.txt`、`SHA256SUMS-macos-arm64.txt` 供下载后校验完整性。详见 [docs/CODE-SIGNING-POLICY.md](docs/CODE-SIGNING-POLICY.md)。
- 本仓库**只发布 GitHub Release**，不做 Gitee / AtomGit / 镜像 Release 同步。`sync-mirrors.yml`、`sync-releases.yml` 等工作流、镜像凭据文档与大部分同步脚本已在生产化修复中删除；v0.1.3 P2 又补删了此前遗漏的 R2 发布脚本（`.github/scripts/publish-r2-release.mjs`）、AtomGit 上传脚本（`tools/upload_atomgit_release.py`）与遥测 UUID 导出脚本（`analytics/scripts/export-client-ids.mjs`）。**2026-12-27 已重写 main/tag 的 Git 历史以移除旧遥测 UUID 导出文件**（原 UUID 文件不再存在于 main/tag 可达历史；旧 pre-rewrite 提交哈希失效）；GitHub 隐藏的 `refs/pull/*` 旧 PR ref 仍由 GitHub 保留、普通 push 被拒绝，彻底清除这些只读隐藏 ref/缓存需 GitHub Support 介入；旧 Release v0.1.2 的历史二进制资产保持不变。
- 团队角色：
  - Committers and reviewers: [antcloudsman](https://github.com/antcloudsman)
  - Approvers: [antcloudsman](https://github.com/antcloudsman)
- 签名对象：Windows x64 安装包与应用主程序 EXE（由 GitHub Actions 从本仓库源码构建）。
- 隐私政策：[docs/PRIVACY.md](docs/PRIVACY.md)

## Privacy

本程序默认不向维护者或第三方服务器上报数据。联网只发生在：你配置的模型服务、公开招投标网站采集、检查 GitHub 更新、你主动启用的可选服务。完整说明与已停用的上报项见 [docs/PRIVACY.md](docs/PRIVACY.md)。
