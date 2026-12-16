const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('E:/Project/AntsCloudsBidding/client/node_modules/better-sqlite3');
const { createBidProjectStore } = require('E:/Project/AntsCloudsBidding/client/electron/services/bidProjectStore.cjs');
const { createSubscriptionStore } = require('E:/Project/AntsCloudsBidding/client/electron/services/subscriptionStore.cjs');
const { createCredentialLibraryService } = require('E:/Project/AntsCloudsBidding/client/electron/services/credentialLibraryService.cjs');
const { createCheckModuleBridge } = require('E:/Project/AntsCloudsBidding/client/electron/services/checkModuleBridge.cjs');
const { createClauseGapService } = require('E:/Project/AntsCloudsBidding/client/electron/services/clauseGapService.cjs');
const { createRejectionClauseStore } = require('E:/Project/AntsCloudsBidding/client/electron/services/rejectionClauseStore.cjs');

const results = [];
function check(id, title, fn) {
  try {
    const detail = fn();
    results.push({ id, title, status: 'PASS', detail });
    console.log(`PASS ${id} ${title} ${JSON.stringify(detail).slice(0, 200)}`);
  } catch (e) {
    results.push({ id, title, status: 'FAIL', detail: String(e.message || e) });
    console.log(`FAIL ${id} ${title} ${e.message || e}`);
  }
}
function assert(c, m) { if (!c) throw new Error(m); }

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'antz-low-'));
const app = { getPath: () => userData };
const db = new Database(':memory:');
const store = createBidProjectStore({ db, app });

check('L-1', 'allowedActions 不再有"把阻断原因置空"的死逻辑', () => {
  const created = store.createFromNotice({ notice: { title: 'L1 项目', url: 'https://e.com/l1' }, sourceKey: 'l1' });
  const pid = created.project.projectId;
  store.setFeeStatus(pid, 'unpaid');
  store.transition(pid, 'approve');
  // 无招标文件时 start-analysis 应给出阻断原因（而不是被清空）
  db.prepare('UPDATE bid_project SET stage = ? WHERE project_id = ?').run('tender_uploaded', pid);
  const actions = store.allowedActions(pid);
  const startAnalysis = actions.find((a) => a.action === 'start-analysis');
  assert(startAnalysis, '缺少 start-analysis 动作');
  if (startAnalysis) {
    assert(startAnalysis.blocked === true, `start-analysis 未标记阻断: ${JSON.stringify(startAnalysis)}`);
    assert(String(startAnalysis.blockedReason || '').includes('招标文件'), `阻断原因异常: ${startAnalysis.blockedReason}`);
  }
  return { blocked: startAnalysis?.blocked, reason: startAnalysis?.blockedReason };
});

check('L-4', '去重同时比较问题内容（计数相同但内容不同应写入）', () => {
  const created = store.createFromNotice({ notice: { title: 'L4 项目', url: 'https://e.com/l4' }, sourceKey: 'l4' });
  const pid = created.project.projectId;
  db.prepare('UPDATE bid_project SET tender_version_id = ? WHERE project_id = ?').run('v1', pid);
  const bridge = createCheckModuleBridge({
    bidProjectStore: store,
    blindCheckStore: { loadBlindCheck: () => ({ result: { status: 'success' }, issues: [{ severity: 'high', message: '问题A' }] }) },
    rejectionCheckStore: { loadRejectionCheck: () => ({ rejectionCheckResult: { status: 'idle', findings: [] } }) },
    duplicateCheckStore: { loadDuplicateCheck: () => ({}) },
  });
  bridge.syncFromModules(pid);
  const runs1 = store.listCheckRuns(pid).filter((r) => r.checkType === 'blind').length;
  bridge.syncFromModules(pid);
  const runs2 = store.listCheckRuns(pid).filter((r) => r.checkType === 'blind').length;
  assert(runs1 === runs2, `完全相同的内容应去重: ${runs1} -> ${runs2}`);

  // 计数相同（1 条 high）但内容不同 → 应写入新记录
  const bridge2 = createCheckModuleBridge({
    bidProjectStore: store,
    blindCheckStore: { loadBlindCheck: () => ({ result: { status: 'success' }, issues: [{ severity: 'high', message: '问题B' }] }) },
    rejectionCheckStore: { loadRejectionCheck: () => ({ rejectionCheckResult: { status: 'idle', findings: [] } }) },
    duplicateCheckStore: { loadDuplicateCheck: () => ({}) },
  });
  bridge2.syncFromModules(pid);
  const runs3 = store.listCheckRuns(pid).filter((r) => r.checkType === 'blind').length;
  assert(runs3 > runs2, `计数相同但内容不同应写入新记录: ${runs2} -> ${runs3}`);
  return { sameContent: `${runs1}->${runs2}`, differentContent: `${runs2}->${runs3}` };
});

check('L-7', '无 id/url 的公告用标题兜底生成键并入库', () => {
  const subStore = createSubscriptionStore({ db });
  const sub = subStore.saveSubscription({ name: 'L7 订阅', includeWords: ['消防'] });
  const ok = subStore.insertInbox(sub.subscriptionId, { title: '无链接公告', published_at: '2026-12-15', source: '测试站' }, ['消防']);
  assert(ok === true, '兜底键未写入');
  const item = subStore.listInbox({ limit: 1 }).items[0];
  assert(String(item.noticeKey).startsWith('synth:'), `兜底键格式异常: ${item.noticeKey}`);
  // 同一标题+时间重复推送应被去重
  const again = subStore.insertInbox(sub.subscriptionId, { title: '无链接公告', published_at: '2026-12-15', source: '测试站' }, ['消防']);
  assert(again === false, '同一兜底键未去重');
  // 完全空白的公告仍应丢弃
  const blank = subStore.insertInbox(sub.subscriptionId, {}, []);
  assert(blank === false, '空白公告未丢弃');
  return { key: item.noticeKey.slice(0, 16), deduped: true, blankDropped: true };
});

check('M-8', '密钥环不可用时拒绝保存敏感字段（fail-closed）', () => {
  // 内存库没有上游资信库表结构，这里补最小列
  db.exec(`
    CREATE TABLE IF NOT EXISTS credential_library_profile (
      id INTEGER PRIMARY KEY, company_name TEXT, unified_social_credit_code TEXT, phone TEXT, email TEXT,
      legal_representative TEXT, registered_capital TEXT, operating_period_start TEXT, operating_period_end TEXT,
      address TEXT, business_scope TEXT, industry TEXT, company_type TEXT, insured_employee_count TEXT,
      postal_code TEXT, fax TEXT, legal_representative_id_number TEXT, last_year_employee_count TEXT,
      last_year_revenue TEXT, last_year_total_assets TEXT, company_intro TEXT, tax_certificate_date TEXT,
      tax_certificate_note TEXT, audit_report_date TEXT, audit_report_note TEXT, social_security_certificate_date TEXT,
      social_security_certificate_note TEXT, bank_account_name TEXT, bank_account_number TEXT, bank_name TEXT,
      bank_routing_number TEXT, watermark_enabled INTEGER, watermark_content TEXT, created_at TEXT, updated_at TEXT
    );
    CREATE TABLE IF NOT EXISTS credential_library_certificates (certificate_id TEXT PRIMARY KEY, name TEXT, number TEXT, validity_mode TEXT, valid_from TEXT, valid_to TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE IF NOT EXISTS credential_library_employees (employee_id TEXT PRIMARY KEY, name TEXT, id_number TEXT, position TEXT, professional_title TEXT, gender TEXT, phone TEXT, id_validity_mode TEXT, id_valid_from TEXT, id_valid_to TEXT, education TEXT, school TEXT, major TEXT, introduction TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE IF NOT EXISTS credential_library_projects (project_id TEXT PRIMARY KEY, project_name TEXT, project_number TEXT, customer_name TEXT, project_type TEXT, project_manager TEXT, contract_amount TEXT, start_date TEXT, end_date TEXT, project_status TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE IF NOT EXISTS credential_library_other_materials (material_id TEXT PRIMARY KEY, name TEXT, note TEXT, created_at TEXT, updated_at TEXT);
    CREATE TABLE IF NOT EXISTS credential_library_images (image_id TEXT PRIMARY KEY, owner_type TEXT, owner_id TEXT, field_key TEXT, original_name TEXT, relative_path TEXT, custom_name TEXT, sort_order INTEGER, created_at TEXT);
  `);
  // 第二轮：默认策略改为 prefer-encrypt；这里显式传 encrypt-only，验证严格模式仍拒绝明文
  const service = createCredentialLibraryService({ app, db, getSensitiveStoragePolicy: () => 'encrypt-only' });
  // 测试环境（ELECTRON_RUN_AS_NODE）没有 safeStorage → 应拒绝
  const snapshot = service.load();
  assert(snapshot.atRestEncryption && snapshot.atRestEncryption.available === false, `应报告密钥环不可用: ${JSON.stringify(snapshot.atRestEncryption)}`);
  let threw = null;
  try {
    service.saveProfile({ bankAccountNumber: '6222020000000000001' });
  } catch (error) {
    threw = error;
  }
  assert(threw, '密钥环不可用却允许写入敏感字段（会明文落库）');
  assert(threw.code === 'SENSITIVE_STORAGE_UNAVAILABLE', `错误码=${threw.code}`);
  // 非敏感字段仍可保存
  const saved = service.saveProfile({ companyName: '贵州人安消防工程有限公司' });
  assert(saved.profile.companyName === '贵州人安消防工程有限公司', '非敏感字段保存失败');
  const row = db.prepare('SELECT bank_account_number FROM credential_library_profile WHERE id = 1').get();
  assert(!row?.bank_account_number, `敏感字段被写入: ${row?.bank_account_number}`);
  return { available: false, rejected: threw.code, plaintextAbsent: true };
});

check('N-7', '风险补全默认阈值下调到 1', () => {
  const src = fs.readFileSync('E:/Project/AntsCloudsBidding/client/src/features/bidmonitor/components/ClauseLibraryDialog.tsx', 'utf-8');
  assert(src.includes("useState('1')"), '默认阈值不是 1');
  assert(src.includes('|| 1'), 'gaps 调用默认值不是 1');
  // 行为：库中全部条款 sourceCount=1 时，阈值 1 应有结果
  const clauseStore = createRejectionClauseStore({ db });
  const md = '# 招标文件中明确提到的\n\n## 无效投标\n- 投标文件未按要求签字盖章的，投标无效\n';
  clauseStore.harvestFromMarkdown({ projectId: '', sourceTitle: 'N7 测试', markdown: md });
  const gapService = createClauseGapService({ rejectionClauseStore: clauseStore });
  const g1 = gapService.analyze({ markdown: md, minSourceCount: 1 });
  const g2 = gapService.analyze({ markdown: md, minSourceCount: 2 });
  assert(g1.libraryCount >= 1, `阈值1 库数=${g1.libraryCount}`);
  assert(g2.libraryCount === 0, `阈值2 应为 0，实际 ${g2.libraryCount}`);
  return { defaultThreshold: 1, at1: g1.libraryCount, at2: g2.libraryCount };
});

check('N-8', '自动标记检查完成改为边缘触发', () => {
  const src = fs.readFileSync('E:/Project/AntsCloudsBidding/client/src/features/bidmonitor/components/ProjectPipelineDialog.tsx', 'utf-8');
  assert(src.includes('previousGateOkRef'), '缺少上次门禁状态引用');
  assert(src.includes('becameOk'), '缺少边缘触发判定');
  const callCount = (src.match(/action: 'mark-checked'/g) || []).length;
  assert(callCount === 1, `mark-checked 调用点=${callCount}`);
  return { edgeTriggered: true };
});

check('N-9', '窗口聚焦刷新项目列表', () => {
  const src = fs.readFileSync('E:/Project/AntsCloudsBidding/client/src/features/bidmonitor/pages/BidMonitorPage.tsx', 'utf-8');
  assert(src.includes("addEventListener('focus'"), '缺少 focus 监听');
  assert(src.includes('lastRefresh'), '缺少节流');
  return { focusRefresh: true, throttled: true };
});

check('L-6', '未读轮询收敛为单例', () => {
  const hook = fs.readFileSync('E:/Project/AntsCloudsBidding/client/src/shared/hooks/useInboxUnread.ts', 'utf-8');
  assert(hook.includes('const listeners = new Set'), '缺少订阅者集合');
  assert(hook.includes('let timer'), '缺少单例 timer');
  const sidebar = fs.readFileSync('E:/Project/AntsCloudsBidding/client/src/components/Sidebar.tsx', 'utf-8');
  const page = fs.readFileSync('E:/Project/AntsCloudsBidding/client/src/features/bidmonitor/pages/BidMonitorPage.tsx', 'utf-8');
  assert(sidebar.includes('useInboxUnread'), 'Sidebar 未使用共享 hook');
  assert(page.includes('useInboxUnread'), 'BidMonitorPage 未使用共享 hook');
  assert(!sidebar.includes('setInterval(pull, 30000)'), 'Sidebar 仍有独立轮询');
  assert(!page.includes('setInterval(pull, 30000)'), '页面仍有独立轮询');
  return { singlePoller: true };
});

check('L-5', 'handled 记忆有上限', () => {
  for (const file of ['checkAutoSync.cjs', 'clauseAutoHarvest.cjs']) {
    const src = fs.readFileSync(`E:/Project/AntsCloudsBidding/client/electron/services/${file}`, 'utf-8');
    assert(src.includes('MAX_HANDLED'), `${file} 缺少上限`);
    assert(src.includes('rememberHandled'), `${file} 缺少有界写入`);
  }
  return { bounded: ['checkAutoSync', 'clauseAutoHarvest'] };
});

check('L-3', 'outlineTitles 类型允许对象且无强制转换', () => {
  const ipc = fs.readFileSync('E:/Project/AntsCloudsBidding/client/src/shared/types/ipc.ts', 'utf-8');
  assert(ipc.includes('string | { nodeId?: string; title: string }'), '类型未允许对象');
  for (const file of ['components/TenderVersionsDialog.tsx', 'pages/BidMonitorPage.tsx']) {
    const src = fs.readFileSync(`E:/Project/AntsCloudsBidding/client/src/features/bidmonitor/${file}`, 'utf-8');
    assert(!src.includes('as unknown as string[]'), `${file} 仍有强制转换`);
  }
  return { typed: true };
});

const pass = results.filter((r) => r.status === 'PASS').length;
const fail = results.filter((r) => r.status === 'FAIL').length;
console.log(`SUMMARY total=${results.length} pass=${pass} fail=${fail}`);
fs.writeFileSync('E:/Project/_stage/verify-low-results.json', JSON.stringify({ at: new Date().toISOString(), total: results.length, pass, fail, results }, null, 2));
db.close();
setTimeout(() => {
  try { fs.rmSync(userData, { recursive: true, force: true }); } catch {}
  process.exit(fail > 0 ? 2 : 0);
}, 200);



