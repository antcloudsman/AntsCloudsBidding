# S4.json — S4-数据层与工作区：sqliteDatabase.cjs / technicalPlanStore.cjs / bidProjectStore.cjs / workspaceSlotStore.cjs / projectWorkspaceService.cjs / agentWorkspaceService.cjs / knowledgeBaseStore.cjs / credentialLibraryService.cjs / subscriptionStore.cjs / subscriptionScanner.cjs / feasibilityReportStore.cjs / templateStore.cjs / textTokenStatsStore.cjs / officialInvoiceStore.cjs（含少量只读旁证：taskLogStore.cjs、checkModuleBridge.cjs、contentGenerationTask.cjs、technicalPlanExport.cjs、knowledgeBaseService.cjs、workspaceSlotIpc.cjs、SubscriptionPanel.tsx）

## [high] S4-1 敏感字段解密失败返回空串，随后整行覆盖写会把密文永久清空
evidence:
  - client/electron/services/credentialLibraryService.cjs:181-184 —     // 能读到密文但当前环境解不开：返回占位而不是把密文当明文展示\n    console.warn('[credential-library] 系统密钥环不可用，无法解密敏感字段');\n    return '';
  - client/electron/services/credentialLibraryService.cjs:188-191 —   } catch (error) {\n    console.warn('[credential-library] 敏感字段解密失败', error?.message || String(error));\n    return '';\n  }
  - client/electron/services/credentialLibraryService.cjs:811-815 —   for (const [property, column] of Object.entries(config.fields)) {\n      values[column] = encryptAtRest(column, record[property], currentPolicy());\n  }\n    const updates = [...Object.values(config.fields), 'updated_at'].map((column) => `${column} = excluded.${column}`);
  - client/electron/services/credentialLibraryService.cjs:145 —   if (!textValue) return '';
  - client/src/features/credential-library/pages/CredentialLibraryPage.tsx:412-413 —     const payload = {\n      record: editor.record,
impact: sensitiveStorage 用 safeStorage（Windows DPAPI 绑当前用户）加密 id_number / legal_representative_id_number / bank_account_number。换机器、换系统用户、或 Linux 无密钥环时 decryptString 抛错或无 store，decryptAtRest 返回 ''（不是错误、只是空白）；页面编辑器拿到空字符串（CredentialLibraryPage.tsx:702 显示 record.idNumber），用户改同事的任一同行字段（例如职位）后保存，saveRecord 用 editor.record 整行回写，ON CONFLICT 更新 config.fields 全部列：空字符串（encryptAtRest 对空值直接返回 ''）覆盖原密文，且磁盘上没有任何备份副本 → 身份证号/银行账号不可恢复的丢失。
fix: 解密失败要区分“字段不存在”和“无法解密”：返回哨兵（或在 load() 结果里给 __undecryptable 标记），saveRecord/saveProfile 对这类列跳过写入；或在 UPDATE 时按列比对“用户是否真的改过该值”，未改则保留原密文（`${column} = CASE WHEN @x IS NULL THEN ${column} ELSE excluded.${column} END`）。
verified: read-code

## [high] S4-2 存档恢复按快照列名直接拼 INSERT：升级后（v30/v47 已删列）旧存档一律恢复失败
evidence:
  - client/electron/services/workspaceSlotStore.cjs:263-264 —           const columns = Object.keys(rows[0]);\n          const sql = `INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map((c) => `@${c}`).join(',')})`;
  - client/electron/services/workspaceSlotStore.cjs:253-259 —       // 只恢复当前库里真实存在的表：缺表（老版本升级/表结构变更）时跳过而不是整体失败\n      const existingTables = new Set(\n      const restore = db.transaction(() => {\n        for (const table of SLOT_TABLES) {\n          if (!existingTables.has(table)) continue;
  - client/electron/services/sqliteDatabase.cjs:1206-1208 —   for (const column of ['use_mermaid_images', 'html_image_types', 'html_image_optimization']) {\n    if (columns.has(column)) {\n      db.exec(`ALTER TABLE technical_plan_generation_config DROP COLUMN ${column}`);
  - client/electron/services/sqliteDatabase.cjs:1153 —   db.exec('ALTER TABLE technical_plan_generation_config DROP COLUMN content_generation_template_id');
impact: 槽位 db.json 是旧版本客户端的整行快照，technical_plan_generation_config 行里带 use_mermaid_images / html_image_types（v47 才删）甚至 content_generation_template_id（v30 删）。当前版本 load() 只做“表存在”判断，不做“列存在”过滤，INSERT 会因列不存在直接报错（已用 SQLite 实测：ERR_SQLITE_ERROR - table t has no column named use_mermaid_images），整个 db.transaction 回滚 → projectWorkspaceService.ensureLoaded 抛错，凡是升级前保存的老存档都无法恢复（文件还在，但应用打不开该项目）。技术方案 meta 被 v25 删除的列（bid_analysis_mode/outline_mode/global_facts_mode 等）同样命中。
fix: 恢复前用 getExistingColumns(table) 把快照列与目标表列求交集后再拼 SQL（缺列交给默认值）；对整表无法恢复（如 CHECK 约束、类型冲突）给出可诊断错误而不是裸 SqliteError。
verified: ran-check

## [high] S4-3 查重/废标/暗标三个单例工作区既不入槽位也不随项目切换清空，会把上一个项目的检查结论记到当前项目
evidence:
  - client/electron/services/workspaceSlotStore.cjs:34-43 — const SLOT_TABLES = [\n  'technical_plan_meta',\n  'technical_plan_generation_config',\n  'technical_plan_generation_bid_tasks',\n  'technical_plan_generation_reference_docs',\n  'technical_plan_bid_items',\n  'technical_plan_outline_nodes',\n  'technical_plan_content_sections',\n  'technical_plan_content_plans',\n  'technical_plan_global_fact_groups',
  - client/electron/services/sqliteDatabase.cjs:434-435 —     CREATE TABLE IF NOT EXISTS duplicate_check_meta (\n      id INTEGER PRIMARY KEY CHECK (id = 1),
  - client/electron/services/workspaceSlotStore.cjs:283-297 —       const planSource = path.join(filesRoot, 'technical-plan');\n      const planTarget = getTechnicalPlanDir(app);\n...\n      const agentSource = path.join(filesRoot, 'agent-task');
  - client/electron/services/projectWorkspaceService.cjs:84-91 —     const created = !workspaceSlotStore.exists(slotId);\n    if (created) {\n      ...\n      resetWorkspace?.();\n    } else {\n      workspaceSlotStore.load(slotId);\n    }
  - client/electron/ipc/index.cjs:388 —     resetWorkspace: () => technicalPlanStore.clearTechnicalPlan(),
  - client/electron/services/checkModuleBridge.cjs:223-226 —     run('blind', () => collectBlind(blindCheckStore));\n    run('rejection', () => collectRejection(rejectionCheckStore));\n    run('duplicate', () => collectDuplicate(duplicateCheckStore));\n    return { results, gate: bidProjectStore.checkGate(projectId) };
impact: duplicate_check_* / rejection_check_* / blind_check_* 是 id=1 单例表，文件落在 workspace/duplicate-check、rejection-check、blind-check 目录，既不在 SLOT_TABLES、也不在 load() 恢复的文件目录里；切换项目时唯一被清空的只有 technical_plan_*（resetWorkspace = clearTechnicalPlan）。因此 enter 项目 B 后，查重/废标/暗标页仍显示 A 的文件与检查结果，而 checkModuleBridge.syncFromModules(projectId=B) 会把它们按 B 的当前招标版本写进 bid_check_run/bid_check_issue（tender_version_id 取 B 的），checkGate 随即放行 → B 项目在“用 A 的文件做检查”的情况下被标为检查完成并允许导出。这正是 P0 想杜绝的串项目事故，只是漏了这三条链路。
fix: 把三张单例表与三个目录纳入槽位快照/恢复（或至少在校验到归属变化时整体重置 check 工作区）；recordCheckRun 记录结果时带上产生结果时的工作区槽位标识，与项目当前 workspace_slot_id 不一致时拒绝写入门禁记录。
verified: read-code

## [medium] S4-4 订阅扫描失败也会推进 last_scan_at，“回填历史公告”因此被永久判定为已完成；截断时静默丢公告
evidence:
  - client/electron/services/subscriptionScanner.cjs:179-181 —       const needsHistory = subscriptions.some((item) => item.includeHistory && !item.lastScanAt);\n      const dateFrom = needsHistory ? '' : toChinaDate(Date.now() - SCAN_OVERLAP_HOURS * 60 * 60 * 1000);\n      const maxPages = needsHistory ? HISTORY_MAX_PAGES : MAX_PAGES;
  - client/electron/services/subscriptionScanner.cjs:188-192 —       } catch (error) {\n        const message = error?.message || String(error);\n        for (const subscription of subscriptions) {\n          subscriptionStore.touchScan(subscription.subscriptionId, { error: message });
  - client/electron/services/subscriptionScanner.cjs:117 —     if (!sidecar) throw new Error('监测引擎未就绪，无法扫描公告');
  - client/electron/services/subscriptionStore.cjs:235-237 —     } else {\n      db.prepare('UPDATE bid_subscription SET last_scan_at=?, scan_error=? WHERE subscription_id=?').run(timestamp, error, subscriptionId);
  - client/src/features/bidmonitor/components/SubscriptionPanel.tsx:67-71 —       const result = await bridge.subscriptions.scanNow();\n      if (result?.error) {\n        showToast(result.error, 'error');\n      } else {\n        showToast(`扫描 ${result?.scanned ?? 0} 条公告，新增 ${result?.matched ?? 0} 条命中`, 'success');
impact: 历史回填是“一次性”语义，判据是 !lastScanAt；但 touchScan 在失败分支（引擎未就绪、超时、搜索报错）同样写 last_scan_at。app 启动即 subscriptionScanner.start()，此时 sidecar 常未就绪，第一次扫描必然抛 '监测引擎未就绪'，于是所有勾了 includeHistory 的订阅当次就把 last_scan_at 置上，此后 dateFrom 永远只剩近 6 小时窗口 —— 用户再也拿不到历史公告，且 saveSubscription 不会重置 last_scan_at，取消/重勾回填也无效。另外 HISTORY_MAX_PAGES(30)×PAGE_SIZE(100) 截断时只有 scanOnce 返回值里的 truncated，UI 只读 error/scanned/matched，超出的公告静默丢弃。
fix: 失败分支只写 scan_error，不写 last_scan_at；历史回填单独记一列（history_backfilled_at / history_cursor）并与例行扫描水位解耦；truncated 时保留水位不推进，返回给 UI 提示“还有历史未回填”并允许继续。
verified: read-code

## [medium] S4-5 商务模版字段清单非原子写入 + 读取不设防：一次坏文件让整个技术方案工作区无法加载
evidence:
  - client/electron/services/technicalPlanStore.cjs:1195 —     fs.writeFileSync(bidTemplateFieldsPath, `${JSON.stringify(blankPayload, null, 2)}\n`, 'utf-8');
  - client/electron/services/technicalPlanStore.cjs:1094-1096 —   function readBidTemplateFields() {\n    return JSON.parse(fs.readFileSync(bidTemplateFieldsPath, 'utf-8'));\n  }
  - client/electron/services/technicalPlanStore.cjs:2148 —       bidTemplateChapterIds: bidTemplateExists ? (readBidTemplateFields().chapters || []).map(chapter => chapter.id).filter(Boolean) : [],
impact: bid-template-fields.json 的其他写入路径都走 writeBidTemplateFile（临时文件 + rename 原子替换，见 technicalPlanStore.cjs:1107-1116），只有 stageBusinessTemplateReset 用裸 writeFileSync 直接覆盖。该处若在中途被强杀/断电/磁盘满，文件变成截断 JSON；而 readBidTemplateFields 没有 try/catch，loadTechnicalPlan 第 2148 行在 bidTemplateExists=true 时无条件解析 → SyntaxError 让 loadTechnicalPlan 整体抛错，技术方案页、桌宠工作区 buildDescriptor（agentWorkspaceService 每次刷新都调 loadTechnicalPlan）全部失败，且没有降级或自愈路径，用户只能手工删文件。
fix: 该处改用 writeBidTemplateFile 原子写；readBidTemplateFields 解析失败时把坏文件重命名留证并按“模版清单不可用/无模版”降级返回，而不是让 loadTechnicalPlan 抛错。
verified: inferred

## [medium] S4-6 导入招标文件先永久删除商务模版与原件，再执行可能失败的落盘与事务：失败即丢已生成产物
evidence:
  - client/electron/services/technicalPlanStore.cjs:2482-2490 —     await runBeforeCommit(options.beforeCommit);\n    clearBidTemplate();\n    cleanupPendingTenderSelection();\n\n    const mergedDocuments = [...existingSourceDocuments, ...addedDocuments];\n    pruneTenderOriginals([
  - client/electron/services/technicalPlanStore.cjs:2520 —         throw new Error(`${item.file_name || '招标文件'}：无法保存 Word 原件，${error.message || error}`);
  - client/electron/services/technicalPlanStore.cjs:2737 —     const transaction = createContentWordTransaction((wordChanges) => {\n      clearDownstreamFromTender(wordChanges);
  - client/electron/services/technicalPlanStore.cjs:1075-1078 —         removeWorkspacePathSync(\n          filePath,\n          (event, payload) => tenderOriginalLogger.write(event, { phase: 'bid-template-cleanup', ...payload }),\n          { deferOnFailure: false },
impact: importTenderDocument 在 DB 事务（2737 才开）之前就调用 clearBidTemplate()，以 deferOnFailure:false 真删 bid-template.docx / fields / blank 底稿 / rule-page-tables.json / base 底稿，随后 pruneTenderOriginals 逐个删除“未引用”的原件（tenderOriginalsDir 里被 Word/WPS 占用时会抛 TENDER_ORIGINAL_CLEANUP_FAILED），再逐份落盘 docx（2520 可抛错）。任一步失败都不会回滚这些删除：用户丢掉了已生成的商务模版与规则页码结果，而 technical_plan_meta 仍指向旧招标文件，状态与磁盘不一致，必须重跑目录/模版提取（AI 任务）才能恢复。
fix: 把 clearBidTemplate / pruneTenderOriginals 也纳入 createContentWordTransaction 的 changes（暂存 → 提交后清理、失败回滚），或把这些破坏性动作移到全部可能失败的步骤之后、DB 提交之前。
verified: read-code

## [low] S4-7 覆盖保存存档时先删旧目录再改名，改名失败会把两份都丢干净
evidence:
  - client/electron/services/workspaceSlotStore.cjs:215-216 —       fs.rmSync(target, { recursive: true, force: true });\n      fs.renameSync(staging, target);
  - client/electron/services/workspaceSlotStore.cjs:218-220 —     } catch (error) {\n      fs.rmSync(staging, { recursive: true, force: true });\n      throw error;
impact: save(slotId) 对同名覆盖是“先 rmSync 旧槽位目录 → renameSync 暂存目录”。一旦 rename 失败（杀毒/索引服务、目录被资源管理器打开、目标卷异常），旧存档已被删除、catch 又把 staging 清空，两份数据同时消失；ensureLoaded 随后以 SAVE_FAILED 阻断切换，用户连“再试一次”的机会都没有（旧的已不在）。窗口很窄但结果不可逆。
fix: 改为 rename(target → target.bak) → rename(staging → target) → 删 target.bak；rename 失败时把 target.bak 改回来，保证任一时刻至少有一份完整存档。
verified: read-code

coverage: 逐行通读：sqliteDatabase.cjs 1-2265（全部，含迁移表 user_version 1-47、schemaHealth 表/列组、applyMigrations/backup/clear）；workspaceSlotStore.cjs 1-320（全部）；projectWorkspaceService.cjs 1-154（全部）；agentWorkspaceService.cjs 1-592（全部）；subscriptionStore.cjs 1-351（全部）；subscriptionScanner.cjs 1-244（全部）；credentialLibraryService.cjs 1-909（全部）；feasibilityReportStore.cjs 1-733（全部）；templateStore.cjs 1-187（全部）；textTokenStatsStore.cjs 1-131（全部）；officialInvoiceStore.cjs 1-21（全部）；bidProjectStore.cjs 1-1107（全部）；knowledgeBaseStore.cjs 1-1225（全部）；technicalPlanStore.cjs 90-2964（除 1-89 头部常量外全部）。旁证只读：taskLogStore.cjs 1-80、checkModuleBridge.cjs 140-229、contentGenerationTask.cjs 2735-2804、technicalPlanExport.cjs 40-119、knowledgeBaseService.cjs 2070-2179、workspaceSlotIpc.cjs 1-106、knowledgeBaseIpc.cjs 1-21、SubscriptionPanel.tsx 55-114、CredentialLibraryPage.tsx 380-459/700-705。另用 node:sqlite 内存库实测“INSERT 含不存在列”必抛 ERR_SQLITE_ERROR（只读脚本，未触碰任何仓库文件与 app 数据库）。
notReviewed: duplicateCheckStore / rejectionCheckStore / blindCheckStore 三个 store 本体（不在分配文件内，只按其单例表定义与 checkModuleBridge 消费方式做了旁证）；sqliteDatabase 里 blind_check / duplicate_check 具体业务字段语义未逐字段核对；agentService 持久会话（piPersistentTaskStore）与 contentGenerationTask 全文未读；渲染层除上述两处未通读。已主动丢弃的候选：migrateRejectionCheckMultiBidDocuments 重命名后索引缺失（追查后发现 813-816 行会在 DROP 旧表后重新建索引，不成立）；export_template_id 指向被 syncSystemTemplates 删掉的系统模板（technicalPlanExport.prepare 已有“请先选择有效的导出模板”显式报错，可恢复，不上报）；technicalPlanStore:2350 / agentWorkspaceService:25 的 html_output.word_sections 未做空保护（所有 runtime 写入方都显式带 word_sections，实际不可达）；toChinaDate 时区偏移符号写反（只会让 date_from 更早、多取不多丢，无有害后果）；切项目时 DELETE technical_plan_tasks 触发 task_logs 清理（注释已声明 task_logs 为运行态不入槽位，属设计取舍）；workspace-slot:remove 后 current.json 悬空（IPC 已禁止删除当前槽位与项目槽位）。

================================================================================

# S5.json — S5-模型与运行时：aiService/agentService/services/agent/*/services/pi/*/officialAccount/officialApiEndpoints/configStore/localImageRender/autoConfirmation/requiredOnlineServices/update/license/donation/noticeMedia*/plugin*/dependency/chromeAsset/utils(ai*,fetchWithRedirect,downloadFile)

## [high] S5-01 Anatomy 构图脚本在 vm.runInNewContext 中执行，但上下文注入了宿主原生对象，模型生成的脚本可逃逸到主进程执行任意代码
evidence:
  - client/electron/services/localImageRenderService.cjs:991 — // 在隔离 VM 上下文中执行 Anatomy iso-kit 构图脚本，编译输出纯静态 <svg> 源码。
  - client/electron/services/localImageRenderService.cjs:1002 — output = vm.runInNewContext(wrapped, {
      kit,
      width,
      height,
      Math,
      Array,
      Object,
      Number,
      String,
      Boolean,
      JSON,
      Map,
      Set,
    }, {
  - client/electron/services/localImageRenderService.cjs:999 — : `(function(kit, width, height) {\n'use strict';\n${source}\n})(kit, width, height)`;
  - client/electron/services/contentGenerationImageTools.cjs:322 — const source = fs.readFileSync(resolveImageWorkspaceFile(workspaceDir, result.source_file), 'utf8');
  - client/electron/services/contentGenerationImageTools.cjs:330 — } else if (result.source_file.endsWith('.iso.js')) {
      rendered = await renderer.renderIsoScriptToPng(source, renderOptions);
impact: 编译进来的 `Math/Array/Object/...` 都是宿主（主进程）的原生对象，因此上下文里的脚本可用 `Object.constructor('return process')()` 拿到宿主 process —— vm 不是安全边界，注释里宣称的“隔离”不成立。`.iso.js` 由 Agent（模型）通过写文件工具落盘，内容来自模型输出，可被上传的招标文件注入；一旦执行即在 Electron 主进程跑任意代码（读写任意文件、加载任意模块、发网络请求），等同于全权限代码执行。我用只读 node 脚本按与此处完全一致的上下文对象做过验证：`escaped` 得到 `object`（宿主 process），`rce` 得到 `node 24.13.0`（探针：E:\Project\_stage\review\__probe_vm_escape.cjs，未修改任何仓库文件）。
fix: 不要用 vm 当沙箱：① 与 HTML 一样放到独立的 BrowserWindow（sandbox:true / nodeIntegration:false / webSecurity:false 收敛）里执行脚本并用 IPC 只回传 <svg> 字符串；② 若必须留在主进程，改为纯解释执行（用受限 AST 白名单求值），且上下文只注入 kit 与纯数据（不含任何宿主构造器/函数），并从 Object.getPrototypeOf 链上剔除 constructor；③ 至少把 .iso.js 列入“不执行、只按 SVG 渲染”的降级路径。
verified: ran-check

## [medium] S5-02 用户取消 AI 请求后仍会重试两次：所有 runWithAiRetry 调用点都没传 signal，取消不生效并额外等约 8 秒
evidence:
  - client/electron/services/aiService.cjs:1594 — result = await runWithAiRetry(() => runWithOperationTimeout(async (signal) => {
  - client/electron/utils/aiRetry.cjs:200 — if (options.signal?.aborted || attempt >= maxAttempts || !isRetryableAiRequestError(error)) {
  - client/electron/utils/aiRetry.cjs:137 — if (isAbortLikeError(error)) {
    return true;
  }
  - client/electron/utils/aiRetry.cjs:208 — await delay(delayMs, options.signal);
  - client/electron/services/aiService.cjs:1632 — errorMessage = error.name === 'AbortError'
impact: chatWithConfig 把取消信号当作 runWithOperationTimeout 的 parentSignal，但外层 runWithAiRetry 没收到 options.signal（agentService/aiService 里 9 处调用全是 `runWithAiRetry(() => ...)`），且 isAbortLikeError 被判为可重试。于是用户取消（如正文批量生成 contentGenerationAiBatch.cjs:35 传 guard.signal）后：fetch 立刻以 abort 失败 → 仍按 3s、5s 间隔再发两次必然立即失败的重试，约 8 秒后才把错误抛出；这段时间还占着文本并发队列槽位。因为抛出的 AbortError 命中 line 1632 分支，界面提示会变成“AI 请求超时（600 秒）”，与用户实际的取消操作不符。
fix: runWithAiRetry 的每个调用点都传 { signal }（或把 parentSignal 一并传入并在 delay 里监听 abort）；把“超时 abort”和“用户取消 abort”区分开（例如超时 abort 用专用 reason 再判可重试）；取消时直接以 signal.reason 抛出，不要走 line 1632 的超时文案。
verified: inferred

## [medium] S5-03 本地转图窗口 webSecurity:false + file:// 加载模型生成的 HTML，页面可读取本机文件并外发
evidence:
  - client/electron/services/localImageRenderService.cjs:98 — webSecurity: false,
  - client/electron/services/localImageRenderService.cjs:1034 — fs.writeFileSync(tempFile, html, 'utf-8');
  - client/electron/services/localImageRenderService.cjs:1080 — win.loadURL(fileUrl).catch((error) => {
  - client/electron/services/contentGenerationImageTools.cjs:327 — rendered = await renderer.renderHtmlToPng(source, renderOptions);
impact: 正文配图的 HTML 是模型写进工作区的（contentGenerationImageTools 读 result.source_file），可被招标文件内容提示注入。它被写入 %TEMP% 并以 file:// 原源加载，且该窗口关闭了 webSecurity —— 此时 file:// 页面可用 fetch/XHR 读取其他 file:// 路径（nodeIntegration/sandbox 只在防 Node，不防同源策略被关掉）。注入的 HTML 因此能读 config.json（含各服务商 API Key 明文）等本机文件并用 <img>/fetch 发往外部地址。触发条件：出现带脚本的 HTML 配图（正常生成也可能带 <script>）。
fix: 只对纯静态 HTML 关闭 webSecurity，或改成：脚本执行前用 CSP（default-src 'none'; img-src file: data:; style-src 'unsafe-inline'）限制资源来源、剥离 <script> 与 on* 属性后再写临时文件；图片资源改为预先把工作区图片转成 data: URL 内联，从而保持 webSecurity: true。
verified: inferred

## [medium] S5-04 文本请求存在两层独立重试：队列 3 次 × 内部 3 次，持续 5xx/429 时最多发 9 次请求
evidence:
  - client/electron/services/aiService.cjs:2659 — function enqueueTextRequest(request, runner, options = {}) {
    return textRequestQueue.enqueue(bindAiRequestActivity(runner), {
      scopeId: getQueueScopeId(request),
      signal: options.signal,
      maxAttempts: options.maxAttempts,
    });
  - client/electron/services/aiService.cjs:2676 — async chat(request) {
      return enqueueTextRequest(request, () => {
        const config = configStore.load();
        return chatWithConfig(app, config, request);
      }, { signal: request?.signal });
  - client/electron/utils/aiRequestQueue.cjs:152 — maxAttempts: Math.max(1, Math.floor(Number(options.maxAttempts) || AI_REQUEST_MAX_ATTEMPTS)),
  - client/electron/utils/aiRetry.cjs:1 — const AI_REQUEST_MAX_ATTEMPTS = 3;
  - client/electron/services/aiService.cjs:2688 — signal: request?.signal,
        // Pi Session 保留回合级原生重试，本队列只负责统一调度和并发控制。
        maxAttempts: 1,
impact: chat()/collectJsonResponse()/parseJsonResponseContent() 未传 maxAttempts，队列自身按 3 次重试；而 runner 里的 chatWithConfig / collectJsonResponseWithConfig 内部又用 runWithAiRetry 再重试 3 次。命中 429 或持续 5xx 时单次业务调用最多发出 9 次真实请求（内部间隔 3s+5s，队列再 3s+5s），放大约 3 倍的额度消耗并把失败等待拉到 16 秒以上；对按次计费/限流的官方与第三方模型都是实质影响。runAgentChatCompletion 显式写了 maxAttempts: 1（注释也点明“保留原生重试”），说明这条叠加是遗漏而非设计。
fix: 让重试只留一层：统一在队列层重试（chat/collectJson 传 maxAttempts，并把 chatWithConfig 内部的 runWithAiRetry 换成单次执行），或反过来让队列 maxAttempts 默认 1 并保留内部重试；另建议对 429 读取 Retry-After 而不是固定 3s/5s。
verified: read-code

## [low] S5-05 更新源 JSON 请求跟随重定向没有次数上限，重定向环会无限递归请求
evidence:
  - client/electron/services/updateService.cjs:130 — if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume();
        requestJson(new URL(response.headers.location, url).toString(), label, headers).then(resolve, reject);
        return;
      }
  - client/electron/services/updateService.cjs:152 — request.setTimeout(10000, () => {
      request.destroy();
      reject(new Error('请求超时'));
    });
impact: 同目录 utils/downloadFile.cjs 有 MAX_REDIRECTS=5，但这条更新检查路径每跳都重新起一个新请求且无任何计数，单元超时（10s）只能终止当前这一跳。若 GitHub API（或中间代理/DNS 劫持）返回指向自身的 302，检查更新会一直递归下去：持续发起网络请求、不断累积挂起的 Promise 与递归栈，直到进程异常。触发条件是服务端/中间件返回重定向环，属于低概率但可复现的挂死。
fix: 给 requestJson 加与 downloadFile 一致的 redirectCount 参数与上限（例如 5），超限 reject；顺带对返回体做长度上限或改用一次 fetch+redirect:'follow' 由运行时统一限制跳数。
verified: read-code

coverage: 完整通读（逐行）：utils/fetchWithRedirect.cjs(24)、utils/downloadFile.cjs(110)、utils/aiRetry.cjs(223)、utils/aiRequestQueue.cjs(240)、utils/aiHttpError.cjs(139)、utils/aiRawLog.cjs(147)；services/autoConfirmationService.cjs(126)、requiredOnlineServices.cjs(84)、configStore.cjs(689)、updateService.cjs(615)、licenseService.cjs(590)、pluginService.cjs(733)、pluginContext.cjs(218)、noticeMediaCacheService.cjs(174)、noticeMediaResponse.cjs(52)、officialApiEndpoints.cjs(23)、dependencyService.cjs(178)、chromeAssetService.cjs(198)、officialAccountService.cjs(714)、agentService.cjs(875)；services/pi/piUserQuestionTool.cjs(71)、piTaskFailureTool.cjs(108)；ipc/configIpc.cjs(32)。重点跳读：aiService.cjs 约 1200/2970 行（80-320、330-500、490-690、1040-1140、1140-1430、1470-1535、1540-1780、2600-2880）、localImageRenderService.cjs 约 470/1387 行（1-180、960-1030、1029-1160、1159-1390）、piRuntimeService.cjs 约 520/2024 行（60-240、588-670、700-940）、agentToolEnvironment.cjs 1-200。另按关键符号 grep 核对了 runWithAiRetry/runWithOperationTimeout/createAiRequestQueue/downloadFile/vm.runIn/image_model_profiles/autoConfirmationService 的全部调用点。
notReviewed: aiService.cjs 的 ComfyUI 生图段（约 2100-2600）与 690-1040 的 JSON/文本解析段只做了符号级检索未逐行；agent/agentOpenAiProxy.cjs(1400) 仅 grep 超时与 abort 相关行（其本身已有 15min 正常请求/5min 流空闲超时与 client abort 绑定）；agent/agentToolEnvironment.cjs 200-992（自写 shim 命令实现）只读了前 200 行；agentRuntimeAnalytics.cjs、piEnvironment、piJsonValidationTool、piOpenXmlTool(752)、piParallelSearchTools、piPersistentTaskStore、piPrimarySessionStore、piRetryErrorNormalizer、piSelfCheckService(1033)、piSessionFactory、piStageLoopGuard、piStallDiagnosis、piSubmissionPolicy、piSummaryControl、piWorkspaceBaseline、utils/aiBatchGuard、aiLog、aiRequestActivity、aiSourceExtraction、donationService 未读（时间预算）；pluginService 的市场下载/上报路径因 PLUGIN_MARKET_URL='' 已死代码未深挖；adm-zip 抽取路径投毒已核对 node_modules/adm-zip@0.6.0 的 Utils.sanitize 有前缀校验，故未列为问题。

================================================================================

# S6.json — S6 导出转换与文件：exportService.cjs, batchExportService.cjs, technicalPlanExport.cjs, exportFormatDefaults.cjs, systemExportTemplates.cjs, doc2markdown/convert.mjs, fileService.cjs, documentParseErrors.cjs, openXmlHelperService.cjs, dualLayerPdf/*, storageSpaceService.cjs, storageCleanupService.cjs, diagnosisSourceService.cjs, tenderAttachmentService.cjs, tenderAttachmentRenderer.cjs, tenderImpactService.cjs, bidMonitorSidecar.cjs, knowledgeBaseService.cjs（只读审查，未修改仓库、未运行应用）

## [high] S6-01 附件下载把默认 session 中所有域名的 Cookie 拼进同一个请求头，跨站泄漏会话凭据
evidence:
  - client/electron/services/tenderAttachmentRenderer.cjs:178 — const cookies = await win.webContents.session.cookies.get({});
  - client/electron/services/tenderAttachmentRenderer.cjs:182 — cookieHeader = cookies（.filter(...).map((item) => `${item.name}=${item.value}`).join('; ')，185 行）
  - client/electron/services/tenderAttachmentService.cjs:96 — ...(safeCookie ? { cookie: safeCookie } : {}),
impact: 渲染公告页的隐藏窗口未指定 partition（默认 session，见 tenderAttachmentRenderer.cjs:85-97），cookies.get({}) 不带 url 过滤，返回该 session 里**全部域名**的 Cookie；随后 downloadOne 把这个整串 Cookie 头部发给附件所在的任意主机。触发条件：用户先渲染过任一公告页（该页 Cookie 落进默认 session），再点下载；只要附件 URL 指向第三方/被篡改的地址（页面里的 href 是任意外链，normalizeHrefs 只校验 http(s)），对方就会收到其他站点（含已登录的政务/交易平台）的 session Cookie，等价于跨站会话凭据外泄。
fix: 给 cookies.get 传 { url: pageUrl, session: ... } 只取目标站点 Cookie，或用 session.cookies.get({ url }) 逐主机取；下载时再按 attachment.url 的 origin 过滤一遍，禁止把所有域 Cookie 拼进一个头。
verified: read-code

## [medium] S6-02 附件下载先把整个响应读进内存再判大小上限，缺失/伪造 content-length 时可打爆主进程内存
evidence:
  - client/electron/services/tenderAttachmentService.cjs:108 — const buffer = Buffer.from(await response.arrayBuffer());
  - client/electron/services/tenderAttachmentService.cjs:110 — if (buffer.length > MAX_FILE_BYTES) {（检查发生在整包读完之后）
  - client/electron/services/tenderAttachmentService.cjs:103 — const contentLength = Number(response.headers.get('content-length') || 0);（缺失时按 0 处理，104 行判断不生效）
impact: 当响应没有 content-length（chunked）或服务端给出偏小/伪造值时，会先把整个附件读进内存，之后才比较 MAX_FILE_BYTES(80MB)；下载在 Electron 主进程里执行，单个超大文件或慢速无限流响应即可造成主进程内存暴涨/崩溃（且无法在超时内中断——AbortSignal.timeout 只作用于请求，读 body 阶段同样受它限制，但内存已按块累积）。
fix: 改为流式：用 response.body.getReader() 逐块累加，累计超过 MAX_FILE_BYTES 立即 cancel() 并抛错；无 content-length 时的上限检查必须在读循环里做。
verified: read-code

## [medium] S6-03 监测引擎 manage 子进程（建账号/重置密码）无超时无强杀，挂起时整个引擎启动永久卡在 starting
evidence:
  - client/electron/services/bidMonitorSidecar.cjs:278 — ], { cwd: monitorRoot, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  - client/electron/services/bidMonitorSidecar.cjs:282 — proc.once('error', (error) => resolve({ ok: false, output: `${output}${error.message}` }));（只有 error/exit 两个出口，没有计时器、没有 kill）
  - client/electron/services/bidMonitorSidecar.cjs:386 — if (startPromise) return startPromise;
impact: 土地次启动（账号不存在 → login 401）与密码被重置（401/429）都会走 establishSession → provisionAccount → runManage。若 manage 子进程因数据库锁、等待输入、杀毒拦截而永不退出，start() 永不 settle，startPromise 也不清空：状态停在 'starting'，此后所有 request/searchNotices/getSession 都永远 await 同一个 promise，界面无报错、只能重启软件。
fix: runManage 里加超时（如 60s）+ 超时 proc.kill() 并 resolve({ok:false,output:'账号准备超时'})；provisionAccount 复用 runProcess 的进程树强杀逻辑。
verified: read-code

## [low] S6-04 引擎日志 engine.log 只用 appendFileSync 无限追加，且不在存储清理的扫描范围内
evidence:
  - client/electron/services/bidMonitorSidecar.cjs:179 — fs.appendFileSync(path.join(logDir, 'engine.log'), chunk, 'utf-8');
  - client/electron/services/bidMonitorSidecar.cjs:177 — const logDir = path.join(state.dataHome, 'logs');（dataHome = userData/bidmonitor，见 124 行）
  - client/electron/services/storageSpaceService.cjs:265 — collect: async () => (await listChildren(logsDir)).filter(...)（只扫 userData/logs，不含 userData/bidmonitor/logs）
impact: 引擎 stdout/stderr 每块都整段追加到 engine.log，无轮转、无上限；存储空间页的“其他诊断日志”只 stat userData/logs，userData/bidmonitor/logs 永远不被统计也不被清理。长时间开着监测/采集时该文件只增不减，占用磁盘且无法通过界面回收。
fix: appendLog 里按大小（如 5MB）轮转 engine.log.1..N 并保留最近 N 份；或把 bidmonitor/logs 纳入 storageSpaceService 的 developer-logs 收集范围。
verified: read-code

## [medium] S6-05 导出直接 writeFileSync 到用户目标路径：覆盖时先截断旧文件，写入中途失败会同时丢旧产物并留下损坏 docx
evidence:
  - client/electron/services/exportService.cjs:2828 — if (fs.existsSync(targetPath) && !allowOverwrite) {（overwrite=true 时跳过冲突检查，直接落到同一路径）
  - client/electron/services/exportService.cjs:2869 — fs.writeFileSync(targetPath, buildResult.buffer);
  - client/electron/services/exportService.cjs:2888 — if (repairable && !writingOutput) return handOverFailure(...);（writingOutput=true 后不再走修复分支，异常直接抛）
impact: writeFileSync 以 'w' 打开即截断；overwrite=true 的批量/静默导出会把上一次成功导出的 docx 先清空。若写入过程中磁盘满、被杀毒/同步盘拦截或被中断，返回失败但目标路径上留下半个文件，用户既失去旧版导出物也拿不到可打开的文档（同目录无备份）。
fix: 写到 targetPath 同目录的临时文件（`${targetPath}.tmp-${pid}`），成功后 fs.renameSync 覆盖目标；失败则删除临时文件并保留原文件。
verified: read-code

## [medium] S6-06 构建 Word 时远程图片 fetch 无超时、无大小上限，可让一次导出无限挂起或吃满内存
evidence:
  - client/electron/services/exportService.cjs:1569 — const response = await fetch(url);
  - client/electron/services/exportService.cjs:1574 — return { buffer: Buffer.from(await response.arrayBuffer()), type };
  - client/electron/services/exportService.cjs:1630 — loaded = await loadImageWithRetry(node.url, context, options.loadRetry);
impact: 走 buildDocxResult 的导出（非 technical-plan 的目录/Markdown 导出，payload 里含 http(s) 图片时）会同步 await 一个既不传 signal 也不限长度的 fetch。图片主机不响应时整个导出无限期卡住（无进度、无失败、用户只能杀进程）；对方返回超大文件时主进程内存直接翻倍。
fix: fetch(url, { signal: AbortSignal.timeout(...) }) 并检查 content-length / 用读循环限制图片字节数（如 20MB），超限按“图片无法导出”降级为文字提示。
verified: read-code

## [medium] S6-07 格式嗅探把整个文件读进内存只为取前 8 字节，随后 PDF/DOCX 解析再整读一次
evidence:
  - client/electron/services/doc2markdown/convert.mjs:173 — const buffer = await readFile(inputPath);
  - client/electron/services/doc2markdown/convert.mjs:174 — return buffer.subarray(0, bytes);
  - client/electron/services/doc2markdown/convert.mjs:567 — const buffer = await readFile(inputPath);（convertPdfFile 再整读一次）
impact: detectFileFormat 在每次导入（招标文件、知识库文档、暗标文件）都会 readFile 整个文件，只为比较头部；之后 convertPdfFile/convertDocxFile 又把同一文件整读一次，pdf.js 还会再复制一份 Uint8Array。导入几百 MB 的招标 PDF 时峰值内存约为文件大小的 3~4 倍，运行在主进程，容易触发 OOM 或长时间 GC 卡顿。
fix: 用 fs.open + read(8 字节) 只读头部（或 fs.createReadStream 读首块）；把已读到的 buffer/stream 传给后续解析阶段复用，避免重复整读。
verified: read-code

## [low] S6-08 外部转换超时强杀后立刻 rm 临时 profile/工作目录：删不掉时抛错掩盖真实原因，并残留目录
evidence:
  - client/electron/services/doc2markdown/convert.mjs:1415 — await runProcess(soffice, args, { timeoutMs: 180000 });（超时分支 killProcessTree 后立即 reject，未等待进程退出，见 1439-1447 行）
  - client/electron/services/doc2markdown/convert.mjs:1417 — await rm(profileDir, { recursive: true, force: true });（finally 内未 catch）
  - client/electron/services/dualLayerPdf/officePdfExport.mjs:136 — await rm(profileDir, { recursive: true, force: true });（同一模式）
impact: soffice 被 taskkill 强杀时文件句柄尚未释放，finally 里的 rm 很容易拿到 EBUSY/EPERM；Node 的 rm 在 maxRetries=0 时直接 reject，于是调用方拿到的是删除失败错误而不是“转换超时”（withLegacyWordDocxFile 1096 行同样问题），用户看到的提示与真实原因不符；被 kill 的进程残留 profile 目录长期堆在系统临时目录里无人清理。
fix: rm 用 { recursive:true, force:true, maxRetries:5, retryDelay:200 } 并 .catch(() => {})（清理失败只记日志，不改写真实错误）；超时分支在 reject 前 await 进程真实退出（或先等 close 事件再删目录）。
verified: inferred

## [low] S6-09 变更公告比对用集合语义，行序调整或删掉一条重复行会被判成“两版完全一致”
evidence:
  - client/electron/services/tenderImpactService.cjs:49 — const removed = previousLines.filter((line) => !nextSet.has(line));
  - client/electron/services/tenderImpactService.cjs:50 — const added = nextLines.filter((line) => !previousSet.has(line));
  - client/electron/services/tenderImpactService.cjs:128 — const identical = removed.length === 0 && added.length === 0;
impact: 比对只看“行集合”不看顺序与重复次数：新版把章节顺序调整（同样的行只是换了位置），或删掉 3 条相同行中的 1 条，removed/added 都会是空数组，identical=true → 界面直接给出“两版招标正文一致，通常无需重做”。用户可能因此跳过对澄清/更正版的复核。
fix: 用按行 LCS/Myers diff（或至少比对 (line,index) 序列并统计重复行数），identical 判定改为“序列完全相同”；行序或计数不同时必须 needsRework=true 并给出差异定位。
verified: read-code

## [low] S6-10 模板预览缓存命中时，把另一份配置的 key/bytes 交给正在等待的配置，预览内容与所选配置不一致
evidence:
  - client/electron/services/openXmlHelperService.cjs:522 — settleSupersededPreview({ key, ...cached });
  - client/electron/services/openXmlHelperService.cjs:560 — superseded.resolve(result);
  - client/src/features/export-format/pages/ExportFormatPage.tsx:1717 — renderedKeyRef.current = requestKey;（随后 1722 用 result.key 存 preview，1724 保存 result.bytes）
impact: previewPending 里排队的是配置 B，而来电的请求是配置 A 且命中缓存：B 的 promise 被 resolve 成 A 的 { key, bytes }。页面侧不看 key 是否等于本次 requestKey，只把 renderedKeyRef 记成 B、把文档存成 A，并 appliedConfigRef 记为 B；之后按 B 做的增量预览是打在 A 的文档基线上，用户看到/微调的是与当前选中模板不符的样张。触发条件：连续快速切换模板配置，且切回一个已缓存过的配置。
fix: settleSupersededPreview 只用于“同 key”的情况；缓存分支不要结掉 previewPending（让它继续排队或直接重新生成），或给 resolve 值带上 requestedKey 并由调用方校验 key 一致后再采用。
verified: inferred

## [low] S6-11 sidecar 先用 net 探测空闲端口并关闭，再让引擎去绑定，存在端口竞争窗口
evidence:
  - client/electron/services/bidMonitorSidecar.cjs:191 — server.listen(0, '127.0.0.1', () => {
  - client/electron/services/bidMonitorSidecar.cjs:193 — server.close(() => resolve(port));
  - client/electron/services/bidMonitorSidecar.cjs:402 — const port = await findFreePort();（404 行随后才 spawn 引擎去占用该端口）
impact: 端口在 server.close() 之后就已释放，引擎真正 bind 前本机任何进程都可能抢占：正常进程抢到 → 引擎启动失败，用户在 90s 健康检查超时后才看到错误；更极端情况下本地恶意进程先响应 /api/health（伪造 {app:'bidmonitor-workbench'}，该字段是源码里的固定字符串）即可通过 waitHealthy，从而在 establishSession 里收到引擎账号密码。
fix: 由引擎自己绑定 0 端口并把实际端口写回（或通过 stdout/文件回报），避免探测-释放-再绑定的 TOCTOU；退一步可在 waitHealthy 后再用随机 nonce（写在命令行/env 里）校验对端身份。
verified: inferred

coverage: 逐行通读：batchExportService.cjs(1-143)、technicalPlanExport.cjs(1-363)、exportFormatDefaults.cjs(1-302)、systemExportTemplates.cjs(1-306)、fileService.cjs(1-889)、documentParseErrors.cjs(1-88)、openXmlHelperService.cjs(1-825)、storageSpaceService.cjs(1-400)、storageCleanupService.cjs(1-150)、diagnosisSourceService.cjs(1-43)、tenderAttachmentService.cjs(1-221)、tenderAttachmentRenderer.cjs(1-240)、tenderImpactService.cjs(1-166)、bidMonitorSidecar.cjs(1-523)、dualLayerPdf/{dualLayerPdfService 1-315, pdfWriter 1-288, workerWindow 1-76, workerPreload 1-43, officePdfExport 1-204}；exportService.cjs 读了 1-400/1504-1743/2578-2941 并对其余函数做索引；doc2markdown/convert.mjs 读了 1-230/566-605/1060-1140/1390-1652 并对全部函数做索引；knowledgeBaseService.cjs 读了 23-92/1160-1350/1488-1517/2140-2321 并定向 grep 关键路径。跨文件核对：ipc/bidProjectIpc.cjs(180-259)、taskService.cjs(150-194,355-415,startManagedTask/getActiveTaskConflict)、utils/silentFileLog.cjs(全文)、utils/developerLog.cjs(1-70)、ExportFormatPage.tsx(1690-1759)。
notReviewed: exportService.cjs 的 docx 排版主体（400-1504、1743-2578，约 2000 行）只抽查未逐行；knowledgeBaseService.cjs 其余约 1900 行（AI 分段/匹配/块合并、删除与级联）只按函数索引与关键路径抽查；convert.mjs 230-566、605-1060（Excel 渲染、PDF 表格重建）未逐行读；dualLayerPdf 的渲染侧（src 里的 dual-layer-pdf-worker 实现）与 pdfjs 页面生成逻辑未读；tenderAttachmentRenderer 的 UI 调用方（BidMonitorPage 附件选择/下载流程）未读。未运行应用、未执行 npm/构建、未写数据库，所有结论均来自代码阅读，标 inferred 的需运行时条件。

================================================================================

# S7.json — S7-渲染层A：client/src/features/bidmonitor/**、client/src/features/technical-plan/**、client/src/features/settings/**、client/src/features/project-archive/**、client/src/app/**、client/src/components/**（effect 依赖与竞态、过期响应、轮询清理、列表详情同步、表单边界、弹窗状态、IPC 失败后的界面状态）

## [high] S7-01 Electron 渲染层不支持 window.prompt：商机「舍弃」动作完全失效且无任何提示，导出兜底与核对清单复制同源
evidence:
  - client/src/features/bidmonitor/pages/BidMonitorPage.tsx:479 — const input = window.prompt('舍弃原因（必填，会记入项目事件）', '');
  - client/src/features/bidmonitor/pages/BidMonitorPage.tsx:471 — const handleTransition = async (project: BidProject, item: BidProjectAction) => {
  - client/src/features/bidmonitor/pages/BidMonitorPage.tsx:1026 — onClick={() => void handleTransition(project, item)}
  - client/src/features/bidmonitor/components/ProjectPipelineDialog.tsx:356 — const input = window.prompt(
  - client/src/features/bidmonitor/components/ClauseLibraryDialog.tsx:127 — window.prompt('复制下面的核对清单：', text);
impact: Electron 的渲染进程不实现 window.prompt，调用会直接抛出 “prompt() is and will not be supported”。BidMonitorPage 的 window.prompt 位于 try 块之外（try 从第 488 行开始），异常变成未处理的 Promise rejection：用户点「舍弃」后界面毫无反应、没有 toast、项目状态不变，而舍弃是 P0 状态机里唯一的弃标出口。ProjectPipelineDialog.handleExport 中的 window.prompt 在 try 内，因此会在门禁未通过时把“prompt() is and will not be supported”当作导出失败原因展示，导致该路径永远无法填写跳过原因、无法导出（触发条件：已导出过一次使 exportStep=done，随后门禁被新问题打成未通过 -> 按钮仍可点）。ClauseLibraryDialog 的剪贴板失败兜底同样会抛错。全仓库 grep 只有这 3 处 window.prompt，preload.cjs 里没有任何 prompt polyfill。
fix: 删掉 window.prompt，改用应用内 AppDialog + 受控 textarea 收集原因（舍弃原因必填校验、跳过检查原因必填校验都在弹窗内做），或在 preload 里用 ipcRenderer 同步/异步实现一个替代 prompt API。
verified: inferred

## [high] S7-02 项目档批量导出把当前工作区留在“最后一个被导出的存档”上：恢复依赖页面内 loadedSlotId，进入页面即为空
evidence:
  - client/src/features/project-archive/pages/ProjectArchivePage.tsx:191 — const restoreTo = loadedSlotId;
  - client/src/features/project-archive/pages/ProjectArchivePage.tsx:203 — await bridge.load(slot.slotId);
  - client/src/features/project-archive/pages/ProjectArchivePage.tsx:232 — if (restoreTo) {
  - client/src/features/project-archive/pages/ProjectArchivePage.tsx:60 — const [loadedSlotId, setLoadedSlotId] = useState('');
  - client/electron/ipc/workspaceSlotIpc.cjs:75 — if (current?.slotId && current.slotId !== id) {
impact: 批量导出循环里对每个勾选档案调用 workspace-slot:load，该 IPC 会用槽位数据整体替换当前工作区（DELETE+INSERT 全部技术方案表并替换文件目录）。循环结束后只有 restoreTo 有值才恢复，而 restoreTo 来自组件内 loadedSlotId——它初始为 ''，只有用户“本次访问页面里点过载入”才会被赋值，从未从后端 current.json 初始化。因此典型路径是：打开“项目档”页（loadedSlotId=''）→ 勾选若干档案 → 批量导出 → 结束时当前工作区=最后一个被导出档案的内容，用户自己的在编项目被换掉；技术方案页仍持有旧项目的内存状态，后续保存/生成会落到别的项目数据上（串项目）。主进程的自动保存只在 current.slotId 非空时触发（workspaceSlotIpc.cjs:75），current 为空（如从未载入过存档）时连这份兜底也不存在。另外「载入」按钮（第 369 行）也在没有任何确认弹窗的情况下直接替换工作区。
fix: 批量导出前用 workspaceSlots 提供当前槽位（或由主进程在 batchExport 内部完成 save→load→restore），恢复目标不要用页面局部状态；「载入」前增加确认（含“当前工作区将先自动保存/未保存内容会丢失”提示）。
verified: read-code

## [medium] S7-03 「重生成失效章节」循环串行提交单节重生成，后端在正文任务运行中直接拒绝：实际只重做第一个章节
evidence:
  - client/src/features/bidmonitor/pages/BidMonitorPage.tsx:650 — for (let index = 0; index < stale.length; index += 1) {
  - client/src/features/bidmonitor/pages/BidMonitorPage.tsx:653 — await tasksBridge.startContentGeneration({ regenerate: true, targetItemId: node.nodeId });
  - client/electron/services/taskService.cjs:1981 — if (sectionRegeneration && isActiveTaskStatus(activeTasks.get('content-generation')?.status)) {
  - client/electron/services/taskService.cjs:1982 — throw new Error('当前正文任务正在执行，请等待完成后再修改小节');
impact: 第一次 startContentGeneration 成功后正文任务立即进入 running；第二次循环立刻被 taskService 的 sectionRegeneration 守卫拒绝并抛错，循环中断到 catch，用户只看到“重生成失效章节失败”的错误 toast。此时第 1 个章节已经在后台重做，但 clearStale 没有执行、失效标记仍留在页面上，界面表现为“整批失败”，实际却是部分执行——既误导用户又让后续重试重复生成第一节。启用 AI 调整时更糟：taskService.cjs:1971 会先以“已启用 AI 调整”拒绝第一个请求，整批一个都没跑。
fix: 要么在主进程新增“批量按节点重生成”入口（排队串行执行到任务完成），要么前端逐节点等待任务结束（监听 onTaskEvent 到 success/error 再提交下一个），失败时不要静默丢弃已完成项、也不要无条件 clearStale。
verified: read-code

## [medium] S7-04 公告关键词输入每敲一个字符就发一次搜索 IPC，且无请求序号：慢的旧响应会覆盖新结果
evidence:
  - client/src/features/bidmonitor/pages/BidMonitorPage.tsx:185 — }, [bridge, ready, query, noticeType, recentDays, showToast]);
  - client/src/features/bidmonitor/pages/BidMonitorPage.tsx:187 — useEffect(() => {
  - client/src/features/bidmonitor/pages/BidMonitorPage.tsx:189 — void loadNotices(0);
  - client/src/features/bidmonitor/pages/BidMonitorPage.tsx:177 — setResult(data);
  - client/src/features/bidmonitor/pages/BidMonitorPage.tsx:783 — onChange={(event) => setQuery(event.target.value)}
impact: loadNotices 的 useCallback 依赖 query/noticeType/recentDays，而第 187 行的 effect 依赖 loadNotices，于是“关键词”输入框的每次 onChange 都会触发一次完整搜索（与旁边「查询」按钮、Enter 触发并存，行为自相矛盾）；输入 8 个字就是 8 次 IPC 搜索。由于 loadNotices 没有请求序号/AbortController，setResult(data) 无条件执行：先发的“光”查询如果慢于后发的“光伏”查询返回，列表会显示旧关键词结果而输入框是新词，页码也被 setPage(targetPage) 回退，用户看到的结果与查询条件不一致。
fix: 给 loadNotices 加递增 requestId 并在 setResult 前比对（或把 query 拆成“已提交关键词”状态，只在按钮/Enter 时更新）；必要时对输入加 300–500ms 防抖。
verified: read-code

## [medium] S7-05 项目档批量导出对同名档案用 overwrite: true 写同一路径：后一份静默覆盖前一份，报表仍记为两条成功
evidence:
  - client/src/features/project-archive/pages/ProjectArchivePage.tsx:204 — const fileName = `${slot.name || slot.slotId}.docx`.replace(/[\\/:*?"<>|]/g, '_');
  - client/src/features/project-archive/pages/ProjectArchivePage.tsx:207 — overwrite: true,
  - client/src/features/project-archive/pages/ProjectArchivePage.tsx:208 — tasks: [{ source: 'technical-plan', output_path: `${outputDir}\\${fileName}`, label: slot.name }],
impact: 输出路径只由 manifest.name 决定，而 name 允许重复（默认名是“投标项目 YYYY-MM-DD HH:mm”，同一分钟内另存两次就会同名；用户也可手动输入同名）。批量导出勾选两个同名档案时，第二条会以 overwrite:true 覆盖第一条的 docx，结果列表里两条都是“成功”，实际磁盘只剩一个文件——前一个项目的交付物丢失且无人察觉。
fix: 文件名加 slotId 后缀（或检测同名时追加序号）并改 overwrite:false，遇同名时在结果里如实报“已跳过/重名”。
verified: read-code

## [medium] S7-06 检查门禁弹窗用 gate 快照初始化必查项：门禁未就绪时打开会把必查项读成空集，保存会绕过“削减必查项需二次确认”
evidence:
  - client/src/features/bidmonitor/components/CheckDialog.tsx:97 — setRequired(((gate?.required || []).map((item) => item.type)) as CheckType[]);
  - client/src/features/bidmonitor/components/CheckDialog.tsx:103 — }, [open, projectId]);
  - client/src/features/bidmonitor/components/CheckDialog.tsx:145 — const previous = (gate?.required || []).map((item) => item.type);
  - client/src/features/bidmonitor/components/ProjectPipelineDialog.tsx:104 — } catch { // 门禁读取失败不阻断界面；导出时仍会被后端拒绝
impact: CheckDialog 只在 open/projectId 变化时从 gate 快照初始化 required，且 effect 依赖被显式禁用（eslint-disable）。由于 ProjectPipelineDialog 的 refreshGate 是异步的、失败时被静默吞掉，用户点「打开检查与门禁」时 gate 仍为 null 是可达状态：此时弹窗里所有必查项复选框都未勾选；如果用户勾一项再点保存，saveRequired 用 previous=（空数组）算出 removed=[]，于是不会出现“将从必查项中移除…”的二次确认，直接把必查项集合覆盖成用户刚勾的一项，其余检查不再阻塞导出——正好绕过 M-6 的削弱护栏。gate 之后补齐也不会回填 required（依赖里只有 open/projectId），界面与后端长期不一致。
fix: required 在 gate 变为非空时同步一次（改为依赖 gate?.required 的 effect 或门禁未就绪时禁用保存并提示“正在读取门禁”）；saveRequired 的 previous 与后端实时值比对而不是用快照。
verified: read-code

## [low] S7-07 两处“复制”按钮 await 剪贴板写入却没有 try/catch：写入被拒时既无错误提示也无成功提示，静默空转
evidence:
  - client/src/features/technical-plan/pages/BidAnalysisPage.tsx:498 — await navigator.clipboard.writeText(activeTaskContent);
  - client/src/features/technical-plan/pages/GlobalFactsPage.tsx:197 — await navigator.clipboard.writeText(draftContent);
impact: navigator.clipboard.writeText 在窗口失去焦点、权限策略拒绝或非安全上下文时会 reject；这两个函数没有任何 catch，拒绝后是未处理的 Promise rejection，用户点了「复制」既看不到“已复制”也看不到失败原因，只能自己判断（对照 ClauseLibraryDialog 是 wrap 过 try/catch 的）。
fix: 包 try/catch，失败时提示“复制失败，请手动选择文本”，或在失败时降级到隐藏 textarea + document.execCommand('copy')。
verified: read-code

coverage: 已通读（全文，非 grep）：app/AppRouter.tsx、AppShell.tsx、WorkspaceDatabaseGate.tsx、useTextModelSetupRedirect.ts、UpdateNotifier.tsx、LicenseStatusPrompt.tsx、GpuHardwareAccelerationPrompt.tsx、RequiredOnlineServicesPrompt.tsx、AgentRuntimeStatusBar.tsx、menuConfig.ts、providers/AppProviders.tsx、components/Sidebar.tsx；bidmonitor 全部 7 个文件（BidMonitorPage 1297 行、ProjectPipelineDialog 643、SubscriptionPanel 443、CheckDialog 354、ClauseLibraryDialog 部分 95-164 段、TenderVersionsDialog 194、pipelineView.ts 400）；technical-plan 的 TechnicalPlanHome 1557、ContentEditPage 1382、GenerationSettingsPage 1305、OutlineEditPage 1009、BidAnalysisPage 803、GlobalFactsPage 329、DocumentAnalysisPage 302、useTechnicalPlanWorkflow、technicalPlanStorage、BusinessFillReviewDialog、OutlineSelectionDialog、ContentWordPreview、BidSectionSelectorDialog；project-archive/ProjectArchivePage 464；settings 的 StorageSpaceDialog、OfficialRechargeDialog、OfficialInvoiceAction 全文，SettingsPage 约 620-1580 段（含全部 effect/保存/测试链路）；为判定证据还跨范围读了 electron/ipc/workspaceSlotIpc.cjs 全文、electron/services/workspaceSlotStore.cjs 110-269、electron/services/taskService.cjs 1930-2049。
notReviewed: SettingsPage 其余约 1580-2921 行（模型列表/官方 API 面板与大量 JSX）、bidmonitor/ClauseLibraryDialog 1-94 与 165-313、businessFillDocument.tsx（327 行纯版式渲染）、ContentWordPreview 依赖的 docx-editor 库、settings 的 OfficialAccountControls/OfficialApiPanel/OfficialOrdersPanel/OfficialTransactionsPanel/OfficialRedeemAction/OfficialSourceSelect/officialDisplay/useOfficialAccount/OfficialModelSetupDialog/OfficialInvoicePanel 未逐行读（这些多为展示组件，且「敏感字段加密与策略/官方账户」等已在修复清单内）；已修复清单涉及的项（setStage、版本绑定、切工作区守卫、槽位穿越、门禁累积、存档绑定、级联删除、同步归属、listAll/listWithSummary、哈希流式、历史回填、舍弃原因、轮询单例、风险补全处置、doc/wps 探测、生图降级、目录预警、单节前导、静默导出、刷新按钮）按要求未重复上报。

================================================================================

# S8.json — S8-主进程与IPC：client/electron/main.cjs、preload.cjs、preload-plugin-config.cjs、ipc/*.cjs（全部 31 个）、utils/paths.cjs、logger.cjs、errors.cjs、forceRemove.cjs、workspaceFile.cjs

## [high] S8-01 退出清理路径引用了不在作用域的 subscriptionScanner，抛 ReferenceError 后跳过 sidecar/helper/隐藏窗口的关闭
evidence:
  - client/electron/ipc/index.cjs:538 —     subscriptionScanner.stop();
  - client/electron/ipc/index.cjs:379 —   const subscriptionScanner = createSubscriptionScanner({
  - client/electron/ipc/index.cjs:531 —   const closeServices = async () => {
  - client/electron/ipc/index.cjs:539 —     await bidMonitorSidecar.close();
  - client/electron/main.cjs:228 —     await services?.closeServices?.();
impact: subscriptionScanner 是 registerWorkspaceDatabaseServices（index.cjs:347 起）内部的 const，而 closeServices 定义在 registerIpcHandlers（index.cjs:479 起）里，模块级只有 pendingUiCurrentView/agentWorkspaceServiceRef/currentViewWebContentsId/currentViewLifetimeBound/sharedBidMonitorSidecar（index.cjs:85-92）。因此每一轮退出（before-quit、GPU 回退重启、应用内「重启」「退出并安装更新」）执行到这里都必然抛 ReferenceError，被 closeServicesBeforeExit 的 try/catch 静默吞掉，导致其后的 bidMonitorSidecar.close()、openXmlHelperService.close()/closeBlindCheck()、duplicateCheckService.close()、dualLayerPdfService.close() 全部不执行：Python 监测引擎与 openxmlhelper 子进程不会优雅退出（Windows 下父进程退出不级联杀子进程，残留孤儿进程继续占用 DB/端口），双层 PDF 隐藏工作窗口不销毁，安装更新时仍被占用的 helper 还可能让安装器覆盖失败。subscriptionScanner 自身在退出时也不会 stop()，退出过程中仍在请求引擎。
fix: 把 subscriptionScanner 提升到 registerIpcHandlers 可见的作用域（由 registerWorkspaceDatabaseServices 返回并回填模块级变量，或按 sharedBidMonitorSidecar 的既有写法用 getter 惰性读取）；并把 closeServices 里每一步都包独立 try/catch，避免单点失败阻断后续清理。
verified: read-code

## [high] S8-02 没有单实例锁：两个进程共享同一 SQLite 与工作区文件，迁移/存档/启动清理互相竞争
evidence:
  - client/electron/main.cjs:483 — app.whenReady().then(() => {
  - client/electron/utils/paths.cjs:48 —   return path.join(getWorkspaceDir(app), 'yibiao.sqlite');
  - client/electron/services/sqliteDatabase.cjs:2238 —     db.pragma('busy_timeout = 5000');
  - client/electron/ipc/index.cjs:353 —   clearOrphanedGeneratedImages(app, sqliteDatabase.db);
impact: 全仓（client 下 *.cjs/*.js/*.ts）grep 不到 requestSingleInstanceLock/second-instance，main.cjs 的 whenReady 阶段也未申请锁，因此双击两次图标就能起两个实例。两者共享 userData/workspace/yibiao.sqlite（WAL，busy_timeout=5000）与同一批工作区文件：写事务 5s 后仍会 SQLITE_BUSY；两个实例启动时都会跑 schema 迁移、runHistoricalStorageCleanup、clearOrphanedGeneratedImages（删除 DB 未引用的生图）与 cleanupTrashDirSync，可能删掉对方进程正在使用但尚未落库引用的生图/回收目录内容；workspaceSlotStore 的整体快照/恢复同时写同一目录会互相覆盖，造成项目存档数据丢失。触发条件：用户重复启动（快捷方式+开始菜单、双击两次等）。
fix: whenReady 第一行调用 app.requestSingleInstanceLock()，未拿到锁直接 app.quit()/return；收到 second-instance 时恢复并聚焦已有主窗口。
verified: inferred

## [medium] S8-03 招标登录窗口只校验 http/https，注释声明的「同源限制」并未实现（sameOrigin 导出后无人调用）
evidence:
  - client/electron/ipc/bidProjectIpc.cjs:291 —    * 关窗后用户直接重试「抓取附件」即可。只允许打开与公告同源的地址。
  - client/electron/services/tenderLoginWindow.cjs:37 —   if (!/^https?:\/\//i.test(url)) {
  - client/electron/services/tenderLoginWindow.cjs:23 — function sameOrigin(a, b) {
  - client/electron/ipc/bidProjectIpc.cjs:298 —     const targetUrl = String(payload.url || project.url || '').trim();
impact: 设计注释与 tenderLoginWindow.cjs:12 都写「只允许打开与公告同源的页面」，但 openLoginWindow 只判断协议前缀；sameOrigin() 全仓只在定义处与 module.exports 出现，没有任何调用；handle 直接采用渲染层传入的 payload.url。结果任意 http(s) 地址都能在标题为「登录招标平台」的应用内 BrowserWindow 中打开，且该窗口与隐蔽附件渲染窗口共用默认 session（同一 cookie 容器）。触发条件：公告链接或渲染层参数被第三方内容污染 / 用户被诱导传入钓鱼站 URL——用户会在这个应用内窗口里输入招标平台账号密码，且窗口没有任何 will-navigate 或 setWindowOpenHandler 限制。
fix: openLoginWindow 内以项目公告 URL 为基准做 sameOrigin(url, 公告url) 校验，不同源直接拒绝；并给登录窗口加 will-navigate 同源拦截与 setWindowOpenHandler deny。
verified: read-code

## [medium] S8-04 每个任务类 IPC 都重复调用 taskService.subscribe，'destroyed' 监听器无上限累积
evidence:
  - client/electron/ipc/taskIpc.cjs:9 —     taskService.subscribe(event.sender);
  - client/electron/ipc/taskIpc.cjs:10 —     return taskService.startBidSectionExtraction(payload);
  - client/electron/services/taskService.cjs:702 —     subscribers.add(webContents);
  - client/electron/services/taskService.cjs:708 —     webContents.once('destroyed', () => subscribers.delete(webContents));
impact: taskIpc 里 30 多个 handle 每次调用都执行 taskService.subscribe(event.sender)，而 subscribe 没有「已订阅」判断：Set.add 幂等，但 webContents.once('destroyed', ...) 每次都新增一个监听器，且每次还会把全部运行中任务快照重发给渲染层。主窗口 webContents 在一次会话里做十几次任务操作后即触发 Node 的 MaxListenersExceededWarning，监听器随操作次数线性增长（长会话可达上千个）。触发条件：正常使用（每点一次开始生成/查询任务都会命中）。
fix: subscribe 开头加 `if (!webContents || subscribers.has(webContents)) return;`（agentIpc.cjs:7 与 autoConfirmationIpc.cjs:8 已经是这种写法）。
verified: read-code

## [medium] S8-05 强制删除全程同步跑在主进程：Atomics.wait 硬阻塞 + execFileSync powershell(Add-Type) 最长 30s，界面冻结并强杀持有文件的外部进程
evidence:
  - client/electron/utils/forceRemove.cjs:57 —   Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  - client/electron/utils/forceRemove.cjs:182 —   const output = execFileSync(
  - client/electron/utils/forceRemove.cjs:188 —       timeout: holderQueryTimeoutMs,
  - client/electron/services/technicalPlanStore.cjs:569 —     forceRemoveSync(targetPath, { trashDir: workspaceTrashDir, onEvent, deferOnFailure });
impact: forceRemoveSync 由 technicalPlanStore.removeWorkspacePathSync 直接调用，即「重置/清空技术方案、重新导入招标文件、新建工作区槽位」等 IPC 在主进程同步执行。一旦目标文件被占用：先 15×200ms 的 Atomics.wait 硬阻塞（forceRemove.cjs:63-71），再 execFileSync 起 powershell.exe `-ExecutionPolicy Bypass -Command` 并 Add-Type 现场编译 C#（timeout=30000ms），最后 taskkill /T /F。整段时间主进程事件循环冻结，界面白屏/未响应，最长约 33 秒；同时会把持有文件的外部进程（例如用户自己打开过的招标 docx 所在 Word/WPS）强杀，未保存的编辑内容丢失。触发条件：待删文件被任何进程持有（用户打开过导出文档就能命中）。
fix: 把强制删除与占用者探测移出主线程（utilityProcess/子进程，或异步 execFile + 超时）；占用者只允许强杀本应用派生的子进程，外部占用改为提示用户关闭文档后重试或先移入回收目录。
verified: inferred

## [low] S8-06 macOS activate 重建主窗口后，服务里捕获的 mainWindow 仍是已销毁窗口，所有推送事件落空
evidence:
  - client/electron/main.cjs:519 —       createMainWindow();
  - client/electron/ipc/index.cjs:505 —     onStatus: (status) => sendToWebContents(mainWindow.webContents, 'bidmonitor:status', status),
  - client/electron/ipc/index.cjs:498 —     onPrompt: (payload) => sendToWebContents(mainWindow.webContents, 'donation:prompt', payload),
impact: macOS 关闭全部窗口后 app 不退出（main.cjs:567-571），activate 时只 createMainWindow() 新建窗口，没有把新窗口回填给服务：registerIpcHandlers 捕获的 mainWindow 依然是已销毁窗口，sendToWebContents 因 webContents.isDestroyed() 返回 false。重建后的窗口收不到 bidmonitor:status（引擎启动/进度）、dependencies:progress、dual-layer-pdf:event、donation:prompt/paid、workspace-database:status，相关界面表现为「点了没反应/进度不动」，直到重启应用。触发条件：macOS（package.json 有 mac dmg 构建目标）+ 关窗后点 Dock 图标重开。
fix: 把主窗口放进可变引用（getMainWindow() 或 { main } 容器），activate 重建后更新；或让 registerIpcHandlers 在重建窗口时重新绑定推送目标。
verified: read-code

## [medium] S8-07 export:open-file / show-in-folder 把渲染层给的任意路径交给系统默认程序打开，无目录与扩展名白名单
evidence:
  - client/electron/ipc/exportIpc.cjs:41 —     const targetPath = String(filePath || '').trim();
  - client/electron/ipc/exportIpc.cjs:46 —     const errorMessage = await shell.openPath(targetPath);
  - client/electron/ipc/dualLayerPdfIpc.cjs:16 —   ipcMain.handle('dual-layer-pdf:show-in-folder', (_event, filePath) => dualLayerPdfService.showInFolder(filePath));
impact: IPC 层对路径零校验，只判空就 shell.openPath：Windows 下走 ShellExecute，路径指向 .exe/.bat/.lnk 会被直接执行（浏览器的 .url/.pdf 关联同理）。当前渲染层是自家代码，但应用内多处渲染 AI 生成的受限 HTML、且导出/预览产物文件名部分来自导入文档，这是「任意路径 → 任意程序执行」的放大点：渲染层一旦被注入或被替换的 dist，即可本地代码执行。触发条件：渲染层存在 HTML/内容注入或被篡改。
fix: 在 IPC 层校验 targetPath 必须位于工作区/导出目录内且扩展名在允许列表（docx/pdf/xlsx 等），或改由主进程持有一份「本进程真实产出的导出文件路径」白名单后再打开；show-in-folder 同样校验。
verified: inferred

coverage: 全部范围文件均已通读：main.cjs(571)、preload.cjs(543)、preload-plugin-config.cjs(14)、ipc/index.cjs(816)、ipc/agentIpc.cjs(53)、aiIpc.cjs(13)、autoConfirmationIpc.cjs(33)、bidMonitorIpc.cjs(89)、bidProjectIpc.cjs(362)、blindCheckIpc.cjs(24)、configIpc.cjs(32)、credentialLibraryIpc.cjs(44)、dependencyIpc.cjs(11)、developerIpc.cjs(113)、donationIpc.cjs(13)、dualLayerPdfIpc.cjs(23)、duplicateCheckIpc.cjs(14)、exportIpc.cjs(57)、feasibilityReportIpc.cjs(21)、fileIpc.cjs(50)、knowledgeBaseIpc.cjs(21)、licenseIpc.cjs(12)、noticeIpc.cjs(29)、officialAccountIpc.cjs(38)、pluginIpc.cjs(218)、rejectionCheckIpc.cjs(16)、rejectionClauseIpc.cjs(120)、storageIpc.cjs(10)、subscriptionIpc.cjs(86)、systemFontIpc.cjs(9)、taskIpc.cjs(118)、technicalPlanIpc.cjs(62)、templateIpc.cjs(15)、workspaceSlotIpc.cjs(106)、utils/paths.cjs(315)、logger.cjs(12)、errors.cjs(10)、forceRemove.cjs(409)、workspaceFile.cjs(32)。为取证另读：services/taskService.cjs:690-729、subscriptionScanner.cjs 相关行、tenderLoginWindow.cjs 全文、tenderAttachmentService.cjs:55-134、tenderAttachmentRenderer.cjs 全文、storageCleanupService.cjs:90-149、sqliteDatabase.cjs 打开参数、pluginService.cjs:60-109、pluginConfigWindow.cjs 全文、dualLayerPdf/workerWindow.cjs 全文、updateService.cjs:536-575、package.json、src/main.tsx、App.tsx:48、GpuHardwareAccelerationPrompt.tsx。
notReviewed: services 层主体（aiService/taskService/technicalPlanStore/exportService/bidProjectStore 等 100+ 文件）只读了与本次 IPC 边界证据直接相关的片段，未逐行通读——不在 S8 文件范围、由其他审查者负责；渲染层（client/src）只核对了与 IPC 契约对应的调用点（setCurrentView、GPU 偏好、window 路由）；updateService 只看了 quitAndInstall 片段。另：main.cjs 的协议白名单、will-navigate、setWindowOpenHandler 已核对无明显缺陷；ipc 通道 pending 守卫里少量通道（knowledge-base:reorder-folder/move-document/retry-document、credential-library:get-storage-policy）未列入 workspaceDatabaseChannels，但 UI 被 WorkspaceDatabaseGate 门控、不可达，故不作为发现上报。

================================================================================
