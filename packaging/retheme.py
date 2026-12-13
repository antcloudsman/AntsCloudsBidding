"""品牌换色：把上游蓝配色确定性地替换为「深青 + 琥珀」。

用法：
    python packaging/retheme.py --dry-run     # 只统计，不写文件
    python packaging/retheme.py               # 实际替换

映射（像素级等价替换，不改任何布局/尺寸）：
    #2174fd  → #0e5964   主色（深青 Ants Teal）
    #4098fc  → #1293a8   hover（浅青）
    #155bd7  → #0a4149   deep（更深的青）
    #5b54d3  → #f5a623   原紫色 → 品牌强调色（琥珀 Ants Amber）
    #2b6cb0  → #0a4149   零散的另一种蓝 → 深青
    rgba(33,116,253,A) → rgba(14,89,100,A)   主色的各种透明度（含带空格写法）

替换后 tokens.css 里的阴影/焦点环也一并变成青色系，因为它们的 rgba 用的是同一组基准色。
"""
import argparse
import re
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
STYLES = REPO / "client" / "src" / "styles"

HEX_MAP = {
    "#2174fd": "#0e5964",
    "#4098fc": "#1293a8",
    "#155bd7": "#0a4149",
    "#5b54d3": "#f5a623",
    "#2b6cb0": "#0a4149",
}

# 同时匹配 "rgba(33, 116, 253, x)" 与 "rgba(33,116,253,x)" 两种写法
RGBA_PRIMARY = re.compile(r"rgba\(\s*33\s*,\s*116\s*,\s*253\s*,\s*([^)]+)\)", re.IGNORECASE)


def rewrite(text: str):
    counts = {}
    for old, new in HEX_MAP.items():
        pattern = re.compile(re.escape(old), re.IGNORECASE)
        found = len(pattern.findall(text))
        if found:
            counts[old] = counts.get(old, 0) + found
            text = pattern.sub(new, text)
    found = len(RGBA_PRIMARY.findall(text))
    if found:
        counts["rgba(33,116,253,*)"] = found
        text = RGBA_PRIMARY.sub(lambda m: f"rgba(14,89,100,{m.group(1)})", text)
    return text, counts


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    if not STYLES.is_dir():
        sys.exit(f"未找到样式目录：{STYLES}")

    total = 0
    touched = []
    for path in sorted(STYLES.glob("*.css")):
        original = path.read_text(encoding="utf-8")
        updated, counts = rewrite(original)
        if not counts:
            continue
        subtotal = sum(counts.values())
        total += subtotal
        touched.append((path.name, subtotal, counts))
        if not args.dry_run and updated != original:
            path.write_text(updated, encoding="utf-8", newline="\n")

    print(f"{'文件':<36}{'替换数':>8}")
    print("-" * 46)
    for name, subtotal, _ in touched:
        print(f"{name:<36}{subtotal:>8}")
    print("-" * 46)
    print(f"{'合计':<36}{total:>8}")
    if args.dry_run:
        print("\n[dry-run] 未写入任何文件。")
    else:
        print("\n已写入。")


if __name__ == "__main__":
    main()
