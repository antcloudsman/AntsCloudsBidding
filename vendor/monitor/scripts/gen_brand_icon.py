# -*- coding: utf-8 -*-
"""
蚁创云智慧标书系统（AntsClouds Bidding System）品牌图标生成。
手绘几何矢量风格：蚂蚁（勤勉协作）+ 云朵腹部（智慧云）+ 文档折角（标书）。
输出 docs/assets/brand/ 下：icon-1024.png（app icon，圆角深青底 + 反白 logomark）。
纯 Pillow 实现，无第三方可选依赖，可重复运行。
"""
import os
from PIL import Image, ImageDraw, ImageFilter

# ---- 品牌色 ----
BG = (14, 89, 100)          # 深青 #0E5964
BG_TOPMARK = (18, 147, 168) # 高光浅青（用于轻微径向高光）
WHITE = (255, 255, 255)
AMBER = (245, 166, 35)      # 琥珀 #F5A623

# ---- 几何参数（以中心 (cx,cy)、缩放 s 统一变换，便于调比例）----
CX, CY, S = 570, 470, 1.30
W = 1024
H = 1024
R = 200  # 圆角背景半径


def T(x, y):
    return (CX + (x - CX) * S, CY + (y - CY) * S)


def Td(d):
    return max(1, int(round(d * S)))


def Te(box):
    # transform an ellipse bbox
    x0, y0, x1, y1 = box
    px0, py0 = T(x0, y0)
    px1, py1 = T(x1, y1)
    return [px0, py0, px1, py1]


def Tpoly(points):
    return [T(x, y) for pt in points for x, y in [pt]]


def main():
    img = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(img)

    # 轻微顶部高光：左上一个半透明径向渐变叠一层（用外圈到中心的柔光块近似）
    glow = Image.new("L", (W, H), 0)
    gd = ImageDraw.Draw(glow)
    gd.ellipse([-200, -460, 1224, 420], fill=42)
    glow = glow.filter(ImageFilter.GaussianBlur(80))
    top = Image.new("RGB", (W, H), BG_TOPMARK)
    img = Image.composite(top, img, glow)
    d = ImageDraw.Draw(img)

    # logomark 用白 + 琥珀
    # 触角（两段折线 + 端点圆）
    a1 = Tpoly([(352, 368), (374, 320), (404, 272), (430, 254)])
    a2 = Tpoly([(366, 360), (398, 330), (440, 306), (470, 300)])
    for line in (a1, a2):
        d.line(line, fill=WHITE, width=Td(12), joint="curve")
    for ex, ey in ((430, 254), (470, 300)):
        cx0, cy0 = T(ex, ey)
        d.ellipse([cx0 - Td(9), cy0 - Td(9), cx0 + Td(9), cy0 + Td(9)], fill=WHITE)

    # 头
    d.ellipse(Te((304, 364, 416, 476)), fill=WHITE)   # 圆心(360,420) r56
    # 眼睛（琥珀）
    d.ellipse(Te((374, 394, 404, 424)), fill=AMBER)    # 圆心(389,409) r15

    # 胸
    d.ellipse(Te((460, 380, 564, 472)), fill=WHITE)    # 圆心(512,426) rx52 ry46

    # 云朵腹部（主体椭圆 + 顶部三凸，白色并集形成云）
    d.ellipse(Te((560, 356, 776, 504)), fill=WHITE)    # 圆心(668,430) rx108 ry74
    d.ellipse(Te((562, 326, 654, 418)), fill=WHITE)    # 凸1 圆心(608,372) r46
    d.ellipse(Te((626, 308, 710, 392)), fill=WHITE)    # 凸2 圆心(668,350) r42
    d.ellipse(Te((686, 336, 774, 424)), fill=WHITE)    # 凸3 圆心(730,380) r44

    # 腿（四可见：胸下两条 + 腹下两条）
    for seg in (
        [(498, 470), (466, 556)],
        [(522, 470), (550, 556)],
        [(635, 500), (612, 580)],
        [(700, 500), (726, 578)],
    ):
        d.line(Tpoly(seg), fill=WHITE, width=Td(12), joint="curve")

    # 文档（标书）：白圆角矩形 + 右上琥珀折角
    d.rounded_rectangle(Te((356, 600, 846, 664)), radius=Td(26), fill=WHITE)
    d.polygon(Tpoly([(846, 600), (846, 634), (812, 600)]), fill=AMBER)  # 折角

    # 圆角裁切（把渐变背景切成圆角 icon）
    mask = Image.new("L", (W, H), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, W - 1, H - 1], radius=R, fill=255)
    out = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    out.paste(img, (0, 0), mask)

    outdir = os.path.join(os.path.dirname(__file__), "..", "docs", "assets", "brand")
    os.makedirs(outdir, exist_ok=True)
    path = os.path.join(outdir, "icon-1024.png")
    out.convert("RGB").save(path)
    print("saved:", os.path.abspath(path))


if __name__ == "__main__":
    main()
