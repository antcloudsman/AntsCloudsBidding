"""清尾：把剩余的「缩放类」像素值接到界面密度变量上。

用法：
    python packaging/scale-leftovers.py --dry-run
    python packaging/scale-leftovers.py

背景：阶段 1/2 已把能精确匹配令牌的值替换成 var(--yb-*)；剩下的多是
一次性设计值（如 9px 微标、34/48/56px 的大号数字、-6px 负边距），
为它们硬造令牌会让阶梯膨胀。

处理方式：直接把像素写进 calc(Npx * var(--yb-ui-scale))——不新增令牌，
但同样跟随「标准 / 紧凑」档位缩放。

只处理缩放类属性：font-size / padding* / margin* / gap*。
width/height/box-shadow/grid-template-* 属结构性布局量，保持原样。
"""
import argparse
import re
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
STYLES = REPO / "client" / "src" / "styles"

SCALE_PROPS = (
    "font-size", "line-height",
    "padding", "padding-top", "padding-right", "padding-bottom", "padding-left",
    "margin", "margin-top", "margin-right", "margin-bottom", "margin-left",
    "gap", "row-gap", "column-gap",
)

LINE_RE = re.compile(r"^(\s*)([a-z-]+)(\s*:\s*)([^;}{]+)(;?)$")
PX = re.compile(r"(-?\d+(?:\.\d+)?)px")


def process(path: Path, apply: bool):
    lines = path.read_text(encoding="utf-8").split("\n")
    changed = 0
    out = []
    for line in lines:
        m = LINE_RE.match(line)
        if not m:
            out.append(line)
            continue
        indent, prop, colon, value, semi = m.groups()
        if prop not in SCALE_PROPS or "var(" in value or "%" in value or "calc(" in value:
            out.append(line)
            continue

        def repl(px_match):
            nonlocal changed
            number = float(px_match.group(1))
            if number in (0, 1, 2):
                return px_match.group(0)
            changed += 1
            return f"calc({px_match.group(1)}px * var(--yb-ui-scale))"

        new_value = PX.sub(repl, value)
        out.append(f"{indent}{prop}{colon}{new_value}{semi}" if changed else line)

    text = "\n".join(out)
    if apply and changed:
        path.write_text(text, encoding="utf-8", newline="\n")
    return changed


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    if not STYLES.is_dir():
        sys.exit(f"未找到样式目录：{STYLES}")

    apply = not args.dry_run
    total = 0
    rows = []
    for path in sorted(STYLES.glob("*.css")):
        n = process(path, apply)
        if n:
            rows.append((path.name, n))
            total += n

    for name, n in sorted(rows, key=lambda r: r[1], reverse=True):
        print(f"{name:<36}{n:>6}")
    print(f"{'合计':<36}{total:>6}")
    print("\n[dry-run] 未写入。" if args.dry_run else "\n已写入。")


if __name__ == "__main__":
    main()
