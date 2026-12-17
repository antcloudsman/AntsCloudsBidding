/**
 * S5-03 运行时验证：用真实 Electron 窗口跑本地转图服务。
 * 验证：
 * 1. 正常 HTML 能转图（非空白）。
 * 2. 模型 HTML 里的 <script> / onerror / iframe 被剥离，不会改变渲染结果。
 * 3. SVG 壳（含一次性 nonce 的系统脚本）在 CSP 下仍能正常渲染。
 * 4. renderExactHtmlToPng 正常。
 */
const { app, nativeImage } = require('electron');
const SERVICE = 'E:/Project/AntsCloudsBidding/client/electron/services/localImageRenderService.cjs';

// 测试 app 只有转图隐藏窗口：默认 window-all-closed 会让 Electron 在第一张图后自动退出，
// 导致第二次 loadURL 以 ERR_FAILED 失败。这里阻止自动退出，模拟正式应用（始终有主窗口）。
app.on('window-all-closed', () => {});

function pixelAt(image, x, y) {
  const size = image.getSize();
  const bmp = image.getBitmap();
  const idx = (y * size.width + x) * 4;
  return [bmp[idx], bmp[idx + 1], bmp[idx + 2], bmp[idx + 3]]; // BGRA
}
function isBlank(image) {
  const size = image.getSize();
  const bmp = image.getBitmap();
  for (let i = 0; i < bmp.length; i += 4) {
    if (bmp[i] < 250 || bmp[i + 1] < 250 || bmp[i + 2] < 250) return false;
  }
  return true;
}

app.whenReady().then(async () => {
  const results = [];
  const record = (id, ok, detail) => { results.push({ id, ok, detail }); console.log(ok ? 'PASS' : 'FAIL', id, JSON.stringify(detail)); };
  try {
    const { initLocalImageRenderService } = require(SERVICE);
    const svc = initLocalImageRenderService({});
    const baseHtml = '<!DOCTYPE html><html><head><style>body{background:#ffffff;margin:0;padding:40px;font-size:32px;color:#000}</style></head><body><div id="root">SAFE</div></body></html>';
    const injectedHtml = baseHtml.replace('</body>', '<script>document.body.style.background="#ff0000";document.getElementById("root").textContent="INJECTED";</script><img src="x" onerror="document.body.style.background=\'#ff0000\'"><iframe src="file:///C:/Windows/win.ini"></iframe></body>');

    // 1) 正常 HTML
    const normal = await svc.renderHtmlToPng(baseHtml, { frameSize: 'square' });
    const normalImg = nativeImage.createFromBuffer(normal.buffer);
    record('HTML-normal', !isBlank(normalImg), { bytes: normal.buffer.length, size: normalImg.getSize() });

    // 2) 注入 HTML：背景像素应与正常一致（仍为白色），不能变成红色
    const injected = await svc.renderHtmlToPng(injectedHtml, { frameSize: 'square' });
    const injectedImg = nativeImage.createFromBuffer(injected.buffer);
    const size = normalImg.getSize();
    const bgNormal = pixelAt(normalImg, size.width - 10, size.height - 10);
    const bgInjected = pixelAt(injectedImg, size.width - 10, size.height - 10);
    const sameBackground = bgNormal[0] === bgInjected[0] && bgNormal[1] === bgInjected[1] && bgNormal[2] === bgInjected[2];
    record('HTML-injection-blocked', sameBackground && bgInjected[2] > 200 && bgInjected[0] > 200,
      { bgNormal, bgInjected, sameBackground });

    // 3) SVG 壳（nonce 系统脚本）仍能渲染
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1240 1754" width="1240" height="1754"><rect x="100" y="100" width="1040" height="800" fill="#1d4ed8"/></svg>';
    const renderedSvg = await svc.renderSvgToPng(svg, { frameSize: 'square' });
    const svgImg = nativeImage.createFromBuffer(renderedSvg.buffer);
    const center = pixelAt(svgImg, Math.round(svgImg.getSize().width * 0.5), Math.round(svgImg.getSize().height * 0.3));
    record('SVG-nonce-shell', !isBlank(svgImg), { bytes: renderedSvg.buffer.length, centerPixelBGRA: center });

    // 4) SVG 内注入的脚本被剥离
    const injectedSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1240 1754" width="1240" height="1754"><script>document.body.style.background="#ff0000"</script><rect x="100" y="100" width="1040" height="800" fill="#1d4ed8"/></svg>`;
    const renderedInjectedSvg = await svc.renderSvgToPng(injectedSvg, { frameSize: 'square' });
    const injSvgImg = nativeImage.createFromBuffer(renderedInjectedSvg.buffer);
    const corner = pixelAt(injSvgImg, injSvgImg.getSize().width - 10, injSvgImg.getSize().height - 10);
    record('SVG-injection-blocked', corner[2] > 200 && corner[0] > 200, { cornerPixelBGRA: corner });

    // 5) exact HTML
    const exact = await svc.renderExactHtmlToPng({
      html: '<div style="width:100px;height:50px"><svg xmlns="http://www.w3.org/2000/svg" width="100" height="50"><rect width="100" height="50" fill="#00aa00"/></svg></div>',
      width: 100, height: 50, scale: 2,
    });
    const exactImg = nativeImage.createFromBuffer(exact.buffer);
    const exactCenter = pixelAt(exactImg, Math.round(exactImg.getSize().width / 2), Math.round(exactImg.getSize().height / 2));
    record('ExactHTML-ok', !isBlank(exactImg), { bytes: exact.buffer.length, centerPixelBGRA: exactCenter });
  } catch (error) {
    console.error('FATAL', error && error.stack || error);
    results.push({ id: 'fatal', ok: false, detail: String(error && error.message || error) });
  }
  const pass = results.filter((r) => r.ok).length;
  console.log(`SUMMARY total=${results.length} pass=${pass} fail=${results.length - pass}`);
  app.exit(results.some((r) => !r.ok) ? 2 : 0);
}).catch((e) => { console.error('BOOT_FATAL', e); app.exit(1); });
