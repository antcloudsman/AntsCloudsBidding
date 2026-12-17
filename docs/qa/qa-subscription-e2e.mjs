// S4-4 最终端到端：成功推进；关闭→开启回填清水位；回填扫描 truncated 透出并再次推进。
const PORT = Number(process.env.CDP_PORT || 20100);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const t = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const page = t.find((x) => x.type === 'page' && x.url.startsWith('file:'));
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));
  let id = 0; const pend = new Map();
  ws.addEventListener('message', (e) => { const p = JSON.parse(e.data); const f = pend.get(p.id); if (f) { pend.delete(p.id); f(p); } });
  const send = (m, params = {}) => new Promise((res) => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method: m, params })); });
  const ev = async (x) => { const r = await send('Runtime.evaluate', { expression: x, awaitPromise: true, returnByValue: true }); if (r?.result?.exceptionDetails) return { __exc: String(r.result.exceptionDetails.exception?.description || '') }; return r?.result?.result?.value; };
  await send('Runtime.enable');

  const cleanup = () => ev(`(async () => { const l = await window.yibiao.subscriptions.list(); for (const s of l || []) await window.yibiao.subscriptions.remove(s.subscriptionId); return true; })()`);
  await cleanup();

  const saved = await ev(`window.yibiao.subscriptions.save({ name: 'E2E-水位', includeWords: ['消防'], enabled: true })`);
  const subId = saved.subscriptionId;
  const read = async () => {
    await wait(250);
    return ev(`(async () => { const l = await window.yibiao.subscriptions.list(); return l.find(x => x.subscriptionId === ${JSON.stringify(subId)}) || null; })()`);
  };

  console.log('1) 新建 lastScanAt=', JSON.stringify((await read())?.lastScanAt));
  const scan1 = await ev(`window.yibiao.subscriptions.scanNow()`);
  const row1 = await read();
  console.log('2) 扫描=', JSON.stringify(scan1), '| 水位已推进=', Boolean(row1?.lastScanAt));

  await ev(`window.yibiao.subscriptions.save({ subscriptionId: ${JSON.stringify(subId)}, name: 'E2E-水位', includeWords: ['消防'], enabled: true, includeHistory: false })`);
  const byId0 = await ev(`window.yibiao.subscriptions.get(${JSON.stringify(subId)})`);
  await ev(`window.yibiao.subscriptions.save({ subscriptionId: ${JSON.stringify(subId)}, name: 'E2E-水位', includeWords: ['消防'], enabled: true, includeHistory: true })`);
  const byId1 = await ev(`window.yibiao.subscriptions.get(${JSON.stringify(subId)})`);
  console.log('3) 关闭回填后水位=', Boolean(byId0?.lastScanAt), '| 重新开启后水位已清空=', !byId1?.lastScanAt, '| includeHistory=', byId1?.includeHistory);

  const scan2 = await ev(`window.yibiao.subscriptions.scanNow()`);
  const row2 = await read();
  console.log('4) 回填扫描 scanned=', scan2?.scanned, '| truncated=', scan2?.truncated, '| 再次推进=', Boolean(row2?.lastScanAt));

  await cleanup();
  ws.close();
  process.exit(0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
