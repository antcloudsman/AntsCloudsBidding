/**
 * AI 检查本体冒烟：暗标合规（程序检查 + AI 复核）与废标项检查（废标/错别字/逻辑）。
 *
 * 用法：启动打包产物 --remote-debugging-port=20040 后
 *   $env:CDP_PORT="20040"; node docs/qa/qa-check-smoke.mjs
 *
 * 说明：
 * - 会消耗少量模型额度（暗标 AI 复核 1 次 + 废标项解析 1 次 + 三类检查各 1 次起）。
 * - 脚本自动开启并恢复 `agent_auto_answer_enabled`（Agent 提问需自动回答，否则任务会一直 running）。
 * - 结束时删除 QA 项目并恢复原工作区。
 */
import fs from 'node:fs';

const PORT = Number(process.env.CDP_PORT || 20040);
const STAGE = process.env.CHECK_STAGE || 'E:\\Project\\_stage';
const TENDER = process.env.CHECK_TENDER || `${STAGE}\\tender-tiny.docx`;
const BID = process.env.CHECK_BID || `${STAGE}\\archive-out\\示例项目A.docx`;
const REPORT = process.env.CHECK_REPORT || `${STAGE}\\check-smoke-results.json`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];

(async () => {
  for (const [label, p] of [['招标文件', TENDER], ['投标文件', BID]]) {
    if (!fs.existsSync(p)) throw new Error(`${label}样本不存在: ${p}`);
  }
  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const page = targets.find((x) => x.type === 'page' && x.url.startsWith('file:'));
  if (!page) throw new Error('找不到页面目标（应用是否已启动并开启调试端口？）');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', (e) => { const p = JSON.parse(e.data); const f = pending.get(p.id); if (f) { pending.delete(p.id); f(p); } });
  const send = (m, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method: m, params })); });
  const ev = async (x) => {
    const r = await send('Runtime.evaluate', { expression: x, awaitPromise: true, returnByValue: true });
    if (r?.result?.exceptionDetails) return { __exc: String(r.result.exceptionDetails.exception?.description || '').slice(0, 300) };
    return r?.result?.result?.value;
  };
  const run = async (x) => ev(`(async () => { try { return { ok: true, value: await (${x}) }; } catch (e) { return { ok: false, error: String(e?.message || e) }; } })()`);
  const record = (k, v) => { results.push({ k, v }); console.log(`RESULT ${k}: ${JSON.stringify(v).slice(0, 500)}`); };
  await send('Runtime.enable');

  const orig = await ev('window.yibiao.bidprojects.workspaceInfo()');
  const stamp = Date.now().toString(36);
  let pid = '';
  let autoAnswerRestore = null;
  const cleanup = async () => {
    if (autoAnswerRestore !== null) {
      const current = await ev('window.yibiao.config.load()');
      if (current && typeof current === 'object') {
        await run(`window.yibiao.config.save(${JSON.stringify({ ...current, agent_auto_answer_enabled: autoAnswerRestore })})`);
      }
    }
    // 清空两个检查模块，避免把样本留在用户环境里
    await run('window.yibiao.blindCheck.clear()');
    await run('window.yibiao.rejectionCheck.clear()');
    if (pid) await run(`window.yibiao.bidprojects.remove(${JSON.stringify(pid)})`);
    if (orig?.projectId) await run(`window.yibiao.bidprojects.ensureWorkspace(${JSON.stringify(orig.projectId)})`);
  };

  try {
    const fullConfig = await ev('window.yibiao.config.load()');
    if (!fullConfig?.api_key) throw new Error('文本模型未配置 API Key，跳过检查冒烟');
    autoAnswerRestore = Boolean(fullConfig.agent_auto_answer_enabled);
    if (!autoAnswerRestore) {
      const saved = await run(`window.yibiao.config.save(${JSON.stringify({ ...fullConfig, agent_auto_answer_enabled: true })})`);
      if (!saved.ok) throw new Error(`开启自动回答失败: ${saved.error}`);
      record('autoAnswer', 'enabled-for-smoke');
    }

    // ---------- 准备项目（暗标复核需要技术方案里的招标文件；废标项也从这里导入） ----------
    const created = await run(`window.yibiao.bidprojects.createFromNotice({ notice: { title: 'QA-检查冒烟', url: 'https://example.com/qa-check-smoke', notice_type: '招标公告', region: '测试' }, sourceKey: ${JSON.stringify(`qa-check-${stamp}`)} })`);
    if (!created.ok || !created.value?.created) throw new Error(`建档失败: ${created.error || JSON.stringify(created.value)}`);
    pid = created.value.project.projectId;
    record('project', pid.slice(0, 8));
    await run(`window.yibiao.bidprojects.setFeeStatus({ projectId: ${JSON.stringify(pid)}, status: 'not_required' })`);
    await run(`window.yibiao.bidprojects.transition({ projectId: ${JSON.stringify(pid)}, action: 'approve' })`);
    const bound = await run(`window.yibiao.bidprojects.ensureWorkspace(${JSON.stringify(pid)})`);
    if (!bound.ok) throw new Error(`绑定工作区失败: ${bound.error}`);
    const up = await run(`window.yibiao.bidprojects.uploadTender({ projectId: ${JSON.stringify(pid)}, filePaths: [${JSON.stringify(TENDER)}] })`);
    if (!up.ok) throw new Error(`上传招标文件失败: ${up.error}`);

    // ---------- 1. 暗标合规：程序检查 + AI 复核 ----------
    const imported = await run(`window.yibiao.blindCheck.importFile(${JSON.stringify(BID)})`);
    if (!imported.ok) throw new Error(`暗标导入投标文件失败: ${imported.error}`);
    const blindStart = await run(`window.yibiao.tasks.startBlindCheck({ aiReview: true })`);
    record('blindStart', blindStart.ok ? 'ok' : blindStart.error);
    let blind = null;
    for (let i = 0; i < 120; i += 1) {
      await wait(3000);
      const state = await ev(`(async () => { const s = await window.yibiao.blindCheck.loadState(); return { task: s?.checkTask?.status, taskError: s?.checkTask?.error || '', result: s?.result || null, review: s?.review || null, issues: (s?.issues || []).length, logs: (s?.checkTask?.logs || []).slice(-1)[0] || '' }; })()`);
      if (i % 10 === 0) console.log(`  [blind ${i * 3}s]`, state?.task, '|', String(state?.logs || '').slice(0, 80));
      if (['success', 'error', 'canceled'].includes(String(state?.task))) { blind = state; break; }
    }
    record('blind', {
      task: blind?.task,
      taskError: blind?.taskError || '',
      resultStatus: blind?.result?.status,
      resultError: blind?.result?.error || '',
      groups: (blind?.result?.groups || []).length,
      ruleErrors: (blind?.result?.ruleErrors || []).length,
      reviewStatus: blind?.review?.status,
      reviewError: blind?.review?.error || '',
      reviewFindings: (blind?.review?.review?.findings || []).length,
      issues: blind?.issues,
    });

    // ---------- 2. 暗标格式预设提取（负向路径：小样本招标文件没有排版要求） ----------
    const extract = await run(`window.yibiao.tasks.startBlindCheckPresetExtraction({ source: 'technicalPlan' })`);
    let extraction = null;
    for (let i = 0; i < 60; i += 1) {
      await wait(3000);
      const state = await ev(`(async () => { const s = await window.yibiao.blindCheck.loadState(); return { task: s?.extractionTask?.status, error: s?.extractionTask?.error || '', logs: (s?.extractionTask?.logs || []).slice(-1)[0] || '' }; })()`);
      if (['success', 'error', 'canceled'].includes(String(state?.task))) { extraction = state; break; }
    }
    record('blindPresetExtraction', { start: extract.ok ? 'ok' : extract.error, task: extraction?.task, error: extraction?.error || '', lastLog: String(extraction?.logs || '').slice(0, 120) });

    // ---------- 3. 废标项检查 ----------
    const tenderImport = await run('window.yibiao.rejectionCheck.importTenderFromTechnicalPlan()');
    if (!tenderImport.ok) throw new Error(`导入招标文件失败: ${tenderImport.error}`);
    const bidImport = await run(`window.yibiao.rejectionCheck.importDocument('bid', [${JSON.stringify(BID)}])`);
    if (!bidImport.ok) throw new Error(`导入投标文件失败: ${bidImport.error}`);

    const rejState = await ev('window.yibiao.rejectionCheck.loadState()');
    const tenderSignature = rejState?.tenderDocument?.signature || '';
    record('rejectionSetup', {
      tender: Boolean(rejState?.tenderDocument),
      tenderChars: String(rejState?.tenderDocument?.content || '').length,
      bids: (rejState?.bidDocuments || []).length,
      bidChars: (rejState?.bidDocuments || []).reduce((n, d) => n + String(d?.content || '').length, 0),
    });

    const itemsStart = await run(`window.yibiao.tasks.startRejectionItemsExtraction(${JSON.stringify({ tenderSignature })})`);
    record('rejectionItemsStart', itemsStart.ok ? 'ok' : itemsStart.error);
    let items = null;
    for (let i = 0; i < 100; i += 1) {
      await wait(3000);
      const state = await ev(`(async () => { const s = await window.yibiao.rejectionCheck.loadState(); const it = s?.invalidBidAndRejectionItems || {}; return { status: it.status, error: it.error || '', chars: String(it.content || '').length, content: String(it.content || '').slice(0, 200) }; })()`);
      if (i % 10 === 0) console.log(`  [rejection-items ${i * 3}s]`, state?.status);
      if (['success', 'error', 'canceled'].includes(String(state?.status))) { items = state; break; }
    }
    record('rejectionItems', { status: items?.status, error: items?.error || '', chars: items?.chars, preview: String(items?.content || '').slice(0, 160) });

    const runOptions = { rejectionCheck: true, typoCheck: true, logicCheck: true };
    const checkOptions = { rejectionCheck: true, typoCheck: true, logicCheck: true };
    const checkStart = await run(`window.yibiao.tasks.startRejectionCheck(${JSON.stringify({ checkOptions, runOptions, customCheckItems: '' })})`);
    record('rejectionCheckStart', checkStart.ok ? 'ok' : checkStart.error);
    let check = null;
    for (let i = 0; i < 160; i += 1) {
      await wait(3000);
      const state = await ev(`(async () => { const s = await window.yibiao.rejectionCheck.loadState(); const r = s?.rejectionCheckResult || {}; const t = s?.typoCheckResult || {}; const l = s?.logicCheckResult || {}; return { task: s?.checkTask?.status, taskError: s?.checkTask?.error || '', rejection: { status: r.status, error: r.error || '', findings: (r.findings || []).length }, typo: { status: t.status, error: t.error || '', findings: (t.findings || []).length }, logic: { status: l.status, error: l.error || '', findings: (l.findings || []).length } }; })()`);
      if (i % 10 === 0) console.log(`  [rejection-check ${i * 3}s]`, state?.task, '|', JSON.stringify({ rej: state?.rejection?.status, typo: state?.typo?.status, logic: state?.logic?.status }));
      const done = ['success', 'error', 'canceled'].includes(String(state?.task));
      if (done || (state?.rejection?.status && ['success', 'error'].includes(state.rejection.status)
        && state?.typo?.status && ['success', 'error'].includes(state.typo.status)
        && state?.logic?.status && ['success', 'error'].includes(state.logic.status))) { check = state; break; }
    }
    record('rejectionCheck', check);
  } catch (error) {
    console.log('FATAL_STAGE', String(error?.message || error));
    results.push({ k: 'error', v: String(error?.message || error) });
  } finally {
    await cleanup();
    try { fs.writeFileSync(REPORT, JSON.stringify({ at: new Date().toISOString(), tender: TENDER, bid: BID, results }, null, 2)); } catch { /* ignore */ }
    console.log('SUMMARY results=' + results.length);
    ws.close();
    process.exit(results.some((r) => r.k === 'error') ? 2 : 0);
  }
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
