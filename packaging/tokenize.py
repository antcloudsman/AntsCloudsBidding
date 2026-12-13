"""把样式里的像素值替换为设计令牌（阶段 1：四类高频组件）。

用法：
    python packaging/tokenize.py --scope shared --dry-run     # 预览
    python packaging/tokenize.py --scope shared --apply       # 写入
    python packaging/tokenize.py --scope all --apply          # 全量

规则（保守，避免视觉漂移）：
1. 字号：阶梯已覆盖真实用量，**精确匹配**才替换；非阶梯值原样保留并列入待办；
2. 间距：只处理白名单属性（padding / margin / gap 及其方位变体），**精确匹配**才替换；
3. 1px/2px 边框、0、百分比、var()、calc() 一律跳过；
4. 输出「已替换 / 待人工」两张清单，后者用于逐步归并。
"""
import argparse
import re
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
STYLES = REPO / "client" / "src" / "styles"

SHARED_SCOPE = [
    "shared-components.css",
    "shared-dialog.css",
    "shared-upload.css",
    "shared-toast.css",
    "feature-bid-monitor.css",
]

# 与 tokens.css 保持一致的阶梯
FONT_STEPS = {10, 11, 12, 13, 14, 15, 16, 18, 20, 22, 24, 28}
SPACE_STEPS = {3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 18, 20, 22, 24, 26, 28, 30, 32, 34, 36, 40, 42}

FONT_NAME = {
    10: "--yb-font-2xs", 11: "--yb-font-xs", 12: "--yb-font-sm", 13: "--yb-font-md",
    14: "--yb-font-base", 15: "--yb-font-lg", 16: "--yb-font-xl", 18: "--yb-font-2xl",
    20: "--yb-font-3xl", 22: "--yb-font-title", 24: "--yb-font-title-lg", 28: "--yb-font-display",
}

SPACE_PROPS = {
    "padding", "padding-top", "padding-right", "padding-bottom", "padding-left",
    "margin", "margin-top", "margin-right", "margin-bottom", "margin-left",
    "gap", "row-gap", "column-gap",
}

FONT_SIZE_RE = re.compile(r"(font-size\s*:\s*)(-?\d+(?:\.\d+)?)px")
SPACE_RE = re.compile(r"((?:padding|margin|gap|row-gap|column-gap)(?:-(?:top|right|bottom|left))?\s*:\s*)([^;}{]+)")
PX_IN_VALUE = re.compile(r"(-?\d+(?:\.\d+)?)px")


def process(path: Path, apply: bool):
    text = path.read_text(encoding="utf-8")
    original = text
    replaced = 0
    leftovers = []

    def font_repl(match):
        nonlocal replaced
        size = float(match.group(2))
        if size == int(size) and int(size) in FONT_STEPS:
            replaced += 1
            return f"{match.group(1)}var({FONT_NAME[int(size)]})"
        leftovers.append(f"font-size: {match.group(2)}px")
        return match.group(0)

    text = FONT_SIZE_RE.sub(font_repl, text)

    def space_repl(match):
        nonlocal replaced
        head, value = match.group(1), match.group(2)
        if "var(" in value or "%" in value:
            return match.group(0)

        def px_repl(px_match):
            nonlocal replaced
            number = float(px_match.group(1))
            if number in (0, 1, 2):
                return px_match.group(0)
            if number == int(number) and int(number) in SPACE_STEPS:
                replaced += 1
                return f"var(--yb-space-{int(number)}px)"
            leftovers.append(f"{head.split(':')[0].strip()}: {px_match.group(1)}px")
            return px_match.group(0)

        return f"{head}{PX_IN_VALUE.sub(px_repl, value)}"

    text = SPACE_RE.sub(space_repl, text)

    if apply and text != original:
        path.write_text(text, encoding="utf-8", newline="\n")
    return replaced, leftovers


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--scope", choices=["shared", "all"], default="shared")
    args = parser.parse_args()

    if not STYLES.is_dir():
        sys.exit(f"未找到样式目录：{STYLES}")

    targets = ([STYLES / n for n in SHARED_SCOPE if (STYLES / n).is_file()]
               if args.scope == "shared" else sorted(STYLES.glob("*.css")))

    apply = args.apply and not args.dry_run
    total = 0
    leftovers_all = []

    print(f"{'文件':<34}{'替换':>8}{'待人工':>8}")
    print("-" * 52)
    for path in targets:
        replaced, leftovers = process(path, apply)
        total += replaced
        leftovers_all.extend((path.name, item) for item in leftovers)
        print(f"{path.name:<34}{replaced:>8}{len(leftovers):>8}")
    print("-" * 52)
    print(f"{'合计':<34}{total:>8}{len(leftovers_all):>8}")

    if leftovers_all:
        print("\n非阶梯值（需人工归并），前 20 条：")
        for name, item in leftovers_all[:20]:
            print(f"  {name}: {item}")

    print("\n[dry-run] 未写入。" if not apply else "\n已写入。")


if __name__ == "__main__":
    main()
