# BidMonitor × OpenBidKit 整合开发计划（v2 · 最终决策版）

> 本文是 [INTEGRATION.md](INTEGRATION.md)（可行性分析）的下游执行计划。v2 依据用户最终决策收敛，**推翻了 v1 关于「多租户/SaaS/服务化必改清单」的大部分工作量**。凡标注【已核】为读代码确认的事实，【决策】为用户本轮拍板，【假设】为待 Phase 0 复验的推测，【待定】为需要再确认的决策点。目标：**零幻觉**——所有结论都落在两份源码的可核锚点上。

---

## 0. 决策基线（本计划的输入）

| # | 决策项 | 用户答复 | 对架构的影响 |
|---|---|---|---|
| D1 | 路线 | 先同一壳、一个入口、一致体验，最终完全一体化 | 选定"统一 Electron 壳 + 内置引擎"；无需另开两条路线 |
| D2 | 许可证 | 接受整体 AGPL 开源（靠服务变现），不再联系上游 | 全仓 AGPL，仅保留 NOTICE 归属义务；无商务谈判 |
| D3 | 交付形态 | **单机** | 无多租户、无公网服务化、无租户隔离 → 消掉 v1 第六节 5 的全部网络化改造 |
| D4 | 商业模式 | 靠服务变现（本期主要是产品成型，变现后置） | 不阻断开发；计费/配额非本期必需 |
| D5 | 客户类型 | 投标企业自用；等保/密评/涉密后期再考虑 | 本期单用户自用即可，安全做"模型网关脱敏"而不做等保全套 |
| D6 | 团队 | 能投 Node/Electron 人力 | 稀缺资源是 Electron/Node，故**不重写 Python 采集器** |
| D7 | 评测资产 | 有历史标书库与中标结果 | 可做差异化的"条件分析"与 golden set 回归 |
| D8 | 模型 | 客户自带 KEY、自行配置 | 模型层做"统一配置 + 脱敏外发 + 本地模型可选"，无中央 token 成本 |
| D9 | 预算/时间 | 无限预算、无月度 token 上限 | 不设死线，但仍按依赖链分期，避免无谓返工 |
| D10 | 工作流 | 见下（人工核对 + 人工缴费下载是硬门槛） | 决定"条件分析"分两级：轻量初筛 + 深度解析 |
| D11 | 产品名 | 蚁创云智慧标书系统 / AntsClouds Bidding System（简称 蚁创云 / AntsClouds） | 影响打包、品牌、埋点中文名；规范见 [BRAND.md](BRAND.md) |
| D12 | 仓库 | 已建 <https://github.com/antcloudsman/AntsCloudsBidding>（public）；账号 `antcloudsman` 具 `repo`+`workflow` 权限 | monorepo：OpenBidKit 为壳基底 + BidMonitor 进 `vendor/monitor/` |
| D13 | Python 打包 | PyInstaller `--onedir` + extraResources（选优，见 §8.2） | sidecar 启动快、与 .NET helper / agent-tools 打包惯例一致 |
| D14 | 多角色 | 单机模式，**不砍多角色** | 保留 admin/member/read-only + 审计，默认本机单实例、可本机小团队 |
| D15 | macOS | 次要优先级 | 本期验收平台 Windows x64；macOS 为后续发布通道 |
| D16 | 历史标书库 | 开发后期调试优化时再提供 | golden set 前移为"公开样例 + 自造小样本"；正式数据集后期接入 |

**核心工作流（用户给定，作为产品主脊梁）**：

```
自动监测 → 告警推送
   ↓
人工核对察看 + 分析（判断是否有价值）
   ↓
舍弃(归档)         有价值 → 人工缴费 → 人工下载标书
   ↓
上传标书（附件）
   ↓
深度分析（18 项解析 / 资格 / 评分 / 废标 / 暗标条款）
   ↓
标书编写（目录 + 正文 + 全局事实 + 知识库复用）
   ↓
合规分析（查重 / 错别字 / 逻辑 / 暗标合规）
   ↓
废标分析（逐条款应答核对）
   ↓
生成标书（导出 Word）
```

这条工作流有两个**人工硬门槛**（判断价值、缴费下载），它直接把 v1 里"招标文件本体自动获取"这个最难的技术风险**降级为可选增强**：核心链路是"人工下载 + 上传 → 解析"，而不是"自动抓附件"。

---

## 1. 目标架构

**最终形态：一个 Electron 桌面应用（单机、AGPL 开源），一个入口、一套 UI、一条项目流水线，内部双引擎。**

```
┌─────────────────────────── 统一 Electron 壳（= OpenBidKit client/ 改） ───────────────────────────┐
│                                                                                                  │
│  React Renderer（一个窗口、一套设计系统、一个侧边栏/路由）                                           │
│   ├── features/bidmonitor/  标讯/商机/项目流水线（新）                                              │
│   └── features/…            标书工作台/知识库/资信库/查重/废标/暗标/导出（既有 OpenBidKit）           │
│                                                                                                  │
│  Electron Main（Node 22，既有）                                                                    │
│   ├── electron/services/*.cjs        标书侧业务（既有，不动）                                       │
│   ├── electron/services/bidMonitorSidecar.cjs   【新】内置引擎生命周期管理                          │
│   └── electron/ipc/                   IPC 通道（既有 + 新增 monitor 桥）                            │
│                                                                                                  │
│         │ spawn + localhost HTTP（127.0.0.1，动态端口）                                            │
│         ▼                                                                                         │
│  【内置 Python 引擎】apps/workbench/bidmonitor_workbench（打包进安装包，headless 模式）               │
│   运行：python -m apps.workbench.bidmonitor_workbench --no-browser --port <sidecar 分配>            │
│   职责：全国/省级采集、公告库、订阅、AI 预警、线索/项目(侧车)、来源管理、清洗去重                     │
│                                                                                                  │
│  数据：                                                                                            │
│   ├── 标书侧 SQLite（better-sqlite3，OpenBidKit 既有）+ workspace 文件                              │
│   ├── 监测侧 SQLite（Python 工作台既有）                                                            │
│   └── bid_project 项目主档（见 §3，唯一事实源，挂在壳体 SQLite 新 schema 块）                          │
└──────────────────────────────────────────────────────────────────────────────────────────────────┘
```

**为什么是"统一壳 + 内置 Python 引擎"而不是"合二为一的单进程"或"重写采集器"：**

- 【已核】OpenBidKit 本身就是 Electron 41 + React 19 + Node 22（`client/package.json`）——它是现成的、更现代的壳。把监测能力嵌入它，比反过来在 Python 工作台（纯静态页）上重做一套 Electron 壳便宜得多。
- 【已核】`apps/workbench/bidmonitor_workbench` 有 58+ 采集文件、1.9MB `extra_sources.json`，是多年积累的护城河。重写成 TS 是纯成本无收益。
- 【决策】D3 单机、D6 团队在 Node/Electron → "一体化 ≠ 单进程"。对用户而言一个入口、一套 UI、一条流程即一体化；Python 引擎作为随包内置的服务进程是其最佳实现，进程边界是工程手段而非体验割裂。
- 【决策】D1 最终完全一体化 → 通过"统一壳 + 项目主档 + 共享工作流"实现，而非物理合并两套数据/进程。

**结论：v1 的三条路线（A 松耦合 / B 服务化 / C UI 融合）收敛为本架构。** 它可视为"A 路线（同壳）"的真身 + "最终一体化"的终点；**B 路线的多租户网络化改造因 D3 单机被整体取消**。

---

## 2. 与 v1 结论相比，被决策消解 / 保留的问题

| v1 问题 | v2 状态 | 说明 |
|---|---|---|
| 许可证（AGPL vs 闭源） | ✅ 消解 | D2 整体 AGPL，仅保留 NOTICE 归属 + 来源标注义务 |
| 招标文件本体自动获取（最难） | ⬇️ 降级 | D10 明确"人工缴费下载 → 上传"；保留"附件直链一键下载"为可选增强 |
| 多租户贯通 / 租户隔离 | ✅ 取消 | D3 单机 |
| 任务队列跨进程化 | ✅ 取消 | 单机进程内后台任务已够（OpenBidKit 已是 Main 后台任务 + 落盘恢复） |
| 网络服务化 / KMS / 对象存储 | ✅ 取消 | 单机本地文件即可 |
| 单例表 `CHECK(id=1)` → 多租户 | ⬇️ 变形 | 仍需"多项目"维度，但用便宜的"存档槽位"方案，非全表改造（见 §4.4） |
| Linux 导出链（.NET helper exe） | ⬇️ 简化 | 单机 Windows x64 为主，重编 .NET 仅按需到 macOS（见 §6.3） |
| 上游治理（v46、无测试、无 lint） | ➖ 保留 | 仍是最大长期成本，对策见 §6.1 |
| 幻觉与责任边界 | ➖ 保留 | 废标/合规是红线，对策见 §6.4 |
| 变更公告使标书失效 | ➖ 保留 | 见 §6.5 |
| 敏感数据合规 | ⬇️ 前移 | 单机 + 客户自带 key → 重点是"脱敏外发"，等保后置（D5） |

---

## 3. 领域模型与唯一事实源（本计划的技术合同）

### 3.1 项目主档 `bid_project`（唯一活页夹）

> **【实施注记 2026-12-13】** 落地时改为**更保守**的方案：不修改 `sql/workspace_schema.sql`、不抬上游 `user_version`，
> 由 `client/electron/services/bidProjectStore.cjs` 在启动时幂等建表（`CREATE TABLE IF NOT EXISTS`）。
> 原因：与上游 v1→v46 共享版本号会让季度合并必然冲突。详见 [PHASE3-REPORT.md](PHASE3-REPORT.md) §1。

单机自用仍会同时跟踪多个项目（历史标书库也要求项目化）。项目主档是监测 → 投标闭环的**唯一枢纽**，所有权在壳体新的 SQLite schema 块（挂在 OpenBidKit `sql/workspace_schema.sql`，新增 migration 版本）。

```
bid_project
  project_id            PK（UUID，稳定）
  origin_notice_json    【已核】来自监测侧：来源/地区/行业/公告类型/标题/原始URL/发布时间
  source_key            【已核】对应工作台 project/lead 的 key（见 §3.2 桥接）
  stage                 enum：candidate → reviewing → discarded | approved → tender_uploaded → analyzing → drafting → checked → exported → won | lost
  tender_version_id     当前绑定招标文件版本
  workspace_slot_id     标书侧存档槽位（见 §4.4）
  created_at / updated_at
  audit_json            全程留痕（操作人/时间/事件）

bid_project_event        （状态机流水 + 审计）
tender_version           （招标文件版本：hash + path + 解析项快照 + 变更新增条款；见 §6.5）
bid_project_model_config （本项目绑定的模型配置快照，客户自带 key）
```

### 3.2 与监测侧（Python 工作台）的桥接点

> **【已核 · 2026-12-12 实际启动验证】以下路由为 `api.py` 真实注册表**（我此前 v2 草案中的 `/add_project`、`/search`、`/convert`、`/health` 等裸路径**有误**，已按源码更正）。全部带 `/api/` 前缀，无独立 `/search` 路径——搜索即 `GET /api/projects`。

**已实测通过**：
- `GET /api/health` → `200 {"app":"bidmonitor-workbench","version":"2.3.1","deployment":"standard","ready":true,"library_read_only":false}` —— sidecar 就绪探针用这个。
- `GET /` → 200（855 字节登录页）
- `GET /api/meta` → **401**（需登录），说明单机也必须走认证。

**认证机制【已核 `security.py`】**：Cookie 名 `bidmonitor_session`；服务端 `sessions` 表存 `token_hash/user_id/csrf/expires_at`，`SESSION_SECONDS = 12*3600`；登录 `POST /api/auth/login`（`LoginInput`）返回 `{token, csrf, user}`；管理员初始化 `manage.py init-admin --username X --password-file <path>`（密码走文件，不走命令行）。

**监测侧路由全景（`api.py`）**：

| 能力 | 真实路由 | 说明 |
| --- | --- | --- |
| 健康探针 | `GET /api/health` | 就绪 + 版本 + deployment |
| 登录/会话 | `POST /api/auth/login`、`GET /api/auth/me`、`POST /api/auth/logout`、`POST /api/auth/password` | 写操作需 CSRF |
| 管理员 | `GET /api/admin/users`、`POST /api/admin/users`、`GET /api/admin/audit`、`GET/POST /api/admin/source-requests`、`GET /api/admin/health` | 审计与逐条解锁审批 |
| **公告检索** | `GET /api/projects` | 参数即检索：`q/region/notice_type/source/date_from/date_to/scope/industry/category/availability/refine/exclude/recent_days/tracked/limit/offset/group_titles` |
| 导出 | `GET /api/export` | CSV（标题/原始URL/发布时间） |
| 建档 | `POST /api/projects`（`ProjectInput`） | 对应旧称"add_project" |
| 详情 | `GET /api/projects/{key}` | 公告 `id == key`（不是两套独立标识）；详情正文/附件按下方现行契约获取 | 
| 编辑 | `PATCH /api/projects/{key}` | 解锁前受限字段不可改 |
| **刷新详情** | `POST /api/projects/{key}/detail` | 入队详情抓取任务并返回受理结果（不再是固定 410）；详情正文/附件由引擎采集后通过下方路由提供 | 
| **附件列表/下载** | `GET /api/projects/{key}/attachments`、`GET /api/attachments/{id}/download` | 列当前公告附件；下载走带 Cookie 的 sidecar 转发（`bidMonitorSidecar.cjs#downloadAttachment`），错误码/大小上限透传，不再把附件视为空 | 
| **转线索** | `POST /api/projects/{key}/lead`（`OwnerInput`） | 对应旧称"convert" |
| 线索 | `GET /api/leads`、`PATCH /api/leads/{key}`、`POST /api/leads/{key}/notes` | "人工核对察看"的落点 |
| 来源 | `GET /api/sources`、`GET /api/sources/details`、`PATCH /api/sources/{key}`、`POST /api/sources/{key}/collect`、`POST /api/sources/import` | |
| 采集 | `POST /api/collect`、`POST /api/collect/provincial`、`POST /api/collect/stop`、`GET /api/collection/status` | |
| 计划 | `GET /api/schedule`、`PUT /api/schedule` | |
| 成员 | `POST /api/members` | 与 D14「不砍多角色」直接相关 |

**桥接约定（薄适配层，不侵入采集逻辑）**：壳体的 `bidMonitorSidecar.cjs` 只做四件事——(1) 启动/健康检查（轮询 `/api/health`）/端口协商/优雅退出；(2) **首次运行建管理员**（调 `manage.py init-admin`）并**代为登录、持有 `bidmonitor_session` cookie 与 csrf**，对 renderer 只暴露业务方法；(3) 把 `window.yibiao.bidmonitor.*` 经 IPC 转发到 sidecar localhost HTTP，自动附 cookie/CSRF；(4) 维护 `project_id ↔ sidecar project/lead key` 映射。**Python 工作台继续用自己的 SQLite 存公告/线索，壳体只在 `bid_project.origin_notice_json` 存快照 + `source_key` 存引用**，坚持"不用共享数据库做集成"。

### 3.3 统一模型网关（客户自带 key）

【已核】两侧都已有模型接入：OpenBidKit `aiService.cjs`（104KB，支持 OpenAI-like / ollama / lm studio）；BidMonitor `ai_guard.py`（模型发现、调用检测、AI 筛选）+ 桌面 `ai_api.py`。

统一方案：在壳内做**单一"模型配置"界面**（填 endpoint + api key + 模型名，或选本地 ollama/lm studio），写入一个两边都能读的配置文件；两引擎继续各用自己的调用实现，但**共享同一份脱敏规则**（§6.4）。**不需要做中央 token 计量与结算**（D8、D3）。

---

## 4. 关键工程决策（先定，再动工）

### 4.1 仓库形态（待定，推荐方案见下）

推荐：**以 OpenBidKit 为壳基底 fork，BidMonitor 作为 `vendor/monitor/` 子树纳入，保留上游 remote 做季度合并**。
理由：【已核】OpenBidKit `AGENTS.md` 明确"产品代码在 `client/`"、"无 root package.json"、migration 已到 v46，是活跃的大仓；BidMonitor 是 Python 包，二者技术栈与目录规则不同，物理放一个仓、分治两区最省心。备选双仓 + git submodule（更彻底隔离，但跨仓改 API 更麻烦）。**留到 Phase 0 定，但默认 monorepo。**

### 4.2 统一壳的 UI 策略

- 复用 OpenBidKit 既有 `Sidebar / menuConfig / AppRouter / navigation`（【已核】`client/src/app/*`），新增一个一级菜单「商机/标讯」。
- 新 feature 放 `client/src/features/bidmonitor/`，遵守上游 `AGENTS.md`：不跨 feature 引组件、中文文案、`ToastProvider` 而非 `alert`、长列表页面内部滚动。
- 监测侧交互**重新做一层贴合统一设计系统的 React 视图**（读 sidecar 的 JSON API），**不 iframe 塞 Python 的老静态页**——老页与统一壳观感割裂，且违"一致体验"目标。Python 工作台保留旧页仅作 fallback / 排障直连。

### 4.3 Sidenote：单用户模式

【已核】工作台现为 admin/member/read-only 多角色 + 逐条解锁/核款 + `audit_events`（`api.py`）。单机自用建议：**以单用户 admin 本机模式运行**，隐藏"解锁/核款"这些为多租户服务设计的入口，但**保留审计代码与数据结构不动**（后期若开小团队/等保能直接重开）。这是纯前端收口，不改后端。

### 4.4 单例表 → 多项目（最关键的便宜解法）

> **【已实现 2026-12-13】** 见 `client/electron/services/workspaceSlotStore.cjs`。
> 落地形态：**存档槽位**——把 `technical_plan_*` 九张表的行 + 招标/模板文件目录 + 正文工作区目录
> 整体快照到 `<userData>/workspace-slots/<slotId>/`，恢复时整体替换回工作区。
> 实测：保存 → 清空（30 节点/23 节/259 字归零）→ 恢复（全部回来）→ 恢复后仍可正常导出 Word。
> 因此「跨项目批量导出」现在可用：切槽位 → `exportWordBatch` → 切回。

【已核】OpenBidKit `sql/workspace_schema.sql` 大量 `id INTEGER PRIMARY KEY CHECK (id = 1)`（`technical_plan_meta`、`technical_plan_generation_config`、`duplicate_check_meta`、`rejection_check_meta`、`blind_check_meta`…），即"同一时间一个标书工作区"。

单机自用需多个项目但**可串行**时，用"**存档槽位**"而非"全表加 project_id"：

- 引入 `bid_project.workspace_slot_id`；切换项目 = 把当前工作区的 `technical_plan_* / rejection_*/duplicate_*/blind_*` 关键态序列化为一个槽位目录（或 JSON 快照），再载入目标项目。
- **改动量远小于**穿透 v1→v46 给所有单例表加作用域列。因为不破坏上游 schema 演进，后续 quarterly rebase 成本低。
- 若未来确需"多项目并发编辑"，再升级为 project_id 作用域（v1 的 B 路线清单里那一项，**本期不做**）。

### 4.5 模型脱敏外发（即使客户自带 key 也要做）

客户把商业敏感数据发到**客户自己选的第三方模型**，泄露责任在客户，但产品仍要做默认防线（否则质量与口碑崩）：见 §6.4 的脱敏/回填规则。

---

## 5. 分阶段实施计划

> 团队假设：1 名 Electron/Node + 1 名 Python + 0.5 名 QA（可并行）。因存在硬依赖链，最快 4-6 个月出可用的 v1。

### Phase 0 — 环境与基线（1 周）【退出条件：两端可复现构建 + golden set 就绪】

- 落库两个仓库；`cd client && npm ci && npm run build` 与 Python 工作台 `pip install`（【已核】`client/package.json` / `deploy/requirements.in`）。
- 复验 v2 所有【假设/待定】项：OpenBidKit 本地能否跑通 dev（Visual 未签名的已知约束以 README 为准）；工作台 `--no-browser` 单机启动。
- **建 golden set**：从 D7 的历史标书库取 5–10 份真实招标文件 + 对应中标/未中结果，记录人工基线（工时、废标命中率、解析应召回项数）。这是后续一切"是否做对了"的尺子。
- 许可证落地：全仓改为 AGPL，合并 `NOTICE`，README 标注两项目出处与链接。
- 定统一产品名与图标（待定，影响打包与品牌）。

### Phase 1 — 统一壳 MVP（2–3 周）【退出：一个程序、一个窗口、两端可见】

- 以 OpenBidKit `client/` 为壳，新增：
  - `electron/services/bidMonitorSidecar.cjs`（spawn / health / 端口协商 / 优雅退出 / `--no-browser`）
  - `electron/ipc/` 新增 monitor 转发 + preload 暴露 `window.yibiao.bidmonitor`
  - `client/src/features/bidmonitor/` 标讯列表/搜索/来源/订阅只读视图（读 sidecar API）
  - 侧边栏/路由/菜单/埋点中文名的四件套同步（【已核】`AGENTS.md` 明确要同步的四处）
- Python 引擎打包：`PyInstaller --onefile` 或 embeddable Python + venv（二选一，Phase 0 spike 定），作为 `extraResources` 随壳分发（对齐 OpenBidKit 既有 .NET helper / agent-tools 的资源打包方式）。
- **验收**：一个 exe 启动，出现统一窗口，能在窗口内搜到监测公告、打开标书工作台。

### Phase 2 — 项目流水线贯通（3–4 周）【退出：一个真实项目走通"监测→导出"】

- 实现 `bid_project` / `bid_project_event` / `tender_version` schema（§3.1）+ migration。
- 通知 → 项目一键建档：sidecar `convert`/`leads` 对接，`origin_notice_json` 快照 + `source_key` 映射。
- 状态机 UI：candidate → reviewing →（discarded / approved）→ 人工下载入口（附件直链可选增强 + 明确的手动上传）→ tender_uploaded。
- 招标文件上传 → 交给 OpenBidKit 既有解析链（【已核】18 解析项 `bidAnalysisTask.cjs`）；登记 `tender_version`（hash + 版本链）。
- 历史标书库导入脚本：存量 docx/pdf → 知识库 / 资信库（复用 OpenBidKit 既有 mammoth / pdf-parse / MinerU 配置）。
- **验收**：可把一条真实公告建档、人工标注价值、上传标书、跑通解析。

### Phase 3 — 深度分析与多项目（4–6 周）【退出：golden set 达标 + 双项目切换】

- `workspace_slot` 存档槽位（§4.4），支持项目切换。
- 统一模型配置界面 + 脱敏外发（§4.5 / §6.4）。
- 条件分析两级落地：
  - 轻量初筛（公告元数据 + AI 复核，供人工判断价值；复用工作台 `priority_audit.py`/`alerts.py` 的 AI 复核思路）；
  - 深度解析（标书上传后 18 项 → 资格/评分/废标/暗标条款 → 应答映射到目录节点 `rule_basis`，复用【已核】`technical_plan_outline_nodes` 已有字段）。
- 变更公告影响分析骨架（§6.5）。
- **验收**：golden set 上废标漏检率、解析召回率达到既有基线（或明示差距）。

### Phase 4 — 一体化打磨与交付（4–6 周，含持续）【退出：可分发 v1 + 文档齐】

- 单一安装包的完整链路（Windows x64 优先；签名/自动更新按 OpenBidKit 既有 release 工作流）。
- 中标/未中结果回流：新建**结果表**（【已核】工作台当前"中标/成交/验收结果类公告不入库"，所以需专建 + 人工回填），反哺胜率与"条件分析"的差异化。
- 文档：AGPL 合规说明、开放 API（OpenBidKit 已具备"开放 API / 插件系统"）、安装与迁移、NOTICE。
- 上游 quarterly rebase 流程固化（§6.1）。

---

## 6. 风险与对策（按单机重估）

### 6.1 上游治理（保留，最大长期成本）

【已核】migration `user_version=46`、无统一 lint/test、无 root package.json。
对策：核心标书侧文件**零改动**，差异全在壳体新增的 `features/bidmonitor/`、`bidMonitorSidecar.cjs`、以及 schema 末尾追加的 `bid_project` 块（不碰既有 v1→v46 链）；golden set 做回归；能力降级设计（Python 引擎挂了，标书侧照常可用，反之亦然）。

### 6.2 双引擎进程生命周期（新增风险，单机的坑）

sidecar 崩溃/端口占用/启动慢/杀毒拦截 Python。对策：sidecar 仅监控 `--no-browser` 纯后端、动态端口 + health 就绪门、崩溃自动重启（带退避）、日志落 `runtime/`（沿用 BidMonitor 的路径约定），并在 UI 给"监测引擎状态"指示；标书侧不受影响。

### 6.3 .NET OpenXML 导出链

【已核】`openxmlhelper` 是 .NET 10 预编译助手，按 win/mac × x64/arm64 分发（`client/package.json` extraResources）。单机 Windows 优先，macOS 按需构建对应 self-contained；不给 Linux 桌面版（D3 单机 + Windows 标书处理为主场景，见上游 README 定位）。

### 6.4 幻觉与责任边界（红线，不因单机而放松）

- 定位"辅助检查工具"，不构成评标结论或法律意见（UI + 文档双写）。
- 结论必须带：条款原文 + 投标文件证据定位（页码/段落）+ 理由 + 建议 + 置信度；**定位不到就不出结论**。
- 双引擎：规则/正则强筛 → LLM 复核判定（【已核】上游 `blind_check` 已是 `candidate` 初筛 + AI 复核，`rejection_check` 同类），继承不改。
- 人工确认门：关键废标项/暗标修复放行前必须人工勾选确认（上游 `blind_check_fix` 也已有勾选修复 + 校验流程）。

### 6.5 变更公告使标书失效（最易翻车）

【已核】工作台 `taxonomy.py` / `feeds.py` 已识别"变更公告 / 澄清 / 更正 / 延期"类型。
对策：变更公告绑定到 `bid_project` → 触发影响分析（条款 diff → 标注哪些目录节点/检查项失效）；`tender_version` 版本链 + hash；**导出前强校验"当前绑定版本 == 最新版本"，否则阻断导出**（文案引导去处理变更）。

### 6.6 敏感数据（PIPL 前置，等保后置）

- 资信库含身份证号/银行账号（【已核】`credential_library_profile` / `credential_library_employees`）：字段级加密（AES-GCM + 信封密钥，本地密钥）。
- 模型网关统一脱敏外发：身份证/账号/手机/内部人名占位 → 生成后回填；本地模型（ollama/lm studio）可选则不外发。
- 导出加"操作人 + 时间 + 项目"水印与溯源。
- 等保/密评/涉密按 D5 后置，但脱敏/加密/审计本期就做（否则后期返工且当前已踩 PIPL）。

---

## 7. 里程碑与工作量（诚实估计）

| 阶段 | 周期 | 主要产物 | 依赖 |
|---|---|---|---|
| P0 | 1 周 | 双端可构建、AGPL 落地、公开样例冒烟集（正式 golden set 待历史库后期提供）、品牌导出脚本就绪 | — |
| P1 | 2–3 周 | 统一壳：一键启动、双端同窗 | P0 |
| P2 | 3–4 周 | bid_project 流水线、上传解析、历史库导入 | P1 |
| P3 | 4–6 周 | 存档槽位、两级条件分析、脱敏外发、变更影响分析 | P2 |
| P4 | 4–6 周 | 打包/签名/文档、结果回流、rebase 固化 | P3 |

累计：**最快约 4 个月出可用 v1，5–6 个月出可分发打磨版**（3 人）。因 D9 无限预算可加人，但 P1→P2→P3 存在硬依赖，加人主要能并行 UI 打磨与文档，而非压缩主链。

---

## 8. 决策回收与打包选优（本轮落定）

### 8.1 已落定的决策

| 项 | 结论 |
|---|---|
| 产品名 | 蚁创云智慧标书系统 / AntsClouds Bidding System（简称 蚁创云 / AntsClouds） |
| 图标 | 几何矢量双形态：`docs/assets/brand/icon-1024.png` + `logomark.svg`；规范见 [BRAND.md](BRAND.md) |
| 仓库 | 已建 <https://github.com/antcloudsman/AntsCloudsBidding>（public）；monorepo = 以 OpenBidKit 为壳基底 + BidMonitor 进 `vendor/monitor/` |
| 多角色 | 单机模式，**不砍多角色**（保留 admin/member/read-only + 审计，默认本机单实例、可本机小团队） → §4.3 的"砍角色收口"作废，Phase 1 反而要复用登录/角色，额外成本接近零 |
| macOS | 次要优先级；本期验收平台 Windows x64，macOS 作为后续发布通道（上游 `dist:mac` 已含 openxml-tools darwin，成本可控但非本期验收项） |
| 历史标书库 | 开发后期调试优化时再提供 → golden set **前移**为"公开样例 + 自造小样本"只做冒烟；正式数据集、P2 历史库导入在后期接入；P2 仍先写好通用 importer（docx/pdf → 知识库/资信库，复用上游 mammoth / pdf-parse / MinerU） |

### 8.2 Python 引擎打包方式选优

| 候选 | 结论 | 理由 |
|---|---|---|
| PyInstaller `--onefile` | ❌ 不选 | sidecar 每次启动需解压，就绪延迟 1–2s；杀软误报率高；不契合"长驻子进程" |
| **PyInstaller `--onedir` + extraResources** | ✅ **推荐** | 目录形态启动快；与 OpenBidKit 已用 extraResources 打包 .NET helper / agent-tools 的惯例一致；采集器依赖（requests/bs4/lxml/cryptography）打包风险低 |
| embeddable Python + venv 依赖目录 | ⏸ 二期候选 | 最轻、可热更，但需自管依赖与 site-packages 路径，工程成本高；留作后续瘦身/热更优化 |
| Nuitka / PyOxidizer | ❌ 排除 | 编译周期长、生态弱；工作台 `collectors/registry.py` 存在动态 import，易踩 hidden-import；插件系统兼容未知 |

**落地 spec 要点**（编码期）：`--collect-submodules` 兜底 `collectors` / `storage` 动态 import；`--add-data` 打包 `extra_sources.json`(1.9MB)、`priority_channels.json`、`prefectures.json`、`web/` 静态资源、taxonomy 数据文件；`cryptography` 原生库按平台携带；`--noconsole` 下由 Electron `spawn` 重定向 stdout/stderr 落 `runtime/` 日志（沿用 BidMonitor 路径约定，见 [README.md](README.md) 的 runtime 约定）。

### 8.3 仅剩的开放点（不阻塞 Phase 0，登记即可）

1. 图标几何可否微调（本会话模型不支持图像输入，无法自视渲染图——请在画布/文件预览，或后续切 vision 路由后由我审校）。
2. 英文简称 `AntsClouds` / appId `com.antsclouds.bidding` 最终定名。
3. 首个提交的 LICENSE（AGPL-3.0）/ NOTICE / README 中"双仓库来源声明"的具体措辞（编码期写）。

---

## 9. 代码锚点索引（开发开箱即用）

**OpenBidKit 侧（线上读取，Phase 0 落库复验）：**
- 壳：`client/electron/main.cjs`、`preload.cjs`；路由 `client/src/app/AppRouter.tsx`、`menuConfig.ts`、`Sidebar.tsx`；IPC 类型 `client/src/shared/types/ipc.ts`
- 标书侧服务：`client/electron/services/aiService.cjs`（模型/网关）、`bidAnalysisTask.cjs`、`outlineGenerationTaskV2.cjs`、`rejectionCheckTask.cjs` / `rejectionCheckStore.cjs`、`blindCheck*.cjs`、`sqliteDatabase.cjs`、`openXmlHelperService.cjs`、`pluginService.cjs`
- schema：`sql/workspace_schema.sql`（user_version=46）
- 规则：`AGENTS.md`、`client/开发说明.md`

**BidMonitor 侧（本地已读，路径以 `vendor/monitor/` 为准）：**
- 工作台 API：`apps/workbench/bidmonitor_workbench/api.py`（`create_app`，真实路由见 §3.2；全部 `/api/` 前缀，约 40 条）
- 认证：`security.py`（Cookie `bidmonitor_session`、12h 会话、CSRF、审计）＋ `manage.py`（`init-admin` / `backup` / `verify-backup` / `restore` / `migrate`）
- 采集：`apps/workbench/bidmonitor_workbench/collectors/`（`provincial.py`、`provincial_more.py`、`collection.py`、`detail.py`、`feeds.py`、`generic.py`、`incremental.py`、`sources.py`、`registry.py`、`sectors.py`、`extra_sources.json`）
- 存储：`apps/workbench/bidmonitor_workbench/storage/`（`workbench.py`、`migrations.py`、`notice_title.py`、`notice_groups.py`、`notice_aliases.py`、`availability.py`、`taxonomy.py`、`source_visibility.py`）
- 安全/策略/预警：`security.py`、`source_policy.py`、`alerts.py`、`alerts_providers.py`、`alert_api.py`、`alert_evidence.py`、`priority_audit.py`
- 入口与管理：`run_workbench.py`、`launcher.py`、`__main__.py`、`manage.py`（init-admin）
- 部署：`deploy/install_native.py`、`Caddyfile`、`systemd/`（单机期主要参考 `install_native.py` 的资源/启动约定）
- 依赖：`deploy/requirements.in`（fastapi / uvicorn / httpx / requests / beautifulsoup4 / lxml / cryptography）

---

## 10. 一句话总结

单机 + 整体开源 + 客户自带 key 的决策，让方案从"要不要做大手术"变成"在哪接线"。最终形态是**一个 Electron 统一壳（OpenBidKit 基底）+ 内置 Python 采集引擎 + `bid_project` 项目主档贯穿"监测→人工判断→人工下载→上传→深度分析→编写→审查→导出"一条流水线**。最该提前锁死的不是代码，而是四件事：**项目主档的数据合同（§3）、单例表的多项目解法（§4.4 存档槽位）、模型脱敏外发（§6.6）、以及上任上游 v46 的季度 rebase 纪律（§6.1）**。
