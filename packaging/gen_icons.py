"""从项目根目录 images/logo.png 生成应用图标全套资源。

用法：
    python packaging/gen_icons.py            # 生成到 client/assets 与 docs/assets/brand

产物：
    client/assets/icon_{16,24,32,48,64,128,256}.png   # 侧边栏与 favicon 使用
    client/assets/icon.ico                            # Windows 可执行文件/安装包图标（多尺寸）
    docs/assets/brand/icon-1024.png                   # 品牌文档用
仅依赖 Pillow，可重复运行；源图不修改。
"""
import io
import os
import struct
from pathlib import Path

from PIL import Image

REPO = Path(__file__).resolve().parents[1]
SOURCE = REPO / "images" / "logo.png"
CLIENT_ASSETS = REPO / "client" / "assets"
DOC_ASSETS = REPO / "docs" / "assets" / "brand"

PNG_SIZES = [16, 24, 32, 48, 64, 128, 256]
ICO_SIZES = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]
# ICNS 允许直接嵌入 PNG；类型码对应固定像素尺寸。
ICNS_ENTRIES = [
    (b"icp4", 16),
    (b"icp5", 32),
    (b"icp6", 64),
    (b"ic07", 128),
    (b"ic08", 256),
    (b"ic09", 512),
    (b"ic10", 1024),
]


def build_icns(source: Image.Image) -> bytes:
    """手工拼装 ICNS 容器（无需 macOS 工具链）。"""
    chunks = bytearray()
    for type_code, size in ICNS_ENTRIES:
        buffer = io.BytesIO()
        source.resize((size, size), Image.LANCZOS).save(buffer, "PNG")
        payload = buffer.getvalue()
        chunks += type_code + struct.pack(">I", len(payload) + 8) + payload
    total = len(chunks) + 8
    return b"icns" + struct.pack(">I", total) + bytes(chunks)


def load_square() -> Image.Image:
    if not SOURCE.is_file():
        raise SystemExit(f"未找到正式 LOGO：{SOURCE}")
    image = Image.open(SOURCE)
    if image.mode not in ("RGBA", "LA"):
        image = image.convert("RGBA")
    width, height = image.size
    if width != height:
        side = min(width, height)
        left = (width - side) // 2
        top = (height - side) // 2
        image = image.crop((left, top, left + side, top + side))
        print(f"源图非正方形，已居中裁切为 {side}×{side}")
    return image


def main():
    source = load_square()
    CLIENT_ASSETS.mkdir(parents=True, exist_ok=True)
    DOC_ASSETS.mkdir(parents=True, exist_ok=True)

    for size in PNG_SIZES:
        target = CLIENT_ASSETS / f"icon_{size}.png"
        source.resize((size, size), Image.LANCZOS).save(target, "PNG")
        print(f"写出 {target.relative_to(REPO)}  ({size}×{size})")

    ico_path = CLIENT_ASSETS / "icon.ico"
    source.save(ico_path, format="ICO", sizes=ICO_SIZES)
    print(f"写出 {ico_path.relative_to(REPO)}  ({len(ICO_SIZES)} 个尺寸)")

    icns_path = CLIENT_ASSETS / "icon.icns"
    icns_path.write_bytes(build_icns(source))
    print(f"写出 {icns_path.relative_to(REPO)}  ({len(ICNS_ENTRIES)} 个尺寸)")

    brand = DOC_ASSETS / "icon-1024.png"
    source.resize((1024, 1024), Image.LANCZOS).save(brand, "PNG")
    print(f"写出 {brand.relative_to(REPO)}  (1024×1024)")


if __name__ == "__main__":
    main()
