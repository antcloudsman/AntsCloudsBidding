# 抓取模块可配置多源化：技术开发方案（决策版 v1）

> 本文把 [CRAWLER-DESIGN.md](CRAWLER-DESIGN.md) 的改进建议按已拍板的五项决策收敛为可开发的方案：
> **工作台是唯一采集后端 / 规则允许运营与客户自助 / 内置站点是可复制模板 / 保留现有浏览器伪装与 UA 策略 / 详情页字段与附件下载纳入本期。**
> 本轮仍只交方案，不改代码；文末给出可直接开单的 WBS 与验收口径。

---

## 0. 决策基线与影响

| # | 决策 | 对方案的影响 | 必须在方案里落地的约束 |
| --- | --- | --- | --- |
| D1 | 工作台是唯一采集后端 | 抓取、解析、调度、健康、详情、附件全部在 `apps/workbench/bidmonitor_workbench`；桌面版停止抓取，只保留迁移与只读检索价值 | ① 桌面 `crawler/`、`scheduler/`、`monitor_core` 退出主路径；② 采集核心只维护一份；③ 桌面配置要能导入工作台 |
| D2 | 规则允许运营/客户自助 | 需要"角色 + 归属 + 配额 + 审计"四件套；规则必须可试采、可版本化、可回滚 | ① 新增 `operator` 角色与归属作用域；② 发布前必须有一次 24h 内的成功试采；③ 自助来源默认标记为客户自建，与平台目录隔离管理 |
| D3 | 内置站点是可复制模板 | 目录从"代码/固定清单"变成"模板库 + 实例"；实例可改，模板升级不覆盖实例 | ① 模板与实例分表；② `template_id + template_version` 溯源；③ 模板更新只提示、不自动应用 |
| D4 | 保留浏览器伪装与 UA 策略 | 现有 Selenium 反检测、UA 池、点击式解析保留，并集中到一处，供 HTTP 与浏览器两条通道共用 | ① 不承诺 robots 合规，改为可配置策略 + 全局急停开关；② 每次伪装渲染写审计；③ 不新增验证码破解、不模拟登录 |
| D5 | 详情页字段与附件下载纳入本期 | 复用已有 `extract_detail` / `fetch_detail` / `set_detail`，把被禁用的详情链路重新打开，并补附件下载、存储、权限 | ① 详情与附件都受逐条解锁约束；② 附件落盘、校验、配额、可清理；③ 详情失败不阻断列表入库 |

**已确认范围（2026-12-13）**：本阶段为**单实例单库**，独立部署在用户自己的服务器上独立使用；"多家客户各管各的来源、互不可见"属于后续项，本期 schema **不引入 `tenant_id`**，也不做库级隔离。相关登记见第 18 节。

**一句话架构**：工作台里新增"来源 → 栏目 → 规则"三层配置与"探测 → 试采 → 验证 → 发布"生命周期，采集器按"规则优先、适配器兜底"执行；详情与附件作为独立异步流水线挂在入库之后；桌面版转为配置迁移与只读入口。

### 0.1 相对上一版方案的修正

1. **权限耦合**：原方案只提"加 operator"，实际 `GET /api/sources` 被 `source_access`（仅 admin）整体拦截，必须先拆成"来源配置权限"与"公告解锁权限"两套判断（第 6 节）。
2. **部署形态**：补了单机用户路径——同一台电脑跑工作台，桌面入口改为启动工作台；企业部署仍用现有 systemd（第 11.1 节）。
3. **伪装策略**：删除了"诚实 UA + 遵守 robots"的建议，改为保留现有伪装、集中管理、全局急停、审计（第 10 节），与决策一致。
4. **详情泄露面**：补充"未解锁账号不得通过详情、搜索 excerpt、附件接口拿到正文"的强制约束与测试点（第 9.4 节）。
5. **迁移双路径**：明确同一调度器下"有栏目走新路径、无栏目走旧 adapter"的共存规则与开关（第 8.1 节）。
6. **存量测试**：指出模板化会改变 `test_workbench_sources` 的目录数量断言，需同步调整，其余"不臆造日期"约束保持（第 16.1 节）。

---

## 1. 目标架构

```
                     ┌──────────────── 工作台（唯一采集后端）────────────────┐
 运营/客户 ──HTTP──▶ │ 来源管理 / 栏目规则 / 模板库 / 试采与探测 / 状态与告警   │
                     │        │                    │                    │
                     │        ▼                    ▼                    ▼
                     │  Source/Channel 配置   CollectionService     Detail/Attachment
                     │        │              （调度·预算·限速·健康）    Service（异步）
                     │        └──────────┬───────────┘                    │
                     │                   ▼                                ▼
                     │        fetcher（HTTP / 浏览器渲染 / 接口）    detail 解析 + 附件下载
                     │                   │                                │
                     │        parser（规则 → 适配器 → 启发式）              │
                     │                   ▼                                ▼
                     │            规范化 Notice ──▶ projects ──▶ project_attachments
                     └───────────────────────────────┬────────────────────┘
                                                     ▼
                                     检索 / 订阅预警 / 客户预览 / 解锁
```

边界：

- **桌面版不再发请求**。旧 `apps/desktop` 保留启动壳与本地 SQLite 检索，抓取相关模块标记 deprecated，最终版本移除。
- **一个抓取核心**：`collectors/` 内的 fetch / parse / identity / schedule / health 只此一份，桌面和任何后续前端都通过 HTTP 使用。
- **详情与附件独立队列**：不占用列表采集的并发与预算，避免一个详情页超时拖垮整轮来源。

---

## 2. 领域模型与数据表

### 2.1 对象

| 对象 | 说明 | 生命周期 |
| --- | --- | --- |
| `source` | 站点/平台：host、地区、类别、行业、访问策略 | 创建 → 启用/停用 |
| `channel` | 栏目/入口：列表 URL、分页、规则、过滤、频率 | 草稿 → 试采 → 已验证 → 漂移/待复核 → 暂停 |
| `channel_revision` | 规则版本快照 | 每次发布/回滚新增 |
| `probe` | 探测记录（只读证据） | 一次性 |
| `channel_health` | 栏目健康与游标 | 每轮更新 |
| `detail_job` | 详情抓取任务 | 待抓 → 成功/失败/放弃 |
| `project_attachment` | 附件元数据与落盘路径 | 待下载 → 已下载/失败/跳过 |
| `template` | 可复制的站点+栏目模板 | 版本化，只读 |

### 2.2 DDL 草案（SQLite，追加式迁移）

```sql
-- 来源：在现有 workbench_sources 上扩列，避免迁移 3000+ 行
ALTER TABLE workbench_sources ADD COLUMN config TEXT NOT NULL DEFAULT '{}';   -- 地区/类别/行业/policy
ALTER TABLE workbench_sources ADD COLUMN origin TEXT NOT NULL DEFAULT 'platform'; -- platform|template|customer
ALTER TABLE workbench_sources ADD COLUMN template_id TEXT;
ALTER TABLE workbench_sources ADD COLUMN template_version TEXT;
ALTER TABLE workbench_sources ADD COLUMN owner_user_id INTEGER;
ALTER TABLE workbench_sources ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE workbench_sources ADD COLUMN updated_at TEXT;

CREATE TABLE IF NOT EXISTS source_channels (
    id TEXT PRIMARY KEY,
    source_id TEXT NOT NULL REFERENCES workbench_sources(id),
    url TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'draft',      -- draft|probing|verified|drifting|needs_review|paused
    adapter TEXT NOT NULL DEFAULT 'rules',      -- rules|api|generic|site:<name>
    config TEXT NOT NULL DEFAULT '{}',          -- 分页/选择器/过滤/校验/频率
    version INTEGER NOT NULL DEFAULT 1,
    created_by INTEGER, updated_by INTEGER,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    last_probe_at TEXT, last_verified_at TEXT, last_published_at TEXT,
    UNIQUE(source_id, url)
);

CREATE TABLE IF NOT EXISTS channel_revisions (
    channel_id TEXT NOT NULL REFERENCES source_channels(id),
    version INTEGER NOT NULL,
    config TEXT NOT NULL,
    status TEXT NOT NULL,          -- published|rolled_back
    note TEXT NOT NULL DEFAULT '',
    created_by INTEGER, created_at TEXT NOT NULL,
    PRIMARY KEY(channel_id, version)
);

CREATE TABLE IF NOT EXISTS channel_probes (
    id TEXT PRIMARY KEY, channel_id TEXT, url TEXT NOT NULL,
    http_status INTEGER, final_url TEXT, bytes INTEGER, encoding TEXT,
    needs_render INTEGER NOT NULL DEFAULT 0,
    candidate_rows INTEGER NOT NULL DEFAULT 0,
    dated_rows INTEGER NOT NULL DEFAULT 0,
    sample TEXT NOT NULL DEFAULT '[]',
    blocked INTEGER NOT NULL DEFAULT 0,
    error TEXT NOT NULL DEFAULT '',
    created_by INTEGER, created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS channel_health (
    channel_id TEXT PRIMARY KEY REFERENCES source_channels(id),
    rows_seen INTEGER NOT NULL DEFAULT 0,
    dated_ratio REAL NOT NULL DEFAULT 0,
    new_count INTEGER NOT NULL DEFAULT 0,
    dup_ratio REAL NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL DEFAULT 0,
    http_status INTEGER,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    retry_at TEXT, last_run_at TEXT, baseline TEXT NOT NULL DEFAULT '{}',
    message TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS project_channels (
    project_id TEXT NOT NULL REFERENCES projects(id),
    channel_id TEXT NOT NULL REFERENCES source_channels(id),
    PRIMARY KEY(project_id, channel_id)
);

CREATE TABLE IF NOT EXISTS detail_jobs (
    project_id TEXT PRIMARY KEY REFERENCES projects(id),
    state TEXT NOT NULL DEFAULT 'pending', -- pending|running|done|failed|skipped
    attempts INTEGER NOT NULL DEFAULT 0,
    next_at TEXT, last_error TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS project_attachments (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id),
    url TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending', -- pending|done|failed|skipped
    path TEXT NOT NULL DEFAULT '',
    sha256 TEXT NOT NULL DEFAULT '',
    size INTEGER NOT NULL DEFAULT 0,
    content_type TEXT NOT NULL DEFAULT '',
    error TEXT NOT NULL DEFAULT '',
    fetched_at TEXT,
    UNIQUE(project_id, url)
);

CREATE TABLE IF NOT EXISTS usage_daily (
    day TEXT NOT NULL,             -- 北京时间 YYYY-MM-DD
    user_id INTEGER NOT NULL,
    kind TEXT NOT NULL,            -- probe|dry_run|detail|attachment
    count INTEGER NOT NULL DEFAULT 0,
    bytes INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(day, user_id, kind)
);

-- 自动轮次按栏目记账，避免与旧 source_id 队列语义冲突
CREATE TABLE IF NOT EXISTS round_channels (
    round_id TEXT NOT NULL,
    channel_id TEXT NOT NULL REFERENCES source_channels(id),
    status TEXT NOT NULL DEFAULT '',
    added INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(round_id, channel_id)
);
```

> 兼容：`projects.content/attachments/detail_status` 已存在（`storage/workbench.py:229-239`），本期沿用字段语义，新增表只补"任务、版本、附件文件"三件事。旧 `projects.attachments` JSON 迁移为 `project_attachments` 中 `status='pending'` 的行，保留原始 URL。

### 2.3 状态机

```
channel: draft ──probe──▶ probing ──dry-run 通过──▶ verified ──publish──▶ verified(published)
                               │                        │
                               └──失败──▶ needs_review    └──连续低行数──▶ drifting ──修复──▶ verified
verified ──人工/自动──▶ paused（停用/限速/法务）
```

规则：
- 只有 `verified` 的栏目进入自动调度；
- `draft/probing` 只能手动试采，按"探测预算"限频；
- `drifting` 仍采但降频，并告警；
- `needs_review` 不采，保留证据。

---

## 3. 配置规格（最终版）

### 3.1 Source

| 字段 | 类型 | 必填 | 默认 | 校验 |
| --- | --- | --- | --- | --- |
| `name` | string 2–100 | 是 | — | 唯一性提示，不强制 |
| `hosts` | list | 是 | 由 url 推导 | 公网、非本机、非聚合站 |
| `province` | string ≤40 | 是 | 全国 | 省市白名单 |
| `kind` | enum | 是 | 行业平台 | 现有 9 类 |
| `sectors` | list | 否 | 自动推导 | `sectors.py` 映射 |
| `origin` | enum | 是 | customer/template | 平台目录 = platform |
| `policy.crawl_delay` | int 1–30 | 否 | 2 | 秒 |
| `policy.max_rps` | float 0.1–2 | 否 | 0.5 | 与全局取小 |
| `policy.render` | enum | 否 | never | never/auto/always |
| `policy.stealth` | bool | 否 | true | D4 保留策略 |
| `policy.detail` | bool | 否 | true | 是否抓详情 |
| `policy.robots` | enum | 否 | off | 保留现状；开启则读 robots |
| `verify` | object | 否 | 见 3.3 | — |
| `schedule` | object | 否 | 见 3.4 | — |

### 3.2 Channel

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `url` | URL ≤2000 | 是 | 列表入口；同站；无凭据；无 session 参数 |
| `label` | string ≤60 | 是 | 展示名，如"工程建设-更正" |
| `notice_types` | list | 否 | 只收这些类型；空=不限（结果类始终排除） |
| `pagination.mode` | enum | 是 | link/next/param/api/single/head_only |
| `pagination.param` | string | 条件 | mode=param 时的页码参数 |
| `pagination.start` | int | 否 | 起始页，默认 1 |
| `pagination.max_pages` | int 1–20 | 否 | 单轮最多页数 |
| `list.row` | CSS | 是（rules 适配器） | 行容器 |
| `list.link` | CSS/:scope | 是 | 行内链接 |
| `list.title` | CSS/:scope | 否 | 默认取链接文本 |
| `list.date` | CSS | 否 | 相对 row 的日期节点 |
| `list.date_format` | string | 否 | auto 或格式串 |
| `list.detail_pattern` | regex | 否 | 详情 URL 约束 |
| `filters.require_date` | bool | 否 | 默认 true |
| `filters.exclude_results` | bool | 否 | 默认 true |
| `filters.exclude_patterns` | list | 否 | 噪声词 |
| `filters.title_include` | list | 否 | 栏目内预筛，默认空 |
| `verify.min_rows` | int | 否 | 默认 3 |
| `verify.min_dated_ratio` | float | 否 | 默认 0.8 |
| `verify.consecutive_rounds` | int | 否 | 默认 2 |
| `detail.publication_selector` | CSS | 否 | 精确到分钟的发布字段 |
| `detail.fields` | map | 否 | 额外字段提取规则（选择器或正则） |

### 3.3 校验规则（服务端强制执行）

1. URL：`public_url()`（`detail.py:20`）同款检查：http/https、无凭据、公网 IP、非聚合站。
2. 同站：栏目 host 必须属于 source.hosts（含子域规则），跨站跳转判 `needs_review`。
3. 规则：CSS 选择器语法校验（BeautifulSoup `soupsieve` 能解析）；日期格式白名单；`detail_pattern` 必须能编译。
4. 试采：必须返回 ≥1 行且 ≥1 行有日期；否则拒绝发布。
5. 配额：见第 6 节。

### 3.4 频率与预算默认值

| 状态 | 间隔 | 单轮页数 | 每轮请求上限 |
| --- | --- | --- | --- |
| verified 高频 | 5–15 分钟 | 1–3 | 6 |
| verified 常规 | 30–60 分钟 | 1–5 | 10 |
| probing | 手动 / 每天 1 次 | 1 | 3 |
| drifting | 原间隔 ×2 | 1 | 3 |
| paused | — | — | — |

全局：每 host 1 req/s（沿用 `transport.py`），并发 4（沿用），单轮来源上限可配（默认 50），单轮请求预算可配（默认 500），夜间窗口可配。

---

## 4. 规则引擎与适配器栈

### 4.1 执行顺序

```
channel.adapter == 'rules'  →  parse_by_rules()        （本期新增）
channel.adapter == 'api'    →  parse_by_api()           （字段映射可配）
channel.adapter == 'generic'→  generic.collect_generic  （现状保留）
channel.adapter == 'site:x' →  专用适配器               （现有 ccgp/ceec/national 等）
render==auto/always         →  browser 通道取 HTML 后回到上面任一层
```

### 4.2 `parse_by_rules` 契约

输入：`html, final_url, channel_config, source`
输出：`list[NoticeRow]`，每行附：

```
{title, url, published_at, source, region, notice_type,
 evidence: {channel_id, layer: 'rules', row_hits, date_source, title_source}}
```

规则语义直接复用抽检实现（`priority_audit.list_entries` 的 `items/link/date/detail_pattern`），差异：

- 行数不设 10 条上限；
- 日期缺失时按 `filters.require_date` 决定保留/丢弃（保留则记 `date_missing`）；
- 结果类公告统一走 `storage/taxonomy.is_result_notice`；
- 标题清洗统一函数，避免各适配器各写一套。

### 4.3 分页

| mode | 行为 | 现状对应 |
| --- | --- | --- |
| `link` | 跟随"下一页/下页/›"链接 | `incremental._listing_pagination` |
| `next` | 明确的下一条 URL 模板 | 新增 |
| `param` | `?pageNo=2` 形式 | 新增（显式参数，避免启发式误翻） |
| `api` | JSON 接口翻页 | `feeds.py` 的 national/crcc/cnbm |
| `single` | 只读一页 | 现有 `html` |
| `head_only` | 只读首页，明确标注覆盖有限 | `priority_channels.json` 的 `pagination_hint` |

### 4.4 日期与字段

- 日期优先级：行内 `data-published` → `list.date` 选择器 → 表格"发布时间"列 → 正文显式字段 → URL 路径日期；
- 未来日期一律置空并计 `future_date` 告警（沿用 `feeds.collect_source` 的行为）；
- 详情字段由 `extract_fields()` / `extract_detail()` 提供（已有 100+ 行正则与站点特例），规则层只负责"进详情页"，不重复造字段解析。

---

## 5. 探测、试采、发布

### 5.1 时序

```
用户提交 URL
  → POST /api/channels/probe（限频、审计、异步）
      fetch（公网校验/超时 8s/大小 5MB/编码/是否需渲染）
      启发式找候选行（generic.parse_listing）→ 候选选择器统计
      robots 读取（policy.robots=on 时）
      返回证据：状态码、最终 URL、候选行数、日期覆盖率、分页候选、阻断信号
  → 用户确认/微调规则（表单或 YAML）
  → POST /api/channels/{id}/dry-run
      用当前规则解析一次（不写库），返回前 10 行 + 统计 + 校验结果
  → POST /api/channels/{id}/publish（需权限）
      生成 revision、状态 verified、写入调度
  → 采集轮次执行；连续低行数 → drifting → 告警 → 复核/回滚
```

### 5.2 试采不写库

试采只调用 parser，不 `upsert_project`、不建 detail job、不动游标；结果只进 `channel_probes.sample`（截断 10 条），24h 后清理。

### 5.3 发布校验

- 最近 24h 内有一次成功试采；
- `verify` 门槛满足（行数、日期比例、连续轮次）；
- 规则与 URL 通过 3.3 的校验；
- 发布动作写 `audit_events`，生成新 revision；
- 回滚 = 用上一版 revision 重建 config 并发布，保留当前 revision 为历史。

### 5.4 失败诊断

`needs_review` 的栏目必须返回结构化原因：

| 原因码 | 触发 | 用户下一步 |
| --- | --- | --- |
| `needs_rule` | 页面正常但规则 0 命中 | 打开规则编辑器，看候选行与 HTML 片段 |
| `needs_render` | 静态 HTML 无公告、需 JS | 勾选"浏览器渲染"后重试 |
| `needs_login` | 401/登录页 | 停用或走授权流程（本期不做自动登录） |
| `site_changed` | 之前有行、本次 0 行且页面结构指纹变化 | 看 diff 证据，改规则或停用 |
| `blocked` | 429/验证页 | 自动停用 + 冷却（沿用现有 host block） |

### 5.5 安全与体验约束

- 探测返回的 HTML 片段只作**纯文本**展示（转义 + 截断 4KB），前端不得 `innerHTML` 注入；
- 高级模式粘贴的 YAML/JSON 只做 schema 校验与解析，不执行任何表达式；
- 试采样本中的链接一律 `rel="noopener noreferrer"`、`target="_blank"`，并做 URL 白名单；
- 探测/试采接口要求 CSRF、登录、配额，失败计入临时封禁（连续 10 次失败锁 10 分钟）；
- 探测结果缓存 24h（同 URL 同用户直接返回 `channel_probes` 末条），避免重复打原站。

---

## 6. 自助权限、归属与配额（D2）

### 6.1 角色矩阵

| 能力 | admin | operator（新增） | member | viewer |
| --- | --- | --- | --- | --- |
| 查看来源/栏目 | ✅ | ✅ | ❌ | ❌ |
| 新建/编辑自有来源与栏目 | ✅ | ✅ | ❌ | ❌ |
| 探测 / 试采 | ✅ | ✅ | ❌ | ❌ |
| 发布自有栏目 | ✅ | ✅ | ❌ | ❌ |
| 编辑平台目录/模板 | ✅ | ❌ | ❌ | ❌ |
| 修改调度全局参数 | ✅ | ❌ | ❌ | ❌ |
| 提交"来源申请" | ✅ | ✅ | ✅ | ❌ |
| 详情/附件（受逐条解锁） | ✅ | 按解锁 | 按解锁 | 按解锁 |
| 查看审计 | ✅ | 仅本人 | ❌ | ❌ |

实现：`ROLES` 扩为 `('admin','operator','member','viewer')`（`security.py:16`），`source_access` 仍表示"是否为管理员、可看完整标题与原文"，新增能力判断函数 `can_manage_sources(user, source)`；不改动现有逐条解锁语义。

**必须先修的耦合**：现在 `GET /api/sources` 用 `request.state.user['source_access']`（= 仅 admin）整体拦截（`api.py:686`），如果直接加 operator，operator 连来源页都打不开。实现时拆成两个判断：

- `source_config_access`（admin / operator）：可读来源目录、可建/改/探测/发布自有栏目；
- `notice_access`（现有逐条解锁）：可看公告完整标题、原文链接、详情正文与附件。

搜索里的"按来源筛选"仍沿用 `notice_access`，避免通过筛选反推未解锁公告的来源。

### 6.2 归属

- `origin='platform'`：平台维护，只有 admin 可改；
- `origin='template'`：从模板实例化，归属创建者；
- `origin='customer'`：客户自建，创建者或 admin 可改；
- 发布判定：`admin` 任意；`operator` 仅限 `owner_user_id == self` 且 `origin != 'platform'`。

### 6.3 配额（默认值，可在设置页调整）

| 项 | operator | 说明 |
| --- | --- | --- |
| 自有来源数 | 50 | 含停用 |
| 自有栏目数 | 200 | 含草稿 |
| 每日探测 | 30 次 | 按用户计数 |
| 每日试采 | 100 次 | 按用户计数 |
| 每日详情抓取 | 500 条 | 全局 + 用户 |
| 每日附件下载 | 200 个 / 2 GB | 全局 |
| 单次附件 | 50 MB | 硬限制 |
| 单公告附件总量 | 200 MB | 硬限制 |

### 6.4 防滥用

- 探测/试采入独立队列，并发 1–2，超时 10s，强制公网与聚合站校验；
- 新 host 每小时每用户最多 5 个，超过进入人工复核；
- 同一 URL 24h 内重复探测直接返回缓存结果；
- 所有写操作带 CSRF（现有）、审计（`audit_events`）、失败计数与临时封禁；
- 自助来源不进入"平台目录"统计，避免污染覆盖率口径。

---

## 7. 模板库（D3）

### 7.1 结构

```json
{
  "id": "tpl-bj-ggzy-gcjs",
  "version": "2026.12.1",
  "name": "北京市公共资源 · 工程建设",
  "kind": "公共资源",
  "province": "北京",
  "hosts": ["ggzyfw.beijing.gov.cn"],
  "channels": [
    {
      "label": "工程建设-更正",
      "url": "https://ggzyfw.beijing.gov.cn/jyxxgcjsgzgg/index.html",
      "pagination": {"mode": "head_only"},
      "list": {"row": "#cmsContent .article-listjy2 > li", "link": "a.divtitlejy[href]",
               "date": ".date", "detail_pattern": "^/jyxxgcjsgzgg/\\d{8}/[0-9a-f-]+\\.html$"}
    }
  ],
  "provenance": {"checked_at": "2026-11-16", "evidence_url": "https://…"}
}
```

存储：`collectors/templates/*.json`（版本化、随代码发布）+ `templates` 表（运行时只读缓存，便于检索与实例化）。首批模板：

1. 现有 `priority_channels.json` 的 20 个栏目（直接转成模板，去掉 `source_id` 绑定）；
2. 平台目录中已可行的专用适配器（ccgp、全国平台汇聚、crcc、cnbm 参数化）；
3. 桌面版 45 个站点名（只保留名称 + URL，作为 `generic` 模板，标注"需实测"）；
4. 省级/行业常用栏目抽样（按 `priority_audit` 的验证数据择优）。

### 7.2 实例化与更新

- 实例化 = 深拷贝模板到 `source + channels`，写 `template_id/template_version`；
- 模板升级只产生"可更新"提示：对比字段差异，用户确认后覆盖该栏目（本地已改的字段需二次确认）；
- 不自动更新，避免线上规则被平台改动悄悄替换；
- 模板本身不承载健康状态，实例各自独立。

### 7.3 桌面迁移

`manage.py` 新增 `import-desktop`：

- 读桌面 `user_config.json` 的 `custom_sites`、`enabled_sites`；
- 每个 site 生成一个 `origin=customer` 来源 + 一个 `generic` 栏目（状态 `draft`）；
- 输出报告：已导入/重复/无效；
- 桌面端不再抓取，迁移后提示用户在工作台完成试采与发布。

---

## 8. 调度、预算与漂移

在 `CollectionService` 之上加"栏目调度层"，列表采集仍复用 `collection_queue` 的轮次与恢复能力：

1. **调度单位**：`channel`。每轮按 `status` 与 `priority` 生成待办：verified 高频 → verified 常规 → drifting → probing（每天限量）。
2. **预算**：每轮来源数上限、请求数上限、单 host 令牌桶、并发 4；超预算的栏目顺延到下一轮（不记失败）。
3. **错峰**：按 host 的 `crawl_delay` 与随机抖动排期；同 host 的栏目串行。
4. **健康**：每轮写 `channel_health`（行数、日期比例、新增、重复、耗时、状态码）；连续 2 轮行数 < 近 7 日中位数 50% → `drifting` + 告警；连续 3 轮失败 → `needs_review`。
5. **冷却**：429/验证页沿用 host 级冷却；栏目级 `retry_at` 指数退避（15 分钟起，上限 24h）。
6. **断点**：栏目游标存 `workbench_settings`（`channel_cursor_<id>`），沿用 `incremental` 的 head/pending/archives 语义。
7. **观测**：来源页展示栏目状态、最近成功、覆盖等级、漂移提示；运维页展示全局预算与队列长度。

### 8.1 与旧路径共存

迁移期同一进程内保留两条路径，**只有一个调度器**：

- 来源下有 `source_channels` 记录 → 走栏目调度；
- 没有 → 走旧 `adapter` 来源级采集（`collect_source`），行为与现在一致；
- 轮次快照 `collection_active_round` 仍按 `source_id` 记录，栏目采集在轮次内以"虚拟来源"（`channel_id`）登记，失败/完成写回 `collection_queue` 的扩展列或新表 `round_channels`；
- 双跑一轮核对新增数与失败率一致后，默认全部走栏目路径，旧路径保留开关 `BIDMONITOR_LEGACY_COLLECT=1`。

---

## 9. 详情页与附件（D5）

### 9.1 流水线

```
列表入库（projects 新增/更新）
  → 若 policy.detail 且 detail_status in ('pending','error')：写 detail_jobs(state=pending)
  → DetailService（独立线程，1–2 并发，按 host 限速）
      fetch_detail(url) / fetch_page + extract_detail
      → set_detail(content/fields/attachments)
      → 提取附件列表 → 写 project_attachments(pending)
  → AttachmentService（独立队列）
      校验 URL（公网、允许类型、大小）→ 下载 → sha256 → 落盘
      → 更新 project_attachments(done/failed) + projects.attachments 镜像
```

### 9.2 详情抓取规则

- 只抓 `is_notice` 的公告；PDF/DOC 直链公告不抓正文，直接作为附件；
- 单页超时 20s、正文上限 200k 字符（沿用 `extract_detail`）；
- 正文 < 100 字或命中验证页 → 失败，记 `detail_error`，不重试超过 3 次；
- 失败不删除标题/URL/日期；列表检索不受影响；
- 已 `ready` 的详情不重复抓（除手动刷新，写审计）；
- 历史存量：只对最近 90 天且有解锁价值的公告回填，按日预算推进，避免 10 万级积压打满。

### 9.3 附件下载规则

| 项 | 规则 |
| --- | --- |
| 类型 | pdf/doc/docx/xls/xlsx/zip/rar（zip/rar 不自动解压） |
| 大小 | 单文件 ≤50MB，单公告 ≤200MB，单日 ≤2GB |
| 校验 | `public_url()`；重定向逐跳校验；`Content-Type` 与扩展名双向核对 |
| 命名 | `sha256[:2]/sha256.ext`，原始文件名只存库，不用于路径 |
| 落盘 | `runtime/workbench/attachments/<project_id>/…`，目录 0700 |
| 去重 | 同 `sha256` 只存一份，多公告引用同一路径 |
| 安全 | 不执行、不预览 HTML/SVG；下载响应 `Content-Disposition: attachment`、`X-Content-Type-Options: nosniff` |
| 失败 | 记录状态与原因，最多 3 次；401/403/429 进入冷却 |
| 清理 | 手动删除/停用来源不自动删附件；提供按公告/日期清理命令，备份包含附件目录 |

### 9.4 权限与可见性

- 详情正文、字段、附件列表：**与逐条解锁一致**。未解锁账号只看到列表字段与"解锁后查看"；
- 所有详情/附件响应必须经 `storage/source_visibility.visible_record()` 过滤（现有实现对未解锁账号只保留 `_INTERNAL_FIELDS`、地区/类型/日期/预算与脱敏标题），**不能直接返回 `projects` 原始行**；搜索里的 `substr(content,1,160) AS excerpt` 对未解锁账号已被该函数丢弃，新增接口要显式测试这一点；
- 附件下载接口校验登录 + 解锁 + 审计（`attachment_downloaded`），管理员可下全部；
- 客户预览服务只读，不暴露附件下载，除非该公告对客户已解锁；
- 预警取证据时沿用 `alert_evidence_record` 的脱敏逻辑（`public_text` 去来源名/URL），不因详情入库而回退；
- 详情内容不入 FTS（避免索引膨胀）；如需全文检索单独立项（可选 P4）。

### 9.5 API 变更

| 方法 | 路径 | 说明 | 权限 |
| --- | --- | --- | --- |
| POST | `/api/projects/{key}/detail` | 重新启用（现返回 410），异步排队；仅触发抓取，结果按解锁可见 | admin / operator |
| GET | `/api/projects/{key}/attachments` | 附件列表（含状态） | 已解锁 |
| GET | `/api/attachments/{id}/download` | 下载（审计） | 已解锁 |
| POST | `/api/detail/backfill` | 按日期范围回填 | admin |

---

## 10. 浏览器伪装与访问策略（D4）

保留现有能力并集中：

- **UA 池**：桌面 `base.py` 的 5 个 UA 提取为 `collectors/stealth.py` 的常量池，HTTP 与浏览器共用；
- **Selenium 反检测**：`SharedBrowserManager` 的 `--disable-blink-features=AutomationControlled`、`excludeSwitches`、`navigator.webdriver` 覆盖、UA 覆盖保留（`selenium_crawler.py:44-70`）；
- **点击式解析**：`script_links.py` 的 11 个域名配置迁入 `collectors/browser.py`，按 host 查表；
- **策略开关**：`source.policy.stealth` 默认 true；环境变量 `BIDMONITOR_STEALTH=0` 全局急停；关闭后使用诚实 UA（`BidMonitor/x.y`）；
- **审计**：每次浏览器渲染写 `audit_events(action='render')`，含 host、原因、耗时；
- **边界**：不做验证码识别、不模拟登录、不伪造 Referer 链；`page_problem` 的阻断识别保留；
- **合规备注**：本策略是产品决策，方案只保证"可关闭、可审计、可限速"，不承诺站点条款合规。

---

## 11. 桌面版收敛（D1）

| 项目 | 处置 | 时间 |
| --- | --- | --- |
| `crawler/`（含 selenium、script_links、12 个站点爬虫类） | 标记 deprecated；能力迁入工作台后删除 | P3 末 |
| `scheduler/`、`monitor_core.py` | 停止使用；启动时提示"采集已迁移" | P1 |
| 桌面 GUI 来源管理 | 保留只读展示 + "导出配置" | P1 |
| `user_config.json` / `custom_sites` | `manage.py import-desktop` 导入工作台 | P1 |
| 桌面本地 SQLite | 保留历史查询；不再新增 | 长期 |
| 桌面通知（邮件/短信） | 由工作台智能预警承接 | P2 |
| README / DELIVERY | 更新入口说明与迁移步骤 | 每阶段 |

兼容期：至少一个大版本内桌面仍可启动、可查历史，但不能采集；启动页明确提示。

### 11.1 部署形态

- **单机用户**：同一台电脑上跑工作台（`run_workbench.py`，本机 8765），桌面入口改为"启动工作台"，不再启动 Tk 抓取；旧数据由 `import-desktop` 导入。
- **企业部署**：沿用现有 systemd/Caddy 方案，采集与详情/附件 worker 在同一进程内以线程运行；不新增守护进程，避免部署复杂化。
- **桌面不再有新功能**：只修安全问题；README 与 DELIVERY 各加一节迁移说明。

---

## 12. 接口清单（新增/修改）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/sources` | 增加 `channels` 摘要、`origin`、状态 |
| POST | `/api/sources` | 新建来源（空/模板） |
| PATCH | `/api/sources/{id}` | 名称、地区、policy、启用 |
| GET/POST | `/api/sources/{id}/channels` | 栏目列表/新建 |
| PATCH/DELETE | `/api/channels/{id}` | 编辑草稿/删除 |
| POST | `/api/channels/probe` | 探测（URL 或已有栏目） |
| POST | `/api/channels/{id}/dry-run` | 试采 |
| POST | `/api/channels/{id}/publish` | 发布 |
| POST | `/api/channels/{id}/rollback` | 回滚 |
| GET | `/api/channels/{id}/history` | 版本与探测证据 |
| GET | `/api/templates` | 模板列表 |
| POST | `/api/templates/{id}/instantiate` | 从模板新建来源 |
| POST | `/api/source-requests` | 成员提交来源申请 |
| GET | `/api/audit`（已有） | 增加来源/栏目动作 |

所有写接口：CSRF + 权限 + 配额 + 审计；探测/试采接口额外限频。读接口注意：`/api/sources*`、`/api/templates` 走 `source_config_access`，`/api/projects/{key}/detail`、`/api/attachments/*` 走 `notice_access`；`/api/audit` 仅 admin，operator 只返回与本人相关的条目。

---

## 13. 代码落点

| 模块 | 文件 | 改动 |
| --- | --- | --- |
| 规则解析 | `collectors/channels.py` 新增 | `parse_by_rules()`、分页、字段证据 |
| 探测 | `collectors/probe.py` 新增 | 探测、候选行统计、robots |
| 模板 | `collectors/templates.py` 新增 + `templates/*.json` | 加载、实例化、diff |
| 调度 | `collectors/collection.py` | 栏目调度层、预算、健康、漂移 |
| 适配器 | `collectors/feeds.py`、`generic.py` | 分发顺序改为 channel-first |
| 详情 | `collectors/detail_service.py` 新增 | 队列、重试、回填 |
| 附件 | `collectors/attachments.py` 新增 | 下载、校验、落盘、去重 |
| 浏览器 | `collectors/browser.py`、`stealth.py` 新增 | 迁移 Selenium 能力 |
| 存储 | `storage/channels.py`、`storage/attachments.py` 新增；`migrations.py` | 建表、迁移、状态 |
| 权限 | `security.py` | operator 角色、能力函数、配额 |
| 接口 | `api.py` | 第 12 节端点 |
| 前端 | `web/index.html`、`assets/app.js`、`assets/sources.js` 新增 | 来源/栏目/模板/附件 UI；把现有 `admin-only` / `source-access-only` 的二元标记拆成"公告解锁"与"来源配置"两类能力标记 |
| 桌面 | `desktop/...` | 停采集、导出配置、提示迁移 |
| 运维 | `manage.py` | `import-desktop`、`attachments-clean`、`probe-report` |

---

## 14. 迁移与兼容

1. **schema 迁移**：`migrations.py` 追加 `migrate_channels_v1`、`migrate_detail_v1`、`migrate_roles_v1`，全部 `IF NOT EXISTS`/`ADD COLUMN`，不删数据；沿用 `schema_migrations` 版本记录。
2. **存量来源**：启动时把每个 `workbench_sources` 行生成一个默认栏目（`adapter` 继承原值，`status='draft'`），旧路径保留一个版本周期（读旧配置 → 新表），双跑一轮验证后切换。
3. **存量详情**：`projects.attachments` JSON → `project_attachments`（pending），`detail_status='ready'` 的保留，不重抓。
4. **回滚**：新增表可整表回退；`workbench_sources` 只加列，旧代码忽略新列即可运行；配置差异通过 `channel_revisions` 恢复。
5. **备份**：附件目录纳入备份范围（`manage.py backup` 扩展），与业务库同一快照时间点。

---

## 15. 分期与 WBS

| 阶段 | 周期 | 工作包 | 人日 | 依赖 | 验收 |
| --- | --- | --- | --- | --- | --- |
| P0 | 1 周 | W1 schema/规则规格定稿；W2 迁移脚本与双读开关；W3 现有 20 个抽检栏目转模板 | 6 | — | 旧数据不丢；抽检栏目可用新 schema 表达 |
| P1 | 3 周 | W4 规则解析器；W5 探测/试采服务；W6 来源与栏目编辑 UI；W7 发布/回滚/审计 | 16 | P0 | 任意公开列表页 10 分钟内接入并试采成功 |
| P2 | 2 周 | W8 operator 角色与配额；W9 模板库与实例化；W10 桌面配置导入与停采集 | 10 | P1 | 运营/客户可自助建源；桌面不再抓取 |
| P3 | 3 周 | W11 栏目调度/预算/健康/漂移；W12 详情队列；W13 附件下载与存储；W14 详情/附件 UI 与权限 | 20 | P1 | 详情成功率 ≥90%；附件下载受解锁约束 |
| P4 | 2 周 | W15 伪装集中与急停；W16 验收测试与快照回归；W17 文档/运维手册 | 10 | P2,P3 | 全部验收项通过 |

合计约 **62 人日**；1 名后端 + 0.5 名前端约 9–11 周，2 人并行约 6–7 周。

关键路径：W4 → W5 → W7 → W11 → W12 → W13。

---

## 16. 测试与验收

### 16.1 自动化

- 单元：规则解析（含分页、日期、过滤）、探测校验、权限矩阵、配额、附件类型/大小/命名、SSRF、HTML 片段转义；
- 契约：20 个模板的真实页面快照（脱敏）→ 规则变更必须跑通；
- 集成：`TestClient` 覆盖来源/栏目/试采/发布/回滚、详情与附件权限（未解锁不得拿 content/attachments/excerpt）；
- 回归：现有 `tests/` 全绿；`tests/test_workbench_sources.py` 的"不臆造日期"约束必须保留；
- 需要同步调整的既有断言：`test_catalogue_has_unique_ids_and_evidence_for_extensions` 里"generic 目录 ≥70"会随模板化拆分而变化，改为断言"模板 + 平台来源总数不少于拆分前"，其余行为断言不动。

### 16.2 验收口径（可量化）

| 项 | 门槛 |
| --- | --- |
| 接入效率 | 选 20 个不同类型的公开列表页，≥16 个在 10 分钟内完成探测 + 试采 |
| 规则质量 | 试采结果中带日期占比 ≥80%，标题无明显噪声 |
| 自助安全 | 越权发布被拒；配额生效；探测不能访问内网/聚合站；所有动作可审计 |
| 数据权限 | 未解锁账号在列表、详情、搜索 excerpt、附件接口四处均拿不到正文/附件；解锁后可取且留痕 |
| 渲染安全 | 试采样本中的脚本/事件属性被转义，页面无 DOM 注入 |
| 模板 | 实例化后修改不影响模板；模板升级不覆盖本地改动 |
| 调度 | 单轮来源/请求不超预算；同 host 串行；漂移 2 轮内告警 |
| 详情 | 抽样 50 条，正文可用 ≥90%；字段（采购人/预算/截止）抽查准确 ≥90% |
| 附件 | 公开 PDF 下载成功率 ≥85%；大小/类型/权限三项限制全部生效；重复 sha256 不重复占盘 |
| 桌面收敛 | 迁移后工作台可采、桌面只读且启动提示明确 |

---

## 17. 风险登记

| 风险 | 影响 | 对策 |
| --- | --- | --- |
| 自助规则质量参差 | 大量 `needs_review`、无效请求 | 试采门槛 + 模板优先 + 配额 + 状态可见 |
| 规则漂移 | 静默漏采 | 基线对比 + 漂移告警 + 快照回归 |
| 详情抓取量过大 | 请求放大、被封 | 独立队列 + 日预算 + 只回填近 90 天 + 慢速 |
| 附件存储增长 | 磁盘与备份压力 | 单文件/单日/单公告限额 + sha256 去重 + 清理命令 |
| 伪装策略的合规风险 | 站点投诉/法务 | 全局急停 + 按来源开关 + 审计 + 限速；不破解验证码 |
| 存量 3000+ 来源迁移 | 首轮噪声 | 默认 `draft`，不自动调度，按模板逐步转正 |
| 详情/附件泄露 | 违反逐条解锁 | 详情与附件共用解锁判断；下载审计；客户预览不暴露 |

---

## 18. 后续（本期不做，登记）

- 详情全文检索（FTS on content）与向量检索；
- 登录态采集/客户托管账号（KMS、最小权限、可撤销）；
- 多租户隔离（`tenant_id` + 库级隔离）：本期已确认不做——系统为单实例单库、独立部署在用户服务器；只有转向"多家客户共用一套服务且互不可见"时才启动，届时另立专项。
- 与招标文件解析的 `bid_project` 对接（附件作为入口文件）；
- 采集质量报表（按来源/栏目/行业的成功率与延迟分布）。

---

## 19. 开工建议

按 P0 先做三件事，一周内可交付：

1. 定稿第 3 节 schema 与第 2.2 节迁移（不动业务行为）；
2. 把 `priority_channels.json` 的 20 个栏目转成模板与栏目实例，验证 schema 表达能力；
3. 加"双读开关"：有 `source_channels` 配置走新路径，没有走旧 `adapter` 路径，保证可回滚。

确认后我按 P0 开第一个分支实施。

### 19.1 P0 首批实施记录（2026-12-13）

- 已落地：`storage/migrations.py` 的 `migrate_channels()`（9 张表 + `workbench_sources` 7 列，幂等、版本化）；`collectors/templates.py`（20 个抽检栏目转模板 + 实例化深拷贝）；`tests/test_crawler_channels.py`（迁移幂等、模板完整性、深拷贝）。
- 计划微调：双读开关依赖规则解析器，随 P1 一起落地，避免先写没有消费者的分支。
- 行为未变：采集、接口、权限、调度均未改动；旧库升级只加列/加表。

### 19.2 P1 首批实施记录（2026-12-14）

- 规则引擎：[channels.py](apps/workbench/bidmonitor_workbench/collectors/channels.py) 的 `parse_by_rules()`（行/链接/标题/日期/详情模式/同站/噪声/结果类/类型过滤/去重/证据）、`next_page_url()`（link/next/param/single/head_only）、`collect_by_rules()`（跨页去重、循环保护、`needs_rule`）。
- 探测与试采：[probe.py](apps/workbench/bidmonitor_workbench/collectors/probe.py) 的 `probe_html()`（候选行、日期行、需渲染、验证页标记、样本）与 `dry_run()`（统计与告警）。
- 采集分派：`feeds._collect_source()` 优先使用已发布栏目（`source['channel']`），无栏目继续走旧适配器；`CollectionService.attach_channels()` 在启动与发布后把 `verified` 栏目挂到来源上。
- 持久化：[storage/channels.py](apps/workbench/bidmonitor_workbench/storage/channels.py)（草稿/发布/修订/探测证据/最近探测）。
- 自助权限：`operator` 角色与 `source_config_access` 能力拆分（公告解锁仍按 `source_access`）；模板实例化、栏目增改、探测、试采、发布均按“管理员或来源归属者”判定；批量导入仍仅管理员。
- 接口：`/api/templates`、`/api/templates/{id}/instantiate`、`/api/sources/{key}/channels`、`/api/channels/{id}`、`/api/channels/probe`、`/api/channels/{id}/dry-run`、`/api/channels/{id}/publish`。
- 测试：新增 [test_channel_rules.py](tests/test_channel_rules.py)（17 项）与 [test_channel_api.py](tests/test_channel_api.py)（6 项）；既有工作台测试 50 项通过。
- 尚欠：来源/栏目编辑与模板实例化前端、每日配额计数、按栏目的调度/漂移。前端未完成前，operator 只能调用接口，来源页仍按“管理员”显示。

### 19.3 P2 首批实施记录（2026-12-14）

- **前端**：新增「来源模板与栏目规则」面板（`source-config-only`，按 `data-source-config` 显隐）：模板列表与「复制为来源」、新建自己的来源、为已有来源添加栏目、试采结果表、发布按钮；`operator` 由管理员在账号页新增角色即可登录使用。`/api/auth/me` 增加 `source_config_access`，账号创建/修改的角色白名单同步加入 `operator`。
- **配额**：`reserve_usage()` 按北京时间按用户按日计次（探测 30/日、试采 100/日），超限返回 429，落在 `usage_daily`。
- **设计修正（重要）**：模板种子取自平台目录中已存在的来源，若按原设计“复制即新建来源”会与目录 URL 重复、必然 409。改为：模板实例化时先按 `source_identity` 找已有来源——管理员在此来源下新增栏目；运营若命中平台来源则提示联系管理员，或直接新建自己的来源。新增 `POST /api/sources`（`origin=customer`）作为运营自助建源的入口。
- **浏览器验收**：[channel_ui_smoke.py](scripts/ops/channel_ui_smoke.py) 用临时库在 127.0.0.1 起服务，登录 → 设置页 → 新建来源 → 填规则保存草稿 → 断言栏目出现在列表，且全程无 JavaScript 错误。实测：模板 20、来源可选、栏目 1、`channels_listed = 1`。
- 测试：`test_channel_api.py` 增至 9 项（含 `/api/auth/me` 能力字段、跨运营者越权、页面含面板）；本轮相关 76 项全绿。

### 19.4 栏目级调度与漂移（2026-12-14）

- **按栏目节奏**：`schedule.interval_minutes`（0=跟随全局）写入栏目规则；`due_channels()` 只返回 `next_run_at` 已到期的已发布栏目；`CollectionService.start(automatic=True)` 据此过滤，手动采集/按来源采集不受影响，无栏目的旧来源完全保持原行为。
- **健康与漂移**：每轮写 `channel_health`（行数、日期比例、新增、耗时、状态码、下次到期），保留最近 7 次行数，连续 2 轮低于中位数 50% 判 `drifting` 并写消息；`verified_channels()` 因此自动跳过该栏目，人工复核后重新发布即可恢复。状态为 `stopped`（用户主动停止）不写健康、不计失败、不推迟下次。
- **界面**：栏目行显示最近行数/新增/时间/下次到期，漂移时显示原因；表单增加「复查间隔（分钟，0=跟随全局）」。
- **真实缺陷（测试捕获）**：健康统计最初用 `sum(...)` 预统计带日期行数，而 `result['rows']` 可能是生成器——预统计把生成器耗尽，导致后续入库循环取不到行，`test_workbench_recovery` 的「中断续采」用例立即失败。改为在同一遍历中计数后通过。这类回归只在真实调度路径上暴露，说明保留每个来源的原有断言是有价值的。
- 测试：`test_channel_rules.py` 增至 21 项（栏目节奏、漂移、自动轮次跳过未到期栏目），本轮相关 96 项全绿；浏览器冒烟无 JavaScript 错误。

### 19.5 详情页与附件（2026-12-14）

- **队列**：`detail_jobs` 按项目记录 pending/running/done/failed，失败退避 15/30 分钟，3 次后置 failed；`POST /api/projects/{key}/detail` 恢复可用，`POST /api/detail/backfill` 仅管理员。
- **流水线**：`DetailService` 独立线程，先补队列（最近 90 天、每次 25 条），再按批抓正文并抽取字段，最后下载附件；每日全局上限 500 条，超限只停新入队，不影响已排队的。
- **附件**：`project_attachments` 记录状态；下载限制扩展名（pdf/doc/docx/xls/xlsx/zip/rar）、单文件 50 MB、拒绝 HTML/SVG 响应；按 sha256 内容寻址落盘（`runtime/.../attachments/<前两位>/<hash>.ext`，0600，先写 `.part` 再原子替换），同内容只存一份；完成后回写 `projects.attachments` 镜像。
- **权限**：队列、列表、下载三处都过 `notice_access`；下载额外写 `attachment_downloaded` 审计；未完成下载返回 409，只读库入口返回 503。
- **界面**：详情弹窗为已解锁公告新增附件区（可下载/排队中/失败原因），`detail_status != ready` 时显示「抓取正文与附件」按钮。
- **测试捕获的缺陷**：① `finish()` 的 SQL 占位符少传一个 `updated_at`；② 指数组件类型检查放在 `public_url()` 之后，导致离线环境下对 `.html` 先做 DNS 校验而不是直接拒绝；③ 后台线程未 join，退出时仍持有 SQLite 句柄，Windows 上让 `test_workbench_security` 的临时目录清理失败。三处均已修复。
- 测试：新增 `test_detail_pipeline.py` 9 项（正文入库、字段抽取、三次重试置 failed、内容寻址落盘、类型拒绝、日预算、三处权限门）；本轮相关 99 项全绿；浏览器冒烟新增详情弹窗断言，无 JavaScript 错误。

### 19.6 桌面版收敛（2026-12-14）

- **停止抓取**：桌面「开始监控 / 立即检索」与命令行 `main` 在默认情况下直接拒绝并提示迁移；`BIDMONITOR_DESKTOP_COLLECT=1` 是唯一逃生口，只用于一次性对照，后续版本移除。历史查询、规则编辑、来源配置仍可用。
- **配置迁移**：`manage.py import-desktop`（`--source/--database/--dry-run`）读取桌面 `user_config.json` 的 `enabled_sites` 与 `custom_sites`，按 `source_identity` 与工作台目录/Custom 去重后写入；导入项 `origin=customer`、`enabled=0`、状态 `pending`，消息明确要求先添加栏目并试采。
- **文档**：README 增加「桌面版已停止抓取」与迁移命令；DELIVERY 增加「从桌面版迁移」一节（含 `--database` 用法与停用草稿说明）。
- 测试：新增 `test_desktop_import.py` 4 项（dry-run 不写库、导入项停用并带来源、二次导入幂等、缺配置报错）与 `test_desktop_deprecation.py` 3 项（默认关闭、只认精确开关、提示包含工作台与导入命令）；本轮相关 95 项全绿。

### 19.7 工作台浏览器渲染通道（2026-12-14）

- **渲染通道**：[browser.py](apps/workbench/bidmonitor_workbench/collectors/browser.py) 把桌面已验证的做法搬过来并收敛：UA 池、`AutomationControlled`/`excludeSwitches` 反检测、`navigator.webdriver` 覆盖、UA 覆盖、`eager` 加载、共享串行会话、崩溃后重建。只读：不点击、不输入、不登录。
- **按栏目开关**：栏目规则新增 `render: never|auto|always`。`always` 每页都走浏览器；`auto` 先取静态 HTML，解析不出行时才渲染该页；`never` 完全不碰浏览器。
- **诚实失败**：要求渲染但本机不可用（未装 Selenium / Chrome 启动失败）时抛 `FeedUnavailable(status='needs_render')`，不是静默空结果；`auto` 模式下渲染失败记为告警而非整源失败。
- **审计**：`browser.set_audit()` 由 `create_app` 注入，每次渲染写 `audit_events(action='render', target=host)`；无账号库（本地模式）时不写。
- **探测与试采**：`POST /api/channels/probe` 新增 `render` 参数，界面「探测地址」按钮按当前渲染设置探测；试采按栏目配置渲染，`always` 不可用时返回 409。
- **未覆盖**：桌面 `script_links.py` 的「点击标题才能拿到详情链接」那 11 个站点画像没有搬过来——这类 SPA 目前只能渲染出列表，取不到详情链接。需要时再单独迁移，不能假装已支持。
- 测试：新增 `test_browser_render.py` 7 项（模式归一、auto 仅空页渲染、never 不碰浏览器、always 缺通道报 needs_render、无浏览器不静默、feeds 分发走渲染、审计回调）；`test_channel_api.py` 增至 11 项（渲染探测、渲染试采）；浏览器冒烟断言渲染设置落库为 `auto`。本轮相关 104 项全绿。

### 19.8 点击式标题解析迁移（2026-12-14）

- **画像迁移**：[browser_titles.py](apps/workbench/bidmonitor_workbench/collectors/browser_titles.py) 收录桌面 `script_links.py` 的 11 个站点画像（选择器、标题前缀、点击方式），只对表内主机点击；表外站点一律不点，继续走 `needs_rule` / `needs_render`。
- **行为**：逐个点击公告标题控件、等待同一窗口跳转或新标签页、取真实 URL 记录（不拼接 id）；`srm.longi.com` 点父级按钮、`nsrm.dongfang.com` 用脚本点击隐藏元素、`zjzcw.iccec.cn` 从祖先卡片取分类与上下文；`scm.powerchina.cn` 的「澄清邀请」类处理函数需要登录，直接跳过并计数。
- **接入**：`render=auto/always` 的栏目在渲染后仍无 href 时，自动尝试点击解析；解析到行则使用，未解析到的数量写成告警（“N 个可见标题未能解析到独立详情链接，可能漏采”）。`require_date` 仍生效——无日期的点击结果会被丢弃，并在整页无结果时判 `needs_rule`。
- **诚实边界**：① 只在浏览器渲染已启用时触发，纯 HTTP 栏目不会点击；② 没有新增任何写操作（不报名、不下载、不登录）；③ 真假浏览器 DOM 只有画像表可点，未知站点不会尝试；④ 本机不能渲染时提示 `RenderUnavailable`，不静默。
- **测试**：新增 `test_browser_titles.py` 10 项（只点已知主机、标题过滤、powerchina 受限跳过、验证页识别、按实际跳转取 URL、同址点击记为未解析、未知主机零点击、collect 集成两条、渲染不可用提示）。本轮相关 **114 项全绿**；浏览器冒烟无 JavaScript 错误。

### 19.9 容器内验收（2026-12-14）

验收全部改在**本机 Docker** 执行，宿主机只调用 `docker compose` 与读取证据。完整报告见 [ACCEPTANCE-CRAWLER-2.3.1.md](ACCEPTANCE-CRAWLER-2.3.1.md)。

- **单测**：`docker compose ... run --rm --build test` → **286 tests OK**，`node --check` 通过。
- **打包**：release 阶段产出 `BidMonitor-Enterprise-2.3.1.tar.gz`（554,193 B），`sha256sum` 校验、`verify_release.py`、`compileall`（211 个 .pyc）全部通过；artifact 导出到宿主 `dist/`。
- **运行时**：新增 `runtime-browser` 镜像阶段（Debian Chromium/Chromedriver + selenium），容器内渲染 `example.com` 成功；`container_smoke.py --render-check` 断言 `rendered=true`。
- **UI**：`channel_ui_smoke.py --base` 驱动容器：模板 20、UI 建来源、栏目草稿、`render=auto` 落库、详情弹窗、0 个 JS 错误。
- **容器发现的真实缺陷（宿主机未暴露）**：
  1. `source['channel']` 与来源采集标签同名冲突——栏目规则对象改挂 `rule_channel`，并加回归用例；此前它还导致省站直采筛选失效、健康写入抛 `TypeError` 被吞。
  2. 旧断言 `detail == 410` 与新行为冲突，更新为 200 + `queued=true`。
  3. 宿主机 20 项“环境性失败”在容器内全部通过，确认与代码无关。
- **未验证项**：11 个点击式站点未做真实网络验证（仅假驱动覆盖），需运营在真实环境各点一次。

### 19.10 点击式站点真实点检（2026-12-14）

网络恢复后对 11 个画像做了真实点检（每站最多点 2 条标题，间隔 3 秒，全程在 `runtime-browser` 镜像内）。清单与方法见 [CLICK-THROUGH-CHECKLIST.md](CLICK-THROUGH-CHECKLIST.md)，证据 `docs/acceptance-evidence/click-through-2.3.1.json`。

- **结果**：pass 9 · blocked_login 2 · fail 0 · degraded 0 · timeout 0。
  - 需登录（停用）：中国五矿（跳 `logonAction.do`）、隆基 SRM（`#/login`）。
  - 中国建材已修复：新版列表是 `div.trade-item.cursorPointer`（Vue 点击跳转、无 href），标题在 `.trade-title`、日期在行文本；画像新增 `title_selector`/`hint_selector`/`context_self` 可选字段后由 fail 变 pass。
- **点检修复的真实缺陷**：
  1. 中国电建画像里的 class 是 `item-context`，实际为 `item-con`（选择器漂移）→ 修正后通过；
  2. 打开页面后只等 1 秒就找元素，SPA 列表未挂载 → 改为“链接数稳定 3 次”等待，并在 0 命中时最多再等 3 轮；
  3. 共享浏览器会话跨站残留导致偶发失败（单跑通过、连跑失败）→ 每站先 `about:blank` 再导航；
  4. 登录墙判断最初用 `password`/`sso` 宽泛关键词，误伤东方电气 → 改为只认路径段与可见文案。
- **新增守卫**：`test_powerchina_selector_matches_the_observed_markup` 锁住实观测标记；`test_checklist_covers_every_profile` 要求画像表与清单主机集合一致，防止新增站点漏更新清单；`test_cnbm_row_uses_its_title_child_and_row_text_for_context` 锁住中国建材的标题子节点与行上下文取法。
- **复跑稳定性**：连续两次整套点检都是 `pass 8 · blocked_login 2 · fail 1`。电能 e 招采在未放宽等待时整套连跑偶发 `fail`（单跑正常），已在清单里单独设 25s 渲染等待；其余站点等待为 8–15s。Docker 测试套件 288 项通过。

### 19.11 生命周期收口（2026-12-14）

补齐了方案里承诺、但此前未落地的三件事：

1. **伪装急停**：`BIDMONITOR_STEALTH=0` 全局关闭 UA/自动化伪装——使用诚实 UA（`BidMonitor/2.3 (+仓库地址)`），不再覆盖 `navigator.webdriver`，并且每次渲染审计原因带 `_no_stealth` 后缀（`render`/`click_titles_no_stealth`）。默认开启，符合已拍板决策；应急或法务要求时一行环境变量即可关。
2. **栏目回滚**：新建栏目时写入 `initial` 修订（v1），发布写 `published` 修订；`POST /api/channels/{id}/rollback[?version=N]` 恢复历史规则、版本号递增、状态回到 `draft`（必须重新试采才能再发布），并记录 `rolled_back` 修订。`GET /api/channels/{id}/history` 返回版本列表。界面在栏目行上出现「回滚 vN-1」按钮。
3. **附件清理**：`python -m ...manage attachments-clean --database … --older-than 30 [--dry-run]` 删除内容目录里的孤儿文件（未被任何 `done` 记录引用）与超过 N 天的 `failed/pending` 行；被引用文件永不删除，`--dry-run` 只报告。
- 测试：新增 `test_lifecycle_ops.py` 6 项（急停默认开/仅 0 关闭、关闭时不覆盖 UA 与 webdriver、默认开启时覆盖、回滚恢复旧规则并置草稿、无历史拒绝回滚、孤儿清理保留引用文件）与 `test_channel_api.py` 回滚/历史权限 1 项；`test_channel_rules` 的修订计数改为 2（初始 + 发布）。
- **点检复跑**：修掉“新标签页未加载完即判定失败”后（中交招采详情走 `window.open`，先 `about:blank` 再跳转），整套点检连续稳定 `pass 9 · blocked_login 2`；Docker 测试套件 296 项通过。
