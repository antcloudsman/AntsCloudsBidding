/**
 * 风险补全：用条款库比对"当前招标文件是否漏了同类标书常见条款"。
 *
 * 动机：条款库自己不会产生价值，只有**拿来对照**才有用。
 * 每份招标文件都只写一部分废标条款，其余靠经验——这正是最容易漏的地方。
 * 历史项目里出现过 N 次的条款，如果本次解析结果里找不到对应表述，就值得提示。
 *
 * 匹配方式（纯本地、无模型）：
 * - 归一化后做**字符二元组 Jaccard 相似度**（中文没有空格，二元组比词切分稳）；
 * - 每条库条款取与当前条款集合的最大相似度，低于阈值即视为"未覆盖"。
 *
 * 注意：这是**提示**而不是判定。招标文件措辞差异很大，
 * 所以输出必须带"相似度"和"库中出现次数"，让人自己判断，不能直接当结论。
 */

const { parseClauseMarkdown, normalizeClause } = require('./rejectionClauseStore.cjs');

// 0.45 会把「投标文件未按要求签字盖章」与「投标文件未签字盖章」判成不同一条（实测 0.43），
// 故默认放到 0.40：宁可多提示几条让人判断，也不要漏掉真风险。
const DEFAULT_THRESHOLD = 0.4;
const DEFAULT_MIN_SOURCE_COUNT = 2;

/** 字符二元组；短文本（<2 字）退化为单字集合。 */
function bigrams(text) {
  const value = normalizeClause(text);
  if (value.length < 2) return new Set(value ? [value] : []);
  const grams = new Set();
  for (let i = 0; i < value.length - 1; i += 1) grams.add(value.slice(i, i + 2));
  return grams;
}

/** Jaccard 相似度 0~1。 */
function similarity(a, b) {
  const left = bigrams(a);
  const right = bigrams(b);
  if (!left.size || !right.size) return 0;
  let intersection = 0;
  for (const gram of left) {
    if (right.has(gram)) intersection += 1;
  }
  return intersection / (left.size + right.size - intersection);
}

function createClauseGapService({ rejectionClauseStore }) {
  /**
   * @param {{ markdown?: string, minSourceCount?: number, threshold?: number, limit?: number }} input
   * markdown：当前招标文件的 discardedBids 解析结果；不传则无法比对。
   */
  function analyze(input = {}) {
    const markdown = String(input.markdown || '');
    if (!markdown.trim()) {
      return {
        ready: false,
        reason: 'no-current-clauses',
        message: '当前项目还没有废标条款解析结果，无法做风险补全',
        gaps: [],
        coveredCount: 0,
      };
    }
    const threshold = Number.isFinite(Number(input.threshold)) ? Number(input.threshold) : DEFAULT_THRESHOLD;
    const minSourceCount = Number.isFinite(Number(input.minSourceCount))
      ? Math.max(1, Math.floor(Number(input.minSourceCount)))
      : DEFAULT_MIN_SOURCE_COUNT;
    const limit = Math.min(Math.max(Number(input.limit) || 50, 1), 200);

    const currentClauses = parseClauseMarkdown(markdown).map((item) => ({
      text: item.text,
      category: item.category,
      basis: item.basis,
    }));

    // 用 listAll 取全量：list() 有 500 条硬上限，库变大后会静默漏报（复审 M-4）
    const library = rejectionClauseStore.listAll()
      .filter((item) => item.sourceCount >= minSourceCount);

    const gaps = [];
    // 第二轮：把"已核对/已忽略/加入核对清单"的处置状态带回来，避免重复提示（提示仍是提示，不自动改文件）
    const projectId = String(input.projectId || '');
    let dispositionByClause = {};
    if (typeof rejectionClauseStore.listGapDispositions === 'function') {
      try {
        dispositionByClause = Object.fromEntries(
          rejectionClauseStore.listGapDispositions(projectId).map((item) => [item.clauseId, item]),
        );
      } catch {
        dispositionByClause = {};
      }
    }
    let coveredCount = 0;
    for (const clause of library) {
      let best = 0;
      let bestText = '';
      for (const current of currentClauses) {
        // 只在同类别内比较：把无效投标和废标项混比会大量误配
        if (current.category !== clause.category) continue;
        const score = similarity(clause.text, current.text);
        if (score > best) {
          best = score;
          bestText = current.text;
        }
      }
      if (best >= threshold) {
        coveredCount += 1;
        continue;
      }
      gaps.push({
        clauseId: clause.clauseId,
        category: clause.category,
        categoryLabel: clause.categoryLabel,
        basis: clause.basis,
        basisLabel: clause.basisLabel,
        text: clause.text,
        sourceCount: clause.sourceCount,
        bestScore: Math.round(best * 100) / 100,
        closestText: bestText,
        disposition: dispositionByClause[clause.clauseId] || null,
      });
    }

    gaps.sort((a, b) => b.sourceCount - a.sourceCount || b.bestScore - a.bestScore);

    return {
      ready: true,
      threshold,
      minSourceCount,
      currentCount: currentClauses.length,
      libraryCount: library.length,
      coveredCount,
      gapCount: gaps.length,
      gaps: gaps.slice(0, limit),
      disposedCount: gaps.filter((item) => item.disposition && item.disposition.status).length,
      projectId,
      summary: library.length
        ? `库中 ${library.length} 条高频条款，本次已覆盖 ${coveredCount} 条，疑似漏掉 ${gaps.length} 条`
        : `条款库里还没有出现 ≥${minSourceCount} 次的条款，先多跑几个项目再回来看`,
    };
  }

  return { analyze, similarity };
}

module.exports = { createClauseGapService, similarity, bigrams, DEFAULT_THRESHOLD, DEFAULT_MIN_SOURCE_COUNT };
