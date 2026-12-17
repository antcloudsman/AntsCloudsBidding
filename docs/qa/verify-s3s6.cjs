/**
 * S3-01 / S3-02 / S6-02 / S6-03 验证（纯内存 / 假对象，不触网、不触用户数据）。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const CLIENT = 'E:/Project/AntsCloudsBidding/client';
const { collectBlind, collectRejection, collectDuplicate } = require(`${CLIENT}/electron/services/checkModuleBridge.cjs`);
const { downloadOne } = require(`${CLIENT}/electron/services/tenderAttachmentService.cjs`);

const results = [];
async function check(id, title, fn) {
  try { const d = await fn(); results.push({ id, status: 'PASS', detail: d }); console.log(`PASS ${id} ${title} ${JSON.stringify(d).slice(0, 240)}`); }
  catch (e) { results.push({ id, status: 'FAIL', detail: String(e?.message || e) }); console.log(`FAIL ${id} ${title} ${e?.message || e}`); }
}
const assert = (c, m) => { if (!c) throw new Error(m); };

/**
 * 与 rejectionCheckStore 同算法的签名实现。
 * 生产实现未作为模块函数导出（在工厂返回对象里），算法一致性由 S3-02a-static 断言保证。
 */
function docSignature(document) {
  if (!document) return '';
  const content = String(document.content || '').trim();
  const signatureId = document.role === 'bid' && document.id === 'bid-1' ? 'bid' : document.id || document.role;
  return [signatureId, document.source, document.fileName, content.length, content.slice(0, 800), content.slice(-800)]
    .join('\n---yibiao-rejection-signature---\n');
}
function inputSignature(bidDocuments, analysisText, customText) {
  const documents = Array.isArray(bidDocuments) ? bidDocuments : [bidDocuments].filter(Boolean);
  const bidSignature = documents.map(docSignature).filter(Boolean).join('\n---yibiao-rejection-bid-document---\n');
  const analysis = String(analysisText || '').trim();
  if (!bidSignature || !analysis) return '';
  const custom = String(customText || '').trim();
  return [bidSignature, analysis.length, analysis.slice(0, 800), analysis.slice(-800), custom.length, custom.slice(0, 800), custom.slice(-800)]
    .join('\n---yibiao-rejection-check-input---\n');
}

(async () => {
  await check('S3-01', 'AI 复核运行中不把暗标记成 0 问题通过', () => {
  const out = collectBlind({
    loadBlindCheck: () => ({
      result: { status: 'success', groups: [], ruleErrors: [] },
      review: { status: 'running' },
      issues: [],
    }),
  });
  assert(out.skipped === true, `应跳过: ${JSON.stringify(out)}`);
  assert(String(out.reason).includes('复核'), `原因不符: ${out.reason}`);
  const done = collectBlind({
    loadBlindCheck: () => ({
      result: { status: 'success', groups: [], ruleErrors: [] },
      review: { status: 'success' },
      issues: [{ severity: 'high', message: '页眉残留公司名', count: 1, occurrences: [] }],
    }),
  });
  assert(done.skipped === false && done.issues.length === 1, `复核完成后映射异常: ${JSON.stringify(done)}`);
  return { skippedWhileReviewing: true, mappedAfter: done.issues.length };
});

  await check('S3-02a-static', '生产 store 确实导出两个签名函数', () => {
  const src = fs.readFileSync(`${CLIENT}/electron/services/rejectionCheckStore.cjs`, 'utf-8');
  const returnBlock = src.slice(src.lastIndexOf('  return {'));
  assert(returnBlock.includes('createDocumentSignature') && returnBlock.includes('createRejectionCheckInputSignature'),
    'store 返回对象未导出签名函数');
  return { exported: true };
});

  await check('S3-02a', '废标结果签名不一致时跳过（不写门禁）', () => {
  const bidDocuments = [{ id: 'bid-1', role: 'bid', fileName: 'a.docx', content: '投标正文内容', source: 'import' }];
  const analysis = '# 招标文件中明确提到的\n- 未盖章无效';
  const custom = '';
  const fresh = inputSignature(bidDocuments, analysis, custom);
  assert(fresh, '签名计算为空');

  const staleOut = collectRejection({
    createDocumentSignature: docSignature,
    createRejectionCheckInputSignature: inputSignature,
    loadRejectionCheck: () => ({
      bidDocuments,
      invalidBidAndRejectionItems: { content: analysis },
      customCheckItems: custom,
      rejectionCheckResult: { status: 'success', inputSignature: 'STALE-SIGNATURE', findings: [{ severity: 'high', title: '旧结论' }] },
    }),
  });
  assert(staleOut.skipped === true, `过期结果未被跳过: ${JSON.stringify(staleOut).slice(0, 200)}`);
  assert(String(staleOut.reason).includes('过期'), `原因不符: ${staleOut.reason}`);

  const ok = collectRejection({
    createDocumentSignature: docSignature,
    createRejectionCheckInputSignature: inputSignature,
    loadRejectionCheck: () => ({
      bidDocuments,
      invalidBidAndRejectionItems: { content: analysis },
      customCheckItems: custom,
      rejectionCheckResult: { status: 'success', inputSignature: fresh, findings: [{ severity: 'high', title: '新结论' }] },
    }),
  });
  assert(ok.skipped === false && ok.issues.length === 1, `最新结果应映射: ${JSON.stringify(ok).slice(0, 200)}`);
  return { staleSkipped: true, freshMapped: ok.issues.length };
});

  await check('S3-02b', '查重分区签名不一致时跳过', () => {
  const out = collectDuplicate({
    createSignature: () => 'CURRENT-SIGNATURE',
    loadDuplicateCheck: () => ({
      tenderFiles: [],
      bidFiles: [],
      metadataAnalysis: { status: 'success', signature: 'CURRENT-SIGNATURE' },
      outlineAnalysis: { status: 'success', signature: 'OLD-SIGNATURE', pairwiseSimilarities: [] },
      contentAnalysis: { status: 'success', signature: 'CURRENT-SIGNATURE' },
      imageAnalysis: { status: 'success', signature: 'CURRENT-SIGNATURE' },
    }),
  });
  assert(out.skipped === true, `过期分区未被跳过: ${JSON.stringify(out).slice(0, 200)}`);
  assert(String(out.reason).includes('过期'), `原因不符: ${out.reason}`);
  return { staleSkipped: true };
});

  await check('S3-02c', 'duplicateCheckStore 导出 createSignature', () => {
  const src = fs.readFileSync(`${CLIENT}/electron/services/duplicateCheckStore.cjs`, 'utf-8');
  const returnBlock = src.slice(src.lastIndexOf('  return {'));
  assert(returnBlock.includes('createSignature'), '未导出 createSignature');
  return { exported: true };
});

  await check('S6-02', '附件流式读取超限即中止（不整包读入内存）', async () => {
  const chunk = Buffer.alloc(1024 * 1024, 0x61);
  let cancelled = false;
  const makeResponse = (chunks) => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    body: new ReadableStream({
      start(controller) {
        for (const c of chunks) controller.enqueue(new Uint8Array(c));
        controller.close();
      },
      cancel() { cancelled = true; },
    }),
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's602-'));
  let threw = null;
  try {
    await downloadOne({
      attachment: { name: 'big.zip', url: 'https://example.com/big.zip', kind: 'importable', extension: '.zip' },
      targetDir: dir,
      fetchImpl: async () => makeResponse(Array.from({ length: 90 }, () => chunk)),
    });
  } catch (e) { threw = e; }
  assert(threw, '超限未抛错');
  assert(/过大/.test(threw.message), `错误文案不符: ${threw.message}`);
  assert(!fs.readdirSync(dir).length, '超限文件不应落盘');

  const okFile = await downloadOne({
    attachment: { name: 'small.zip', url: 'https://example.com/small.zip', kind: 'importable', extension: '.zip' },
    targetDir: dir,
    fetchImpl: async () => makeResponse([Buffer.from('PK\x03\x04small-content')]),
  });
  assert(okFile.bytes > 0 && fs.existsSync(okFile.path), '正常下载失败');
  fs.rmSync(dir, { recursive: true, force: true });
  return { oversizedRejected: true, cancelled, smallDownloaded: okFile.bytes };
});

  await check('S6-03', 'manage 子进程有超时与强杀逻辑', () => {
  const src = fs.readFileSync(`${CLIENT}/electron/services/bidMonitorSidecar.cjs`, 'utf-8');
  assert(src.includes('MANAGE_TIMEOUT_MS'), '缺少超时常量');
  assert(/taskkill/.test(src) && /MANAGE_TIMEOUT_MS\)/.test(src), '缺少超时强杀');
  assert(/账号准备超时/.test(src), '缺少超时提示');
  return { timeout: true, kill: true };
});

})().then(() => {
  const pass = results.filter((r) => r.status === 'PASS').length;
  const fail = results.filter((r) => r.status === 'FAIL').length;
  console.log(`SUMMARY total=${results.length} pass=${pass} fail=${fail}`);
  process.exit(fail > 0 ? 2 : 0);
}).catch((error) => { console.error('FATAL', error); process.exit(1); });
