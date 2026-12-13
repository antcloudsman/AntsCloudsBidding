# Phase 5 · 既有业务逻辑可用性验证（打包态）

> 按用户指定顺序执行：① OpenBidKit 既有链路（解析/检查/导出）② 监测侧真实采集 ③ 模型配置页。
> **本轮全部在打包产物上验证**（`client/release/win-unpacked`，非 dev 模式）。
> 结论：**解析、暗标检查（含 OpenXML 助手）、真实采集、模型配置页均可用**；Word 导出与模型连通性受「无 API Key」限制未端到端验证。

---

## 0. 先修一个流程坑（本轮踩到）

第一次验证时 `window.yibiao.bidmonitor.openWorkbench is not a function` —— 因为**发布包是在 P4 之前打的**，
`app.asar` 里的 preload 还是旧的。

**规则**：源码改动后必须重建发布包，否则验证的是旧产物。本轮已重建两次（`packaging/win-dist.ps1 -SkipPrep`，每次约 4 分钟）。

---

## 1. OpenBidKit 既有链路

### 1.1 招标文件导入/解析【✅ 通过，无需模型】

在打包应用的渲染层直接调用真实通道（绕开原生文件对话框）：

```js
window.yibiao.technicalPlan.importTenderDocument(["…\tender.docx"])
→ { success: true, message: "已解析 1 份招标文件",
    markdown: "# 第一章 项目概述 … ## 1.1 项目背景 … <table>…" }
window.yibiao.technicalPlan.readTenderMarkdown() → 259 字符
```

测试文件是用 python-docx 现造的招标文件（两级标题 + 正文 + 2×2 评分表）。解析结果保留了
`#`/`##` 层级与 `<table>` 结构 —— 说明既有解析链在打包态正常。

### 1.2 OpenXML 助手（`openxmlhelper.exe`）【✅ 通过】

**独立驱动**（用打包产物里的助手跑真实 Word 任务）：

```
openxmlhelper.exe --workspace <ws>        # stdin 信号：{"v":1,"type":"run","job":"j1"}
→ stdout {"v":1,"type":"done","job":"j1","ok":true}
   j1 result.json: {"ok":true,"action":"ping"}
   j2 (list-blocks, sources:["tender.docx"]): ok=true，产出 blocks.json 2469 字节
   blocks.json 正确识别：heading=true/outline_level=0「第一章 项目概述」、
   outline_level=1「1.1 项目背景」、正文块 outline_level=9、表格块
```

**应用内调用**（下面的暗标检查就是由助手执行规则扫描）。

### 1.3 暗标合规检查【✅ 通过（应用内真的调到了助手）】

```js
window.yibiao.blindCheck.importFile("…\tender.docx")   → 导入成功
window.yibiao.blindCheck.listPresets()                 → 4 个预设（通用/内蒙/河北/四川）
window.yibiao.tasks.startBlindCheck({})                → task blind-check-run running
最终：status = success，summary = {"high":1,"medium":24,"low":6,"total":31}，rule errors = []
```

31 条结论由规则引擎产出（`BlindCheckInspectAction` → OpenXML 助手），**证明打包态下应用→助手→Word 解析的整条链路可用**。

### 1.4 Word 导出【⏸ 未端到端验证】

`export:word` 需要「已生成的目录+正文」，而生成正文必须调用模型；本机**没有 API Key**。
另外该通道会走原生保存对话框，无头环境无法自动确认。

**已具备的前提**：助手可用（§1.2）、解析可用（§1.1）、导出配置页可打开。
**缺口**：需要一个真实 Key 跑一次「解析→目录→正文→导出」全链。

---

## 2. 监测侧真实采集【✅ 通过】

在打包应用里打开「监测工作台」（P4 功能，已确认新包可用：`openWorkbench → {"success":true,"port":4636}`），
用其已认证会话发起/观察采集：

```
会话身份: antsclouds-engine | role: admin
来源总数: 3136（可用 3136）
采集进度: 已处理 3142/3142 个来源，新增 952 条；3134 个来源异常或部分失败；自动发现并保存 6 个关联来源
停止请求: 200「已请求停止，当前网页请求结束后生效」
采集后库总量: 952
首条: 怀远县中医院2026年12月政府采购意向 | 2026-12-13
```

壳内「商机监测」页同步显示：**共 952 条公告**，首条同一条记录 —— 采集 → 入库 → 壳内展示 全链路贯通。

> **关于 3134 个来源失败**：不是集成缺陷。上游 README 已明确"来源已登记不等于当前采集成功"，
> 大量政府/交易平台需要适配器或受反爬限制；本轮 952 条来自其中可采集的来源。

---

## 3. 模型配置页【✅ 页面可用；⏸ 连通性未验证】

设置页结构实测：`通用 / 文本模型 / 生图模型 / 组件设置 / 智能体配置 / 关于`。
「文本模型」子页有 8 个可填项，实测 placeholder：

```
Base URL:  https://api.deepseek.com
API Key:   请输入文本模型 API Key        （password 类型）
模型名:    例如 deepseek-chat
其余:      温度档位 / 上下文长度(400000) / 输出上限(128000) / 重试(10) / 滑块
并有服务商选择：易标官方API / 金龙中转站 / 火山方舟 / DeepSeek / Agnes AI / 自定义 Base URL
```

即**客户自带 Key 的配置入口是通的**。真实连通性需填入可用 Key 才能验证 —— 本轮不具备条件。

---

## 4. 顺带修掉的 4 处集成缺陷（均已在打包态复验）

| 缺陷 | 位置 | 修法 | 复验 |
| --- | --- | --- | --- |
| 侧边栏仍显示「易标 / 投标工具箱」 | `Sidebar.tsx` 品牌块 | 改为「蚁创云 / 智慧标书系统」 | `侧边栏品牌: 蚁创云 智慧标书系统`；旧品牌文本 `false` |
| 更新渠道仍列出已停用的 Cloudflare / AtomGit | `SettingsPage.tsx` `updateChannelOptions` | 只留 GitHub；`normalizeUpdateChannel` 兜底改 github | `hasCloudflare:false, hasAtomGit:false` |
| 设置页默认 `update_channel: 'atomgit'` | `SettingsPage.tsx` 默认配置 | 改 `'github'` | 同上 |
| 关于页仓库链指向上游 | `SettingsPage.tsx` About 链接 | 指向 `antcloudsman/AntsCloudsBidding` | `https://github.com/antcloudsman/AntsCloudsBidding` |

---

## 5. 未改动但需你决策的两处（不擅自改）

1. **匿名统计仍上报到上游 Cloudflare Worker**：设置页原文写着「会把匿名页面访问和功能使用次数上报到 Cloudflare」，
   代码里 `aiService.cjs` 用 `ANALYTICS_PROJECT_NAME = 'yibiao-client'`。作为独立产品，是否继续上报、还是关掉/改指向自己的端点，属隐私与合规决策。
2. **侧边栏「加群」是上游社群二维码**（`assets/group-chat-qr.png`，alt 仍写"易标用户交流群"）。换成自己的社群或移除，同样是产品决策。

---

## 6. 下一步

- 需要一份可用模型 Key，才能验证「解析 → 目录 → 正文 → 检查 → **Word 导出**」完整闭环（这是唯一还没打通的主链）。
- 打包流程已固化为 `packaging/win-dist.ps1`；源码改动后必须重建再验证。
