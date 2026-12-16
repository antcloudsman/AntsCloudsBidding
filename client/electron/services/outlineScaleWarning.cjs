/**
 * 目录规模预警（第三轮）：目录扩写把节点数放大后，用户应在生成正文前就知道代价。
 * 只做提示，不阻断；阈值来自实测（1 页招标文件曾扩写成 241 节点 / 173 个正文小节）。
 */
const OUTLINE_SCALE_WARN_NODES = 120;
const OUTLINE_SCALE_WARN_AI_LEAVES = 60;

function countAllNodes(items) {
  return (items || []).reduce((total, item) => total + 1 + countAllNodes(item?.children), 0);
}

function countAiLeaves(items) {
  return (items || []).reduce((total, item) => (
    Array.isArray(item?.children) && item.children.length
      ? total + countAiLeaves(item.children)
      : total + (item?.content_mode === 'ai-generate' ? 1 : 0)
  ), 0);
}

/** 返回可读预警文案；未超阈值返回空字符串。 */
function outlineScaleWarning(outline) {
  const nodes = countAllNodes(outline);
  const aiLeaves = countAiLeaves(outline);
  if (nodes < OUTLINE_SCALE_WARN_NODES && aiLeaves < OUTLINE_SCALE_WARN_AI_LEAVES) return '';
  return `目录规模较大：共 ${nodes} 个节点，其中 ${aiLeaves} 个 AI 正文小节。`
    + '全量生成正文的耗时与模型用量会显著增加（实测 170+ 节约 40 分钟），建议确认目录是否拆分过细，或分批生成。';
}

module.exports = { OUTLINE_SCALE_WARN_NODES, OUTLINE_SCALE_WARN_AI_LEAVES, outlineScaleWarning, countAllNodes, countAiLeaves };
