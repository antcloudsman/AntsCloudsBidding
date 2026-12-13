const { ipcMain, shell } = require('electron');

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

    const errorMessage = await shell.openPath(targetPath);
    if (errorMessage) {
      throw new Error(`打开文件失败：${errorMessage}`);
    }

    return { success: true };
  });
}

module.exports = {
  registerExportIpc,
};
