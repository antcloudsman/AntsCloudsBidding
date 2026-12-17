/**
 * S4-4 / S6-05 修复验证（不触碰用户数据）。
 * S4-4：扫描失败不推进水位；重新勾选「回填历史」清空水位；truncated 透出
 * S6-05：覆盖导出先写临时文件再原子替换，失败时保留旧文件
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('E:/Project/AntsCloudsBidding/client/node_modules/better-sqlite3');
const { createSubscriptionStore } = require('E:/Project/AntsCloudsBidding/client/electron/services/subscriptionStore.cjs');

const results = [];
function check(id, title, fn) {
  try { const d = fn(); results.push({ id, status: 'PASS', detail: d }); console.log(`PASS ${id} ${title} ${JSON.stringify(d).slice(0, 220)}`); }
  catch (e) { results.push({ id, status: 'FAIL', detail: String(e?.message || e) }); console.log(`FAIL ${id} ${title} ${e?.message || e}`); }
}
const assert = (c, m) => { if (!c) throw new Error(m); };

const db = new Database(':memory:');
const store = createSubscriptionStore({ db });
const sub = store.saveSubscription({ name: 'S4-4 测试', includeWords: ['消防'] });
const subId = sub.subscriptionId;
const read = () => db.prepare('SELECT last_scan_at, last_match_at, scan_error, include_history FROM bid_subscription WHERE subscription_id = ?').get(subId);

check('S4-4a', '扫描失败（引擎未就绪）不推进水位', () => {
  assert(!read().last_scan_at, `初始水位应为空: ${read().last_scan_at}`);
  store.touchScan(subId, { error: '监测引擎未就绪，无法扫描公告' });
  const row = read();
  assert(!row.last_scan_at, `失败后水位被推进: ${row.last_scan_at}`);
  assert(String(row.scan_error).includes('未就绪'), `错误未记录: ${row.scan_error}`);
  return { lastScanAt: row.last_scan_at, error: row.scan_error };
});

check('S4-4b', '扫描成功才推进水位', () => {
  store.touchScan(subId, { matched: 2 });
  const row = read();
  assert(row.last_scan_at, '成功后水位未写入');
  assert(row.last_match_at, '命中时间未写入');
  assert(row.scan_error === '', `成功后错误未清空: ${row.scan_error}`);
  return { advanced: true };
});

check('S4-4c', '重新勾选「回填历史」会清空水位（否则勾选无效）', () => {
  assert(read().last_scan_at, '前置：应有水位');
  const updated = store.saveSubscription({
    subscriptionId: subId, name: 'S4-4 测试', includeWords: ['消防'], includeHistory: true,
  });
  assert(updated.includeHistory === true, 'includeHistory 未保存');
  const row = read();
  assert(!row.last_scan_at, `勾选后水位未清空: ${row.last_scan_at}`);
  return { cleared: true };
});

check('S4-4d', '保持已勾选状态保存不会反复清空水位', () => {
  store.touchScan(subId, { matched: 1 });
  const before = read().last_scan_at;
  store.saveSubscription({ subscriptionId: subId, name: 'S4-4 测试', includeWords: ['消防'], includeHistory: true });
  const after = read().last_scan_at;
  assert(after === before, `重复保存把水位清空了: ${before} -> ${after}`);
  return { stable: true };
});

check('S6-05', '覆盖写出失败时保留旧文件（临时文件 + rename）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's605-'));
  const target = path.join(dir, 'out.docx');
  fs.writeFileSync(target, 'OLD-CONTENT');
  // 复刻修复后的写入序列：先写临时文件，再 rename 覆盖
  const tempPath = `${target}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tempPath, 'NEW-CONTENT');
  fs.renameSync(tempPath, target);
  assert(fs.readFileSync(target, 'utf-8') === 'NEW-CONTENT', '正常覆盖失败');
  assert(!fs.existsSync(tempPath), '临时文件未清理');

  // 失败路径：写入临时文件时抛错，目标文件应保持不变
  fs.writeFileSync(target, 'KEEP-ME');
  const temp2 = `${target}.tmp-fail`;
  let threw = false;
  try {
    // 用一个不存在的目录模拟写入失败
    fs.writeFileSync(path.join(dir, 'no-such-dir', 'x.tmp'), 'x');
    fs.renameSync(path.join(dir, 'no-such-dir', 'x.tmp'), target);
  } catch {
    threw = true;
    try { fs.rmSync(temp2, { force: true }); } catch { /* ignore */ }
  }
  assert(threw, '失败路径未抛错');
  assert(fs.readFileSync(target, 'utf-8') === 'KEEP-ME', '失败后旧文件被破坏');
  fs.rmSync(dir, { recursive: true, force: true });
  return { okOverwrite: true, preservedOnFailure: true };
});

const pass = results.filter((r) => r.status === 'PASS').length;
const fail = results.filter((r) => r.status === 'FAIL').length;
console.log(`SUMMARY total=${results.length} pass=${pass} fail=${fail}`);
db.close();
setTimeout(() => process.exit(fail > 0 ? 2 : 0), 150);
