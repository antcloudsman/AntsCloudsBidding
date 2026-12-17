/**
 * S8-03 运行验证：登录窗口 IPC 仅允许与项目公告链接同源的地址。
 */
const PORT = Number(process.env.CDP_PORT);
const TS = Date.now().toString(36);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const page = targets.find((x) => x.type === 'page' && x.url.startsWith('file:'));
if (!page) throw new Error('未找到应用页面');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));
let seq = 0;
const pend = new Map();
ws.addEventListener('message', (e) => {
  const p = JSON.parse(e.data);
  const f = pend.get(p.id);
  if (f) { pend.delete(p.id); f(p); }
});
const send = (m, params = {}) => new Promise((res) => { const i = ++seq; pend.set(i, res); ws.send(JSON.stringify({ id: i, method: m, params })); });
const ev = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r?.result?.exceptionDetails) throw new Error(String(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text).slice(0, 300));
  return r?.result?.result?.value;
};

let projectId = '';
try {
  const payload = JSON.stringify({
    notice: { title: `QA-登录窗口-${TS}`, url: 'https://example.com/qa-login-notice', notice_type: '招标公告', region: '测试' },
    sourceKey: `qa-login-${TS}`,
  });
  const created = await ev(`window.yibiao.bidprojects.createFromNotice(${payload})`);
  if (!created?.project?.projectId) throw new Error(`建档失败: ${JSON.stringify(created).slice(0, 200)}`);
  projectId = created.project.projectId;

  const cross = await ev(`window.yibiao.bidprojects.openLoginWindow({ projectId: ${JSON.stringify(projectId)}, url: 'https://evil.example.net/phish' })`);
  console.log('CROSS_ORIGIN', JSON.stringify(cross));
  const okRejected = cross && cross.success === false && String(cross.message || '').includes('同源');
  console.log(okRejected ? 'PASS S8-03 跨源登录地址被拒绝' : 'FAIL S8-03 跨源登录地址未被拒绝', JSON.stringify({ message: cross?.message }));

  const invalid = await ev(`window.yibiao.bidprojects.openLoginWindow({ projectId: ${JSON.stringify(projectId)}, url: 'ftp://example.com/x' })`);
  console.log((invalid && invalid.success === false) ? 'PASS S8-03 非 http(s) 被拒绝' : 'FAIL S8-03 非 http(s) 未拒绝', JSON.stringify(invalid));
} catch (e) {
  console.log('FAIL S8-03', String(e?.message || e));
} finally {
  if (projectId) {
    try {
      const removed = await ev(`window.yibiao.bidprojects.remove(${JSON.stringify(projectId)})`);
      console.log('cleanup', JSON.stringify(removed)?.slice(0, 120));
    } catch (e) { console.log('cleanup-error', String(e?.message || e)); }
  }
  ws.close();
  await wait(300);
  process.exit(0);
}

