# 抓取模块可配置化 · 容器内验收报告（2.3.1）

> 验收方式：全部在**本机 Docker** 内执行，宿主机只负责调用 `docker compose` 与读取证据文件，避免宿主 Python 环境、依赖版本和文件锁影响结论。
> 对应方案：[CRAWLER-DEV-PLAN.md](CRAWLER-DEV-PLAN.md)（19.1–19.8 记录了各轮实施）；设计依据：[CRAWLER-DESIGN.md](CRAWLER-DESIGN.md)。

## 0. 环境

| 项 | 实际值 |
| --- | --- |
| Docker | 29.9.3 |
| Docker Compose | v5.7.0 |
| 运行镜像 | `bidmonitor-ai:runtime`（`python:3.12-slim-bookworm` + `deploy/requirements.lock`，hash 校验） |
| 浏览器镜像 | `bidmonitor-ai:runtime-browser`（runtime + Debian Chromium/Chromedriver + `selenium>=4.15,<5`） |
| 测试镜像 | `bidmonitor-ai:test`（`deploy/test-requirements.lock` + Node 22 做 JS 语法检查） |
| 构建镜像 | `bidmonitor-ai:release`（打包 + 校验 + `compileall`） |
| 代码版本 | 工作区（2.3.1 线上基线 + 本轮抓取模块改造） |

## 1. 验收项与结果

| # | 验收项 | 命令 | 结果 | 证据 |
| --- | --- | --- | --- | --- |
| 1 | 单测 + 集成测试 + 前端语法 | `docker compose -f docker/compose.yaml run --rm --build test` | **286 tests OK**（含 3 个 subtest），`node --check app.js` 通过 | 构建日志 `docker/.build-logs` |
| 2 | 发布包构建与校验 | `docker compose -f docker/compose.yaml --profile build build release` | `BidMonitor-Enterprise-2.3.1.tar.gz` 554,193 B；`sha256sum --check` OK；`verify_release.py` 通过；`compileall` 211 个 `.pyc` | 同上 |
| 3 | 产物导出 | `--profile build run --rm artifact` | 宿主 `dist/` 出现 tar.gz + `.sha256`，字节数一致 | `dist/` |
| 4 | 运行时冒烟（无浏览器镜像） | `container_smoke.py --base http://127.0.0.1:18790` | 全部通过：健康、登录、模板 20、建来源（customer）、建栏目草稿、未试采禁止发布 400、回填 200、导出 200、检索 200、登出 200 | [container-2.3.1.json](acceptance-evidence/container-2.3.1.json) |
| 5 | 运行时冒烟（含 Chromium） | `container_smoke.py --base http://127.0.0.1:18791 --render-check` | 同上，且 `render_probe.rendered = true`（容器内真实渲染 `example.com`，2,358 B） | [container-browser-2.3.1.json](acceptance-evidence/container-browser-2.3.1.json) |
| 6 | 浏览器 UI 验收（Playwright，对容器） | `channel_ui_smoke.py --base ... --password-file ...` | 设置页可见；模板 20；UI 新建来源成功；栏目保存为草稿；`render=auto` 落库；详情弹窗含附件区；**0 个 JavaScript 错误** | [container-ui-2.3.1.json](acceptance-evidence/container-ui-2.3.1.json)、[container-ui-browser-2.3.1.json](acceptance-evidence/container-ui-browser-2.3.1.json) |

### 1.1 冒烟覆盖的业务链路

- 身份：登录 → `/api/auth/me` 返回 `role=admin`、`source_config_access=true` → 登出；
- 来源：`POST /api/sources` 创建 `origin=customer` 来源；
- 栏目：`POST /api/sources/{id}/channels` 建草稿，规则含 `render=auto`、`schedule.interval_minutes=15`；
- 发布门：未试采直接 `publish` 返回 **400**（“请先试采”）；
- 详情：`POST /api/detail/backfill` 200；UI 打开公告详情，附件容器存在；
- 检索/导出：`/api/projects`、`/api/export` 200，CSV 表头为 `标题,原始URL,公告发布时间`。

## 2. 容器验收发现的真实缺陷（宿主机未暴露）

Docker 环境把此前在 Windows 宿主机上“看起来只是环境问题”的部分变成了确定的代码问题：

1. **`source['channel']` 名称冲突（严重）**
   工作台来源字典里的 `channel` 一直表示采集通道标签（`网站直采` / `省站直采`）。本改造一度把栏目规则对象也挂在同名键上，导致：① 省站直采筛选失效；② 栏目健康写入拿到字符串而抛 `TypeError`（被 `try/except` 吞掉，只留日志）；③ 所有来源都被误判为“有栏目”。
   修复：规则对象改用独立键 `rule_channel`，并新增回归用例 `test_collection_label_is_never_mistaken_for_a_rule_channel`。容器内 286 项测试全绿。
2. **旧断言与新行为冲突**
   `tests/test_workbench_discovery.py` 仍断言详情接口返回 410。详情抓取已在本期恢复，改为断言 200 且 `queued=True`。
3. **Windows 宿主机那 20 项失败与本改造无关**
   同一份代码在容器内全部通过（告警、客户预览/核款、备份恢复、发布打包）。此前诊断“Windows 文件占用与路径行为”成立，验收以容器结果为准。

## 3. 已知限制与未验证项（如实）

| 项 | 状态 | 说明 |
| --- | --- | --- |
| 11 个点击式站点的真实解析 | **已做真实环境点检（2026-12-14）** | 见 [CLICK-THROUGH-CHECKLIST.md](CLICK-THROUGH-CHECKLIST.md)：9 通过、2 需登录、0 失败。点检同时修掉 4 个真实缺陷（选择器漂移、渲染等待不足、共享会话污染、中国建材新版列表结构）。 |
| 真实招标网站采集 | 未执行 | 验收不访问外部业务站点；来源覆盖能力以目录（3,137 条）与 20 个已核验模板为准。 |
| 无浏览器 runtime 镜像 | 预期限制 | `bidmonitor-ai:runtime` 不含 Chromium；需要渲染的栏目会得到 `needs_render`。改用 `runtime-browser`（`--profile run-browser`）。 |
| 容器内 Chromium | 已验证 | 需 `--no-sandbox`（镜像已设 `BIDMONITOR_CHROME_NO_SANDBOX=1`）；渲染 `example.com` 成功。 |
| 桌面版 GUI | 不在容器内 | 镜像无 tkinter；桌面版仅保留历史查询与配置导出，已停止采集。 |
| 多租户 | 本期不做 | 单实例单库、独立部署，符合已确认范围。 |

## 4. 复跑命令（宿主机，仅调用 Docker）

```powershell
# 1) 单测 + 前端语法
docker compose -f docker/compose.yaml run --rm --build test

# 2) 构建并校验发布包
docker compose -f docker/compose.yaml --profile build build release
docker compose -f docker/compose.yaml --profile build run --rm artifact

# 3) 起服务（无浏览器）与含浏览器的版本
docker compose -f docker/compose.yaml --profile run up -d runtime
docker compose -f docker/compose.yaml --profile run-browser up -d runtime-browser

# 4) 初始化管理员（容器内执行，密码文件不入库）
docker exec <container> sh -c "printf '<password>' > /tmp/pw && \
  python -m apps.workbench.bidmonitor_workbench.manage init-admin --username admin --password-file /tmp/pw"

# 5) HTTP 冒烟（含渲染探测时加 --render-check）
.venv/Scripts/python.exe scripts/ops/container_smoke.py --base http://127.0.0.1:8765 \
  --password-file <password-file> --render-check

# 6) 浏览器 UI 验收（需宿主机 Playwright + Chromium）
.venv/Scripts/python.exe scripts/ops/channel_ui_smoke.py --base http://127.0.0.1:8765 \
  --password-file <password-file> --output <evidence.json>
```

## 5. 结论

- 本期五项决策（工作台唯一采集后端、规则自助、模板化、保留伪装/UA、详情与附件）在容器内均可运行；**286 项自动化测试通过**，发布包可构建、可校验、可导出。
- 容器验收额外抓到并修复了一个严重命名冲突；Windows 宿主机的失败项已确认与代码无关。
- 11 个点击式站点已完成真实网络点检（[CLICK-THROUGH-CHECKLIST.md](CLICK-THROUGH-CHECKLIST.md)）：9 通过、2 因登录墙停用、0 失败；点检过程修复了选择器漂移、渲染等待不足、共享会话污染与中国建材新版列表结构四个真实缺陷。
