/**
 * S5-04 放大验证：内容返回 200 但 JSON 非法；修复请求返回 503。
 * 修复前：外层 JSON 重试 × 内层传输重试 → 12 次请求；修复后应只 4 次请求（1 次内容 + 3 次修复）。
 */
const http = require('node:http');
const { app } = require('electron');
const { createAiService } = require('E:/Project/AntsCloudsBidding/client/electron/services/aiService.cjs');

app.whenReady().then(async () => {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const isRepair = /修复|repair|invalid|格式/i.test(body);
      if (isRepair) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'service unavailable' } }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'not-valid-json' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const cfg = {
    api_key: 'test-key', model_name: 'test-model', base_url: `http://127.0.0.1:${port}`,
    text_model_provider: 'custom', request_mode: 'normal', multimodal_enabled: false,
    temperature_enabled: false, reasoning_effort: '', context_length_limit: 128000,
    output_token_limit: 1024, concurrency_limit: 10, analytics_client_id: '', analytics_created_at: '',
  };
  const service = createAiService({ app, configStore: { load: () => cfg } });
  const t0 = Date.now();
  let error = null;
  try {
    await service.collectJsonResponse({ messages: [{ role: 'user', content: 'hi' }], logTitle: 'j' });
  } catch (e) { error = e; }
  console.log(JSON.stringify({ scenario: 'json-repair-503', hits, elapsedMs: Date.now() - t0, error: String(error?.message || '').slice(0, 120), retryableFlag: error?.aiRequestRetryable }));
  server.close();
  app.exit(0);
}).catch((e) => { console.error('BOOT', e); app.exit(1); });
