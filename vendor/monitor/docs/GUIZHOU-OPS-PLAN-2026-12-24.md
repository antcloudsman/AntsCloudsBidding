# 贵州专用定时增量采集与限流告警面板 — 技术开发方案

> 日期：2026-12-24  
> 适用系统：`apps/workbench/bidmonitor_workbench` + 本机 Docker（`docker/compose.yaml`）+ 宿主 Clash Verge 系统代理  
> 当前基线（**2026-12-24 方案编写时快照，历史值**）：贵州范围采集已启用，已实测 `direct-trade-52` / `direct-gov-52` 两主适配器，Docker 自动轮 **2/2 成功、新增 699 条、0 来源失败**；方案编写时全量 pytest 447 passed。**2026-12-25 复审基线为 456 passed, 1 skipped, 580 subtests passed**（Wave0/1 新增测试另计，见 `WAVE01-2026-12-25.md`）。  
> **实施状态（2026-12-24）**：首版已按本方案落地（Profile 10/3、15/2 分钟页数、按来源到期调度、run stats/rate limits/alerts 表、只读/读写 API、`#collection-ops` 面板、可选 webhook、管理员确认/清冷却/立即采集、operator 只读）；Docker 实测自动轮 2/2 成功、新增 591 条、0 失败、面板 0 JS 错误。随后补齐 budget/backup 告警、本地 HTTP webhook 实投递测试、compose `maintenance` 容器每日 prune。详见 `IMPLEMENTATION-2026-12-24.md` 第 10 节与 `acceptance-evidence/guizhou-ops-drill-2026-12-24.json`。

---

## 1. 目标、范围与成功标准

### 1.1 业务目标

1. **贵州全域持续覆盖**：以 `direct-trade-52`（贵州公共资源交易，5 类交易，含市州 `docSourceName` 汇聚）和 `direct-gov-52`（贵州政府采购网，5 类公告）为高可靠主链路，持续增量采集贵州招标信息。
2. **定时增量、可断点续采**：按来源独立节奏运行；最新页窗口 + 固定日期窗口补采；服务重启后可续跑；幂等去重；不重复抓取、不因一次 429 永久丢失主来源。
3. **限流可见可控**：429/WAF/验证码/连续失败进入冷却并记录事件；面板展示当前冷却、24h 成功率、请求/新增趋势、窗口覆盖；管理员可确认告警、清冷却、手动立即采集。
4. **告警闭环**：面板内告警（warning/critical）+ 可选外部通知；支持去重、静默、确认、自动恢复；覆盖调度异常、限流、来源失效、数据停滞、预算/磁盘/备份异常。
5. **为全国扩展留接口**：贵州作为首个 `region profile`，后续增加其他省份只增加 profile/适配器，不重写调度/面板/告警逻辑。

### 1.2 非目标（本方案不做）

- 不做第二个独立采集进程/调度器（避免与 `CollectionService` 抢占同一来源/同一 SQLite 写锁）。
- 不承诺“全国全量”“所有市州站点 100% 直连”；市州公告目前由省平台汇聚覆盖，缺口后续按具体栏目补规则。
- 不自动绕过验证码、不模拟登录、不承诺破解 WAF；遇访问限制以冷却和告警为主。
- 不在本期重构前端框架；继续使用原生 JS + 现有设置页结构。
- 不在本期引入消息队列/Redis/PostgreSQL；单实例 SQLite + 线程模型足够，预留迁移边界。

### 1.3 验收成功标准（Go-Live 门槛）

| 领域 | 指标 | 门槛 |
| --- | --- | --- |
| 调度 | 贵州主来源按各自周期触发 | 连续 3 天无漏跑、无重叠轮次；服务重启后 2 个周期内恢复 |
| 增量 | 重复采集幂等 | 同一来源同窗口重复运行新增=0（除源站新发布），不产生重复项目 |
| 限流 | 主来源 429/访问限制处理 | 冷却期内 0 请求；主来源保持 `enabled=1`；恢复后自动继续；冷却剩余时间面板可见 |
| 稳定性 | 主来源采集成功率（排除源站已知维护窗口） | 24h ≥95%；单轮失败不影响另一来源 |
| 告警 | 触发到面板可见 | ≤1 次调度 tick（≤60 秒）；重复告警去重，恢复后自动出现恢复事件 |
| 权限 | 非管理员不可写 | 仅 admin 可改计划/清冷却/确认告警；operator 可读监控或仅 admin（按决策 D-02） |
| 安全 | 不泄漏代理凭据/公告正文 | API 只返回统计与来源状态；日志/告警不包含代理凭据与敏感正文 |
| 质量 | 方法/测试 | 新增单测/集成/Playwright E2E 全绿；Docker 演练通过；方案编写时 447 项基线回归全绿（历史值；2026-12-25 复审基线 456 项） |

---

## 2. 现状盘点（代码事实）

### 2.1 已有的可复用能力

| 能力 | 位置/事实 | 复用方式 |
| --- | --- | --- |
| 单实例调度线程 | `collectors/collection.py` `CollectionService.tick/open/close`，每 5 秒唤醒 | 扩展为按 profile/source due 选择，不新建调度器 |
| 轮次队列与续跑 | `collection_queue`、`collection_active_round`、`_pending_sources`、`_one` 状态机 | 保留，增加每来源 due/周期与统计落库 |
| 预算与并发 | `max_sources_per_round` / `max_pages_per_round`，4 线程来源并发，主机限速 `transport.acquire_host` | 继续使用；贵州主来源只有 2 个，预算主要做保护上限 |
| 主来源限流保护 | 本轮已改：主适配器 blocked 时保留 `enabled=1`、写 `retry_at` 冷却；非主来源仍自动停用 | 在此基础上记录事件、增加面板/告警/自适应退避 |
| 来源状态字段 | `workbench_sources`: `enabled/status/last_attempt/last_success/last_error/failures/retry_at/last_count/message/stored_count` | 作为当前状态来源；不足的历史趋势存新表 |
| 采集记录 | `collection_runs(source,status,count,message,created_at)`；`meta.runs` 仅返回最近 50 条 | 保留兼容；新增结构化指标表用于面板/趋势 |
| 断点与窗口 | `source_cursor_<key>` setting、`checkpoint`、`publishDateBegin/End`、固定日期窗口 | 不重写适配器；增加每来源窗口/周期配置与状态展示 |
| 贵州范围 | `BIDMONITOR_COLLECT_REGION=贵州`、`BIDMONITOR_REGION_PRIMARY_ONLY=1`、`region_matches_source/select_region_sources` | 直接作为 `guizhou` profile 的默认成员 |
| 已有预警体系 | `alerts.py`/`alerts_providers.py`（联系人、关键词、邮件/企微/短信/语音、AI 复核） | 面向“商机公告”的提醒，**不复用其联系人/规则表**；仅借鉴去重/状态/外部投递思路，运营告警独立建模 |
| 运维健康 | `ops.py`（心跳、采集停滞、磁盘、备份）、`health.json`、systemd timer | 面板展示/阈值可复用 `ops.inspect` 的判定；不能把备份/磁盘告警漏掉 |
| Docker/代理 | `docker/compose.yaml` 已配置 `BIDMONITOR_EGRESS_MODE=proxy`、`BIDMONITOR_EGRESS_PROXY=http://host.docker.internal:7897`、贵州范围变量 | 新面板/调度在同进程生效；不新增网络路径 |

### 2.2 当前缺口

1. **调度粒度是全局而非来源级**：`tick()` 只看全局 `schedule.next_run` + `interval_minutes`；两个贵州主来源都按同一间隔/同一页数跑，无法给交易平台 10 分钟、采购网 15 分钟分别控速。
2. **没有结构化运行指标**：`collection_runs` 只有 `status/count/message/created_at`；无 `duration_ms`、`listed_count`、`http_status`、`rate_limited`、窗口信息；无 24h 成功率/趋势查询基础。
3. **没有限流事件时间线**：429 只体现在 `retry_at/last_error`；无法回答“最近 24h 被限流几次、哪次、冷却到何时、是否恢复”。
4. **没有运营告警状态机**：`workbench_sources` 仅当前状态；无 open/ack/resolved、去重、静默、恢复事件、外部通知。
5. **面板缺能力**：设置页只有“自动更新”表单与最近采集记录；无贵州采集总览、冷却倒计时、来源健康、告警确认、手动清冷却/立即采集入口。
6. **限流退避不完整**：`retry_at=future(max(…, retry_after/60))` 是一次性固定退避；429 后没有“连续 429 自适应增大间隔/成功后恢复”的记录与策略；面板也不能解释原因。
7. **来源级配置不可见**：`pages_per_source` 全局；主来源当前 `ZCY` 默认 3 页、间隔 4.5 秒硬编码在 `collect_province`；改频率要改代码/环境变量。
8. **数据保留/告警静音规则缺失**：`collection_runs` 会无限增长；没有运维事件保留清理命令。

---

## 3. 目标架构

### 3.1 总体结构

```text
                 ┌─────────────────────────────────────────────────────┐
                 │ 同进程：FastAPI create_app()                        │
                 │                                                     │
  admin UI ◄────►│  /api/collection/ops* + /api/collection/alerts*     │
  每 5-10s 轮询  │            │                                         │
                 │            ▼                                         │
                 │  CollectionOpsService（新，轻量）                    │
                 │   ├─ due 选择（profile + 来源周期 + 冷却）           │
                 │   ├─ 指标/事件/告警评估与持久化                      │
                 │   ├─ 冷却/退避状态机                                │
                 │   └─ 可选外部通知（webhook/email）                   │
                 │            │ 复用（不绕过）                           │
                 │            ▼                                         │
                 │  CollectionService（既有，唯一调度器）               │
                 │   ├─ tick() → 贵州主来源到期时 start(source_ids=due) │
                 │   ├─ collection_queue / active_round / 续跑          │
                 │   └─ _one() → feeds/provincial 适配器               │
                 └─────────────────────────────────────────────────────┘
                                   │
                    existing transport.public_session()
                    （宿主 Clash proxy / direct 公网校验）
                                   ▼
                  ggzy.guizhou.gov.cn + ccgp-guizhou.gov.cn
```

### 3.2 关键架构决策

| 编号 | 决策 | 理由 |
| --- | --- | --- |
| D-01 | **不新建第二个调度线程**；由现有 `CollectionService.tick()` 增加“贵州 profile 到期选择”，`CollectionOpsService` 只做状态/告警/面板查询与操作 | 单实例 SQLite 写锁、采集队列/active_round/站点冷却已经在 `CollectionService`，双调度器会竞争/重复抓取 |
| D-02 | 新增独立 `collection_ops` 存储（同 `bids.db` 内表或 `workbench_settings` 配置），不复用 `alerts.db` 的联系人/商机规则表 | 运营告警（限流/调度/来源健康）与业务商机预警的权限、保留期、语义不同，避免污染现有预警与测试 |
| D-03 | 主来源单独节奏：`direct-trade-52` 默认 10 分钟、`direct-gov-52` 默认 15 分钟，可后台调整；全局 continuous 仍可作为兼容/叠加模式 | 交易平台 5 频道数据量大、政府采购 API 更易 429，需要不同节奏 |
| D-04 | 限流/冷却由**来源状态机 + 事件表**驱动，不直接“永久停用”贵州主来源 | 当前主来源 429 已改保留启用；需要让运营看见并恢复，而非静默停用 |
| D-05 | 外部通知作为可选适配器（webhook 优先，可扩邮件/企微），内部面板告警是必选主路径 | 不依赖第三方通道即可落地；敏感凭据仅从环境变量读取 |
| D-06 | 所有时间调度使用 Asia/Shanghai 语义（存储 UTC ISO / 展示北京时间），沿用现有 `now()`/`future()` 约定 | 避免服务器时区差异；已有 `CHINA_TIME` |
| D-07 | 新表/列只做 additive migration，并提供 `BIDMONITOR_GUIZHOU_OPS=0` 回退开关 | 兼容旧库、低风险灰度 |

### 3.3 源级调度与增量语义

**Profile 配置（存 `workbench_settings` 的 `collection_profiles` JSON，或新表 `collection_profiles`）**

```json
{
  "guizhou": {
    "region": "贵州",
    "enabled": true,
    "primary_only": true,
    "timezone": "Asia/Shanghai",
    "sources": {
      "direct-trade-52": {
        "enabled": true, "interval_minutes": 10, "pages": 3,
        "window_days": 3, "overlap_days": 2, "max_rpm": 12
      },
      "direct-gov-52": {
        "enabled": true, "interval_minutes": 15, "pages": 2,
        "window_days": 7, "overlap_days": 2, "max_rpm": 8
      }
    }
  }
}
```

- **到期计算**：`next_due = max(last_attempt + interval_minutes, retry_at, cooldown_until)`；无 `last_attempt` 时初始 due=now。
- **单轮选择**：`tick()` 每 5 秒检查；若当前无 `job.running`，取 `profile.sources` 中 enabled、到期、未冷却、且未 `needs_adapter/blocked permanently` 的来源（按 `next_due` 最早、再按优先级），作为 `source_ids` 传入 `start(automatic=True, source_ids=due)`（只采集这些来源，保留现有预算/队列/续跑逻辑）。
- **手动立即采集**：admin 点击“立即采集贵州” → `start(automatic=False, source_ids=贵州已启用主来源)`；若来源有冷却则返回 `cooldown` 说明，不默认绕过；需显式“清冷却”再采集。
- **增量窗口**：
  - 最新页：每次刷新首页 + `pages` 上限；平台新公告在首页偏前时优先覆盖；
  - 固定窗口：沿用现有 `checkpoint` 固定 `start/end` 日期窗口，`overlap_days` 重叠防漏；窗口完成后 `done=true`，下一轮滚动；
  - 去重：沿用 URL 身份/别名 `url_keys/existing_project_id` 与 `project_sources`；不新建第二套去重键；
  - 单轮不覆盖历史未完成窗口：`collection_active_round` 存在时先续跑，不因新 tick 丢弃进度。
- **重启恢复**：`CollectionService.open()` 已将 `running` 转 `interrupted`；`tick()` 在 `active_round` 存在时通过既有恢复路径继续，不重复创建并行轮。

### 3.4 限流与退避状态机

每来源维护：

```text
normal ──(HTTP 429 / 验证码 / WAF)──► cooling(retry_at = now + max(retry_after, base_cooldown))
   ▲                                            │
   │(成功/部分成功且无 blocked)                    │(到 retry_at 后允许下次采集)
   └────────────────────────────────────────────┘
失败（timeout/5xx/解析失败）──► backoff(failures++, retry_at=now+min(15*2^n, max_backoff)+jitter)
```

- **429/WAF 识别**：适配器/`public_json` 的 `FeedUnavailable(status='blocked', retry_after)` 是统一入口；`_one` 落库 `collection_rate_limits` 事件，字段含 `source_id/host/kind/http_status/retry_after/detected_at/cooldown_until/message/run_id`。
- **默认冷却**：429 取 `max(Retry-After, 3600s)`；WAF/验证码/403 取 `max(1800s, retry_after)`；`retry_after` 上限 24h。可在 profile 配置中覆盖。
- **自适应退避**：同一来源 1 小时内连续 429 ≥2 次，将下一轮请求间隔乘 1.5（上限 `max_interval=30min` 或 1h）并记录事件；成功后逐次回落（`*0.8`）到基准；连续 429 达到 3 次升级为 `critical` 告警，但**不自动停用**贵州主来源。
- **请求节奏**：每个来源 `max_rpm` + 最小间隔；当前 `transport.acquire_host` 保底 1 req/s/host，`collect_zcy` 已对贵州 4.5s；增加 per-source gate（令牌桶/下一次允许时间）并把等待写入指标 `wait_ms`。
- **并发**：贵州主来源串行（每来源同时最多 1 个请求）；现有 4 线程用于其他来源，但贵州 profile 只有 2 个主来源，同站无并发冲突。
- **恢复**：一次正常返回（有有效列表/成功详情）清除该来源冷却状态、`consecutive_429=0`、记录 `source_recovered` 事件；不删除历史限流事件。
- **操作**：admin 可“清冷却”（写审计、重置 `retry_at/backoff_level/last_429_at`，但有文本提示“可能再次触发限流”）；普通用户不可见按钮。

### 3.5 数据模型（additive migration）

以下放 `storage/migrations.py`（幂等）：

```sql
CREATE TABLE IF NOT EXISTS collection_profiles (
  profile_id TEXT PRIMARY KEY, region TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
  config TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS collection_run_stats (
  id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, source_id TEXT NOT NULL,
  started_at TEXT NOT NULL, finished_at TEXT NOT NULL, status TEXT NOT NULL,
  listed_count INTEGER NOT NULL DEFAULT 0, new_count INTEGER NOT NULL DEFAULT 0,
  duration_ms INTEGER NOT NULL DEFAULT 0, http_status INTEGER,
  rate_limited INTEGER NOT NULL DEFAULT 0, window_start TEXT, window_end TEXT,
  message TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS collection_run_stats_source_time ON collection_run_stats(source_id, finished_at DESC);
CREATE TABLE IF NOT EXISTS collection_rate_limits (
  id INTEGER PRIMARY KEY AUTOINCREMENT, source_id TEXT NOT NULL, host TEXT NOT NULL,
  kind TEXT NOT NULL,            -- http_429 | waf | captcha | forbidden
  http_status INTEGER, retry_after_seconds INTEGER, detected_at TEXT NOT NULL,
  cooldown_until TEXT NOT NULL, message TEXT NOT NULL DEFAULT '', run_id TEXT
);
CREATE INDEX IF NOT EXISTS collection_rate_limits_source_time ON collection_rate_limits(source_id, detected_at DESC);
CREATE TABLE IF NOT EXISTS collection_alerts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, alert_key TEXT NOT NULL UNIQUE, source_id TEXT,
  level TEXT NOT NULL,            -- info | warning | critical
  kind TEXT NOT NULL,             -- rate_limited | source_blocked | source_failing | stale | scheduler_down | budget | disk | backup | recovered
  title TEXT NOT NULL, message TEXT NOT NULL DEFAULT '', details TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL DEFAULT 'open', -- open | acked | resolved
  occurrences INTEGER NOT NULL DEFAULT 1, first_seen_at TEXT NOT NULL, last_seen_at TEXT NOT NULL,
  acked_by INTEGER, acked_at TEXT, resolved_at TEXT, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS collection_alerts_state_time ON collection_alerts(state, last_seen_at DESC);
```

**来源级配置**：可存 `collection_profiles.config`（避免给 3000+ 来源加列；只需贵州 2 个主来源）；若后续需要很多省份，再拆 `collection_profile_sources` 表。**历史指标保留**：`collection_run_stats` 保留 30 天，`collection_rate_limits` 保留 30 天，`collection_alerts` 保留 90 天；`manage collection-ops-prune --older-than 30`。

**现有 `workbench_sources`** 继续作为“当前状态快照”，不重复存历史；`retry_at` 作为冷却截止时间（已有字段）；`last_attempt/last_success/failures/last_count/message` 用于概览。

### 3.6 告警规则（首版，全部可配置阈值）

| 告警 kind | 触发条件 | 级别 | 自动恢复条件 | 备注 |
| --- | --- | --- | --- | --- |
| `rate_limited` | 来源采集返回 429/WAF/验证码，写 rate_limit 事件 | warning；1h 内 ≥3 次或连续 3 次 → critical | 下一次成功采集 | 主来源不自动停用；面板显示冷却倒计时 |
| `source_blocked` | 非主来源被自动停用，或来源连续 blocked | warning/critical | 管理员启用并成功 | 当前只有非主来源会停用 |
| `source_failing` | 连续失败 ≥3 次，或 24h 成功率 <80%（样本≥5） | warning/critical | 成功率恢复/连续成功 2 次 | 区分网络错误/解析失败/无数据 |
| `stale` | 到期来源超过 `interval*2` 没有完成一轮，或 active round 超过 20 分钟无推进 | warning/critical | 下轮成功 | 复用 `ops.py` 的采集停滞判定 |
| `scheduler_down` | 调度线程不存活，或心跳 >120s 未更新 | critical | 心跳恢复 | 面板显示后台服务/调度状态 |
| `budget` | 本轮 deferred 来源持续 ≥2 轮，或命中预算上限 | info/warning | 下轮无 deferred | 贵州主来源仅 2 个，正常不应触发 |
| `disk` / `backup` | 磁盘 <1GB，或 26h 内无完整备份（复用 ops.inspect） | critical | 恢复 | 面板显示现有 ops 健康问题 |
| `recovered` | 上述告警对应来源恢复 | info | — | 自动将同 `alert_key` 置 resolved；不删除历史 |

**告警去重/静默**：
- `alert_key = f'{source_id or "global"}:{kind}:{bucket}'`（bucket 可按 1h/天）；同 key 未解决时只更新 `occurrences/last_seen_at`，不重复创建。
- 冷却期内同一 429 不再重复刷 `rate_limited` 告警（只更新 occurrences）。
- 外部通知（可选）：首次创建 warning/critical 发一次；critical 每 30 分钟重发一次直到 ack/resolve（可配置）；恢复不发（或发一次恢复消息）。首版仅 `webhook_url`（POST JSON `{level,kind,source,title,message,time}`）+ 可选复用现有邮件配置；凭据只放环境变量，不写 DB/日志。

### 3.7 API 设计（admin/operator 权限）

沿用 FastAPI + `Request` 鉴权 + 审计；路径建议独立前缀 `/api/collection/ops`：

| 方法 | 路径 | 权限 | 返回/说明 |
| --- | --- | --- | --- |
| GET | `/api/collection/ops/guizhou` | admin（operator 可读，由决策 D-02） | 总览：`profile`、`scheduler`（alive、running、job、next_due）、`sources[]`（当前状态、last_success、last_attempt、retry_at/cooldown_remaining、failures、24h runs/success_rate、24h rate_limited 次数、24h new_count、当前窗口/checkpoint 摘要）、`alerts_open`、`budget`、`uptime` |
| GET | `/api/collection/ops/guizhou/runs?hours=24&source_id=&limit=100` | 同上 | `collection_run_stats` 时间线（分页/限制） |
| GET | `/api/collection/ops/guizhou/rate-limits?hours=24&source_id=` | 同上 | 限流事件时间线 |
| GET | `/api/collection/ops/alerts?state=open&level=&source_id=&limit=100` | 同上 | 告警列表（open/acked/resolved） |
| POST | `/api/collection/ops/alerts/{id}/ack` | admin | 确认告警（`state=acked`, `acked_by/at`）；审计 `collection_alert_ack` |
| POST | `/api/collection/ops/alerts/{id}/resolve` | admin | 手工标记已解决；审计 |
| POST | `/api/collection/ops/guizhou/run` | admin | body `{source_ids?: []}`；立即运行贵州启用主来源（受冷却约束）；返回 job/cooldown 拒绝信息；审计 |
| POST | `/api/collection/ops/sources/{source_id}/clear-cooldown` | admin | 清除该来源 `retry_at`/退避等级；审计；仅允许已识别来源 |
| PATCH | `/api/collection/ops/guizhou/profile` | admin | 修改 `interval_minutes/pages/enabled/max_rpm/cooldown`；校验范围；审计 |
| GET | `/api/collection/ops/health` | admin/operator | 汇总 ops.inspect 问题（可选与调度状态一起） |

所有响应不含外部代理 URL/凭据、公告正文；错误继续用现有 `HTTPException` + 统一异常处理；写 API 复用 CSRF 中间件。

### 3.8 前端面板设计（原生 JS）

在“数据与成员”页新增 admin 可见面板（或新导航 `#collection-ops`，推荐新页面以免设置页过长）：

**顶部总览**
- 贵州自动采集：启用/暂停标签、调度线程 alive 心跳、当前是否在跑、下次到期时间（北京时间）、当前轮次 `completed/total`/预算；按钮：`立即采集贵州`、`暂停自动采集/恢复`（复用 schedule enabled/profile enabled）、刷新。
- 告警条：open critical 数量（红色）、warning（橙色）；点击展开列表。

**来源卡片/表格（2 个主来源 + 已批准来源）**
- 来源名称/适配器/状态徽标（正常/冷却中/失败/已停用/待适配）。
- 最近成功、最近尝试、耗时、最近新增、24h 成功率、24h 限流次数、连续失败、当前冷却倒计时（`retry_at - now`，前端每秒/每 5s 更新）。
- 当前窗口/游标摘要（来自 checkpoint：窗口起止、页号/是否完成、是否 truncated/capped）；避免展示内部大 JSON。
- 行操作：`单独采集`（受冷却约束）、`清冷却`（admin，二次确认）、`查看最近运行`（展开/过滤时间线）。

**限流/告警时间线**
- 两个 tab：`限流事件`（时间、来源、类型 429/WAF/验证码、Retry-After、冷却至、当前状态）与 `告警`（级别、标题、来源、首次/最近、次数、状态、ack/resolve 按钮、展开 details）。
- 分页/最多 100 条；空状态提示；错误局部显示；轮询 5-10 秒，页面不可见时暂停（`document.hidden`），避免无谓请求。
- 权限：非 admin 隐藏写操作按钮；`/api/auth/me` 已有 role/source_config_access。

**与现有自动表单关系**
- 贵州 profile 是主路径；现有“自动更新”表单保留给全局/全国模式（当 `BIDMONITOR_COLLECT_REGION` 为空时生效），面板顶部注明当前 active region/profile，避免两套计划互相误解；同一时间只允许一个调度源（`tick()` 统一判断）。

### 3.9 定时调度实现细化（与现有代码对接）

建议改动点（最小侵入）：

1. `collectors/collection.py`
   - 新增纯函数 `profile_due_sources(sources, profile, now)`（便于 fake clock 测试）：过滤 `enabled/profile enabled/primary/auto_verified`、`retry_at<=now`、`last_attempt+interval<=now`、排除 `needs_adapter`；返回按最早到期排序的 source id 列表。
   - `CollectionService.__init__` 读取/初始化 `collection_profiles` 中 `guizhou` 默认配置（仅影响贵州 profile，不改变非贵州行为）；`tick()`：
     ```python
     if profile.enabled and not job.running and not active_round:
         due = profile_due_sources(...)
         if due: start(automatic=True, source_ids=due)
     # 否则维持现有 global schedule 分支（向后兼容）
     ```
   - `start()` 增加 `profile_id=None`/使用 `source_ids` 时不再应用 primary/region 过滤重复逻辑（显式已选）；保持全局 `schedule.enabled` 作为总开关；`active_round` 续跑优先。
   - `_one()`：在成功/失败/blocked 分支记录 `run_id`、耗时、listed/new（当前 `found`）、`result.get('retry_after')`/status 到 `collection_run_stats` 与 `collection_rate_limits`；调用告警评估；主来源 blocked 保留 enabled（已实现），并写 `cooldown_until=retry`。
   - `open()` 恢复 `running` 为 `interrupted` 时记录 `scheduler_recovered` 事件；`close()` 正常退出不误报告警（记录 `service_stopped`，面板健康检查允许停机窗口）。
2. `storage/migrations.py`：新增 `migrate_collection_ops(db)`（以上表 + 索引；幂等；写 `schema_migrations` 版本）；在 `WorkbenchStore.__init__` 迁移链尾部调用。
3. 新模块 `collection_ops.py`（或 `ops_collection.py`）：
   - `CollectionOpsService(store)`：配置读写/默认、指标与限流写入、告警评估/去重/ack/resolve、`overview()` 聚合查询、外部 webhook 发送（线程/超时/失败不影响采集主流程）。
   - 告警评估在每次采集结果落库后调用 + 定时 tick（每 5 秒）检查 `stale/scheduler/backup/disk`。
4. `api.py`：新增路由；写操作审计；权限检查复用 `source_config_access`/admin。
5. `manage.py`：`collection-ops-report --profile guizhou`（CLI 输出 JSON，便于 Docker 验证/巡检）、`collection-ops-prune --days 30`；可选 `collection-run --profile guizhou --source ...`。
6. 前端：新 `web/assets/collection-ops.js` + `index.html` 面板 + `app.js` route/nav；复用 `api`、`esc`、`toast`。
7. `docker/compose.yaml` / `deploy/workbench.env.example`：`BIDMONITOR_GUIZHOU_OPS=1`（compose 默认开启，生产可关）；~~`BIDMONITOR_GUIZHOU_PROFILE_INTERVALS` 可选~~（设计草案，**未实现**，已从落地配置移除）；保留现有 region/proxy 变量。

### 3.10 观测、日志与保留

- 结构化日志：`source_id, run_id, status, duration_ms, listed, added, http_status, rate_limited, retry_at`；不含正文/凭据。
- 指标：24h/7d 成功率、平均耗时、每次新增、限流次数、冷却时长；面板首版直接查 `collection_run_stats`，数据量小（贵州 2 来源×约 100 次/天 ≈ 200 行/天，30 天 6k 行，SQLite 无压力）。
- 保留/清理：定时或 CLI `collection-ops-prune` 删除 30 天前 run_stats/rate_limits、90 天前 resolved alerts；`ops.py` 健康检查可检查表大小/保留执行时间（可选）。
- 审计：清冷却、修改 profile、确认告警、立即运行写 `SecurityStore.audit`。
- 告警外发失败：捕获记录日志/事件，不影响采集；webhook 超时 5s、失败重试 1 次，不阻塞采集线程（放入后台队列/线程）。

---

## 4. 实施计划（WBS / 工作量 / 排期）

假设：1 名后端 + 0.5 名前端/QA；沿用现有 SQLite/线程模型；无需新基础设施。

| 阶段 | 工作包 | 主要产出 | 估算（人日） | 依赖 |
| --- | --- | --- | --- | --- |
| P0 基线与规格 | 确认默认间隔（trade 10min/gov 15min）、告警阈值、权限（operator 只读？）、外部通知渠道；冻结字段/API 契约 | 本方案评审记录、阈值配置清单 | 0.5 | 产品/运维 |
| P1 数据层 | `migrate_collection_ops` 表/索引、profile 默认配置、`CollectionOpsService` 配置/指标/限流/告警存储、prune CLI | 迁移、存储单元测试 | 1.5–2 | P0 |
| P2 调度与采集集成 | `profile_due_sources` + `tick` due 选择；`_one` 记录 run_stats/rate_limits；主来源冷却保持；自适应退避；重启/续跑测试；告警评估 | 调度器改动、fake clock 单测、集成测试 | 2–3 | P1 |
| P3 API/告警/运维 | 新增 GET/POST API、权限/审计、Webhook 可选适配器、`collection-ops-report` CLI | API + 单测/权限矩阵 | 1.5–2 | P2 |
| P4 面板 UI | 新导航页/设置面板：总览、来源表、冷却倒计时、限流/告警时间线、确认/清冷却/立即采集；轮询/空错态 | HTML/JS/CSS、Playwright E2E | 2–3 | P3 |
| P5 集成与演练 | Docker 重建/真实贵州采集（多轮 + 模拟 429 fixture）、面板 E2E、文档、灰度开关/回退说明 | 验收证据 JSON/截图、运维说明 | 1–1.5 | P4 |

**合计约 9–12 人日（1 人约 2–2.5 周；2 人并行约 1–1.5 周）**。不含后续市州缺失栏目的逐个适配。

### 4.1 测试矩阵

| 层级 | 用例 |
| --- | --- |
| 单元（fake clock/runner） | `profile_due_sources`：未到期/到期/冷却/disabled/auto_verified；per-source 间隔；不重叠运行；预算/顺延；`rate_limit` 解析（429/WAF/验证码/Retry-After）；自适应退避/恢复；告警去重/状态机/ack/resolve；profile 校验；retention 清理 |
| 集成（TestClient + 临时 SQLite） | 一次 429→冷却→成功→恢复 的完整事件/告警/指标；主来源 429 后 enabled 保持且冷却期不再请求；非主来源行为不回归；重启后 active round 续跑且不重复告警；API 权限矩阵（admin/operator/member/viewer）；审计写入；webhook mock |
| 回归 | 方案编写时采集/恢复/连续/贵州范围/安全/备份等 447 项测试（历史基线；2026-12-25 复审为 456 项）；重点 `test_workbench_continuous.py`、`test_workbench_recovery.py`、`test_collection_reliability.py`、`test_region_scope.py`、`test_workbench_operations.py` |
| E2E（Playwright，真实 Chromium） | 面板显示贵州总览/来源卡片/冷却倒计时；429 mock 后告警出现→ack→恢复状态；admin 可立即采集/清冷却，非 admin 不可见；轮询无 JS error；移动端基本可用 |
| Docker/真实网络 | 重建 `bidmonitor-ai:runtime`；容器经 `host.docker.internal:7897` 连续跑 2–3 轮贵州采集，验证两来源成功/冷却/新增；人为用本地 mock 429 断言不请求；核对 `awards.db`/日志/DB 体积 |

### 4.2 配置示例（落地后）

```yaml
# docker/compose.yaml runtime / runtime-browser environment（仅列已落地变量）
BIDMONITOR_COLLECT_REGION: "贵州"
BIDMONITOR_REGION_PRIMARY_ONLY: "1"
BIDMONITOR_GUIZHOU_OPS: "1"
# 出口：compose 默认 EGRESS_MODE=direct、EGRESS_PROXY 为空；本机经宿主 Clash 时
# 在 git-ignored 的 docker/.env 覆盖 BIDMONITOR_EGRESS_MODE=proxy 与
# BIDMONITOR_EGRESS_PROXY=http://host.docker.internal:7897（compose 已加 extra_hosts）。
# 可选外部告警，不给默认值；凭据不入库
# BIDMONITOR_OPS_ALERT_WEBHOOK: "https://.../webhook"
```

> 注：草案中的 `BIDMONITOR_GUIZHOU_PROFILE` / `BIDMONITOR_GUIZHOU_PROFILE_INTERVALS` 未实现，现仅有固定 `guizhou` profile；不要在生产配置中使用这两个变量。

默认 profile（DB 可覆盖）：

```json
{
  "direct-trade-52": {"interval_minutes": 10, "pages": 3, "max_rpm": 12},
  "direct-gov-52": {"interval_minutes": 15, "pages": 2, "max_rpm": 8}
}
```

### 4.3 灰度/回退

1. **灰度 v1（只读观测）**：先上线迁移、指标/限流事件落库、API/面板；`BIDMONITOR_GUIZHOU_OPS_SCHEDULER=0`，仍由现有全局自动更新触发现有 `start(automatic=True)`；观察 24h 数据。
2. **灰度 v2（贵州独立节奏）**：`BIDMONITOR_GUIZHOU_OPS_SCHEDULER=1`，启用 per-source due；全局 auto update 在贵州 profile 启用时让位；监控 3 天（验收门槛）。
3. **回退**：设置 `BIDMONITOR_GUIZHOU_OPS=0` 关闭面板写操作/独立调度，恢复现有全局调度；新增表/列保留不影响旧代码；无需删数据。
4. 每次发布前备份 `bids.db`/`security.db` 并验证；新表为 additive。

---

## 5. 风险与对策

| 风险 | 影响 | 对策 |
| --- | --- | --- |
| 双套调度导致重复抓取 | 429、重复数据 | 单 `CollectionService` 调度；profile 启用时全局 schedule 不重复启动；并发锁/active_round；测试覆盖 |
| 429 冷却/恢复判断错误 | 漏采或持续被封 | 主来源保留 enabled + 冷却；429/WAF 分类；Retry-After；人工清冷却需审计；连续 429 告警 |
| 告警风暴/疲劳 | 运营忽略告警 | key 去重、冷却期内合并、ack/resolve、阈值可配；仅 critical 外发/重发 |
| 时区/时钟漂移 | 到期计算偏差 | 统一 UTC 存储/Asia-Shanghai 计算；fake clock 测试；面板显示北京时间 |
| SQLite 写锁/并发 | 采集与面板查询冲突 | 短事务、WAL、批量写、面板只读查询；保留现有单实例约束 |
| 外部通知泄漏/失败 | 凭据泄漏或阻塞采集 | 凭据只从环境变量读取；不写日志/DB；异步发送/超时/失败不影响采集 |
| 源站改版/覆盖缺口 | 少采/误判 | 现有适配器回归 + 真实 fixture；告警 stale/成功率；市州缺口按栏目单独适配 |
| Docker 代理/Clash 变化 | 容器内采集失败 | 面板显示 `egress`/失败原因；部署前 `egress-check`；proxy 模式与 direct 模式文档化 |
| 数据量增长 | DB/面板变慢 | 指标 30 天/告警 90 天保留；仅 2 主来源数据量小；清理 CLI；必要时归档历史 |

---

## 6. 待确认决策（实施前只需确认 4 项）

| 编号 | 问题 | 建议默认 |
| --- | --- | --- |
| Q1 | 贵州主来源默认频率 | trade-52 10 分钟/3 页；gov-52 15 分钟/2 页，后台可调 |
| Q2 | 运营告警外部通知渠道 | 首版面板 + 可选 webhook；后续加邮件/企微 |
| Q3 | 监控面板权限 | admin 读写；operator 只读；member/viewer 不可见 |
| Q4 | 默认节奏阶段的全局自动采集处理 | 贵州 profile 启用时，全局 auto update 不再单独触发；只保留一个调度入口 |

---

## 7. 与现有文档/代码的衔接

- 采集范围与可靠性现状：`docs/IMPLEMENTATION-2026-12-24.md` 第 8、9 节；`docs/acceptance-evidence/guizhou-drill-2026-12-24.json`。
- 本轮真实基线：Docker `bidmonitor-ai:runtime` + 宿主 Clash，贵州自动轮 2/2 来源成功、新增 699 条、0 失败。
- 现有代码落点：`collectors/collection.py`（tick/start/_one）、`storage/migrations.py`、`api.py`、`web/index.html`/`web/assets/app.js`、`manage.py`、`ops.py`、`docker/compose.yaml`。
- 本方案实施完成后，再评估是否把 `BIDMONITOR_COLLECT_REGION` 扩展到全国列表；全国阶段只增加 profile/适配器，不改变本方案调度/面板/告警模型。
