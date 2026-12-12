"""构建内置监测引擎（PyInstaller --onedir）。

用法（任意 cwd）：
    python packaging/monitor-engine/build.py

产物：
    packaging/monitor-engine/out/engine/engine.exe   <- 目录形态，随 extraResources 分发

选型理由（详见 docs/INTEGRATION_PLAN.md §8.2）：
- --onedir 而非 --onefile：onefile 每次启动解压约 1-2s，而引擎是长驻子进程；且 onefile
  在杀软下误报率更高。
- 数据文件按包内相对路径 add-data，冻结后 `Path(__file__).with_name(...)` 仍能命中
  （extra_sources.json / priority_channels.json / prefectures.json / web 静态资源）。
- uvicorn 与 starlette 存在字符串动态导入，必须 collect-submodules，否则冻结后启动即报
  "Could not import module"。
"""
import os
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
MONITOR = REPO / "vendor" / "monitor"
PACKAGE = "apps/workbench/bidmonitor_workbench"
OUT = HERE / "out"
WORK = HERE / "build"
SEP = ";" if os.name == "nt" else ":"

DATA_FILES = [
    # PyInstaller 6.x 的 --add-data 目标一律按「目录」处理：单个文件必须指到父目录，
    # 否则会多套一层同名目录（表现为 read_text 报 PermissionError/IsADirectoryError）。
    # 目录型数据则指向自身。
    (f"{PACKAGE}/collectors/extra_sources.json", f"{PACKAGE}/collectors"),
    (f"{PACKAGE}/collectors/priority_channels.json", f"{PACKAGE}/collectors"),
    (f"{PACKAGE}/storage/prefectures.json", f"{PACKAGE}/storage"),
    (f"{PACKAGE}/web", f"{PACKAGE}/web"),
]


def build():
    if not (MONITOR / "run_workbench.py").is_file():
        raise SystemExit(f"未找到监测引擎源码：{MONITOR}")
    for source, _dest in DATA_FILES:
        if not (MONITOR / source).exists():
            raise SystemExit(f"缺少数据文件：{MONITOR / source}")

    args = [
        sys.executable, "-m", "PyInstaller",
        "--noconfirm", "--clean",
        "--onedir",
        "--name", "engine",
        "--console",
        "--distpath", str(OUT),
        "--workpath", str(WORK),
        "--specpath", str(WORK),
        "--paths", str(MONITOR),
        # 采集器与存储存在动态导入，静态分析覆盖不到。
        "--collect-submodules", "apps",
        "--collect-submodules", "uvicorn",
        "--collect-submodules", "starlette",
        "--collect-submodules", "anyio",
        "--hidden-import", "uvicorn.protocols.http.h11_impl",
        "--hidden-import", "uvicorn.loops.asyncio",
        "--hidden-import", "uvicorn.lifespan.on",
    ]
    for source, dest in DATA_FILES:
        args += ["--add-data", f"{MONITOR / source}{SEP}{dest}"]
    args.append(str(HERE / "engine_entry.py"))

    print("运行:", " ".join(args[:6]), "...")
    result = subprocess.run(args, cwd=str(HERE))
    if result.returncode != 0:
        raise SystemExit(f"PyInstaller 失败：exit {result.returncode}")

    engine_dir = OUT / "engine"
    exe = engine_dir / ("engine.exe" if os.name == "nt" else "engine")
    if not exe.is_file():
        raise SystemExit(f"未生成可执行文件：{exe}")
    size = sum(item.stat().st_size for item in engine_dir.rglob("*") if item.is_file())
    print(f"\n产物：{exe}")
    print(f"目录体积：{size / 1024 / 1024:.1f} MB")
    return exe


def main():
    if shutil.which("git") is None:
        print("提示：未找到 git，不影响构建。")
    build()


if __name__ == "__main__":
    main()
