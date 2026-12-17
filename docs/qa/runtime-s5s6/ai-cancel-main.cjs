/**
 * 精确测量：aiService.chat 在「默认 AbortError 取消」与「带自定义 reason 取消」下的行为，
 * 以及 requestJson 在持续 503 下的请求次数。只连本地 HTTP，不触网。
 */
const http = require('node:http');
const { app } = require('electron');
const { createAiService } = require('E:/Project/AntsCloudsBidding/client/electron/services/aiService.cjs');

function startServer(mode) {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    if (mode === 'hold') {
      req.on('close', () => {});
      return;
    }
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'service unavailable' } }));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, hits: () => hits })));
}

function makeConfig(port) {
  return {
    api_key: 'test-key', model_name: 'test-model', base_url: `http://127.0.0.1:${port}`,
    text_model_provider: 'custom', request_mode: 'normal', multimodal_enabled: false,
    temperature_enabled: false, reasoning_effort: '', context_length_limit: 128000,
    output_token_limit: 1024, concurrency_limit: 10, analytics_client_id: '', analytics_created_at: '',
  };
}

app.whenReady().then(async () => {
  try {
    // 1) 默认 abort() 取消：abort 后 500ms 时 server 命中数、settle 耗时、错误文案
    const s = await startServer('hold');
    const cfg = makeConfig(s.port);
    const service = createAiService({ app, configStore: { load: () => cfg } });
    const ac = new AbortController();
    const abortedAt = { t: 0 };
    const t0 = Date.now();
    let err = null;
    const p = service.chat({ messages: [{ role: 'user', content: 'hi' }], logTitle: 't', signal: ac.signal })
      .catch((e) => { err = e; return 'rejected'; })
      .finally(() => { console.log(JSON.stringify({ scenario: 'cancel-default', settleMsSinceStart: Date.now() - t0, abortAtMs: abortedAt.t - t0, hits: s.hits(), error: String(err?.message || ''), name: err?.name || '' })); });
    setTimeout(() => { abortedAt.t = Date.now(); ac.abort(); }, 300);
    await p;
    s.server.close();

    // 2) service.collectJsonResponse 在持续 503 下命中数
    const s2 = await startServer('fail');
    const cfg2 = makeConfig(s2.port);
    const service2 = createAiService({ app, configStore: { load: () => cfg2 } });
    const t1 = Date.now();
    let err2 = null;
    try {
      await service2.collectJsonResponse({ messages: [{ role: 'user', content: 'hi' }], logTitle: 'j' });
    } catch (e) { err2 = e; }
    console.log(JSON.stringify({ scenario: 'json-503', hits: s2.hits(), elapsedMs: Date.now() - t1, error: String(err2?.message || '').slice(0, 80), retryableFlag: err2?.aiRequestRetryable }));
    s2.server.close();
  } catch (e) { console.error('FATAL', e && e.stack || e); }
  app.exit(0);
}).catch((e) => { console.error('BOOT', e); app.exit(1); });
