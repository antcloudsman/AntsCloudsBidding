/**
 * 第二轮收尾：H-3 真实并发、N-3 存档端到端、文档组件状态、存储策略、桥接自查。
 * 运行前先启动打包产物并开启调试端口（与 qa-suite.mjs 相同方式）。
 */
import fs from 'node:fs';
import path from 'node:path';

const PORT = Number(process.env.CDP_PORT || 20030);
const STAGE = 'E:\\Project\\_stage';
const V5 = `${STAGE}\\tender-v5.docx`;
const EXPORT_FILE = `${STAGE}\\silent-export.docx`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const fileEntry = (filePath) => {
  const stat = fs.statSync(filePath);
  return { file_name: path.basename(filePath), file_path: filePath, extension: path.extname(filePath).toLowerCase(), size: stat.size, modified_at: new Date(stat.mtimeMs).toISOString() };
};

(async () => {
  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const page = targets.find((x) => x.type === 'page' && x.url.startsWith('file:'));
  if (!page) throw new Error('找不到页面目标');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));
  let id = 0; const pending = new Map();
  ws.addEventListener('message', (e) => { const p = JSON.parse(e.data); const f = pending.get(p.id); if (f) { pending.delete(p.id); f(p); } });
  const send = (method, params = {}) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r?.result?.exceptionDetails) return { __exc: String(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text || '') };
    return r?.result?.result?.value;
  };
  const run = async (expression) => {
    const value = await ev(`(async () => { try { return { ok: true, value: await (${expression}) }; } catch (e) { return { ok: false, error: String(e?.message || e) }; } })()`);
    return value || { ok: false, error: 'evaluate failed' };
  };
  const check = async (idName, title, fn) => {
    try { const detail = await fn(); results.push({ id: idName, status: 'PASS', detail }); console.log(`PASS ${idName} ${title} ${JSON.stringify(detail).slice(0, 200)}`); }
    catch (e) { results.push({ id: idName, status: 'FAIL', detail: String(e?.message || e) }); console.log(`FAIL ${idName} ${title} ${e?.message || e}`); }
  };
  const assert = (c, m) => { if (!c) throw new Error(m); };
  await send('Runtime.enable');

  const origInfo = await ev(`window.yibiao.bidprojects.workspaceInfo()`);
  console.log('INFO 初始工作区:', origInfo?.projectId || '-');
  const stamp = Date.now().toString(36);
  let pidA = ''; let pidB = '';

  await check('H-3', '任务运行中切工作区被拒（真实并发）', async () => {
    const createdA = await run(`window.yibiao.bidprojects.createFromNotice({ notice: { title: 'QA-并发复验-A', url: 'https://example.com/qa-h3-a', notice_type: '招标公告', region: '测试' }, sourceKey: ${JSON.stringify(`qa-h3-a-${stamp}`)} })`);
    assert(createdA.ok && createdA.value?.created, `建档 A 失败: ${createdA.error}`);
    pidA = createdA.value.project.projectId;
    const createdB = await run(`window.yibiao.bidprojects.createFromNotice({ notice: { title: 'QA-并发复验-B', url: 'https://example.com/qa-h3-b', notice_type: '招标公告', region: '测试' }, sourceKey: ${JSON.stringify(`qa-h3-b-${stamp}`)} })`);
    assert(createdB.ok && createdB.value?.created, `建档 B 失败: ${createdB.error}`);
    pidB = createdB.value.project.projectId;
    for (const pid of [pidA, pidB]) {
      await run(`window.yibiao.bidprojects.setFeeStatus({ projectId: ${JSON.stringify(pid)}, status: 'not_required' })`);
      await run(`window.yibiao.bidprojects.transition({ projectId: ${JSON.stringify(pid)}, action: 'approve' })`);
    }
    const bound = await run(`window.yibiao.bidprojects.ensureWorkspace(${JSON.stringify(pidA)})`);
    assert(bound.ok, `绑定 A 失败: ${bound.error}`);
    const upA = await run(`window.yibiao.bidprojects.uploadTender({ projectId: ${JSON.stringify(pidA)}, filePaths: [${JSON.stringify(V5)}] })`);
    assert(upA.ok, `上传招标文件失败: ${upA.error}`);

    const bidFiles = [fileEntry(V5), fileEntry(EXPORT_FILE)];
    const payload = JSON.stringify({ tenderFile: null, tenderFiles: [], bidFiles });
    await ev(`window.yibiao.duplicateCheck.saveFiles({ tenderFiles: [], bidFiles: ${JSON.stringify(bidFiles)} })`);
    const started = await ev(`window.yibiao.tasks.startDuplicateAnalysis(${payload})`);
    assert(started && (started.taskId || started.task_id || started.status), `启动查重失败: ${JSON.stringify(started)}`);

    let runningStatus = '';
    for (let i = 0; i < 30; i += 1) {
      const st = await ev(`window.yibiao.duplicateCheck.loadState()`);
      runningStatus = String(st?.analysisTask?.status || '');
      if (runningStatus === 'running') break;
      await wait(200);
    }
    assert(runningStatus === 'running', `查重任务未进入 running（status=${runningStatus}）`);
    const sw = await run(`window.yibiao.bidprojects.ensureWorkspace(${JSON.stringify(pidB)})`);
    const busyError = sw.ok ? '' : sw.error;
    assert(/任务执行中|请等待完成/.test(busyError), `未观察到切项目被拒: ${busyError || '切换成功'}`);

    let status = '';
    for (let i = 0; i < 40; i += 1) {
      await wait(1500);
      const state = await ev(`window.yibiao.duplicateCheck.loadState()`);
      status = String(state?.analysisTask?.status || '');
      if (status === 'success' || status === 'error') break;
    }
    assert(status === 'success', `查重任务结束状态=${status} ${String((await ev(`window.yibiao.duplicateCheck.loadState()`))?.analysisTask?.error || '')}`);
    const switched = await run(`window.yibiao.bidprojects.ensureWorkspace(${JSON.stringify(pidB)})`);
    assert(switched.ok, `任务结束后仍不能切换: ${switched.error}`);
    const info = await ev(`window.yibiao.bidprojects.workspaceInfo()`);
    assert(info?.projectId === pidB, `切换后归属=${info?.projectId}`);
    const back = await run(`window.yibiao.bidprojects.ensureWorkspace(${JSON.stringify(pidA)})`);
    assert(back.ok, `切回 A 失败: ${back.error}`);
    return { busy: true, taskStatus: status };
  });

  await check('N-3', '存档载入：项目槽位拒绝、非项目槽位清绑定、可切回', async () => {
    assert(pidA, 'H-3 未创建项目');
    const bound = await run(`window.yibiao.bidprojects.ensureWorkspace(${JSON.stringify(pidA)})`);
    assert(bound.ok, `绑定 A 失败: ${bound.error}`);
    const projectA = await ev(`window.yibiao.bidprojects.get(${JSON.stringify(pidA)})`);
    assert(projectA?.workspaceSlotId, 'A 没有项目槽位');
    const boundReject = await run(`window.yibiao.workspaceSlots.load(${JSON.stringify(projectA.workspaceSlotId)})`);
    assert(!boundReject.ok && /属于项目|一键生成标书/.test(boundReject.error), `项目槽位未被拒绝: ${JSON.stringify(boundReject)}`);
    const saved = await run(`window.yibiao.workspaceSlots.save({ slotId: 'qa-n3-${stamp}', name: 'QA 非项目槽位' })`);
    assert(saved.ok && saved.value?.success, `保存非项目槽位失败: ${saved.error || JSON.stringify(saved.value)}`);
    const slotId = saved.value.slot?.slotId || saved.value.slotId;
    assert(slotId, '未拿到槽位 id');
    const loaded = await run(`window.yibiao.workspaceSlots.load(${JSON.stringify(slotId)})`);
    assert(loaded.ok, `载入非项目槽位失败: ${loaded.error}`);
    const info = await ev(`window.yibiao.bidprojects.workspaceInfo()`);
    assert(!info?.projectId, `载入后项目绑定未清除: ${info?.projectId}`);
    const restore = await run(`window.yibiao.bidprojects.ensureWorkspace(${JSON.stringify(pidA)})`);
    assert(restore.ok, `切回项目 A 失败: ${restore.error}`);
    const removed = await run(`window.yibiao.workspaceSlots.remove(${JSON.stringify(slotId)})`);
    assert(removed.ok, `删除非项目槽位失败: ${removed.error}`);
    return { boundRejected: true, bindingCleared: true, removed: true };
  });

  await check('R2-DOC', '文档解析组件状态探测', async () => {
    const status = await ev(`window.yibiao.documentParser.status()`);
    assert(status && typeof status.ready === 'boolean', 'status 结构异常');
    return { ready: status.ready, backends: (status.backends || []).map((b) => b.label) };
  });

  await check('R2-POLICY', '敏感字段策略默认 prefer-encrypt', async () => {
    const policy = await ev(`window.yibiao.credentialLibrary.getStoragePolicy()`);
    assert(policy?.policy === 'prefer-encrypt', `默认策略=${policy?.policy}`);
    return policy;
  });

  await check('R2-IPC', '第二轮新桥方法齐备', async () => {
    const bridge = await ev(`({
      saveGapDisposition: typeof window.yibiao?.rejectionClauses?.saveGapDisposition,
      gapDispositions: typeof window.yibiao?.rejectionClauses?.gapDispositions,
      docStatus: typeof window.yibiao?.documentParser?.status,
      setLibreOfficePath: typeof window.yibiao?.documentParser?.setLibreOfficePath,
      storagePolicy: typeof window.yibiao?.credentialLibrary?.setStoragePolicy,
    })`);
    assert(bridge.saveGapDisposition === 'function' && bridge.gapDispositions === 'function', 'gap 桥缺');
    assert(bridge.docStatus === 'function' && bridge.setLibreOfficePath === 'function', 'documentParser 桥缺');
    assert(bridge.storagePolicy === 'function', 'storagePolicy 桥缺');
    return bridge;
  });

  await check('CLEAN', '清理 QA 项目并恢复原工作区', async () => {
    for (const pid of [pidA, pidB]) {
      if (!pid) continue;
      const r = await run(`window.yibiao.bidprojects.remove(${JSON.stringify(pid)})`);
      assert(r.ok, `删除 ${pid.slice(0, 8)} 失败: ${r.error}`);
    }
    if (origInfo?.projectId) {
      const r = await run(`window.yibiao.bidprojects.ensureWorkspace(${JSON.stringify(origInfo.projectId)})`);
      assert(r.ok, `恢复原工作区失败: ${r.error}`);
      const info = await ev(`window.yibiao.bidprojects.workspaceInfo()`);
      assert(info?.projectId === origInfo.projectId, `恢复后归属=${info?.projectId}`);
    }
    return { restored: origInfo?.projectId?.slice(0, 8) || 'none' };
  });

  const pass = results.filter((r) => r.status === 'PASS').length;
  const fail = results.filter((r) => r.status === 'FAIL').length;
  console.log(`SUMMARY total=${results.length} pass=${pass} fail=${fail}`);
  try { fs.mkdirSync('E:/Project/_stage', { recursive: true }); fs.writeFileSync('E:/Project/_stage/qa-round2-results.json', JSON.stringify({ at: new Date().toISOString(), total: results.length, pass, fail, results }, null, 2)); } catch { /* ignore */ }
  ws.close();
  process.exit(fail > 0 ? 2 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
