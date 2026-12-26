# 审查结论复审与验证记录

> 日期：2026-12-23（下午复审）  
> 对象：[BidMonitor-AI 全量审查报告](AUDIT-2026-12-23.md)  
> 原则：只采信能复现、可定位到代码/命令输出/官方页面的结论；不能现场复现的，明确标注“未验证/待环境验证”，不写成既成事实。  
> 本复审同样未修改业务代码或运行库。新增的验证脚本：[scripts/ops/audit_findings_check.py](../scripts/ops/audit_findings_check.py)。运行方式：
>
> ```powershell
> .\.venv\Scripts\python.exe -X utf8 scripts/ops/audit_findings_check.py
> ```

## 1. 复审结论摘要

| 结论类别 | 数量/说明 |
| --- | --- |
| 原样确认 | P0-1、P1-1、P1-2、P1-3（范围表述修正）、P1-4、P1-5、P1-6、P1-8、P1-9（5 小项全部确认）、P1-10、P1-11、P1-12、P2-1（已澄清 q/refine）、P2-2、P2-3、P2-4（已缩小字段表述范围）、P2-5（核心条目确认）、P2-6（已移除 README:117 条目） |
| 修正/降级 | 原 P1-7：`availability` 和 `meta` 的泄露严重性被高估，经复现后不构成高影响泄露；`edit_revision` 摘要预言机确认，但降级为 P2-7 加固项 |
| 删除/不采信 | 原报告“README:117 落后于详情/附件实现”不够准确（该行同时说明了详情展示业务字段与正文；仅缺少附件描述，不宜列作文档缺陷）；原 P1-7 中“可据 availability 筛选推断隐藏截止信息”不成立/影响不足以列为问题 |
| 明确未验证 | Linux 原生安装/systemd、真实 Chrome 端到端、真实站点大样本覆盖与准确率、正式代理环境下修复后的采集成功率、全量历史覆盖率、生产 Linux 备份恢复演练；均需在目标环境按计划验收，不得写进“已完成” |

## 2. 可复现验证记录

### 2.1 定向脚本结果（2026-12-23 14:1x 本机）

`scripts/ops/audit_findings_check.py` 输出（关键字段）：

```json
{
  "edit_revision_oracle": {
    "reproduced": true,
    "hidden_fields_present_in_locked_response": [],
    "revision_returned": true,
    "guessed_title_matches": true
  },
  "custom_date_timezone": {
    "reproduced": true,
    "date_from_2026_12_07_total": 0,
    "date_to_2026_12_06_total": 1,
    "expected_beijing_day": "2026-12-07"
  },
  "collect_window_first_duplicate": {
    "reproduced": true,
    "calls": [[1, false], [2, true]],
    "warnings": [],
    "page_after": 3,
    "signature_after": "https://example.gov.cn/verify/same"
  },
  "browser_titles_takes_first_date": {
    "reproduced": true,
    "chosen_published_at": "2026-12-31",
    "expected_labelled": "2026-12-01"
  },
  "detail_shell_accepted": {
    "reproduced": true,
    "accepted": true,
    "content_length": 171
  },
  "browser_ssrf_static": {
    "reproduced": true,
    "browser_has_public_url_guard": false,
    "browser_has_dns_ip_guard": false,
    "api_probe_calls_rendered_page": true
  },
  "release_archive": {
    "reproduced": true,
    "archive": "dist/BidMonitor-Enterprise-2.3.1.tar.gz",
    "entries": 156,
    "missing_required": [
      "collectors/channels.py",
      "collectors/browser.py",
      "collectors/templates.py",
      "collectors/detail_service.py",
      "storage/details.py"
    ]
  }
}
```

脚本还读取运行库快照（2026-12-23 14:1x 本机，只读）：

```json
{
  "projects": 1018,
  "visible_projects": 1018,
  "sources": 3142,
  "enabled_sources": 3141,
  "source_status": {"blocked": 1, "error": 3105, "needs_adapter": 28, "success": 8},
  "exact_local_address_error": 3087,
  "combined_local_address_error": 3092,
  "channels": 0,
  "exact_run_error": 15435,
  "combined_run_error": 15440,
  "ready_details": 482,
  "pending_details": 536,
  "missing_budget": 962,
  "missing_purchaser": 854,
  "missing_project_no": 862
}
```

> 运行库计数会随后台任务变化。报告统一写“截至该只读快照”。`exact_run_error=15435` 指消息恰为“不能采集本机或内网地址；新增 0 条”，`combined_run_error=15440` 指所有 `status!='success'` 且消息包含该提示的运行。

### 2.2 测试与发布验证

- 测试日志 `D:\Temp\bm_full_pytest.txt`（全量执行 290.79s）：
  `20 failed, 263 passed, 1 skipped, 1 warning, 1 error, 500 subtests passed`
- 5 项备份相关失败：`manage.py:160` 的 `work.rename(final)` 在 Windows 报 `WinError 5`，随后 `_rmtree` 对 `.incomplete-*/bids.db` 报 `WinError 32`；根因与 `manage.py:147` 的 `with sqlite3.connect(...)` 未显式关闭连接一致。
- 1 项发布测试失败：`scripts/build_release.py:30` 的 manifest key 使用 `str(relative)`（Windows 为反斜杠），`verify_release.py:30-32` 要求 `as_posix()`；复审还确认 `build_release.py:36` 的 tar `arcname` 同样使用 `str(file.relative_to(ROOT))`。
- 其余失败为 Windows 下 POSIX 权限位断言（7）与临时目录 SQLite 句柄占用（7）；属于平台语义差异，但测试清理策略仍可改进。
- dist 包：`555259 B`、`156` 项；缺少 `collectors/channels.py`、`collectors/browser.py`、`collectors/templates.py`、`collectors/detail_service.py`、`storage/details.py` 等当前工作区运行必需模块。
- 文档数字核对：`catalogue()` 返回 **3,136** 条，模板 **20** 个；`version.py` 为 2.3.1；验收报告写 286 tests、目录 3,137、包 554,193 B/211 `.pyc`；构建日志记录 215 tests、目录包 542,977 B/192 `.pyc`；当前工作区 pytest 收集 283 项（Linux 专属模块不跳过时为 296 项）。

### 2.3 外部来源验证（仅作 POC 证据，不作为全量结论）

- 已抓取并保存本次样本到临时目录 `D:\Temp\bidmonitor_award_sample.html`（35,138 B 原始 HTML）：
  [武汉市消防救援支队2026年度装备采购项目（灭火救援装备项目二）中标（成交）结果公告](https://www.ccgp.gov.cn/cggg/dfgg/zbgg/202612/t20261222_27926815.htm)，中国政府采购网，2026-12-22。
- 对样本做独立原型解析（BeautifulSoup 按“四、中标（成交）信息”至“五、评审小组成员”切分，按“包名称”分块，用 `Decimal` 计算）：
  - 抽取 **7 个包**、**6 家唯一供应商**；其中“湖北中安国际科技有限公司”中标 2 个包；
  - 7 个包金额合计 **4,369,798.05 元（436.979805 万元）**；
  - 页面概要“总中标金额”显示 `0.000000 万元`；证明概要总额不可直接信任，必须按包汇总并标记冲突；
  - 页面中“主要标的信息”是独立表格，包含货物/服务明细与单价，不能直接当作包的中标总价。
- 其他公开样本（用于证明价格类型存在多样性，**本次未全部完整抓取解析**，只来自公开搜索摘要/页面标题）：
  - 下浮率示例：`http://www.ccgp.gov.cn/cggg/dfgg/zbgg/202607/t20260703_26868731.htm`；
  - 中标价（费率或单价等）/联合体示例：`https://www.ggzy.gov.cn/information/deal/html/b/530000/0104/20261124/0053d0c577675e954c019d083ba1caea83b4.html`、`https://www.ggzy.gov.cn/information/deal/html/b/530000/0104/20260720/00531595deb1306f469f9273e2be92697b5a.html`。
- **未验证**：全国/各省平台真实历史回溯深度、各平台 robots/服务条款、验证码/登录限制、候选人→结果公告的稳定关联率、跨年度覆盖率。这些必须在 POC 中逐源实测并留档。

## 3. 逐项复审

状态：**确认**=源码/运行时/复现实验结果支持；**部分确认/降级**=核心事实成立但影响或范围需修正；**排除**=不采信；**未验证**=需真实环境/更大样本。

| 编号 | 原结论 | 复审动作与结果 | 最终状态 |
| --- | --- | --- | --- |
| P0-1 | 浏览器渲染/探测绕过公网校验可 SSRF | 静态确认：`browser.py` 无 `public_url/is_public_address` 引用；`api.py:897-915` 的 `probe` 在 `render=true` 时直接调用 `rendered_page(body.url)`；`ProbeInput` 仅做 URL 语法校验。未对生产环境实施利用；需在修复后用单测+mock CDP 验证 | **确认（P0）** |
| P1-1 | 当前环境 98% 来源因 fake-IP 被拒 | 复测 DNS：`www.ggzy.gov.cn -> 198.18.1.40`、`www.ccgp.gov.cn -> 198.18.1.41`，均 `is_global=False`；运行库 3,092 条含该错误（3,087 条单一原因）。属环境触发的运行事实，不是所有部署必然发生；系统缺受控代理/诊断设计 | **确认（环境限定，P1）** |
| P1-2 | 栏目规则未接管、无来源/请求预算 | `source_channels=0`；`migrations.py` 无存量种子；`collection.py` 无每轮来源上限；3,141 已启用。`needs_adapter` 会自动跳过，但 error/success/pending 等仍可在冷却后进入轮次 | **确认（P1）** |
| P1-3 | 备份缺附件/客户授权/试点状态；附件绝对路径 | `manage.py:324-328` 仅 3 个 DB；`attachments_root` 在 DB 外；`download_attachment` 返回绝对路径；`DELIVERY.md:69` 明说试点状态库与 `.pages` 随业务库备份，但 CLI 未包含；`DELIVERY.md:93` 要求独立客户授权库纳入备份但 CLI 未支持。附件目录纳入备份是方案文档要求（`CRAWLER-DEV-PLAN.md:542,650`）。客户授权库缺失在启用客户付费时才构成生产影响 | **确认（范围修正，P1）** |
| P1-4 | 详情任务崩溃/关闭后卡 `running` | `storage/details.py:68-80` 只取 `pending`；`detail_service.py:94-100,75-79` claim 后遇 stop 直接 return；无 running 回收；`api.py:740-744` 只重置 `failed`；`done` 不能手动重抓（方案文档曾要求手动刷新）。代码状态机确认，未做进程崩溃注入测试 | **确认（P1）；崩溃注入待补测** |
| P1-5 | 附件不重试、无配额、类型校验不足、清理竞态 | `detail_service.py:124-130` 失败即终态；`reset_for_retry` 无调用；仅有 50MB/后缀/粗 Content-Type 检查；单公告/单日配额未实现（对照方案 535-541）；`clean_attachments` 先取引用再删，存在并发窗口，`.part` 不清理 | **确认（P1/P2）** |
| P1-6 | 正文抽取回退 body，壳页可判 ready | 使用 171 字 SPA 加载壳页直接调用 `extract_detail` 返回成功（脚本 `detail_shell_accepted`）；`fetch_detail` 未传 `require_article=True`；真实站点影响范围需真实 fixtures 验证 | **确认（P1）** |
| 原 P1-7 | 逐条解锁多处侧信道/聚合泄露 | **修正**：`edit_revision` 摘要预言机已复现（猜中隐藏标题时摘要一致）；但 `availability` 对隐藏截止信息的额外泄露不成立（可解析截止日期本就通过 `locked_date` 展示；`ended` 可由公开的 `notice_type`/标题摘要推出）；`meta` 的 leads/stages/due 是团队共享 CRM 数据，`details_ready` 仅统计口径不一致，不足以列 P1 泄露 | **降级为 P2-7（仅 edit_revision+口径）** |
| P1-8 | 字段缺失与列表字段被剥离 | 运行库缺失统计确认；`feeds.py:149-151` 白名单确认；`details.py:13-14` 500/日、55-65 90 天、`api.py:771-778` 365 天确认。列表字段剥离由测试锁定，属产品取舍但显著影响分析能力，需在新需求下调整 | **确认（P1，需产品同意改契约）** |
| P1-9 | 采集可靠性 5 小项 | ① 窗口重复页已脚本复现（page 2 重复仍推进到 page 3、无 warning）；② `collection.py:449-451,518-519,555-583` 静态确认逐 future 的 `task.result()` 无隔离；③ `browser.py` 无 transport 限速引用；④ `provincial.py:658-659` 重置 `page=pages+1`；⑤ `browser_titles.py:96-108` 已复现取开标日 2026-12-31 而非发布时间 2026-12-01，同名去重静态确认 | **确认（P1；①⑤已复现，②③④静态确认）** |
| P1-10 | 测试门禁/发布产物失真 | 完整测试日志、dist 实际解包、源码行号均确认（见 2.2） | **确认（P1）** |
| P1-11 | 栏目配置未保存修改被忽略/模板选错来源/异步状态/运营选源 | `app.js:1142-1160` 只提交 `activeChannel.id`；`:823-832` 总选 `usable[0]`；`:804-821,1090` 无序号保护且不清 activeChannel；`:827-830` 只按 `origin !== 'platform'`；后端 `api.py:606-612` 才校验 owner。均为静态确认 | **确认（P1）** |
| P1-12 | 移动端无退出/改密；桌面冻结版迁移提示不可执行 | CSS `@media(max-width:760px){.topbar{display:none}}` 确认；`index.html:30` 账号/退出/改密只在 topbar；`packaging/BidMonitorDesktop.spec:42-50` 排除 `apps.workbench`，`deprecation.py:10-13` 仍给源码命令；`_show_help` 找 README 且打包未含 README | **确认（P2/P1 视用户群）** |
| P2-1 | 自定义日期错位、导出静默截断 | 时间用例已复现：`2026-12-06T16:15:00Z` 在 `date_from=2026-12-07` 查不到、`date_to=2026-12-06` 反而查到。导出固定 10000 条、直接 `location.href` 确认；**澄清**：`search()` 对 `q` 最多取 12 词，`refine` 在导出端点已有 `max_length=300`，只是 `q` 未限制长度，不能说 `q` 会导致占位符爆炸（二次核实后修正本行） | **确认（P2，范围已修正）** |
| P2-2 | 栏目规则/分页/并发/审计/试点重试 | `channels.py:69-75` 非法 `detail_pattern` 置 `None`；`:132-147` 到 `max_pages` 返回 `''` 且 `truncated=bool(current)`；UI `channelConfigFromForm` 不含 `pagination.next`；`update_channel` 无版本条件；`priority_audit` 未查别名且 `RESULT` 不匹配含括号写法；`priority_collector` 遇 `pending` 就无限重试。均静态确认 | **确认（P2）** |
| P2-3 | dry-run 写库、恢复/导入无审计、清理竞态、CLI 角色 | `manage.py:82-83` 在 `:102` 前构造 `WorkbenchStore` 与 `CollectionService`；`restore`/`import_desktop` 无 audit 调用；`clean_attachments` 并发见 P1-5；`manage.py:305` choices 不含 operator | **确认（P2）** |
| P2-4 | 桌面保存短信/语音丢 `phone_list`、测试同步阻塞 | `gui.py:503-526` 不返回 `phone_list`，`:2413-2441` 整体替换；`:758-776` 在按钮回调同步调 `VoiceNotifier.send_test`。SMS 同理（`_test_send` 直接访问网络）；另一服务商字段丢失仅在切换服务商时发生，表述已缩小 | **确认（P2）** |
| P2-5 | 前端/桌面交互与可访问性 | 已复核：`app.js:48` 写入后 `await loadCatalogue(true)` 会抛错；`app.js:382-389` 的 `loadAccounts()` 无 catch；`alerts.js:111` `crypto.randomUUID`；`login.js:7` `AbortSignal.timeout`（旧浏览器风险）；dialog 无 aria-labelledby；对比度实算 `#7b8799/#fff=3.64:1`、`#9aa5b6/#fff=2.49:1`。设置页局部错误/焦点管理等未逐项浏览器复现，按静态确认处理 | **确认（P2；部分为静态）** |
| P2-6 | 文档与真实回归覆盖 | 确认：README:90 与 92-101 冲突；README:141 引用不存在脚本；Python 3.10+ vs 安装器 3.12；DELIVERY 标题 2.1、浏览器依赖说明；验收数字与日志/dist/目录数不一致；**删除** README:117 条目（该行有其上下文，非硬缺陷） | **确认（除 README:117 外）** |
| P2-7（新） | `edit_revision` 摘要可作隐藏字段确认预言机 | 复现：未解锁响应含 `edit_revision`，对 `title` 的字典猜测可产生相同摘要；对 `purchaser/agency/project_no/content` 可做同样验证，但不知道原文时需猜测/字典攻击。`meta.details_ready` 口径不一致一并处理 | **确认（P2 加固）** |

## 4. 需要环境/样本才能最终确认的事项

| 事项 | 当前证据 | 如何验证 | 验收标准 |
| --- | --- | --- | --- |
| 正式出口/代理下能否采集官方站点 | 当前环境 fake-IP 导致被拒；网络支持 HTTP/HTTPS 代理但系统不读取 | 在目标部署网络分别用 direct、受控 proxy 模式运行来源自检与真实样本采集 | 目标来源详情成功率 ≥90%，不放松公网校验 |
| 浏览器 SSRF 修复 | 静态确认无校验；未真实启动 Chrome 利用 | 新单测 mock CDP + 真实 Chromium 对 localhost/重定向/子资源测试 | 所有私网目标在导航前/重定向/请求层被拒，且不创建浏览器进程访问私网 |
| 备份恢复完整链路 | Windows 备份 rename 失败；Linux 原生通过旧测试但未覆盖附件/试点/客户库 | Linux 测试机执行 backup→verify→删除原目录→restore→读附件/DB/试点状态→审计 | 备份快照自包含；恢复后附件可下载且哈希一致；旧 v1 快照仍可恢复 |
| 详情正文质量 | 合成壳页被接受；真实站点未批量验证 | 收集 5–10 个门户的真实正文/壳页脱敏 fixture；跑字段抽取与正文密度评估 | 壳页误收=0；目标门户正文抽取可用率≥95% |
| 中标抽取准确率 | 仅 1 条官方公告 7 包解析原型 | POC 200 条人工标注，覆盖多包/联合体/费率/下浮率/更正/候选人 vs 结果 | 按开发方案 6.x 指标门槛；达不到则缩减范围或停止 |
| 中标历史覆盖 | 仅个别页面链接；各平台历史/检索深度未知 | 逐源实测日期窗口、最大页数、登录/验证码限制，记录覆盖声明 | 每个来源有可复现的覆盖窗口与上限记录，不写“全量” |
| 真实性能/容量 | 无当前版本压测；此前 247k 条验收与当前不同 | 用脱敏/合成数据测搜索/详情/导出/备份在中标数据 10 万~100 万行下的 P95 与磁盘 | 目标查询 P95 ≤500ms（团队实例规模）、导出有界、备份可完成 |

## 5. 复审后限制

- 本次没有修改任何业务代码，没有修复上述缺陷；验证脚本只做只读检查与临时目录实验。
- 本次未在 Linux 生产环境、真实 Chrome、真实企业代理或真实用户数据上执行；所有“已完成”判断仅指源码/本地实验层面。
- 外部官方页面内容可能变化，样本 URL 与结果仅代表 2026-12-23 的访问情况。
- 运行库统计随后台采集任务动态变化，报告与复审记录均已标注快照时间；后续以部署环境实时监控为准。
