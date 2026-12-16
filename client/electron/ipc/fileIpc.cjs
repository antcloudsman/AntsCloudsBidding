const { ipcMain } = require('electron');
const fs = require('node:fs');

function registerFileIpc({ fileService, configStore }) {
  ipcMain.handle('file:select-duplicate-check-files', (_event, options) => fileService.selectDuplicateCheckFiles(options));
  ipcMain.handle('file:select-blind-check-file', (_event, options) => fileService.selectBlindCheckFile(options));
  ipcMain.handle('file:select-blind-check-tender-file', () => fileService.selectBlindCheckTenderFile());
  ipcMain.handle('file:select-directory', (_event, options) => fileService.selectDirectory(options));

  /**
   * 第二轮：文档解析组件状态（.doc/.wps 依赖本机 LibreOffice/WPS/Word）。
   * 返回实际探测到的后端与自定义路径配置，供设置页展示。
   */
  ipcMain.handle('document-parser:status', async () => {
    const downloadUrl = 'https://zh-tw.libreoffice.org/download/';
    try {
      const convert = await import('../services/doc2markdown/convert.mjs');
      const backends = await convert.buildLegacyWordConversionBackends('probe.doc');
      return {
        ready: backends.length > 0,
        backends: backends.map((backend) => ({ type: backend.type, label: backend.label })),
        configuredPath: String(configStore?.load?.()?.libreoffice_path || ''),
        downloadUrl,
      };
    } catch (error) {
      return {
        ready: false,
        backends: [],
        configuredPath: String(configStore?.load?.()?.libreoffice_path || ''),
        downloadUrl,
        error: error?.message || String(error),
      };
    }
  });

  /** 第二轮：设置自定义 LibreOffice 路径（留空恢复自动探测）。 */
  ipcMain.handle('document-parser:set-libreoffice-path', (_event, inputPath) => {
    const value = String(inputPath || '').trim();
    if (value && !fs.existsSync(value)) throw new Error('指定的 LibreOffice 路径不存在');
    const config = configStore.load();
    configStore.save({ ...config, libreoffice_path: value });
    if (value) process.env.LIBREOFFICE_PATH = value;
    else delete process.env.LIBREOFFICE_PATH;
    return { path: value };
  });
}

module.exports = {
  registerFileIpc,
};
