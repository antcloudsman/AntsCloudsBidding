const { ipcMain, shell } = require('electron');

/** 只允许打开 http/https 原文链接，避免把任意协议转交给系统。 */
function isSafeExternalUrl(value) {
  if (typeof value !== 'string' || !value) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * 监测引擎桥接通道。Renderer 只调这里，不直接接触 HTTP、端口或账号。
 * 与 vendor/monitor 的真实路由对应关系见 docs/INTEGRATION_PLAN.md §3.2。
 */
function registerBidMonitorIpc({ bidMonitorSidecar }) {
  ipcMain.handle('bidmonitor:get-status', () => bidMonitorSidecar.getStatus());
  ipcMain.handle('bidmonitor:start', () => bidMonitorSidecar.start());
  ipcMain.handle('bidmonitor:search', (_event, params) => bidMonitorSidecar.searchNotices(params || {}));
  ipcMain.handle('bidmonitor:get-meta', () => bidMonitorSidecar.getMeta());
  ipcMain.handle('bidmonitor:get-collection-status', () => bidMonitorSidecar.getCollectionStatus());
  ipcMain.handle('bidmonitor:open-original', async (_event, url) => {
    if (!isSafeExternalUrl(url)) return { success: false, message: '仅支持打开 http/https 链接' };
    await shell.openExternal(url);
    return { success: true };
  });
}

module.exports = { registerBidMonitorIpc };
