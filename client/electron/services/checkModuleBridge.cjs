const crypto = require('node:crypto');

/**
 * 检查模块 → 门禁报告 的桥接（P3.1）。
 *
 * 背景：暗标合规、废标项、查重三个检查模块各自独立运行、各自有结果表。
 * P3 只落了门禁与报告模型，结果需要人工录入——实际使用中会退化成"随手点通过"。
 * 本模块把三套真实结果映射成 `bid_check_run` / `bid_check_issue`，让门禁依据真实检查。
 *
 * 设计原则：
 * - **只读**：不修改三个模块的任何数据；
 * - **宽松降级**：某个模块没跑过/结构变了，只跳过并如实报告，不影响其他模块；
 * - **可重复**：同状态同计数时不重复写入，避免刷出一堆无差别记录。
 */

const MODULE_LABELS = {
  blind: '暗标合规',
  rejection: '废标项',
  duplicate: '查重',
};

/** 问题内容摘要：用于"计数相同但内容不同"的去重判定（L-4）。 */
function issuesDigest(issues = []) {
  const canonical = (issues || [])
    .map((item) => `${String(item?.severity || 'medium')}|${String(item?.title || '').trim()}`)
    .sort()
    .join('\n');
  return crypto.createHash('sha1').update(canonical).digest('hex').slice(0, 16);
}

function truncate(text, limit = 120) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  return value.length > limit ? `${value.slice(0, limit)}…` : value;
}

function normalizeSeverity(value) {
  const text = String(value || '').toLowerCase();
  if (text === 'high' || text === 'blocking' || text === 'risk') return 'high';
  if (text === 'low' || text === 'info') return 'low';
  return 'medium';
}

/** 暗标：issues 来自 buildIssueList（severity/message/count/occurrences）。 */
function collectBlind(blindCheckStore) {
  // 方法名是 loadBlindCheck（不是 loadState）
  const state = blindCheckStore?.loadBlindCheck?.();
  if (!state) return { skipped: true, reason: '暗标检查未初始化' };
  const resultStatus = state.result?.status || 'idle';
  if (resultStatus === 'idle') return { skipped: true, reason: '尚未运行暗标检查' };
  if (resultStatus === 'running') return { skipped: true, reason: '暗标检查正在运行' };
  /**
   * S3-01：AI 复核还在跑时，程序检查结果已经 success，但派生的问题清单刻意返回空
   * （loadBlindCheck 在 review.status === 'running' 时 issues: []）。
   * 此刻同步会把"0 问题通过"写进门禁；复核结束后再同步才会写真实问题，错误的通过记录已留在审计里。
   */
  if (state.review?.status === 'running') {
    return { skipped: true, reason: 'AI 复核正在运行，完成后会自动同步' };
  }
  const issues = (state.issues || []).map((issue) => {
    const first = (issue.occurrences || [])[0] || {};
    const where = String(first.where || '').trim();
    const text = truncate(first.text, 60);
    return {
      severity: normalizeSeverity(issue.severity),
      title: truncate(`${issue.message || issue.category || '暗标问题'}${issue.count ? ` ×${issue.count}` : ''}`),
      detail: [where ? `位置：${where}` : '', text ? `内容：${text}` : '', issue.uncertain ? '需人工确认' : '']
        .filter(Boolean)
        .join('；'),
    };
  });
  return {
    skipped: false,
    failed: resultStatus === 'error',
    status: resultStatus === 'error' ? 'failed' : undefined,
    issues,
    note: `自动同步自暗标检查（${issues.length} 项）`,
  };
}

/** 废标项：findings 来自 rejectionCheckResult。附带错别字/逻辑两类（非必查）。 */
function collectRejection(rejectionCheckStore) {
  const state = rejectionCheckStore?.loadRejectionCheck?.();
  if (!state) return { skipped: true, reason: '废标项检查未初始化' };
  const result = state.rejectionCheckResult || {};
  if (!result.status || result.status === 'idle') return { skipped: true, reason: '尚未运行废标项检查' };
  if (result.status === 'running') return { skipped: true, reason: '废标项检查正在运行' };
  /**
   * S3-02：结果里的 inputSignature 是"检查开始时的输入"。用户之后改了投标文件、
   * 重新解析了无效与废标项、或改了自定义检查项，结果就已经过期（导出侧也是这么判的）。
   * 桥接同步若不校验，会把过期结果写成当前项目最新一次门禁记录。
   */
  const bidDocuments = Array.isArray(state.bidDocuments) ? state.bidDocuments : [];
  const createDocumentSignature = rejectionCheckStore?.createDocumentSignature;
  const createInputSignature = rejectionCheckStore?.createRejectionCheckInputSignature;
  const expectedBidSignature = typeof createDocumentSignature === 'function'
    ? bidDocuments.map((document) => createDocumentSignature(document)).filter(Boolean).join('\n---yibiao-rejection-bid-document---\n')
    : '';
  const expectedRejectionSignature = typeof createInputSignature === 'function'
    ? createInputSignature(bidDocuments, String(state.invalidBidAndRejectionItems?.content || ''), state.customCheckItems)
    : '';
  if (expectedRejectionSignature && result.inputSignature && result.inputSignature !== expectedRejectionSignature) {
    return { skipped: true, reason: '检查结果已过期（投标文件或解析内容已变更），请重新检查' };
  }
  const issues = (result.findings || []).map((item) => ({
    severity: normalizeSeverity(item.severity),
    title: truncate(item.title || item.summary || '废标风险'),
    detail: [truncate(item.requirement, 60), truncate(item.riskReason || item.bidEvidence, 80)]
      .filter(Boolean)
      .join('；'),
  }));
  return {
    skipped: false,
    failed: result.status === 'error',
    issues,
    note: `自动同步自废标项检查（${issues.length} 项）`,
    extra: {
      typo: collectSimpleResult(state.typoCheckResult, '错别字', expectedBidSignature),
      logic: collectSimpleResult(state.logicCheckResult, '逻辑谬误', expectedBidSignature),
    },
  };
}

/** 错别字/逻辑：结构同样是 {status, findings}。 */
function collectSimpleResult(result, label, expectedSignature = '') {
  if (!result || !result.status || result.status === 'idle' || result.status === 'running') return null;
  // S3-02：输入签名不一致视为过期，不进入门禁记录（这两类不是必查项）。
  if (expectedSignature && result.inputSignature && result.inputSignature !== expectedSignature) return null;
  const issues = (result.findings || []).map((item) => ({
    severity: normalizeSeverity(item.severity),
    title: truncate(item.title || item.summary || label),
    detail: truncate(item.summary || item.suggestion, 100),
  }));
  return { failed: result.status === 'error', issues, note: `自动同步自${label}检查（${issues.length} 项）` };
}

/**
 * 查重：各分区（metadata/outline/content/image）各自有状态，
 * 风险对来自 outline 的 pairwiseSimilarities，正文重复来自 content 的 duplicateSentences。
 */
function collectDuplicate(duplicateCheckStore) {
  const state = duplicateCheckStore?.loadDuplicateCheck?.();
  if (!state) return { skipped: true, reason: '查重未初始化' };
  const sections = ['metadataAnalysis', 'outlineAnalysis', 'contentAnalysis', 'imageAnalysis']
    .map((field) => state[field])
    .filter(Boolean);
  if (!sections.length) return { skipped: true, reason: '尚未运行查重' };
  if (sections.some((item) => item.status === 'running')) return { skipped: true, reason: '查重正在运行' };
  /**
   * S3-02（查重侧）：各分区记录了自己的 signature（分析开始时的文件指纹）。
   * 分析期间换过文件时，分区可能残留旧签名；不校验就会把旧结果写成最新门禁记录。
   */
  const expectedSignature = duplicateCheckStore?.createSignature
    ? duplicateCheckStore.createSignature({
      tenderFiles: state.tenderFiles,
      bidFiles: state.bidFiles,
    })
    : '';
  if (expectedSignature) {
    const stale = sections.find((item) => item.signature && item.signature !== expectedSignature);
    if (stale) return { skipped: true, reason: '查重结果已过期（文件已变更），请重新查重' };
  }

  const issues = [];
  for (const item of state.outlineAnalysis?.pairwiseSimilarities || []) {
    const risk = String(item.risk || 'none').toLowerCase();
    if (risk === 'none' || risk === 'low') continue;
    const score = Number(item.score || 0);
    issues.push({
      severity: normalizeSeverity(risk),
      title: truncate(`查重相似：${item.file_a_name || item.file_a_id || 'A'} ↔ ${item.file_b_name || item.file_b_id || 'B'}`),
      detail: `综合相似度 ${(score <= 1 ? score * 100 : score).toFixed(1)}%`,
    });
  }
  const content = state.contentAnalysis;
  if (content) {
    const duplicates = (content.duplicateSentences || []).length;
    const tenderMatched = Number(content.tenderMatchedSentenceCount || 0);
    if (tenderMatched > 0) {
      issues.push({
        severity: 'high',
        title: `有 ${tenderMatched} 句与招标文件重复`,
        detail: '与招标原文重复是最典型的废标/暗标风险，必须改写。',
      });
    } else if (duplicates > 0) {
      issues.push({
        severity: 'medium',
        title: `投标文件内部重复 ${duplicates} 句`,
        detail: '内部重复一般不影响废标，但影响评审观感。',
      });
    }
  }
  return {
    skipped: false,
    failed: sections.some((item) => item.status === 'error'),
    issues,
    note: `自动同步自查重（${issues.length} 项风险）`,
  };
}

function createCheckModuleBridge({ bidProjectStore, blindCheckStore, rejectionCheckStore, duplicateCheckStore }) {
  /** 与最近一次自动记录一致时跳过，避免每次同步都多出一条相同记录。 */
  function isDuplicate(projectId, type, payload) {
    const project = bidProjectStore.get(projectId);
    const currentVersionId = String(project?.tenderVersionId || '');
    const runs = bidProjectStore.listCheckRuns(projectId)
      // 只在"当前招标版本"内去重：换版后必须允许重新写入一条新记录
      .filter((run) => run.checkType === type && String(run.tenderVersionId || '') === currentVersionId);
    if (!runs.length) return false;
    const latest = runs[0];
    const status = payload.failed ? 'failed' : payload.issues.length ? 'issues' : 'pass';
    const high = payload.issues.filter((item) => item.severity === 'high').length;
    const medium = payload.issues.filter((item) => item.severity === 'medium').length;
    const low = payload.issues.filter((item) => item.severity === 'low').length;
    /**
     * 只比计数会吞掉"计数相同但内容不同"的新结果（复审 L-4）。
     * 记录时把问题标题摘要写进 summary.issuesDigest，这里一并比对。
     */
    const digest = issuesDigest(payload.issues);
    return latest.status === status
      && latest.issueHigh === high
      && latest.issueMedium === medium
      && latest.issueLow === low
      && String(latest.summary?.issuesDigest || '') === digest;
  }

  function apply(projectId, type, payload) {
    if (!payload || payload.skipped) {
      return { type, label: MODULE_LABELS[type], synced: false, reason: payload?.reason || '无可用结果' };
    }
    if (isDuplicate(projectId, type, payload)) {
      return { type, label: MODULE_LABELS[type], synced: false, reason: '与最近一次结果一致，已跳过' };
    }
    bidProjectStore.recordCheckRun(projectId, {
      checkType: type,
      failed: payload.failed,
      issues: payload.issues,
      note: payload.note,
      summary: { ...(payload.summary || {}), issuesDigest: issuesDigest(payload.issues) },
    });
    return {
      type,
      label: MODULE_LABELS[type],
      synced: true,
      issueCount: payload.issues.length,
      high: payload.issues.filter((item) => item.severity === 'high').length,
    };
  }

  /**
   * 同步三个模块。每个模块独立 try/catch：
   * 一个模块结构变化不应让整个同步失败。
   */
  function syncFromModules(projectId) {
    const project = bidProjectStore.get(projectId);
    if (!project) throw new Error('项目不存在');
    const results = [];
    const run = (type, collect) => {
      try {
        results.push(apply(projectId, type, collect()));
      } catch (error) {
        results.push({ type, label: MODULE_LABELS[type], synced: false, reason: `读取失败：${error?.message || error}` });
      }
    };
    run('blind', () => collectBlind(blindCheckStore));
    run('rejection', () => collectRejection(rejectionCheckStore));
    run('duplicate', () => collectDuplicate(duplicateCheckStore));
    return { results, gate: bidProjectStore.checkGate(projectId) };
  }

  /** 只做映射不写库，供"预览"或排查使用。 */
  function peek(projectId) {
    return {
      blind: collectBlind(blindCheckStore),
      rejection: collectRejection(rejectionCheckStore),
      duplicate: collectDuplicate(duplicateCheckStore),
      gate: bidProjectStore.checkGate(projectId),
    };
  }

  return { syncFromModules, peek };
}

module.exports = { createCheckModuleBridge, collectBlind, collectRejection, collectDuplicate };
