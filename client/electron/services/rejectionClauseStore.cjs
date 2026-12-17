/**
 * 废标条款库（P4 前置）。
 *
 * 价值：每解析一份招标文件，就把其中的「无效投标 / 废标项」条款结构化沉淀。
 * 项目跑得越多，库越厚——新项目解析完就能对照历史条款库，提示"同类标书里常见但本文件没写"的风险。
 * 用户不需要额外提供任何资料。
 *
 * 数据来源：`technical_plan_bid_items` 里 `discardedBids` 这一项的 markdown
 * （由既有解析任务产出，格式固定，见 bidAnalysisTask.cjs 的 prompt）。
 *
 * 去重策略：按**归一化文本的哈希**全局唯一。同一句在不同招标文件里出现时
 * `source_count` 递增 —— 出现频次本身就是"这条款有多常见"的度量。
 */

const crypto = require('node:crypto');

function now() {
  return new Date().toISOString();
}

/** 归一化：去空白与标点差异，避免同一句因空格/全半角被当成两条。 */
function normalizeClause(text) {
  return String(text || '')
    .replace(/\s+/g, '')
    .replace(/[，。；：、,.;:!?！？"'“”‘’（）()【】\[\]]/g, '')
    .trim();
}

function clauseHash(text) {
  return crypto.createHash('sha1').update(normalizeClause(text)).digest('hex');
}

const CATEGORY_LABELS = { invalid: '无效投标', rejection: '废标项' };
const BASIS_LABELS = { tender: '招标文件明确', experience: '同类风险' };

/**
 * 解析 discardedBids 的 markdown。
 * 结构（由任务 prompt 保证）：
 *   # 招标文件中明确提到的
 *   ## 无效投标 / ## 废标项
 *   - 条款
 *   # 此类标书还可能涉及的
 *   ## 无效投标 / ## 废标项
 */
function parseClauseMarkdown(markdown) {
  const clauses = [];
  let basis = 'tender';
  let category = '';
  for (const rawLine of String(markdown || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^#\s+/.test(line)) {
      // 一级标题决定"明确提到"还是"经验推断"
      basis = line.includes('明确') ? 'tender' : line.includes('涉及') ? 'experience' : basis;
      category = '';
      continue;
    }
    if (/^##\s+/.test(line)) {
      const title = line.replace(/^##\s+/, '');
      if (title.includes('无效')) category = 'invalid';
      else if (title.includes('废标')) category = 'rejection';
      else category = '';
      continue;
    }
    const item = line.match(/^(?:[-*+]|\d+[.、)])\s*(.+)$/);
    if (!item || !category) continue;
    const text = item[1].trim();
    if (text.length < 6) continue; // 过短的多是占位或"无"
    if (/^(招标文件未提及|无|略|暂无)$/.test(text)) continue;
    clauses.push({ text, category, basis });
  }
  return clauses;
}

function createRejectionClauseStore({ db }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS rejection_clause (
      clause_id TEXT PRIMARY KEY,
      clause_hash TEXT NOT NULL UNIQUE,
      category TEXT NOT NULL,
      basis TEXT NOT NULL DEFAULT 'tender',
      text TEXT NOT NULL,
      source_count INTEGER NOT NULL DEFAULT 1,
      project_ids_json TEXT NOT NULL DEFAULT '[]',
      first_project_id TEXT NOT NULL DEFAULT '',
      first_source_title TEXT NOT NULL DEFAULT '',
      last_source_title TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_rejection_clause_category
      ON rejection_clause(category, source_count DESC);
    CREATE INDEX IF NOT EXISTS idx_rejection_clause_seen
      ON rejection_clause(last_seen_at);
    CREATE TABLE IF NOT EXISTS clause_gap_disposition (
      project_id TEXT NOT NULL DEFAULT '',
      clause_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      decided_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (project_id, clause_id)
    );
  `);
  // 兼容补列（老库）
  try {
    const columns = db.prepare('PRAGMA table_info(rejection_clause)').all();
    if (columns.length && !columns.some((item) => item.name === 'last_seen_at')) {
      db.exec("ALTER TABLE rejection_clause ADD COLUMN last_seen_at TEXT NOT NULL DEFAULT ''");
    }
  } catch {
    // 建表由上面负责
  }

  function mapRow(row) {
    if (!row) return null;
    let projectIds = [];
    try {
      projectIds = JSON.parse(row.project_ids_json || '[]');
    } catch {
      projectIds = [];
    }
    return {
      clauseId: row.clause_id,
      category: row.category,
      categoryLabel: CATEGORY_LABELS[row.category] || row.category,
      basis: row.basis,
      basisLabel: BASIS_LABELS[row.basis] || row.basis,
      text: row.text,
      sourceCount: row.source_count,
      projectCount: projectIds.length,
      firstSourceTitle: row.first_source_title,
      lastSourceTitle: row.last_source_title,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /**
   * 把一份招标文件的条款沉淀入库。
   * 返回 { parsed, added, updated, skipped }。
   */
  function harvestFromMarkdown({ projectId, sourceTitle = '', markdown = '' }) {
    const clauses = parseClauseMarkdown(markdown);
    if (!clauses.length) return { parsed: 0, added: 0, updated: 0, skipped: 0 };
    const timestamp = now();
    /**
     * S3-04：未绑定项目时，匿名身份不能只取来源标题——不同招标文件同名（“招标文件.docx”）
     * 会被当成同一来源，新文件里的条款只算重复、source_count 不增长。
     * 用条款来源 markdown 的内容摘要作为稳定区分：同一份标书重复沉淀仍判同源，不同标书互不混淆。
     */
    const contentKey = crypto.createHash('sha1').update(String(markdown || '').trim()).digest('hex').slice(0, 16);
    const anonymousIdentity = `anon:${sourceTitle}:${contentKey}`;
    const identity = String(projectId || '').trim() || anonymousIdentity;
    let added = 0;
    let updated = 0;
    let skipped = 0;

    const select = db.prepare('SELECT * FROM rejection_clause WHERE clause_hash = ?');
    const insert = db.prepare(`
      INSERT INTO rejection_clause (
        clause_id, clause_hash, category, basis, text, source_count, project_ids_json,
        first_project_id, first_source_title, last_source_title, created_at, updated_at, last_seen_at
      ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
    `);
    const update = db.prepare(`
      UPDATE rejection_clause SET
        source_count = source_count + ?,
        project_ids_json = ?,
        last_source_title = ?,
        updated_at = ?,
        last_seen_at = ?
      WHERE clause_hash = ?
    `);

    const apply = db.transaction(() => {
      for (const clause of clauses) {
        const hash = clauseHash(clause.text);
        const existing = select.get(hash);
        if (!existing) {
          insert.run(
            crypto.randomUUID(),
            hash,
            clause.category,
            clause.basis,
            clause.text,
            JSON.stringify([identity]),
            String(projectId || '').trim(),
            sourceTitle,
            sourceTitle,
            timestamp,
            timestamp,
            timestamp,
          );
          added += 1;
          continue;
        }
        let ids = [];
        try {
          ids = JSON.parse(existing.project_ids_json || '[]');
        } catch {
          ids = [];
        }
        const identities = ids;
        // 同一来源重复沉淀不应增加计数（只更新最后出现时间）。
        // 没有 projectId 时用「anon:来源标题」作为身份，否则每次沉淀都会虚增出现次数。
        if (identities.includes(identity)) {
          skipped += 1;
          db.prepare('UPDATE rejection_clause SET last_seen_at = ? WHERE clause_hash = ?').run(timestamp, hash);
          continue;
        }
        const nextIds = [...ids, identity];
        update.run(1, JSON.stringify(nextIds), sourceTitle, timestamp, timestamp, hash);
        updated += 1;
      }
    });
    apply();
    return { parsed: clauses.length, added, updated, skipped };
  }

  function list({ q = '', category = '', limit = 100, offset = 0 } = {}) {
    const clauses = [];
    const params = {};
    if (category) {
      clauses.push('category = @category');
      params.category = category;
    }
    if (q) {
      clauses.push('text LIKE @like');
      params.like = `%${q}%`;
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const safeOffset = Math.max(Number(offset) || 0, 0);
    const total = db.prepare(`SELECT count(*) AS n FROM rejection_clause ${where}`).get(params).n;
    const rows = db.prepare(`
      SELECT * FROM rejection_clause ${where}
      ORDER BY source_count DESC, updated_at DESC
      LIMIT @limit OFFSET @offset
    `).all({ ...params, limit: safeLimit, offset: safeOffset });
    return { total, items: rows.map(mapRow), limit: safeLimit, offset: safeOffset };
  }

  /**
   * 全量读取（仅供风险补全等内部比对使用）。
   *
   * `list()` 的 limit 有 500 条硬上限，供 UI 分页是合理的；
   * 但风险补全必须看完整库，否则库变大后会**静默漏报**（复审 M-4）。
   * 这里按 500 条分页循环取全，避免一次 SQL 拉爆内存。
   */
  function listAll({ q = '', category = '' } = {}) {
    const pageSize = 500;
    const all = [];
    for (let offset = 0; ; offset += pageSize) {
      const page = list({ q, category, limit: pageSize, offset });
      all.push(...page.items);
      if (page.items.length < pageSize) break;
      // 防御：库异常膨胀时也不无限循环
      if (offset > 200000) break;
    }
    return all;
  }

  function stats() {
    const byCategory = db.prepare('SELECT category, count(*) AS n FROM rejection_clause GROUP BY category').all();
    const total = db.prepare('SELECT count(*) AS n FROM rejection_clause').get().n;
    const repeated = db.prepare('SELECT count(*) AS n FROM rejection_clause WHERE source_count >= 2').get().n;
    const top = db.prepare('SELECT * FROM rejection_clause ORDER BY source_count DESC, updated_at DESC LIMIT 10')
      .all()
      .map(mapRow);
    return {
      total,
      repeated,
      byCategory: Object.fromEntries(byCategory.map((row) => [row.category, row.n])),
      top,
    };
  }

  function remove(clauseId) {
    db.prepare('DELETE FROM rejection_clause WHERE clause_id = ?').run(clauseId);
    return { removed: true };
  }

  /* ================= 风险补全处置（第二轮） ================= */

  const GAP_DISPOSITION_STATUSES = ['confirmed', 'ignored', 'added_to_checklist'];

  function normalizeDispositionStatus(value) {
    const status = String(value || '').trim();
    return GAP_DISPOSITION_STATUSES.includes(status) ? status : '';
  }

  /** 读取某项目（或当前工作区）的处置记录。 */
  function listGapDispositions(projectId = '') {
    const rows = db.prepare('SELECT * FROM clause_gap_disposition WHERE project_id = ? ORDER BY decided_at DESC')
      .all(String(projectId || ''));
    return rows.map((row) => ({
      projectId: row.project_id,
      clauseId: row.clause_id,
      status: row.status,
      note: row.note || '',
      decidedAt: row.decided_at || '',
    }));
  }

  /** 保存/清除一条处置记录；status 为空表示清除。 */
  function saveGapDisposition({ projectId = '', clauseId = '', status = '', note = '' } = {}) {
    const id = String(clauseId || '').trim();
    if (!id) throw new Error('缺少条款标识');
    const pid = String(projectId || '');
    const next = normalizeDispositionStatus(status);
    if (!next) {
      db.prepare('DELETE FROM clause_gap_disposition WHERE project_id = ? AND clause_id = ?').run(pid, id);
      return { clauseId: id, status: '', note: '', decidedAt: '' };
    }
    const decidedAt = new Date().toISOString();
    db.prepare(`
      INSERT INTO clause_gap_disposition (project_id, clause_id, status, note, decided_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(project_id, clause_id) DO UPDATE SET
        status = excluded.status, note = excluded.note, decided_at = excluded.decided_at
    `).run(pid, id, next, String(note || ''), decidedAt);
    return { projectId: pid, clauseId: id, status: next, note: String(note || ''), decidedAt };
  }

  return {
    harvestFromMarkdown,
    list,
    listAll,
    stats,
    remove,
    parseClauseMarkdown,
    CATEGORY_LABELS,
    BASIS_LABELS,
    listGapDispositions,
    saveGapDisposition,
    GAP_DISPOSITION_STATUSES,
  };
}

module.exports = { createRejectionClauseStore, parseClauseMarkdown, normalizeClause, clauseHash };
