/**
 * 低危第 2 批验证：S1-03 / S2-02 / S2-03 / S2-04 / S2-05 / S2-06 / S2-07 / S2-08 / S3-06 / S3-07 / S6-11
 * 动态部分只读纯函数/使用内存对象；不触网、不调模型、不读写用户数据。
 */
const fs = require('node:fs');
const CLIENT = 'E:/Project/AntsCloudsBidding/client';
const read = (rel) => fs.readFileSync(`${CLIENT}/${rel}`, 'utf-8');
const results = [];
async function check(id, title, fn) {
  try { const detail = await fn(); results.push({ id, status: 'PASS' }); console.log(`PASS ${id} ${title} ${JSON.stringify(detail).slice(0, 240)}`); }
  catch (e) { results.push({ id, status: 'FAIL' }); console.log(`FAIL ${id} ${title} ${e?.message || e}`); }
}
const assert = (c, m) => { if (!c) throw new Error(m); };

(async () => {
  await check('S1-03', '任务失败处理中的 checkpoint 异常被兜住，Promise 链有最终 catch', () => {
    const src = read('electron/services/taskService.cjs');
    const i = src.indexOf('S1-03');
    assert(i > 0, '缺少 S1-03 处理');
    const around = src.slice(i, i + 700);
    assert(around.includes('try {') && around.includes('checkpointError'), 'checkpointTask 未包 try/catch');
    assert(src.includes("}).catch((error) => {\n      console.error('[task-service] 任务收尾处理异常:'"), '任务链缺少最终 catch');
    return { guarded: true };
  });

  await check('S2-02', '可研目录编号前缀清洗：保留数字开头标题，正常编号仍剥离', () => {
    const { finalizeOutline } = require(`${CLIENT}/electron/services/feasibilityOutlineTask.cjs`);
    const outline = finalizeOutline({
      outline: [
        { title: '2024年市场分析', description: 'd' },
        { title: '一、项目概况', description: 'd' },
        { title: '1. 项目背景', description: 'd' },
        { title: '3D打印技术路线', description: 'd' },
        { title: '第一章 总则', description: 'd' },
        { title: '12、实施计划', description: 'd' },
        { title: '1.5倍增长趋势', description: 'd' },
      ],
    });
    const titles = outline.map((item) => item.title);
    assert(titles[0] === '2024年市场分析', '2024年市场分析被误剥离: ' + titles[0]);
    assert(titles[1] === '项目概况', '一、未剥离: ' + titles[1]);
    assert(titles[2] === '项目背景', '1. 未剥离: ' + titles[2]);
    assert(titles[3] === '3D打印技术路线', '3D 开头被误剥离: ' + titles[3]);
    assert(titles[4] === '总则', '第一章未剥离: ' + titles[4]);
    assert(titles[5] === '实施计划', '12、未剥离: ' + titles[5]);
    assert(titles[6] === '1.5倍增长趋势', '小数标题被误剥离: ' + titles[6]);
    return { titles };
  });

  await check('S2-03', '目录 AI 调整恢复 Schema 校验（结构非法进入修复）', () => {
    const { validateOutlineOutput } = require(`${CLIENT}/electron/services/outlineGenerationTaskV2.cjs`);
    const bad = validateOutlineOutput(JSON.stringify({ outline: [{ id: null, title: '技术方案', description: '说明', attr: '技术', content_mode: 'bad-mode' }] }), new Set());
    assert(bad.issues.length > 0, '非法 content_mode 未被 Schema 拦截');
    const extra = validateOutlineOutput(JSON.stringify({ outline: [{ id: null, title: '技术方案', description: '说明', attr: '技术', content_mode: 'ai-generate', hacked: true }] }), new Set());
    assert(extra.issues.length > 0, '多余字段未被 Schema 拦截');
    const good = validateOutlineOutput(JSON.stringify({ outline: [{ id: null, title: '技术方案', description: '说明', attr: '技术', content_mode: 'ai-generate' }] }), new Set());
    assert(good.issues.length === 0 && good.value?.outline?.length === 1, '合法目录被误拒: ' + JSON.stringify(good.issues));
    const adj = read('electron/services/outlineAdjustmentTask.cjs');
    assert(!adj.includes('checkSchema: false'), '调整任务仍关闭 Schema 校验');
    assert(/validateOutlineOutput\(candidate\.output_content, collectOutlineIds\(storedPlan\.outlineData\.outline\)\)/.test(adj), '调整任务未调用默认 Schema 校验');
    return { rejectsInvalid: true, acceptsValid: true };
  });

  await check('S2-04', 'allow_root_changes=true 时后续阶段仍锁定已确认目录', () => {
    const src = read('electron/services/outlineGenerationTaskV2.cjs');
    assert(!src.includes("CONFIRMED_OUTLINE_LOCKED_STAGES.has(meta.workflow_stage) && !allowRootChanges && !issues.length"), '仍按 allowRootChanges 关闭已确认目录保护');
    assert(src.includes('if (CONFIRMED_OUTLINE_LOCKED_STAGES.has(meta.workflow_stage) && !issues.length) {'), '未对锁定阶段无条件校验已确认目录');
    assert(src.includes('S2-04'), '缺少 S2-04 说明');
    return { alwaysLockedInLaterStages: true };
  });

  await check('S2-05', '小节分配与评分映射覆盖纳入阻塞校验', () => {
    const src = read('electron/services/outlineGenerationTaskV2.cjs');
    assert(src.includes("meta.workflow_stage === 'leaf_allocation' && allocatedAiLeafCount !== null"), '缺少 leaf_allocation 语义校验');
    assert(src.includes('缺少技术分支的小节分配'), '未校验分支覆盖');
    assert(src.includes('leaf_count 合计'), '未校验合计');
    assert(src.includes('分配结果中的 target/fixed/allocatable 计数与规划上下文不一致'), '未校验上下文计数');
    assert(src.includes('const coverage = collectScoreMappingCoverage(outlineItems, scoreDirectoryPlan);'), '评分映射覆盖未用于落库门禁');
    assert(src.includes('缺少评分映射目标节点') && src.includes('出现了评分规划外的节点'), '评分覆盖问题未作为阻塞 issues');
    return { allocationGate: true, mappingCoverageGate: true };
  });

  await check('S2-06', '多标段合并结果与分段候选双向交叉校验', () => {
    const { normalizeSectionsResponse, validateMergedAgainstCandidates, runBidSectionExtractionTask } = require(`${CLIENT}/electron/services/bidSectionExtractionTask.cjs`);
    assert(typeof runBidSectionExtractionTask === 'function' && typeof validateMergedAgainstCandidates === 'function', '导出缺失');
    const raw = { sections: [
      { title: '标段一', includeRanges: [{ startLine: 10, endLine: 20 }], evidence: ['10'] },
      { title: '标段二', includeRanges: [{ startLine: 30, endLine: 40 }], evidence: ['30'] },
    ] };
    const segmentResults = [normalizeSectionsResponse(raw, 100)];
    const candidatesCount = segmentResults[0].sections.length;
    assert(candidatesCount === 2, '候选归一化失败: ' + candidatesCount);
    const validMerged = normalizeSectionsResponse(raw, 100);
    validateMergedAgainstCandidates(validMerged, segmentResults); // 不应抛错
    const invented = normalizeSectionsResponse({ sections: [
      { title: '标段一', includeRanges: [{ startLine: 10, endLine: 25 }] },
      { title: '标段二', includeRanges: [{ startLine: 30, endLine: 40 }] },
    ] }, 100);
    let inventedError = null;
    try { validateMergedAgainstCandidates(invented, segmentResults); } catch (e) { inventedError = e; }
    assert(inventedError && inventedError.code === 'BID_SECTION_MERGE_MISMATCH' && /超出分段候选范围/.test(inventedError.message), '编造行范围未被拦截: ' + inventedError?.message);
    const dropped = normalizeSectionsResponse({ sections: [
      { title: '标段一', includeRanges: [{ startLine: 10, endLine: 20 }] },
      { title: '标段二', includeRanges: [{ startLine: 30, endLine: 35 }] },
    ] }, 100);
    let droppedError = null;
    try { validateMergedAgainstCandidates(dropped, segmentResults); } catch (e) { droppedError = e; }
    assert(droppedError && droppedError.code === 'BID_SECTION_MERGE_MISMATCH', '丢失候选范围未被拦截: ' + droppedError?.message);
    const taskSrc = read('electron/services/bidSectionExtractionTask.cjs');
    assert(taskSrc.includes('validateMergedAgainstCandidates(merged, segmentResults);'), '任务未调用交叉校验');
    return { validPass: true, inventedRejected: true, droppedRejected: true };
  });

  await check('S2-07', '可研目录生成/调整有 validateOutput：空/非法/不合结构进入修复', async () => {
    const { runFeasibilityOutlineTask } = require(`${CLIENT}/electron/services/feasibilityOutlineTask.cjs`);
    const captured = {};
    const baseTask = { task_id: 't1', stats: {} };
    let task = baseTask;
    const agentService = {
      async runTask(options) {
        captured.empty = options.validateOutput({ output_content: '   ' });
        captured.badJson = options.validateOutput({ output_content: '{"outline":[' });
        captured.badSchema = options.validateOutput({ output_content: JSON.stringify({ outline: [] }) });
        const valid = { outline: [{ title: '2024年市场分析', description: '说明' }, { title: '一、项目概况', description: '说明' }] };
        captured.valid = options.validateOutput({ output_content: JSON.stringify(valid) });
        return { output_content: JSON.stringify(valid), validation_result: valid };
      },
      updatePersistentTask() {},
    };
    const workspaceStore = {
      loadFeasibilityReport: () => ({
        analysisMarkdown: '资料分析内容', referenceDocumentIds: [], projectInfo: { projectName: '测试可研项目' }, targetWords: 1000, outlineTemplate: undefined,
      }),
    };
    const checkpointTask = (partial, workspacePartial) => { task = { ...task, ...partial, stats: partial.stats || task.stats }; captured.lastWorkspacePartial = workspacePartial; return { task }; };
    await runFeasibilityOutlineTask({
      agentService, workspaceStore, knowledgeBaseService: {},
      updateTask: (partial) => { task = { ...task, ...partial }; return task; },
      checkpointTask,
      taskControl: { signal: new AbortController().signal },
    });
    assert(captured.empty?.issues?.some((i) => i.severity === 'blocking'), '空文件未返回 blocking');
    assert(captured.badJson?.issues?.some((i) => /不是合法 JSON/.test(i.message)), '非法 JSON 未返回 blocking');
    assert(captured.badSchema?.issues?.some((i) => /不符合结构要求/.test(i.message)), '不合结构未返回 blocking');
    assert(captured.valid?.issues?.length === 0 && captured.valid.value?.outline?.length === 2, '合法输出被误拒');
    assert(Array.isArray(captured.lastWorkspacePartial?.outlineData?.outline), '成功 checkpoint 未写 outlineData');
    assert(captured.lastWorkspacePartial.outlineData.outline[0].title === '2024年市场分析', '最终标题被误清洗');
    assert(captured.lastWorkspacePartial.outlineData.project_name === '测试可研项目', 'project_name 未写入');
    return { emptyBlocking: true, badJsonBlocking: true, schemaBlocking: true, successWrites: true };
  });

  await check('S2-08', '目录生成写入 outlineData.project_name（项目信息→招标文件名兜底）', () => {
    const src = read('electron/services/outlineGenerationTaskV2.cjs');
    assert(src.includes('resolvedProjectName'), '缺少 project_name 解析');
    assert(src.includes("storedPlan.bidAnalysisTasks?.projectInfo?.content"), '未读取招标解析项目信息');
    assert(src.includes("String(storedPlan.tenderFile?.fileName || '').replace(/\\.[^.]+$/, '').trim()"), '缺少招标文件名兜底');
    assert(/outlineData:\s*\{\s*\r?\n\s*\.\.\.finalOutline,\s*\r?\n\s*\.\.\.\(resolvedProjectName \? \{ project_name: resolvedProjectName \} : \{\}\)/.test(src), '最终 outlineData 未包含 project_name');
    return { projectNamePersisted: true };
  });

  await check('S3-06', '查重进度文案按阶段状态选择，不再固定取图片分区', () => {
    const src = read('electron/services/duplicateCheckService.cjs');
    const i = src.indexOf('function latestAnalysisMessage(state)');
    const body = src.slice(i, i + 1300);
    assert(body.includes("['metadataAnalysis', 'outlineAnalysis', 'contentAnalysis', 'imageAnalysis']"), '未按状态收集四阶段');
    assert(body.includes("value.status === 'running'"), '未优先运行中阶段');
    assert(body.includes('(Number(b.progress) || 0) - (Number(a.progress) || 0)'), '未按进度排序');
    assert(!/state\?\.imageAnalysis\?\.message\s*\|\|/.test(body), '仍固定优先 imageAnalysis');
    return { statusBased: true };
  });

  await check('S3-07', '复核摘录核对：归一化段落索引复用（不逐条重扫全文）', () => {
    const { validateReviewOutput } = require(`${CLIENT}/electron/services/blindCheckReview.cjs`);
    const paragraphs = new Map([
      ['p1', '投标人应提供有效的营业执照复印件并加盖公章'],
      ['p2', '本章节为其他无关内容说明'],
      ['p3', '投标保证金应当以银行转账方式提交至指定账户'],
      ['p4', '项目负责人须具备高级工程师职称证书'],
    ]);
    const context = { groups: [], paragraphs, imageIds: new Set(), referenceText: '', manualItems: [], hasTender: false };
    const makeReview = (locations) => JSON.stringify({
      summary: '总结', clauses: [], candidates: [],
      issues: [{ id: 'a1', title: '标题', severity: 'medium', category: 'text', basis: '依据', detail: '详情', suggestion: '建议', locations }],
    });
    const corrected = validateReviewOutput(makeReview([{ target: 'p2', text: '有效的营业执照复印件' }]), context);
    assert(corrected.value?.issues?.[0]?.locations?.[0]?.target === 'p1', '跨段摘录未被改正到正确段落: ' + JSON.stringify(corrected).slice(0, 300));
    const missing = validateReviewOutput(makeReview([{ target: 'p2', text: '完全不存在的一段摘录内容' }]), context);
    assert(missing.issues.some((i) => /找不到/.test(i.message)), '不存在的摘录未报质量问题');
    assert(missing.value?.issues?.[0]?.locations?.[0]?.unverified === true, '未标记 unverified');
    // 大标书性能冒烟：2000 段 × 20 条引用
    const big = new Map();
    for (let index = 0; index < 2000; index += 1) big.set(`p${index}`, `第${index}段内容：投标文件应按照招标文件要求编制并逐项响应实质性条款。`);
    const bigContext = { ...context, paragraphs: big };
    const locations = Array.from({ length: 20 }, (_, index) => ({ target: `p${index + 1}`, text: `不存在的摘录内容编号${index}号` }));
    const t0 = Date.now();
    const bigResult = validateReviewOutput(makeReview(locations), bigContext);
    const elapsed = Date.now() - t0;
    assert(bigResult.issues.length >= 20, '大标书核对结果异常');
    assert(elapsed < 3000, `大标书核对过慢（${elapsed}ms）`);
    const src = read('electron/services/blindCheckReview.cjs');
    assert(src.includes('const normalizedParagraphs = new Map();') && src.includes('checkLocation(location, paragraphs, imageIds, normalizedParagraphs)'), '未复用归一化段落索引');
    return { autoCorrected: true, unverified: true, bigElapsedMs: elapsed };
  });

  await check('S6-11', '健康检查后校验监听端口归属，防端口抢占伪造 health', () => {
    const src = read('electron/services/bidMonitorSidecar.cjs');
    assert(src.includes('verifyHealthResponderOwnership'), '缺少端口归属校验函数');
    const waitIdx = src.indexOf('async function waitHealthy()');
    const waitBody = src.slice(waitIdx, waitIdx + 1600);
    assert(waitBody.includes('verifyHealthResponderOwnership()'), 'waitHealthy 未调用归属校验');
    assert(waitBody.includes('ENGINE_PORT_OWNERSHIP_MISMATCH'), '归属校验失败未立即终止等待');
    assert(src.includes("execFileText('netstat', ['-ano', '-p', 'tcp'])"), 'Windows 未查询 netstat PID');
    assert(src.includes("execFileText('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'])"), 'POSIX 未查询 lsof PID');
    assert(src.includes('if (pids.has(expectedPid)) return { ok: true };'), '未核对监听 PID === 子进程 PID');
    assert(src.includes('已拒绝发送账号凭据'), '缺少拒绝发送凭据说明');
    const startIdx = src.indexOf("const health = await waitHealthy();");
    const sessionIdx = src.indexOf('const user = await establishSession();', startIdx);
    assert(startIdx > 0 && sessionIdx > startIdx, '归属校验应发生在 establishSession 之前');
    return { ownershipBeforeCredentials: true };
  });

  const pass = results.filter((r) => r.status === 'PASS').length;
  const fail = results.filter((r) => r.status === 'FAIL').length;
  console.log(`SUMMARY total=${results.length} pass=${pass} fail=${fail}`);
  process.exit(fail > 0 ? 2 : 0);
})().catch((e) => { console.error('FATAL', e && e.stack || e); process.exit(1); });

