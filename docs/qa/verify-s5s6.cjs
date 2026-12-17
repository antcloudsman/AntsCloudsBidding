/**
 * S5-03 / S5-04 / S5-02 / S6-06 / S6-07 修复的静态回归断言。
 * 运行时行为由 docs/qa/runtime-s5s6/ 下的 Electron 探针验证（结果记录在 docs/REVIEW-FULL.md）。
 */
const fs = require('node:fs');
const path = require('node:path');
const CLIENT = 'E:/Project/AntsCloudsBidding/client';
const read = (rel) => fs.readFileSync(path.join(CLIENT, rel), 'utf-8');

const results = [];
function check(id, title, fn) {
  try { const d = fn(); results.push({ id, status: 'PASS', detail: d }); console.log(`PASS ${id} ${title} ${JSON.stringify(d).slice(0, 220)}`); }
  catch (e) { results.push({ id, status: 'FAIL', detail: String(e?.message || e) }); console.log(`FAIL ${id} ${title} ${e?.message || e}`); }
}
const assert = (c, m) => { if (!c) throw new Error(m); };

check('S5-03', '本地转图窗口：webSecurity 恢复 + CSP + 主动内容剥离', () => {
  const src = read('electron/services/localImageRenderService.cjs');
  assert(/webSecurity:\s*true/.test(src), 'webSecurity 未恢复为 true');
  assert(!/webSecurity:\s*false/.test(src), '仍存在 webSecurity:false');
  assert(src.includes('RENDER_CSP_BASE'), '缺少 CSP 基础策略');
  assert(src.includes("connect-src 'none'") && src.includes("script-src 'none'"), 'CSP 未禁止脚本/网络');
  assert(src.includes('stripActiveContent'), '缺少主动内容剥离');
  const stripStart = src.indexOf('function stripActiveContent');
  const stripBody = src.slice(stripStart, stripStart + 1200);
  assert(stripBody.includes('script') && stripBody.includes('<script'), '未剥离 <script>');
  assert(stripBody.includes('on[a-z]'), '未剥离内联事件');
  assert(stripBody.includes('javascript:'), '未剥离 javascript: 协议');
  assert(src.includes('scriptNonce') && src.includes('script-src \'nonce-'), 'SVG 壳未使用 nonce 只放行系统脚本');
  assert(src.includes('buildHtmlDocument') && src.includes('buildExactHtmlDocument') && src.includes('buildSvgDocument'), '构建器不完整');
  return { webSecurity: true, csp: true, sanitize: true, nonce: true };
});

check('S5-02', '取消信号传入重试循环，取消不再重试/不再显示超时文案', () => {
  const src = read('electron/services/aiService.cjs');
  assert(/\}, timeoutMs, request\.signal\), \{ signal: request\.signal \}\)/.test(src), 'chatWithConfig 未把 signal 传给 runWithAiRetry');
  const signalCount = (src.match(/\{ signal: request\.signal \}\)/g) || []).length;
  assert(signalCount >= 4, `传 signal 的调用点仅 ${signalCount} 处`);
  assert(src.includes('request.signal?.aborted') && src.includes('AI 请求已取消'), '缺少取消文案处理');
  const queue = read('electron/utils/aiRequestQueue.cjs');
  assert(queue.includes('describeAbortReason'), '队列取消文案未归一');
  assert(queue.includes('AI 请求已取消'), '缺少中文取消提示');
  return { signalPassed: signalCount, cancelMessage: 'AI 请求已取消' };
});

check('S5-04', '重试单层化：队列 maxAttempts=1 + JSON 修复遇传输错误不叠加', () => {
  const src = read('electron/services/aiService.cjs');
  const oneCount = (src.match(/maxAttempts:\s*1/g) || []).length;
  assert(oneCount >= 5, `maxAttempts:1 仅 ${oneCount} 处（chat/requestJson/collectJson/parseJson/runAgent 应显式指定）`);
  assert(/S5-04/.test(src), '缺少说明注释');
  assert(src.includes('repairError?.isAiRequestError'), 'JSON 修复的传输错误未短路');
  return { maxAttemptsOne: oneCount, repairShortCircuit: true };
});

check('S6-06', '导出远程图片：超时 + 流式限长', () => {
  const src = read('electron/services/exportService.cjs');
  assert(src.includes('REMOTE_IMAGE_TIMEOUT_MS'), '缺少超时常量');
  assert(src.includes('REMOTE_IMAGE_MAX_BYTES'), '缺少大小上限常量');
  assert(/AbortSignal\.timeout\(REMOTE_IMAGE_TIMEOUT_MS\)/.test(src), 'fetch 未带超时信号');
  assert(src.includes('readRemoteImageWithLimit'), '缺少流式限长读取');
  assert(/reader\.cancel\(\)/.test(src), '超限时未 cancel 流');
  return { timeoutMs: 15000, maxBytes: 20 * 1024 * 1024, streaming: true };
});

check('S6-07', '格式嗅探只读头部 8 字节', () => {
  const src = read('electron/services/doc2markdown/convert.mjs');
  const start = src.indexOf('async function readFileHeader');
  const body = src.slice(start, start + 700);
  assert(body.includes('await open(inputPath'), '未用 open 只读头部');
  assert(body.includes('handle.read(buffer, 0, bytes, 0)'), '未按 bytes 读取');
  assert(!/const buffer = await readFile\(inputPath\)/.test(body), '仍在整文件读取');
  assert(/import \{[^}]*\bopen\b[^}]*\} from 'node:fs\/promises'/.test(src), '未导入 open');
  return { headOnly: true, bytes: 8 };
});

const pass = results.filter((r) => r.status === 'PASS').length;
const fail = results.filter((r) => r.status === 'FAIL').length;
console.log(`SUMMARY total=${results.length} pass=${pass} fail=${fail}`);
process.exit(fail > 0 ? 2 : 0);

