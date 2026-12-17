/**
 * 变更公告影响分析（tender impact analysis）。
 *
 * 场景：用户重新上传了招标文件（澄清/更正/变更后的版本）。已生成的解析、目录与正文可能
 * 部分失效，需要快速告诉用户「哪些条款变了、哪些章节要重做」。
 *
 * 做法（纯规则，不调模型，结果可解释）：
 * 1. 取最近两个版本的招标正文快照（`bid_project_tender_version.markdown_path`）；
 * 2. 行级 diff，得到新增/删除行；
 * 3. 用条款关键词给变更行分类（资格、评分、废标、工期、保证金、截止时间等）；
 * 4. 若调用方传入当前目录节点标题，则把变更行与标题做匹配，指出建议重做的章节。
 *
 * 不做的事：不判断"能否投标"、不给法律结论；只做定位与提示。
 */

const fs = require('node:fs');

/** 条款风险类别：命中即提示用户重点核对。 */
const RISK_RULES = [
  { id: 'qualification', label: '资格/资质条件', pattern: /资格|资质|证书|等级|注册资金|营业执照|业绩/ },
  { id: 'scoring', label: '评标办法/评分', pattern: /评标|评分|分值|权重|得分|评审因素|综合评分/ },
  { id: 'rejection', label: '废标/无效投标', pattern: /废标|无效投标|否决|不予受理|实质性响应|★|▲/ },
  { id: 'deadline', label: '时间节点', pattern: /截止|开标|递交|报名|答疑|澄清|截止时间|时间变更/ },
  { id: 'deposit', label: '保证金/费用', pattern: /保证金|投标保证金|履约保证金|保函|工本费/ },
  { id: 'scope', label: '采购需求/范围', pattern: /采购需求|技术参数|规格|数量|工期|服务期|交付|验收/ },
  { id: 'format', label: '文件格式/装订', pattern: /装订|正本|副本|密封|份数|格式|签字|盖章|暗标/ },
];

/** 把文本切成规范化的行，忽略空行与纯空白差异。 */
function toLines(text) {
  return String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * 行级 diff（S6-09 修正）：
 * 之前用「集合」语义判增删：行序调整、删掉重复行都会被判成“两版完全一致”。
 * 现改为：
 * 1) 计重比对——按出现次数消费，多出来的旧行才算删除、多出来的新行才算新增（删重复行会被识别）；
 * 2) 严格序列比较判定 identical——行序变化即使增删为 0 也不相同，并给出 reordered 标记。
 */
function diffLines(previousLines, nextLines) {
  const previousCounts = new Map();
  for (const line of previousLines) previousCounts.set(line, (previousCounts.get(line) || 0) + 1);
  const remainingNext = new Map();
  for (const line of nextLines) remainingNext.set(line, (remainingNext.get(line) || 0) + 1);

  const removed = [];
  for (const line of previousLines) {
    const remain = remainingNext.get(line) || 0;
    if (remain > 0) remainingNext.set(line, remain - 1);
    else removed.push(line);
  }
  const remainingPrevious = new Map(previousCounts);
  const added = [];
  for (const line of nextLines) {
    const remain = remainingPrevious.get(line) || 0;
    if (remain > 0) remainingPrevious.set(line, remain - 1);
    else added.push(line);
  }
  const identical = previousLines.length === nextLines.length
    && previousLines.every((line, index) => line === nextLines[index]);
  return { removed, added, identical };
}

function classify(lines) {
  const hits = [];
  for (const rule of RISK_RULES) {
    const matched = lines.filter((line) => rule.pattern.test(line));
    if (matched.length) {
      hits.push({ id: rule.id, label: rule.label, count: matched.length, samples: matched.slice(0, 3) });
    }
  }
  return hits;
}

/**
 * 找出受影响的目录节点：变更行里包含章节标题（去空格后包含匹配）。
 * 标题普遍较短，这里要求归一化后 >= 4 个字符再参与匹配，避免误命中。
 */
function matchOutlineNodes(changedLines, outlineNodes) {
  const normalizedChanged = changedLines.map((line) => line.replace(/\s+/g, ''));
  const affected = [];
  for (const node of outlineNodes) {
    // 兼容两种入参：字符串标题，或 { nodeId, title } 对象
    const value = typeof node === 'string' ? node : String(node?.title || '');
    const nodeId = typeof node === 'string' ? '' : String(node?.nodeId || node?.id || '');
    const normalized = value.trim().replace(/\s+/g, '');
    if (normalized.length < 4) continue;
    const hitCount = normalizedChanged.filter((line) => line.includes(normalized)).length;
    if (hitCount) affected.push({ nodeId, title: value.trim(), hitCount });
  }
  return affected;
}

function readSnapshot(version) {
  const file = String(version?.markdownPath || '');
  if (!file) return null;
  try {
    return fs.readFileSync(file, 'utf-8');
  } catch {
    return null;
  }
}

/**
 * @param {{ versions: Array<object>, outlineTitles?: string[] }} input
 *        versions 按时间倒序（最新在前），至少两条才能比对
 */
function analyzeTenderImpact({ versions = [], outlineTitles = [] } = {}) {
  if (!Array.isArray(versions) || versions.length < 2) {
    return {
      ready: false,
      reason: 'no-baseline',
      message: '只有一次招标文件上传记录，无法比对。重新上传新版本后才能分析变更影响。',
      versionCount: Array.isArray(versions) ? versions.length : 0,
    };
  }

  const latest = versions[0];
  const previous = versions[1];
  const latestText = readSnapshot(latest);
  const previousText = readSnapshot(previous);
  if (latestText === null || previousText === null) {
    return {
      ready: false,
      reason: 'snapshot-missing',
      message: '历史版本的招标正文快照缺失（旧版本可能是在启用快照前上传的），无法精确比对，建议重新上传当前版本建立基线。',
      versionCount: versions.length,
    };
  }

  const previousLines = toLines(previousText);
  const nextLines = toLines(latestText);
  const { removed, added, identical: sequenceIdentical } = diffLines(previousLines, nextLines);
  const reordered = !sequenceIdentical && removed.length === 0 && added.length === 0;
  const changedLines = [...removed, ...added];
  // 纯行序调整时所有行的相对位置都变了，按新版全部行做风险归类与章节匹配。
  const riskSourceLines = reordered ? nextLines : changedLines;
  const risks = classify(riskSourceLines);
  const affectedOutline = matchOutlineNodes(riskSourceLines, outlineTitles);

  const identical = sequenceIdentical;
  const needsRework = !identical;

  const summaryParts = [];
  summaryParts.push(reordered
    ? '较上一版：内容行序有调整（相同内容、顺序不同）'
    : `较上一版：新增 ${added.length} 行、删除 ${removed.length} 行`);
  if (risks.length) summaryParts.push(`涉及 ${risks.map((item) => item.label).join('、')}`);
  if (affectedOutline.length) summaryParts.push(`建议复核 ${affectedOutline.length} 个章节`);

  return {
    ready: true,
    identical,
    reordered,
    needsRework,
    versionCount: versions.length,
    latest: {
      versionId: latest.versionId,
      fileName: latest.fileName,
      createdAt: latest.createdAt,
      markdownChars: latest.markdownChars,
    },
    previous: {
      versionId: previous.versionId,
      fileName: previous.fileName,
      createdAt: previous.createdAt,
      markdownChars: previous.markdownChars,
    },
    addedCount: added.length,
    removedCount: removed.length,
    addedSamples: added.slice(0, 10),
    removedSamples: removed.slice(0, 10),
    risks,
    affectedOutline,
    summary: summaryParts.join('；'),
    advice: identical
      ? '两版招标正文一致，通常无需重做。'
      : '建议按受影响章节复核目录与正文；关键条款（资格/评分/废标）变化时，务必重新解析招标文件并重生成相关章节。',
  };
}

module.exports = { analyzeTenderImpact, RISK_RULES };
