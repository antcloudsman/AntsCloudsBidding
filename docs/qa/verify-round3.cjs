/**
 * 第三轮：模型冒烟暴露的 4 个问题的修复验证（纯函数 + 源码断言，不调模型）。
 */
const fs = require('node:fs');
const path = require('node:path');
const ROOT = 'E:/Project/AntsCloudsBidding/client';
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf-8');
const { resolveImageKindsWithAvailability, resolveImageKinds } = require(path.join(ROOT, 'electron/services/contentImageKinds.cjs'));
const { outlineScaleWarning } = require(path.join(ROOT, 'electron/services/outlineScaleWarning.cjs'));

const results = [];
function check(id, title, fn) {
  try {
    const detail = fn();
    results.push({ id, status: 'PASS', detail });
    console.log(`PASS ${id} ${title} ${JSON.stringify(detail).slice(0, 220)}`);
  } catch (e) {
    results.push({ id, status: 'FAIL', detail: String(e?.message || e) });
    console.log(`FAIL ${id} ${title} ${e?.message || e}`);
  }
}
const assert = (c, m) => { if (!c) throw new Error(m); };

check('R3-1a', '生图不可用时 AI 图片降级为 SVG（不产生 31 张失败）', () => {
  const options = { imageQuantity: 30, useAiImages: true, useHtmlImages: true };
  const { kinds, demoted, message } = resolveImageKindsWithAvailability(options, { available: false, message: '请先填写生图模型名称' });
  assert(!kinds.includes('ai'), `降级后仍含 ai: ${kinds.join(',')}`);
  assert(demoted.includes('ai'), '未标记降级项');
  assert(kinds.includes('svg'), 'SVG 兜底丢失');
  assert(/生图模型不可用/.test(message), `提示文案异常: ${message}`);
  return { kinds, demoted, message: message.slice(0, 40) };
});

check('R3-1b', '生图可用时保留 AI，不误降级', () => {
  const options = { imageQuantity: 30, useAiImages: true, useHtmlImages: false };
  const { kinds, demoted } = resolveImageKindsWithAvailability(options, { available: true });
  assert(kinds.includes('ai'), '可用时仍删除了 ai');
  assert(demoted.length === 0, '误报降级');
  return { kinds };
});

check('R3-1c', 'imageQuantity=0 时不生成任何配图', () => {
  const kinds = resolveImageKinds({ imageQuantity: 0, useAiImages: true, useHtmlImages: true });
  assert(kinds.length === 0, `仍有配图: ${kinds.join(',')}`);
  return { kinds: [] };
});

check('R3-1d', '任务把 payload options 写回计划并使用（不再读旧值）', () => {
  const src = read('electron/services/contentGenerationTask.cjs');
  assert(/const imageQuantity = generationOptions\.imageQuantity;/.test(src), 'imageQuantity 仍读 storedPlan');
  assert(src.includes('workspaceStore.saveContentGenerationOptions(generationOptions)'), '未把生效 options 落盘');
  assert(src.includes('generationOptions,'), '未把生效 options 传给 Agent');
  assert(!/generationOptions: storedPlan\.contentGenerationOptions/.test(src), '仍有旧 options 传递');
  return { persisted: true, agentUsesEffective: true };
});

check('R3-2', '目录规模超阈值给出预警', () => {
  const big = Array.from({ length: 130 }, (_, i) => ({ nodeId: `n${i}`, title: `节${i}`, children: [], content_mode: 'ai-generate' }));
  const warn = outlineScaleWarning(big);
  assert(/目录规模较大/.test(warn) && /130/.test(warn), `大目录无预警: ${warn}`);
  const small = [{ nodeId: 'a', title: 'A', children: [], content_mode: 'ai-generate' }];
  assert(outlineScaleWarning(small) === '', '小目录误报预警');
  const src = read('electron/services/outlineGenerationTaskV2.cjs');
  assert(src.includes("...(outlineScaleWarning(finalOutline.outline)"), '任务未写预警日志');
  return { big: warn.slice(0, 60), small: 'no-warning' };
});

check('R3-3', '单节正文缺会话时给出前置引导', () => {
  const regen = read('electron/services/contentSectionRegenerationTask.cjs');
  assert(regen.includes('CONTENT_SESSION_MISSING'), '缺少错误码');
  assert(/请先用「生成正文」/.test(regen), '缺少引导文案');
  const svc = read('electron/services/taskService.cjs');
  assert(/sectionRegeneration && !agentService\.hasPersistentTaskSession/.test(svc), '服务入口未前置检查');
  return { code: 'CONTENT_SESSION_MISSING', guided: true };
});

check('R3-4', '有界冒烟脚本存在且限制配图/节点', () => {
  const script = fs.readFileSync('E:/Project/AntsCloudsBidding/docs/qa/qa-model-smoke-bounded.mjs', 'utf-8');
  assert(script.includes('imageQuantity: 0'), '未关闭配图');
  assert(script.includes('MAX_AI_LEAVES'), '缺少节点上限守卫');
  return { bounded: true };
});

const pass = results.filter((r) => r.status === 'PASS').length;
const fail = results.filter((r) => r.status === 'FAIL').length;
console.log(`SUMMARY total=${results.length} pass=${pass} fail=${fail}`);
fs.writeFileSync('E:/Project/_stage/verify-round3-results.json', JSON.stringify({ at: new Date().toISOString(), total: results.length, pass, fail, results }, null, 2));
process.exit(fail > 0 ? 2 : 0);

