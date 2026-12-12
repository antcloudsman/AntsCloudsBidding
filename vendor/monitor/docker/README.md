# BidMonitor-AI 容器化环境（依赖安装 / 编译 / 打包）

本目录提供**不修改仓库业务代码**的 Docker 构建环境，依赖来源与 CI（`.github/workflows/workbench.yml`）完全一致。

## 组成

| 文件 | 作用 |
| --- | --- |
| `Dockerfile` | 多阶段：`deps` / `deps-test` / `deps-desktop` / `test` / `release` / `runtime` |
| `compose.yaml` | 编排上述镜像与产物导出、运行时冒烟 |
| `build.ps1` | 一条命令跑完依赖安装 → 单测 → 编译打包 → 产物导出 → 冒烟 |
| `serve.py` | 容器内启动入口（`launcher.py` 固定监听 127.0.0.1，这里允许 `0.0.0.0`） |

## 环境

- 基础镜像 `python:3.12-slim-bookworm`（CI 用 Python 3.12，锁文件也按 3.12 编译）
- 依赖：`deploy/requirements.lock`（`--require-hashes`，26 个包全部哈希校验）
- 测试依赖：`deploy/test-requirements.lock`（额外 `json5`）
- 前端语法检查借用 `node:22-bookworm` 里的 `node` 可执行文件
- `git` 装在 `tools` 阶段：`build_release.py` 用 `git ls-files` 决定入包文件，`tests/test_workbench_release.py` 也要用它

## 用法

```powershell
# 全流程（推荐）
powershell -ExecutionPolicy Bypass -File docker/build.ps1

# 分步
docker compose -f docker/compose.yaml build deps                          # 装依赖
docker compose -f docker/compose.yaml --profile verify build test         # 单测 + node --check
docker compose -f docker/compose.yaml --profile build build release       # 编译 + 打包
docker compose -f docker/compose.yaml --profile build run --rm artifact   # dist/ 导出到宿主
docker compose -f docker/compose.yaml --profile run up -d runtime         # 起服务
```

日志写在 `docker/.build-logs/`（已被 `.dockerignore` 与 `.gitignore` 忽略）。

## 「编译」的含义

Python 无独立编译步骤，本环境用两步等价的构建动作：

1. `python scripts/build_release.py --destination dist` — 生成 `BidMonitor-Enterprise-<版本>.tar.gz` 与 `.sha256`，并用 `scripts/ops/verify_release.py` 逐个文件校验清单与哈希。
2. `python -m compileall` — 全部 196 个 `.py` 编译成 `.pyc`，语法层面证明源码可编译。

`tests/test_workbench_release.py` 另会断言发布包可复现（两次打包字节一致）且不含 `runtime/`、`*.db`、`*.log`、`*.pyc`。

## 已知限制

- `python:3.12-slim` 没有 `tkinter` → 桌面版 GUI 不能在容器内运行；只装了根 `requirements.txt` 的非 GUI 依赖，桌面版仍需宿主机 Python 3.10+。
- `runtime` 镜像用 `serve.py` 而非 `run_workbench.py`：后者把监听地址写死为 `127.0.0.1`，容器外访问不到。
- `runtime/` 数据目录用命名卷 `bidmonitor-runtime` 持久化，首次使用需按 README 初始化管理员。
