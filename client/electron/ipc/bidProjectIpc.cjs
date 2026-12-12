const { ipcMain } = require('electron');

/** 投标项目主档的 IPC 通道（竞标侧唯一的项目事实源）。 */
function registerBidProjectIpc({ bidProjectStore }) {
  ipcMain.handle('bidproject:create-from-notice', (_event, payload) => bidProjectStore.createFromNotice(payload || {}));
  ipcMain.handle('bidproject:list', (_event, query) => bidProjectStore.list(query || {}));
  ipcMain.handle('bidproject:get', (_event, projectId) => bidProjectStore.get(projectId));
  ipcMain.handle('bidproject:set-stage', (_event, payload) => {
    const { projectId, stage, note } = payload || {};
    return bidProjectStore.setStage(projectId, stage, note);
  });
  ipcMain.handle('bidproject:remove', (_event, projectId) => bidProjectStore.remove(projectId));
  ipcMain.handle('bidproject:stats', () => bidProjectStore.stats());
  ipcMain.handle('bidproject:events', (_event, projectId) => bidProjectStore.events(projectId));
  ipcMain.handle('bidproject:stages', () => bidProjectStore.STAGES.map((stage) => ({
    stage,
    label: bidProjectStore.STAGE_LABELS[stage] || stage,
  })));
}

module.exports = { registerBidProjectIpc };
