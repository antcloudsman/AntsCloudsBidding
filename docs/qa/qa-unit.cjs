const path = require('node:path');
const Database = require('E:/Project/AntsCloudsBidding/client/node_modules/better-sqlite3');
const {
  createRejectionClauseStore,
  parseClauseMarkdown,
  normalizeClause,
  clauseHash,
} = require('E:/Project/AntsCloudsBidding/client/electron/services/rejectionClauseStore.cjs');
const { createClauseGapService, similarity } = require('E:/Project/AntsCloudsBidding/client/electron/services/clauseGapService.cjs');

const results = [];
function check(id, title, fn) {
  try {
    const detail = fn();
    results.push({ id, title, status: 'PASS', detail });
    console.log(`PASS  ${id}  ${title}  ${JSON.stringify(detail).slice(0, 160)}`);
  } catch (error) {
    results.push({ id, title, status: 'FAIL', detail: String(error?.message || error) });
    console.log(`FAIL  ${id}  ${title}  ${error?.message || error}`);
  }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

const SAMPLE = [
  '# 招标文件中明确提到的',
  '',
  '## 无效投标',
  '',
  '- 投标文件未按要求签字盖章的，投标无效。',
  '- 未在投标截止时间前递交投标文件的，不予受理。',
  '',
  '## 废标项',
  '',
  '- 有效投标人不足三家的，本项目废标。',
  '',
  '# 此类标书还可能涉及的',
  '',
  '## 无效投标',
  '',
  '- 投标保证金未从基本账户转出的，否决投标。',
  '',
  '## 废标项',
  '',
  '- 实质性响应偏离的供应商超过法定比例，采购失败。',
].join('\n');

const db = new Database(':memory:');
const store = createRejectionClauseStore({ db });
const gapService = createClauseGapService({ rejectionClauseStore: store });

check('UNIT-01', '条款解析：分类与依据', () => {
  const parsed = parseClauseMarkdown(SAMPLE);
  assert(parsed.length === 5, `解析条数=${parsed.length}`);
  const invalid = parsed.filter((x) => x.category === 'invalid').length;
  const rejection = parsed.filter((x) => x.category === 'rejection').length;
  const tender = parsed.filter((x) => x.basis === 'tender').length;
  assert(invalid === 3 && rejection === 2, `invalid=${invalid} rejection=${rejection}`);
  assert(tender === 3, `basis=tender=${tender}`);
  return { total: 5, invalid, rejection, tender };
});

check('UNIT-02', '归一化与哈希忽略标点差异', () => {
  const a = clauseHash('投标文件未按要求签字盖章的，投标无效。');
  const b = clauseHash('投标文件未按要求签字盖章的 投标无效');
  assert(a === b, '标点差异哈希不同');
  assert(normalizeClause('A，B。') === 'AB', '归一化未去除标点');
  return { hashStable: true };
});

check('UNIT-03', '同来源重复沉淀不虚增', () => {
  const r1 = store.harvestFromMarkdown({ projectId: '', sourceTitle: '测试项目A', markdown: SAMPLE });
  assert(r1.parsed === 5 && r1.added === 5 && r1.updated === 0 && r1.skipped === 0, `首次=${JSON.stringify(r1)}`);
  const r2 = store.harvestFromMarkdown({ projectId: '', sourceTitle: '测试项目A', markdown: SAMPLE });
  assert(r2.added === 0 && r2.updated === 0 && r2.skipped === 5, `重复=${JSON.stringify(r2)}`);
  const s = store.stats();
  assert(s.total === 5 && s.repeated === 0, `total=${s.total} repeated=${s.repeated}`);
  return { first: r1, second: r2, total: s.total };
});

check('UNIT-04', '跨来源合并递增出现次数', () => {
  const r = store.harvestFromMarkdown({ projectId: '', sourceTitle: '测试项目B', markdown: SAMPLE });
  assert(r.added === 0 && r.updated === 5, `跨来源=${JSON.stringify(r)}`);
  const s = store.stats();
  assert(s.total === 5 && s.repeated === 5, `total=${s.total} repeated=${s.repeated}`);
  const list = store.list({ limit: 1 });
  assert(list.items[0].sourceCount === 2, `sourceCount=${list.items[0].sourceCount}`);
  assert(list.items[0].projectCount === 2, `projectCount=${list.items[0].projectCount}`);
  // 同来源 B 再沉淀 → 跳过
  const again = store.harvestFromMarkdown({ projectId: '', sourceTitle: '测试项目B', markdown: SAMPLE });
  assert(again.skipped === 5 && again.updated === 0, `B 重复=${JSON.stringify(again)}`);
  return { updated: r.updated, sourceCount: list.items[0].sourceCount };
});

check('UNIT-05', '风险补全：覆盖/缺失计算与阈值', () => {
  const currentMd = '# 招标文件中明确提到的\n\n## 废标项\n\n- 有效投标人不足三家的，本项目废标。\n';
  const gap = gapService.analyze({ markdown: currentMd, minSourceCount: 2 });
  assert(gap.ready === true, 'not ready');
  assert(gap.libraryCount === 5, `libraryCount=${gap.libraryCount}`);
  assert(gap.coveredCount + gap.gapCount === 5, `covered=${gap.coveredCount} gaps=${gap.gapCount}`);
  assert(gap.coveredCount >= 1, `covered=${gap.coveredCount}`);
  assert(gap.gaps.length === gap.gapCount, 'gaps 数组长度与 gapCount 不一致');
  // 阈值提高 → 覆盖数不增
  const strict = gapService.analyze({ markdown: currentMd, minSourceCount: 2, threshold: 0.95 });
  assert(strict.coveredCount <= gap.coveredCount, '提高阈值后覆盖数反而增加');
  // 空 markdown → 明确原因
  const empty = gapService.analyze({ markdown: '' });
  assert(empty.ready === false && empty.reason === 'no-current-clauses', '空输入未返回原因');
  // 相似度边界
  assert(similarity('投标保证金未从基本账户转出', '投标保证金未从基本账户转出的，否决投标') > 0.5, '相似条款相似度过低');
  assert(similarity('投标保证金未从基本账户转出', '有效投标人不足三家的，本项目废标') < 0.2, '无关条款相似度过高');
  return { library: gap.libraryCount, covered: gap.coveredCount, gaps: gap.gapCount, strictCovered: strict.coveredCount, summary: gap.summary };
});

check('UNIT-06', '类别过滤与删除', () => {
  const invalid = store.list({ category: 'invalid', limit: 10 });
  assert(invalid.total === 3, `invalid total=${invalid.total}`);
  const first = store.list({ limit: 1 }).items[0];
  store.remove(first.clauseId);
  const after = store.stats();
  assert(after.total === 4, `删除后 total=${after.total}`);
  return { invalidTotal: 3, afterDeleteTotal: 4 };
});

const pass = results.filter((r) => r.status === 'PASS').length;
const fail = results.filter((r) => r.status === 'FAIL').length;
const fs = require('node:fs');
fs.writeFileSync('E:/Project/_stage/qa-unit-results.json', JSON.stringify({ at: new Date().toISOString(), total: results.length, pass, fail, results }, null, 2));
console.log(`SUMMARY total=${results.length} pass=${pass} fail=${fail}`);
db.close();
process.exit(fail > 0 ? 2 : 0);
