/**
 * S7-06 / S7-05 / S7-04 / S8-03 / S8-04 / S8-05 / S8-07 静态 + 轻量功能回归断言。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const CLIENT = 'E:/Project/AntsCloudsBidding/client';
const read = (rel) => fs.readFileSync(path.join(CLIENT, rel), 'utf-8');

const results = [];
function check(id, title, fn) {
  try { const d = fn(); results.push({ id, status: 'PASS', detail: d }); console.log(`PASS ${id} ${title} ${JSON.stringify(d).slice(0, 220)}`); }
  catch (e) { results.push({ id, status: 'FAIL', detail: String(e?.message || e) }); console.log(`FAIL ${id} ${title} ${e?.message || e}`); }
}
const assert = (c, m) => { if (!c) throw new Error(m); };

check('S7-06', '门禁弹窗以主进程当前配置为必查项基准', () => {
  const src = read('src/features/bidmonitor/components/CheckDialog.tsx');
  assert(src.includes('requiredTouchedRef'), '缺少用户改动标记');
  assert(src.includes('checkGate?.(projectId)'), '打开时未从主进程读取当前门禁/必查项');
  assert(src.includes('await bridge.checkGate(projectId)'), '保存前未取权威必查项基准');
  assert(src.includes('无法读取当前必查项配置'), '基准不可读时无兜底确认');
  return { authoritativeBaseline: true, confirmOnUnknown: true };
});

check('S7-05', '批量导出同名档案生成唯一文件名', () => {
  const src = read('src/features/project-archive/pages/ProjectArchivePage.tsx');
  assert(src.includes('uniqueOutputName'), '缺少唯一文件名生成');
  assert(src.includes('usedNames'), '缺少同名集合');
  assert(src.includes('toLowerCase()'), '未按大小写不敏感判重');
  assert(/\$\{base\}-\$\{shortId\}\.docx/.test(src), '未追加 slotId 后缀');
  return { uniqueNames: true };
});

check('S7-04', '公告搜索防抖 + 请求序号防乱序覆盖', () => {
  const src = read('src/features/bidmonitor/pages/BidMonitorPage.tsx');
  assert(src.includes('searchSeqRef'), '缺少请求序号');
  assert(src.includes('seq !== searchSeqRef.current'), '未丢弃过期响应');
  assert(src.includes('setTimeout(() => {') && src.includes('}, 300)'), '缺少 300ms 防抖');
  return { debounceMs: 300, seqGuard: true };
});

check('S8-03', '登录窗口同源限制（IPC 校验 + 导航拦截）', () => {
  const ipc = read('electron/ipc/bidProjectIpc.cjs');
  assert(ipc.includes('sameOrigin'), 'IPC 未导入/使用 sameOrigin');
  assert(ipc.includes('登录窗口只能打开与项目公告链接同源的地址'), 'IPC 未拒绝跨源 URL');
  const win = read('electron/services/tenderLoginWindow.cjs');
  assert(win.includes("on('will-navigate'"), '缺少 will-navigate 同源拦截');
  assert(win.includes('setWindowOpenHandler(() => ({ action: \'deny\' }))'), '缺少弹窗拒绝');
  const { sameOrigin } = require(path.join(CLIENT, 'electron/services/tenderLoginWindow.cjs'));
  assert(sameOrigin('https://a.gov.cn/x', 'https://a.gov.cn/y') === true, '同源判定错误');
  assert(sameOrigin('https://a.gov.cn/x', 'https://evil.com/x') === false, '跨源判定错误');
  return { ipcCheck: true, navigateGuard: true, popupDeny: true };
});

check('S8-04', '任务订阅不重复挂 destroyed 监听', () => {
  const src = read('electron/services/taskService.cjs');
  assert(src.includes('isNewSubscriber'), '缺少首次订阅判断');
  const idx = src.indexOf('function subscribe(webContents)');
  const body = src.slice(idx, idx + 900);
  assert(/if \(isNewSubscriber\)\s*\{\s*webContents\.once\('destroyed'/.test(body), 'once(destroyed) 未受 isNewSubscriber 保护');
  return { singleListener: true };
});

check('S8-05', '强制删除不再同步执行 PowerShell 探测/强杀外部进程', () => {
  const src = read('electron/utils/forceRemove.cjs');
  assert(!src.includes('execFileSync'), '仍存在同步 execFileSync');
  assert(!src.includes('powershell.exe'), '仍调用 powershell');
  assert(!src.includes('taskkill'), '仍调用 taskkill');
  assert(!src.includes('findHolderPids'), '仍调用 holder 探测');
  assert(src.includes('force-remove.locked') && src.includes('force-remove.deferred'), '降级事件不完整');
  assert(src.includes('async function removeTemporaryDir'), 'removeTemporaryDir 丢失');
  assert(src.includes('clearReadonlyDeep') && src.includes('rmWithRetrySync'), '基础删除助手丢失');
  // 功能：普通删除与目录删除仍可用
  const { forceRemoveSync } = require(path.join(CLIENT, 'electron/utils/forceRemove.cjs'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's805v-'));
  const file = path.join(dir, 'a.txt'); fs.writeFileSync(file, 'x');
  forceRemoveSync(file);
  assert(!fs.existsSync(file), '普通文件删除失败');
  const sub = path.join(dir, 'sub'); fs.mkdirSync(sub); fs.writeFileSync(path.join(sub, 'b.txt'), 'y');
  forceRemoveSync(sub, { trashDir: path.join(dir, 'trash') });
  assert(!fs.existsSync(sub), '目录删除失败');
  fs.rmSync(dir, { recursive: true, force: true });
  return { noSyncProbe: true, noExternalKill: true, basicRemove: true };
});

check('S8-07', 'open-file / show-in-folder 校验路径与类型', () => {
  const ipc = read('electron/ipc/exportIpc.cjs');
  assert(ipc.includes('OPENABLE_EXTENSIONS'), '缺少扩展名白名单');
  assert(ipc.includes('path.isAbsolute(targetPath)'), '未校验绝对路径');
  assert(ipc.includes('stats.isFile()'), '未校验普通文件');
  assert(ipc.includes('不允许打开该类型的文件'), '未拒绝非白名单类型');
  const dl = read('electron/services/dualLayerPdf/dualLayerPdfService.cjs');
  assert(dl.includes('只能定位本次转换生成的文件'), 'showInFolder 未校验产物归属');
  return { exportOpenRestricted: true, showInFolderRestricted: true };
});

const pass = results.filter((r) => r.status === 'PASS').length;
const fail = results.filter((r) => r.status === 'FAIL').length;
console.log(`SUMMARY total=${results.length} pass=${pass} fail=${fail}`);
process.exit(fail > 0 ? 2 : 0);
