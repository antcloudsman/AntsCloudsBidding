const path = require('node:path');
const Database = require('E:/Project/AntsCloudsBidding/client/node_modules/better-sqlite3');
const { createBidProjectStore } = require('E:/Project/AntsCloudsBidding/client/electron/services/bidProjectStore.cjs');

const db = new Database(':memory:');
const app = { getPath: () => 'E:/Project/_stage/review-tmp' };
const store = createBidProjectStore({ db, app });

const created = store.createFromNotice({ notice: { title: '复审项目', url: 'https://e.com/x' }, sourceKey: 'rv-1' });
const pid = created.project.projectId;
store.setFeeStatus(pid, 'not_required');
store.transition(pid, 'approve');

// 第一次检查：1 个高风险
store.recordCheckRun(pid, { checkType: 'blind', issues: [{ severity: 'high', title: '旧问题' }] });
store.recordCheckRun(pid, { checkType: 'rejection', issues: [] });
store.recordCheckRun(pid, { checkType: 'duplicate', issues: [] });
const g1 = store.checkGate(pid);
console.log('run1 后门禁:', JSON.stringify({ ok: g1.ok, blocking: g1.blocking.length, pendingMedium: g1.pendingMedium }));

// 第二次检查：问题已修复，暗标重跑通过
store.recordCheckRun(pid, { checkType: 'blind', issues: [] });
const g2 = store.checkGate(pid);
console.log('重跑通过后门禁:', JSON.stringify({ ok: g2.ok, blocking: g2.blocking.map((i) => i.title), runs: g2.runs }));

// 再跑一次带中风险 —— 看 pendingMedium 是否累加
store.recordCheckRun(pid, { checkType: 'duplicate', issues: [{ severity: 'medium', title: '重复句' }] });
store.recordCheckRun(pid, { checkType: 'duplicate', issues: [{ severity: 'medium', title: '重复句' }] });
const g3 = store.checkGate(pid);
console.log('重复检查两次后 pendingMedium:', g3.pendingMedium);

// 必查项可被削到 1 项
store.setRequiredChecks(pid, ['blind']);
const g4 = store.checkGate(pid);
console.log('削到 1 项后 required:', g4.required.map((x) => x.type));

// remove 是否级联
store.remove(pid);
const left = {
  event: db.prepare('SELECT count(*) n FROM bid_project_event WHERE project_id=?').get(pid).n,
  checkRun: db.prepare('SELECT count(*) n FROM bid_check_run WHERE project_id=?').get(pid).n,
  checkIssue: db.prepare('SELECT count(*) n FROM bid_check_issue WHERE project_id=?').get(pid).n,
};
console.log('remove 后残留子表行:', JSON.stringify(left));

// 路径穿越验证
const root = 'C:/Users/x/AppData/Roaming/App/workspace-slots';
const re = /^[A-Za-z0-9._-]{1,64}$/;
for (const id of ['..', '.', 'ok-1']) {
  const pass = re.test(id);
  console.log(`safeSlotId(${JSON.stringify(id)}) regex=${pass} -> slotDir=${path.join(root, id)}`);
}
db.close();
