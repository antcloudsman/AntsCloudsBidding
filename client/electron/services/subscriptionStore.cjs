/**
 * 监测订阅与站内收件箱（P1）。
 *
 * 为什么放在产品侧数据库而不是引擎里：
 * - 引擎的 `alert_contacts` 依赖邮件/短信/微信等服务端密钥，没配就完全不生效；
 *   而站内提醒必须"零配置可用"，所以收件箱必须由产品自己拥有。
 * - 引擎的上游文件是季度合并的基线，尽量不改；订阅匹配属于产品逻辑。
 *
 * 数据关系：
 *   bid_subscription  用户配置的订阅（关键词 + 结构化条件 + 时效）
 *        ↓ 扫描匹配
 *   bid_inbox         命中的公告（去重、可标已读/忽略、可一键建档）
 *        ↓ 人工审核
 *   bid_project       投标项目（P0 状态机接管后续流程）
 */

const crypto = require('node:crypto');

function now() {
  return new Date().toISOString();
}

/** 公告时效策略：不同类型保留天数不同（产品策略，UI 可改）。 */
const DEFAULT_MAX_AGE = {
  open: 30,     // 招标/磋商/谈判等：已知未截止
  unknown: 30,  // 没有可靠截止时间
  tender_plan: 90, // 招标计划、采购意向、预发布
};

function createSubscriptionStore({ db }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS bid_subscription (
      subscription_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      include_words_json TEXT NOT NULL DEFAULT '[]',
      exclude_words_json TEXT NOT NULL DEFAULT '[]',
      must_words_json TEXT NOT NULL DEFAULT '[]',
      regions_json TEXT NOT NULL DEFAULT '[]',
      notice_types_json TEXT NOT NULL DEFAULT '[]',
      sources_json TEXT NOT NULL DEFAULT '[]',
      max_age_open INTEGER NOT NULL DEFAULT 30,
      max_age_unknown INTEGER NOT NULL DEFAULT 30,
      max_age_plan INTEGER NOT NULL DEFAULT 90,
      include_expired INTEGER NOT NULL DEFAULT 0,
      include_history INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_scan_at TEXT NOT NULL DEFAULT '',
      last_match_at TEXT NOT NULL DEFAULT '',
      scan_error TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS bid_inbox (
      item_id TEXT PRIMARY KEY,
      subscription_id TEXT NOT NULL,
      notice_key TEXT NOT NULL,
      title TEXT NOT NULL,
      url TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT '',
      region TEXT NOT NULL DEFAULT '',
      notice_type TEXT NOT NULL DEFAULT '',
      published_at TEXT NOT NULL DEFAULT '',
      deadline TEXT NOT NULL DEFAULT '',
      availability TEXT NOT NULL DEFAULT '',
      matched_words_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'unread',
      project_id TEXT NOT NULL DEFAULT '',
      /* 舍弃原因：强制填写且必须留痕（复审 N-5） */
      discard_reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(subscription_id, notice_key)
    );
    CREATE INDEX IF NOT EXISTS idx_bid_inbox_status
      ON bid_inbox(status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_bid_inbox_subscription
      ON bid_inbox(subscription_id, created_at DESC);
  `);

  // 老库补列：CREATE TABLE IF NOT EXISTS 不会给已存在的表加字段
  function ensureColumn(table, column, definition) {
    try {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all();
      if (!columns.length) return;
      if (!columns.some((item) => item.name === column)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
      }
    } catch {
      // 补列失败不阻断启动
    }
  }
  ensureColumn('bid_subscription', 'include_history', 'INTEGER NOT NULL DEFAULT 0');
  // 老库补列：舍弃原因（N-5）
  ensureColumn('bid_inbox', 'discard_reason', "TEXT NOT NULL DEFAULT ''");

  function parseJson(text, fallback) {
    try {
      const value = JSON.parse(text || '');
      return Array.isArray(value) ? value : fallback;
    } catch {
      return fallback;
    }
  }

  function mapSubscription(row) {
    if (!row) return null;
    return {
      subscriptionId: row.subscription_id,
      name: row.name,
      includeWords: parseJson(row.include_words_json, []),
      excludeWords: parseJson(row.exclude_words_json, []),
      mustWords: parseJson(row.must_words_json, []),
      regions: parseJson(row.regions_json, []),
      noticeTypes: parseJson(row.notice_types_json, []),
      sources: parseJson(row.sources_json, []),
      maxAgeOpen: row.max_age_open,
      maxAgeUnknown: row.max_age_unknown,
      maxAgePlan: row.max_age_plan,
      includeExpired: Boolean(row.include_expired),
      /** 是否回填订阅创建之前的历史公告（默认否，避免一次灌入数百条） */
      includeHistory: Boolean(row.include_history),
      enabled: Boolean(row.enabled),
      lastScanAt: row.last_scan_at,
      lastMatchAt: row.last_match_at,
      scanError: row.scan_error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  function mapInbox(row) {
    if (!row) return null;
    return {
      itemId: row.item_id,
      subscriptionId: row.subscription_id,
      noticeKey: row.notice_key,
      title: row.title,
      url: row.url,
      source: row.source,
      region: row.region,
      noticeType: row.notice_type,
      publishedAt: row.published_at,
      deadline: row.deadline,
      availability: row.availability,
      matchedWords: parseJson(row.matched_words_json, []),
      status: row.status,
      projectId: row.project_id,
      discardReason: row.discard_reason || '',
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  function normalizeList(value, limit = 40) {
    if (!Array.isArray(value)) return [];
    return value
      .map((item) => String(item || '').trim())
      .filter(Boolean)
      .slice(0, limit);
  }

  function listSubscriptions() {
    return db.prepare('SELECT * FROM bid_subscription ORDER BY created_at DESC')
      .all()
      .map(mapSubscription);
  }

  function getSubscription(subscriptionId) {
    return mapSubscription(db.prepare('SELECT * FROM bid_subscription WHERE subscription_id = ?').get(subscriptionId));
  }

  function saveSubscription(payload = {}) {
    const id = String(payload.subscriptionId || '').trim() || crypto.randomUUID();
    const name = String(payload.name || '').trim();
    if (!name) throw new Error('请填写订阅名称');
    const includeWords = normalizeList(payload.includeWords);
    if (!includeWords.length) throw new Error('请至少填写一个关注词');
    const timestamp = now();
    const values = {
      subscription_id: id,
      name,
      include_words_json: JSON.stringify(includeWords),
      exclude_words_json: JSON.stringify(normalizeList(payload.excludeWords)),
      must_words_json: JSON.stringify(normalizeList(payload.mustWords)),
      regions_json: JSON.stringify(normalizeList(payload.regions)),
      notice_types_json: JSON.stringify(normalizeList(payload.noticeTypes)),
      sources_json: JSON.stringify(normalizeList(payload.sources)),
      max_age_open: Math.max(0, Math.floor(Number(payload.maxAgeOpen) || 30)),
      max_age_unknown: Math.max(0, Math.floor(Number(payload.maxAgeUnknown) || 30)),
      max_age_plan: Math.max(0, Math.floor(Number(payload.maxAgePlan) || 90)),
      include_expired: payload.includeExpired ? 1 : 0,
      include_history: payload.includeHistory ? 1 : 0,
      enabled: payload.enabled === false ? 0 : 1,
      updated_at: timestamp,
    };
  const existing = db.prepare('SELECT subscription_id, include_history FROM bid_subscription WHERE subscription_id = ?').get(id);
    if (existing) {
      db.prepare(`
        UPDATE bid_subscription SET name=@name, include_words_json=@include_words_json,
          exclude_words_json=@exclude_words_json, must_words_json=@must_words_json,
          regions_json=@regions_json, notice_types_json=@notice_types_json, sources_json=@sources_json,
          max_age_open=@max_age_open, max_age_unknown=@max_age_unknown, max_age_plan=@max_age_plan,
          include_expired=@include_expired, include_history=@include_history,
          enabled=@enabled, updated_at=@updated_at
        WHERE subscription_id=@subscription_id
      `).run(values);
    } else {
      db.prepare(`
        INSERT INTO bid_subscription (
          subscription_id, name, include_words_json, exclude_words_json, must_words_json,
          regions_json, notice_types_json, sources_json, max_age_open, max_age_unknown,
          max_age_plan, include_expired, include_history, enabled, created_at, updated_at
        ) VALUES (
          @subscription_id, @name, @include_words_json, @exclude_words_json, @must_words_json,
          @regions_json, @notice_types_json, @sources_json, @max_age_open, @max_age_unknown,
          @max_age_plan, @include_expired, @include_history, @enabled, @created_at, @updated_at
        )
      `).run({ ...values, created_at: timestamp });
    }
    /**
     * S4-4：勾上「回填历史公告」时必须清空水位，否则 last_scan_at 已被之前的扫描写过，
     * 扫描器会认为回填已完成，勾选动作完全无效（界面上也没有任何提示）。
     */
    if (values.include_history === 1 && !Number(existing?.include_history)) {
      // 列是 TEXT NOT NULL DEFAULT ''，用空串表示"未扫描/未回填"（与 mapSubscription 的判空一致）。
      db.prepare('UPDATE bid_subscription SET last_scan_at=?, scan_error=? WHERE subscription_id=?')
        .run('', '', id);
    }
    return getSubscription(id);
  }

  function removeSubscription(subscriptionId) {
    db.prepare('DELETE FROM bid_inbox WHERE subscription_id = ?').run(subscriptionId);
    db.prepare('DELETE FROM bid_subscription WHERE subscription_id = ?').run(subscriptionId);
    return { removed: true };
  }

  /**
   * 记录一次扫描结果。
   *
   * S4-4：`last_scan_at` 同时是"历史回填是否已完成"的判据。
   * 扫描失败（引擎未就绪、超时、搜索报错）时**不能**推进水位，
   * 否则勾了「回填历史公告」的订阅会在第一次失败后就被判定为已回填，永远拿不到历史公告。
   */
  function touchScan(subscriptionId, { error = '', matched = 0, advance = true } = {}) {
    const timestamp = now();
    const shouldAdvance = advance && !error;
    if (!shouldAdvance) {
      db.prepare('UPDATE bid_subscription SET scan_error=? WHERE subscription_id=?').run(error, subscriptionId);
      return;
    }
    const hasMatch = matched > 0 ? timestamp : null;
    if (hasMatch) {
      db.prepare('UPDATE bid_subscription SET last_scan_at=?, last_match_at=?, scan_error=? WHERE subscription_id=?')
        .run(timestamp, hasMatch, error, subscriptionId);
    } else {
      db.prepare('UPDATE bid_subscription SET last_scan_at=?, scan_error=? WHERE subscription_id=?')
        .run(timestamp, error, subscriptionId);
    }
  }

  /** 写入一条命中的公告；同订阅同公告只保留一条（返回是否新增）。 */
  function insertInbox(subscriptionId, notice, matchedWords = []) {
    /**
     * 通知键：优先引擎 id，其次 url；都缺失时用「标题+发布时间+来源」兜底（复审 L-7）。
     * 早期直接返回 false，会让没有 id/url 的公告被静默丢弃，用户永远看不到。
     */
    let noticeKey = String(notice.id || notice.key || notice.url || '').trim();
    if (!noticeKey) {
      const fallback = [notice.title, notice.published_at, notice.source].map((v) => String(v || '').trim()).join('|');
      if (!fallback.replace(/\|/g, '').trim()) return false;
      noticeKey = `synth:${crypto.createHash('sha1').update(fallback).digest('hex').slice(0, 20)}`;
    }
    if (!noticeKey) return false;
    /**
     * 订阅可能在扫描过程中被删除：此时不要再写回收件箱，
     * 否则会留下找不到订阅的孤儿行，并且这些行仍计入未读数（复审发现）。
     */
    const owner = db.prepare('SELECT 1 AS ok FROM bid_subscription WHERE subscription_id = ?').get(subscriptionId);
    if (!owner) return false;
    const existing = db.prepare('SELECT item_id FROM bid_inbox WHERE subscription_id=? AND notice_key=?')
      .get(subscriptionId, noticeKey);
    if (existing) return false;
    const timestamp = now();
    db.prepare(`
      INSERT INTO bid_inbox (
        item_id, subscription_id, notice_key, title, url, source, region, notice_type,
        published_at, deadline, availability, matched_words_json, status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unread', ?, ?)
    `).run(
      crypto.randomUUID(),
      subscriptionId,
      noticeKey,
      String(notice.title || '') || '未命名公告',
      String(notice.url || ''),
      String(notice.source || ''),
      String(notice.region || ''),
      String(notice.notice_type || ''),
      String(notice.published_at || ''),
      String(notice.deadline || ''),
      String(notice.availability || ''),
      JSON.stringify(matchedWords),
      timestamp,
      timestamp,
    );
    return true;
  }

  function listInbox({ status = '', limit = 50, offset = 0 } = {}) {
    const clauses = [];
    const params = {};
    if (status) {
      clauses.push('status = @status');
      params.status = status;
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const safeOffset = Math.max(Number(offset) || 0, 0);
    const total = db.prepare(`SELECT count(*) AS n FROM bid_inbox ${where}`).get(params).n;
    const rows = db.prepare(`
      SELECT * FROM bid_inbox ${where}
      ORDER BY published_at DESC, created_at DESC
      LIMIT @limit OFFSET @offset
    `).all({ ...params, limit: safeLimit, offset: safeOffset });
    return { total, items: rows.map(mapInbox), limit: safeLimit, offset: safeOffset };
  }

  function getInboxItem(itemId) {
    return mapInbox(db.prepare('SELECT * FROM bid_inbox WHERE item_id = ?').get(String(itemId || '')));
  }

  function unreadCount() {
    return db.prepare("SELECT count(*) AS n FROM bid_inbox WHERE status='unread'").get().n;
  }

  /**
   * 更新收件箱状态。舍弃时把原因一并落库（复审 N-5）：
   * 此前 IPC 只校验非空、随后丢弃，导致"为什么舍弃"无法审计。
   */
  function updateInboxStatus(itemId, status, options = {}) {
    if (!['unread', 'read', 'ignored'].includes(status)) throw new Error(`未知状态：${status}`);
    const reason = status === 'ignored' ? String(options.reason || '').trim() : '';
    db.prepare('UPDATE bid_inbox SET status=?, discard_reason=?, updated_at=? WHERE item_id=?')
      .run(status, reason, now(), itemId);
    const row = db.prepare('SELECT * FROM bid_inbox WHERE item_id=?').get(itemId);
    return mapInbox(row);
  }

  /** 标记为已建档，并记录关联的投标项目。 */
  function linkInboxProject(itemId, projectId) {
    db.prepare("UPDATE bid_inbox SET status='read', project_id=?, updated_at=? WHERE item_id=?")
      .run(String(projectId || ''), now(), itemId);
    return mapInbox(db.prepare('SELECT * FROM bid_inbox WHERE item_id=?').get(itemId));
  }

  return {
    listSubscriptions,
    getSubscription,
    saveSubscription,
    removeSubscription,
    touchScan,
    insertInbox,
    listInbox,
    getInboxItem,
    unreadCount,
    updateInboxStatus,
    linkInboxProject,
    DEFAULT_MAX_AGE,
  };
}

module.exports = { createSubscriptionStore, DEFAULT_MAX_AGE };
