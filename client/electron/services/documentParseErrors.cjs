const path = require('node:path');

const LIBREOFFICE_DOWNLOAD_URL = 'https://zh-tw.libreoffice.org/download/';
const LIBREOFFICE_REQUIRED_MESSAGE = `.doc和.wps识别，需要安装 LibreOffice、WPS Office 或 Microsoft Word 任意一种本地转换组件（LibreOffice 下载：${LIBREOFFICE_DOWNLOAD_URL}），或者手动将文件转换为.docx格式再上传`;

function isLegacyOfficeFile(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return ext === '.doc' || ext === '.wps';
}

function isLibreOfficeMissingError(error) {
  return error?.code === 'office_backend_missing';
}

function createLibreOfficeMissingError(error, filePath) {
  const next = new Error(LIBREOFFICE_REQUIRED_MESSAGE);
  next.name = error?.name || 'DocumentParseError';
  next.code = 'office_backend_missing';
  next.details = {
    ...(error?.details || {}),
    filePath,
    downloadUrl: LIBREOFFICE_DOWNLOAD_URL,
  };
  if (error?.stack) {
    next.stack = error.stack;
  }
  return next;
}

function normalizeDocumentParseError(error, filePath) {
  if (isLegacyOfficeFile(filePath) && isLibreOfficeMissingError(error)) {
    return createLibreOfficeMissingError(error, filePath);
  }
  return error;
}

function formatDocumentParseError(error, filePath) {
  const normalized = normalizeDocumentParseError(error, filePath);
  return normalized instanceof Error ? normalized.message : String(normalized || '未知错误');
}

/**
 * 第二轮：把解析/转换错误归类，给用户可执行的下一步（而不是转储底层报错）。
 * 返回：office_missing / encrypted / office_timeout / office_conversion_failed / other
 */
function classifyDocumentParseError(error, filePath) {
  const normalized = normalizeDocumentParseError(error, filePath);
  const raw = normalized instanceof Error ? normalized.message : String(normalized || '');
  const code = normalized?.code || '';
  if (isLibreOfficeMissingError(normalized)) {
    return { code: 'office_missing', message: raw || LIBREOFFICE_REQUIRED_MESSAGE, canRetryAfterAction: true };
  }
  if (/password|encrypted|加密|密码/i.test(raw)) {
    return {
      code: 'encrypted',
      message: '文档已加密：请先解除密码保护，或用 Word/WPS 另存为 .docx 后重新上传',
      canRetryAfterAction: true,
    };
  }
  if (code === 'office_conversion_timeout' || /timed?\s*out|timeout|超时/i.test(raw)) {
    return {
      code: 'office_timeout',
      message: '本地 Office 转换超时：请关闭正在运行的 Word/WPS 后重试，或手动另存为 .docx 后上传',
      canRetryAfterAction: true,
    };
  }
  if (code === 'office_conversion_failed') {
    const isWps = path.extname(String(filePath || '')).toLowerCase() === '.wps';
    return {
      code: 'office_conversion_failed',
      message: `${raw || '本地 Office 转换失败'}${
        isWps ? '（.wps 建议用 WPS Office 打开后另存为 .docx 再上传）' : ''
      }`,
      canRetryAfterAction: true,
    };
  }
  return { code: 'other', message: raw, canRetryAfterAction: false };
}

module.exports = {
  LIBREOFFICE_DOWNLOAD_URL,
  LIBREOFFICE_REQUIRED_MESSAGE,
  formatDocumentParseError,
  isLegacyOfficeFile,
  isLibreOfficeMissingError,
  normalizeDocumentParseError,
  classifyDocumentParseError,
};
