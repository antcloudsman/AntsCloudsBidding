const { BrowserWindow, ipcMain, shell } = require('electron');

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

/** 工作台窗口只允许停留在当前引擎 origin（127.0.0.1:<port>）。 */
function isEngineOrigin(rawUrl, port) {
  try {
    const url = new URL(rawUrl);
    return url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port === String(port);
  } catch {
    return false;
  }
}

/**
 * 监测引擎桥接通道。Renderer 只调这里，不直接接触 HTTP、端口或账号。
 * 与 vendor/monitor 的真实路由对应关系见 docs/INTEGRATION_PLAN.md §3.2。
 */
function registerBidMonitorIpc({ bidMonitorSidecar }) {
  let workbenchWindow = null;
  // 允许导航的引擎端口必须随窗口复用的最新会话更新；不能闭包捕获首次创建的端口。
  let allowedWorkbenchPort = 0;

  ipcMain.handle('bidmonitor:get-status', () => bidMonitorSidecar.getStatus());
  ipcMain.handle('bidmonitor:start', () => bidMonitorSidecar.start());
  ipcMain.handle('bidmonitor:search', (_event, params) => bidMonitorSidecar.searchNotices(params || {}));
  ipcMain.handle('bidmonitor:get-meta', () => bidMonitorSidecar.getMeta());
  ipcMain.handle('bidmonitor:get-collection-status', () => bidMonitorSidecar.getCollectionStatus());
  ipcMain.handle('bidmonitor:open-original', async (_event, url) => {
    if (!isSafeExternalUrl(url)) return { success: false, message: '仅支持打开 http/https 链接' };
    try {
      await shell.openExternal(url);
      return { success: true };
    } catch (error) {
      return { success: false, message: `打开原文失败：${error?.message || String(error)}` };
    }
  });

  /**
   * 打开引擎自带的工作台界面（采集、来源管理、订阅、预警、审计都在里面）。
   * 复用上游既有业务逻辑而不是重写：先注入 Main 侧持有的会话 Cookie，再加载首页，
   * 因此用户不会看到引擎的登录页，也不需要输入那个机器生成的账号密码。
   */
  ipcMain.handle('bidmonitor:open-workbench', async () => {
    let session;
    try {
      session = await bidMonitorSidecar.getSession();
    } catch (error) {
      return { success: false, message: error?.message || '监测引擎尚未就绪' };
    }
    const baseUrl = `http://127.0.0.1:${session.port}`;
    allowedWorkbenchPort = session.port;

    // 统一注入最新 Cookie：复用时若引擎重启换了端口/会话，必须刷新窗口会话，避免加载旧页面或 401。
    const applySessionCookie = async (targetWindow) => {
      await targetWindow.webContents.session.cookies.set({
        url: baseUrl,
        name: 'bidmonitor_session',
        value: session.cookie,
        path: '/',
        httpOnly: true,
        sameSite: 'strict',
      });
    };

    if (workbenchWindow && !workbenchWindow.isDestroyed()) {
      const win = workbenchWindow;
      try {
        const currentUrl = win.webContents.getURL();
        const sameOrigin = isEngineOrigin(currentUrl, session.port);
        await applySessionCookie(win);
        if (!sameOrigin) {
          // 端口变化（引擎重启）或当前停在非引擎页：新开 origin 并重新加载最新工作台。
          await win.loadURL(`${baseUrl}/`);
        } else {
          // 同 origin：刷新页面，让引擎端新会话/新数据生效。
          win.webContents.reload();
        }
        if (!isEngineOrigin(win.webContents.getURL(), session.port)) {
          throw new Error('工作台窗口未能加载监测引擎页面');
        }
        win.show();
        win.focus();
        return { success: true, reused: true, port: session.port, reloaded: true };
      } catch (error) {
        try { win.destroy(); } catch { /* 窗口可能已释放 */ }
        if (workbenchWindow === win) workbenchWindow = null;
        return { success: false, message: error?.message || '刷新监测工作台失败' };
      }
    }

    const win = new BrowserWindow({
      width: 1360,
      height: 900,
      title: '监测工作台（采集 / 来源 / 订阅 / 预警）',
      autoHideMenuBar: true,
      webPreferences: {
        // 引擎自带页面是上游原样的自身脚本，不复用主界面 preload，避免两套 bridge 冲突。
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    workbenchWindow = win;
    win.on('closed', () => {
      if (workbenchWindow === win) workbenchWindow = null;
    });

    // 导航限制：只允许留在当前引擎 origin，外链交给系统浏览器；禁止在应用内新开窗口。
    win.webContents.on('will-navigate', (event, navigationUrl) => {
      if (isEngineOrigin(navigationUrl, allowedWorkbenchPort)) return;
      event.preventDefault();
      if (isSafeExternalUrl(navigationUrl)) {
        shell.openExternal(navigationUrl).catch(() => undefined);
      }
    });
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (isSafeExternalUrl(url)) {
        shell.openExternal(url).catch(() => undefined);
      }
      return { action: 'deny' };
    });

    try {
      // 引擎的会话是 HttpOnly Cookie，这里由 Main 侧直接写入窗口 Cookie 存储。
      await applySessionCookie(win);
      await win.loadURL(`${baseUrl}/`);
      if (!isEngineOrigin(win.webContents.getURL(), session.port)) {
        throw new Error('工作台窗口未能加载监测引擎页面');
      }
    } catch (error) {
      try { win.destroy(); } catch { /* 窗口可能已释放 */ }
      workbenchWindow = null;
      return { success: false, message: error?.message || '打开监测工作台失败' };
    }
    return { success: true, reused: false, port: session.port };
  });
}

module.exports = { registerBidMonitorIpc };
