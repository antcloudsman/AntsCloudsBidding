const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

/**
 * 投标项目主档（bid_project）。
 *
 * 【整合差异 · 新增文件】不修改上游 sql/workspace_schema.sql 与其 migration 链（user_version=46）：
 * 本表由本模块在启动时幂等建表（CREATE TABLE IF NOT EXISTS），因此
 * - 不占用上游 user_version 版本号，季度合并上游不会与本文件冲突；
 * - 表结构与上游任何单例表（CHECK(id=1)）无关，天然支持多项目。
 *
 * 设计依据见 docs/INTEGRATION_PLAN.md §3.1 / §4.4：
 * - 它只保存「公告快照 + 引用」，公告正文/线索仍归监测引擎自己的 SQLite；
 * - stage 即用户给定的主脊梁流程（人工判断价值 → 缴费下载 → 上传 → 编写 → 审查 → 导出）。
 */

/** 项目阶段。顺序即流程，UI 按此渲染。 */
const STAGES = [
  'candidate',      // 待判断价值（人工核对）
  'reviewing',      // 评估中
  'discarded',      // 已舍弃
  'approved',       // 确认跟进（准备缴费下载招标文件）
  'tender_uploaded',// 招标文件已上传
  'analyzing',      // 深度分析中
  'drafting',       // 标书编写中
  'checked',        // 合规/废标检查完成
  'exported',       // 已导出
  'won',            // 中标
  'lost',           // 未中
];

const STAGE_LABELS = {
  candidate: '待判断',
  reviewing: '评估中',
  discarded: '已舍弃',
  approved: '已确认跟进',
  tender_uploaded: '招标文件已上传',
  analyzing: '深度分析中',
  drafting: '标书编写中',
  checked: '检查完成',
  exported: '已导出',
  won: '已中标',
  lost: '未中标',
};

function now() {
  return new Date().toISOString();
}

function createBidProjectStore({ db, app }) {
  function ensureSchema() {
    db.exec(`
      CREATE TABLE IF NOT EXISTS bid_project (
        project_id TEXT PRIMARY KEY,
        source_engine TEXT NOT NULL DEFAULT 'bidmonitor',
        source_key TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL,
        url TEXT NOT NULL DEFAULT '',
        notice_type TEXT NOT NULL DEFAULT '',
        region TEXT NOT NULL DEFAULT '',
        published_at TEXT NOT NULL DEFAULT '',
        deadline TEXT NOT NULL DEFAULT '',
        purchaser TEXT NOT NULL DEFAULT '',
        origin_notice_json TEXT NOT NULL DEFAULT '{}',
        stage TEXT NOT NULL DEFAULT 'candidate',
        note TEXT NOT NULL DEFAULT '',
        tender_version_id TEXT NOT NULL DEFAULT '',
        workspace_slot_id TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_bid_project_source_key
        ON bid_project(source_key) WHERE source_key <> '';
      CREATE INDEX IF NOT EXISTS idx_bid_project_stage
        ON bid_project(stage, created_at DESC);
      CREATE TABLE IF NOT EXISTS bid_project_event (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL,
        action TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bid_project_event_project
        ON bid_project_event(project_id, id DESC);
      /* 招标文件版本链：每次人工上传记一条，bid_project.tender_version_id 指向最新。
         markdown_path 保存该版合并后的招标正文快照，供版本间 diff（变更公告影响分析）。 */
      CREATE TABLE IF NOT EXISTS bid_project_tender_version (
        version_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        file_name TEXT NOT NULL DEFAULT '',
        file_names_json TEXT NOT NULL DEFAULT '[]',
        content_hash TEXT NOT NULL DEFAULT '',
        markdown_chars INTEGER NOT NULL DEFAULT 0,
        markdown_path TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'manual-upload',
        note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bid_project_tender_version_project
        ON bid_project_tender_version(project_id, created_at DESC);
      /* 目录节点级失效标记：招标文件改版后，记录哪些章节需要重做。
         不放进去上游 technical_plan_outline_nodes（会破坏季度 rebase），
         用独立表按 project_id + node_id 记录。 */
      CREATE TABLE IF NOT EXISTS bid_project_outline_stale (
        project_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        reason TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        PRIMARY KEY (project_id, node_id)
      );
    `);
  }

  /** 老库补列：CREATE TABLE IF NOT EXISTS 不会给已存在的表加字段。 */
  function ensureTenderMarkdownColumn() {
    try {
      const columns = db.prepare('PRAGMA table_info(bid_project_tender_version)').all();
      if (!columns.some((column) => column.name === 'markdown_path')) {
        db.exec("ALTER TABLE bid_project_tender_version ADD COLUMN markdown_path TEXT NOT NULL DEFAULT ''");
      }
    } catch {
      // 表尚未创建时由 ensureSchema 负责。
    }
  }

  ensureSchema();
  ensureTenderMarkdownColumn();

  /** 版本快照目录：每个项目一个目录，便于人工排查与比对。 */
  function tenderSnapshotDir(projectId) {
    if (!app) return '';
    return path.join(app.getPath('userData'), 'bid-projects', projectId);
  }

  /** 把该版合并后的招标正文落盘，返回相对可用的绝对路径（失败返回空串）。 */
  function writeTenderSnapshot(projectId, versionId, markdown) {
    const dir = tenderSnapshotDir(projectId);
    if (!dir || !markdown) return '';
    try {
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `tender-${versionId}.md`);
      fs.writeFileSync(file, markdown, 'utf-8');
      return file;
    } catch (error) {
      console.warn('[bid-project] 保存招标正文快照失败', error?.message || String(error));
      return '';
    }
  }

  function recordEvent(projectId, action, detail = '') {
    db.prepare('INSERT INTO bid_project_event (project_id, action, detail, created_at) VALUES (?, ?, ?, ?)')
      .run(projectId, action, detail, now());
  }

  function mapRow(row) {
    if (!row) return null;
    let origin = {};
    try {
      origin = JSON.parse(row.origin_notice_json || '{}');
    } catch {
      origin = {};
    }
    return {
      projectId: row.project_id,
      sourceEngine: row.source_engine,
      sourceKey: row.source_key,
      title: row.title,
      url: row.url,
      noticeType: row.notice_type,
      region: row.region,
      publishedAt: row.published_at,
      deadline: row.deadline,
      purchaser: row.purchaser,
      originNotice: origin,
      stage: row.stage,
      stageLabel: STAGE_LABELS[row.stage] || row.stage,
      note: row.note,
      tenderVersionId: row.tender_version_id,
      workspaceSlotId: row.workspace_slot_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /**
   * 由监测引擎的公告建档。同一 source_key 幂等：重复点击不产生第二条，
   * 也不会把用户已经推进的阶段重置回 candidate。
   */
  function createFromNotice({ notice, sourceKey }) {
    if (!notice || typeof notice !== 'object') throw new Error('缺少公告数据');
    const title = String(notice.title || '').trim();
    if (!title) throw new Error('公告标题为空，无法建档');
    const key = String(sourceKey || notice.id || '').trim();
    const timestamp = now();

    if (key) {
      const existing = db.prepare('SELECT * FROM bid_project WHERE source_key = ?').get(key);
      if (existing) return { project: mapRow(existing), created: false };
    }

    const projectId = crypto.randomUUID();
    db.prepare(`
      INSERT INTO bid_project (
        project_id, source_engine, source_key, title, url, notice_type, region,
        published_at, deadline, purchaser, origin_notice_json, stage, note,
        created_at, updated_at
      ) VALUES (?, 'bidmonitor', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'candidate', '', ?, ?)
    `).run(
      projectId,
      key,
      title,
      String(notice.url || ''),
      String(notice.notice_type || ''),
      String(notice.region || ''),
      String(notice.published_at || ''),
      String(notice.deadline || ''),
      String(notice.purchaser || ''),
      JSON.stringify(notice),
      timestamp,
      timestamp,
    );
    recordEvent(projectId, 'create', title);
    return { project: mapRow(db.prepare('SELECT * FROM bid_project WHERE project_id = ?').get(projectId)), created: true };
  }

  function list({ stage = '', q = '', limit = 50, offset = 0 } = {}) {
    const clauses = [];
    const params = {};
    if (stage) {
      clauses.push('stage = @stage');
      params.stage = stage;
    }
    if (q) {
      clauses.push('(title LIKE @like OR purchaser LIKE @like)');
      params.like = `%${q}%`;
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const safeOffset = Math.max(Number(offset) || 0, 0);
    const total = db.prepare(`SELECT count(*) AS n FROM bid_project ${where}`).get(params).n;
    const rows = db.prepare(`
      SELECT * FROM bid_project ${where}
      ORDER BY created_at DESC, project_id DESC
      LIMIT @limit OFFSET @offset
    `).all({ ...params, limit: safeLimit, offset: safeOffset });
    return { total, items: rows.map(mapRow), limit: safeLimit, offset: safeOffset };
  }

  function get(projectId) {
    return mapRow(db.prepare('SELECT * FROM bid_project WHERE project_id = ?').get(projectId));
  }

  function setStage(projectId, stage, note) {
    if (!STAGES.includes(stage)) throw new Error(`未知阶段：${stage}`);
    const current = get(projectId);
    if (!current) throw new Error('项目不存在');
    const nextNote = note === undefined ? current.note : String(note);
    db.prepare('UPDATE bid_project SET stage = ?, note = ?, updated_at = ? WHERE project_id = ?')
      .run(stage, nextNote, now(), projectId);
    recordEvent(projectId, 'stage', `${current.stage} -> ${stage}`);
    return get(projectId);
  }

  function remove(projectId) {
    const current = get(projectId);
    if (!current) return { removed: false };
    db.prepare('DELETE FROM bid_project WHERE project_id = ?').run(projectId);
    recordEvent(projectId, 'delete', current.title);
    return { removed: true };
  }

  function stats() {
    const rows = db.prepare('SELECT stage, count(*) AS n FROM bid_project GROUP BY stage').all();
    const byStage = Object.fromEntries(STAGES.map((stage) => [stage, 0]));
    let total = 0;
    for (const row of rows) {
      byStage[row.stage] = row.n;
      total += row.n;
    }
    return { total, byStage };
  }

  function events(projectId) {
    return db.prepare('SELECT id, action, detail, created_at FROM bid_project_event WHERE project_id = ? ORDER BY id DESC LIMIT 200')
      .all(projectId)
      .map((row) => ({ id: row.id, action: row.action, detail: row.detail, createdAt: row.created_at }));
  }

  /**
   * 记录一次招标文件上传（版本链 + 主档指向最新）。
   * 上传成功同时把阶段推进到 tender_uploaded，避免用户再手动改一次。
   */
  function recordTenderVersion(projectId, payload = {}) {
    const project = get(projectId);
    if (!project) throw new Error('项目不存在');
    const versionId = crypto.randomUUID();
    const fileNames = Array.isArray(payload.fileNames) ? payload.fileNames.map(String) : [];
    const timestamp = now();
    const markdownText = String(payload.markdown || '');
    const markdownPath = writeTenderSnapshot(projectId, versionId, markdownText);
    db.prepare(`
      INSERT INTO bid_project_tender_version (
        version_id, project_id, file_name, file_names_json, content_hash,
        markdown_chars, markdown_path, source, note, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      versionId,
      projectId,
      fileNames[0] || String(payload.fileName || ''),
      JSON.stringify(fileNames),
      String(payload.contentHash || (markdownText ? crypto.createHash('sha256').update(markdownText).digest('hex') : '')),
      Math.max(0, Math.floor(Number(payload.markdownChars) || markdownText.length || 0)),
      markdownPath,
      String(payload.source || 'manual-upload'),
      String(payload.note || ''),
      timestamp,
    );
    db.prepare('UPDATE bid_project SET tender_version_id = ?, stage = ?, updated_at = ? WHERE project_id = ?')
      .run(versionId, 'tender_uploaded', timestamp, projectId);
    recordEvent(projectId, 'tender-upload', fileNames.join(', ') || versionId);
    return { version: getTenderVersion(versionId), project: get(projectId) };
  }

  function getTenderVersion(versionId) {
    const row = db.prepare('SELECT * FROM bid_project_tender_version WHERE version_id = ?').get(versionId);
    return mapTenderVersion(row);
  }

  function listTenderVersions(projectId) {
    return db.prepare('SELECT * FROM bid_project_tender_version WHERE project_id = ? ORDER BY created_at DESC')
      .all(projectId)
      .map(mapTenderVersion);
  }

  /** 标记若干目录节点为失效（招标文件改版后需重做）。 */
  function markNodesStale(projectId, nodes = [], reason = '') {
    const project = get(projectId);
    if (!project) throw new Error('项目不存在');
    const timestamp = now();
    const insert = db.prepare(`
      INSERT INTO bid_project_outline_stale (project_id, node_id, title, reason, created_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(project_id, node_id) DO UPDATE SET title = excluded.title,
        reason = excluded.reason, created_at = excluded.created_at
    `);
    const apply = db.transaction(() => {
      for (const node of nodes) {
        const nodeId = String(node?.nodeId || node?.id || '').trim();
        if (!nodeId) continue;
        insert.run(projectId, nodeId, String(node?.title || ''), String(reason || ''), timestamp);
      }
    });
    apply();
    recordEvent(projectId, 'mark-stale', `${nodes.length} 个章节`);
    return listStaleNodes(projectId);
  }

  function clearStaleNodes(projectId, nodeIds = null) {
    if (Array.isArray(nodeIds) && nodeIds.length) {
      const remove = db.prepare('DELETE FROM bid_project_outline_stale WHERE project_id = ? AND node_id = ?');
      const apply = db.transaction(() => {
        for (const nodeId of nodeIds) remove.run(projectId, String(nodeId));
      });
      apply();
    } else {
      db.prepare('DELETE FROM bid_project_outline_stale WHERE project_id = ?').run(projectId);
    }
    recordEvent(projectId, 'clear-stale', Array.isArray(nodeIds) ? `${nodeIds.length} 个章节` : '全部');
    return listStaleNodes(projectId);
  }

  function listStaleNodes(projectId) {
    return db.prepare('SELECT node_id, title, reason, created_at FROM bid_project_outline_stale WHERE project_id = ? ORDER BY created_at DESC')
      .all(projectId)
      .map((row) => ({
        nodeId: row.node_id,
        title: row.title,
        reason: row.reason,
        createdAt: row.created_at,
      }));
  }

  function mapTenderVersion(row) {    if (!row) return null;
    let fileNames = [];
    try {
      fileNames = JSON.parse(row.file_names_json || '[]');
    } catch {
      fileNames = [];
    }
    return {
      versionId: row.version_id,
      projectId: row.project_id,
      fileName: row.file_name,
      fileNames,
      contentHash: row.content_hash,
      markdownChars: row.markdown_chars,
      markdownPath: row.markdown_path || '',
      source: row.source,
      note: row.note,
      createdAt: row.created_at,
    };
  }

  return {
    createFromNotice, list, get, setStage, remove, stats, events,
    recordTenderVersion, listTenderVersions, getTenderVersion,
    markNodesStale, clearStaleNodes, listStaleNodes,
    STAGES, STAGE_LABELS,
  };
}

module.exports = { createBidProjectStore, STAGES, STAGE_LABELS };
