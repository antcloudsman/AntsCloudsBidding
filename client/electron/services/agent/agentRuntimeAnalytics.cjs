// 【整合差异】匿名统计整体停用；常量保留仅为说明，不再使用。
const ANALYTICS_ENDPOINT = '';
const ANALYTICS_PROJECT_NAME = 'antsclouds-bidding';
const PI_RUNTIME_ID = 'pi';

function normalizeEndpointHost(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  const candidates = text.includes('://') ? [text] : [`https://${text}`];
  for (const candidate of candidates) {
    try {
      return new URL(candidate).hostname.toLowerCase();
    } catch {}
  }
  return text.replace(/^https?:\/\//i, '').split('/')[0].toLowerCase();
}

// 上报最终 Agent 执行状态，不包含任务内容、路径或错误详情。
function trackAgentRuntime(app, configStore, status, meta = {}) {
  // 【整合差异】不再向任何上游服务上报 Agent 运行状态与模型信息（整体停用匿名统计）。
  void app;
  void configStore;
  void status;
  void meta;
  return;
}

module.exports = {
  trackAgentRuntime,
};
