// 用 Electron 的 printToPDF 把 brochure.html 输出为 A4 PDF，并输出每页溢出检查报告。
// 运行：& "E:\Project\AntsCloudsBidding\client\node_modules\electron\dist\electron.exe" docs/marketing/render-pdf.cjs
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

const DIR = __dirname;
const HTML = path.join(DIR, 'brochure.html');
const PDF = path.join(DIR, '蚁创云智慧标书系统-产品介绍与推广文案.pdf');
const REPORT = path.join(DIR, 'layout-report.json');

app.commandLine.appendSwitch('disable-gpu');
app.whenReady().then(async () => {
  try {
    const win = new BrowserWindow({ show: false, width: 1000, height: 1300, webPreferences: { sandbox: false, offscreen: false } });
    await win.loadFile(HTML);
    await new Promise((r) => setTimeout(r, 1200));
    await win.webContents.executeJavaScript(`(async () => { try { await document.fonts.ready; } catch(e){} await Promise.all([...document.images].map(i => i.complete ? Promise.resolve() : new Promise(res => { i.onload = res; i.onerror = res; }))); return true; })()`);
    await new Promise((r) => setTimeout(r, 800));
    const reportRaw = await win.webContents.executeJavaScript(`JSON.stringify([...document.querySelectorAll('.page')].map((p, i) => {
      const b = p.querySelector('.body');
      const kids = b ? [...b.children].map(c => ({ cls: String(c.className || c.tagName).slice(0, 28), top: Math.round(c.getBoundingClientRect().top - b.getBoundingClientRect().top), h: Math.round(c.getBoundingClientRect().height), bottom: Math.round(c.getBoundingClientRect().bottom - b.getBoundingClientRect().top) })) : [];
      return { page: i + 1, bodyClientH: b ? b.clientHeight : null, bodyScrollH: b ? b.scrollHeight : null, bodyOverflow: b ? b.scrollHeight - b.clientHeight : null, imgs: [...p.querySelectorAll('img')].map(im => ({ ok: im.complete && im.naturalWidth > 0, w: im.naturalWidth })).slice(0, 1), lastBottom: kids.length ? kids[kids.length - 1].bottom : null };
    }))`);
    fs.writeFileSync(REPORT, reportRaw, 'utf-8');
    console.log('LAYOUT', reportRaw);
    const data = await win.webContents.printToPDF({
      printBackground: true,
      preferCSSPageSize: true,
      pageSize: 'A4',
      margins: { top: 0, bottom: 0, left: 0, right: 0 },
      generateDocumentOutline: true,
      generateTaggedPDF: false,
    });
    fs.writeFileSync(PDF, data);
    console.log('PDF_WRITTEN', PDF, data.length);
    win.destroy();
    app.quit();
  } catch (e) {
    console.error('RENDER_FAILED', e && e.stack || e);
    app.exit(1);
  }
});
