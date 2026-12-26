"""冻结包（PyInstaller）专用入口。

仓库自带的 run_original.py 会用 importlib 按**文件路径**加载 apps/__init__.py；
冻结后源码都在 PYZ 归档里、磁盘上没有 .py 文件，那条路径必然 FileNotFoundError
（实测：FileNotFoundError: .../_internal/apps/__init__.py）。
所以打包时改用本入口，直接走标准 import。
"""
from apps.desktop.bidmonitor_desktop.launcher import main

if __name__ == "__main__":
    main()
