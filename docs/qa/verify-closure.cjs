/**
 * 审查项闭环核对：逐条验证"修复仍然在源码里"且体现为可检查的结构。
 * 只做静态断言；行为验证由 verify-fixes.cjs / verify-low.cjs / qa-suite.mjs 负责。
 */
const fs = require('node:fs');
const path = require('node:path');

const ROOT = 'E:/Project/AntsCloudsBidding/client';
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf-8');

const results = [];
function check(id, level, title, fn) {
  try {
    const detail = fn();
    results.push({ id, level, title, status: 'PASS', evidence: detail });
    console.log(`PASS ${level} ${id} ${title} :: ${JSON.stringify(detail).slice(0, 160)}`);
  } catch (e) {
    results.push({ id, level, title, status: 'FAIL', evidence: String(e.message || e) });
    console.log(`FAIL ${level} ${id} ${title} :: ${e.message || e}`);
  }
}
const must = (cond, msg) => { if (!cond) throw new Error(msg); };
const includes = (src, needle, label) => must(src.includes(needle), `${label || '缺少'} ${needle}`);

// ===== 高 =====
check('H-1', '高', '状态机直通后门已移除', () => {
  const ipc = read('electron/ipc/bidProjectIpc.cjs');
  const preload = read('electron/preload.cjs');
  must(!ipc.includes("'bidproject:set-stage'"), 'IPC 仍注册 set-stage');
  must(!preload.includes('bidproject:set-stage'), 'preload 仍暴露 set-stage');
  return { ipc: 'removed', preload: 'removed' };
});

check('H-2', '高', '检查结果绑定招标版本', () => {
  const store = read('electron/services/bidProjectStore.cjs');
  includes(store, 'tender_version_id TEXT NOT NULL DEFAULT', 'bid_check_run 版本列');
  includes(store, "ensureColumn('bid_check_run', 'tender_version_id'", '老库补列');
  includes(store, "reason: staleRun ? 'stale-version' : 'not-run'", '换版失效标记');
  const dialog = read('src/features/bidmonitor/components/CheckDialog.tsx');
  includes(dialog, '招标文件已换版，需重新检查', 'UI 提示');
  return { column: true, staleReason: true, ui: true };
});

check('H-3', '高', '切工作区守卫覆盖文档变更任务', () => {
  const task = read('electron/services/taskService.cjs');
  includes(task, 'function assertWorkspaceSwitchIdle', '专用守卫');
  includes(task, "'technical-plan'", '技术方案组');
  includes(task, "'duplicate-check'", '查重组');
  includes(task, "'rejection-check'", '废标组');
  includes(task, "'blind-check'", '暗标组');
  const pws = read('electron/services/projectWorkspaceService.cjs');
  includes(pws, 'assertWorkspaceSwitchIdle', '切换时调用');
  must(pws.includes("current?.slotId === slotId"), '同一项目提前返回（不误拦）');
  return { guard: true, groups: 4, sameProjectFastPath: true };
});

// ===== 中 =====
check('M-1', '中', '任务表纳入槽位快照', () => {
  const slot = read('electron/services/workspaceSlotStore.cjs');
  includes(slot, "'technical_plan_tasks'", '快照表清单');
  includes(slot, 'existingTables', '缺表跳过加固');
  return { table: true, missingTableSafe: true };
});

check('M-2', '中', '删除项目级联清理', () => {
  const store = read('electron/services/bidProjectStore.cjs');
  for (const table of ['bid_project_event', 'bid_project_tender_version', 'bid_project_export', 'bid_check_run', 'bid_check_issue', 'bid_project_outline_stale']) {
    includes(store, `'${table}'`, `级联表 ${table}`);
  }
  includes(store, 'tenderSnapshotDir(projectId)', '快照目录清理');
  return { cascadeTables: 6, snapshotDir: true };
});

check('M-3', '中', '自动同步归属在任务启动时锁定', () => {
  const auto = read('electron/services/checkAutoSync.cjs');
  includes(auto, 'projectByTask', '任务归属表');
  includes(auto, 'rememberTaskProject', '首见即锁定');
  const harvest = read('electron/services/clauseAutoHarvest.cjs');
  includes(harvest, 'projectByTask', '沉淀同样锁定');
  return { checkSync: true, clauseHarvest: true };
});

check('M-4', '中', '条款库全量读取', () => {
  const store = read('electron/services/rejectionClauseStore.cjs');
  includes(store, 'function listAll', 'listAll');
  const gap = read('electron/services/clauseGapService.cjs');
  includes(gap, 'listAll()', '风险补全改用全量');
  must(!gap.includes('limit: 5000'), '仍用被截断的 list');
  return { listAll: true, gapUsesAll: true };
});

check('M-5', '中', '列表聚合接口', () => {
  const store = read('electron/services/bidProjectStore.cjs');
  includes(store, 'function listWithSummary', 'store 聚合');
  const ipc = read('electron/ipc/bidProjectIpc.cjs');
  includes(ipc, "'bidproject:list-summary'", 'IPC');
  const page = read('src/features/bidmonitor/pages/BidMonitorPage.tsx');
  includes(page, 'listWithSummary', '前端优先使用');
  return { store: true, ipc: true, frontendFallback: true };
});

check('M-6', '中', '削弱必查项需确认', () => {
  const dialog = read('src/features/bidmonitor/components/CheckDialog.tsx');
  includes(dialog, 'window.confirm', '二次确认');
  includes(dialog, '将从必查项中移除', '说明文案');
  return { confirm: true };
});

check('M-7', '中', '产物哈希流式且不可伪造', () => {
  const store = read('electron/services/bidProjectStore.cjs');
  includes(store, 'function hashFileSha256', '流式哈希');
  includes(store, 'createReadStream', '流式读取');
  must(!store.includes('fs.readFileSync(filePath)'), '仍整文件读取');
  must(store.includes('const bytes = stat.size;'), '字节数未改用 stat');
  must(!store.includes('payload.fileHash'), '仍信任调用方哈希');
  return { streaming: true, ignoresPayloadHash: true };
});

check('M-8', '中', '敏感字段加密 + 失败关闭策略', () => {
  const svc = read('electron/services/credentialLibraryService.cjs');
  includes(svc, 'ENCRYPTED_COLUMNS', '加密列');
  includes(svc, 'encryptAtRest', '加密');
  includes(svc, 'decryptAtRest', '解密');
  includes(svc, 'SENSITIVE_STORAGE_UNAVAILABLE', 'fail-closed 错误码');
  includes(svc, 'encryptExistingRows', '存量迁移');
  const page = read('src/features/credential-library/pages/CredentialLibraryPage.tsx');
  // 2026-12-18 复审：类名已从 credential-encryption-warning 更名为 credential-encryption-bar + is-warning（文案在 bar 内）
  includes(page, 'credential-encryption-bar', 'UI 警告条');
  includes(page, 'is-warning', 'UI 警告样式');
  return { columns: 3, failClosed: true, migration: true, uiWarning: true };
});

check('M-9', '中', '检查问题按最新一次计算（原 N-2）', () => {
  const store = read('electron/services/bidProjectStore.cjs');
  includes(store, 'liveRunIds', '只取最新 run');
  includes(store, 'liveIssues', '只取最新 run 的问题');
  must(!store.includes("severity='high' AND resolution='open' ORDER BY created_at DESC"), '仍按全项目 open 统计');
  return { latestRunOnly: true };
});

check('M-10', '中', '存档载入不绕过绑定（原 N-3）', () => {
  const ipc = read('electron/ipc/workspaceSlotIpc.cjs');
  includes(ipc, 'findBoundProject', '项目槽位保护');
  includes(ipc, "setCurrent(id, '')", '恢复后清除绑定');
  includes(ipc, 'savedCurrent', '恢复前保存');
  const archive = read('src/features/project-archive/pages/ProjectArchivePage.tsx');
  includes(archive, 'boundProjectId', 'UI 禁用');
  return { saveBefore: true, clearBinding: true, blockProjectSlot: true, ui: true };
});

check('M-11', '中', '历史回填放开窗口（原 N-4）', () => {
  const scanner = read('electron/services/subscriptionScanner.cjs');
  includes(scanner, 'needsHistory', '一次性回填判定');
  includes(scanner, 'HISTORY_MAX_PAGES', '页数上限');
  includes(scanner, 'truncated', '截断标记');
  return { oneShot: true, bounded: true };
});

check('M-12', '中', '舍弃原因落库（原 N-5）', () => {
  const store = read('electron/services/subscriptionStore.cjs');
  includes(store, 'discard_reason', '列');
  includes(store, 'options.reason', '写入');
  const ipc = read('electron/ipc/subscriptionIpc.cjs');
  includes(ipc, '{ reason }', 'IPC 透传');
  return { column: true, persisted: true };
});

// ===== 低 =====
check('L-1', '低', 'allowedActions 死逻辑已删', () => {
  const store = read('electron/services/bidProjectStore.cjs');
  must(!store.includes("action === 'start-analysis' && uploadBlocked"), '死逻辑仍在');
  return { removed: true };
});
check('L-3', '低', 'outlineTitles 类型与无强制转换', () => {
  const ipc = read('src/shared/types/ipc.ts');
  includes(ipc, 'string | { nodeId?: string; title: string }', '联合类型');
  for (const f of ['src/features/bidmonitor/components/TenderVersionsDialog.tsx', 'src/features/bidmonitor/pages/BidMonitorPage.tsx']) {
    must(!read(f).includes('as unknown as string[]'), `${f} 仍有强制转换`);
  }
  return { typed: true, casts: 0 };
});
check('L-4', '低', '去重比较问题内容', () => {
  const bridge = read('electron/services/checkModuleBridge.cjs');
  includes(bridge, 'issuesDigest', '内容摘要');
  includes(bridge, 'latest.summary?.issuesDigest', '参与比对');
  return { digest: true };
});
check('L-5', '低', 'handled 有界', () => {
  for (const f of ['electron/services/checkAutoSync.cjs', 'electron/services/clauseAutoHarvest.cjs']) {
    includes(read(f), 'MAX_HANDLED', `${f} 上限`);
    includes(read(f), 'rememberHandled', `${f} 有界写入`);
  }
  return { bounded: 2 };
});
check('L-6', '低', '未读轮询单例', () => {
  includes(read('src/shared/hooks/useInboxUnread.ts'), 'const listeners = new Set', '订阅者集合');
  must(!read('src/components/Sidebar.tsx').includes('setInterval(pull, 30000)'), 'Sidebar 仍有独立轮询');
  must(!read('src/features/bidmonitor/pages/BidMonitorPage.tsx').includes('setInterval(pull, 30000)'), '页面仍有独立轮询');
  return { singlePoller: true };
});
check('L-7', '低', '通知键兜底', () => {
  const store = read('electron/services/subscriptionStore.cjs');
  includes(store, 'synth:', '兜底键前缀');
  return { fallback: true };
});
check('N-7', '低', '风险补全默认阈值 1', () => {
  const dialog = read('src/features/bidmonitor/components/ClauseLibraryDialog.tsx');
  includes(dialog, "useState('1')", '默认值');
  return { default: 1 };
});
check('N-8', '低', '自动检查完成边缘触发', () => {
  const dlg = read('src/features/bidmonitor/components/ProjectPipelineDialog.tsx');
  includes(dlg, 'previousGateOkRef', '上次状态');
  includes(dlg, 'becameOk', '边缘判定');
  return { edge: true };
});
check('N-9', '低', '窗口聚焦刷新', () => {
  includes(read('src/features/bidmonitor/pages/BidMonitorPage.tsx'), "addEventListener('focus'", 'focus 监听');
  return { focusRefresh: true };
});

const pass = results.filter((r) => r.status === 'PASS').length;
const fail = results.filter((r) => r.status === 'FAIL').length;
console.log(`SUMMARY total=${results.length} pass=${pass} fail=${fail}`);
fs.writeFileSync('E:/Project/_stage/review-closure.json', JSON.stringify({ at: new Date().toISOString(), total: results.length, pass, fail, results }, null, 2));
process.exit(fail > 0 ? 2 : 0);

