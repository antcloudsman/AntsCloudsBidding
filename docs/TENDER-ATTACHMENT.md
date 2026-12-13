# 招标文件附件直链抓取（Attachment Fetch）

> 入口：**商机监测 → 投标项目行 →「抓取附件」**
> 代码：`electron/services/tenderAttachmentService.cjs`、`bidProjectIpc.cjs`、`BidMonitorPage.tsx`

---

## 1. 对应流程

人工流程里最大的负担是「缴费 → 登录平台 → 找到附件 → 下载 → 上传」。
本模块把**能直链下载的部分自动化**，把「必须人工」的部分明确标出来，让用户只需要处理真正需要人工的那几份。

## 2. 数据来源：引擎 + 页面解析双层

### 2.1 第一层：引擎（通常为空）

监测引擎在采集详情时会把附件解析进 `projects.attachments`（`[{name, url}]`），
本模块先调 `GET /api/projects/{key}` 读取。

**但实测发现：上游工作台的 detail 接口固定返回 410**——

```
@app.post("/api/projects/{key}/detail")
def refresh_detail(request, key):
    get_project(request, key)
    raise HTTPException(410, "工作台仅收录标题、原始链接和发布时间，请打开原始链接查看公告")
```

即 `projects.attachments` 在库中**恒为空**（实测 952 条公告，0 条有附件）。
所以只依赖引擎这一层，功能实际不可用。

### 2.2 第二层：桌面端解析公告页（真正生效的路径）

引擎返回空清单时，桌面端自己打开公告页，按 `href` 提取文档类链接
（`.doc/.docx/.pdf/.xls/.xlsx/.wps/.zip/.rar/.txt`），相对链接用 `new URL(raw, pageUrl)` 归一化为绝对地址，
再去重、分类。**这条路径与本模块的下载能力一起，构成了实际可用的链路**。

单次抓取一个页面，遵守对方站点的正常访问方式（普通浏览器 UA、单请求、不并发、不做翻页遍历）。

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

## 5. 实测：真实公告 + 真实 PDF 全链路通过

测试样本来自引擎库里**真实采集到的吐鲁番公共资源交易网公告**
（「出发吧！新疆」赴援疆省市文化旅游宣传推介项目竞争性磋商公告，2026-12-11）：

```
公告页：http://117.191.44.73/tulufanggzy/jyxx/001004/001004003/20261211/a60128bb-….html
附件  ：https://zcy-gov-open-doc.oss-cn-north-2-gov-1.aliyuncs.com/…/17df7d47-….pdf

① listAttachments（引擎层）→ 0 条（符合 410 设计）
② listAttachments（页面层兜底）→ source: "page"，1 个附件，kind: importable, ext: .pdf
   message: "从公告页解析到 1 个附件"
③ downloadAttachments → success: true, "已下载并导入 1 个附件", 485,557 bytes
④ 落盘核验：文件头 magic = %PDF-1.7（确认是真实 PDF，不是 HTML 登录页）
   路径：<userData>/bid-projects/<projectId>/attachments/17df7d47-….pdf
⑤ 解析入库：招标正文 90,212 字，版本 source = 'attachment-fetch'
⑥ 阶段自动推进：招标文件已上传（tender_uploaded）
```

另外验证的失败路径（不发无谓请求，只验证分类与拒绝）：

```
非直链 javascript:void(0) → 拒绝
压缩包 a.zip              → 拒绝
指向 HTTP 401 的服务       → "下载失败：HTTP 401（可能需要登录或报名后才能下载）"
```

> 修正记录：上一轮因测试语料里没有带附件的公告，曾标注"端到端下载未实测"。
> 本轮主动扫描 60 条真实公告（仅 2 条带附件，均在吐鲁番站），并完成全链路验证。
> 扫描还发现：多数站点把附件块交给前端 JS 渲染（`{{#attachFiles}}` 模板 + 接口），
> 这类页面静态 HTML 里没有 `href`，当前解析不到——已列入已知边界。

## 6. 已知边界

1. **需要登录/报名/缴费的附件抓不到**：这类平台没有公开直链，会明确提示「需人工下载」，不假装成功；
2. **前端 JS 渲染的附件块解析不到**：部分站点（如 `60.170.255.238:8088`）附件由 JS 模板填充，
   静态 HTML 中无 `href`，需要站点专用适配（逆向其 JSON 接口）才能拿到；
3. **只扫首页、不翻页**：一条公告只请求一次，不遍历分页；
4. **不做站点专用下载适配**：某些平台用 POST 或带 token 的下载接口，当前只支持 GET 直链；
5. **不改引擎**：本模块只在桌面端主进程做抓取，避免改动 Python 采集器（既定约束）。

## 7. 踩坑记录：跨作用域引用导致 `is not defined`

`bidProjectStore` 在 `registerWorkspaceDatabaseServices()` 里创建，而 `bidMonitorSidecar` 在
`registerIpcHandlers()` 里创建——两个函数不同作用域。最初把 `bidMonitorSidecar` 直接作为参数传进
`registerBidProjectIpc`，运行时抛 `bidMonitorSidecar is not defined`。
改为模块级持有者 `let sharedBidMonitorSidecar = null`（创建后回填、调用时读取）打通。
