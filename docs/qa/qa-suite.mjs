import fs from 'node:fs';
import path from 'node:path';

const PORT = Number(process.env.CDP_PORT);
const TS = Date.now().toString(36);
const TITLE_A = `QA-复测-A-${TS}`;
const TITLE_B = `QA-复测-B-${TS}`;
const SOURCE_A = `qa-a-${TS}`;
const SOURCE_B = `qa-b-${TS}`;
const STAGE = 'E:\\Project\\_stage';
const V3 = path.join(STAGE, 'tender-v3.docx');
const V4 = path.join(STAGE, 'tender-v4.docx');
const V5 = path.join(STAGE, 'tender-v5.docx');
const EXPORT_FILE = path.join(STAGE, 'silent-export.docx');

const results = [];
let pidA = '';
let pidB = '';
let versionA = '';
let subId = '';
let origInfo = null;
let origTenderFiles = 0;

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

function fileEntry(filePath) {
  const stat = fs.statSync(filePath);
  return {
    file_name: path.basename(filePath),
    file_path: filePath,
    extension: path.extname(filePath).toLowerCase(),
    size: stat.size,
    modified_at: new Date(stat.mtimeMs).toISOString(),
  };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const page = targets.find((x) => x.type === 'page' && x.url.startsWith('file:'));
  if (!page) throw new Error('未找到应用页面');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));
  let seq = 0;
  const pend = new Map();
  ws.addEventListener('message', (e) => {
    const p = JSON.parse(e.data);
    const f = pend.get(p.id);
    if (f) {
      pend.delete(p.id);
      f(p);
    }
  });
  const send = (m, params = {}) =>
    new Promise((res) => {
      const i = ++seq;
      pend.set(i, res);
      ws.send(JSON.stringify({ id: i, method: m, params }));
    });
  const ev = async (expr) => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r?.result?.exceptionDetails) {
      return { __exc: String(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text || '').slice(0, 400) };
    }
    return r?.result?.result?.value;
  };
  const run = async (expr) => {
    const r = await ev(expr);
    if (r && typeof r === 'object' && '__exc' in r) return { ok: false, error: r.__exc };
    return { ok: true, value: r };
  };
  await send('Runtime.enable');

  const step = async (id, title, fn) => {
    const started = Date.now();
    try {
      const detail = await fn();
      results.push({ id, title, status: 'PASS', detail, durationMs: Date.now() - started });
      const compact = typeof detail === 'string' ? detail : JSON.stringify(detail);
      console.log(`PASS  ${id}  ${title}  ${compact.slice(0, 160)}`);
    } catch (error) {
      const message = String(error?.message || error).slice(0, 300);
      results.push({ id, title, status: 'FAIL', detail: message, durationMs: Date.now() - started });
      console.log(`FAIL  ${id}  ${title}  ${message}`);
    }
  };

  // ---------- 初始状态 ----------
  try {
    origInfo = await ev(`window.yibiao.bidprojects.workspaceInfo()`);
    const tp = await ev(`(async () => { const s = await window.yibiao.technicalPlan.loadState(); return (s.tenderFiles || []).length; })()`);
    origTenderFiles = typeof tp === 'number' ? tp : 0;
    console.log(`INFO  初始工作区: ${origInfo?.projectId || '-'} / 招标文件数 ${origTenderFiles}`);
  } catch (error) {
    console.log('WARN  读取初始状态失败', error?.message);
  }

  // ---------- 1. 应用与引擎 ----------
  await step('APP-01', '应用标题与版本', async () => {
    const title = await ev(`document.title`);
    assert(title === '蚁创云智慧标书系统', `document.title=${title}`);
    const version = await ev(`window.yibiao.getVersion()`);
    assert(typeof version === 'string' && version.length > 0, '未取到版本号');
    return { title, version };
  });

  await step('APP-02', '桥接命名空间齐全', async () => {
    const names = ['bidprojects', 'bidmonitor', 'subscriptions', 'inbox', 'rejectionClauses', 'duplicateCheck', 'rejectionCheck', 'blindCheck', 'technicalPlan', 'tasks', 'export', 'config', 'workspaceSlots'];
    const found = await ev(`Object.fromEntries(${JSON.stringify(names)}.map((n) => [n, !!window.yibiao[n]]))`);
    const missing = names.filter((n) => !found?.[n]);
    assert(missing.length === 0, `缺少命名空间: ${missing.join(',')}`);
    return { namespaces: names.length };
  });

  await step('ENG-01', '监测引擎启动并就绪', async () => {
    await ev(`window.yibiao.bidmonitor.start()`);
    let status = '';
    for (let i = 0; i < 40; i += 1) {
      status = await ev(`(async () => (await window.yibiao.bidmonitor.getStatus()).status)()`);
      if (status === 'ready') break;
      await wait(1500);
    }
    assert(status === 'ready', `引擎状态=${status}`);
    return { status };
  });

  await step('ENG-02', '公告检索返回数据', async () => {
    const r = await ev(`window.yibiao.bidmonitor.search({ limit: 5, offset: 0 })`);
    assert(r && Array.isArray(r.items), '检索返回结构异常');
    assert(r.items.length > 0, `检索结果为空 total=${r.total}`);
    return { total: r.total, returned: r.items.length, firstTitle: String(r.items[0]?.title || '').slice(0, 24) };
  });

  // ---------- 2. 项目状态机与缴费/上传门禁 ----------
  await step('PROJ-01', '公告建档与幂等', async () => {
    const payload = `{ notice: { title: ${JSON.stringify(TITLE_A)}, url: 'https://example.com/qa-a', notice_type: '招标公告', region: '测试' }, sourceKey: ${JSON.stringify(SOURCE_A)} }`;
    const first = await run(`window.yibiao.bidprojects.createFromNotice(${payload})`);
    assert(first.ok, `建档失败: ${first.error}`);
    assert(first.value?.created === true, '首次建档 created 应为 true');
    pidA = first.value.project.projectId;
    assert(first.value.project.stage === 'candidate', `初始阶段=${first.value.project.stage}`);

    const second = await run(`window.yibiao.bidprojects.createFromNotice(${payload})`);
    assert(second.ok && second.value?.created === false, '重复 sourceKey 应返回 created:false');
    assert(second.value.project.projectId === pidA, '重复建档未命中同一项目');

    const actions = await ev(`window.yibiao.bidprojects.allowedActions(${JSON.stringify(pidA)})`);
    return { projectId: pidA.slice(0, 8), created: true, dedupe: true, allowedActions: Array.isArray(actions) ? actions.map((a) => a.action || a) : actions };
  });

  await step('PROJ-02', '缴费与阶段上传门禁', async () => {
    const call = (pid) => `window.yibiao.bidprojects.uploadTender({ projectId: ${JSON.stringify(pid)}, filePaths: [${JSON.stringify(V5)}] })`;
    const u1 = await ev(call(pidA));
    assert(u1?.success === false && String(u1.message).includes('缴费'), `未确认缴费仍可上传: ${JSON.stringify(u1)}`);

    const tr = await ev(`window.yibiao.bidprojects.transition({ projectId: ${JSON.stringify(pidA)}, action: 'approve' })`);
    assert(tr, 'approve 失败');

    const u2 = await ev(call(pidA));
    assert(u2?.success === false && String(u2.message).includes('缴费'), `已跟进但未确认缴费仍可上传: ${JSON.stringify(u2)}`);

    await ev(`window.yibiao.bidprojects.setFeeStatus({ projectId: ${JSON.stringify(pidA)}, status: 'unpaid' })`);
    const u3 = await ev(call(pidA));
    assert(u3?.success === false && String(u3.message).includes('待缴费'), `待缴费状态仍可上传: ${JSON.stringify(u3)}`);

    await ev(`window.yibiao.bidprojects.setFeeStatus({ projectId: ${JSON.stringify(pidA)}, status: 'not_required' })`);
    const u4 = await ev(call(pidA));
    assert(u4?.success === true, `确认无需缴费后上传失败: ${JSON.stringify(u4)}`);
    versionA = String(u4?.version?.versionId || '');
    assert(versionA, '上传成功但未返回版本 id');

    const project = await ev(`window.yibiao.bidprojects.get(${JSON.stringify(pidA)})`);
    assert(project?.stage === 'tender_uploaded', `上传后阶段=${project?.stage}`);
    assert(String(project?.tenderVersionId || '') === versionA, '项目未绑定最新版本');
    return {
      feeGate: 'unknown/unpaid 均被拦截',
      stage: project.stage,
      versionId: versionA.slice(0, 8),
      markdownChars: u4?.version?.markdownChars,
      contentHash: String(u4?.version?.contentHash || '').slice(0, 10),
    };
  });

  await step('PROJ-03', '状态机流转与非法流转拒绝', async () => {
    await ev(`window.yibiao.bidprojects.transition({ projectId: ${JSON.stringify(pidA)}, action: 'start-analysis' })`);
    assert((await ev(`window.yibiao.bidprojects.get(${JSON.stringify(pidA)})`))?.stage === 'analyzing', '未进入 analyzing');
    const dup = await run(`window.yibiao.bidprojects.transition({ projectId: ${JSON.stringify(pidA)}, action: 'start-analysis' })`);
    assert(dup.ok === false, 'analyzing 阶段重复 start-analysis 应被拒绝');
    await ev(`window.yibiao.bidprojects.transition({ projectId: ${JSON.stringify(pidA)}, action: 'start-drafting' })`);
    assert((await ev(`window.yibiao.bidprojects.get(${JSON.stringify(pidA)})`))?.stage === 'drafting', '未进入 drafting');
    const dup2 = await run(`window.yibiao.bidprojects.transition({ projectId: ${JSON.stringify(pidA)}, action: 'start-drafting' })`);
    assert(dup2.ok === false, 'drafting 阶段重复 start-drafting 应被拒绝');
    return { flow: 'approved→tender_uploaded→analyzing→drafting', illegalTransitionRejected: true };
  });

  // ---------- 3. 检查门禁与导出留痕 ----------
  await step('CHK-01', '未检查时禁止标记完成/导出', async () => {
    const blockedMark = await run(`window.yibiao.bidprojects.transition({ projectId: ${JSON.stringify(pidA)}, action: 'mark-checked' })`);
    assert(blockedMark.ok === false && String(blockedMark.error).includes('缺少检查'), `未检查仍可标记完成: ${blockedMark.error}`);

    const gate = await ev(`window.yibiao.bidprojects.checkGate(${JSON.stringify(pidA)})`);
    assert(gate?.ok === false, '门禁应为未通过');
    const missing = (gate?.missing || []).map((m) => m.type).sort();
    assert(JSON.stringify(missing) === JSON.stringify(['blind', 'duplicate', 'rejection']), `缺失项=${missing.join(',')}`);

    const blockedExport = await run(`window.yibiao.bidprojects.recordExport({ projectId: ${JSON.stringify(pidA)}, filePath: ${JSON.stringify(EXPORT_FILE)} })`);
    assert(blockedExport.ok === false && String(blockedExport.error).includes('阻止导出'), `未检查仍可导出: ${blockedExport.error}`);
    return { markBlocked: true, exportBlocked: true, missing };
  });

  await step('CHK-02', '记录必查项后门禁放行、阶段自动/手动推进', async () => {
    await ev(`window.yibiao.bidprojects.recordCheck({ projectId: ${JSON.stringify(pidA)}, checkType: 'blind', issues: [] })`);
    const g1 = await ev(`window.yibiao.bidprojects.checkGate(${JSON.stringify(pidA)})`);
    assert(g1.ok === false && (g1.missing || []).length === 2, `记录一项后门禁状态异常: ${JSON.stringify({ ok: g1?.ok, missing: g1?.missing })}`);
    await ev(`window.yibiao.bidprojects.recordCheck({ projectId: ${JSON.stringify(pidA)}, checkType: 'rejection', issues: [] })`);
    await ev(`window.yibiao.bidprojects.recordCheck({ projectId: ${JSON.stringify(pidA)}, checkType: 'duplicate', issues: [] })`);
    const g2 = await ev(`window.yibiao.bidprojects.checkGate(${JSON.stringify(pidA)})`);
    assert(g2?.ok === true, `三类通过后门禁仍为 false: ${JSON.stringify({ missing: g2?.missing, failed: g2?.failed, blocking: g2?.blocking })}`);
    await ev(`window.yibiao.bidprojects.transition({ projectId: ${JSON.stringify(pidA)}, action: 'mark-checked' })`);
    const project = await ev(`window.yibiao.bidprojects.get(${JSON.stringify(pidA)})`);
    assert(project?.stage === 'checked', `mark-checked 后阶段=${project?.stage}`);
    return { gateAfterAllPass: true, stage: project.stage };
  });

  await step('CHK-03', '高风险问题阻塞与处理', async () => {
    await ev(`window.yibiao.bidprojects.recordCheck({ projectId: ${JSON.stringify(pidA)}, checkType: 'blind', issues: [{ severity: 'high', title: 'QA 高风险问题' }] })`);
    const g1 = await ev(`window.yibiao.bidprojects.checkGate(${JSON.stringify(pidA)})`);
    assert(g1?.ok === false && (g1.blocking || []).length === 1, `高风险未阻塞: ${JSON.stringify({ ok: g1?.ok, blocking: g1?.blocking?.length })}`);
    const blocked = await run(`window.yibiao.bidprojects.recordExport({ projectId: ${JSON.stringify(pidA)}, filePath: ${JSON.stringify(EXPORT_FILE)} })`);
    assert(blocked.ok === false && String(blocked.error).includes('高风险'), `高风险未阻断导出: ${blocked.error}`);

    const issues = await ev(`window.yibiao.bidprojects.listCheckIssues({ projectId: ${JSON.stringify(pidA)} })`);
    const high = (issues || []).find((i) => i.severity === 'high' && i.resolution === 'open');
    assert(high, '未找到待处理高风险问题');
    const resolved = await ev(`window.yibiao.bidprojects.resolveCheckIssue({ issueId: ${JSON.stringify(high.issueId)}, resolution: 'fixed' })`);
    assert(resolved?.gate?.ok === true, `处理高风险后门禁未通过: ${JSON.stringify(resolved?.gate)}`);
    return { blockedBeforeResolve: true, resolvedResolution: resolved?.issue?.resolution, gateOkAfter: resolved?.gate?.ok };
  });

  await step('CHK-04', '必查项项目级配置读写', async () => {
    await ev(`window.yibiao.bidprojects.setRequiredChecks({ projectId: ${JSON.stringify(pidA)}, types: ['blind'] })`);
    const g1 = await ev(`window.yibiao.bidprojects.checkGate(${JSON.stringify(pidA)})`);
    assert((g1.required || []).map((x) => x.type).join(',') === 'blind', `必查项未生效: ${JSON.stringify(g1.required)}`);
    await ev(`window.yibiao.bidprojects.setRequiredChecks({ projectId: ${JSON.stringify(pidA)}, types: ['blind', 'rejection', 'duplicate'] })`);
    const g2 = await ev(`window.yibiao.bidprojects.checkGate(${JSON.stringify(pidA)})`);
    assert((g2.required || []).map((x) => x.type).join(',') === 'blind,rejection,duplicate', `必查项恢复失败`);
    return { custom: 'blind', restored: 'blind,rejection,duplicate' };
  });

  await step('CHK-05', '导出登记留痕与产物列表', async () => {
    const recorded = await ev(`window.yibiao.bidprojects.recordExport({ projectId: ${JSON.stringify(pidA)}, filePath: ${JSON.stringify(EXPORT_FILE)} })`);
    const artifact = recorded?.artifact;
    assert(artifact, '导出未返回产物记录');
    assert(/^[0-9a-f]{64}$/i.test(String(artifact.fileHash || '')), `fileHash 不是 sha256: ${artifact.fileHash}`);
    assert(Number(artifact.fileBytes) > 0, `fileBytes=${artifact.fileBytes}`);
    assert(recorded?.project?.stage === 'exported', `导出后阶段=${recorded?.project?.stage}`);
    assert(String(artifact.tenderVersionId || '') === versionA, `产物未绑定当前招标版本: ${artifact.tenderVersionId}`);

    const list = await ev(`window.yibiao.bidprojects.listExportArtifacts(${JSON.stringify(pidA)})`);
    assert(Array.isArray(list) && list.some((a) => a.artifactId === artifact.artifactId), '产物列表中找不到刚登记的产物');

    const events = await ev(`window.yibiao.bidprojects.events(${JSON.stringify(pidA)})`);
    const kinds = (events || []).map((e) => String(e.action || ''));
    assert(kinds.some((k) => String(k).includes('export')), `项目事件未记录导出: ${kinds.slice(0, 8)}`);
    return { artifactId: artifact.artifactId.slice(0, 8), hash: String(artifact.fileHash).slice(0, 12), bytes: artifact.fileBytes, stage: recorded.project.stage, eventKinds: kinds.length };
  });

  // ---------- 4. 版本链与多项目隔离 ----------
  await step('VER-01', '第二版上传与影响分析', async () => {
    const up = await ev(`window.yibiao.bidprojects.uploadTender({ projectId: ${JSON.stringify(pidA)}, filePaths: [${JSON.stringify(V4)}] })`);
    assert(up?.success === true, `第二版上传失败: ${JSON.stringify(up)}`);
    const versions = await ev(`window.yibiao.bidprojects.listTenderVersions(${JSON.stringify(pidA)})`);
    assert(versions.length === 2, `版本数=${versions.length}`);
    assert((versions[0].fileNames || []).some((n) => String(n).includes('tender-v4')), `最新版不是 v4: ${JSON.stringify(versions[0].fileNames)}`);
    assert(String(versions[0].contentHash) !== String(versions[1].contentHash), '两版 contentHash 相同（内容确实不同）');

    const impact = await ev(`window.yibiao.bidprojects.tenderImpact({ projectId: ${JSON.stringify(pidA)}, outlineTitles: [] })`);
    assert(impact?.ready === true, `影响分析未就绪: ${impact?.message || impact?.reason}`);
    assert(typeof impact.addedCount === 'number' && typeof impact.removedCount === 'number', '影响分析缺少行数统计');
    assert(String(impact.summary || '').length > 0, '影响分析缺少摘要');
    return { versions: 2, added: impact.addedCount, removed: impact.removedCount, risks: (impact.risks || []).map((r) => r.label), summary: impact.summary };
  });

  await step('ISO-01', '多项目工作区隔离与恢复', async () => {
    const createdB = await ev(`window.yibiao.bidprojects.createFromNotice({ notice: { title: ${JSON.stringify(TITLE_B)}, url: 'https://example.com/qa-b', notice_type: '招标公告', region: '测试' }, sourceKey: ${JSON.stringify(SOURCE_B)} })`);
    pidB = createdB.project.projectId;
    assert(createdB?.created === true, 'B 建档失败');

    await ev(`window.yibiao.bidprojects.ensureWorkspace(${JSON.stringify(pidB)})`);
    const infoB = await ev(`window.yibiao.bidprojects.workspaceInfo()`);
    assert(infoB?.projectId === pidB, `切换 B 后工作区归属=${infoB?.projectId}`);
    const bFiles = await ev(`(async () => { const s = await window.yibiao.technicalPlan.loadState(); return (s.tenderFiles || []).length; })()`);
    assert(bFiles === 0, `B 工作区应为空，实际招标文件数=${bFiles}`);

    const assertA = await run(`window.yibiao.bidprojects.assertWorkspace(${JSON.stringify(pidA)})`);
    assert(assertA.ok === false && String(assertA.error).includes('不属于'), `切换到 B 后 assertWorkspace(A) 未被拒绝: ${assertA.error}`);
    const assertB = await run(`window.yibiao.bidprojects.assertWorkspace(${JSON.stringify(pidB)})`);
    assert(assertB.ok === true, `assertWorkspace(B) 失败: ${assertB.error}`);

    const backToA = await run(`window.yibiao.bidprojects.ensureWorkspace(${JSON.stringify(pidA)})`);
    const infoA = await ev(`window.yibiao.bidprojects.workspaceInfo()`);
    assert(backToA.ok, `切回 A 失败: ${backToA.error}`);
    assert(infoA?.projectId === pidA, `切回 A 后归属=${infoA?.projectId}`);
    const aFiles = await ev(`(async () => { const s = await window.yibiao.technicalPlan.loadState(); return (s.tenderFiles || []).length; })()`);
    assert(aFiles >= 2, `切回 A 后招标文件数=${aFiles}（应恢复 A 的 2 份）`);
    return { bEmpty: bFiles === 0, mismatchRejected: true, restoredAFiles: aFiles, currentProject: infoA.projectId.slice(0, 8) };
  });

  await step('ISO-02', 'B 的跳过检查导出与备注留痕', async () => {
    await ev(`window.yibiao.bidprojects.ensureWorkspace(${JSON.stringify(pidB)})`);
    await ev(`window.yibiao.bidprojects.setFeeStatus({ projectId: ${JSON.stringify(pidB)}, status: 'not_required' })`);
    await ev(`window.yibiao.bidprojects.transition({ projectId: ${JSON.stringify(pidB)}, action: 'approve' })`);
    const up = await ev(`window.yibiao.bidprojects.uploadTender({ projectId: ${JSON.stringify(pidB)}, filePaths: [${JSON.stringify(V5)}] })`);
    assert(up?.success === true, `B 上传失败: ${JSON.stringify(up)}`);
    await ev(`window.yibiao.bidprojects.transition({ projectId: ${JSON.stringify(pidB)}, action: 'start-analysis' })`);
    await ev(`window.yibiao.bidprojects.transition({ projectId: ${JSON.stringify(pidB)}, action: 'start-drafting' })`);
    const blocked = await run(`window.yibiao.bidprojects.recordExport({ projectId: ${JSON.stringify(pidB)}, filePath: ${JSON.stringify(EXPORT_FILE)} })`);
    assert(blocked.ok === false && String(blocked.error).includes('阻止导出'), `B 未检查仍可导出: ${blocked.error}`);
    const override = await ev(`window.yibiao.bidprojects.recordExport({ projectId: ${JSON.stringify(pidB)}, filePath: ${JSON.stringify(EXPORT_FILE)}, overrideReason: 'QA 跳过检查' })`);
    assert(override?.artifact?.note?.includes('跳过检查门禁'), `跳过原因未写入产物备注: ${override?.artifact?.note}`);
    assert(override?.project?.stage === 'exported', `B 导出后阶段=${override?.project?.stage}`);
    await ev(`window.yibiao.bidprojects.ensureWorkspace(${JSON.stringify(pidA)})`);
    return { blocked: true, overrideRecorded: override?.artifact?.note };
  });

  // ---------- 5. 检查模块桥接与自动同步 ----------
  await step('SYNC-01', '检查模块桥接同步（只读真实模块状态）', async () => {
    const r = await ev(`window.yibiao.bidprojects.syncChecks(${JSON.stringify(pidA)})`);
    assert(r && Array.isArray(r.results), 'syncChecks 返回结构异常');
    assert(r.results.length === 3, `同步模块数=${r.results.length}`);
    const labels = r.results.map((x) => `${x.label}:${x.synced ? 'synced' : x.reason}`);
    assert(r.gate && typeof r.gate.ok === 'boolean', 'syncChecks 未返回门禁');
    return { results: labels, gateOk: r.gate.ok };
  });

  await step('SYNC-02', '检查任务完成自动同步钩子', async () => {
    const before = await ev(`window.yibiao.bidprojects.checkAutoSyncStatus()`);
    const snap = await ev(`window.yibiao.bidprojects.triggerCheckAutoSync('blind-check-run')`);
    assert(snap && typeof snap === 'object', '未返回自动同步快照');
    assert(snap.taskType === 'blind-check-run', `taskType=${snap.taskType}`);
    assert(snap.projectId === pidA, `同步归属项目=${snap.projectId}`);
    assert(Array.isArray(snap.syncedTypes), 'syncedTypes 缺失');
    return { before: before?.taskType || null, snapshot: { taskType: snap.taskType, projectId: String(snap.projectId).slice(0, 8), syncedTypes: snap.syncedTypes, gateOk: snap.gateOk, message: snap.message } };
  });

  // ---------- 6. 条款库与风险补全 ----------
  await step('CLAUSE-01', '条款库统计/列表/风险补全', async () => {
    const stats = await ev(`window.yibiao.rejectionClauses.stats()`);
    assert(stats && stats.total > 0, '条款库为空');
    const list = await ev(`window.yibiao.rejectionClauses.list({ limit: 3 })`);
    assert(list?.items?.length === 3, `列表条数=${list?.items?.length}`);
    assert(list.items.every((i) => i.text && i.categoryLabel && typeof i.sourceCount === 'number'), '条目字段缺失');

    const md = '# 招标文件中明确提到的\n\n## 无效投标\n- 逾期递交或未按要求提交响应文件的，投标无效\n\n## 废标项\n- 有效投标人不足三家的，本项目废标\n';
    const gap = await ev(`window.yibiao.rejectionClauses.gaps({ markdown: ${JSON.stringify(md)}, minSourceCount: 1 })`);
    assert(gap?.ready === true, `风险补全未就绪: ${gap?.message}`);
    assert(gap.libraryCount === stats.total, `libraryCount=${gap.libraryCount} 与库总数 ${stats.total} 不一致`);
    assert(gap.coveredCount + gap.gapCount === gap.libraryCount, '覆盖数+遗漏数 != 库条款数');
    const noMd = await ev(`window.yibiao.rejectionClauses.gaps({})`);
    assert(noMd?.ready === false && noMd.reason === 'no-current-clauses', `无解析结果时返回异常: ${JSON.stringify(noMd)}`);
    const hc = await ev(`window.yibiao.rejectionClauses.harvestCurrent()`);
    assert(hc && typeof hc.harvested === 'boolean' && typeof hc.message === 'string', 'harvestCurrent 返回异常');
    return { total: stats.total, byCategory: stats.byCategory, gap: { library: gap.libraryCount, covered: gap.coveredCount, gaps: gap.gapCount, threshold: gap.threshold, exampleGap: gap.gaps?.[0]?.text?.slice(0, 30) }, harvestCurrent: { harvested: hc.harvested, message: hc.message } };
  });

  await step('CLAUSE-02', '真实解析未产出时自动沉淀给可读原因', async () => {
    const state = await ev(`(async () => { const s = await window.yibiao.rejectionCheck.loadState(); return { extraction: s.invalidBidAndRejectionItems?.status, contentLen: String(s.invalidBidAndRejectionItems?.content || '').length }; })()`);
    const snap = await ev(`window.yibiao.rejectionClauses.triggerAutoHarvest('rejection-items-extraction')`);
    assert(snap && typeof snap.harvested === 'boolean' && typeof snap.message === 'string', '自动沉淀返回异常');
    if (state.contentLen === 0) {
      assert(snap.harvested === false && snap.message.length > 0, `空内容应返回 harvested:false + 原因，实际 ${JSON.stringify(snap)}`);
    }
    const stats = await ev(`window.yibiao.rejectionClauses.stats()`);
    return { rejectionState: state, snapshot: { harvested: snap.harvested, message: snap.message }, libraryTotal: stats.total };
  });

  // ---------- 7. 查重 ----------
  await step('DUP-01', '查重任务全链路与自动同步', async () => {
    await ev(`window.yibiao.bidprojects.ensureWorkspace(${JSON.stringify(pidA)})`);
    const bidFiles = [fileEntry(V5), fileEntry(EXPORT_FILE)];
    const payload = JSON.stringify({ tenderFile: null, tenderFiles: [], bidFiles });
    await ev(`window.yibiao.duplicateCheck.saveFiles({ tenderFiles: [], bidFiles: ${JSON.stringify(bidFiles)} })`);
    const started = await ev(`window.yibiao.tasks.startDuplicateAnalysis(${payload})`);
    assert(started && (started.taskId || started.task_id || started.status), `启动查重失败: ${JSON.stringify(started)}`);

    let status = '';
    let state = null;
    for (let i = 0; i < 60; i += 1) {
      await wait(3000);
      state = await ev(`window.yibiao.duplicateCheck.loadState()`);
      status = String(state?.analysisTask?.status || '');
      if (status === 'success' || status === 'error') break;
    }
    assert(status === 'success', `查重任务状态=${status} error=${state?.analysisTask?.error || ''}`);
    const sections = ['metadataAnalysis', 'outlineAnalysis', 'contentAnalysis', 'imageAnalysis'].map((k) => `${k}=${state?.[k]?.status}`);
    const duplicateSentences = (state?.contentAnalysis?.duplicateSentences || []).length;
    const pairs = (state?.outlineAnalysis?.pairwiseSimilarities || []).length;

    await wait(1500);
    const auto = await ev(`window.yibiao.bidprojects.checkAutoSyncStatus()`);
    assert(auto && auto.taskType === 'duplicate-analysis', `自动同步未记录查重任务: ${JSON.stringify(auto)}`);
    assert(auto.projectId === pidA, `自动同步归属项目=${auto.projectId}（期望 ${pidA}）`);
    return { status, sections, duplicateSentences, pairs, autoSync: { taskType: auto.taskType, syncedTypes: auto.syncedTypes, gateOk: auto.gateOk, skipped: auto.skipped } };
  });

  // ---------- 8. 订阅与站内收件箱 ----------
  await step('SUB-01', '订阅匹配、收件箱审核与未读徽标', async () => {
    // 清理历史遗留订阅，保证未读计数从一个确定基线开始（否则残留项会污染断言）
    await ev(`(async () => { const list = await window.yibiao.subscriptions.list(); for (const s of list || []) { await window.yibiao.subscriptions.remove(s.subscriptionId); } return true; })()`);
    const saved = await ev(`window.yibiao.subscriptions.save({ name: 'QA-复测订阅', includeWords: ['青浦一中'], includeHistory: true, enabled: true })`);
    subId = saved?.subscriptionId || '';
    assert(subId, '订阅保存失败');
    let scan = await ev(`window.yibiao.subscriptions.scanNow()`);
    if (!scan?.matched) {
      await ev(`window.yibiao.subscriptions.save({ subscriptionId: ${JSON.stringify(subId)}, name: 'QA-复测订阅', includeWords: ['消防'], includeHistory: true, enabled: true })`);
      scan = await ev(`window.yibiao.subscriptions.scanNow()`);
    }
    assert(scan && scan.scanned > 0, `扫描 scanned=${scan?.scanned}`);
    assert(scan.matched > 0, `扫描无命中：${JSON.stringify(scan)}`);

    const unread = await ev(`window.yibiao.inbox.unreadCount()`);
    assert(unread > 0, `未读数为 ${unread}`);

    // 徽标由侧边栏 30s 轮询驱动：先断言徽标出现（此时至少有一条未读）
    let badge = null;
    for (let i = 0; i < 36; i += 1) {
      badge = await ev(`(() => { const n = document.querySelector('.nav-unread-badge'); return n ? n.textContent.trim() : null; })()`);
      if (badge) break;
      await wait(2500);
    }
    const unreadForBadge = await ev(`window.yibiao.inbox.unreadCount()`);
    assert(badge, `等待 90s 后侧边栏仍未出现未读徽标（当前未读 ${unreadForBadge}）`);

    // 舍弃一条：必须填写原因；填了之后状态变 ignored 且未读减一
    const inbox = await ev(`window.yibiao.inbox.list({ limit: 1 })`);
    const item = inbox?.items?.[0];
    assert(item?.itemId, '收件箱为空');

    const discardNoReason = await run(`window.yibiao.inbox.discard({ itemId: ${JSON.stringify(item.itemId)} })`);
    assert(discardNoReason.ok === false && String(discardNoReason.error).includes('舍弃必须填写原因'), `无原因舍弃未拒绝: ${discardNoReason.error}`);

    const discarded = await ev(`window.yibiao.inbox.discard({ itemId: ${JSON.stringify(item.itemId)}, reason: 'QA 舍弃测试' })`);
    assert(discarded?.status === 'ignored', `舍弃后状态=${discarded?.status}`);
    assert(discarded?.discardReason === 'QA 舍弃测试', `舍弃原因未落库: ${JSON.stringify(discarded?.discardReason)}`);
    const unreadAfter = await ev(`window.yibiao.inbox.unreadCount()`);
    assert(unreadAfter === unread - 1, `舍弃后未读 ${unreadAfter}（期望 ${unread - 1}）`);

    return { scan, initialUnread: unread, afterDiscardUnread: unreadAfter, badge, discarded: discarded.status, discardReason: discarded.discardReason };
  });

  // ---------- 9. UI 冒烟 ----------
  await step('UI-01', '商机监测页列表布局与渲染', async () => {
    // 先切到设置再切回，强制重新挂载商机监测页，确保项目列表包含本轮新建的 QA 项目
    await ev(`(() => { const s = Array.from(document.querySelectorAll('button,a')).find((n) => (n.textContent || '').trim() === '设置'); s && s.click(); return !!s; })()`);
    await wait(1200);
    await ev(`(() => { const b = Array.from(document.querySelectorAll('button,a')).find((n) => (n.textContent || '').trim().startsWith('商机监测')); b && b.click(); return !!b; })()`);
    for (let i = 0; i < 20; i += 1) {
      const has = await ev(`!!document.querySelector('.bm-page')`);
      if (has) break;
      await wait(800);
    }
    await wait(1200);
    await ev(`(() => { const b = Array.from(document.querySelectorAll('button')).find((x) => x.textContent.trim() === '查询'); b && b.click(); return !!b; })()`);
    await wait(5000);
    const layout = await ev(`(() => {
      const rect = (el) => { const r = el.getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom) }; };
      const items = Array.from(document.querySelectorAll('.bm-item')).map(rect);
      let overlaps = 0;
      for (let i = 1; i < items.length; i += 1) { if (items[i].top < items[i - 1].bottom - 1) overlaps += 1; }
      const page = document.querySelector('.bm-page');
      return { itemCount: items.length, overlaps, lists: document.querySelectorAll('.bm-list').length, scrollHeight: page?.scrollHeight || 0, clientHeight: page?.clientHeight || 0 };
    })()`);
    assert(layout.itemCount > 0, '页面未渲染列表行');
    assert(layout.overlaps === 0, `存在 ${layout.overlaps} 处行重叠`);
    return layout;
  });

  await step('UI-02', '向导检查入口与必查项弹窗', async () => {
    const openedWizard = await ev(`(() => {
      const li = Array.from(document.querySelectorAll('.bm-item')).find((row) => (row.innerText || '').includes(${JSON.stringify(TITLE_A)}));
      if (!li) return 'NO_ROW';
      const b = Array.from(li.querySelectorAll('button')).find((x) => x.textContent.trim() === '一键生成标书');
      if (!b) return 'NO_BTN';
      b.click();
      return 'CLICKED';
    })()`);
    assert(openedWizard === 'CLICKED', `打开向导失败: ${openedWizard}`);
    await wait(4000);
    const openedCheck = await ev(`(() => {
      const step = Array.from(document.querySelectorAll('.bm-pipe-step')).find((li) => (li.innerText || '').includes('标书检查'));
      if (!step) return 'NO_STEP';
      const b = Array.from(step.querySelectorAll('button')).find((x) => x.textContent.includes('打开检查与门禁'));
      if (!b) return 'NO_BTN';
      b.click();
      return 'CLICKED';
    })()`);
    assert(openedCheck === 'CLICKED', `打开检查弹窗失败: ${openedCheck}`);
    await wait(3000);
    const ui = await ev(`(() => {
      const block = document.querySelector('.bm-check-required');
      const checked = Array.from(document.querySelectorAll('.bm-check-required-list label.is-checked span')).map((n) => n.textContent.trim());
      const gate = document.querySelector('.bm-check-gate')?.innerText?.replace(/\\s+/g, ' ').slice(0, 60) || '';
      return { hasRequired: !!block, checked, gate };
    })()`);
    assert(ui.hasRequired, '检查弹窗内未渲染必查项区块');
    assert(ui.checked.length > 0, '必查项没有勾选项');
    // 关闭弹层
    await ev(`(() => { const bs = Array.from(document.querySelectorAll('.app-dialog-card button')).filter((b) => b.textContent.trim() === '关闭'); bs.forEach((b) => b.click()); return bs.length; })()`);
    await wait(800);
    await ev(`(() => { const bs = Array.from(document.querySelectorAll('.app-dialog-card button')).filter((b) => b.textContent.trim() === '关闭'); bs.forEach((b) => b.click()); return bs.length; })()`);
    return ui;
  });

  // ---------- 清理与恢复 ----------
  await step('CLEAN-01', '测试数据清理与工作区恢复', async () => {
    const removedA = await ev(`window.yibiao.bidprojects.remove(${JSON.stringify(pidA)})`);
    const removedB = await ev(`window.yibiao.bidprojects.remove(${JSON.stringify(pidB)})`);
    assert(removedA?.removed === true && removedB?.removed === true, '测试项目删除失败');
    const remaining = await ev(`window.yibiao.bidprojects.list({ limit: 300 })`);
    const leftovers = (remaining?.items || []).filter((p) => p.title === TITLE_A || p.title === TITLE_B);
    assert(leftovers.length === 0, `仍有残留测试项目 ${leftovers.length}`);

    if (subId) await ev(`window.yibiao.subscriptions.remove(${JSON.stringify(subId)})`);
    const unread = await ev(`window.yibiao.inbox.unreadCount()`);
    assert(unread === 0, `清理后未读=${unread}`);

    // 恢复一个仍然存在的、已绑定工作区的项目（原项目可能在历史运行中被删）
    const candidates = await ev(`(async () => { const r = await window.yibiao.bidprojects.list({ limit: 200 }); return (r.items || []).filter((p) => p.workspaceSlotId).slice(0, 5).map((p) => ({ id: p.projectId, title: p.title })); })()`);
    const target = (candidates || []).find((item) => item.id === origInfo?.projectId) || (candidates || [])[0];
    assert(target, '没有可用于恢复工作区的项目');
    const restoreResult = await ev(`window.yibiao.bidprojects.ensureWorkspace(${JSON.stringify('__TARGET__')})`.replace('__TARGET__', target.id));
    assert(!restoreResult || !restoreResult.__exc, `恢复工作区调用失败: ${JSON.stringify(restoreResult).slice(0, 200)}`);
    const info = await ev(`window.yibiao.bidprojects.workspaceInfo()`);
    assert(info?.projectId === target.id, `恢复工作区失败: 当前 ${info?.projectId}，期望 ${target.id}`);
    return { removedProjects: 2, restoredWorkspace: String(origInfo?.projectId || '').slice(0, 8), restoredTenderFiles: origTenderFiles, unreadAfterCleanup: unread };
  });

  // ---------- 汇总 ----------
  const pass = results.filter((r) => r.status === 'PASS').length;
  const fail = results.filter((r) => r.status === 'FAIL').length;
  const meta = {
    at: new Date().toISOString(),
    appVersion: await ev(`window.yibiao.getVersion()`),
    userAgent: await ev(`navigator.userAgent`),
    platform: await ev(`window.yibiao.platform`),
    port: PORT,
    titleA: TITLE_A,
    titleB: TITLE_B,
    total: results.length,
    pass,
    fail,
    results,
  };
  fs.writeFileSync('E:/Project/_stage/qa-results.json', JSON.stringify(meta, null, 2));
  console.log(`SUMMARY total=${results.length} pass=${pass} fail=${fail}`);
  ws.close();
  process.exit(fail > 0 ? 2 : 0);
}

main().catch((e) => {
  console.error('SUITE FAILED:', e?.message || e);
  fs.writeFileSync('E:/Project/_stage/qa-results.json', JSON.stringify({ fatal: String(e?.stack || e), results }, null, 2));
  process.exit(1);
});





