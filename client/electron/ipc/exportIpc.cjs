const { ipcMain, shell } = require('electron');
const fs = require('node:fs');
const path = require('node:path');

/**
 * S8-07：渲染层只能请求打开"文档/图片/表格"这类数据文件。
 * 之前 export:open-file 对任意路径直接 shell.openPath（Windows 下等于 ShellExecute）：
 * 一旦路径指向 .exe/.bat/.lnk，会直接执行该程序。
 * 这里限制：必须是绝对路径、存在的普通文件、扩展名在白名单内（仍由系统默认程序打开）。
 */
const OPENABLE_EXTENSIONS = new Set([
  '.docx', '.doc', '.pdf', '.xlsx', '.xls', '.pptx', '.ppt',
  '.png', '.jpg', '.jpeg', '.webp', '.bmp',
  '.csv', '.txt', '.md',
]);

// 【整合差异】移除打赏：原在每次导出后记录计数并弹出打赏提示，现已整体停用。
function registerExportIpc({ exportService, batchExportService }) {
  ipcMain.handle('export:word', async (event, payload = {}) => {
    const requestId = payload.requestId || payload.request_id;
    const sendProgress = (progress) => {
      event.sender.send('export:word-progress', { requestId, ...progress });
    };

    try {
      return await exportService.exportWord(payload, sendProgress);
    } catch (error) {
      sendProgress({
        phase: 'error',
        progress: 100,
        message: error.message || '导出 Word 失败',
      });
      throw error;
    }
  });

  /**
   * 批量导出：串行执行一组导出任务，单条失败不影响其余。
   * 进度经独立通道推送，避免与单文件导出的 requestId 进度混用。
   */
  ipcMain.handle('export:word-batch', async (event, request = {}) => {
    const batchId = request.batchId || request.batch_id || '';
    const sendProgress = (progress) => {
      event.sender.send('export:word-batch-progress', { batchId, ...progress });
    };
    try {
      return await batchExportService.run(request, sendProgress);
    } catch (error) {
      sendProgress({ phase: 'error', message: error.message || '批量导出失败' });
      throw error;
    }
  });

  ipcMain.handle('export:open-file', async (_event, filePath) => {
    const targetPath = String(filePath || '').trim();
    if (!targetPath) {
      throw new Error('缺少要打开的文件路径');
    }
    if (!path.isAbsolute(targetPath)) {
      throw new Error('只能打开本地绝对路径的文件');
    }
    const resolvedPath = path.resolve(targetPath);
    let stats = null;
    try {
      stats = fs.statSync(resolvedPath);
    } catch {
      throw new Error('要打开的文件不存在或无法访问');
    }
    if (!stats.isFile()) {
      throw new Error('只能打开文件，不能打开文件夹或设备');
    }
    const extension = path.extname(resolvedPath).toLowerCase();
    if (!OPENABLE_EXTENSIONS.has(extension)) {
      throw new Error(`出于安全考虑，不允许打开该类型的文件：${extension || '无扩展名'}`);
    }

    const errorMessage = await shell.openPath(resolvedPath);
    if (errorMessage) {
      throw new Error(`打开文件失败：${errorMessage}`);
    }

    return { success: true };
  });
}

module.exports = {
  registerExportIpc,
};
