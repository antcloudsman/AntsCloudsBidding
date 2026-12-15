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

/**
 * P0：缴费状态。
 * - unknown：未确认（老项目默认值，必须先确认才能上传招标文件）
 * - not_required：无需缴费（免费下载/自有渠道）
 * - unpaid：需要缴费但尚未完成
 * - paid：已完成缴费
 */
const FEE_STATUSES = ['unknown', 'not_required', 'unpaid', 'paid'];
const FEE_LABELS = {
  unknown: '缴费待确认',
  not_required: '无需缴费',
  unpaid: '待缴费',
  paid: '已缴费',
};

/** 允许上传招标文件的缴费状态。 */
const FEE_OK_STATUSES = new Set(['not_required', 'paid']);

/**
 * P0：命令式状态机。
 *
 * 每个动作声明：从哪些阶段可以执行、执行后到哪个阶段、额外守卫、写入事件说明。
 * UI 不再直接改 stage，只允许提交这些动作——这样"未缴费不能上传、未上传不能解析"
 * 这类业务规则只有一个实现点。
 */
const ACTION_DEFS = {
  'submit-review': {
    label: '开始评估',
    from: ['candidate'],
    to: 'reviewing',
    detail: (p) => (p.payload?.note ? `开始评估：${p.payload.note}` : '开始评估'),
  },
  approve: {
    label: '确认跟进',
    from: ['candidate', 'reviewing'],
    to: 'approved',
    detail: (p) => (p.payload?.note ? `确认跟进：${p.payload.note}` : '确认跟进'),
  },
  discard: {
    label: '舍弃',
    from: ['candidate', 'reviewing', 'approved'],
    to: 'discarded',
    require: (p) => (String(p.payload?.reason || p.payload?.note || '').trim() ? null : '舍弃必须填写原因'),
    detail: (p) => `舍弃：${String(p.payload?.reason || p.payload?.note || '').trim()}`,
  },
  reopen: {
    label: '重新打开',
    from: ['discarded'],
    to: 'reviewing',
    detail: () => '重新打开为评估中',
  },
  'start-analysis': {
    label: '启动 AI 解析',
    from: ['tender_uploaded'],
    to: 'analyzing',
    require: (p) => (p.project.tenderVersionId ? null : '请先上传招标文件'),
    detail: () => '启动 AI 解析',
  },
  'start-drafting': {
    label: '开始编写',
    from: ['analyzing'],
    to: 'drafting',
    detail: () => '进入标书编写',
  },
  'mark-checked': {
    label: '检查完成',
    from: ['drafting'],
    to: 'checked',
    detail: (p) => (p.payload?.note ? `检查完成：${p.payload.note}` : '检查完成'),
  },
  'mark-won': {
    label: '登记中标',
    from: ['exported', 'checked'],
    to: 'won',
    detail: () => '登记中标',
  },
  'mark-lost': {
    label: '登记未中',
    from: ['exported', 'checked'],
    to: 'lost',
    detail: () => '登记未中标',
  },
};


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
      /* 导出产物：每次成功导出记一条，绑定项目 + 槽位 + 招标文件版本 + 文件哈希。
         这是「导出可追溯」与「检查门禁」的落地依据。 */
      CREATE TABLE IF NOT EXISTS bid_project_export (
        artifact_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        workspace_slot_id TEXT NOT NULL DEFAULT '',
        tender_version_id TEXT NOT NULL DEFAULT '',
        template_id TEXT NOT NULL DEFAULT '',
        file_path TEXT NOT NULL DEFAULT '',
        file_hash TEXT NOT NULL DEFAULT '',
        file_bytes INTEGER NOT NULL DEFAULT 0,
        note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bid_project_export_project
        ON bid_project_export(project_id, created_at DESC);
      /* P3：检查报告（一次检查一条）与问题（可标记已修复/可接受）。
         导出与「检查完成」都要过这张表的门禁。 */
      CREATE TABLE IF NOT EXISTS bid_check_run (
        run_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        check_type TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pass',
        issue_total INTEGER NOT NULL DEFAULT 0,
        issue_high INTEGER NOT NULL DEFAULT 0,
        issue_medium INTEGER NOT NULL DEFAULT 0,
        issue_low INTEGER NOT NULL DEFAULT 0,
        summary_json TEXT NOT NULL DEFAULT '{}',
        note TEXT NOT NULL DEFAULT '',
        /* 该次检查针对的招标文件版本；换版后旧记录自动失效（见 checkGate）。 */
        tender_version_id TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bid_check_run_project
        ON bid_check_run(project_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS bid_check_issue (
        issue_id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        check_type TEXT NOT NULL,
        severity TEXT NOT NULL DEFAULT 'medium',
        title TEXT NOT NULL DEFAULT '',
        detail TEXT NOT NULL DEFAULT '',
        resolution TEXT NOT NULL DEFAULT 'open',
        decided_at TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bid_check_issue_project
        ON bid_check_issue(project_id, severity, resolution);
    `);
  }

  /**
   * 老库补列：CREATE TABLE IF NOT EXISTS 不会给已存在的表加字段。
   * 统一走这里，避免每加一个字段就写一遍 PRAGMA 判断。
   */
  function ensureColumn(table, column, definition) {
    try {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all();
      if (!columns.length) return; // 表还没建，交给 ensureSchema
      if (!columns.some((item) => item.name === column)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
      }
    } catch {
      // 补列失败不应阻断启动；后续读不到该列时按默认值处理。
    }
  }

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
  // P0：缴费状态、审核意见、审核时间——命令式状态机的判据字段。
  ensureColumn('bid_project', 'fee_status', "TEXT NOT NULL DEFAULT 'unknown'");
  ensureColumn('bid_project', 'review_note', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('bid_project', 'reviewed_at', "TEXT NOT NULL DEFAULT ''");
  // P3：必查项（JSON 数组），留空则用默认三类检查。
  ensureColumn('bid_project', 'required_checks_json', "TEXT NOT NULL DEFAULT '[]'");
  // P3：检查记录绑定招标文件版本（老库补列），换版后旧记录不再满足门禁。
  ensureColumn('bid_check_run', 'tender_version_id', "TEXT NOT NULL DEFAULT ''");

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
      feeStatus: row.fee_status || 'unknown',
      feeStatusLabel: FEE_LABELS[row.fee_status] || FEE_LABELS.unknown,
      reviewNote: row.review_note || '',
      /** P3：项目级必查项（空数组表示用默认三类） */
      requiredChecks: (() => {
        try {
          const list = JSON.parse(row.required_checks_json || '[]');
          return Array.isArray(list) ? list : [];
        } catch {
          return [];
        }
      })(),
      reviewedAt: row.reviewed_at || '',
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
  /** P0：设置缴费状态。老项目 'unknown' 必须先确认，才能上传招标文件。 */
  function setFeeStatus(projectId, status) {
    if (!FEE_STATUSES.includes(status)) throw new Error(`未知缴费状态：${status}`);
    const current = get(projectId);
    if (!current) throw new Error('项目不存在');
    db.prepare('UPDATE bid_project SET fee_status = ?, updated_at = ? WHERE project_id = ?')
      .run(status, now(), projectId);
    recordEvent(projectId, 'fee', `${current.feeStatus} -> ${status}`);
    return get(projectId);
  }

  /** 写审核意见（不改变阶段）。 */
  function setReviewNote(projectId, note) {
    const current = get(projectId);
    if (!current) throw new Error('项目不存在');
    const text = String(note || '');
    db.prepare('UPDATE bid_project SET review_note = ?, reviewed_at = ?, updated_at = ? WHERE project_id = ?')
      .run(text, now(), now(), projectId);
    recordEvent(projectId, 'review-note', text.slice(0, 120));
    return get(projectId);
  }

  /** 绑定工作区槽位（由 projectWorkspaceService 调用，保证项目与槽位一一对应）。 */
  function setWorkspaceSlot(projectId, slotId) {
    const current = get(projectId);
    if (!current) throw new Error('项目不存在');
    const value = String(slotId || '');
    db.prepare('UPDATE bid_project SET workspace_slot_id = ?, updated_at = ? WHERE project_id = ?')
      .run(value, now(), projectId);
    return get(projectId);
  }

  /** 当前阶段可执行的动作（供 UI 渲染按钮，避免前后端各写一套规则）。 */
  function allowedActions(projectId) {
    const project = get(projectId);
    if (!project) return [];
    const uploadBlocked = !FEE_OK_STATUSES.has(project.feeStatus);
    return Object.entries(ACTION_DEFS)
      .filter(([, def]) => def.from.includes(project.stage))
      .map(([action, def]) => {
        let blockedReason = '';
        try {
          const error = def.require ? def.require({ project, payload: {} }) : null;
          if (error) blockedReason = error;
        } catch {
          blockedReason = '前置条件校验失败';
        }
        if (action === 'start-analysis' && uploadBlocked) blockedReason = '';
        return {
          action,
          label: def.label,
          to: def.to,
          blocked: Boolean(blockedReason),
          blockedReason,
        };
      });
  }

  /**
   * P0：执行一个状态机动作。
   * 除 upload/export 两个由各自链路内部推进的动作外，所有阶段变化都必须经过这里。
   */
  function transition(projectId, action, payload = {}) {
    const project = get(projectId);
    if (!project) throw new Error('项目不存在');
    const def = ACTION_DEFS[action];
    if (!def) throw new Error(`未知动作：${action}`);
    if (!def.from.includes(project.stage)) {
      throw new Error(`当前阶段「${STAGE_LABELS[project.stage] || project.stage}」不能执行「${def.label}」`);
    }
    const requirement = def.require ? def.require({ project, payload }) : null;
    if (requirement) throw new Error(requirement);

    // P3 门禁：标记"检查完成"必须真的通过检查门禁，而不是点一下就算完成。
    if (action === 'mark-checked') {
      const gate = checkGate(projectId);
      if (!gate.ok) {
        const parts = [];
        if (gate.missing.length) parts.push(`缺少检查：${gate.missing.map((item) => item.label).join('、')}`);
        if (gate.failed.length) parts.push(`检查未通过：${gate.failed.map((item) => item.label).join('、')}`);
        if (gate.blocking.length) parts.push(`有 ${gate.blocking.length} 个高风险问题未处理`);
        throw new Error(`还不能标记检查完成：${parts.join('；')}`);
      }
    }

    const note = payload && typeof payload.note === 'string' ? payload.note : undefined;
    const timestamp = now();
    if (note !== undefined) {
      db.prepare('UPDATE bid_project SET stage = ?, note = ?, review_note = ?, reviewed_at = ?, updated_at = ? WHERE project_id = ?')
        .run(def.to, note, note, timestamp, timestamp, projectId);
    } else if (action === 'discard') {
      db.prepare('UPDATE bid_project SET stage = ?, review_note = ?, reviewed_at = ?, updated_at = ? WHERE project_id = ?')
        .run(def.to, String(payload.reason || payload.note || ''), timestamp, timestamp, projectId);
    } else {
      db.prepare('UPDATE bid_project SET stage = ?, updated_at = ? WHERE project_id = ?')
        .run(def.to, timestamp, projectId);
    }
    recordEvent(projectId, `action:${action}`, def.detail({ project, payload }));
    return get(projectId);
  }

  /**
   * 上传招标文件时的守卫：必须是「已确认跟进」且缴费状态允许。
   * 放在 store 层，避免任何调用方绕过（IPC、批处理、脚本都一样）。
   */
  function assertTenderUploadAllowed(projectId) {
    const project = get(projectId);
    if (!project) throw new Error('项目不存在');
    if (!FEE_OK_STATUSES.has(project.feeStatus)) {
      const error = new Error(
        project.feeStatus === 'unpaid'
          ? '该项目标记为「待缴费」，请先完成缴费并登记后再上传招标文件'
          : '请先确认该项目的缴费状态（已缴费 / 无需缴费）后再上传招标文件',
      );
      error.code = 'FEE_NOT_READY';
      throw error;
    }
    if (!['approved', 'tender_uploaded', 'analyzing', 'drafting', 'checked', 'exported'].includes(project.stage)) {
      const error = new Error(`当前阶段「${STAGE_LABELS[project.stage] || project.stage}」不能上传招标文件，请先确认跟进`);
      error.code = 'STAGE_NOT_READY';
      throw error;
    }
    return project;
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

  /**
   * 删除项目：主表 + 全部子表 + 招标正文快照目录，一次清干净。
   *
   * 早期只删主表，留下事件/版本链/产物/检查记录/问题的孤儿行（复审 M-2 实测 137/15/10/29/92 条），
   * 还会把"删除事件"写到已不存在的项目上。这里改为事务内级联，事件先写后删。
   */
  function remove(projectId) {
    const current = get(projectId);
    if (!current) return { removed: false };
    const tables = [
      'bid_project_event',
      'bid_project_tender_version',
      'bid_project_export',
      'bid_check_run',
      'bid_check_issue',
      'bid_project_outline_stale',
    ];
    const apply = db.transaction(() => {
      // 先留一条删除痕迹所在的审计信息无法保留（项目已删），因此按调用方传入的返回值说明即可。
      for (const table of tables) {
        db.prepare(`DELETE FROM ${table} WHERE project_id = ?`).run(projectId);
      }
      db.prepare('DELETE FROM bid_project WHERE project_id = ?').run(projectId);
    });
    apply();
    // 招标正文快照目录（userData/bid-projects/<projectId>）同步清理
    const dir = tenderSnapshotDir(projectId);
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (error) {
        console.warn('[bid-project] 删除招标快照目录失败', error?.message || String(error));
      }
    }
    return { removed: true, title: current.title };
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

  /**
   * 列表页聚合数据：一次返回每个项目的失效章节数 / 版本数 / 产物数 / 可执行动作。
   *
   * 之前前端为每个项目分别调 4 个通道（4×N 次 IPC，50 个项目时 200 次，复审 M-5）。
   * 这里在本进程内用 3 条 GROUP BY 查询 + 内存计算动作，IPC 从 4×N 降到 1。
   */
  function listWithSummary(query = {}) {
    const page = list(query);
    const ids = page.items.map((item) => item.projectId);
    if (!ids.length) return { ...page, summaries: {} };
    const placeholders = ids.map(() => '?').join(',');
    const countByProject = (sql) => {
      const rows = db.prepare(sql).all(...ids);
      return new Map(rows.map((row) => [row.project_id, row.n]));
    };
    const staleCounts = countByProject(
      `SELECT project_id, count(*) AS n FROM bid_project_outline_stale WHERE project_id IN (${placeholders}) GROUP BY project_id`,
    );
    const versionCounts = countByProject(
      `SELECT project_id, count(*) AS n FROM bid_project_tender_version WHERE project_id IN (${placeholders}) GROUP BY project_id`,
    );
    const artifactCounts = countByProject(
      `SELECT project_id, count(*) AS n FROM bid_project_export WHERE project_id IN (${placeholders}) GROUP BY project_id`,
    );
    const summaries = {};
    for (const project of page.items) {
      summaries[project.projectId] = {
        staleCount: staleCounts.get(project.projectId) || 0,
        versionCount: versionCounts.get(project.projectId) || 0,
        artifactCount: artifactCounts.get(project.projectId) || 0,
        actions: allowedActions(project.projectId),
      };
    }
    return { ...page, summaries };
  }

  /* ================= P3：检查报告与导出门禁 ================= */

  /** 默认必查项：暗标合规、废标项、查重。可按项目覆盖。 */
  const DEFAULT_REQUIRED_CHECKS = ['blind', 'rejection', 'duplicate'];
  const CHECK_TYPE_LABELS = {
    blind: '暗标合规',
    rejection: '废标项',
    duplicate: '查重',
    typo: '错别字',
    logic: '逻辑谬误',
  };
  const SEVERITY_LABELS = { high: '高', medium: '中', low: '低' };

  function requiredChecks(project) {
    // 读 mapRow 映射后的字段（早期版本误读 requiredChecksJson，导致项目级配置永远不生效）
    const list = Array.isArray(project?.requiredChecks) ? project.requiredChecks : [];
    return list.length ? list : DEFAULT_REQUIRED_CHECKS;
  }

  /**
   * 记录一次检查结果。issues: [{ severity, title, detail }]
   * 判定：无问题 → pass；有问题 → issues；显式失败 → failed。
   */
  function recordCheckRun(projectId, payload = {}) {
    const project = get(projectId);
    if (!project) throw new Error('项目不存在');
    const checkType = String(payload.checkType || '').trim();
    if (!checkType) throw new Error('缺少检查类型');
    const issues = Array.isArray(payload.issues) ? payload.issues : [];
    const count = (severity) => issues.filter((item) => String(item?.severity || 'medium') === severity).length;
    const high = count('high');
    const medium = count('medium');
    const low = count('low');
    const status = payload.failed ? 'failed' : issues.length ? 'issues' : 'pass';
    const runId = crypto.randomUUID();
    const timestamp = now();
    // 绑定当前招标文件版本：换版后该记录不再满足门禁（见 checkGate）。
    const tenderVersionId = String(project.tenderVersionId || '');
    const insertRun = db.prepare(`
      INSERT INTO bid_check_run (run_id, project_id, check_type, status, issue_total, issue_high,
        issue_medium, issue_low, summary_json, note, tender_version_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertIssue = db.prepare(`
      INSERT INTO bid_check_issue (issue_id, run_id, project_id, check_type, severity, title, detail,
        resolution, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?)
    `);
    const apply = db.transaction(() => {
      insertRun.run(
        runId, projectId, checkType, status, issues.length, high, medium, low,
        JSON.stringify(payload.summary || {}), String(payload.note || ''), tenderVersionId, timestamp,
      );
      for (const issue of issues) {
        insertIssue.run(
          crypto.randomUUID(), runId, projectId, checkType,
          String(issue?.severity || 'medium'), String(issue?.title || ''), String(issue?.detail || ''), timestamp,
        );
      }
    });
    apply();
    recordEvent(projectId, `check:${checkType}`, `${status}（高 ${high} / 中 ${medium} / 低 ${low}${tenderVersionId ? `，版本 ${tenderVersionId.slice(0, 8)}` : ''}）`);
    return { run: mapCheckRun(db.prepare('SELECT * FROM bid_check_run WHERE run_id=?').get(runId)), gate: checkGate(projectId) };
  }

  function listCheckRuns(projectId) {
    return db.prepare('SELECT * FROM bid_check_run WHERE project_id=? ORDER BY created_at DESC')
      .all(projectId)
      .map(mapCheckRun);
  }

  function listCheckIssues(projectId, { resolution = '' } = {}) {
    const rows = resolution
      ? db.prepare('SELECT * FROM bid_check_issue WHERE project_id=? AND resolution=? ORDER BY severity DESC, created_at DESC').all(projectId, resolution)
      : db.prepare('SELECT * FROM bid_check_issue WHERE project_id=? ORDER BY severity DESC, created_at DESC').all(projectId);
    return rows.map(mapCheckIssue);
  }

  /** 标记问题处理结论：fixed（已修复）/ accepted（确认可接受）/ open（待处理）。 */
  function resolveCheckIssue(issueId, resolution, note = '') {
    if (!['open', 'fixed', 'accepted'].includes(resolution)) throw new Error(`未知处理结论：${resolution}`);
    const row = db.prepare('SELECT * FROM bid_check_issue WHERE issue_id=?').get(issueId);
    if (!row) throw new Error('问题不存在');
    db.prepare('UPDATE bid_check_issue SET resolution=?, decided_at=? WHERE issue_id=?')
      .run(resolution, now(), issueId);
    if (note) recordEvent(row.project_id, 'check-issue', `${issueId.slice(0, 8)} → ${resolution}：${note}`);
    return { issue: mapCheckIssue(db.prepare('SELECT * FROM bid_check_issue WHERE issue_id=?').get(issueId)), gate: checkGate(row.project_id) };
  }

  function mapCheckRun(row) {
    if (!row) return null;
    let summary = {};
    try {
      summary = JSON.parse(row.summary_json || '{}');
    } catch {
      summary = {};
    }
    return {
      runId: row.run_id,
      projectId: row.project_id,
      checkType: row.check_type,
      checkLabel: CHECK_TYPE_LABELS[row.check_type] || row.check_type,
      status: row.status,
      issueTotal: row.issue_total,
      issueHigh: row.issue_high,
      issueMedium: row.issue_medium,
      issueLow: row.issue_low,
      summary,
      note: row.note,
      tenderVersionId: row.tender_version_id || '',
      createdAt: row.created_at,
    };
  }

  function mapCheckIssue(row) {
    if (!row) return null;
    return {
      issueId: row.issue_id,
      runId: row.run_id,
      projectId: row.project_id,
      checkType: row.check_type,
      checkLabel: CHECK_TYPE_LABELS[row.check_type] || row.check_type,
      severity: row.severity,
      severityLabel: SEVERITY_LABELS[row.severity] || row.severity,
      title: row.title,
      detail: row.detail,
      resolution: row.resolution,
      decidedAt: row.decided_at,
      createdAt: row.created_at,
    };
  }

  /**
   * 导出门禁：
   * - 必查项每类都必须有**针对当前招标文件版本**的最新一次成功记录；
   * - 不允许该次记录里存在"高风险且未处理"的问题；
   * - 其余等级问题允许存在（已由人判断）。
   *
   * 两条关键规则（此前缺失，导致门禁失真）：
   * 1. **版本绑定**：换版后旧记录视为过期（stale），必须在新版本上重跑；
   * 2. **只看最新一次**：同类检查重跑后，只有该次产生的问题参与判定。
   *    历史问题保留用于审计，但不再阻塞——否则"修完重跑"永远过不了门禁。
   */
  function checkGate(projectId) {
    const project = get(projectId);
    if (!project) throw new Error('项目不存在');
    const required = requiredChecks(project);
    const currentVersionId = String(project.tenderVersionId || '');
    // 倒序扫一遍，得到「每类在当前版本下的最新一次」
    const runs = db.prepare('SELECT * FROM bid_check_run WHERE project_id=? ORDER BY created_at DESC, rowid DESC')
      .all(projectId);
    const latestByType = new Map();
    const latestAnyVersion = new Map();
    for (const row of runs) {
      const run = mapCheckRun(row);
      if (!latestAnyVersion.has(run.checkType)) latestAnyVersion.set(run.checkType, run);
      const runVersion = String(row.tender_version_id || '');
      if (runVersion !== currentVersionId) continue;
      if (!latestByType.has(run.checkType)) latestByType.set(run.checkType, run);
    }
    const missing = [];
    const failed = [];
    for (const type of required) {
      const run = latestByType.get(type);
      if (!run) {
        // 有记录但不属于当前版本 → 标记为"换版后需重检"，与"从未检查"区分开
        const staleRun = latestAnyVersion.get(type);
        missing.push({
          type,
          label: CHECK_TYPE_LABELS[type] || type,
          reason: staleRun ? 'stale-version' : 'not-run',
          staleRunId: staleRun?.runId || '',
        });
      } else if (run.status === 'failed') {
        failed.push({ type, label: CHECK_TYPE_LABELS[type] || type, runId: run.runId });
      }
    }
    // 只取"当前版本下每类最新一次"的问题；历史 run 的问题仅作审计保留
    const liveRunIds = [...latestByType.values()].map((run) => run.runId);
    const liveIssues = liveRunIds.length
      ? db.prepare(`SELECT * FROM bid_check_issue WHERE run_id IN (${liveRunIds.map(() => '?').join(',')})`)
        .all(...liveRunIds)
        .map(mapCheckIssue)
      : [];
    const blocking = liveIssues.filter((issue) => issue.severity === 'high' && issue.resolution === 'open');
    const pendingMedium = liveIssues.filter(
      (issue) => (issue.severity === 'medium' || issue.severity === 'low') && issue.resolution === 'open',
    ).length;
    return {
      ok: missing.length === 0 && failed.length === 0 && blocking.length === 0,
      required: required.map((type) => ({ type, label: CHECK_TYPE_LABELS[type] || type })),
      missing,
      failed,
      blocking,
      pendingMedium,
      runs: latestByType.size,
      tenderVersionId: currentVersionId,
    };
  }

  function setRequiredChecks(projectId, types) {
    const project = get(projectId);
    if (!project) throw new Error('项目不存在');
    const list = Array.isArray(types) ? types.map(String).filter((item) => item && CHECK_TYPE_LABELS[item]) : [];
    db.prepare('UPDATE bid_project SET required_checks_json=?, updated_at=? WHERE project_id=?')
      .run(JSON.stringify(list), now(), projectId);
    recordEvent(projectId, 'required-checks', list.join(',') || '默认');
    return get(projectId);
  }
  function events(projectId) {
    return db.prepare('SELECT id, action, detail, created_at FROM bid_project_event WHERE project_id = ? ORDER BY id DESC LIMIT 200')
      .all(projectId)
      .map((row) => ({ id: row.id, action: row.action, detail: row.detail, createdAt: row.created_at }));
  }

/**
 * 计算文件的 sha256。
 *
 * 用流式读取而不是 `readFileSync`：数百页标书可达几十 MB，
 * 整文件进内存会顶高主进程内存（复审 M-7）。
 * 另外**不接受调用方传入的哈希**——产物哈希是审计依据，必须由磁盘内容算出（复审 N-6）。
 */
function hashFileSha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/** 记录一次导出产物并推进到 exported（仅供导出成功回写调用）。 */
async function recordExportArtifact(projectId, payload = {}) {
  const project = get(projectId);
  if (!project) throw new Error('项目不存在');
  if (!project.tenderVersionId) throw new Error('尚未上传招标文件，不能登记导出产物');
  const filePath = String(payload.filePath || payload.path || '').trim();
  if (!filePath) throw new Error('缺少导出文件路径');
  // 产物必须指向真实文件：否则会留下"记录说导出成功、磁盘上没有文件"的假记录。
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    const error = new Error(`导出文件不存在，无法登记产物：${filePath}`);
    error.code = 'FILE_NOT_FOUND';
    throw error;
  }
  if (!stat.isFile()) throw new Error(`导出路径不是文件：${filePath}`);
  if (stat.size <= 0) throw new Error(`导出文件为空，无法登记产物：${filePath}`);
  let hash = '';
  try {
    hash = await hashFileSha256(filePath);
  } catch (error) {
    // 读不到内容就无法证明产物完整性；此时拒绝登记，避免出现无法校验的产物。
    const failure = new Error(`读取导出文件失败，无法登记产物：${error?.message || error}`);
    failure.code = 'FILE_UNREADABLE';
    throw failure;
  }
  const bytes = stat.size;
  // P3 门禁：导出前必须通过检查门禁；不允许静默带病导出。
  const gate = checkGate(projectId);
  const overrideReason = String(payload.overrideReason || '').trim();
  if (!gate.ok && !overrideReason) {
    const parts = [];
    if (gate.missing.length) parts.push(`缺少检查：${gate.missing.map((item) => item.label).join('、')}`);
    if (gate.failed.length) parts.push(`检查未通过：${gate.failed.map((item) => item.label).join('、')}`);
    if (gate.blocking.length) parts.push(`有 ${gate.blocking.length} 个高风险问题未处理`);
    const error = new Error(`检查未通过，已阻止导出：${parts.join('；')}。如确需导出，请填写跳过原因。`);
    error.code = 'CHECK_GATE_BLOCKED';
    throw error;
  }
  const artifactId = crypto.randomUUID();
  const timestamp = now();
  db.prepare(`
    INSERT INTO bid_project_export (
      artifact_id, project_id, workspace_slot_id, tender_version_id, template_id,
      file_path, file_hash, file_bytes, note, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    artifactId,
    projectId,
    String(project.workspaceSlotId || ''),
    String(project.tenderVersionId || ''),
    String(payload.templateId || ''),
    filePath,
    hash,
    bytes,
    String(payload.note || '') || (overrideReason ? `跳过检查门禁：${overrideReason}` : ''),
    timestamp,
  );
  db.prepare('UPDATE bid_project SET stage = ?, updated_at = ? WHERE project_id = ?')
    .run('exported', timestamp, projectId);
  recordEvent(projectId, 'export', `${path.basename(filePath)}${hash ? ` sha256=${hash.slice(0, 12)}…` : ''}`);
  if (!gate.ok && overrideReason) {
    recordEvent(projectId, 'export-override', overrideReason);
  }
  return { artifact: getExportArtifact(artifactId), project: get(projectId) };
}

function getExportArtifact(artifactId) {
  const row = db.prepare('SELECT * FROM bid_project_export WHERE artifact_id = ?').get(artifactId);
  return mapExportArtifact(row);
}

function listExportArtifacts(projectId) {
  return db.prepare('SELECT * FROM bid_project_export WHERE project_id = ? ORDER BY created_at DESC')
    .all(projectId)
    .map(mapExportArtifact);
}

function mapExportArtifact(row) {
  if (!row) return null;
  return {
    artifactId: row.artifact_id,
    projectId: row.project_id,
    workspaceSlotId: row.workspace_slot_id,
    tenderVersionId: row.tender_version_id,
    templateId: row.template_id,
    filePath: row.file_path,
    fileHash: row.file_hash,
    fileBytes: row.file_bytes,
    note: row.note,
    createdAt: row.created_at,
  };
}

function now() {
  return new Date().toISOString();
}

  /**
   * 记录一次招标文件上传（版本链 + 主档指向最新）。
   * 上传成功同时把阶段推进到 tender_uploaded，避免用户再手动改一次。
   */
  function recordTenderVersion(projectId, payload = {}) {
    // P0 守卫：未确认缴费 / 未确认跟进时不允许上传（任何调用方都绕不过去）
    const project = assertTenderUploadAllowed(projectId);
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

  /** 列出「项目 -> 工作区槽位」绑定，供存档页避免动到项目数据（N-3）。 */
  function listBoundSlots() {
    return db.prepare(
      "SELECT project_id, workspace_slot_id, title FROM bid_project WHERE workspace_slot_id != ''",
    ).all().map((row) => ({
      projectId: row.project_id,
      slotId: row.workspace_slot_id,
      projectTitle: row.title,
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
    createFromNotice, list, listWithSummary, get, setStage, remove, stats, events,
    recordTenderVersion, listTenderVersions, getTenderVersion,
    setFeeStatus, setReviewNote, setWorkspaceSlot, allowedActions, transition,
    assertTenderUploadAllowed, recordExportArtifact, listExportArtifacts, getExportArtifact,
    recordCheckRun, listCheckRuns, listCheckIssues, resolveCheckIssue, checkGate, setRequiredChecks,
    DEFAULT_REQUIRED_CHECKS, CHECK_TYPE_LABELS,
    FEE_STATUSES, FEE_LABELS, ACTION_DEFS,
    markNodesStale, clearStaleNodes, listStaleNodes, listBoundSlots,
    STAGES, STAGE_LABELS,
  };
}

module.exports = { createBidProjectStore, STAGES, STAGE_LABELS };
