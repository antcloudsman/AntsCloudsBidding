# 蚁创云智慧标书系统 · AntsClouds Bidding System

> 一体化标书系统（单机桌面）：**标的平台监测 → 信息挖掘 → 条件分析 → 标书编写 → 合规分析 → 废标分析 → 生成标书**
>
> 仓库：<https://github.com/antcloudsman/AntsCloudsBidding>　许可证：**AGPL-3.0**

<p align="center">
  <img src="docs/assets/brand/icon-1024.png" alt="AntsClouds Bidding System" width="128">
</p>

> 注：仓库内图标为**占位图**，正式品牌图标待后续设计替换（见 [docs/BRAND.md](docs/BRAND.md)）。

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

> 当前处于 **Phase 0（落库与环境基线）**，尚未产出可运行安装包。各子系统的构建方式以其自身说明为准，避免本文件与实现漂移。

| 子系统 | 入口 | 说明 |
| --- | --- | --- |
| 统一壳 | `cd client && npm ci && npm run dev` | 需 Node.js 22；`npm run build` = `tsc --noEmit && vite build` |
| 打包 | `cd client && npm run dist:win` | Windows x64 安装包与 ZIP，产物在 `client/release/` |
| Word/OpenXML 助手 | `openxmlhelper/` | 需 .NET 10 SDK |
| 监测引擎 | `vendor/monitor/run_workbench.py` | 需 Python 3.10+，见 `vendor/monitor/README.md` |

开发规范见 [AGENTS.md](AGENTS.md)；壳侧详细开发说明见 `client/开发说明.md`。

---

## 文档

| 文档 | 内容 |
| --- | --- |
| [docs/INTEGRATION.md](docs/INTEGRATION.md) | 整合可行性分析：两侧能力对照、三条路线取舍、六大风险与对策 |
| [docs/INTEGRATION_PLAN.md](docs/INTEGRATION_PLAN.md) | 开发计划：目标架构、领域模型（`bid_project`）、分阶段实施、代码锚点 |
| [docs/BRAND.md](docs/BRAND.md) | 品牌规范：命名、图标（占位）、色板、视觉注入点 |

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

- 当前状态：**SignPath Foundation 申请准备中/待审批**；获批前 Windows 安装包未签名，系统可能提示"未知发布者"。详见 [docs/CODE-SIGNING-POLICY.md](docs/CODE-SIGNING-POLICY.md)。
- 团队角色：
  - Committers and reviewers: [antcloudsman](https://github.com/antcloudsman)
  - Approvers: [antcloudsman](https://github.com/antcloudsman)
- 签名对象：Windows x64 安装包与应用主程序 EXE（由 GitHub Actions 从本仓库源码构建）。
- 隐私政策：[docs/PRIVACY.md](docs/PRIVACY.md)

## Privacy

本程序默认不向维护者或第三方服务器上报数据。联网只发生在：你配置的模型服务、公开招投标网站采集、检查 GitHub 更新、你主动启用的可选服务。完整说明与已停用的上报项见 [docs/PRIVACY.md](docs/PRIVACY.md)。
