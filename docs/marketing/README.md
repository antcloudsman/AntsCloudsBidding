# 产品介绍与推广物料（docs/marketing）

本目录包含「蚁创云智慧标书系统」v0.1.0 的产品介绍与推广宣传成品。

## 交付物

| 文件 | 说明 |
|---|---|
| [蚁创云智慧标书系统-产品介绍与推广文案.pdf](蚁创云智慧标书系统-产品介绍与推广文案.pdf) | **最终成品**：18 页 A4 产品介绍 + 界面实拍 + 推广宣传文案（约 6.1 MB） |
| [推广宣传文案.md](推广宣传文案.md) | 可复制文案：Slogan、多版本简介、朋友圈、私信、长文、短视频脚本、海报文案、FAQ |
| [screenshots/](screenshots/) | 本册使用的 9 张原始截图（PNG，2139×1325 或 2000×1250） |

## 截图来源说明（2026-12-19）

全部截图均来自**实际运行**的 v0.1.0 打包版（`client/release/win-unpacked/蚁创云智慧标书系统.exe`，Windows x64，经 CDP 截取窗口）：

| 截图 | 来源环境 | 数据说明 |
|---|---|---|
| `01-bid-monitor.png` | 真实用户数据目录 | 公告为公开招采信息；投标项目卡片含历史测试项目名 |
| `02-technical-plan.png` | 隔离演示实例（`--user-data-dir`） | 虚构招标文件《云岭市智慧园区数字运营平台建设项目招标文件（演示）》本地解析 |
| `03-duplicate-content.png`、`04-duplicate-outline.png` | 隔离演示实例 | 两份虚构投标文件经本地查重：4 个维度 success，正文 5 条重复句、目录 3 条重复章节 |
| `05-template-settings.png` | 隔离演示实例 | 系统预设模板 + 实时 Word 样张预览 |
| `06-word-batch-convert.png` | 真实用户数据目录 | 功能页（无项目数据），首次提示的 OCR 组件下载对话框已点「暂不下载」 |
| `07-credential-library.png` | 隔离演示实例 | 虚构企业「云岭数科信息技术有限公司（演示）」：3 名员工、2 项业绩、3 张证书 |
| `08-clause-library.png` | 真实用户数据目录 | 本机废标条款库（从历史解析结果沉淀） |
| `09-feasibility-report.png` | 真实用户数据目录 | 可研报告工作区（未在 PDF 正文使用，留作备选） |

- 演示实例使用 `--user-data-dir=E:\Project\_stage\shot\demo\userdata` 隔离，未改动真实工作区数据；演示项目、企业、人员、业绩、资质编号与招标/投标内容均为虚构。
- 真实用户数据目录下未创建/修改演示项目，仅启动查看并截图。

## 重新生成（可选）

```powershell
cd docs/marketing
node build-brochure.mjs
# 用 Electron 的 printToPDF 输出 PDF（约 20–40 秒）
$electron = "E:\Project\AntsCloudsBidding\client\node_modules\electron\dist\electron.exe"
Start-Process -FilePath $electron -ArgumentList "docs\marketing\render-pdf.cjs" -WorkingDirectory "E:\Project\AntsCloudsBidding"
```

- `build-brochure.mjs`：读取本目录 `logo.png`、`repo-qr.png`、`screenshots/*.png` 并内嵌为 base64，生成 `brochure.html`（约 22 MB，已在 .gitignore 中忽略）。
- `render-pdf.cjs`：Electron 无界面窗口 `printToPDF`（A4、preferCSSPageSize、打印背景），同时生成 `layout-report.json`（逐页溢出检测；当前 18 页全部 0 溢出）。
- 生成物需校对后再对外发布（文案与数据以当前版本为准）。

## 品牌与合规

- 产品名：蚁创云智慧标书系统（AntsClouds Bidding System）· v0.1.0 · GNU AGPL-3.0
- 仓库：<https://github.com/antcloudsman/AntsCloudsBidding>
- 宣传内容不得使用“保中标 / 100% 通过”等承诺；AI 生成内容与检查结果须由人工复核。
- 本目录 PDF 与文案仅供产品介绍与推广使用，不构成中标承诺、收益保证或法律意见。
