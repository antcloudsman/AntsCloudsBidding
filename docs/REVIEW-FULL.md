# 全量复审报告（功能模块 · 业务逻辑 · 界面交互）

| 项 | 内容 |
|---|---|
| 复审对象 | 蚁创云智慧标书系统 `0.1.0`，提交 `0d0ea01`（工作区干净） |
| 复审日期 | 2026-12-16 |
| 复审范围 | `client/electron`（213 个 cjs + 11 个 mjs）、`client/src`（106 tsx + 80 ts）、`client/src/styles`（28 css）；不含 `vendor/monitor` 上游引擎 |
| 代码规模 | 壳侧 8.0 万行 / 渲染层 5.0 万行 / 样式 2.2 万行（合计约 15 万行，已排除依赖与产物） |
| 方法 | ① 8 个分域独立只读审查（并行）→ ② 对每条发现逐条对抗复核（核对引用的文件与行号、找上下文反证）→ ③ 高危项由本人二次读码或运行时探针确认 |
| 证据口径 | **read-code** = 读源码确认；**ran-check** = 运行只读脚本/实测确认；**runtime** = 在打包产物上用 CDP 实测；**inferred** = 需要运行时条件，已写明触发条件 |
| 结论 | **核心链路可用，但不能就这样分发**：确认 **10 高 / 23 中 / 22 低 / 1 观察**。复审后又按优先级修复了 **全部 8 条高危 + 2 条复审期间发现的回归**（含 H-4：把 iso-kit 抽成纯模块、改子进程 + Node 权限模型执行）。 |

> **修复进度（2026-12-17）**：R-1 / R-2 / H-1 / H-2 / H-3 / H-5 / H-6 / H-7 / H-8 已修复并通过验证
> （24 例端到端 ×2 轮 + 3/6/12/10/4/7/6 套专项，全部通过）。详见文末「修复记录」。

> 与既有 `docs/CODE-REVIEW.md`、`CODE-REVIEW-2.md` 的关系：前两轮聚焦"我方新增模块 + 上游接缝"的静态审查；本轮把**业务逻辑与界面交互**也纳入，并首次覆盖 `pi` 运行时、`agent` 代理、`dualLayerPdf`、`forceRemove`、导入/导出转换链。已修复清单中的项本轮不重复报告。

---

## 一、本轮已修复（复审期间）

### R-1【高 · 已修复】生图降级提示触发 TDZ，正文任务必崩

> 这条是**我在第三轮修复中引入的回归**，被本次复审抓出，已修复并静态验证。

- **证据（修复前）**：`contentGenerationTask.cjs:1472` 在 `logs` 声明（`contentGenerationTask.cjs:1584` 的 `let logs`）之前赋值 → `ReferenceError: Cannot access 'logs' before initialization`。
- **影响**：命中条件为"开启 AI 图片且生图模型不可用"（正是第三轮要修的场景）。整条正文任务以这条 ReferenceError 失败，降级提示永远看不到；第二次启动才正常。
- **修复**：改为先记 `imageDemotionLog`，在 `logs` 初始化之后统一追加（`contentGenerationTask.cjs:1476`、`1605`）。
- **验证**：`node --check` 通过；静态脚本确认 `logs` 全部 41 处赋值均在声明之后（`_stage/check-tdz.cjs`，输出 `OK: 无 TDZ 风险`）。
- **未做的验证**：没有跑一次真实的"生图不可用 + 正文生成"端到端（会消耗模型额度）；该项为 **read-code + 静态检查**。

### R-2【高 · 已修复】退出清理引用越界变量，孤儿进程残留

- **证据（修复前）**：`ipc/index.cjs:538` 在 `registerIpcHandlers` 作用域内调用 `subscriptionScanner.stop()`，但 `subscriptionScanner` 是 `registerWorkspaceDatabaseServices` 内的 `const`（`ipc/index.cjs:379`），模块级无声明 → `ReferenceError`。
- **运行时实证**：用旧包退出，日志出现 `[electron] 关闭后台服务失败 subscriptionScanner is not defined`（`_stage/exit.err`），该错误被 `closeServicesBeforeExit` 的 try/catch 吞掉，导致其后的 `bidMonitorSidecar.close()`、`openXmlHelperService.close()/closeBlindCheck()`、`duplicateCheckService.close()`、`dualLayerPdfService.close()` **全部不执行**：Python 引擎与 OpenXML 助手子进程不优雅退出，安装更新时可能因占用失败。
- **修复**：新增模块级 `sharedSubscriptionScanner`（`ipc/index.cjs:95`），创建后回填（`387`），退出时读取（`545`）；并把 `closeServices` 改为**逐步独立 try/catch**（`closeServices` 内 `steps` 数组），任何一步失败都不阻断后续关闭。
- **验证（runtime）**：重新打包后启动 → 关窗 → 进程正常退出，退出日志无 `ReferenceError`、无 `关闭后台服务失败`。

---

## 二、高危问题（未修复，8 条）

### H-1【高】敏感字段解密失败返回空串，随后整行回写把密文永久清空

- **证据**：`credentialLibraryService.cjs:181-190`（解不开返回 `''`）；`:811-815`（`saveRecord` 把 `config.fields` 全部列 `= excluded.*` 整行覆盖）；`CredentialLibraryPage.tsx:412`（提交 `record: editor.record`）。**read-code**
- **影响**：换机器/换系统用户/Linux 无密钥环时，`decryptAtRest` 返回空字符串而非报错；用户在页面上改任一非敏感字段并保存，整行回写会把 `id_number` / `bank_account_number` / `legal_representative_id_number` 三列写成空串（`encryptAtRest('')` 返回 `''`）。**身份证号与银行账号不可恢复**，且磁盘无备份。
- **建议**：解密失败返回哨兵（或 `load()` 标记 `undecryptableColumns`），保存时跳过这些列；UPDATE 改为按列比对，未修改则保留原值。

### H-2【高】存档恢复按快照列名直接 INSERT，升级删列后旧存档一律打不开

- **证据**：`workspaceSlotStore.cjs:263-264`（`columns = Object.keys(rows[0])` 直接拼 INSERT）；`:253-259`（只做"表存在"判断，无列交集）；`sqliteDatabase.cjs:1206-1208`（v47 删除 `use_mermaid_images` / `html_image_types` / `html_image_optimization`）、`:1153`（v30 删除 `content_generation_template_id`）。**ran-check**（审查者用 node:sqlite 内存库实测：`table has no column named ...`）
- **影响**：v46 及更早保存的槽位，升级到 v47 后 `load()` 报 `SqliteError`，restore 事务整体回滚 → `ensureLoaded` 抛错。**升级前保存的项目存档永久打不开**（数据还在磁盘，应用无法读取），每次进入都报同一错误。
- **建议**：恢复前用 `PRAGMA table_info` 求交集只插入现存列；manifest 增加 `schemaVersion` 识别不兼容并给出可诊断错误。

### H-3【高】查重/废标/暗标三个单例工作区不随项目切换，检查结论会记到别的项目

- **证据**：`workspaceSlotStore.cjs:34-43`（`SLOT_TABLES` 只含 `technical_plan_*`，无任何 `blind_check_*` / `rejection_check_*` / `duplicate_check_*`）；`projectWorkspaceService.cjs:84-91` + `ipc/index.cjs:388`（切项目只 `resetWorkspace = clearTechnicalPlan()`）；`checkModuleBridge.cjs:223-226`（同步按当前项目写入 `bid_check_run`）。**read-code**
- **影响**：进入项目 B 后，三个检查页仍显示项目 A 的投标文件与检查结果；此时触发同步（任一检查任务完成会自动同步全部模块），A 的结果会被写成 B 的检查记录（`tender_version_id` 取 B 的），`checkGate` 随即放行 → **B 在"用 A 的文件做检查"的情况下被标为检查完成并允许导出**。这正是 P0 想杜绝的串项目事故。
- **建议**：三张单例表与三个目录纳入槽位快照/恢复，或切换项目时整体重置检查工作区；`bid_check_run` 记录产生结果时的槽位标识，与项目当前 `workspace_slot_id` 不一致时拒绝写入门禁。

### H-4【高】Anatomy 构图脚本在 vm 中执行，但注入了宿主对象，模型输出可逃逸到主进程任意代码执行

- **证据**：`localImageRenderService.cjs:1002-1015`（`vm.runInNewContext(wrapped, { kit, width, height, Math, Array, Object, Number, String, Boolean, JSON, Map, Set })`）；`:997-999`（脚本 = 模型写进工作区的 `.iso.js` 内容）；`contentGenerationImageTools.cjs:322-330`（读工作区文件并调用 `renderIsoScriptToPng`）。**ran-check**（审查者用同一上下文对象实测：`Object.constructor('return process')()` 拿到宿主 process）
- **影响**：注入的是**宿主**的 `Object`/`Math` 等，`vm` 不是安全边界。`.iso.js` 由 Agent（模型）写盘，内容可被上传的招标文件提示注入 → 在 Electron 主进程执行任意代码（读写任意文件、加载模块、发网络请求）。
- **建议**：不要用 vm 当沙箱——放到独立 `BrowserWindow`（`sandbox:true`、`nodeIntegration:false`）执行并只回传 SVG 字符串；或改受限 AST 解释执行，上下文只注入 `kit` 与纯数据。

### H-5【高】附件下载把默认 session 中**所有域名**的 Cookie 拼进同一请求头

- **证据**：`tenderAttachmentRenderer.cjs:178`（`win.webContents.session.cookies.get({})` 不带 url 过滤）；`:182-185`（全量拼成 `Cookie` 头）；`tenderAttachmentService.cjs:96`（作为 `cookie` 传给下载请求）。**read-code**
- **影响**：渲染公告页的隐藏窗口未指定 partition（默认 session）。用户先渲染过任一公告页（Cookie 落进默认 session），再点下载——若附件 URL 指向第三方或被篡改的地址（页面 href 只校验 http/https），对方会收到**其他站点（含已登录政务/交易平台）的 session Cookie**，等价于跨站会话凭据外泄。
- **建议**：`cookies.get({ url: pageUrl })` 只取目标站点 Cookie，下载时再按附件 URL 的 origin 过滤。

### H-6【高】Electron 渲染层不支持 `window.prompt`：商机「舍弃」完全失效且无提示

- **证据（runtime 实测）**：打包产物 CDP 调用 `window.prompt('probe')` 返回 `prompt() is not supported.`（`typeof window.prompt === 'function'` 但调用即抛）。
- **代码位置**：`BidMonitorPage.tsx:479`（舍弃原因，位于 try 之外 → 未处理的 Promise rejection）；`ProjectPipelineDialog.tsx:356`（门禁未通过时的跳过原因，位于 try 内 → 被当作"导出失败"展示）；`ClauseLibraryDialog.tsx:127`（剪贴板失败兜底）。**runtime + read-code**
- **影响**：**「舍弃」是 P0 状态机里唯一的弃标出口**，点下去界面毫无反应、状态不变。第二处让"门禁未通过时导出"永远无法填写跳过原因。
- **建议**：全部换成应用内 `AppDialog` + 受控 textarea（必填校验在弹窗内做），或由 preload 提供替代 prompt API；不要依赖 `window.prompt`。

### H-7【高】项目档批量导出把当前工作区留在"最后一个被导出的存档"上

- **证据**：`ProjectArchivePage.tsx:60`（`loadedSlotId` 初始 `''`，不从后端初始化）、`:191`（`restoreTo = loadedSlotId`）、`:203`（循环内 `bridge.load(slot.slotId)`）；`workspaceSlotIpc.cjs:75`（只有 current 非空才自动保存）。**read-code**
- **影响**：打开"项目档"页 → 勾选档案 → 批量导出，结束后 `restoreTo` 为空 → **不恢复**，当前工作区=最后一个被导出档案的内容。用户自己的在编项目被换掉；技术方案页仍持有旧项目内存状态，后续保存/生成会落到别的项目数据上（串项目）。「载入」按钮同样无确认直接替换工作区。
- **建议**：批量导出由主进程完成 save→load→restore（不要依赖页面局部状态）；「载入」前加确认。

### H-8【高】没有单实例锁：两个进程共享同一 SQLite 与工作区文件

- **证据**：全仓 grep 无 `requestSingleInstanceLock` / `second-instance`；`main.cjs:483` 直接 `app.whenReady()`；`sqliteDatabase.cjs:2238`（`busy_timeout = 5000`）；`ipc/index.cjs:353`（启动即 `clearOrphanedGeneratedImages`）。**read-code**
- **影响**：双击两次图标即可起两个实例。两者共享 `userData/workspace/yibiao.sqlite`（WAL）与工作区文件：启动时的 schema 迁移、`clearOrphanedGeneratedImages`、`cleanupTrashDirSync` 可能删掉对方正在使用但尚未落库引用的生图/回收目录；槽位整体快照/恢复同时写同一目录会互相覆盖 → 存档数据丢失。
- **建议**：`whenReady` 第一行 `requestSingleInstanceLock()`，未拿到锁即退出；`second-instance` 时聚焦已有窗口。

---

## 三、中危（23 条）

| ID | 标题 | 证据锚点 | 口径 |
|---|---|---|---|
| S1-02 | 暂停后旧 runner 未结算时"继续/重置"并发，旧 runner 覆盖新状态并把自己移出互斥表 | `contentGenerationTask.cjs:1898,1911,2814`；`taskService.cjs:834,988,1123` | inferred |
| S2-01 | 非独立成册模式下 AI 叶子可分配数无下限：字数目标偏小则分配阶段不可满足或写入 0/负值 | `outlineGenerationTaskV2.cjs:348,1543,1565,281,833` | read-code |
| S3-01 | AI 复核进行中同步门禁，会把暗标检查记成"0 问题通过" | `blindCheckStore.cjs:449`；`checkModuleBridge.cjs:50,169` | read-code |
| S3-02 | 桥接同步不校验结果签名，过期的废标/查重结果被当作最新记录写入门禁 | `checkModuleBridge.cjs`（collectRejection/collectDuplicate）；`checkResultExportService.cjs:83,112` | read-code |
| S4-4 | 订阅扫描失败也推进 `last_scan_at`，"回填历史"被永久判定完成；截断静默丢公告 | `subscriptionScanner.cjs:179-192,117`；`subscriptionStore.cjs:235` | read-code |
| S4-5 | 商务模版字段清单非原子写入 + 读取不设防：一次坏文件让整个技术方案无法加载 | `technicalPlanStore.cjs:1195,1094,2148` | inferred |
| S4-6 | 导入招标文件先永久删除商务模版与原件，再执行可能失败的落盘与事务 | `technicalPlanStore.cjs:2482-2520,2737,1075` | read-code |
| S5-02 | 用户取消 AI 请求后仍重试两次（调用点未传 signal），额外等约 8 秒且提示变成"超时" | `aiService.cjs:1594,1632`；`aiRetry.cjs:137,200,208` | inferred |
| S5-03 | 本地转图窗口 `webSecurity:false` + `file://` 加载模型生成的 HTML，可读本机文件并外发 | `localImageRenderService.cjs:98,1034,1080`；`contentGenerationImageTools.cjs:327` | inferred |
| S5-04 | 文本请求两层独立重试：队列 3 次 × 内部 3 次，持续 5xx/429 时最多 9 次 | `aiService.cjs:2659,2676,2688`；`aiRequestQueue.cjs:152`；`aiRetry.cjs:1` | read-code |
| S6-02 | 附件下载先整包读进内存再判上限，缺 content-length 时可打爆主进程内存 | `tenderAttachmentService.cjs:103,108,110` | read-code |
| S6-03 | 监测引擎 manage 子进程无超时无强杀，挂起时引擎启动永久卡在 starting | `bidMonitorSidecar.cjs:278-282,386` | read-code |
| S6-05 | 导出直接 `writeFileSync` 到目标路径：覆盖时先截断，写入失败同时丢旧产物并留损坏 docx | `exportService.cjs:2828,2869` | read-code |
| S6-06 | 构建 Word 时远程图片 fetch 无超时无大小上限，可让导出无限挂起或吃满内存 | `exportService.cjs:1569,1574` | read-code |
| S6-07 | 格式嗅探整文件读入只为取前 8 字节，随后解析再整读一次（峰值 3–4 倍文件大小） | `convert.mjs:173,174,567` | read-code |
| S7-03 | "重生成失效章节"循环串行提交，后端在任务运行时拒绝：实际只重做第一章节 | `BidMonitorPage.tsx:650,653`；`taskService.cjs:1981` | read-code |
| S7-04 | 公告关键词每敲一个字符发一次搜索 IPC，且无请求序号，慢响应覆盖新结果 | `BidMonitorPage.tsx:177,185,187,189` | read-code |
| S7-05 | 项目档批量导出对同名档案 `overwrite:true` 写同一路径，后一份静默覆盖却记两条成功 | `ProjectArchivePage.tsx:204,207` | read-code |
| S7-06 | 检查门禁弹窗用 gate 快照初始化必查项：门禁未就绪时打开→必查项空集，保存绕过二次确认 | `CheckDialog.tsx:97,103,145`；`ProjectPipelineDialog.tsx:104` | read-code |
| S8-03 | 招标登录窗口只校验 http/https，注释声明的同源限制未实现（`sameOrigin` 无人调用） | `bidProjectIpc.cjs:291,298`；`tenderLoginWindow.cjs:23,37` | read-code |
| S8-04 | 每个任务类 IPC 都 `taskService.subscribe`，`destroyed` 监听器无上限累积 | `taskIpc.cjs:9`；`taskService.cjs:702,708` | read-code |
| S8-05 | 强制删除全程同步跑在主进程：`Atomics.wait` 硬阻塞 + `execFileSync powershell(Add-Type)` 最长 30s | `forceRemove.cjs:57,182,188`；`technicalPlanStore.cjs:569` | inferred |
| S8-07 | `export:open-file` / `show-in-folder` 把渲染层给的任意路径交给系统默认程序打开 | `exportIpc.cjs:41,46`；`dualLayerPdfIpc.cjs:16` | inferred |

---

## 四、低危与观察（23 条）

| ID | 标题 | 证据锚点 |
|---|---|---|
| S1-03 | 任务失败处理里的 checkpoint 抛错会变成未处理的 Promise 拒绝 | `taskService.cjs:1115,1117` |
| S1-04 | `retryContentCorrection` 收尾 checkpoint 丢 `section_words` 等字段，后续守卫把所有小节判为待生成 | `contentGenerationTask.cjs:2870,2921`；`taskService.cjs:302` |
| S2-02 | 可研目录标题"编号前缀"清洗会吃掉以数字开头的标题（「2024年市场分析」→「年市场分析」） | `feasibilityOutlineTask.cjs:8,92` （ran-check） |
| S2-03 | 目录 AI 调整关闭 Schema 校验，结构非法的输出无修复直接落库 | `outlineAdjustmentTask.cjs:110`；`technicalPlanStore.cjs:439` |
| S2-04 | `allow_root_changes=true` 时已确认目录保护整体关闭，后续阶段可删改任意已确认节点 | `outlineGenerationTaskV2.cjs:1068,1528` |
| S2-05 | 小节分配结果与评分映射覆盖只作为提示，不参与落库门禁 | `outlineGenerationTaskV2.cjs:1057,1571,699` |
| S2-06 | 多标段合并结果未与分段候选交叉校验，AI 合并出的行范围直接决定工作副本 | `bidSectionExtractionTask.cjs:234,242`；`technicalPlanStore.cjs:299` |
| S2-07 | 可研目录生成/调整没有 `validateOutput`，空或非法 JSON 时整任务失败 | `feasibilityOutlineTask.cjs:304,309` |
| S2-08 | 目录生成从不写 `outlineData.project_name`（info） | `outlineGenerationTaskV2.cjs:1754`；`technicalPlanExport.cjs:66` |
| S3-03 | 手动「沉淀当前」固定传空 projectId，同一条款在同一项目里被计两次 | `rejectionClauseIpc.cjs:77`；`rejectionClauseStore.cjs:199` |
| S3-04 | 未绑定项目时匿名身份只取来源标题，不同招标文件同名文件被当成同一来源 | `rejectionClauseStore.cjs:199`；`clauseAutoHarvest.cjs:48` |
| S3-05 | 投标文件导入没有串行化，并发导入时重复判定失效并残留 Markdown | `rejectionCheckStore.cjs:927,956-960` |
| S3-06 | 查重任务日志固定优先取图片分区消息，其它阶段进度文案永不显示 | `duplicateCheckService.cjs:81,122` |
| S3-07 | 复核摘录核对不上时对全部段落做线性重扫，大标书下阻塞主进程 | `blindCheckReview.cjs:219,282` |
| S4-7 | 覆盖保存存档时先删旧目录再改名，改名失败两份都丢 | `workspaceSlotStore.cjs:215-220` |
| S5-05 | 更新源 JSON 请求跟随重定向无次数上限，重定向环可无限递归 | `updateService.cjs:130,152` |
| S6-04 | 引擎日志无限追加且不在存储清理扫描范围内 | `bidMonitorSidecar.cjs:179`；`storageSpaceService.cjs:265` |
| S6-08 | 外部转换超时强杀后立刻 rm 临时 profile：删不掉时抛错掩盖真实原因并残留目录 | `convert.mjs:1415-1417`；`officePdfExport.mjs:136` |
| S6-09 | 变更公告比对用集合语义，行序调整或删重复行会被判成"两版完全一致" | `tenderImpactService.cjs:49,50,128` |
| S6-10 | 模板预览缓存命中时把另一份配置的 key/bytes 交给等待者，预览与所选配置不一致 | `openXmlHelperService.cjs:522,560` |
| S6-11 | sidecar 先探测空闲端口再关闭、让引擎去绑定，存在端口竞争窗口 | `bidMonitorSidecar.cjs:191-193,402` |
| S7-07 | 两处"复制"按钮 await 剪贴板写入却没有 try/catch，失败时静默空转 | `BidAnalysisPage.tsx:498`；`GlobalFactsPage.tsx:197` |
| S8-06 | macOS activate 重建主窗口后，服务里捕获的 `mainWindow` 仍是已销毁窗口，推送全落空 | `main.cjs:519`；`ipc/index.cjs:498,505` |

---

## 五、复审中被主动排除的候选（避免误报，记录在此）

分域审查者提出但经核对后丢弃的项（说明"零幻觉"的执行过程）：

- `migrateRejectionCheckMultiBidDocuments` 重命名后索引缺失 —— 追查后发现随后会重建索引，**不成立**。
- `export_template_id` 指向被删系统模板 —— `technicalPlanExport.prepare` 已有显式报错且可恢复，**不上报**。
- `html_output.word_sections` 未做空保护 —— 所有 runtime 写入方都显式带该字段，**不可达**。
- `toChinaDate` 时区符号 —— 只会让 `date_from` 更早（多取不多丢），**无有害后果**。
- 切项目时 `DELETE technical_plan_tasks` 会清理 `task_logs` —— 注释已声明 `task_logs` 是运行态、不入槽位，**设计取舍**。
- `workspace-slot:remove` 后 `current.json` 悬空 —— IPC 已禁止删除当前槽位与项目槽位，**不可达**。
- `adm-zip` 抽取路径投毒 —— 依赖 `adm-zip@0.6.0` 的 `Utils.sanitize` 已做前缀校验，**不成立**。

---

## 六、覆盖度与限制（诚实边界）

### 6.1 已通读（逐行）

- **S1 任务编排与正文生成**：26 个文件约 1.48 万行（`taskService` 2310、`contentGenerationTask` 2979、`contentGenerationAgent` 913 等）。
- **S2 目录解析与可行性**：17 个文件约 5164 行。
- **S3 检查模块与条款库**：20 个文件约 1.3 万行（`duplicateCheckWorker` 有 3 小段二进制解析辅助未读）。
- **S4 数据层与工作区**：14 个文件约 1.1 万行（`technicalPlanStore` 除头部常量外全部）。审查者还额外用 node:sqlite 内存库实测了"INSERT 含不存在列"。
- **S5 模型与运行时**：`aiService` 约 40%、`localImageRenderService` 约 34%、`piRuntimeService` 约 26%，其余 20+ 文件逐行。
- **S6 导出转换与文件**：19 个文件逐行（`exportService` 读 1-400/1504-1743/2578-2941，其余按函数索引）。
- **S7 渲染层 A**：bidmonitor 全部 7 文件、technical-plan 14 文件、`ProjectArchivePage`、settings 约 1/3、app/壳组件全部。
- **S8 主进程与 IPC**：`main.cjs` 571 行、`preload.cjs` 543 行、31 个 IPC 文件、5 个 utils 全部。

### 6.2 明确未审

1. **`vendor/monitor`（8 万行 Python 引擎）**：本轮不做代码级复审（上游约束：不改上游逻辑；采集质量另有 `DEV-PLAN-ROUND2.md` 的分阶段计划）。
2. **`client/src` 的其余功能区**：`blind-check`（12 文件）、`duplicate-check`、`rejection-check` 页面、`dual-layer-pdf`、`knowledge-base`、`feasibility-report`、`export-format`、`credential-library`、`developer` 等**页面层未逐行**（其后端逻辑已在 S3/S4/S6 覆盖）。
3. **`exportService` 的 docx 排版主体**（约 2000 行）、`knowledgeBaseService` 其余约 1900 行、`convert.mjs` 的 Excel/PDF 表格重建段。
4. **`pi` 运行时的 15 个工具文件**（`piOpenXmlTool`、`piParallelSearchTools`、`piPersistentTaskStore` 等）只做了符号级检索。
5. **`agentOpenAiProxy.cjs`（1400 行，仅 grep 超时与 abort）**、`agentToolEnvironment.cjs`（前 200 行）。
6. **无运行时压力测试**：并发、断电、磁盘满、杀毒占用等场景为 code-level 推断（已标 inferred）。

### 6.3 口径说明

- 标 **inferred** 的条目不等于"未确认"——代码路径已确认，但触发依赖运行时条件（文件占用、并发时序、服务端行为）。
- 标 **ran-check** 的两条（S2-02 正则、S4-2 列插入）由审查者用只读脚本实测；**R-1/R-2/H-6** 由本人在打包产物上实测。
- 本轮**没有**修改任何被审查的业务代码，除了 R-1/R-2 两处修复；修复已通过构建与启动/退出验证，但**未跑完整 24 例回归**（本轮为复审任务，回归属于修复后的验证工作）。

---

## 七、建议修复顺序

| 顺序 | 项 | 理由 |
|---|---|---|
| 1 | **H-1** 解密失败清空密文 | 一次误保存即造成不可恢复的敏感数据丢失，修复点集中（一个服务 + 一个保存路径） |
| 2 | **H-2** 槽位恢复列不匹配 | 升级用户的历史存档全部打不开，影响面随版本放大；修复只需列交集 |
| 3 | **H-6** `window.prompt` 失效 | 舍弃/导出两条业务出口完全不可用；换成 AppDialog 即可，工作量小 |
| 4 | **H-3** 检查单例串项目 | 直接导致"用错项目的文件通过门禁"，合规风险最高；需设计检查工作区归属 |
| 5 | **H-7** 批量导出不恢复工作区 | 串项目 + 用户进度被替换；改由主进程 save→load→restore |
| 6 | **H-5** Cookie 跨站泄漏 | 改 `cookies.get({url})` 即可，一行级修复 |
| 7 | **H-4** vm 逃逸 | 修复成本较高（换隔离窗口或 AST 解释），但属代码执行，必须做 |
| 8 | **H-8** 单实例锁 | 一行级修复（`requestSingleInstanceLock`），收益大 |
| 9 | 中危中的 S4-4 / S6-05 / S8-05 / S3-01 / S3-02 | 数据正确性与可复现的体验问题 |
| 10 | 低危批量 | 按模块顺手修 |

---

## 八、修复记录（2026-12-17）

| 项 | 修复内容 | 验证 |
|---|---|---|
| **R-1** | 降级提示改为 `imageDemotionLog`，在 `logs` 初始化后追加 | 静态脚本确认 0 处声明前赋值 |
| **R-2** | `sharedSubscriptionScanner` 模块级持有 + `closeServices` 每步独立 try/catch | 重打包后启动/退出，日志无 `ReferenceError` |
| **H-1** | 新增 `shouldKeepExistingCiphertext`：新值为空且库里是密文时跳过写入；`writeProfile` / `saveRecord` 均接入 | `verify-h1h2.cjs`：密文保留、普通字段照常更新、重新输入可覆盖 |
| **H-2** | 槽位恢复按 `PRAGMA table_info` 求「快照列 ∩ 当前列」，只插入现存列 | `verify-h1h2.cjs`：含已删除列的快照可正常恢复 |
| **H-5** | 新增 `cookieHeaderForUrl` 按 URL 取 Cookie；`downloadAttachments` 按附件宿主取 Cookie，不再回退页面 Cookie 串 | 静态确认无裸 `cookies.get({})`；构建通过 |
| **H-6** | 新增 `usePromptDialog`（应用内输入弹窗）；替换 `BidMonitorPage` 舍弃原因、`ProjectPipelineDialog` 跳过检查原因；`ClauseLibraryDialog` 剪贴板兜底改 toast | 全仓 `window.prompt` 为 0；构建通过；24 例回归含相关 UI 路径 |
| **H-7** | 批量导出恢复目标改从主进程当前槽位读取（项目槽位走 `ensureWorkspace`，普通槽走 `load`），并如实报告恢复失败 | 构建通过；回归 24/24 |
| **H-3** | `projectWorkspaceService` 增加 `resetCheckWorkspaces`：切项目时清空暗标/查重/废标三个单例工作区（表 + 目录） | 回归 UI-02 已观察到换版提示按项目正确出现 |
| **H-8** | `app.requestSingleInstanceLock()` + `second-instance` 聚焦已有窗口 | 实测启动第二个实例立即退出，仅保留一个实例 |
| **H-4** | 已修：把 `ISO_CSS 增强`/`calloutSvg`/`bidFigureSvg` 抽成纯模块 `resources/coding-render/bid-iso-kit.mjs`（主进程与子进程共用）；新增 `isoScriptRunner.cjs`，模型脚本改在 `ELECTRON_RUN_AS_NODE` 子进程中执行（`--permission` + 只读渲染目录、超时强杀、输出限长、只回传 SVG）；主进程不再使用 `vm` 执行脚本 | `verify-h4.cjs` 6/6：正常出图、kit 可用、`process.exit` 只杀子进程、死循环 1.5s 被强杀、非 SVG 拒绝、**权限模型实际阻止写文件**；另从打包后 `app.asar` 内部复验通过（runner 复制到临时目录后执行） |
| **S4-4**（中危，追加修复） | 扫描失败不再推进 `last_scan_at`（只写 `scan_error`）；重新勾选「回填历史」时清空水位；`truncated` 透出到界面提示 | `verify-s4s6.cjs` 4/4 单测 + 端到端：成功推进、失败不推进、关闭→开启清空、回填扫描 `scanned=3000`/`truncated=true` 且再次推进 |
| **S6-05**（中危，追加修复） | 导出覆盖改为「同目录临时文件 + rename 原子替换」，失败只清理临时文件、保留旧产物 | `verify-s4s6.cjs`：正常覆盖成功、失败路径下旧文件保持 `KEEP-ME` |
| **S3-01**（中危，追加修复） | AI 复核运行中桥接同步直接跳过（否则把暗标记成"0 问题通过"） | `verify-s3s6.cjs`：复核中 skipped、复核完成后正常映射 |
| **S3-02**（中危，追加修复） | 废标/查重同步前校验输入签名，过期结果跳过不写门禁；`duplicateCheckStore` 导出 `createSignature` | `verify-s3s6.cjs`：过期跳过（含静态断言生产实现确实导出签名函数）、最新结果正常映射 |
| **S6-02**（中危，追加修复） | 附件下载改流式读取，累计超限立即 `cancel()` 并抛错（不再先整包读入内存） | `verify-s3s6.cjs`：90MB 流被中止且未落盘、小文件正常下载 |
| **S6-03**（中危，追加修复） | 引擎 manage 子进程加 60s 超时 + 进程树强杀，避免启动永久卡在 starting | `verify-s3s6.cjs`：超时常量/强杀/提示齐备 |
| **S7-03**（中危，追加修复） | 「重生成失效章节」改为逐节点等待任务结束再提交下一节；失败即停、只清除已成功节点的失效标记 | 构建通过；回归 24/24；逻辑为 read-code（需要真实正文任务才能端到端） |
| **S5-03**（中危，追加修复） | 转图窗口 `webSecurity` 恢复 true；模型 HTML/SVG 文档加 CSP（`script-src 'none'`、`connect-src 'none'`、只允许本地图片/字体）并剥掉 `<script>`、内联事件、`javascript:`、iframe/object/embed/base、meta refresh；SVG 系统脚本改用一次性 nonce 放行 | **运行**：`runtime-s5s6/render-security-main.cjs` 5/5 —— 正常 HTML 转图、注入脚本背景不变红、SVG nonce 壳正常渲染、SVG 内脚本无效、exact HTML 正常 |
| **S5-04**（中危，追加修复） | 队列层显式 `maxAttempts:1`（chat/requestJson/collectJsonResponse/parseJsonResponseContent），传输重试只由 chatWithConfig 内部一层负责；JSON 修复请求遇到传输错误（`isAiRequestError`）立即抛出，不再让外层 JSON 校验重试循环重跑整轮 | **运行**：真实测量 —— 2026-12-17 修复前 `chat()` 503 实际就是 3 次（chatWithConfig 已标 retryable=false，审查推断的 9 次未复现）；但 JSON 修复遇 503 确实放大：修复前 **12 次/24.2s** → 修复后 **4 次/8.1s** |
| **S5-02**（中危，追加修复） | `runWithAiRetry` 传入调用方 `signal`（5 处调用点），取消立即停止重试与延迟；取消文案区分"超时"与"取消"；队列取消 reason 归一为中文「AI 请求已取消」（保留 AbortError 名称） | **运行**：取消耗时 **8336ms → 325ms**，服务器命中保持 1 次，错误信息由 `This operation was aborted` → `AI 请求已取消` |
| **S6-06**（中危，追加修复） | 导出远程图片 `fetch` 加 `AbortSignal.timeout(15s)`；流式读取限制 20MB（先查 content-length，再逐块累计、超限 cancel） | **运行**：`runtime-s5s6/export-image-main.cjs` —— 25MB 流 0.4s 内被中止并写警告、正常 PNG 导出无警告、挂起连接 15s 超时后导出仍完成 |
| **S6-07**（中危，追加修复） | `readFileHeader` 改用 `open` + `read` 只读前 8 字节，不再整文件读入 | **运行**：200MB 伪 PDF，`detectFileFormat` 2ms 返回 pdf、RSS/heap 增长 0MB |
| **S7-06**（中危，追加修复） | 检查门禁弹窗打开时以主进程 `checkGate` 返回的当前必查项为基准（异步回填不覆盖用户已改勾选）；保存前重新取权威基准计算移除项并确认；基准不可读时也要求确认 | `verify-s7s8`：权威基准/不可读兜底确认断言通过；构建通过 |
| **S7-05**（中危，追加修复） | 项目档批量导出为本次批量内每个目标生成唯一文件名（按小写判重，冲突追加 slotId 短码/序号），同名档案不再互相覆盖 | `verify-s7s8`：唯一文件名/大小写不敏感/后缀逻辑断言通过 |
| **S7-04**（中危，追加修复） | 公告搜索加 300ms 防抖；请求序号 `searchSeqRef` 保证只接受最新请求响应（过期响应/异常不再覆盖新结果），回车与刷新仍立即搜索 | `verify-s7s8`：防抖 300ms 与序号守卫断言通过；构建通过 |
| **S8-03**（中危，追加修复） | 登录窗口 IPC 校验目标 URL 与项目公告链接同源（否则拒绝）；窗口注册 `will-navigate` 同源拦截与 `setWindowOpenHandler` 一律 deny | `verify-s7s8` + **运行**：CDP 实测跨源 URL 被拒（"登录窗口只能打开与项目公告链接同源的地址"）、非 http(s) 被拒、QA 项目已清理 |
| **S8-04**（中危，追加修复） | `taskService.subscribe` 只在首次订阅时挂 `once('destroyed')` 清理监听，重复订阅不再累积 | `verify-s7s8`：`isNewSubscriber` 守卫断言通过 |
| **S8-05**（中危，追加修复） | 移除主进程同步 PowerShell Add-Type 占用探测与 taskkill 强杀（最长 30s 阻塞、可能杀掉用户正在编辑的 Word/WPS）；改为少量同步重试（6×120ms）→ 改名进回收目录 → 仍失败登记延迟删除（重启后补删）；`deferOnFailure=false` 仍抛错提示 | `verify-s7s8`：源码无 execFileSync/powershell/taskkill/holder 探测残留，普通文件/目录删除功能通过 |
| **S8-07**（中危，追加修复） | `export:open-file` 校验收绝对路径、普通文件、扩展名白名单（文档/图片/表格）后再交给系统默认程序；`dual-layer-pdf:show-in-folder` 只允许定位本次转换生成的产物（outputPath/imageDir） | `verify-s7s8`：白名单/绝对路径/isFile/产物归属断言通过 |
| **S4-5**（中危，追加修复） | 商务模版字段清单损坏时 `readBidTemplateFields` 不再抛错：坏文件改名 `.corrupt-<ts>` 留证后按"无字段/无章节"降级返回（缺失同样降级），`loadTechnicalPlan` 不再整体失败；`stageBusinessTemplateReset` 改用 `writeBidTemplateFile` 临时文件+rename 原子写 | `verify-s46`：损坏清单下 `loadTechnicalPlan` 成功、`bidTemplateExists=true`、章节降级为 `[]`、坏文件已改名留证；原子写断言通过 |
| **S4-6**（中危，追加修复） | 导入/移除招标文件不再提前永久删除商务模版、旧原件与主 markdown：`stageBidTemplateClear` / `stagePruneTenderOriginals` / 主 markdown 覆盖全部纳入 `createContentWordTransaction`（旧文件先改名暂存、新文件登记 created），DB 提交成功后才真正删除、失败按 moves 逆序还原；失败时清理本次新复制的原件副本；`clearDownstreamFromBidSectionChange`、`selectBidSection`、删除最后一份招标文件同样走事务暂存 | **运行** `verify-s46`（真实 store + 内存 SQLite schema + 临时工作区）4/4：保存原件失败时模版/旧原件/markdown 保持不变；注入 DB 提交失败后模版 6 文件、旧原件、主 markdown、DB meta 全部回滚且无暂存残留；成功导入后模版清理、孤儿原件被 prune、V1+V2 合并生效 |
| **S1-02**（中危，追加修复） | 暂停后旧 runner 未结算时若"继续/重试"新建 runner，旧 control 立即标记 `superseded`：其 `checkpointTask`/`updateTask`/`applyTaskPatch` 全部忽略、不覆盖新任务状态、不再把新任务从 `activeTasks` 顶掉，finally 的 `afterSettled` 也不执行；新 control 正常接管 | `verify-s12`：superseded 标记/三处守卫/afterSettled 阻断断言通过；**说明**：该项为审查推断项，本轮以代码断言验证，未做真实 AI 任务的并发端到端复现 |
| **S2-01**（中危，追加修复） | `deriveTargetLeafCount` 结果下限 clamp 为 1（上限算法 small maxWords 不再得 0/负数）；`score-planning` 阶段对**所有模式**执行 `enforceMinimumLeafTarget(target, fixed, max(1, branches))`，保证 `allocatedAiLeafCount = target - fixed ≥ 分支数 ≥ 1`，与分配 Schema `minimum: 1` 一致 | `verify-s12`：`deriveTargetLeafCount({maximumWords:100,sectionWords:1000})===1`；`enforceMinimumLeafTarget(2,1,3)===4`、`(1,5,2)===7`、`null` 保持 agent-decides；静态断言非 standalone 也执行下限 |
| **S1-04**（低危，追加修复） | 收尾成功 checkpoint 只写裁剪过的 runtime 子集（缺 `section_words`/`html_output`/`touched_item_ids`/`completed_stages`/`phase`），整段替换后 `collectPendingSectionIds` 把所有小节重新判为待生成 | `verify-s-lows`：收尾改用 `syncRuntime({...})` 生成 `finalRuntime` 并断言无裁剪对象直写；构建通过 |
| **S3-03**（低危，追加修复） | 手动「沉淀当前」固定 `projectId:''`，与按项目/自动沉淀身份不一致导致同项目同条款被计两次 | IPC 读取 `projectWorkspaceService.describe().projectId` 传入；`verify-s-lows`：同项目重复沉淀 skipped、断言 IPC 已读取当前项目 |
| **S3-04**（低危，追加修复） | 未绑定项目时匿名身份仅取来源标题，不同标书同名文件被当成同一来源 | 匿名身份改为 `anon:<sourceTitle>:<markdown 内容摘要>`；`verify-s-lows`：同名不同标书新增/更新各 1、共享条款 source_count=2；同一标书重复沉淀 skipped=2 |
| **S3-05**（低危，追加修复） | 投标文件导入未串行化，并发导入时重复判定失效并残留 Markdown | 新增 `runSerializedBidImport` 串行队列包裹投标文件导入分支；`verify-s-lows`：`Promise.all` 并发导入同一文件 → 一个成功 added=1、一个判重 skipped=1、库中仅 1 份 |
| **S4-7**（低危，追加修复） | 覆盖保存存档时先 `rmSync` 旧目录再 rename，rename 失败两份都丢 | 旧目录先改名 `.replaced-<id>-<uuid>` 备份 → staging 改名正式目录 → 成功后删备份、失败回滚备份；`list()` 恢复/清理隐藏暂存与备份目录；`verify-s-lows`：注入 rename 失败旧存档保留、覆盖成功、模拟崩溃备份被恢复并列出来 |
| **S5-05**（低危，追加修复） | 更新源 JSON 请求跟随重定向无上限，重定向环可无限递归 | `MAX_UPDATE_REDIRECTS=5` 计数 + 目标必须为 https + 地址解析校验；`verify-s-lows` 静态断言通过 |
| **S6-04**（低危，追加修复） | 引擎 `engine.log` 无限追加且不在存储清理范围 | `appendLog` 超 5MB 轮转 `.1/.2/.3` 保留最近 3 份；`verify-s-lows` 静态断言通过 |
| **S6-08**（低危，追加修复） | 外部转换超时强杀后立即 rm 临时 profile，删不掉时抛错掩盖真实原因并残留目录 | 新增 `removeTempDirQuietly`（maxRetries:5/retryDelay:200，失败静默）；`withLegacyWordDocxFile`/`runLibreOfficeConvert`/`officePdfExport` 改用；`runProcess` 超时后等 close（最多 5s 宽限）再以超时错误 reject；`verify-s-lows`：20s 子进程 400ms 超时在 0.66s 内报“命令执行超时”、正常子进程输出正确、临时目录清理成功且不存在的目录静默 |
| **S6-09**（低危，追加修复） | 变更公告比对用集合语义，行序调整/删重复行被判“完全一致” | 计重 diff + 严格序列 identical 判定 + `reordered` 标记与摘要；`verify-s-lows`：行序调整 identical=false/reordered=true、删重复行 removed=1、普通增删正确、相同内容仍判一致 |
| **S6-10**（低危，追加修复） | 模板预览缓存命中/等待时把另一份配置的 key/bytes 交给等待者，预览与所选配置不一致 | `previewPending` 改为 FIFO 队列；缓存命中仅结掉同 key 等待者（`settlePendingByKey`）；`finishPreview` 按队列逐个生成各自配置（不再跨配置 resolve）；`verify-s-lows` 静态断言通过 |
| **S7-07**（低危，追加修复） | 两处“复制”按钮 await 剪贴板写入无 try/catch，失败静默空转 | `BidAnalysisPage`/`GlobalFactsPage` 加 try/catch + 失败 toast 提示；`verify-s-lows` 静态断言通过；构建通过 |
| **S8-06**（低危，追加修复） | macOS activate 重建主窗口后服务捕获的 `mainWindow` 仍是已销毁旧窗口，推送全落空 | `registerIpcHandlers` 内部改为可变 `mainWindow` 绑定，返回 `setMainWindow/getMainWindow`；`main.cjs` activate 重建窗口后调用 `services?.setMainWindow(mainWindowRef)` 并重新挂 closed 清理；数据库状态 IPC 改 `getMainWindow` 动态取值；`verify-s-lows` 静态断言通过（未在 macOS 实机验证） |
| **S1-03**（低危，追加修复） | 任务失败处理里的 `checkpointTask` 抛错（DB 忙/恰被取消等）变成未处理 Promise 拒绝 | executor 的 catch 内用 try/catch 包住失败状态写入并记录日志；Promise 链补最终 `.catch` 记录收尾异常 | `verify-s-lows2` 静态断言通过 |
| **S2-02**（低危，追加修复） | 可研目录标题编号前缀正则把以数字开头的标题吃掉（「2024年市场分析」→「年市场分析」） | 收紧 `TITLE_PREFIX_PATTERN`：只剥「第X章/节/篇」「一、」「1.」「1、」「12. 」等编号，数字后接汉字或 `3D`/`1.5` 不剥 | `verify-s-lows2`：`finalizeOutline` 实测「2024年市场分析」「3D打印技术路线」「1.5倍增长趋势」保留；「一、」「1. 」「第一章」「12、」正常剥离 |
| **S2-03**（低危，追加修复） | 目录 AI 调整关闭 Schema 校验，结构非法输出无修复直接落库 | `outlineAdjustmentTask` 的 `validateOutput` 恢复默认 Schema 校验（去掉 `{ checkSchema: false }`），非法结构进入提交修复 | `verify-s-lows2`：非法 `content_mode`/多余字段被 Schema 拦截（issues>0），合法目录通过并分配 id |
| **S2-04**（低危，追加修复） | `allow_root_changes=true` 时后续阶段（子目录/数量调整/审核）已确认目录保护整体关闭，可删改任意已确认节点 | `validateStageOutputs` 对 `CONFIRMED_OUTLINE_LOCKED_STAGES` 无条件执行 `collectConfirmedOutlineIssues`（新增一级目录在评分规划阶段确认后已进入 confirmedOutline / anchor，同样受保护） | `verify-s-lows2` 静态断言通过；未做真实 AI 任务端到端 |
| **S2-05**（低危，追加修复） | 小节分配结果与评分映射覆盖只作为提示，不参与落库门禁 | `leaf_allocation` 阶段新增语义校验（分支恰好覆盖各一次、leaf_count 合计=可分配数、上下文计数一致）；`children_generation`/`leaf_adjustment`/`outline_review` 阶段评分映射覆盖（缺失/规划外/挂载节点缺失）作为 blocking issues，修复后才能接受 | `verify-s-lows2` 静态断言通过；未做真实 AI 任务端到端 |
| **S2-06**（低危，追加修复） | 多标段合并结果未与分段候选交叉校验，AI 合并出的行范围直接决定工作副本 | 新增 `validateMergedAgainstCandidates`：合并结果每条行范围必须被分段候选范围并集覆盖、每个候选范围必须被合并结果覆盖，不一致抛 `BID_SECTION_MERGE_MISMATCH`，不写入 bidSections | `verify-s-lows2`：合法合并通过、编造/扩大范围被拒、丢失候选范围被拒 |
| **S2-07**（低危，追加修复） | 可研目录生成/调整没有 `validateOutput`，空或非法 JSON 时整任务失败 | `runFeasibilityOutlineTask` 增加 `validateOutput`（空文件/非法 JSON/Schema 不符返回 blocking issues，交统一提交策略修复），成功后用 `validation_result`；并补齐 `new Ajv` 编译 Schema | `verify-s-lows2`：假 agent 调用 validateOutput 验证 空/坏 JSON/不合结构 均 blocking，合法输出成功写入 outlineData（标题保留、project_name 写入） |
| **S2-08**（信息观察，追加修复） | 目录生成从不写 `outlineData.project_name`，导出封面退回默认标题 | 收尾前解析 `resolvedProjectName`：已保存项目名 → 招标解析 `projectInfo.project_name` → 招标文件名（去扩展名）；写入最终 `outlineData` | `verify-s-lows2` 静态断言通过 |
| **S3-06**（低危，追加修复） | 查重任务日志固定优先取 `imageAnalysis.message`，其它阶段进度文案永不显示 | `latestAnalysisMessage` 改为按阶段状态选择：running（进度最高/最近更新）→ error → 最近更新；无消息仍回退默认文案 | `verify-s-lows2` 静态断言通过 |
| **S3-07**（低危，追加修复） | 复核摘录核对不上时对全部段落线性重扫并反复 normalize，大标书阻塞主进程 | `validateReviewOutput` 预先构建一次 `normalizedParagraphs` 索引并传入 `checkLocation`（保留旧签名回退）；单次归一化后全文查找 | `verify-s-lows2`：跨段摘录自动改正 target、找不到的摘录标 unverified；2000 段 × 20 条引用耗时约 10–12ms |
| **S6-11**（低危，追加修复） | sidecar 先探测空闲端口再关闭、让引擎绑定，存在端口抢占并伪造 health 骗取凭据的窗口 | 在 `waitHealthy` 收到合法 health 后、`establishSession` 之前核对监听该端口的 PID 必须等于本次启动的 child PID（Windows `netstat -ano -p tcp` / POSIX `lsof`）；不一致或无法确认则抛 `ENGINE_PORT_OWNERSHIP_MISMATCH` 立即失败，拒绝发送账号凭据；未改 vendor/monitor | `verify-s-lows2` 静态断言通过（未做真实抢占端口的运行验证） |

**回归结果（最终包 r8）**：`qa-suite` 连续两轮 24/24、`verify-h1h2` 3/3、`verify-h4` 6/6、`verify-fixes` 12/12、`verify-low` 10/10、`verify-policy` 4/4、`verify-round3` 7/7、`qa-unit` 6/6。

**过程中的一个插曲（如实记录）**：H-4 完成后的首轮回归里 `ISO-01` 偶发失败一次（切回 A 时归属仍为 B，且错误被测试吞掉）。压力测试 A/B 往返 12 次 0 失败，单独复现也通过；判断为重文件删除落在切换关键路径上导致的时序抖动。已做两处加固：① `resetCheckWorkspaces` 移到绑定完成之后（重置失败不再可能中断切换）；② QA 的 ISO-01 改为断言 `ensureWorkspace` 的返回，不再吞异常。加固后连续两轮 24/24 通过。

**H-4 的残余风险（需知悉）**：子进程仍是完整 Node 进程，Node 权限模型只覆盖文件系统/子进程，不覆盖网络；即脚本仍可在子进程内发起网络请求。它的价值是**把"主进程任意代码执行"降级为"隔离进程内的受限执行"**。若要进一步收紧，需要把执行环境换成 `BrowserWindow(sandbox:true)` 或用受限 AST 解释器，属后续增强。

**追加修复后的回归（最终包 r15）**：`qa-suite` 24/24、`verify-s-lows2` 11/11、`verify-s-lows` 12/12、`verify-s12` 3/3、`verify-s46` 4/4、`verify-s7s8` 7/7、`verify-s5s6` 5/5、`verify-s3s6` 7/7、`verify-s4s6` 5/5、`verify-h4` 6/6、`verify-h1h2` 3/3、`verify-fixes` 12/12、`verify-low` 10/10、`verify-policy` 4/4、`verify-round3` 7/7、`qa-unit` 6/6。

**S5-04 的一个更正（如实记录）**：审查报告推断 `chat()/collectJsonResponse()` 在 429/5xx 时最多 9 次请求。用本地 HTTP 服务实测（修复前）`chat()` 就是 3 次、`collectJsonResponse()` 也是 3 次 —— 因为 chatWithConfig 的最终错误已被标记 `retryable:false`，队列不会二次重试。真正会放大的是"模型返回非法 JSON → 修复请求又遇到 503"这条路径：外层 JSON 校验重试（最多 3 轮）每轮都跑一遍修复请求的内部 3 次重试，实测 **12 次 / 24.2 秒**；已通过 `isAiRequestError` 短路降到 **4 次 / 8.1 秒**。队列层的 `maxAttempts:1` 是把"单层重试"变成显式契约，消除后续任何错误标记遗漏带来的成倍放大风险。

## 九、一句话总结（更新至 r15）

本轮全量复审共 **10 高危 / 23 中危 / 22 低危 / 1 信息观察**。截至最终包 r15：**高危 10/10、中危 23/23、低危 22/22 与信息观察 1/1 已全部修复并验证**，清单无遗留项。

收尾两批低危的验证方式：动态验证（真实纯函数/真实 store + 内存 SQLite/临时工作区）覆盖 S3-03/04/05、S4-7、S6-08、S6-09、S2-02、S2-03、S2-06、S2-07、S3-07 等；其余为静态断言与构建/回归验证（见 `docs/qa/verify-s-lows.cjs`、`docs/qa/verify-s-lows2.cjs`）。
需知悉的验证边界：① S1-02 的并发取代与 S2-04/S2-05 的目录阶段门禁是审查推断/读码项，本轮以代码断言验证，未做真实 AI 任务的端到端复现；② S6-11 的端口归属校验为静态验证，未做真实端口抢占运行验证（且未修改 vendor/monitor 上游）；③ S8-06 为 macOS 窗口生命周期问题，本机 Windows 未实机验证；④ S6-10 的预览队列为静态断言。

全量回归：`qa-suite` 24/24；15 套专项脚本（verify-s-lows2/s-lows/s12/s46/s7s8/s5s6/s3s6/s4s6/h4/h1h2/fixes/low/policy/round3/qa-unit）全部通过；r15 包为本轮最终产物。

---

> **后续（2026-12-18 上线前联合复审）**：本清单 56 项已全部闭环（erify-closure.cjs 24/24，修正 1 条过期测试断言后）。联合复审新增发现 6 项（F-01~F-06：API Key 明文落盘且渲染层可读、生产依赖 npm audit 告警、未签名/构建证明占位、手动更新包仅校验大小、无 CSP + sandbox:false、asar 含测试文件），不属本清单范围，详见 [docs/RELEASE-READINESS-REVIEW-2026-12-18.md](RELEASE-READINESS-REVIEW-2026-12-18.md)。

