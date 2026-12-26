# 本机 Docker 构建、运行与人工体验测试说明（2026-12-25）

## 1. 构建与启动结果

- Python 编译：`python -m compileall -q apps scripts` 通过
- JS 语法：`app.js`、`collection-ops.js`、`awards.js` 均通过 `node --check`
- Docker 镜像重建成功：
  - `bidmonitor-ai:runtime`
  - `bidmonitor-ai:runtime-browser`（含 Chromium + Selenium）
- 运行服务（当前正在运行）：
  - 容器：`bidmonitor-ai-build-runtime-browser-1`
  - 访问地址：**http://127.0.0.1:8766**
  - 健康检查：`GET /api/health` → `ready=true, version=2.3.1`
- 本地 HTTP 调试已使用 `BIDMONITOR_COOKIE_SECURE=0`（Wave0/1 后 compose 本地默认即为 0；公网 HTTPS 反代部署必须设回 1）。
- **快照说明（Wave0/1 后补记）**：上述运行实例启动于 2026-12-25 上午，`docker images` 显示 `bidmonitor-ai:runtime-browser` 构建于 2026-12-25 09:30:34 +0800，`bidmonitor-ai:runtime` 构建于 2026-12-24 23:53:24。该快照镜像是在 `.dockerignore` 安全修复**之前**构建的，可能包含旧 `work/`/`deliverables/` 等上下文文件，**不可用于分发**；需按 [WAVE01 整改记录](WAVE01-2026-12-25.md) 重新构建并复测后再引用本文的运行结论。
- 当前运行容器的环境变量（`docker inspect` 实测）：
  - `BIDMONITOR_COOKIE_SECURE=0`
  - `BIDMONITOR_COLLECT_REGION=贵州`
  - `BIDMONITOR_REGION_PRIMARY_ONLY=1`
  - `BIDMONITOR_GUIZHOU_OPS=1`
  - `BIDMONITOR_EGRESS_MODE=proxy`
  - `BIDMONITOR_EGRESS_PROXY=http://host.docker.internal:7897`
- compose 现默认 `EGRESS_MODE=direct`/`EGRESS_PROXY=`；本机通过 git-ignored 的 `docker/.env` 覆盖为 `proxy` + `http://host.docker.internal:7897`（无口令，非仓库跟踪文件），以保留本机 Clash 出网方式；服务已加 `extra_hosts: host.docker.internal:host-gateway`。
- 本快照对应的证据文件：`docs/acceptance-evidence/container-2.3.1.json`、`container-browser-2.3.1.json`、`container-ui-2.3.1.json`、`container-ui-2.3.1.png`、`container-ui-browser-2.3.1.json`、`container-ui-browser-2.3.1.png`、`runtime-smoke-2.3.1.json`、`click-through-2.3.1.json`；本轮全量复测、重建镜像后的容器冒烟与 UI 证据**待 lead 补**。

## 2. 登录方式

- 账号：`admin`
- 密码：保存在本机文件 [runtime/admin-password.txt](../runtime/admin-password.txt)（宿主机仓库根下 `runtime/admin-password.txt`，容器内对应命名卷挂载点 `/src/runtime/admin-password.txt`；请直接打开文件获取，不在文档/日志中明文保存，也不要提交到 git 或打进镜像）
- 使用现有 Docker 数据卷 `bidmonitor-ai-build_bidmonitor-runtime`（容器内挂载到 `/src/runtime`），未清空/覆盖历史数据。

## 3. 当前运行状态（启动后自动调度实测）

- 首页公告库总数约 53,644 条（含历史数据）
- 贵州 Profile 自动调度线程存活、运行正常
- `direct-trade-52`：24h 运行 2 次，成功 2，新增 402，成功率 100%，冷却 0
- `direct-gov-52`：24h 运行 1 次，成功 1，新增 199，成功率 100%，冷却 0
- 活跃告警：0
- 中标分析已导入真实演练数据：关键词“消防设施维保”共 10 条公告、9 条中标条目、可汇总金额 ¥4,246,925.03

## 4. 自动化浏览器冒烟（已执行）

使用真实 Chromium 登录并访问：
- 首页：登录成功、统计卡片/公告列表正常渲染（20 条/页）
- `#awards`（中标分析）：10 张公告卡片、统计卡与供应商排行正常
- `#collection-ops`（贵州采集监控）：来源表、运行记录、告警空态正常
- `#settings`（数据与成员）：正常加载
- 全程 **0 console errors、0 page errors**

## 5. 人工体验测试清单

### A. 登录与标讯搜索
- [ ] 打开 `http://127.0.0.1:8766`，使用 `admin` 登录
- [ ] 首页统计显示公告总数、团队跟进、到期未完成等数据
- [ ] 搜索关键词/地区/公告类型/日期组合，结果、分页、导出正常
- [ ] 打开一条项目详情，查看正文/字段/线索跟进/原文链接（admin 权限）
- [ ] 导出原始记录：正常下载 CSV，不跳 ERROR 页

### B. 贵州采集监控（`#collection-ops`）
- [ ] 顶部显示调度线程运行中、贵州自动采集已启用、活跃告警、当前轮次
- [ ] 来源表显示 `direct-trade-52`、`direct-gov-52` 状态、最近成功/尝试、24h 成功率、新增数、限流次数、冷却剩余、周期/页数
- [ ] 点击“刷新”，数据更新且无 JS 错误
- [ ] 点击“立即采集贵州”：任务启动（若来源在冷却中会返回 409 提示，属预期）
- [ ] 点击“暂停自动采集/恢复自动采集”：状态切换正常，重新打开页面保持一致
- [ ] 告警/限流事件为空时显示空态；有数据时显示时间线
- [ ] （管理员）如来源处于冷却，可验证“清冷却”按钮及二次确认行为

### C. 中标分析（`#awards`）
- [ ] 查询关键词“消防设施维保”：显示 10 条公告、9 条条目、金额合计及供应商排行
- [ ] 点击公告标题打开官方浙江政府采购网原文
- [ ] 查询不存在的关键词（如“不存在的词”）：显示空状态
- [ ] 切换日期/采购人筛选：结果与统计同步变化
- [ ] 检查金额口径说明：费率/下浮率不进入金额合计

### D. 数据与成员 / 来源配置（`#settings`）
- [ ] 查看来源目录、来源模板与栏目规则、智能预警、账号与健康信息
- [ ] 管理员可编辑来源/栏目；检查页面是否提示“贵州主调度入口已激活”
- [ ] 查看最近采集记录（采集状态、消息）

### E. 稳定性/权限（可选）
- [ ] 打开浏览器开发者工具 Console，确认无红色错误
- [ ] 刷新/重启容器后，首页数据、贵州监控指标、告警状态仍保留
- [ ] 用新建 viewer/member 账号验证：不能看到“贵州采集监控”菜单，直接访问 API 返回 403
- [ ] 用 operator 账号验证：可查看采集监控，但无“立即采集/暂停/清冷却/确认告警”写按钮

## 6. 运维命令

```powershell
# 查看日志
docker logs bidmonitor-ai-build-runtime-browser-1 --tail 100

# 停止服务（保留数据卷）
docker compose -f docker/compose.yaml --profile run-browser down

# 重新启动（本地 HTTP：compose 默认 BIDMONITOR_COOKIE_SECURE=0，docker/.env 已含 proxy 覆盖；
# 公网 HTTPS 部署改为 $env:BIDMONITOR_COOKIE_SECURE="1" 并设置 HTTPS 入口）
docker compose -f docker/compose.yaml --profile run-browser up -d --build runtime-browser

# 查看贵州采集运维报告（在容器内）
docker exec bidmonitor-ai-build-runtime-browser-1 python -m apps.workbench.bidmonitor_workbench.manage collection-ops-report

# 每日清理（已声明 build，镜像缺失时会按 runtime 目标自动构建）
docker compose -f docker/compose.yaml --profile maintenance up -d --build maintenance
```

> 警告：不要执行 `docker compose ... down -v`；`-v` 会删除包含历史公告/账号的 `bidmonitor-runtime` 数据卷。
> 注意：`runtime` 与 `runtime-browser` 共用该卷且都会启动调度，同一时间只启动一个；Wave0/1 后重建镜像请使用上面的 `--build` 或先 `docker compose -f docker/compose.yaml --profile run-browser build runtime-browser`（`.dockerignore` 已排除 `work/`、`deliverables/`、`.git` 等）。

## 7. 当前已知事项

- 中国政府采购网对本机出口返回 403（Clash 路由正常，属站点反爬）；全国公共资源交易平台 TLS 重置；当前贵州主链路使用省公共资源交易平台和贵州政府采购网，不受此影响。
- 中标分析当前仅接入浙江政府采购网作为演示数据源，贵州中标历史适配待后续接入。
- 省平台 API 若触发 429 会自动冷却并保留主来源启用，可在“贵州采集监控”查看冷却与告警；不要连续快速点击“立即采集”。
