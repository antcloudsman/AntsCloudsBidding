# 蚁创云智慧标书系统 · 品牌规范（BRAND）

> 产品中文名：**蚁创云智慧标书系统**　产品英文名：**AntsClouds Bidding System**
> 简称：**蚁创云 / AntsClouds**　仓库：<https://github.com/antcloudsman/AntsCloudsBidding>（public，AGPL-3.0）
> 本文是品牌资产与视觉落地的唯一规范，编码期应据此导出各平台资源。

---

## 1. 命名

| 场景 | 名称 |
|---|---|
| 中文全称 | 蚁创云智慧标书系统 |
| 英文全称 | AntsClouds Bidding System |
| 中文简称 | 蚁创云 |
| 英文简称 | AntsClouds |
| 应用 appId | `com.antsclouds.bidding`（建议，沿用 OpenBidKit `com.yibiao.openbidkit` 风格） |
| 仓库 | `AntsCloudsBidding` |

命名语义：**蚁**（蚂蚁＝勤勉、协作、有序）、**创**（创造）、**云**（Cloud＝云端/智慧，亦为蚂蚁腹部"云朵"形态的来源）、**标书**（业务对象）。三要素在图示中合并为"蚂蚁 + 云朵腹部 + 文档折角"。

---

## 2. 图标（logomark）—— ✅ 已接入正式 LOGO

> **状态：已交付。** 正式 LOGO 位于 `images/logo.png`（1233×1233 RGBA），由 `packaging/gen_icons.py` 生成全套图标：`client/assets/icon_{16..256}.png`、`icon.ico`(7 尺寸)、`icon.icns`(7 尺寸)、`docs/assets/brand/icon-1024.png`。换图只需替换 `images/logo.png` 后重跑脚本并重新打包。

### 2.0 替换约定（设计方按此交付即可无缝替换）

正式图标只需满足下列接口，无需改动任何代码：

| 要求 | 规格 |
|---|---|
| 位图 | `docs/assets/brand/icon-1024.png`，1024×1024，PNG（可带 alpha），正方形 |
| 矢量 | `docs/assets/brand/logomark.svg`，`viewBox` 正方形，无外链字体/位图 |
| 打包派生 | 16/32/48/64/128/256/512 PNG、Windows `.ico`、macOS `.icns`（由 `scripts/gen_brand_icon.py` 或后续脚本从上面两份派生） |
| 深底适配 | 建议同时提供深色底反白版与浅色底主色版；若只有一版，须在深色 UI 上仍可辨识 |

### 2.1 占位设计概念（仅供说明，可整体推翻）

一个几何化的侧视蚂蚁，三元素融合：

- **蚂蚁**：圆形头 + 双段触角 + 椭圆胸 + 四条腿，表达勤勉协作；
- **云朵腹部**：腹部由主体椭圆 + 顶部三个凸圆并集构成云朵轮廓，把"蚂蚁"与"云"合为一个符号（智慧云）；
- **文档折角**：蚂蚁立于一张右下带琥珀折角的文档上，表达"标书"业务；折角是唯一强调色，点睛"智慧/生成"。

### 2.2 双形态（标准做法）

| 形态 | 文件 | 用途 |
|---|---|---|
| 深底反白（app icon） | `docs/assets/brand/icon-1024.png` | 应用图标、深色背景、安装包 |
| 透明底主色（矢量源） | `docs/assets/brand/logomark.svg` | 网页 favicon、浅色背景、文档页眉、后续 .ico/.icns 导出 |

> 双形态配色互为反相：深底用白色 logomark + 琥珀折角；浅底用深青 logomark + 琥珀折角。**琥珀折角在两形态中始终保留**，是品牌记忆点。

### 2.3 生成脚本

`scripts/gen_brand_icon.py`（纯 Pillow，可重复运行）。当前仅输出 `icon-1024.png`；`logomark.svg` 为手写矢量源，与 PNG 同源几何坐标。**编码期将补齐多尺寸 16/32/48/64/128/256/512、Windows `.ico`、macOS `.icns`、favicon，并统一从同一组几何参数导出**，避免双源漂移。正式图标替换后，本脚本可作为"从单张 1024 图派生全套尺寸"的工具继续使用。

---

## 3. 色板

| 用途 | 色值 | 名称 |
|---|---|---|
| 主色（深青） | `#0E5964` | Ants Teal |
| 高光（浅青） | `#1293A8` | Ants Teal Light |
| 强调（琥珀） | `#F5A623` | Ants Amber |
| 反白 | `#FFFFFF` | — |

深青传达"专业、可信、线上/云端"；琥珀作为唯一强调色向下收敛，避免杂色。

---

## 4. 字体建议（编码期落地）

- 中文 UI：思源黑体（Source Han Sans）/ 苹方（macOS），系统回退 Microsoft YaHei。
- 英文/数字 UI：Inter / Roboto。
- 说明：OpenBidKit 现有 UI 为全局 CSS + Radix、中文文案；品牌字体仅作为**提议**，落地时不破坏其既有设计系统，优先保持与上游 UI 一致，再逐步注入品牌色板。

---

## 5. 视觉注入点（编码期 P1 落地）

1. 应用窗口标题、侧边栏品牌区、关于页；
2. 打包产物 icon（`.ico` / `.icns` / tray icon）；
3. 埋点路由中文名（OpenBidKit `analytics/dashboard/public/src/pages/traffic.js` 需同步）新增"商机/标讯"等页；
4. 导出标书的页眉/页脚水印（深青 logomark + "操作人/时间/项目"溯源）。

---

## 6. 待确认（不影响本期方案，仅登记）

- 图标几何是否需要微调（本会话模型不支持图像输入，无法自视渲染图；请在画布/文件预览，或后续切 vision 路由后由我审校）。
- 英文简称 `AntsClouds` 是否满意（影响 appId 与打包产品名）。
