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
# tools：deps + git（单测需要 git init/ls-files 构造临时发布仓库）
#   注意：.git 已从 Docker 构建上下文排除（.dockerignore），release 阶段不读取
#   仓库历史；build_release.py 自动回退到扩展名/目录白名单（上下文已被过滤）。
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

# ============================================================================
# runtime-browser：runtime + 无头 Chromium，供需要浏览器渲染的栏目使用
#   启用后把来源/栏目规则里的“浏览器渲染”设为“列表为空时渲染”或“每页都渲染”
#   Python 依赖来自 deploy/browser-requirements.lock（selenium==4.55.0 及全部传递
#   依赖，逐项 sha256 + --require-hashes）。
#   apt 的 chromium/chromium-driver 硬 pin：源切到 snapshot.debian.org 的固定时间点
#   （DEBIAN_SNAPSHOT），并按精确版本号安装（CHROMIUM_VERSION）；传递依赖同样来自
#   该不可变快照，不再随 bookworm/security 仓库更新漂移。
#   升级方式：同时改 DEBIAN_SNAPSHOT 与 CHROMIUM_VERSION（先用该快照的
#   apt-cache policy chromium chromium-driver 核对候选版本），重新构建并跑
#   tests/test_chromium_pin.py 与 docs/WAVE03-APT-PIN-2026-12-26.md 里的 smoke。
#   2026-12-26 经宿主 Clash 代理实测记录见 docs/WAVE03-APT-PIN-2026-12-26.md。
# ============================================================================
ARG DEBIAN_SNAPSHOT=20261226T000000Z
ARG CHROMIUM_VERSION=156.0.8078.159-1~deb12u1

FROM runtime AS runtime-browser
ARG DEBIAN_SNAPSHOT
ARG CHROMIUM_VERSION
RUN set -eu; \
    printf '%s\n' \
        'Types: deb' \
        "URIs: https://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT}" \
        'Suites: bookworm bookworm-updates' \
        'Components: main' \
        'Signed-By: /usr/share/keyrings/debian-archive-keyring.gpg' \
        '' \
        'Types: deb' \
        "URIs: https://snapshot.debian.org/archive/debian-security/${DEBIAN_SNAPSHOT}" \
        'Suites: bookworm-security' \
        'Components: main' \
        'Signed-By: /usr/share/keyrings/debian-archive-keyring.gpg' \
        > /etc/apt/sources.list.d/debian.sources; \
    apt-get -o Acquire::Check-Valid-Until=false update; \
    apt-cache policy chromium chromium-driver; \
    apt-get install -y --no-install-recommends \
        "chromium=${CHROMIUM_VERSION}" "chromium-driver=${CHROMIUM_VERSION}"; \
    rm -rf /var/lib/apt/lists/*; \
    cver="$(dpkg-query -W chromium | cut -f2)"; \
    dver="$(dpkg-query -W chromium-driver | cut -f2)"; \
    test "$cver" = "${CHROMIUM_VERSION}"; \
    test "$dver" = "${CHROMIUM_VERSION}"; \
    echo "apt pinned: chromium=${cver} chromium-driver=${dver}"; \
    chromium --version; \
    chromedriver --version; \
    pip install --require-hashes --only-binary=:all: -r deploy/browser-requirements.lock; \
    pip check; \
    python -c "import selenium; assert selenium.__version__ == '4.55.0', selenium.__version__; print('selenium', selenium.__version__)"
ENV BIDMONITOR_CHROME_BIN=/usr/bin/chromium \
    BIDMONITOR_CHROME_NO_SANDBOX=1
