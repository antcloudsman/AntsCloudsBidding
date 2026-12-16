/**
 * 模型冒烟：用固定小样本（tender-v5.docx）跑 AI 解析 → 目录 → 全局事实 → 单节正文。
 * 用户已授权消耗少量额度。失败时保留任务错误与已完成阶段。
 */
import fs from 'node:fs';

const PORT = Number(process.env.CDP_PORT || 20030);
const STAGE = 'E:\\Project\\_stage';
const V5 = `${STAGE}\\tender-v5.docx`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];

(async () => {
  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const page = targets.find((x) => x.type === 'page' && x.url.startsWith('file:'));
  if (!page) throw new Error('找不到页面目标');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));
  let id = 0;
  const pending = new Map();
  ws.addEventListener('message', (e) => {
    const p = JSON.parse(e.data);
    const f = pending.get(p.id);
    if (f) { pending.delete(p.id); f(p); }
  });
  const send = (method, params = {}) => new Promise((res) => {
    const i = ++id;
    pending.set(i, res);
    ws.send(JSON.stringify({ id: i, method, params }));
  });
  const ev = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r?.result?.exceptionDetails) {
      return { __exc: String(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text || '') };
    }
    return r?.result?.result?.value;
  };
  const run = async (expression) => {
    const value = await ev(`(async () => { try { return { ok: true, value: await (${expression}) }; } catch (e) { return { ok: false, error: String(e?.message || e) }; } })()`);
    return value || { ok: false, error: 'evaluate failed' };
  };
  const log = (k, v) => { results.push({ k, v }); console.log(`RESULT ${k}: ${JSON.stringify(v).slice(0, 500)}`); };
  await send('Runtime.enable');

  const origInfo = await ev(`window.yibiao.bidprojects.workspaceInfo()`);
  const stamp = Date.now().toString(36);
  let pid = '';
  const cleanup = async () => {
    if (pid) await run(`window.yibiao.bidprojects.remove(${JSON.stringify(pid)})`);
    if (origInfo?.projectId) await run(`window.yibiao.bidprojects.ensureWorkspace(${JSON.stringify(origInfo.projectId)})`);
  };

  try {
    // ---- 准备项目 ----
    const created = await run(`window.yibiao.bidprojects.createFromNotice({ notice: { title: 'QA-模型冒烟', url: 'https://example.com/qa-model-smoke', notice_type: '招标公告', region: '测试' }, sourceKey: ${JSON.stringify(`qa-model-${stamp}`)} })`);
    if (!created.ok || !created.value?.created) throw new Error(`建档失败: ${created.error || JSON.stringify(created.value)}`);
    pid = created.value.project.projectId;
    log('projectId', pid);
    await run(`window.yibiao.bidprojects.setFeeStatus({ projectId: ${JSON.stringify(pid)}, status: 'not_required' })`);
    await run(`window.yibiao.bidprojects.transition({ projectId: ${JSON.stringify(pid)}, action: 'approve' })`);
    const bound = await run(`window.yibiao.bidprojects.ensureWorkspace(${JSON.stringify(pid)})`);
    if (!bound.ok) throw new Error(`绑定工作区失败: ${bound.error}`);
    const up = await run(`window.yibiao.bidprojects.uploadTender({ projectId: ${JSON.stringify(pid)}, filePaths: [${JSON.stringify(V5)}] })`);
    if (!up.ok) throw new Error(`上传招标文件失败: ${up.error}`);
    const st = await run(`window.yibiao.bidprojects.transition({ projectId: ${JSON.stringify(pid)}, action: 'start-analysis' })`);
    log('start-analysis', st.ok ? 'ok' : st.error);

    const config = await ev(`(async () => { const c = await window.yibiao.config.load(); return { textProvider: c.text_model_provider, model: c.model_name, baseUrl: (() => { try { return new URL(c.base_url).host; } catch { return ''; } })(), hasKey: Boolean(c.api_key) }; })()`);
    log('modelConfig', config);

    // ---- 1) AI 解析 ----
    let t0 = Date.now();
    const aStart = await run(`window.yibiao.tasks.startBidAnalysis({ mode: 'key', selected_task_ids: [], force_rerun: false })`);
    log('analysisStart', aStart.ok ? 'ok' : aStart.error);
    let analysis = null;
    for (let i = 0; i < 120; i += 1) {
      await wait(3000);
      const state = await ev(`(async () => { const p = await window.yibiao.technicalPlan.loadState(); return { status: p?.bidAnalysisTask?.status, error: p?.bidAnalysisTask?.error, tasks: p?.bidAnalysisTasks || {}, overview: p?.projectOverview || '', tech: p?.techRequirements || '' }; })()`);
      if (state && ['success', 'error', 'canceled'].includes(String(state.status))) {
        analysis = state;
        break;
      }
    }
    log('analysis', {
      status: analysis?.status,
      error: analysis?.error || '',
      seconds: Math.round((Date.now() - t0) / 1000),
      taskIds: Object.keys(analysis?.tasks || {}),
      taskStatuses: Object.fromEntries(Object.entries(analysis?.tasks || {}).map(([k, v]) => [k, v?.status])),
      overviewLen: (analysis?.overview || '').length,
      techLen: (analysis?.tech || '').length,
      discardedLen: String((analysis?.tasks || {}).discardedBids?.content || '').length,
    });
    if (analysis?.status !== 'success') throw new Error(`AI 解析未成功: ${analysis?.error || analysis?.status}`);

    // ---- 2) 目录 ----
    await run(`window.yibiao.bidprojects.transition({ projectId: ${JSON.stringify(pid)}, action: 'start-drafting' })`);
    t0 = Date.now();
    const oStart = await run(`window.yibiao.tasks.startOutlineGeneration({ no_technical_score_mode: true })`);
    log('outlineStart', oStart.ok ? 'ok' : oStart.error);
    let outline = null;
    for (let i = 0; i < 150; i += 1) {
      await wait(3000);
      const state = await ev(`(async () => { const p = await window.yibiao.technicalPlan.loadState(); return { status: p?.outlineGenerationTask?.status, error: p?.outlineGenerationTask?.error, taskId: p?.outlineGenerationTask?.task_id, selection: p?.outlineGenerationTask?.stats?.outline_selection || null, outline: p?.outlineData?.outline || [], snapshot: Boolean(p?.outlineWordControlSnapshot) }; })()`);
      if (state?.selection && !state.selection.confirmed) {
        const items = state.selection.items || [];
        const selectedIds = state.selection.selectedIds || state.selection.selected_ids || items.map((x) => x.id || x.nodeId).filter(Boolean);
        const cf = await run(`window.yibiao.technicalPlan.saveOutlineSelection(${JSON.stringify({ taskId: state.taskId, items, selectedIds })})`);
        log('outlineSelection', { ok: cf.ok, error: cf.error || '', items: items.length });
        continue;
      }
      if (['success', 'error', 'canceled'].includes(String(state?.status))) {
        outline = state;
        break;
      }
    }
    const countNodes = (nodes) => (nodes || []).reduce((n, x) => n + 1 + countNodes(x.children), 0);
    log('outline', {
      status: outline?.status,
      error: outline?.error || '',
      seconds: Math.round((Date.now() - t0) / 1000),
      topNodes: (outline?.outline || []).length,
      totalNodes: countNodes(outline?.outline || []),
      hasSnapshot: outline?.snapshot,
    });
    if (outline?.status !== 'success') throw new Error(`目录生成未成功: ${outline?.error || outline?.status}`);

    // ---- 3) 全局事实 ----
    t0 = Date.now();
    const gStart = await run(`window.yibiao.tasks.startGlobalFactsGeneration({ globalFactsMode: 'fabricate' })`);
    log('globalFactsStart', gStart.ok ? 'ok' : gStart.error);
    let facts = null;
    for (let i = 0; i < 100; i += 1) {
      await wait(3000);
      const state = await ev(`(async () => { const p = await window.yibiao.technicalPlan.loadState(); return { status: p?.globalFactsTask?.status, error: p?.globalFactsTask?.error, count: (p?.globalFacts || []).length }; })()`);
      if (['success', 'error', 'canceled'].includes(String(state?.status))) {
        facts = state;
        break;
      }
    }
    log('globalFacts', { status: facts?.status, error: facts?.error || '', seconds: Math.round((Date.now() - t0) / 1000), count: facts?.count });

    // ---- 4) 单节正文 ----
    const leaf = await ev(`(() => { const p = window.yibiao.__probePlanForLeaf; return null; })()`);
    void leaf;
    const firstLeaf = await ev(`(async () => {
      const p = await window.yibiao.technicalPlan.loadState();
      const walk = (nodes) => {
        for (const n of nodes || []) {
          if (!n.children || !n.children.length) return n;
          const inner = walk(n.children);
          if (inner) return inner;
        }
        return null;
      };
      const node = walk(p?.outlineData?.outline || []);
      if (!node) return null;
      return { nodeId: node.nodeId || node.id || '', title: node.title || '' };
    })()`);
    log('firstLeaf', firstLeaf);
    if (firstLeaf?.nodeId) {
      t0 = Date.now();
      const cStart = await run(`window.yibiao.tasks.startContentGeneration({ targetItemId: ${JSON.stringify(firstLeaf.nodeId)}, regenerate: true })`);
      log('contentStart', cStart.ok ? 'ok' : cStart.error);
      let content = null;
      for (let i = 0; i < 120; i += 1) {
        await wait(3000);
        const state = await ev(`(async () => { const p = await window.yibiao.technicalPlan.loadState(); const nodeId = ${JSON.stringify(firstLeaf.nodeId)}; const sec = p?.contentGenerationSections?.[nodeId]; return { status: p?.contentGenerationTask?.status, error: p?.contentGenerationTask?.error, sectionStatus: sec?.status, sectionLen: (sec?.content || '').length }; })()`);
        if (['success', 'error', 'canceled'].includes(String(state?.status))) {
          content = state;
          break;
        }
      }
      log('contentSection', { status: content?.status, error: content?.error || '', seconds: Math.round((Date.now() - t0) / 1000), sectionStatus: content?.sectionStatus, sectionLen: content?.sectionLen });
    } else {
      log('contentSection', 'no leaf node id');
    }
  } catch (error) {
    console.log('FATAL_STAGE', String(error?.message || error));
    results.push({ k: 'error', v: String(error?.message || error) });
  } finally {
    await cleanup();
    console.log('SUMMARY results=' + results.length);
    fs.writeFileSync(`${STAGE}\\model-smoke-results.json`, JSON.stringify({ at: new Date().toISOString(), results }, null, 2));
    ws.close();
    process.exit(0);
  }
})().catch((e) => { console.error('FATAL', e); process.exit(1); });

