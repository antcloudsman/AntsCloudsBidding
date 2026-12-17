/**
 * 低危第 1 批验证：S1-04 / S3-03 / S3-04 / S3-05 / S4-7 / S5-05 / S6-04 / S6-08 / S6-09 / S6-10 / S7-07 / S8-06
 * 动态部分使用真实 store + 内存 SQLite（workspace_schema.sql）+ 临时工作区；不触网、不调模型、不动用户数据。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const CLIENT = 'E:/Project/AntsCloudsBidding/client';
const Database = require(`${CLIENT}/node_modules/better-sqlite3`);
const SCHEMA = fs.readFileSync('E:/Project/AntsCloudsBidding/sql/workspace_schema.sql', 'utf-8');
const read = (rel) => fs.readFileSync(`${CLIENT}/${rel}`, 'utf-8');
const results = [];
async function check(id, title, fn) {
  try { const detail = await fn(); results.push({ id, status: 'PASS' }); console.log(`PASS ${id} ${title} ${JSON.stringify(detail).slice(0, 240)}`); }
  catch (e) { results.push({ id, status: 'FAIL' }); console.log(`FAIL ${id} ${title} ${e?.message || e}`); }
}
const assert = (c, m) => { if (!c) throw new Error(m); };

async function main() {
  // ---------- S1-04 静态 ----------
  await check('S1-04', '收尾 checkpoint 使用完整 syncRuntime（保留 section_words 等字段）', () => {
    const src = read('electron/services/contentGenerationTask.cjs');
    assert(src.includes('const finalRuntime = syncRuntime({'), '未使用 syncRuntime 生成收尾 runtime');
    assert(/contentGenerationRuntime:\s*finalRuntime/.test(src), '收尾 checkpoint 未写入 finalRuntime');
    // 不应再出现裁剪版对象直接写入
    assert(!/contentGenerationRuntime:\s*\{\s*generation_started:\s*true,\s*direct_generation_item_ids:/.test(src), '仍存在裁剪 runtime 直接落库');
    const runtimeFn = src.slice(src.indexOf('function syncRuntime('), src.indexOf('function syncRuntime(') + 400);
    assert(runtimeFn.includes('...contentRuntime'), 'syncRuntime 未合并现有 contentRuntime');
    return { usesSyncRuntime: true };
  });

  // ---------- S3-03 / S3-04 动态 ----------
  await check('S3-04', '匿名来源身份包含内容摘要：同名不同标书分开计数，同一标书重复沉淀不增', () => {
    const { createRejectionClauseStore } = require(`${CLIENT}/electron/services/rejectionClauseStore.cjs`);
    const db = new Database(':memory:'); db.exec(SCHEMA);
    const store = createRejectionClauseStore({ db });
    const md1 = '# 招标文件中明确提到的\n## 无效投标\n- 投标文件未按规定签字盖章的\n- 投标报价超过最高限价的\n';
    const md2 = '# 招标文件中明确提到的\n## 无效投标\n- 投标报价超过最高限价的\n- 投标人资格条件不符合要求的\n';
    const a = store.harvestFromMarkdown({ projectId: '', sourceTitle: '招标文件.docx', markdown: md1 });
    assert(a.added === 2, 'first harvest added=' + JSON.stringify(a));
    const b = store.harvestFromMarkdown({ projectId: '', sourceTitle: '招标文件.docx', markdown: md1 });
    assert(b.added === 0 && b.skipped === 2, '重复沉淀不应增加: ' + JSON.stringify(b));
    const c = store.harvestFromMarkdown({ projectId: '', sourceTitle: '招标文件.docx', markdown: md2 });
    assert(c.added === 1 && c.updated === 1 && c.skipped === 0, '同名不同标书应新增一条并更新一条: ' + JSON.stringify(c));
    const list = store.list({ limit: 50 });
    const items = Array.isArray(list) ? list : (list.items || []);
    const shared = items.find((x) => String(x.text || '').includes('最高限价'));
    assert(shared && Number(shared.source_count ?? shared.sourceCount) === 2, `同一条款应计 2 个来源: ${JSON.stringify(shared)}`);
    return { first: a, repeat: b, otherSameName: c, sharedSourceCount: shared.source_count ?? shared.sourceCount };
  });

  await check('S3-03', '手动沉淀当前工作区归属到已绑定项目（IPC 读取 describe().projectId）', () => {
    const ipc = read('electron/ipc/rejectionClauseIpc.cjs');
    const idx = ipc.indexOf("clause:harvest-current");
    const body = ipc.slice(idx, idx + 1200);
    assert(body.includes('projectWorkspaceService?.describe?.()?.projectId'), 'harvest-current 未读取当前项目');
    assert(/projectId:\s*currentProjectId/.test(body), 'harvestFromMarkdown 未传当前项目');
    assert(!/projectId:\s*''\s*,\s*\n\s*sourceTitle/.test(body), '仍固定传空 projectId');
    // 同项目同一来源重复沉淀不增：projectId 相同两次
    const { createRejectionClauseStore } = require(`${CLIENT}/electron/services/rejectionClauseStore.cjs`);
    const db = new Database(':memory:'); db.exec(SCHEMA);
    const store = createRejectionClauseStore({ db });
    const md = '# 招标文件中明确提到的\n## 废标项\n- 投标有效期内撤回投标文件的\n';
    const r1 = store.harvestFromMarkdown({ projectId: 'p1', sourceTitle: 'x', markdown: md });
    const r2 = store.harvestFromMarkdown({ projectId: 'p1', sourceTitle: 'x', markdown: md });
    const r3 = store.harvestFromMarkdown({ projectId: 'p1', sourceTitle: 'x', markdown: md + '\n- 其他不同的内容条款补充\n' });
    assert(r1.added === 1 && r2.skipped === 1 && r3.skipped === 1, '同项目重复沉淀应 skipped: ' + JSON.stringify([r1, r2, r3]));
    return { readsDescribe: true, projectRepeatSkipped: true };
  });

  // ---------- S3-05 动态：并发导入同一份投标文件 ----------
  await check('S3-05', '并发导入投标文件被串行化：只入库一份且第二次判重复', async () => {
    const { createRejectionCheckStore } = require(`${CLIENT}/electron/services/rejectionCheckStore.cjs`);
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 's305-'));
    const app = { getPath: () => tmpRoot };
    const db = new Database(':memory:'); db.exec(SCHEMA);
    const fileService = {
      async importRejectionCheckDocument() {
        await new Promise((r) => setTimeout(r, 60));
        return { success: true, documents: [{ file_content: '投标文件正文内容 ABC 123', file_name: 'bid.docx' }] };
      },
    };
    const store = createRejectionCheckStore({ app, db, fileService, technicalPlanStore: {}, taskLogStore: { list: () => [], sync: () => {} } });
    const [r1, r2] = await Promise.all([store.importDocument('bid', ['a']), store.importDocument('bid', ['b'])]);
    const added = [r1, r2].filter((r) => r.success === true).length;
    const skipped = [r1, r2].filter((r) => r.success === false && String(r.message || '').includes('已跳过 1 份重复文件')).length;
    assert(added === 1 && skipped === 1, `并发导入应一个成功一个判重: ${JSON.stringify([r1, r2])}`);
    const count = db.prepare("SELECT count(*) AS n FROM rejection_check_documents WHERE role = 'bid'").get().n;
    assert(count === 1, `应只入库 1 份，实际 ${count}`);
    const state = store.loadRejectionCheck();
    assert((state.bidDocuments || []).length === 1, `状态中应只有 1 份投标文件: ${(state.bidDocuments || []).length}`);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    return { added, skipped, docs: count };
  });

  // ---------- S4-7 动态 ----------
  await check('S4-7', '覆盖存档失败保留旧存档；中断残留可恢复', () => {
    const { createWorkspaceSlotStore } = require(`${CLIENT}/electron/services/workspaceSlotStore.cjs`);
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 's407-'));
    const app = { getPath: () => tmpRoot };
    const db = new Database(':memory:'); db.exec(SCHEMA);
    const store = createWorkspaceSlotStore({ app, db });
    const first = store.save('slot-a', { name: '原始存档' });
    assert(first.success === true, '首次保存失败');
    // 注入：staging → target 的 rename 失败
    const originalRename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (String(from).includes('.staging-') && String(to).endsWith('slot-a')) throw new Error('INJECTED_RENAME_FAILURE');
      return originalRename(from, to);
    };
    let threw = null;
    try { store.save('slot-a', { name: '新存档' }); } catch (e) { threw = e; }
    fs.renameSync = originalRename;
    assert(threw && /INJECTED_RENAME_FAILURE/.test(threw.message), '注入失败未抛出: ' + threw?.message);
    const afterFail = store.list().slots.find((s) => s.slotId === 'slot-a');
    assert(afterFail && afterFail.name === '原始存档', `失败后旧存档应保留: ${JSON.stringify(afterFail)}`);
    // 成功覆盖
    const second = store.save('slot-a', { name: '新存档' });
    assert(second.success === true, '覆盖保存失败');
    assert(store.list().slots.find((s) => s.slotId === 'slot-a')?.name === '新存档', '覆盖后应显示新存档');
    // 模拟崩溃：正式目录被改名为隐藏备份
    const slotPath = path.join(tmpRoot, 'workspace-slots', 'slot-a');
    const backup = path.join(tmpRoot, 'workspace-slots', `.replaced-slot-a-123e4567-e89b-12d3-a456-426614174000`);
    originalRename(slotPath, backup);
    const recovered = store.list().slots.find((s) => s.slotId === 'slot-a');
    assert(recovered && recovered.name === '新存档', `隐藏备份应被恢复: ${JSON.stringify(recovered)}`);
    assert(fs.existsSync(slotPath) && !fs.existsSync(backup), '恢复后备份目录应消失');
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    return { rollbackPreserved: true, overwriteOk: true, crashRecovered: true };
  });

  // ---------- S6-09 动态 ----------
  await check('S6-09', '变更公告比对识别行序调整与重复行删除', () => {
    const { analyzeTenderImpact } = require(`${CLIENT}/electron/services/tenderImpactService.cjs`);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 's609-'));
    const write = (name, text) => { const p = path.join(tmpDir, name); fs.writeFileSync(p, text, 'utf-8'); return { markdownPath: p, fileName: name, versionId: name, createdAt: '2026-01-01T00:00:00Z' }; };
    const same = analyzeTenderImpact({ versions: [write('same.md', '第一行\n第二行\n第三行'), write('same-prev.md', '第一行\n第二行\n第三行')] });
    assert(same.ready && same.identical === true && same.needsRework === false, '相同内容应一致');
    const reorder = analyzeTenderImpact({ versions: [write('re-latest.md', '第二行\n第一行\n第三行'), write('re-prev.md', '第一行\n第二行\n第三行')] });
    assert(reorder.identical === false && reorder.needsRework === true && reorder.reordered === true, `行序调整应判不同: ${JSON.stringify({ identical: reorder.identical, reordered: reorder.reordered, summary: reorder.summary })}`);
    assert(String(reorder.summary).includes('行序'), '摘要应说明行序调整: ' + reorder.summary);
    const dup = analyzeTenderImpact({ versions: [write('dup-latest.md', '甲条款\n乙条款'), write('dup-prev.md', '甲条款\n甲条款\n乙条款')] });
    assert(dup.identical === false && dup.needsRework === true && dup.removedCount === 1 && dup.addedCount === 0, `删除重复行应识别: ${JSON.stringify({ identical: dup.identical, removed: dup.removedCount, added: dup.addedCount })}`);
    const normal = analyzeTenderImpact({ versions: [write('n-latest.md', '甲条款\n丙条款'), write('n-prev.md', '甲条款\n乙条款')] });
    assert(normal.identical === false && normal.addedCount === 1 && normal.removedCount === 1, '普通增删应正确');
    fs.rmSync(tmpDir, { recursive: true, force: true });
    return { same: true, reordered: reorder.reordered, duplicateRemoved: dup.removedCount };
  });

  // ---------- S6-08 动态：runProcess 超时等待 close 后 reject；临时目录清理失败不改写错误 ----------
  await check('S6-08', 'runProcess 超时等待进程退出后报超时；临时目录清理静默失败', async () => {
    const mod = await import(pathToFileURL(`${CLIENT}/electron/services/doc2markdown/convert.mjs`).href);
    assert(typeof mod.removeTempDirQuietly === 'function', '未导出 removeTempDirQuietly');
    const t0 = Date.now();
    let err = null;
    try { await mod.runProcess(process.execPath, ['-e', 'setTimeout(() => {}, 20000);'], { timeoutMs: 400 }); } catch (e) { err = e; }
    const elapsed = Date.now() - t0;
    assert(err && /命令执行超时/.test(err.message), '应报超时错误: ' + err?.message);
    assert(elapsed >= 400 && elapsed < 6000, `超时应在宽限期内结束: ${elapsed}ms`);
    const ok = await mod.runProcess(process.execPath, ['-e', 'console.log("child-ok")'], { timeoutMs: 10000 });
    assert(String(ok.stdout).includes('child-ok'), '正常子进程输出异常');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's608-'));
    fs.writeFileSync(path.join(dir, 'a.txt'), 'x');
    await mod.removeTempDirQuietly(dir);
    assert(!fs.existsSync(dir), '临时目录应被清理');
    await mod.removeTempDirQuietly(path.join(os.tmpdir(), 's608-nonexistent-' + Date.now()));
    return { timeoutMs: elapsed, childOk: true, cleanup: true };
  });

  // ---------- 静态断言：S5-05 / S6-04 / S6-10 / S7-07 / S8-06 ----------
  await check('S5-05', '更新源 JSON 重定向次数上限 + 仅 https', () => {
    const src = read('electron/services/updateService.cjs');
    assert(src.includes('MAX_UPDATE_REDIRECTS'), '缺少重定向上限常量');
    assert(/if \(redirectCount >= MAX_UPDATE_REDIRECTS\)/.test(src), '缺少次数判断');
    assert(src.includes('requestJson(nextUrl, label, headers, redirectCount + 1)'), '未传递计数');
    assert(src.includes('重定向目标不是 https 地址'), '缺少协议校验');
    return { maxRedirects: 5 };
  });
  await check('S6-04', 'engine.log 超 5MB 轮转并保留 3 份', () => {
    const src = read('electron/services/bidMonitorSidecar.cjs');
    assert(src.includes('ENGINE_LOG_MAX_BYTES = 5 * 1024 * 1024'), '缺少大小阈值');
    assert(src.includes('ENGINE_LOG_KEEP_FILES = 3'), '缺少保留份数');
    assert(src.includes('rotateEngineLogIfNeeded(logFile)'), 'appendLog 未调用轮转');
    assert(/fs\.renameSync\(logFile, `\$\{logFile\}\.1`\)/.test(src), '未重命名当前日志为 .1');
    return { maxBytes: 5 * 1024 * 1024, keep: 3 };
  });
  await check('S6-10', '预览请求只接受与自身 key 匹配的结果（队列不串配置）', () => {
    const src = read('electron/services/openXmlHelperService.cjs');
    assert(!/\bsettleSupersededPreview\s*\(/.test(src.replace(/\/\/.*$/gm, '')), '仍残留把其他配置结果结给等待者的旧逻辑');
    assert(src.includes('settlePendingByKey(key, { key, ...cached })'), '缓存分支未按 key 结等待者');
    assert(src.includes('const queued = previewPending.find((item) => item.key === key)'), '未按 key 去重等待队列');
    assert(src.includes('const next = previewPending.shift()'), 'finishPreview 未按 FIFO 逐个生成');
    assert(src.includes('let previewPending = [];'), 'previewPending 应为队列');
    assert(src.includes('settlePendingByKey(key, result)') && src.includes('item.key === key'), 'settlePendingByKey 缺少 key 守卫');
    return { queue: true, keyGuard: true };
  });
  await check('S7-07', '两处复制按钮的剪贴板写入带错误提示', () => {
    for (const rel of ['src/features/technical-plan/pages/BidAnalysisPage.tsx', 'src/features/technical-plan/pages/GlobalFactsPage.tsx']) {
      const src = read(rel);
      const idx = src.indexOf('navigator.clipboard.writeText');
      assert(idx >= 0, `${rel} 缺少剪贴板写入`);
      const before = src.slice(Math.max(0, idx - 120), idx);
      const after = src.slice(idx, idx + 420);
      assert(before.includes('try {'), `${rel} 未用 try 包裹剪贴板写入`);
      assert(after.includes('catch') && after.includes('复制失败：无法写入剪贴板'), `${rel} 缺少失败提示`);
    }
    return { bothHandled: true };
  });
  await check('S8-06', '主窗口重建后服务层改用新窗口', () => {
    const ipc = read('electron/ipc/index.cjs');
    assert(ipc.includes('mainWindow: initialMainWindow'), '未把参数改名为初始窗口');
    assert(ipc.includes('let mainWindow = initialMainWindow;'), '缺少可更新的 mainWindow 绑定');
    assert(ipc.includes('setMainWindow(nextMainWindow)'), '返回值缺少 setMainWindow');
    assert(ipc.includes('getMainWindow: () => mainWindow'), '返回值缺少 getMainWindow');
    assert(ipc.includes('registerWorkspaceDatabaseStatusIpc({ getMainWindow: () => mainWindow })'), '数据库状态推送未用动态窗口');
    const main = read('electron/main.cjs');
    assert(/mainWindowRef = createMainWindow\(\);\s*\n\s*\/\/ S8-06/.test(main), 'activate 重建窗口后未注释绑定');
    assert(main.includes('services?.setMainWindow?.(mainWindowRef);'), 'activate 未调用 setMainWindow');
    return { dynamicWindow: true };
  });

  const pass = results.filter((r) => r.status === 'PASS').length;
  const fail = results.filter((r) => r.status === 'FAIL').length;
  console.log(`SUMMARY total=${results.length} pass=${pass} fail=${fail}`);
  process.exit(fail > 0 ? 2 : 0);
}
main().catch((e) => { console.error('FATAL', e && e.stack || e); process.exit(1); });

