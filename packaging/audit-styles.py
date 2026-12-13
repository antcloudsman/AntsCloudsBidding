"""样式一致性审计：统计硬编码像素与令牌使用情况，用于跟踪「设计令牌迁移」进度。

用法：
    python packaging/audit-styles.py            # 输出汇总 + 前 15 个问题文件
    python packaging/audit-styles.py --top 60   # 看更多

判定口径：
- 硬编码 = CSS 里出现的 `font-size: Npx` / `padding: Npx` 等以 px 结尾的具体数值
  （`1px` 边框、`0`、百分比、`var(...)`、`calc()` 不计入）
- 令牌   = 使用 `var(--yb-*)` 的声明条数
"""
import argparse
import re
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
STYLES = REPO / "client" / "src" / "styles"

# 允许保留的具体像素：1px/2px 边框、0、以及伪元素细线
ALLOWED_PX = {0, 1, 2}

PROPERTY_WITH_LENGTH = re.compile(
    r"(font-size|padding|padding-top|padding-right|padding-bottom|padding-left|"
    r"margin|margin-top|margin-right|margin-bottom|margin-left|gap|row-gap|column-gap|"
    r"width|height|min-width|min-height|max-width|max-height|top|right|bottom|left|"
    r"border-radius|letter-spacing)\s*:\s*([^;}{]+)",
)
PX_VALUE = re.compile(r"(-?\d+(?:\.\d+)?)px")


def analyze(path: Path):
    text = path.read_text(encoding="utf-8")
    hardcoded = 0
    details = []
    for match in PROPERTY_WITH_LENGTH.finditer(text):
        prop, value = match.group(1), match.group(2)
        if "var(" in value or "%" in value:
            continue
        for px in PX_VALUE.finditer(value):
            number = float(px.group(1))
            if number in ALLOWED_PX or number == 0:
                continue
            hardcoded += 1
            line = text[: match.start()].count("\n") + 1
            details.append((line, prop, f"{px.group(1)}px"))
    tokens = len(re.findall(r"var\(--yb-", text))
    return hardcoded, tokens, details


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--top", type=int, default=15)
    args = parser.parse_args()

    if not STYLES.is_dir():
        sys.exit(f"未找到样式目录：{STYLES}")

    rows = []
    total_hard, total_tokens = 0, 0
    for path in sorted(STYLES.glob("*.css")):
        hard, tokens, details = analyze(path)
        rows.append((path.name, hard, tokens, details))
        total_hard += hard
        total_tokens += tokens

    rows.sort(key=lambda item: item[1], reverse=True)

    print(f"{'文件':<34}{'硬编码px':>10}{'令牌用量':>10}{'令牌/硬编码':>14}")
    print("-" * 70)
    for name, hard, tokens, _ in rows:
        ratio = f"{tokens / hard:.1f}" if hard else "—"
        print(f"{name:<34}{hard:>10}{tokens:>10}{ratio:>14}")
    print("-" * 70)
    print(f"{'合计':<34}{total_hard:>10}{total_tokens:>10}")
    print()

    fully_tokenized = [name for name, hard, tokens, _ in rows if hard == 0 and tokens > 0]
    print(f"已完全令牌化：{', '.join(fully_tokenized) if fully_tokenized else '（暂无）'}")
    print()

    print(f"硬编码最多的前 {args.top} 行：")
    shown = 0
    for name, hard, _, details in rows:
        for line, prop, value in details:
            if shown >= args.top:
                return
            print(f"  {name}:{line}  {prop}: {value}")
            shown += 1


if __name__ == "__main__":
    main()
