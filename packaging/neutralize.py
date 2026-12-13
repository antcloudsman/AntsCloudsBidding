"""中性色去蓝：把带蓝调的中性灰/底色替换为中性（略偏青）版本。

用法：
    python packaging/neutralize.py --dry-run
    python packaging/neutralize.py

背景：主色已改为深青 #0e5964，若中性灰仍偏蓝（B 通道明显高于 R/G），
整体会显脏、且与深青不协调。本脚本做像素级等价替换，不改布局。

映射：
    rgba(91, 84, 211, A)   → rgba(245, 166, 35, A)   旧紫 → 琥珀（品牌强调色）
    rgba(228, 233, 240, A) → rgba(230, 234, 234, A)  偏蓝边框 → 中性边框
    rgba(248, 250, 253, A) → rgba(249, 250, 250, A)  偏蓝底 → 中性底
    #f1f6ff                → #f1f4f4                 偏蓝底色 → 中性
    rgba(27, 50, 92, A)    → rgba(20, 40, 45, A)     深蓝阴影 → 深青阴影
"""
import argparse
import re
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
STYLES = REPO / "client" / "src" / "styles"

RGBA_MAP = [
    ((91, 84, 211), (245, 166, 35)),
    ((228, 233, 240), (230, 234, 234)),
    ((248, 250, 253), (249, 250, 250)),
    ((27, 50, 92), (20, 40, 45)),
]

HEX_MAP = {
    "#f1f6ff": "#f1f4f4",
}


def build_rgba_pattern(rgb):
    r, g, b = rgb
    return re.compile(rf"rgba\(\s*{r}\s*,\s*{g}\s*,\s*{b}\s*,\s*([^)]+)\)", re.IGNORECASE)


def rewrite(text: str):
    counts = {}
    for old_rgb, new_rgb in RGBA_MAP:
        pattern = build_rgba_pattern(old_rgb)
        found = len(pattern.findall(text))
        if found:
            key = f"rgba{old_rgb}"
            counts[key] = counts.get(key, 0) + found

            def _sub(match, target=new_rgb):
                alpha = match.group(1).strip()
                return f"rgba({target[0]},{target[1]},{target[2]},{alpha})"

            text = pattern.sub(_sub, text)
    for old, new in HEX_MAP.items():
        pattern = re.compile(re.escape(old), re.IGNORECASE)
        found = len(pattern.findall(text))
        if found:
            counts[old] = counts.get(old, 0) + found
            text = pattern.sub(new, text)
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
        touched.append((path.name, subtotal))
        if not args.dry_run and updated != original:
            path.write_text(updated, encoding="utf-8", newline="\n")

    print(f"{'文件':<36}{'替换数':>8}")
    print("-" * 46)
    for name, subtotal in touched:
        print(f"{name:<36}{subtotal:>8}")
    print("-" * 46)
    print(f"{'合计':<36}{total:>8}")
    print("\n[dry-run] 未写入任何文件。" if args.dry_run else "\n已写入。")


if __name__ == "__main__":
    main()
