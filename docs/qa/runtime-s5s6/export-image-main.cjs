/**
 * S6-06 运行时验证：导出时远程图片（流式超限 / 正常图片 / 挂起超时）的处理。
 * 用本地 HTTP 服务，不触网。
 */
const http = require('node:http');
const { app } = require('electron');
const { buildDocxResult } = require('E:/Project/AntsCloudsBidding/client/electron/services/exportService.cjs');
const TINY_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEElEQVR4nGM4IScHRwzEcQCxYxBBO0tjggAAAABJRU5ErkJggg==', 'base64');

app.whenReady().then(async () => {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    if (req.url === '/good.png') {
      res.writeHead(200, { 'content-type': 'image/png', 'content-length': TINY_PNG.length });
      res.end(TINY_PNG);
      return;
    }
    if (req.url === '/huge.png') {
      // 不提供 content-length，持续流出 25MB
      res.writeHead(200, { 'content-type': 'image/png' });
      const chunk = Buffer.alloc(1024 * 1024, 0x61);
      let sent = 0;
      const timer = setInterval(() => {
        if (res.destroyed) { clearInterval(timer); return; }
        res.write(chunk);
        sent += 1;
        if (sent >= 25) { clearInterval(timer); res.end(); }
      }, 5);
      req.on('close', () => clearInterval(timer));
      return;
    }
    if (req.url === '/slow.png') {
      // 永不响应，验证 15s 超时
      req.on('close', () => {});
      return;
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const runExport = async (imagePath) => {
    const t0 = Date.now();
    try {
      const result = await buildDocxResult({
        outline: [{ title: '章节', content: `正文\n\n![图](http://127.0.0.1:${port}/${imagePath})`, content_mode: 'ai-generate' }],
        base_dir: process.cwd(),
      }, { warnings: [] });
      return { ok: true, elapsedMs: Date.now() - t0, warnings: (result.warnings || []).map((w) => String(w).slice(0, 120)), bufferBytes: result.buffer?.length };
    } catch (e) {
      return { ok: false, elapsedMs: Date.now() - t0, error: String(e?.message || e).slice(0, 160) };
    }
  };

  console.log('HUGE', JSON.stringify(await runExport('huge.png')));
  console.log('GOOD', JSON.stringify(await runExport('good.png')));
  const slow = await runExport('slow.png');
  console.log('SLOW', JSON.stringify(slow));
  console.log('requests', JSON.stringify(requests));
  server.close();
  app.exit(0);
}).catch((e) => { console.error('BOOT', e && e.stack || e); app.exit(1); });
