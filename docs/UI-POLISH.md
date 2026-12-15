# 界面一致性 / 视觉效果 / 缩放 / 交互 —— 优化方案

> 目标：在不破坏上游既有功能的前提下，把双源整合后的界面重新收敛成一套统一、可缩放、视觉一致、交互可预期的设计语言。
> 状态：**阶段 0（设计令牌）+ 阶段 1（四类高频组件归一）+ 阶段 2（字号档位）+ 品牌换色 已完成**；阶段 3–4 为方案。
> 决策记录：品牌主色已换为 **深青 #0e5964 + 琥珀 #f5a623**；**不做**大字号无障碍档（用户确认），因此档位只保留「标准 / 紧凑」两档。

---

## 0.0 阶段 2：字号档位（已完成）

### 实现方式

不使用缩放 API，而是在令牌层做一次乘法：

```css
:root { --yb-ui-scale: 1; }
:root[data-density='compact'] { --yb-ui-scale: 0.92; }
/* 字号 / 间距 / 控件高度全部派生 */
--yb-font-md: calc(13px * var(--yb-ui-scale));
```

- 由 `<html data-density="standard|compact">` 驱动，设置页「通用 → 界面密度」切换**即时生效**；
- 配置字段 `ui_density`（`configStore` 默认 `standard`，未知值回退 standard），随保存落盘，启动时由 `App.tsx` 应用；
- 页面代码零改动——所有派生值本来就是 CSS 变量。

### 为避免「只缩共享组件」而做的全量令牌化

阶段 1 只处理了共享组件，各 feature 页仍硬编码，导致切档时只有部分元素缩放。本轮把 `packaging/tokenize.py` 扩到 `--scope all`：

| 指标 | 改造前 | 改造后 |
| --- | --- | --- |
| 硬编码 px（全仓） | 2886 | **766** |
| 令牌用量 | 2503 | **4662** |

### 实测（打包产物 + CDP）

```
标准档: 组标题 11px    行内边距 14px  行字号 14px  控件高 34px    控件字号 13px
紧凑档: 组标题 10.12px 行内边距 12.88px 行字号 12.88px 控件高 31.27px 控件字号 11.96px
设置页控件存在：value=standard，options=[standard, compact]
8 页抽查（标准档）：标题全部 24px、主按钮全部 14px/13px、正文基准 14px
```

### 连带修正：body 基准字号

原先 `body` 未声明明字号，继承浏览器默认 16px，导致：① 未显式声明字号的元素偏大（与 13/14px 正文不协调）；② 这些元素不随档位缩放。现改为 `body { font-size: var(--yb-font-base) }`（14px），一并解决一致性与缩放跟随。

> 这是本轮唯一会让「标准档」观感变化的改动（继承 16px 的元素变为 14px），属于既定的一致性收敛。

---

## 0.1 品牌换色（已完成）

用确定性脚本完成，共替换 **529 处**颜色值（368 处主色系 + 161 处中性色）：

| 位置 | 原值（上游蓝） | 现值（品牌） |
| --- | --- | --- |
| `--yb-primary` | `#2174fd` | `#0e5964`（深青 Ants Teal） |
| `--yb-primary-hover` | `#4098fc` | `#1293a8`（浅青） |
| `--yb-primary-deep` | `#155bd7` | `#0a4149`（墨青） |
| `--yb-violet` | `#5b54d3`（紫） | `#0a4149`（墨青，见下） |
| `--yb-accent*` | — | `#f5a623` / `#ffb84d` / `#b9740f`（琥珀，新增） |
| 中性 `--yb-bg` | `#fafcff`（偏蓝） | `#fafbfb` |
| 中性 `--yb-border` | `#e6e9f0`（偏蓝） | `#e6eaea` |

**关键决策**：`--yb-violet` 被 24 处渐变当作「次级色」引用。若直接指向琥珀，这些渐变会变成「深青→琥珀」，大面积使用会脏。因此把它指向**墨青**，24 处渐变自动成为单色品牌渐变；琥珀仅用于显式强调点（`--yb-accent*`），不参与大面积渐变。

脚本：`packaging/retheme.py`（主色）、`packaging/neutralize.py`（中性去蓝），均可 `--dry-run`。

## 0.2 阶段 1：四类高频组件归一（已完成）

| 文件 | 硬编码 px（前→后） | 令牌（前→后） |
| --- | --- | --- |
| `shared-components.css`（按钮/列表/空态） | 129 → **57** | 147 → **219** |
| `shared-dialog.css`（对话框） | 71 → **27** | 56 → **100** |
| `shared-upload.css`（表单/上传） | 49 → **9** | 30 → **70** |
| `shared-toast.css`（提示） | 21 → **8** | 18 → **31** |
| `feature-bid-monitor.css`（范例） | 3 | **120** |

同时做了三件跨页归一：

1. **表单控件全局基线**（`tokens.css`）：`input/select` 统一 `height: var(--yb-control-height)`、`padding: 0 var(--yb-space-12px)`、`border-radius: var(--yb-radius-sm)`、`font-size: var(--yb-font-md)`。此前高度靠各页自定，实测同屏出现 36px 与 34.7px、圆角 12px 与 0 混排。
2. **操作按钮字号**：`.primary-action/.secondary-action/.danger-action/.text-button` 显式 `font-size: var(--yb-font-base)`（原先继承 body 的 16px，与正文 13px 不协调）。
3. **页面标题统一 24px**（`--yb-font-title-lg`），此前「商机监测」用 22px、其余页面 24px。

另清理 **21 处与新中性色冲突的偏蓝硬编码**（`#eef3fa` / `#ccd6e3` / `#364153` / `#536176`）→ 对应令牌。

### 8 页抽查实测（打包产物 + CDP）

```
令牌: primary=#0e5964  accent=#f5a623  fontMd=13px  space12=12px
商机监测 | 主按钮 14px/13px | 标题 24px | 正文 16px
内容生成 | 主按钮 (无)      | 标题 24px | 正文 16px
模版设置 | 主按钮 14px/13px | 标题 -    | 正文 16px
知识库   | 主按钮 (无)      | 标题 24px | 正文 16px
标书检查 | 主按钮 (无)      | 标题 24px | 正文 16px
其他功能 | 主按钮 (无)      | 标题 24px | 正文 16px
设置     | 主按钮 (无)      | 标题 -    | 正文 16px
文档     | 主按钮 (无)      | 标题 -    | 正文 16px

设置页控件: 34px | 13px | 8px | rgb(230,234,234)  （4 个控件完全一致）
```

### 已知遗留

- **body 字号仍为浏览器默认 16px**：大量组件已显式声明字号，故影响面主要在未声明处。这属于阶段 2（字号档位）的工作——届时用 `html { font-size }` + `rem` 统一，避免现在单独改动引发全局回流。

---

## 0. 阶段 0 实施记录（2026-12-13 已完成）

### 已补充的令牌（`client/src/styles/tokens.css`）

| 组 | 令牌 |
| --- | --- |
| 字号 | `--yb-font-2xs/xs/sm/md/lg/xl/title/display`（11/12/13/14/16/18/22/28px） |
| 字重 | `--yb-weight-regular/medium/semibold/bold` |
| 行高 | `--yb-leading-tight/snug/normal`（1.3 / 1.45 / 1.6） |
| 间距 | `--yb-space-1..7`（4/8/12/16/24/32/40px） |
| 控件高度 | `--yb-control-height-sm / \| / -lg`（30/34/38px） |

### 令牌迁移范例

`feature-bid-monitor.css` 已**全量令牌化**（字号/间距/行高/控件高度全部改为 `var(--yb-*)`，仅保留 3 处结构性容器尺寸），可作为其余页面的复制模板。

### 进度基线（`python packaging/audit-styles.py`）

```
文件                             硬编码px   令牌用量   令牌/硬编码
feature-technical-plan.css            739        518          0.7
feature-settings.css                  311        204          0.7
…
feature-bid-monitor.css                 3        120         40.0   ← 范例
合计                                 3062       2278
```

**存量合计 3062 处硬编码**，按 §3 阶段 4 逐步清零。审计脚本可随时重跑跟踪进度。

### 已实测

打包产物中 `--yb-font-title` / `--yb-space-*` 已进入 CSS bundle；页面计算值：
`padding 24px`（--yb-space-5）、`gap 16px`（--yb-space-4）、标题 `22px`（--yb-font-title）。

---

## 1. 现状盘点（事实，非印象）

| 维度 | 现状 | 证据 |
| --- | --- | --- |
| 设计令牌 | **只有颜色 + 圆角 + 阴影**，没有字号/字重/间距/层级令牌 | `tokens.css` 共 60+ 变量，无 `--yb-font-*` / `--yb-space-*` |
| 字号 | **600 处硬编码 `font-size: Npx`**，散落在各 feature css | `Select-String "font-size:\s*\d+px"` 命中 600 |
| 字体 | 已有统一字体栈 `Inter / Microsoft YaHei UI / PingFang SC` | `tokens.css:58` |
| 布局 | 单窗口 `1440×920`，`minWidth 1040 × minHeight 720` | `main.cjs:341-345` |
| 壳结构 | `Sidebar + main-area(AgentRuntimeStatusBar + content-shell)` | `AppShell.tsx` |
| 技术约束 | 全局 CSS + Radix，不用 Tailwind；中文文案；页面内部滚动不依赖 body 滚动 | 上游 `AGENTS.md` |
| 缩放 | 跟随系统 DPI（Electron 默认 CSS px）；**无应用内缩放快捷键/字号档位** | `main.cjs` 无 zoom 相关 |

**结论**：颜色已经收敛，但**排版与间距未收敛**——这是「多个页面看起来不一致」的主因；缩放只有系统级，没有用户级。

---

## 2. 优化方向（按影响排序）

### 2.1 补齐设计令牌（P0，收益最大、风险最低）

在 `tokens.css` 补三组变量，其余 feature css 逐步替换：

```
--yb-font-xs: 12px;  --yb-font-sm: 13px;  --yb-font-md: 14px;  --yb-font-lg: 16px;
--yb-font-title: 22px;  --yb-font-display: 28px;
--yb-font-weight: 400/500/600/700;
--yb-space-1..6: 4/8/12/16/24/32(40)px;
--yb-line-height: 1.5/1.6;
```

**迁移策略**：先建令牌 → 新增页面只用令牌 → 存量 600 处按「高频先改」批量替换（表单/列表/对话框优先，纯样式替换，不碰逻辑）。避免一次性全量重写成大冲突面。

### 2.2 一致化「状态与反馈」（P0）

把散落的同义状态归一到共享组件已有的语义色：

- 空态：全部走 `EmptyState`（`shared/ui`），统一「主句 + 副句 + 可选动作」；
- 加载态：统一 `InlineSpinner` / 骨架，避免不同页各自 `正在…` 文本与转圈混用；
- 错误态：统一 `ToastProvider.error` + `error`（仅系统级）+ 有上下文的 `AiHttpErrorDialog`；
- 危险/成功语义：严格用 `--yb-danger/--yb-success/--yb-warning` 及其 soft/border 变体，禁止新页另造红/绿。

### 2.3 缩放与字号档位（P1，需决策是否上）

现状只有系统 DPI。可选两档：

| 方案 | 成本 | 说明 |
| --- | --- | --- |
| **字号档位（推荐）** | 低 | 用 `:root { font-size: Npx }` + 令牌全部 `rem` 化后，一行切换「紧凑 / 标准 / 大」。前提是 2.1 的 px→rem 迁移 |
| 应用内 Zoom（Ctrl+滚轮） | 中 | Electron `webContents.setZoomFactor()` + 记忆每窗口；但中文渲染与固定 1040 minWidth 下缩小会挤压侧栏 |
| 仅优化高 DPI 清晰度 | 低 | 给 `main.cjs` 加 `useContentSize`/确认 `backgroundThrottling`，确保 125%/150% 缩放不糊（通常已 OK） |

建议先做「字号档位」，因为它同时解决「缩放」与「一致性」两个诉求。

### 2.4 交互一致性（P1）

- **表单**：`input/select/button` 高度、内边距、focus 环统一（现 `feature-bid-monitor.css` 已示范 `:focus` 环，推广到全局）；
- **键盘可达**：侧栏/对话框/上传板补全 focus 可见性；弹窗 `Esc` 关闭、`Enter` 提交保持一致（Radix 已提供部分）；
- **破坏性操作**：删除/清空/重置统一走 `AppDialog` 二次确认，提示措辞模板化；
- **长列表**：公告列表/知识库等已用分页或虚拟滚动？未统一的补分页或窗口化，避免千条渲染卡顿。

### 2.5 视觉层次（P1）

- **主色**：目前 `--yb-primary: #2174fd`（上游蓝）。是否换品牌深青/琥珀（`docs/BRAND.md` 的 Ants Teal #0E5964 / Amber #F5A623）？——**需产品决策**：品牌色注入是视觉统一的最大杠杆，但会牵动所有页面按钮/链接/选中态，建议作为单独一期，用「主题色切换」而非硬改。
- **层级**：统一卡片圆角 `--yb-radius-md/lg`、阴影 `--yb-shadow-sm` 的使用场景（列表卡 / 对话框 / 悬浮）；禁止新页引入新阴影。
- **图标**：侧栏 SVG 图标已手绘一致（`strokeWidth 1.8`）；新加菜单项沿用同一画布 24×24、`stroke currentColor`。

### 2.6 双界面统一（P2，长期）

壳内轻视图（商机监测）与原版监测工作台并存。长期目标是轻视图覆盖高频操作、工作台退化「高级设置」入口，消除两套观感割裂。此为功能收敛问题，样式统一之后它就是唯一剩余的「不一致」来源。

---

## 3. 分期与验收

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| 0（0.5 天） | 补字体/间距/字重令牌；定空态/加载/错误模板和 Tab 顺序规范 | tokens 就绪，规范成文 |
| 1（1–2 天） | 表单/列表/对话框/空态四类高频组件样式归一到令牌与共享组件 | 抽查 8 个页面视觉一致、无新增硬编码 px |
| 2（1–2 天） | 字号档位（px→rem）+ focus 环 + 破坏性操作确认 | 三档切换生效；键盘走查通过 |
| 3（1 天） | 品牌主题色决策与注入（若定） | 全页面按钮/链接/选中态统一 |
| 4（持续） | 存量 600 处 px 清尾 + 双界面收敛 | 硬编码清零或极少量遗留 |

---

## 4. 需要产品先拍板的两件事

1. **品牌主色是否切换**：沿用上游蓝 `#2174fd`，还是换 BRAND.md 的深青 `#0E5964` + 琥珀 `#F5A623`？（影响 2.5 是否启动）
2. **字号档位范围**：是否需要「无障碍大字号」档（>=18px 正文），还是只「紧凑/标准」两档？

## 5. 与上游升级的兼容

本方案全部落在 `client/src/styles/` 与共享组件、不改 `electron/services/*.cjs` 业务逻辑、不碰 `sql`。季度 rebase 上游时，样式冲突集中在 `styles/` 与若干 `.tsx`，可用「令牌优先、逐文件覆盖」策略控制冲突面；每处有意偏离仍打 `【整合差异】` 注释。
---

## 列表错位覆盖修复（2026-12-15）

**现象**：商机监测页公告列表与投标项目列表都加载后（实测 20 条公告 + 18 个项目），
行与行错位覆盖，公告内容压在项目区上。

**根因**：`.bm-page` 是 `height:100%; overflow:auto` 的 flex 列容器，子项默认
`flex-shrink:1`；`.bm-result` 又设了 `min-height:0`。内容总高超出时两个区块被压扁
（实测 section 从 1329px 压到 232px），而 `.bm-list` 是 `overflow:visible`，
列表内容直接溢出盖到下一个区块上。

**修复**：`.bm-page > * { flex-shrink: 0; }`（子区块保持内容高度，滚动由 `.bm-page` 负责）。

**验证**（打包产物 + CDP）：注入前 section 232/266px、列表 1329/1614px；修复后
section 1434/1676px，38 个 `.bm-item` 垂直重叠计数 0，`scrollHeight 3423 > clientHeight 811` 正常滚动。