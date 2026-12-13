# 招标文件附件直链抓取（Attachment Fetch）

> 入口：**商机监测 → 投标项目行 →「抓取附件」**
> 代码：`electron/services/tenderAttachmentService.cjs`、`bidProjectIpc.cjs`、`BidMonitorPage.tsx`

---

## 1. 对应流程

人工流程里最大的负担是「缴费 → 登录平台 → 找到附件 → 下载 → 上传」。
本模块把**能直链下载的部分自动化**，把「必须人工」的部分明确标出来，让用户只需要处理真正需要人工的那几份。

## 2. 数据来源：复用引擎已解析的附件

监测引擎在采集详情时已把公告附件解析进 `projects.attachments`（`[{name, url}]`，
见 `vendor/monitor/.../collectors/detail.py`）。本模块**不重新抓 HTML**，而是：

```
GET /api/projects/{key}  →  project.attachments
```

再逐个分类。这样既省请求，也天然复用引擎各站点适配器的解析能力。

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

## 5. 实测（打包产物 + CDP）

```
真实公告（怀远县中医院…）：
  listAttachments → { success:true, attachments:[], importableCount:0, message:"该公告没有可用附件" }
  UI 面板正常打开，显示「该公告没有可用附件」，下载按钮显示「下载并导入（0）」并禁用

失败路径（不发网络请求，只验证分类与拒绝）：
  非直链 javascript:void(0) → 拒绝
  压缩包 a.zip → 拒绝

HTML 嗅探：
  指向返回 401 的本机服务 → "下载失败：HTTP 401（可能需要登录或报名后才能下载）"
```

> **诚实说明**：本轮测试语料里没有「带真实可下载附件」的公告，因此**端到端"下载真实招标文件并解析"这一步未实测**。
> 已验证的是：清单读取（真实公告）、空态、分类、拒绝路径、HTTP 错误处理。真实下载路径需要一条带附件直链的公告复测。

## 6. 已知边界

1. **需要登录/报名/缴费的附件抓不到**：这类平台没有公开直链，本模块会明确提示「需人工下载」，不会假装成功；
2. **`projects.attachments` 只在详情采集过的公告上存在**：未采集详情的公告返回空清单；
3. **不做站点专用的下载适配**：某些平台用 POST 或带 token 的下载接口，当前只支持 GET 直链；
4. **不进「引擎侧」改动**：本模块只在桌面端主进程做抓取，避免改动 Python 采集器（既定约束）。

## 7. 踩坑记录：跨作用域引用导致 `is not defined`

`bidProjectStore` 在 `registerWorkspaceDatabaseServices()` 里创建，而 `bidMonitorSidecar` 在
`registerIpcHandlers()` 里创建——两个函数不同作用域。最初把 `bidMonitorSidecar` 直接作为参数传进
`registerBidProjectIpc`，运行时抛 `bidMonitorSidecar is not defined`。
改为模块级持有者 `let sharedBidMonitorSidecar = null`（创建后回填、调用时读取）打通。
