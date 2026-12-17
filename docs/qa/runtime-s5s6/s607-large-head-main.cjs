/**
 * S6-07 验证：detectFileFormat 读取 200MB 文件时不应把整个文件读进内存。
 * 对比前（整读）后的 RSS 增长，并验证格式判断正确。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const file = path.join(os.tmpdir(), `s607-large-${Date.now()}.pdf`);
(async () => {
  // 200MB 伪 PDF：头部正确，其余为零
  const fd = fs.openSync(file, 'w');
  fs.writeSync(fd, '%PDF-1.4\n');
  const chunk = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < 200; i += 1) fs.writeSync(fd, chunk);
  fs.closeSync(fd);

  const mod = await import('file:///E:/Project/AntsCloudsBidding/client/electron/services/doc2markdown/convert.mjs');
  const before = process.memoryUsage();
  const started = Date.now();
  const format = await mod.detectFileFormat(file);
  const after = process.memoryUsage();
  const elapsed = Date.now() - started;
  if (global.gc) global.gc();
  console.log(JSON.stringify({
    format,
    elapsedMs: elapsed,
    rssDeltaMB: Math.round((after.rss - before.rss) / 1024 / 1024),
    heapUsedDeltaMB: Math.round((after.heapUsed - before.heapUsed) / 1024 / 1024),
    heapTotalDeltaMB: Math.round((after.heapTotal - before.heapTotal) / 1024 / 1024),
  }));
  fs.unlinkSync(file);
  process.exit(format === 'pdf' && elapsed < 2000 ? 0 : 2);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
