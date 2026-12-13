# 招标文件附件直链抓取（Attachment Fetch）

> 入口：**商机监测 → 投标项目行 →「抓取附件」**
> 代码：`electron/services/tenderAttachmentService.cjs`、`bidProjectIpc.cjs`、`BidMonitorPage.tsx`

---

## 1. 对应流程

人工流程里最大的负担是「缴费 → 登录平台 → 找到附件 → 下载 → 上传」。
本模块把**能直链下载的部分自动化**，把「必须人工」的部分明确标出来，让用户只需要处理真正需要人工的那几份。

## 2. 数据来源：三层回退

### 2.1 第一层：引擎（实测恒为空）

监测引擎在采集详情时会把附件解析进 `projects.attachments`，本模块先调 `GET /api/projects/{key}` 读取。

**但实测发现：上游工作台的 detail 接口固定返回 410**——

```
@app.post("/api/projects/{key}/detail")
def refresh_detail(request, key):
    get_project(request, key)
    raise HTTPException(410, "工作台仅收录标题、原始链接和发布时间，请打开原始链接查看公告")
```

即 `projects.attachments` 在库中**恒为空**（实测 952 条公告，0 条有附件）。这一层保留是为了兼容未来引擎放开详情采集。

### 2.2 第二层：静态解析（快，无需渲染）

直接 `fetch` 公告页 HTML，按 `href` 提取文档类链接（`.doc/.docx/.pdf/.xls/.xlsx/.wps/.zip/.rar/.txt`），
相对链接用 `new URL(raw, pageUrl)` 归一化，去重后分类。

### 2.3 第三层：真渲染（覆盖 JS 渲染站点）

多数地方平台把附件块交给前端 JS 渲染（例如 mustache 模板 `${'{{#attachFiles}}'}` + 接口），
静态 HTML 里没有 `href`。逐站逆向 JSON 接口成本高、随改版即失效；而 **Electron 本身就是 Chromium**，
所以用隐藏 `BrowserWindow` 真渲染一次再抽 DOM——一套代码覆盖所有 JS 渲染站点。

实现要点（都是踩过坑才有的）：

| 处理 | 原因 |
| --- | --- |
| 设普通 Chrome UA | 不少平台对 Electron 默认 UA 直接超时或返回空壳 |
| **超时也继续抽 DOM**（best-effort） | 政府站点常有挂住不返回的子资源，`loadURL` 永远等不到 `did-finish-load`；实测荆州站 HTTP 0.1s 返回，但 `loadURL` 会一直等到超时 |
| 遍历同源 `iframe` | 部分平台把附件表放在 iframe 里 |
| 除 `a[href]` 外还看 `[data-*]` 与 `onclick` | 很多站把下载做成按钮 + `data`/`onclick` 传 URL |
| 链接**文字**带扩展名也算候选 | 如六安：`href="/EpointWebBuilder/.../downloadztbattach?att..."`，URL 里没有 `.pdf`，但文字是 `xxx招标公告.pdf` |
| 渲染后导出 Cookie + Referer 供下载复用 | 下载接口常要同一次会话，否则返回登录页 HTML |
| **头值全部净化成 ASCII** | HTTP 头是 ByteString：公告 URL 含中文会让 `fetch` 直接抛 `Cannot convert argument to a ByteString` |

## 3. 分类规则（决定哪些能自动下载）

| kind | 判定 | 默认勾选 | 说明 |
| --- | --- | --- | --- |
| `importable` | `.pdf/.docx/.doc/.wps/.txt/.md/.xlsx/.xls` | ✅ | 可直接交给解析链 |
| `unknown` | 无扩展名或未知扩展名 | ✅ | 常见于 `?download=xxx` 接口，尝试下载，由解析器判定 |
| `ignored` | `.zip/.rar/.7z/.jpg/.png/...` | ❌ | 压缩包或图片，不是可直接解析的招标文件 |
| `unsupported` | 非 `http/https`（如 `javascript:`、相对路径） | ❌ | 需人工到原文查看 |

## 4. 下载与安全护栏

- **服务端重新分类**：不信任渲染进程传来的 `kind`/`extension`，主进程对每一条重新 `classifyAttachment`，
  避免把压缩包伪装成可解析文件；
- **单文件 80MB 上限**（先看 `content-length`，落盘后再校验一次）；
- **60 秒超时**、`redirect: follow`、普通浏览器 UA；
- **HTML 嗅探**：很多平台对任意路径都返回登录页。落盘前检查前 200 字节是否 `<html`/`<!doctype html`，
  是则判为失败并提示「可能需要登录或该直链已失效」，**不会把登录页当成招标文件写进去**；
- **串行下载**：避免对同一站点并发施压；
- 单个失败不影响其余，逐条返回原因。

下载成功后走**既有导入链**（`taskService.importTenderDocument`），成功后记录版本并推进阶段
（`source: 'attachment-fetch'`，与手工上传区分开）。

## 5. 各站实测覆盖（真实公告，逐站取证）

引擎库里共 8 个站点域名、952 条公告。每站取一条「招标/磋商」类公告，走完整三层回退：

| 站点 | 公告数 | 结果 | 取证 |
| --- | --- | --- | --- |
| 220.180.15.2（六安） | 107 | ✅ **render，找到 2 个附件** | `.docx` 下载成功 12,166B → 解析出 **90,671 字**正文；`.pdf` 的 `downloadztbattach` 接口返回 HTML 被嗅探拦下 |
| 117.191.44.73（吐鲁番） | 218 | ✅ **静态解析** | 「出发吧！新疆」磋商公告 → 1 个 PDF 直链 → 485,557B 下载 → `%PDF-1.7` 校验 → 解析 90,212 字 |
| 60.170.255.238:8088（蚌埠） | 320 | ⚪ 该公告无附件小节 | 渲染后 anchors=46，无文档链接，页面无「附件」小节 |
| 61.136.221.83:8088（荆州） | 156 | ⚪ 该公告无附件小节 | 渲染超时后仍继续抽 DOM（anchors=20），无附件小节 |
| 60.173.1.245:10097（枞阳） | 62 | ⚪ 该公告无附件小节 | anchors=32，无文档链接 |
| 60.173.1.245:10096（义安） | 46 | ⚠️ 有「附件」字样但无链接 | anchors=27，附件块可能需点击或跨源 iframe |
| 113.140.85.6:60002（电子采购） | 40 | 🔒 **需登录** | 抓到 `onclick="checkLogin('2c96…')"`，确证是登录门槛，不是解析能力问题 |
| 117.60.146.211:88 | 3 | ⚪ 该公告无附件小节 | anchors=17，无文档链接 |

> **结论**：附件的真实稀缺度远高于预期——扫描 60 条真实公告只有 2 条带附件。
> 所谓「58/60 解析不到」里，多数是**公告本身没有附件**（采购意向、中标结果类），
> 不是解析失败。真正的解析失败只剩两类：**需登录**（已取证）与**附件块需交互才展开**。

## 6. 需登录站点的引导（内嵌登录窗口）

有些站点的附件入口本身就是登录门槛——实测电子采购平台的下载入口为
`onclick="checkLogin('2c9680…')"`，未登录时点击只会弹提示。这类**不是解析能力问题**，
硬啃接口没有意义，正确做法是把用户引导到登录。

### 检测

渲染页面后额外探测三种证据：

| 证据 | 判定 |
| --- | --- |
| `[onclick]` 中出现 `checkLogin` / `needLogin` / `login(` | 登录门槛 |
| 正文出现「请登录 / 登录后才能 / 未登录」 | 登录门槛 |
| 页面存在 `input[type="password"]` | 登录页 |

仅在**没有找到附件**时才判定为「需登录」，避免误报。证据随结果返回（`loginRequired` /
`loginEvidence`），UI 用它说明原因，而不是笼统报"抓不到"。

### 引导

「抓取附件」面板检测到需登录时，显示琥珀色引导块：

> 该公告的附件需要登录后才能下载
> 页面上的下载入口点开后会要求登录（已检测到登录门槛）。在下面打开登录窗口完成登录后，
> 关掉窗口会自动重试抓取——登录状态与抓取共用同一会话，不需要再上传一次。

点「打开登录窗口」→ 弹出可见的 `BrowserWindow` 加载**该公告同源页面**（用户自己完成登录）→
关窗后**自动重试抓取**。

关键设计：

- **共用默认 session**：登录窗口、隐藏渲染窗口、下载请求是同一个 cookie 容器，登录一次即对全流程生效；
- 同源限制：只允许打开与公告同源的地址，避免被当成任意网址浏览器；
- 单实例：已有登录窗口时聚焦复用，不重复开；
- 不做任何自动填表、不保存账号密码（凭据由平台页面自己处理）。

### 实测（打包产物 + CDP）

```
电子采购平台「JJ202612080001 蒲城县盐碱地…」
  ① listAttachments → loginRequired: true
     loginEvidence: { onclickHits: ["checkLogin('2c968082a08e1d3e01a254da809d29e7')"] }
     message: "该公告的附件需要登录后才能下载，请先登录再重试"
  ② UI 面板出现引导块，标题「该公告的附件需要登录后才能下载」，按钮「打开登录窗口」
  ③ 点击后窗口数 1 → 2，新窗口 URL 为该站真实页面
     http://113.140.85.6:60002/yicai-base/th_project/publicProjectDetail.ht…
  ④ 关闭窗口后自动重试，因尚未真正登录，提示保持不变（行为正确，未假装成功）
```

## 7. 已知边界

1. **需登录/报名/缴费的附件抓不到**：现在会走登录引导，而不是报"解析失败"；
2. **下载接口需要站点自己的 JS 发起时抓不到**：如六安的 `downloadztbattach`（PDF 返回 HTML）。
   这类接口可能要求 POST 或页面内生成的 token；当前只做 GET + Cookie/Referer；
3. **附件块需点击才展开的站点**：渲染后若无链接但页面有「附件」字样，会如实提示；
4. **只扫当前页、不翻页**：一条公告只请求一次；
5. **不改引擎**：只在桌面端主进程做抓取，避免改动 Python 采集器（既定约束）。

## 7. 踩坑记录

1. **跨作用域引用**：`bidProjectStore` 在 `registerWorkspaceDatabaseServices()` 创建，
   `bidMonitorSidecar` 在 `registerIpcHandlers()` 创建，直接把后者当参数传会抛
   `bidMonitorSidecar is not defined` → 改为模块级持有者回填。
2. **`loadURL` 等不到 `did-finish-load`**：荆州站 HTTP 0.1s 就返回 200，但渲染一直等到 45s 超时。
   改为 best-effort：超时也继续从已渲染 DOM 抽取。
3. **`Cannot convert argument to a ByteString`**：公告 URL 含中文，作为 `Referer` 头直接抛错
   （`character at index 171 has a value of 25307`）。头值全部净化成 ASCII，非 ASCII 用 `encodeURI`。
4. **Cookie 里混入非 ASCII**（中文/埋点数据）同样会让 `fetch` 抛错 → 只保留 ASCII cookie。

## 7. 踩坑记录：跨作用域引用导致 `is not defined`

`bidProjectStore` 在 `registerWorkspaceDatabaseServices()` 里创建，而 `bidMonitorSidecar` 在
`registerIpcHandlers()` 里创建——两个函数不同作用域。最初把 `bidMonitorSidecar` 直接作为参数传进
`registerBidProjectIpc`，运行时抛 `bidMonitorSidecar is not defined`。
改为模块级持有者 `let sharedBidMonitorSidecar = null`（创建后回填、调用时读取）打通。
