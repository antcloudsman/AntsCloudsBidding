# BidMonitor-AI 容器化环境（依赖安装 / 编译 / 打包 / 运行）

本目录提供**不修改仓库业务代码**的 Docker 构建环境，依赖来源与 CI（`.github/workflows/workbench.yml`）一致。

## 组成

| 文件 | 作用 |
| --- | --- |
| `Dockerfile` | 多阶段：`deps` / `deps-test` / `deps-desktop` / `test` / `release` / `runtime` / `runtime-browser` |
| `compose.yaml` | 编排上述镜像与产物导出、运行时冒烟、维护清理 |
| `.env.example` | `docker/.env` 模板（本机代理/Cookie 覆盖项，无任何口令） |
| `build.ps1` | 一条命令跑完依赖安装 → 单测 → 编译打包 → 产物导出 → 冒烟 |
| `serve.py` | 容器内启动入口（`launcher.py` 固定监听 127.0.0.1，这里允许 `0.0.0.0`） |

## 环境与构建上下文

- 基础镜像 `python:3.12-slim-bookworm`（CI 用 Python 3.12，锁文件也按 3.12 编译）。
- 依赖：`deploy/requirements.lock`（`--require-hashes`，26 个包全部哈希校验）。
- 测试依赖：`deploy/test-requirements.lock`（额外 `json5`）。
- 浏览器渲染额外依赖：`deploy/browser-requirements.lock`（**selenium==4.55.0** 及全部传递依赖共 17 项，逐项 sha256，`pip install --require-hashes --only-binary=:all:`；安装后 `pip check` 并断言版本）。apt 的 `chromium`/`chromium-driver` 已硬 pin：默认构建参数 `DEBIAN_SNAPSHOT=20261226T000000Z`、`CHROMIUM_VERSION=156.0.8078.159-1~deb12u1`，使用 `snapshot.debian.org` 固定时间点并按精确版本安装、构建期断言实际版本；详见 `docs/WAVE03-APT-PIN-2026-12-26.md`。
- 前端语法检查借用 `node:22-bookworm` 里的 `node` 可执行文件。
- `git` 装在 `tools` 阶段：`tests/test_workbench_release.py` 需要 `git init/add` 构造临时发布仓库。
- **`.git` 不进 Docker 构建上下文**（见根目录 `.dockerignore`）。`build_release.py` 在检测不到 `.git` 时回退到扩展名/目录白名单（上下文已由 `.dockerignore` 过滤），必需文件缺失仍会触发发布门禁；在开发机/CI 的 git 检出上仍由 `git ls-files --cached` 决定入包文件。
- `.dockerignore` 同时排除 `work/`、`deliverables/`、`research/`、`packaging/.logs/`、`runtime/`、`*.pw`、`*.db`、`*.db-wal`、`*.db-shm`、`*.log`、`.venv/`、`dist/`、`docker/.env`、`docker/.build-logs/` 等敏感或大体积目录（保留 `packaging/BidMonitorDesktop.spec` 供容器测试/桌面打包使用）。

## 用法

```powershell
# 全流程（推荐）
powershell -ExecutionPolicy Bypass -File docker/build.ps1

# 分步
docker compose -f docker/compose.yaml build deps                          # 装依赖
docker compose -f docker/compose.yaml --profile verify run --rm test      # 单测 + node --check
docker compose -f docker/compose.yaml --profile build build release       # 字节码编译 + 打包
docker compose -f docker/compose.yaml --profile build run --rm artifact   # dist/ 导出到宿主（需先 build）
docker compose -f docker/compose.yaml --profile run up -d --build runtime         # 起服务（无浏览器）
docker compose -f docker/compose.yaml --profile run-browser up -d --build runtime-browser  # 含无头 Chromium
docker compose -f docker/compose.yaml --profile maintenance up -d --build maintenance    # 每日清理（保留 30/90 天）
```

`artifact` 与 `maintenance` 现在也声明了 `build:`（分别复用 `release` / `runtime` 目标），干净环境缺失镜像时可自动构建；`artifact` 只是复制镜像内 `/src/dist`，**要打包最新源码仍须先执行 `build release`**。
`runtime` 与 `runtime-browser` 共用数据卷 `bidmonitor-runtime` 且都会启动采集调度，**同一时间只能启动其中一个**（否则双调度、SQLite 锁竞争）。

## 出口代理与 Cookie（本地 vs 公网）

- compose 默认 `BIDMONITOR_EGRESS_MODE=direct`、`BIDMONITOR_EGRESS_PROXY=`（空），不绑定个人代理，换机/CI 可移植。
- 本机需要经宿主 Clash Verge（`host.docker.internal:7897`）出网时，在 **`docker/.env`**（已被根 `.gitignore` 的 `.env` 规则忽略，也被 `.dockerignore` 排除）写：
  ```dotenv
  BIDMONITOR_EGRESS_MODE=proxy
  BIDMONITOR_EGRESS_PROXY=http://host.docker.internal:7897
  BIDMONITOR_COOKIE_SECURE=0
  ```
  也可用启动时环境变量覆盖。`docker/.env.example` 是无口令模板。运行 `docker compose -f docker/compose.yaml config` 可核对最终插值。
- `runtime` / `runtime-browser` 已声明 `extra_hosts: host.docker.internal:host-gateway`，Linux Docker Engine 也能解析该主机名。
- **Cookie Secure**：本地 compose 暴露明文 HTTP，默认 `BIDMONITOR_COOKIE_SECURE=0`；**公网 HTTPS 反代部署必须设 `BIDMONITOR_COOKIE_SECURE=1`**（`deploy/workbench.env.example` 保持 1）。代码级默认仍为 1（`api.py`），仅 compose 本地默认改为 0。

## 验收（2.3.1）

容器内验收报告见 [`docs/ACCEPTANCE-CRAWLER-2.3.1.md`](../docs/ACCEPTANCE-CRAWLER-2.3.1.md)，本机人工体验与快照见 [`docs/MANUAL-TEST-2026-12-25.md`](../docs/MANUAL-TEST-2026-12-25.md)，Wave0/1 整改与待补证据见 [`docs/WAVE01-2026-12-25.md`](../docs/WAVE01-2026-12-25.md)。
两个冒烟脚本都可对运行中的容器执行：

```powershell
.venv/Scripts/python.exe scripts/ops/container_smoke.py --base http://127.0.0.1:8765 \
  --password-file <password-file> [--render-check]
.venv/Scripts/python.exe scripts/ops/channel_ui_smoke.py --base http://127.0.0.1:8765 \
  --password-file <password-file> --output <evidence.json>
```

`--render-check` 只在 `runtime-browser` 镜像上使用；普通 `runtime` 镜像没有浏览器，需要渲染的栏目会返回 `needs_render`。

日志写在 `docker/.build-logs/`（已被 `.dockerignore` 与 `.gitignore` 忽略）。

## 「编译」的含义

Python 无独立编译步骤，本环境用两步等价的构建动作：

1. `python scripts/build_release.py --destination dist` — 生成 `BidMonitor-Enterprise-<版本>.tar.gz` 与 `.sha256`，并用 `scripts/ops/verify_release.py` 逐个文件校验清单与哈希。发布门禁 `REQUIRED_RUNTIME_FILES` 已包含 `tests/test_release_inventory.py` 校验的全部工作台包文件（含 `awards.py`、`collection_ops.py`、`collectors/egress.py`、`web/assets/awards.js`、`web/assets/collection-ops.js` 与 `deploy/browser-requirements.lock`）。
2. `python -m compileall` — 全部 Python 源码编译成 `.pyc`（2026-12-25 复核：`apps/server/scripts/deploy/tests` 236 个 + 根入口 3 个 = 239 个 `.py`，随代码增长；旧文档写的 196 已过时），语法层面证明源码可编译。

`tests/test_workbench_release.py` 断言发布包可复现（两次打包字节一致）且不含 `runtime/`、`*.db`、`*.log`、`*.pyc`，并覆盖 Docker 无 `.git` 上下文的回退路径；`tests/test_release_inventory.py` 断言包内文件/真实导入/HTML 资源引用与必需清单一致、git 检出下必需文件均已跟踪，以及 `.dockerignore`/compose/浏览器锁的关键约束。

## 已知限制

- `python:3.12-slim` 没有 `tkinter` → 桌面版 GUI 不能在容器内运行；只装了根 `requirements.txt` 的非 GUI 依赖，桌面版仍需宿主机 Python 3.10+。
- `runtime` 镜像用 `serve.py` 而非 `run_workbench.py`：后者把监听地址写死为 `127.0.0.1`，容器外访问不到。
- `runtime/` 数据目录用命名卷 `bidmonitor-runtime` 持久化，首次使用需按 README 初始化管理员。
- `runtime` 镜像**不含浏览器**：需要“浏览器渲染”的栏目请用 `runtime-browser`（额外装 Debian Chromium/Chromedriver 与锁定 selenium，约 +400 MB）。容器内以 root 运行，镜像已设 `BIDMONITOR_CHROME_NO_SANDBOX=1` 给 Chrome 加 `--no-sandbox`；宿主部署不需要该变量。
- `runtime-browser` 的 Chromium/ChromeDriver 及 apt 依赖由 `snapshot.debian.org` 固定快照与精确版本硬 pin（2026-12-26 实测 Chromium/ChromeDriver `156.0.8078.159`、selenium `4.55.0`，Selenium 容器 smoke 通过）；升级时同时修改 `DEBIAN_SNAPSHOT` 与 `CHROMIUM_VERSION` 并重跑 `tests/test_chromium_pin.py` 与 `docs/WAVE03-APT-PIN-2026-12-26.md` 中的 smoke。基础镜像 tag（python/node）尚未固定 digest，逐字节复现仍需后续固定基础镜像 digest；本地构建需经宿主 Clash 代理访问 snapshot/pypi（见文档复现命令）。
- 纯 HTTP 调试需 `BIDMONITOR_COOKIE_SECURE=0`（compose 本地默认已是 0；手工 `docker run` 没有该默认值，代码默认 1），否则会话 Cookie 带 `Secure`，HTTP 登录后不携带。
- 浏览器伪装可用 `BIDMONITOR_STEALTH=0` 全局关闭（改用诚实 UA、不隐藏自动化标记，审计原因带 `_no_stealth`）。默认开启。
- 附件目录在业务库同级的 `attachments/`；清理命令：`python -m apps.workbench.bidmonitor_workbench.manage attachments-clean --older-than 30 --dry-run`。
