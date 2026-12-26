"""生成免安装包用的程序图标（打包前一次性运行）。

仓库里没有品牌图标资源，这里用 Pillow 画一个极简的深蓝圆角方块 + 白色「标」字，
避免 PyInstaller 默认图标。字体优先用系统微软雅黑，取不到就退回 Pillow 内置字体。
"""
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

SIZE = 256
BG_TOP = (13, 42, 82)
BG_BOTTOM = (21, 94, 156)
TEXT = "标"


def load_font(size):
    for name in ("msyhbd.ttc", "msyh.ttc", "simhei.ttf"):
        path = Path("C:/Windows/Fonts") / name
        if path.is_file():
            try:
                return ImageFont.truetype(str(path), size)
            except OSError:
                continue
    return ImageFont.load_default()


def build(destination: Path):
    image = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    # 竖直渐变
    gradient = Image.new("RGB", (1, SIZE))
    for y in range(SIZE):
        ratio = y / (SIZE - 1)
        gradient.putpixel((0, y), tuple(
            round(BG_TOP[i] + (BG_BOTTOM[i] - BG_TOP[i]) * ratio) for i in range(3)
        ))
    gradient = gradient.resize((SIZE, SIZE))
    # 圆角遮罩
    mask = Image.new("L", (SIZE, SIZE), 0)
    ImageDraw.Draw(mask).rounded_rectangle((4, 4, SIZE - 5, SIZE - 5), radius=48, fill=255)
    image.paste(gradient, (0, 0), mask)

    draw = ImageDraw.Draw(image)
    font = load_font(150)
    left, top, right, bottom = draw.textbbox((0, 0), TEXT, font=font)
    draw.text(
        ((SIZE - (right - left)) / 2 - left, (SIZE - (bottom - top)) / 2 - top - 6),
        TEXT, font=font, fill=(255, 255, 255),
    )
    destination.parent.mkdir(parents=True, exist_ok=True)
    image.save(destination, sizes=[(16, 16), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
    return destination


if __name__ == "__main__":
    import sys
    print(build(Path(sys.argv[1] if len(sys.argv) > 1 else "build/icon.ico")))
