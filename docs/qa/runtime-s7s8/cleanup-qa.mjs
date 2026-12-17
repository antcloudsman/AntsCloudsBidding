/** 清理本轮 QA 探针可能残留的项目（标题以 QA- 开头）。 */
const PORT = Number(process.env.CDP_PORT);
const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const page = targets.find((x) => x.type === 'page' && x.url.startsWith('file:'));
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => ws.addEventListener('open', r, { once: true }));
let seq = 0; const pend = new Map();
ws.addEventListener('message', (e) => { const p = JSON.parse(e.data); const f = pend.get(p.id); if (f) { pend.delete(p.id); f(p); } });
const send = (m, params = {}) => new Promise((res) => { const i = ++seq; pend.set(i, res); ws.send(JSON.stringify({ id: i, method: m, params })); });
const ev = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r?.result?.exceptionDetails) throw new Error(String(r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text).slice(0, 300));
  return r?.result?.result?.value;
};
const list = await ev('(async () => { const out = await window.yibiao.bidprojects.list({ limit: 200 }); return out; })()');
const items = Array.isArray(list) ? list : (list?.projects || list?.items || []);
const qa = items.filter((p) => String(p.title || '').startsWith('QA-'));
console.log('all', items.length, 'qa', qa.length, qa.map((p) => p.title).slice(0, 8));
for (const p of qa) {
  try { const r = await ev(`window.yibiao.bidprojects.remove(${JSON.stringify(p.projectId)})`); console.log('removed', p.projectId, JSON.stringify(r).slice(0, 80)); }
  catch (e) { console.log('remove-error', p.projectId, String(e?.message || e).slice(0, 120)); }
}
ws.close();
setTimeout(() => process.exit(0), 300);
