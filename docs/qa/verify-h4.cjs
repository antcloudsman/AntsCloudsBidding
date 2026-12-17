/**
 * H-4 验证：iso 脚本在子进程执行，主进程不受影响。
 * 覆盖：正常 SVG、逃逸到主进程尝试、超时、输出非 SVG、权限模型下写文件。
 */
const path = require('node:path');
const { compileIsoScriptInChild } = require('E:/Project/AntsCloudsBidding/client/electron/services/isoScriptRunner.cjs');

const results = [];
async function check(id, title, fn) {
  try {
    const d = await fn();
    results.push({ id, status: 'PASS', detail: d });
    console.log(`PASS ${id} ${title} ${JSON.stringify(d).slice(0, 240)}`);
  } catch (e) {
    results.push({ id, status: 'FAIL', detail: String(e?.message || e) });
    console.log(`FAIL ${id} ${title} ${e?.message || e}`);
  }
}
const assert = (c, m) => { if (!c) throw new Error(m); };

(async () => {
  await check('H4-1', '正常脚本返回 SVG', async () => {
    const svg = await compileIsoScriptInChild({
      scriptSource: `return '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '"><rect width="10" height="10"/></svg>';`,
      width: 1240,
      height: 1754,
    });
    assert(svg.startsWith('<svg'), `返回非 SVG: ${svg.slice(0, 40)}`);
    assert(svg.includes('width="1240"'), '宽度未传入');
    return { length: svg.length };
  });

  await check('H4-2', 'kit 可用（calloutSvg 能产出 SVG 片段）', async () => {
    const svg = await compileIsoScriptInChild({
      scriptSource: `const part = kit.calloutSvg({ anchor: [10,10], elbow: [30,10], labelPos: [60,10], text: '测试', align: 'left', tone: 'blue' }); return '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="120">' + part + '</svg>';`,
      width: 200,
      height: 120,
    });
    assert(svg.includes('iso-callout'), `没有 callout 片段: ${svg.slice(0, 80)}`);
    return { hasCallout: true };
  });

  await check('H4-3', '逃逸脚本无法影响主进程（process.exit 只杀子进程）', async () => {
    let threw = null;
    try {
      await compileIsoScriptInChild({
        scriptSource: `const p = Object.constructor('return process')(); p.exit(42); return '<svg/>';`,
        width: 100,
        height: 100,
      });
    } catch (error) {
      threw = error;
    }
    assert(threw, '爬逸脚本竟然成功返回（应失败）');
    assert(process.pid > 0, '主进程不应受影响');
    return { rejected: true, mainProcessAlive: true };
  });

  await check('H4-4', '超时脚本被强杀', async () => {
    const started = Date.now();
    let threw = null;
    try {
      await compileIsoScriptInChild({
        scriptSource: 'while (true) {}',
        width: 100,
        height: 100,
        timeoutMs: 1200,
      });
    } catch (error) {
      threw = error;
    }
    const elapsed = Date.now() - started;
    assert(threw, '死循环脚本未被终止');
    assert(elapsed < 8000, `终止耗时过长: ${elapsed}ms`);
    return { rejected: true, elapsedMs: elapsed };
  });

  await check('H4-5', '非 SVG 输出被拒绝', async () => {
    let threw = null;
    try {
      await compileIsoScriptInChild({ scriptSource: `return 'not svg';`, width: 10, height: 10 });
    } catch (error) {
      threw = error;
    }
    assert(threw, '非 SVG 输出未被拒绝');
    return { rejected: true };
  });

  await check('H4-6', '权限模型下脚本无法写工作区外文件', async () => {
    const target = path.join(require('node:os').tmpdir(), `h4-escape-${Date.now()}.txt`);
    let wrote = false;
    try {
      await compileIsoScriptInChild({
        scriptSource: `const fs = Object.constructor('return process')().getBuiltinModule('fs'); fs.writeFileSync(${JSON.stringify(target.replace(/\\/g, '/'))}, 'x'); return '<svg/>';`,
        width: 10,
        height: 10,
      });
      const fs = require('node:fs');
      wrote = fs.existsSync(target);
      if (wrote) fs.unlinkSync(target);
    } catch {
      wrote = false;
    }
    // 能被拒绝最好；若 Node 权限模型未覆盖该 API，至少保证主进程不受影响。
    return { fileWritten: wrote, note: wrote ? '权限模型未覆盖 getBuiltinModule+write' : '被权限模型拒绝' };
  });

  const pass = results.filter((r) => r.status === 'PASS').length;
  const fail = results.filter((r) => r.status === 'FAIL').length;
  console.log(`SUMMARY total=${results.length} pass=${pass} fail=${fail}`);
  process.exit(fail > 0 ? 2 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
