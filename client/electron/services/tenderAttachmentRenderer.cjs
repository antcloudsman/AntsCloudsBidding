/**
 * 用隐藏 BrowserWindow 真渲染公告页，再抽取附件链接。
 *
 * 为什么需要它：多数地方交易平台把附件块交给前端 JS 渲染
 * （例如 `${'{{#attachFiles}}'}` 这类 mustache 模板 + 接口），静态 HTML 里没有 href。
 * 逐站逆向 JSON 接口成本高且随站点改版就失效；而 Electron 本身就是 Chromium，
 * 真渲染一次就能拿到最终 DOM——一套代码覆盖所有 JS 渲染站点。
 *
 * 约束：
 * - 同时只允许**一个**渲染窗口（避免多个页面同时加载拖慢主进程、也避免对目标站点施压）；
 * - 页面加载有总超时；超时或失败都返回可读原因，不阻塞其它层已找到的结果；
 * - 只抽取页面上已存在的锚点，不执行页面提供的任何脚本逻辑、不注入点击。
 */

const { BrowserWindow } = require('electron');

const DEFAULT_TIMEOUT_MS = 45000;
/** 用普通 Chrome UA：不少平台会对 Electron 默认 UA 直接超时或返回空壳。 */
const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
/** 页面 load 后再等一会，让异步接口填充附件块。 */
const SETTLE_MS = 1500;

const DOC_EXTENSION_RE = /\.(?:docx?|pdf|xlsx?|wps|zip|rar|txt)$/i;

let rendering = false;

/**
 * H-5：按单个 URL 取 Cookie，只返回该 URL 适用的条目。
 * 之前用 `cookies.get({})` 取全域名 Cookie，会把其它站点的会话凭据一起发给附件主机。
 */
async function cookieHeaderForUrl(session, targetUrl, asciiOnly) {
  try {
    const cookies = await session.cookies.get({ url: String(targetUrl || '') });
    return cookies
      .filter((item) => item.value && asciiOnly.test(item.name) && asciiOnly.test(item.value))
      .map((item) => `${item.name}=${item.value}`)
      .join('; ');
  } catch {
    return '';
  }
}

function normalizeHrefs(rawAnchors, pageUrl) {
  const seen = new Set();
  const found = [];
  for (const item of rawAnchors) {
    const href = String(item?.href || '').trim();
    if (!href || !/^https?:\/\//i.test(href)) continue;
    let parsed;
    try {
      parsed = new URL(href);
    } catch {
      continue;
    }
    // 去掉片段，保留查询（下载接口常带 token）
    parsed.hash = '';
    const absolute = parsed.toString();
    if (seen.has(absolute)) continue;
    // 判定是否为文档：看 pathname 扩展名，也看查询串里是否带文件名
    const pathname = parsed.pathname;
    const query = parsed.search || '';
    const text = String(item?.text || '').trim();
    // 三条判定：① URL 带文档扩展名；② 查询串里夹带文件名；③ 链接文字是文件名（平台把下载做成接口）
    const looksLikeDoc =
      DOC_EXTENSION_RE.test(pathname)
      || DOC_EXTENSION_RE.test(decodeURIComponent(query))
      || DOC_EXTENSION_RE.test(text)
      || (/download|attach|file|oss-cn/i.test(absolute) && DOC_EXTENSION_RE.test(text));
    // 排除页面自身链接（与当前页同 URL）
    if (!looksLikeDoc || absolute === pageUrl) continue;
    seen.add(absolute);
    let name = String(item?.text || '').trim();
    if (!name) {
      try {
        name = decodeURIComponent(pathname.split('/').pop() || '') || '公告附件';
      } catch {
        name = '公告附件';
      }
    }
    found.push({ name, url: absolute });
  }
  return found;
}

/**
 * @param {{ pageUrl: string, timeoutMs?: number }} options
 * @returns {Promise<{ attachments: Array<{name:string,url:string}>, message: string, ok: boolean }>}
 */
async function renderAndExtractAttachments({ pageUrl, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const url = String(pageUrl || '').trim();
  if (!/^https?:\/\//i.test(url)) {
    return { ok: false, attachments: [], message: '公告链接不是 http/https，无法渲染' };
  }
  if (rendering) {
    return { ok: false, attachments: [], message: '已有页面正在解析附件，请稍后再试' };
  }
  rendering = true;
  let win = null;
  let loadNote = '';
  try {
    win = new BrowserWindow({
      show: false,
      width: 1280,
      height: 900,
      webPreferences: {
        // 只做内容抽取：禁用 node 集成、禁用图片以加速，脚本保留（附件块依赖 JS 渲染）
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        images: false,
        backgroundThrottling: false,
      },
    });

    win.webContents.setUserAgent(CHROME_UA);
    const loadPromise = win.loadURL(url, { userAgent: CHROME_UA });
    const timeoutPromise = new Promise((_, reject) => {
      setTimeout(() => reject(new Error(`页面加载超时（${Math.round(timeoutMs / 1000)}s）`)), timeoutMs);
    });
    // 很多政府站点有挂住不返回的子资源，loadURL 永远等不到 did-finish-load。
    // 这里做成 best-effort：超时也继续从「已经渲染出来的 DOM」里抽取，而不是直接失败。
    let loadTimedOut = false;
    await Promise.race([loadPromise, timeoutPromise]).catch((error) => {
      loadTimedOut = true;
      loadNote = error?.message || '页面加载未完成';
    });

    // 等待异步接口把附件块填进来
    await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));

    // 抽取所有可点击元素：除 a[href] 外，还包括带 data-* 或 onclick 中夹带 URL 的元素，
    // 因为很多平台把下载做成按钮 / javascript:void(0) + data 属性。
    const collected = await win.webContents.executeJavaScript(
      `(() => {
        const out = [];
        const push = (href, text, extra) => { if (href) out.push({ href: String(href), text: String(text || '').trim(), extra: extra || '' }); };
        const scan = (doc) => {
          doc.querySelectorAll('a[href]').forEach((a) => push(a.href, a.textContent));
          doc.querySelectorAll('[data-url],[data-href],[data-file],[data-download],[onclick]').forEach((el) => {
            const attrs = ['data-url', 'data-href', 'data-file', 'data-download'];
            let href = attrs.map((k) => el.getAttribute(k)).find(Boolean) || '';
            if (!href) {
              const onclick = el.getAttribute('onclick') || '';
              const m = onclick.match(/['"]([^'"]*(?:\.(?:pdf|docx?|xlsx?|wps|zip|rar)|download|attach)[^'"]*)['"]/i);
              if (m) href = m[1];
            }
            if (href) { try { href = new URL(href, location.href).toString(); } catch (e) {} push(href, el.textContent); }
          });
          // 附件常在 iframe 里（同源才可读，跨源会抛错，逐个 try）
          doc.querySelectorAll('iframe').forEach((f) => {
            try { if (f.contentDocument) scan(f.contentDocument); } catch (e) {}
          });
        };
        scan(document);

        return out;
      })()`,
      true,
    );
    const anchors = Array.isArray(collected) ? collected : [];
    const attachments = normalizeHrefs(anchors, url);
    const samples = await win.webContents
      .executeJavaScript(
        `(() => {
          const out = [];
          document.querySelectorAll('a,[onclick]').forEach((el) => {
            const text = (el.textContent || '').trim();
            const href = el.getAttribute('href') || '';
            const onclick = el.getAttribute('onclick') || '';
            if (/附件|attach|download|下载/i.test(text + href + onclick) && text.length < 60) {
              out.push({ text: text.slice(0, 40), href: href.slice(0, 60), onclick: onclick.slice(0, 60) });
            }
          });
          return out.slice(0, 6);
        })()`,
        true,
      )
      .catch(() => []);
    const diagnostics = {
      anchors: anchors.length,
      docLike: attachments.length,
      loadTimedOut,
      loadNote,
      samples: Array.isArray(samples) ? samples : [],
      // 便于排查：页面里出现的附件相关关键字（是否存在「附件」小节）
      hasAttachmentSection: await win.webContents
        .executeJavaScript(`document.body.innerText.includes('附件')`, true)
        .catch(() => null),
    };
    // 复用该窗口的会话：不少平台的下载接口需要同一次会话的 Cookie + Referer，
    // 否则直接返回登录页/HTML。这里把 cookie 串与 referer 一并交给下载层。
    //
    // H-5：不能把默认 session 里「所有域名」的 Cookie 拼成一个头再发给任意附件主机
    // （公告页里可能有第三方外链，等于把其他站点的会话凭据送出去）。
    // 按宿主分别取 Cookie：页面宿主 + 每个附件链接的宿主，逐主机过滤后再交给下载层。
    let cookieHeader = '';
    const cookieByHost = {};
    try {
      // HTTP 头必须是 ByteString：cookie 里混入非 ASCII（中文、埋点数据）会让 fetch 直接抛错。
      // 这类 cookie 对下载接口也无意义，直接剔除。
      const asciiOnly = /^[\x20-\x7E]*$/;
      const pageCookieHeader = await cookieHeaderForUrl(win.webContents.session, url, asciiOnly);
      cookieHeader = pageCookieHeader;
      for (const attachment of attachments) {
        let host = '';
        try { host = new URL(attachment.url).host; } catch { host = ''; }
        if (!host || Object.prototype.hasOwnProperty.call(cookieByHost, host)) continue;
        cookieByHost[host] = await cookieHeaderForUrl(win.webContents.session, attachment.url, asciiOnly);
      }
    } catch {
      cookieHeader = '';
    }

    // 检测「需登录」：有些站点的下载入口是 onclick="checkLogin('id')"，
    // 只有登录后才会真正发起下载。这不是解析失败，要如实告诉用户去登录。
    const loginProbe = await win.webContents
      .executeJavaScript(
        `(() => {
          const onclickHits = Array.from(document.querySelectorAll('[onclick]'))
            .map((el) => el.getAttribute('onclick') || '')
            .filter((s) => /checkLogin|needLogin|\\blogin\\s*\\(/i.test(s));
          const text = document.body ? document.body.innerText : '';
          const hasLoginText = /请(先)?登录|登录后(才|方)|登录才能|未登录/.test(text);
          const hasPasswordInput = Boolean(document.querySelector('input[type="password"]'));
          return { onclickHits: onclickHits.slice(0, 3), hasLoginText, hasPasswordInput };
        })()`,
        true,
      )
      .catch(() => ({ onclickHits: [], hasLoginText: false, hasPasswordInput: false }));

    const loginRequired = attachments.length === 0
      && (Boolean(loginProbe?.hasLoginText)
        || Boolean(loginProbe?.hasPasswordInput)
        || (Array.isArray(loginProbe?.onclickHits) && loginProbe.onclickHits.length > 0));

    return {
      ok: true,
      attachments,
      diagnostics,
      loginRequired,
      loginEvidence: loginRequired ? loginProbe : null,
      cookieHeader,
      cookieByHost,
      referer: url,
      message: attachments.length
        ? `渲染页面后解析到 ${attachments.length} 个附件`
        : (loginRequired
          ? '该公告的附件需要登录后才能下载，请先登录再重试'
          : (diagnostics.hasAttachmentSection
            ? '渲染页面后：页面有「附件」字样，但未找到可下载链接'
            : '渲染页面后：该公告没有附件小节')),
    };
  } catch (error) {
    return { ok: false, attachments: [], message: `渲染公告页失败：${error?.message || error}` };
  } finally {
    try {
      win?.destroy();
    } catch {
      // 窗口已销毁时忽略
    }
    rendering = false;
  }
}

module.exports = { renderAndExtractAttachments, normalizeHrefs };
