"""冻结点入口：把监测引擎打成可随安装包分发的独立可执行文件。

两种调用方式（与 sidecar 的 resolvePython 约定一致）：
    engine serve --port 8765      # 等价 run_workbench.py --no-browser --port 8765
    engine manage create-user --username X --role admin --password-file <path>

放在仓库 packaging/ 下（不进入 vendor/monitor），保证上游副本保持原样，
季度合并时不需要携带本地补丁。
"""
import sys
from pathlib import Path


def _ensure_apps_importable():
    """开发态直接运行时，把 vendor/monitor 加入 sys.path；冻结态由 PyInstaller 打包。"""
    if getattr(sys, "frozen", False):
        return
    monitor_root = Path(__file__).resolve().parents[2] / "vendor" / "monitor"
    if monitor_root.is_dir() and str(monitor_root) not in sys.path:
        sys.path.insert(0, str(monitor_root))


def serve(argv):
    sys.argv = [sys.argv[0], "--no-browser", *argv]
    from apps.workbench.bidmonitor_workbench.launcher import main
    main()


def manage(argv):
    sys.argv = [sys.argv[0], *argv]
    from apps.workbench.bidmonitor_workbench.manage import main
    main()


COMMANDS = {"serve": serve, "manage": manage}


def main():
    # 控制台默认编码在中文 Windows 上是 GBK，而宿主（Electron sidecar）按 UTF-8 解码日志。
    # 统一输出编码，避免错误信息在父进程里变成乱码。
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError):
            pass
    if len(sys.argv) < 2 or sys.argv[1] in {"-h", "--help", "help"}:
        print("用法: engine <serve|manage> [参数…]")
        print("  serve  --port <端口>        启动 HTTP 服务（默认不打开浏览器）")
        print("  manage <子命令> [参数…]     账号与备份管理（init-admin/create-user/reset-password/backup/…）")
        return 0
    command = sys.argv[1]
    handler = COMMANDS.get(command)
    if handler is None:
        print(f"未知命令: {command}（可用: {', '.join(COMMANDS)}）", file=sys.stderr)
        return 2
    _ensure_apps_importable()
    handler(sys.argv[2:])
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
