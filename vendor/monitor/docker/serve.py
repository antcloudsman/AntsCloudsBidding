"""容器内启动工作台服务。

apps/workbench/bidmonitor_workbench/launcher.py 把监听地址固定为 127.0.0.1，
容器内需要 0.0.0.0 才能从宿主机访问，因此这里复用同一个应用工厂，只改写监听地址。
业务逻辑与启动参数保持与 launcher 一致（loop=asyncio、http=h11、关闭 ws）。
"""
import os

import uvicorn

from apps.workbench.bidmonitor_workbench.api import create_app


def main():
    host = os.environ.get("BIDMONITOR_HOST", "0.0.0.0")
    port = int(os.environ.get("BIDMONITOR_PORT", "8765"))
    uvicorn.run(
        create_app(),
        host=host,
        port=port,
        loop="asyncio",
        http="h11",
        ws="none",
        log_level=os.environ.get("BIDMONITOR_LOG_LEVEL", "info"),
    )


if __name__ == "__main__":
    main()
