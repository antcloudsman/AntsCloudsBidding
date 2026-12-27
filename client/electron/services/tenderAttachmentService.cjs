/**
 * 招标文件附件直链抓取。
 *
 * 背景：监测引擎在抓取详情时会把公告附件归档到本地，并提供
 * `GET /api/projects/{key}/attachments`（`{items:[{id,name,url,status,size,content_type,error}],root}`）
 * 与 `GET /api/attachments/{attachment_id}/download`（原始二进制）。本模块把这层能力
 * 接到产品流程里：给定公告 key，向引擎取附件清单，通过 sidecar 带会话 Cookie 下载到本地，
 * 再交给既有导入链（importTenderDocument）解析。公告页直链下载仅作引擎清单为空时的兜底。
 *
 * 边界（必须明确告知用户，不要假装成功）：
 * - 只处理 **http/https 直链**；需要登录、验证码、短信验证或报名缴费后才能下载的附件，
 *   引擎侧也没有相应凭据，这里会明确标为「需人工下载」；
 * - 不绕过任何反爬或鉴权，不做频率放大；
 * - 单个附件有大小上限，避免误下超大文件。
 */

const fs = require('node:fs');
const path = require('node:path');

/** 可交给解析链的文件类型（与导入链支持范围保持一致）。 */
const IMPORTABLE_EXTENSIONS = new Set(['.pdf', '.docx', '.doc', '.wps', '.txt', '.md', '.xlsx', '.xls']);
/** 明确不是招标文件的附件类型，仍然列出但默认不下载。 */
const IGNORED_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.bmp', '.zip', '.rar', '.7z']);

const MAX_FILE_BYTES = 80 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 60 * 1000;

function extensionOf(url) {
  try {
    const pathname = new URL(url).pathname;
    const ext = path.extname(pathname).toLowerCase();
    if (ext) return ext;
  } catch {
    // 非法 URL 交给调用方按不可下载处理。
  }
  return '';
}

/** 根据扩展名给出可下载性判断与原因，供 UI 直接展示。 */
function classifyAttachment(attachment) {
  const name = String(attachment?.name || '').trim();
  const url = String(attachment?.url || '').trim();
  const engineId = String(attachment?.id || '').trim();
  const engineStatus = engineId ? String(attachment?.status || '').trim() : '';
  const engineError = engineId && attachment?.error ? String(attachment.error) : '';
  // 保留引擎侧元数据（id/status/size/error），供下载与 UI 展示；直链兜底项没有 id。
  const base = {
    name: name || '未命名附件',
    url,
    ...(engineId ? { id: engineId, status: engineStatus, size: Number(attachment?.size || 0) } : {}),
    ...(engineError ? { engineError } : {}),
  };
  if (!engineId && !/^https?:\/\//i.test(url)) {
    return { ...base, kind: 'unsupported', reason: '不是 http/https 直链，需人工打开原文查看' };
  }
  // 引擎归档项可能只有相对 URL 或没有扩展名 URL，此时从文件名推断扩展名。
  const ext = extensionOf(url) || path.extname(name).toLowerCase();
  /**
   * 引擎归档项只有 status === 'done' 才可下载/解析：
   * 未完成（pending/running/空状态等）记为 pending，失败记为 failed，均不可 importable，
   * 避免 UI 默认勾选后在逐个下载时收到 409。保留引擎原始 status 与 error 供排查。
   */
  if (engineId && engineStatus !== 'done') {
    if (engineStatus === 'failed') {
      return {
        ...base,
        kind: 'failed',
        extension: ext,
        reason: engineError ? `引擎归档失败：${engineError}` : '引擎归档失败，暂不能下载',
      };
    }
    return {
      ...base,
      kind: 'pending',
      extension: ext,
      reason: engineError
        ? `引擎尚未归档完成：${engineError}`
        : `引擎尚未归档完成（status=${engineStatus || '未知'}），暂不能下载`,
    };
  }
  if (IMPORTABLE_EXTENSIONS.has(ext)) {
    return { ...base, kind: 'importable', extension: ext };
  }
  if (IGNORED_EXTENSIONS.has(ext)) {
    return { ...base, kind: 'ignored', extension: ext, reason: '压缩包或图片，不是可直接解析的招标文件' };
  }
  // 无扩展名或未知扩展名：常见于「.jhtml?download=xxx」这类接口，仍尝试下载，由解析器判断。
  return { ...base, kind: 'unknown', extension: ext };
}

/** 是否可交给下载/解析链：仅引擎已归档完成（无 engine id 的直链兜底项不受 status 约束）。 */
function isAttachmentDownloadable(attachment) {
  if (!attachment) return false;
  if (attachment.kind !== 'importable' && attachment.kind !== 'unknown') return false;
  if (attachment.id && String(attachment.status || '').trim() !== 'done') return false;
  return true;
}

/**
 * 从引擎读取公告附件清单（引擎侧已归档，这里不重复抓 HTML）。
 * 引擎返回非 2xx（401/403/404/429/5xx）时 request 会抛错，调用方必须把错误暴露给用户，
 * 不能静默当成「无附件」；只有成功且清单为空时，调用方才应回退到公告页 HTML 发现。
 */
async function fetchAttachmentList({ sidecar, noticeKey }) {
  const key = String(noticeKey || '').trim();
  if (!key) throw new Error('缺少公告标识');
  if (!sidecar?.request) throw new Error('监测引擎未就绪，无法读取附件清单');
  const response = await sidecar.request('GET', `/api/projects/${encodeURIComponent(key)}/attachments`);
  if (!response || !Array.isArray(response.items)) {
    throw new Error('监测引擎返回的附件清单格式异常');
  }
  return response.items.map(classifyAttachment);
}

function safeFileName(name, fallbackExt) {
  const cleaned = String(name || '')
    .replace(/[\\/:*?"<>|\r\n\t]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 120);
  const base = cleaned || 'attachment';
  return base.toLowerCase().endsWith(fallbackExt) ? base : `${base}${fallbackExt}`;
}

/** 下载单个附件到指定目录，返回本地路径。 */
/**
 * 流式读取响应体，累计超过上限立即中止（S6-02）。
 * 优先用 ReadableStream reader；环境不支持时回退 arrayBuffer（仍做最终长度校验）。
 */
async function readBodyWithLimit(response, limitBytes) {
  const body = response.body;
  if (body && typeof body.getReader === 'function') {
    const reader = body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = Buffer.from(value);
        total += chunk.length;
        if (total > limitBytes) {
          try { await reader.cancel(); } catch { /* ignore */ }
          throw new Error(`附件过大（超过 ${(limitBytes / 1024 / 1024).toFixed(0)}MB），已中止下载`);
        }
        chunks.push(chunk);
      }
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
    return Buffer.concat(chunks, total);
  }
  const fallback = Buffer.from(await response.arrayBuffer());
  if (fallback.length > limitBytes) {
    throw new Error(`附件过大（${(fallback.length / 1024 / 1024).toFixed(1)}MB），超过上限`);
  }
  return fallback;
}

async function downloadOne({ attachment, targetDir, fetchImpl, cookieHeader = '', referer = '' }) {
  // 头值全部净化成 ASCII（ByteString 要求），否则含中文的 URL/cookie 会让请求直接失败。
  const asciiOnly = /^[\x20-\x7E]*$/;
  const safeCookie = cookieHeader && asciiOnly.test(cookieHeader) ? cookieHeader : '';
  const safeReferer = referer ? (asciiOnly.test(referer) ? referer : encodeURI(referer)) : '';

  if (!attachment || ['unsupported', 'ignored', 'pending', 'failed'].includes(attachment.kind)
    || (attachment.id && String(attachment.status || '').trim() !== 'done')) {
    throw new Error(attachment?.reason || '该附件不支持自动下载');
  }
  const response = await fetchImpl(attachment.url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    headers: {
      // 部分平台会按 UA 拒绝默认客户端；这里用普通浏览器 UA，频率仍是单次。
      'user-agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
      accept: '*/*',
      // 下载接口常要同一次会话的 Cookie + Referer，否则返回登录页 HTML。
      // HTTP 头必须是 ByteString：公告 URL 常带中文，必须百分号编码否则 fetch 直接抛错。
      ...(safeCookie ? { cookie: safeCookie } : {}),
      ...(safeReferer ? { referer: safeReferer } : {}),
    },
  });
  if (!response.ok) {
    throw new Error(`下载失败：HTTP ${response.status}（可能需要登录或报名后才能下载）`);
  }
  const contentLength = Number(response.headers.get('content-length') || 0);
  if (contentLength > MAX_FILE_BYTES) {
    throw new Error(`附件过大（${(contentLength / 1024 / 1024).toFixed(1)}MB），超过上限`);
  }

  /**
   * S6-02：不能先整包读进内存再判上限。
   * 响应缺 content-length（chunked）或服务端给出偏小/伪造值时，
   * `arrayBuffer()` 会先把整个响应读完——单个超大文件即可打爆主进程内存。
   * 改为流式累加，超过上限立即 cancel 并抛错。
   */
  const buffer = await readBodyWithLimit(response, MAX_FILE_BYTES);
  if (!buffer.length) throw new Error('下载到的文件为空');

  // 内容嗅探：有些平台对任意路径都返回 HTML 登录页，需要识别出来而不是当成招标文件。
  const head = buffer.subarray(0, 200).toString('utf-8').toLowerCase();
  if (head.includes('<html') || head.includes('<!doctype html')) {
    throw new Error('下载到的是 HTML 页面（可能需要登录或该直链已失效）');
  }

  fs.mkdirSync(targetDir, { recursive: true });
  const ext = attachment.extension || extensionOf(attachment.url) || '.bin';
  const file = path.join(targetDir, safeFileName(attachment.name, ext));
  fs.writeFileSync(file, buffer);
  return { path: file, bytes: buffer.length };
}

/** 通过引擎归档接口下载单个附件（带 Main 侧会话 Cookie）并写入 targetDir。 */
async function downloadFromEngine({ attachment, targetDir, sidecar }) {
  if (!attachment?.id) throw new Error('缺少附件标识');
  // 即使绕过批量入口直接调用，也绝不向引擎请求尚未归档完成（pending/failed）的附件（会得到 409）。
  if (String(attachment.status || '').trim() !== 'done') {
    throw new Error(attachment.reason || '引擎尚未归档完成，暂不能下载');
  }
  const downloaded = await sidecar.downloadAttachment(attachment.id, { maxBytes: MAX_FILE_BYTES });
  const buffer = Buffer.from(downloaded.buffer || []);
  if (!buffer.length) throw new Error('下载到的文件为空');
  fs.mkdirSync(targetDir, { recursive: true });
  const ext = attachment.extension || extensionOf(attachment.url) || path.extname(String(attachment.name || '')).toLowerCase() || '.bin';
  const file = path.join(targetDir, safeFileName(attachment.name, ext));
  fs.writeFileSync(file, buffer);
  return { path: file, bytes: buffer.length };
}

/**
 * 批量下载：逐个尝试，单个失败不影响其余，返回成功/失败清单。
 * 不并发（避免对同一站点造成压力）。
 */
async function downloadAttachments({ attachments = [], targetDir, fetchImpl = globalThis.fetch, onProgress, cookieHeader = '', cookieByHost = {}, referer = '', sidecar = null }) {
  const results = [];
  for (let index = 0; index < attachments.length; index += 1) {
    // 服务端重新分类：不信任渲染进程传来的 kind/extension（避免把压缩包伪装成可解析文件）。
    const attachment = classifyAttachment(attachments[index]);
    // 引擎未归档完成（pending）或归档失败（failed）的项直接跳过，不再逐个请求引擎拿 409。
    if (!isAttachmentDownloadable(attachment)) {
      results.push({ ...attachment, success: false, reason: attachment.reason || '该附件暂不能自动下载' });
      continue;
    }
    onProgress?.({ index, total: attachments.length, name: attachment.name });
    try {
      // 引擎归档项优先走 `/api/attachments/{id}/download`：不依赖公告站点的 Cookie/直链，也不经过 Renderer。
      if (attachment.id && sidecar?.downloadAttachment) {
        const downloaded = await downloadFromEngine({ attachment, targetDir, sidecar });
        results.push({ ...attachment, success: true, path: downloaded.path, bytes: downloaded.bytes, source: 'engine' });
        continue;
      }
      /**
       * H-5：优先用「该附件宿主」的 Cookie。没有对应宿主条目时不再回退到页面 Cookie，
       * 否则页面里的第三方外链附件仍会收到公告站点的会话凭据。
       */
      let hostCookie = '';
      try {
        const host = new URL(attachment.url).host;
        hostCookie = Object.prototype.hasOwnProperty.call(cookieByHost, host) ? String(cookieByHost[host] || '') : '';
      } catch {
        hostCookie = '';
      }
      const downloaded = await downloadOne({ attachment, targetDir, fetchImpl, cookieHeader: hostCookie, referer });
      results.push({ ...attachment, success: true, path: downloaded.path, bytes: downloaded.bytes, source: 'direct' });
    } catch (error) {
      results.push({ ...attachment, success: false, reason: error?.message || String(error) });
    }
  }
  return results;
}

/** 文档类附件链接（相对/绝对都可），大小写不敏感。 */
const DOC_LINK_RE = /href\s*=\s*["']([^"']+?\.(?:docx?|pdf|xlsx?|wps|zip|rar|txt))(?:\?[^"']*)?["']/gi;

/**
 * 从公告页面自行解析附件链接（仅在引擎清单成功返回且为空时的兜底）。
 *
 * 说明：部分公告尚未被引擎抓取正文/附件（清单为空），或引擎不可用；此函数直接读公告页 href。
 * 引擎接口报错（403/404/429 等）时不应调用本函数来掩盖错误。
 */
async function discoverAttachmentsFromPage({ pageUrl, fetchImpl = globalThis.fetch }) {
  const url = String(pageUrl || '').trim();
  if (!/^https?:\/\//i.test(url)) {
    return { attachments: [], message: '公告链接不是 http/https，无法解析附件' };
  }
  let html = '';
  try {
    const response = await fetchImpl(url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      headers: {
        'user-agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
      },
    });
    if (!response.ok) {
      return { attachments: [], message: `打开公告页失败：HTTP ${response.status}` };
    }
    html = await response.text();
  } catch (error) {
    return { attachments: [], message: `打开公告页失败：${error?.message || error}` };
  }

  const seen = new Set();
  const found = [];
  let match;
  DOC_LINK_RE.lastIndex = 0;
  while ((match = DOC_LINK_RE.exec(html)) !== null) {
    const raw = match[1].replace(/&amp;/g, '&').trim();
    if (!raw || raw.startsWith('javascript:') || raw === '#') continue;
    let absolute;
    try {
      absolute = new URL(raw, url).toString();
    } catch {
      continue;
    }
    if (!/^https?:\/\//i.test(absolute) || seen.has(absolute)) continue;
    seen.add(absolute);
    // 从 URL 末段推出可读文件名（部分站点没有独立文件名）
    let name = '';
    try {
      name = decodeURIComponent(new URL(absolute).pathname.split('/').pop() || '');
    } catch {
      name = '';
    }
    found.push(classifyAttachment({ name: name || '公告附件', url: absolute }));
  }

  return {
    attachments: found,
    message: found.length ? `从公告页解析到 ${found.length} 个附件` : '公告页未发现可下载的附件链接',
  };
}
module.exports = {
  classifyAttachment,
  isAttachmentDownloadable,
  discoverAttachmentsFromPage,
  fetchAttachmentList,
  downloadAttachments,
  // 供验证脚本直接测试单文件路径（流式限长在 downloadOne 内）
  downloadOne,
  downloadFromEngine,
  IMPORTABLE_EXTENSIONS,
  MAX_FILE_BYTES,
};
