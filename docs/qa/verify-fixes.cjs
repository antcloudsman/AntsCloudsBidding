const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('E:/Project/AntsCloudsBidding/client/node_modules/better-sqlite3');
const { createBidProjectStore } = require('E:/Project/AntsCloudsBidding/client/electron/services/bidProjectStore.cjs');
const { createWorkspaceSlotStore } = require('E:/Project/AntsCloudsBidding/client/electron/services/workspaceSlotStore.cjs');
const { createSubscriptionStore } = require('E:/Project/AntsCloudsBidding/client/electron/services/subscriptionStore.cjs');
const { createRejectionClauseStore } = require('E:/Project/AntsCloudsBidding/client/electron/services/rejectionClauseStore.cjs');
const { createClauseGapService } = require('E:/Project/AntsCloudsBidding/client/electron/services/clauseGapService.cjs');
const { createCheckModuleBridge } = require('E:/Project/AntsCloudsBidding/client/electron/services/checkModuleBridge.cjs');

const results = [];
function check(id, title, fn) {
  try {
    const detail = fn();
    results.push({ id, title, status: 'PASS', detail });
    console.log(`PASS ${id} ${title} ${JSON.stringify(detail).slice(0, 220)}`);
  } catch (e) {
    results.push({ id, title, status: 'FAIL', detail: String(e.message || e) });
    console.log(`FAIL ${id} ${title} ${e.message || e}`);
  }
}
function assert(c, m) { if (!c) throw new Error(m); }

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'antz-verify-'));
const app = { getPath: () => userData };
const db = new Database(':memory:');
const store = createBidProjectStore({ db, app });
const slotStore = createWorkspaceSlotStore({ app, db });

check('N-1', '槽位标识拒绝 .. / . 且不越出根目录', () => {
  const bad = ['..', '.'];
  for (const id of bad) {
    let threw = false;
    try { slotStore.slotDir(id); } catch { threw = true; }
    assert(threw, `slotDir(${JSON.stringify(id)}) 未拒绝`);
  }
  let removeThrew = false;
  try { slotStore.remove('..'); } catch { removeThrew = true; }
  assert(removeThrew, 'remove("..") 未拒绝');
  assert(fs.existsSync(userData), 'userData 目录被删除！');
  const ok = slotStore.slotDir('slot-a');
  assert(ok.startsWith(path.join(userData, 'workspace-slots')), `合法槽位路径异常: ${ok}`);
  return { rejected: bad, userDataIntact: true, legalPath: 'slot-a' };
});

check('H-1', 'setStage 不再通过 IPC/preload 暴露', () => {
  const ipc = fs.readFileSync('E:/Project/AntsCloudsBidding/client/electron/ipc/bidProjectIpc.cjs', 'utf-8');
  const preload = fs.readFileSync('E:/Project/AntsCloudsBidding/client/electron/preload.cjs', 'utf-8');
  assert(!ipc.includes("'bidproject:set-stage'"), 'IPC 仍注册 set-stage');
  assert(!preload.includes('bidproject:set-stage'), 'preload 仍暴露 set-stage');
  // store 内保留（给迁移脚本），但 IPC 不可达
  assert(typeof store.setStage === 'function', 'store.setStage 应保留');
  return { ipcRemoved: true, preloadRemoved: true, storeKept: true };
});

// 准备一个项目 + 版本
const created = store.createFromNotice({ notice: { title: '验证项目', url: 'https://e.com/v' }, sourceKey: 'verify-1' });
const pid = created.project.projectId;
store.setFeeStatus(pid, 'not_required');
store.transition(pid, 'approve');
db.prepare('UPDATE bid_project SET tender_version_id = ?, stage = ? WHERE project_id = ?').run('version-1', 'drafting', pid);

check('H-2', '换版后旧检查记录失效、新版本重跑恢复', () => {
  store.recordCheckRun(pid, { checkType: 'blind', issues: [] });
  store.recordCheckRun(pid, { checkType: 'rejection', issues: [] });
  store.recordCheckRun(pid, { checkType: 'duplicate', issues: [] });
  const g1 = store.checkGate(pid);
  assert(g1.ok === true, `v1 应通过: ${JSON.stringify(g1.missing)}`);
  db.prepare('UPDATE bid_project SET tender_version_id = ? WHERE project_id = ?').run('version-2', pid);
  const g2 = store.checkGate(pid);
  assert(g2.ok === false, '换版后仍通过');
  assert(g2.missing.every((m) => m.reason === 'stale-version'), `reason=${JSON.stringify(g2.missing.map((m) => m.reason))}`);
  store.recordCheckRun(pid, { checkType: 'blind', issues: [] });
  store.recordCheckRun(pid, { checkType: 'rejection', issues: [] });
  store.recordCheckRun(pid, { checkType: 'duplicate', issues: [] });
  const g3 = store.checkGate(pid);
  assert(g3.ok === true, '新版本重跑后仍未通过');
  return { v1: g1.ok, v2BeforeRerun: g2.ok, v2AfterRerun: g3.ok };
});

check('N-2', '门禁只认最新一次检查的问题', () => {
  store.recordCheckRun(pid, { checkType: 'blind', issues: [{ severity: 'high', title: '旧问题' }] });
  const g1 = store.checkGate(pid);
  assert(g1.ok === false && g1.blocking.length === 1, `应立即阻塞: ok=${g1.ok}`);
  store.recordCheckRun(pid, { checkType: 'blind', issues: [] });
  const g2 = store.checkGate(pid);
  assert(g2.ok === true, `重跑通过后仍阻塞: ${JSON.stringify(g2.blocking.map((b) => b.title))}`);
  // 中风险不累积
  store.recordCheckRun(pid, { checkType: 'duplicate', issues: [{ severity: 'medium', title: '重复句' }] });
  const p1 = store.checkGate(pid).pendingMedium;
  store.recordCheckRun(pid, { checkType: 'duplicate', issues: [{ severity: 'medium', title: '重复句' }] });
  const p2 = store.checkGate(pid).pendingMedium;
  assert(p1 === 1 && p2 === 1, `pendingMedium 累积: ${p1} -> ${p2}`);
  // 恢复干净状态
  store.recordCheckRun(pid, { checkType: 'duplicate', issues: [] });
  return { blockedThenPass: true, pendingMediumStable: `${p1}->${p2}` };
});

check('M-2', 'remove 级联清理全部子表与快照目录', () => {
  const tmp = store.createFromNotice({ notice: { title: '待删项目', url: 'https://e.com/del' }, sourceKey: 'verify-del' });
  const delId = tmp.project.projectId;
  store.setFeeStatus(delId, 'not_required');
  store.transition(delId, 'approve');
  store.recordTenderVersion(delId, { fileNames: ['a.docx'], markdown: '# 招标文件\n内容' });
  store.recordCheckRun(delId, { checkType: 'blind', issues: [{ severity: 'high', title: 'x' }] });
  const snapshotDir = path.join(userData, 'bid-projects', delId);
  assert(fs.existsSync(snapshotDir), '快照目录未创建');
  const before = {
    versions: db.prepare('SELECT count(*) n FROM bid_project_tender_version WHERE project_id=?').get(delId).n,
    events: db.prepare('SELECT count(*) n FROM bid_project_event WHERE project_id=?').get(delId).n,
  };
  store.remove(delId);
  const after = {
    project: db.prepare('SELECT count(*) n FROM bid_project WHERE project_id=?').get(delId).n,
    versions: db.prepare('SELECT count(*) n FROM bid_project_tender_version WHERE project_id=?').get(delId).n,
    events: db.prepare('SELECT count(*) n FROM bid_project_event WHERE project_id=?').get(delId).n,
    runs: db.prepare('SELECT count(*) n FROM bid_check_run WHERE project_id=?').get(delId).n,
    issues: db.prepare('SELECT count(*) n FROM bid_check_issue WHERE project_id=?').get(delId).n,
    dirExists: fs.existsSync(snapshotDir),
  };
  assert(after.project === 0 && after.versions === 0 && after.events === 0 && after.runs === 0 && after.issues === 0,
    `子表残留: ${JSON.stringify(after)}`);
  assert(after.dirExists === false, '快照目录未删除');
  return { before, after };
});

check('M-1', '槽位快照包含 technical_plan_tasks', () => {
  const source = fs.readFileSync('E:/Project/AntsCloudsBidding/client/electron/services/workspaceSlotStore.cjs', 'utf-8');
  const block = source.slice(source.indexOf('const SLOT_TABLES'), source.indexOf('];', source.indexOf('const SLOT_TABLES')));
  assert(block.includes("'technical_plan_tasks'"), 'SLOT_TABLES 缺 technical_plan_tasks');
  // 内存库没有上游表结构，这里按上游定义补一张最小表
  db.exec(`CREATE TABLE IF NOT EXISTS technical_plan_tasks (
    type TEXT PRIMARY KEY, task_id TEXT NOT NULL, status TEXT NOT NULL, progress INTEGER NOT NULL DEFAULT 0,
    stats_json TEXT NOT NULL DEFAULT '{}', error TEXT NOT NULL DEFAULT '', pause_requested INTEGER NOT NULL DEFAULT 0,
    started_at TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT ''
  )`);
  // 行为：写入任务行 → 保存槽位 → 清空 → 加载 → 任务行恢复
  db.prepare('DELETE FROM technical_plan_tasks').run();
  db.prepare("INSERT INTO technical_plan_tasks (type, task_id, status, progress, stats_json, error, pause_requested, started_at, updated_at) VALUES ('outline-generation','t1','success',100,'{}','',0,'2026-01-01','2026-01-01')").run();
  slotStore.save('slot-tasks', { name: '任务快照' });
  db.prepare('DELETE FROM technical_plan_tasks').run();
  slotStore.load('slot-tasks');
  const rows = db.prepare('SELECT type, task_id FROM technical_plan_tasks').all();
  assert(rows.length === 1 && rows[0].task_id === 't1', `任务行未恢复: ${JSON.stringify(rows)}`);
  return { restored: rows };
});

check('M-5', 'listWithSummary 一次返回四类聚合', () => {
  // 先给项目造一条真实版本记录（此前只 UPDATE 了 tender_version_id，版本数为 0 是正确结果）
  store.recordTenderVersion(pid, { fileNames: ['tender-v1.docx'], markdown: '# 招标\u6b63\u6587' });
  const page = store.listWithSummary({ limit: 10 });
  assert(page.items.length > 0, '无项目');
  const summary = page.summaries[pid];
  assert(summary, '缺少当前项目摘要');
  for (const key of ['staleCount', 'versionCount', 'artifactCount']) {
    assert(typeof summary[key] === 'number', `${key} 不是数字`);
  }
  assert(Array.isArray(summary.actions), 'actions 不是数组');
  assert(summary.versionCount >= 1, `版本数=${summary.versionCount}`);
  return { projeto: page.items.length, summary: { stale: summary.staleCount, versions: summary.versionCount, artifacts: summary.artifactCount, actions: summary.actions.length } };
});

check('M-4', '条款库全量读取（listAll）不受 500 上限', () => {
  const clauseStore = createRejectionClauseStore({ db });
  // 造 520 条不重复条款
  const lines = [];
  for (let i = 0; i < 520; i += 1) lines.push(`- 第 ${i} 条独特条款内容用于验证全量读取`);
  const md = `# 招标文件中明确提到的\n\n## 无效投标\n${lines.join('\n')}\n`;
  const harvest = clauseStore.harvestFromMarkdown({ projectId: '', sourceTitle: '全量测试', markdown: md });
  assert(harvest.added === 520, `added=${harvest.added}`);
  const paged = clauseStore.list({ limit: 5000 });
  assert(paged.items.length === 500, `分页应被钳到 500，实际 ${paged.items.length}`);
  const all = clauseStore.listAll();
  assert(all.length >= 520, `listAll 返回 ${all.length}（应 ≥520）`);
  const gap = createClauseGapService({ rejectionClauseStore: clauseStore })
    .analyze({ markdown: '# 招标文件中明确提到的\n\n## 无效投标\n- 第 0 条独特条款内容用于验证全量读取\n', minSourceCount: 1, limit: 1000 });
  assert(gap.libraryCount >= 520, `gap.libraryCount=${gap.libraryCount}（应为全量）`);
  return { harvested: harvest.added, paged: paged.items.length, all: all.length, gapLibrary: gap.libraryCount };
});

check('N-4', '历史回填：放开时间下界且只做一次', () => {
  const source = fs.readFileSync('E:/Project/AntsCloudsBidding/client/electron/services/subscriptionScanner.cjs', 'utf-8');
  assert(source.includes('needsHistory'), '缺少 needsHistory 判定');
  assert(/needsHistory\)? \? '' :/.test(source) || source.includes("const dateFrom = needsHistory ? '' :"), 'dateFrom 未按历史回填放开');
  assert(source.includes('!item.lastScanAt'), '历史回填未做成一次性（缺 lastScanAt 条件）');
  assert(source.includes('HISTORY_MAX_PAGES'), '缺少历史页数上限');
  assert(source.includes('truncated'), '缺少截断标记');
  return { historyWindow: true, oneShot: true, truncatedFlag: true };
});

check('N-5', '舍弃原因落库', () => {
  const subStore = createSubscriptionStore({ db });
  const sub = subStore.saveSubscription({ name: '验证订阅', includeWords: ['测试'] });
  subStore.insertInbox(sub.subscriptionId, { id: 'notice-1', title: '测试公告' }, ['测试']);
  const item = subStore.listInbox({ limit: 1 }).items[0];
  assert(item, '收件箱为空');
  const updated = subStore.updateInboxStatus(item.itemId, 'ignored', { reason: '与业务无关' });
  assert(updated.status === 'ignored', '状态未更新');
  assert(updated.discardReason === '与业务无关', `原因未落库: ${JSON.stringify(updated.discardReason)}`);
  const reloaded = subStore.getInboxItem(item.itemId);
  assert(reloaded.discardReason === '与业务无关', '原因未持久化');
  return { status: updated.status, reason: reloaded.discardReason };
});

check('H-2c', '检查桥接去重按版本隔离', () => {
  // 固定一个版本基线（前面的用例可能刚换过版本）
  db.prepare('UPDATE bid_project SET tender_version_id = ? WHERE project_id = ?').run('version-stable', pid);
  const bridge = createCheckModuleBridge({
    bidProjectStore: store,
    blindCheckStore: { loadBlindCheck: () => ({ result: { status: 'success' }, issues: [] }) },
    rejectionCheckStore: { loadRejectionCheck: () => ({ rejectionCheckResult: { status: 'success', findings: [] } }) },
    duplicateCheckStore: { loadDuplicateCheck: () => ({ outlineAnalysis: { status: 'success' }, contentAnalysis: { status: 'success' } }) },
  });
  bridge.syncFromModules(pid);
  const before = store.listCheckRuns(pid).length;
  bridge.syncFromModules(pid);
  const first = store.listCheckRuns(pid).length;
  bridge.syncFromModules(pid);
  const second = store.listCheckRuns(pid).length;
  assert(first === before, `同版本同步应去重: ${before} -> ${first}`);
  assert(second === before, `二次同步仍写入: ${first} -> ${second}`);
  // 换版后必须允许写入新记录
  db.prepare('UPDATE bid_project SET tender_version_id = ? WHERE project_id = ?').run('version-3', pid);
  bridge.syncFromModules(pid);
  const afterNewVersion = store.listCheckRuns(pid).length;
  assert(afterNewVersion > second, '换版后未能写入新记录');
  return { sameVersion: `${before}->${second}`, afterVersionChange: `${second}->${afterNewVersion}` };
});

check('M-8', '资信库敏感字段加密助手存在且读写成对', () => {
  const source = fs.readFileSync('E:/Project/AntsCloudsBidding/client/electron/services/credentialLibraryService.cjs', 'utf-8');
  assert(source.includes('ENCRYPTED_COLUMNS'), '缺少加密列清单');
  assert(source.includes('encryptAtRest') && source.includes('decryptAtRest'), '缺少加解密助手');
  assert(source.includes('encryptExistingRows'), '缺少老数据迁移');
  const encCalls = (source.match(/encryptAtRest\(/g) || []).length;
  const decCalls = (source.match(/decryptAtRest\(/g) || []).length;
  assert(encCalls >= 4 && decCalls >= 3, `加解密调用数异常 enc=${encCalls} dec=${decCalls}`);
  return { columns: ['legal_representative_id_number', 'bank_account_number', 'id_number'], encCalls, decCalls };
});

const pass = results.filter((r) => r.status === 'PASS').length;
const fail = results.filter((r) => r.status === 'FAIL').length;
console.log(`SUMMARY total=${results.length} pass=${pass} fail=${fail}`);
fs.writeFileSync('E:/Project/_stage/verify-fixes-results.json', JSON.stringify({ at: new Date().toISOString(), total: results.length, pass, fail, results }, null, 2));
db.close();
setTimeout(() => {
  try { fs.rmSync(userData, { recursive: true, force: true }); } catch {}
  process.exit(fail > 0 ? 2 : 0);
}, 200);

