# BidMonitor-AI 容器化构建环境
# 与 .github/workflows/workbench.yml 保持同一套依赖来源：
#   运行/交付依赖 deploy/requirements.lock（全部带 --hash 校验）
#   测试依赖     deploy/test-requirements.lock
#   发布产物     python scripts/build_release.py --destination dist
#   单测         python -m unittest discover -s tests -q
ARG PYTHON_IMAGE=python:3.12-slim-bookworm
ARG NODE_IMAGE=node:22-bookworm

# 只借用 node 可执行文件（与 python 基础镜像同为 bookworm）
FROM ${NODE_IMAGE} AS node

# ============================================================================
# base：统一虚拟环境与环境变量
# ============================================================================
FROM ${PYTHON_IMAGE} AS python-base
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_ROOT_USER_ACTION=ignore \
    VIRTUAL_ENV=/opt/venv \
    PATH=/opt/venv/bin:$PATH
RUN python -m venv /opt/venv
WORKDIR /src

# ============================================================================
# deps：生产/交付依赖（锁文件 + hash 校验）
#   注意：copy 顺序在源码之前，改动源码不会让依赖层失效
# ============================================================================
FROM python-base AS deps
COPY deploy/requirements.in deploy/requirements.lock /src/deploy/
RUN pip install --require-hashes -r deploy/requirements.lock

# ============================================================================
# tools：deps + git（打包与单测需要 git ls-files）
# ============================================================================
FROM deps AS tools
RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# ============================================================================
# deps-test：追加测试依赖（含 json5）
# ============================================================================
FROM tools AS deps-test
COPY deploy/test-requirements.in deploy/test-requirements.lock /src/deploy/
RUN pip install --require-hashes -r deploy/test-requirements.lock

# ============================================================================
# deps-desktop：桌面版依赖（根 requirements.txt）
#   headless 镜像内没有 tkinter，仅安装非 GUI 依赖，桌面 GUI 需在宿主机运行
# ============================================================================
FROM deps AS deps-desktop
COPY requirements.txt /src/requirements.txt
RUN pip install -r requirements.txt

# ============================================================================
# test：单元测试 + 前端静态语法检查
# ============================================================================
FROM deps-test AS test
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY . /src
RUN python -m unittest discover -s tests -q
RUN node --check apps/workbench/bidmonitor_workbench/web/assets/app.js

# ============================================================================
# release：字节码编译 + 发布包打包（默认目标）
# ============================================================================
FROM tools AS release
COPY . /src
# 1) 先打包发布产物（与 CI 一致：git ls-files 决定入包文件）
RUN set -eu; \
    python scripts/build_release.py --destination dist; \
    cd dist; \
    sha256sum --check --strict ./*.sha256; \
    ls -l; \
    mkdir -p /tmp/unpacked; \
    tar -xzf ./BidMonitor-Enterprise-*.tar.gz -C /tmp/unpacked; \
    cd /src; \
    python scripts/ops/verify_release.py /tmp/unpacked/BidMonitor-Enterprise-*
# 2) 字节码编译（compileall），验证全部 Python 源码可编译
RUN set -eu; \
    python -m compileall -q -f \
        -x '(^|/)(\.git|dist|runtime|\.venv|node_modules)(/|$)' \
        apps server scripts deploy tests run.py run_workbench.py run_original.py; \
    echo "compileall OK"; \
    find apps server scripts deploy tests -name '*.pyc' | wc -l

# ============================================================================
# runtime：可直接启动工作台服务的最小镜像
# ============================================================================
FROM deps AS runtime
COPY . /src
ENV BIDMONITOR_HOST=0.0.0.0 \
    BIDMONITOR_PORT=8765 \
    PYTHONPATH=/src
EXPOSE 8765
CMD ["python", "docker/serve.py"]
