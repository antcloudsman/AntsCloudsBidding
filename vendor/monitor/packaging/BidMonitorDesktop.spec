# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller 打包定义：BidMonitor 桌面版（onedir 免安装包）。

入口 run_original.py 用 importlib 动态加载 apps 包，静态分析跟不到依赖，
因此这里把 apps/desktop 下的全部模块显式列成 hiddenimports。
私有数据（user_config.json / data / runtime / 日志）一律不打入包体：
apps/desktop/bidmonitor_desktop/paths.py 在 frozen 模式下把运行目录定位到 exe 同级。
"""
from pathlib import Path

ROOT = Path(SPECPATH).resolve().parent
BUILD = Path(SPECPATH) / "build"


def collect_modules(package_dir):
    names = []
    for path in sorted(package_dir.rglob("*.py")):
        parts = list(path.relative_to(ROOT).with_suffix("").parts)
        if parts[-1] == "__init__":
            parts.pop()
        if parts[-1] == "__main__":
            continue
        names.append(".".join(parts))
    return names


hidden = ["apps"] + collect_modules(ROOT / "apps" / "desktop")

icon = BUILD / "icon.ico"
if not icon.is_file():
    icon = None

# Bundle the desktop help document as a read-only resource. Private data
# (user_config.json / data / runtime / logs) is intentionally never bundled.
help_doc = ROOT / "README.md"
datas = [(str(help_doc), ".")] if help_doc.is_file() else []

a = Analysis(
    [str(ROOT / "packaging" / "entry_desktop.py")],
    pathex=[str(ROOT)],
    binaries=[],
    datas=datas,
    hiddenimports=hidden,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[
        "pytest",
        "_pytest",
        "apps.workbench",
        "apps.legacy_web",
        "server",
        "tkinter.test",
        "unittest.test",
    ],
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="BidMonitor",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=False,
    disable_windowed_traceback=False,
    icon=str(icon) if icon else None,
    version=str(BUILD / "version_info.txt") if (BUILD / "version_info.txt").is_file() else None,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=False,
    name="BidMonitor",
)
