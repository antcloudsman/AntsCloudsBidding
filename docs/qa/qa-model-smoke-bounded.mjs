/**
 * 月度模型冒烟（有界版）：用固定小样本 + 硬上限，避免无界消耗额度。
 *
 * 与 qa-model-smoke2.mjs 的区别：
 *   1. 强制 imageQuantity=0（不配图）——避免因缺生图模型把任务拖在图片阶段；
 *   2. 生成正文前检查 AI 小节数，超过 MAX_AI_LEAVES 直接中止（不烧额度）；
 *   3. tableRequirement='none'、wordCountRepair=false，进一步压小输出；
 *   4. 结束时打印各阶段状态/耗时，并清理项目、恢复原工作区。
 *
 * 用法：启动打包产物 --remote-debugging-port=20030 后
 *   $env:CDP_PORT="20030"; node docs/qa/qa-model-smoke-bounded.mjs
 */
import fs from 'node:fs';
import path from 'node:path';

const PORT = Number(process.env.CDP_PORT || 20030);
const STAGE = process.env.SMOKE_STAGE || 'E:\\Project\\_stage';
const SAMPLE = process.env.SMOKE_SAMPLE || `${STAGE}\\tender-tiny.docx`;
const MAX_AI_LEAVES = Number(process.env.SMOKE_MAX_AI_LEAVES || 40);
const REPORT = process.env.SMOKE_REPORT || `${STAGE}\\model-smoke-bounded.json`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];

(async () => {
  if (!fs.existsSync(SAMPLE)) throw new Error(`样本不存在: ${SAMPLE}`);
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
  const log = (k, v) => { results.push({ k, v }); console.log(`RESULT ${k}: ${JSON.stringify(v).slice(0, 400)}`); };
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
    if (pid) await run(`window.yibiao.bidprojects.remove(${JSON.stringify(pid)})`);
    if (orig?.projectId) await run(`window.yibiao.bidprojects.ensureWorkspace(${JSON.stringify(orig.projectId)})`);
  };

  try {
    const created = await run(`window.yibiao.bidprojects.createFromNotice({ notice: { title: 'QA-月度冒烟', url: 'https://example.com/qa-monthly-smoke', notice_type: '招标公告', region: '测试' }, sourceKey: ${JSON.stringify(`qa-monthly-${stamp}`)} })`);
    if (!created.ok || !created.value?.created) throw new Error(`建档失败: ${created.error || JSON.stringify(created.value)}`);
    pid = created.value.project.projectId;
    log('project', pid.slice(0, 8));
    await run(`window.yibiao.bidprojects.setFeeStatus({ projectId: ${JSON.stringify(pid)}, status: 'not_required' })`);
    await run(`window.yibiao.bidprojects.transition({ projectId: ${JSON.stringify(pid)}, action: 'approve' })`);
    const bound = await run(`window.yibiao.bidprojects.ensureWorkspace(${JSON.stringify(pid)})`);
    if (!bound.ok) throw new Error(`绑定失败: ${bound.error}`);
    const up = await run(`window.yibiao.bidprojects.uploadTender({ projectId: ${JSON.stringify(pid)}, filePaths: [${JSON.stringify(SAMPLE)}] })`);
    if (!up.ok) throw new Error(`上传失败: ${up.error}`);
    await run(`window.yibiao.bidprojects.transition({ projectId: ${JSON.stringify(pid)}, action: 'start-analysis' })`);

    const config = await ev(`(async () => { const c = await window.yibiao.config.load(); return { provider: c.text_model_provider, model: c.model_name, hasKey: Boolean(c.api_key) }; })()`);
    log('model', config);
    if (!config?.hasKey) throw new Error('文本模型未配置 API Key，跳过冒烟');

    /**
     * 无人值守冒烟必须开启自动回答：目录/正文 Agent 可能调用 ask-user 提问，
     * 没人回答就会一直停在 running（实测卡了 9 分钟）。跑完恢复原设置。
     */
    const fullConfig = await ev('window.yibiao.config.load()');
    autoAnswerRestore = Boolean(fullConfig?.agent_auto_answer_enabled);
    if (fullConfig && !autoAnswerRestore) {
      const saved = await run(`window.yibiao.config.save(${JSON.stringify({ ...fullConfig, agent_auto_answer_enabled: true })})`);
      if (!saved.ok) throw new Error(`开启自动回答失败: ${saved.error}`);
      log('autoAnswer', 'enabled-for-smoke');
    }

    // 1) 解析
    let t0 = Date.now();
    const a = await run(`window.yibiao.tasks.startBidAnalysis({ mode: 'key', selected_task_ids: [], force_rerun: false })`);
    if (!a.ok) throw new Error(`解析启动失败: ${a.error}`);
    let analysis = null;
    for (let i = 0; i < 120; i += 1) {
      await wait(3000);
      const s = await ev(`(async () => { const p = await window.yibiao.technicalPlan.loadState(); return { status: p?.bidAnalysisTask?.status, error: p?.bidAnalysisTask?.error }; })()`);
      if (['success', 'error', 'canceled'].includes(String(s?.status))) { analysis = s; break; }
    }
    log('analysis', { status: analysis?.status, error: analysis?.error || '', seconds: Math.round((Date.now() - t0) / 1000) });
    if (analysis?.status !== 'success') throw new Error(`解析失败: ${analysis?.error || analysis?.status}`);

    // 2) 目录（无技术评分项模式）
    await run(`window.yibiao.bidprojects.transition({ projectId: ${JSON.stringify(pid)}, action: 'start-drafting' })`);
    t0 = Date.now();
    const o = await run(`window.yibiao.tasks.startOutlineGeneration({ no_technical_score_mode: true })`);
    if (!o.ok) throw new Error(`目录启动失败: ${o.error}`);
    let outline = null;
    // 目录扩写 + 审核在这台机器上实测可超过 8 分钟，给足 20 分钟并按分钟输出进度。
    for (let i = 0; i < 400; i += 1) {
      await wait(3000);
      const s = await ev(`(async () => { const p = await window.yibiao.technicalPlan.loadState(); return { status: p?.outlineGenerationTask?.status, error: p?.outlineGenerationTask?.error, taskId: p?.outlineGenerationTask?.task_id, selection: p?.outlineGenerationTask?.stats?.outline_selection || null, logs: p?.outlineGenerationTask?.logs || [], outline: p?.outlineData?.outline || [] }; })()`);
      if (i > 0 && i % 20 === 0) {
        console.log(`  [outline ${i * 3}s]`, String(s?.status || '?'), '|', String((s?.logs || []).slice(-1)[0] || '').slice(0, 90));
      }
      if (s?.selection && !s.selection.confirmed) {
        const items = s.selection.items || [];
        const selectedIds = s.selection.selectedIds || s.selection.selected_ids || items.map((x) => x.id || x.nodeId).filter(Boolean);
        await run(`window.yibiao.technicalPlan.saveOutlineSelection(${JSON.stringify({ taskId: s.taskId, items, selectedIds })})`);
        continue;
      }
      if (['success', 'error', 'canceled'].includes(String(s?.status))) { outline = s; break; }
    }
    const countLeaves = (nodes) => (nodes || []).reduce((n, x) => n + (Array.isArray(x.children) && x.children.length ? countLeaves(x.children) : 1), 0);
    const aiLeaves = countLeaves(outline?.outline || []);
    const scaleWarning = (outline?.logs || []).find((line) => String(line).includes('目录规模较大')) || '';
    log('outline', { status: outline?.status, error: outline?.error || '', seconds: Math.round((Date.now() - t0) / 1000), leaves: aiLeaves, scaleWarning: scaleWarning.slice(0, 80) });
    if (outline?.status !== 'success') throw new Error(`目录失败: ${outline?.error || outline?.status}`);
    if (aiLeaves > MAX_AI_LEAVES) throw new Error(`目录规模 ${aiLeaves} 超过上限 ${MAX_AI_LEAVES}，已中止以避免无界消耗`);

    // 3) 全局事实
    t0 = Date.now();
    const g = await run(`window.yibiao.tasks.startGlobalFactsGeneration({ globalFactsMode: 'fabricate' })`);
    if (!g.ok) throw new Error(`全局事实启动失败: ${g.error}`);
    let facts = null;
    for (let i = 0; i < 100; i += 1) {
      await wait(3000);
      const s = await ev(`(async () => { const p = await window.yibiao.technicalPlan.loadState(); return { status: p?.globalFactsTask?.status, error: p?.globalFactsTask?.error, count: (p?.globalFacts || []).length }; })()`);
      if (['success', 'error', 'canceled'].includes(String(s?.status))) { facts = s; break; }
    }
    log('globalFacts', { status: facts?.status, error: facts?.error || '', seconds: Math.round((Date.now() - t0) / 1000), count: facts?.count });

    // 4) 正文（不配图、无表格，仅验证文本链路）
    t0 = Date.now();
    const options = {
      imageQuantity: 0, useAiImages: false, useHtmlImages: false, codingImageOptimization: false,
      wordCountRepair: false, layoutCheck: false,
      useSingleImageLayout: true, useImageTextLayout: true, useThreeImagesLayout: true, useFourImagesLayout: true,
      tableRequirement: 'none',
    };
    const c = await run(`window.yibiao.tasks.startContentGeneration({ regenerate: true, generationOptions: ${JSON.stringify(options)} })`);
    if (!c.ok) throw new Error(`正文启动失败: ${c.error}`);
    let content = null;
    for (let i = 0; i < 240; i += 1) {
      await wait(5000);
      const s = await ev(`(async () => { const p = await window.yibiao.technicalPlan.loadState(); const secs = Object.values(p?.contentGenerationSections || {}); return { status: p?.contentGenerationTask?.status, error: p?.contentGenerationTask?.error, sections: secs.length, withContent: secs.filter((x) => (x?.content || '').length > 0).length, chars: secs.reduce((n, x) => n + String(x?.content || '').length, 0) }; })()`);
      if (['success', 'error', 'canceled'].includes(String(s?.status))) { content = s; break; }
    }
    /**
     * 正文写在 `正文/<id>.html`（sections 只存状态），所以按 HTML 文件与字节数统计，
     * 而不是读 sections.content（那里恒为 0，容易误判"没生成"）。
     */
    const output = await ev(`(async () => { const p = await window.yibiao.technicalPlan.loadState(); const word = p?.contentGenerationRuntime?.html_output?.word_sections || []; return { sections: Object.keys(p?.contentGenerationSections || {}).length, wordFiles: word.length }; })()`);
    log('content', { status: content?.status, error: content?.error || '', seconds: Math.round((Date.now() - t0) / 1000), sections: output?.sections, wordFiles: output?.wordFiles, note: '无配图/无表格；正文在 正文/*.html' });
  } catch (error) {
    console.log('FATAL_STAGE', String(error?.message || error));
    results.push({ k: 'error', v: String(error?.message || error) });
  } finally {
    await cleanup();
    try { fs.writeFileSync(REPORT, JSON.stringify({ at: new Date().toISOString(), sample: SAMPLE, maxAiLeaves: MAX_AI_LEAVES, results }, null, 2)); } catch { /* ignore */ }
    console.log('SUMMARY results=' + results.length);
    ws.close();
    process.exit(results.some((r) => r.k === 'error') ? 2 : 0);
  }
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
