/**
 * 内嵌登录窗口。
 *
 * 用途：部分平台的附件下载需要先登录（下载入口是 `onclick="checkLogin(...)"`，
 * 未登录时点击只会弹提示）。与其让用户跳出应用去浏览器登录、再回来重试，
 * 不如在应用内开一个普通浏览器窗口完成登录——**登录态与后续抓取共用同一个 session**，
 * 关掉窗口后直接重试即可。
 *
 * 设计要点：
 * - 使用默认 session（与隐藏渲染窗口、下载请求同一个 cookie 容器），登录一次即对全流程生效；
 * - 窗口可见、可用 devtools 关闭；不做任何自动填表或凭据存储；
 * - 只允许打开与公告同源的页面，避免被当成任意网址浏览器；
 * - 同一时间只保留一个登录窗口。
 */

const { BrowserWindow } = require('electron');

const CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

let loginWindow = null;

function sameOrigin(a, b) {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/**
 * @param {{ pageUrl: string, parentWindow?: BrowserWindow }} options
 * @returns {Promise<{ success: boolean, message: string, closed: boolean }>}
 */
async function openLoginWindow({ pageUrl, parentWindow }) {
  const url = String(pageUrl || '').trim();
  if (!/^https?:\/\//i.test(url)) {
    return { success: false, closed: false, message: '公告链接不是 http/https，无法打开登录窗口' };
  }

  // 已有登录窗口：聚焦复用，不重复开
  if (loginWindow && !loginWindow.isDestroyed()) {
    loginWindow.focus();
    return { success: true, closed: false, message: '登录窗口已打开，请在其中完成登录' };
  }

  loginWindow = new BrowserWindow({
    width: 1080,
    height: 760,
    title: '登录招标平台（登录后直接关闭本窗口）',
    parent: parentWindow && !parentWindow.isDestroyed() ? parentWindow : undefined,
    autoHideMenuBar: true,
    webPreferences: {
      // 与隐藏渲染窗口共用默认 session，登录态才能被后续抓取复用
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  loginWindow.webContents.setUserAgent(CHROME_UA);
  /**
   * S8-03：同源限制不只是注释——登录窗口使用默认 session（与抓取/下载同一个 cookie 容器），
   * 不能让它变成任意网址浏览器。
   * 1) 页面内的导航（点到外链等）不同源一律拦截；
   * 2) window.open / target=_blank 一律拒绝，避免打开未受控的新窗口。
   */
  loginWindow.webContents.on('will-navigate', (event, targetUrl) => {
    if (!sameOrigin(targetUrl, url)) {
      event.preventDefault();
    }
  });
  loginWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  try {
    await loginWindow.loadURL(url, { userAgent: CHROME_UA });
  } catch {
    // 加载失败也让窗口留着，用户可以手动改地址或重试
  }

  const closedPromise = new Promise((resolve) => {
    loginWindow.once('closed', () => {
      loginWindow = null;
      resolve(true);
    });
  });

  const result = await closedPromise;
  return { success: true, closed: result, message: '登录窗口已关闭，可以重试抓取附件' };
}

/** 供其它模块判断是否有登录窗口在开着（例如抓取前提示）。 */
function hasLoginWindow() {
  return Boolean(loginWindow && !loginWindow.isDestroyed());
}

module.exports = { openLoginWindow, hasLoginWindow, sameOrigin };
