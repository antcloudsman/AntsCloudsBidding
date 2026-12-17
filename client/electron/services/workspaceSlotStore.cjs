/**
 * 投标项目「存档槽位」（workspace slot）。
 *
 * 背景：上游把投标工作区做成单例——technical_plan_* 系列表大量是 `id = 1` 单行，
 * 正文/图片/招标文件也存在固定目录里，所以同一时间只有一个项目能存在于工作区。
 * 详见 docs/INTEGRATION_PLAN.md §4.4。
 *
 * 本模块提供最小可用的槽位能力：
 *   save(slotId)  把当前工作区的表行 + 相关文件目录整体快照到一个槽位
 *   load(slotId)  清空当前工作区，再写入该槽位的行与文件
 *   list()        列出已有槽位（含项目名、时间、体量）
 *   remove(slotId) 删除槽位
 *
 * 设计要点：
 * - **表行按行快照为 JSON**，INSERT 时按快照里的列名动态构造，避免与上游表结构演进耦合；
 * - **文件用「复制到临时目录 → 替换」**，避免中途失败留下半套文件；
 * - 恢复期间临时关闭外键（outline_nodes 自引用父子关系不保证插入顺序）；
 * - 槽位目录：`<userData>/workspace-slots/<slotId>/`
 *     manifest.json   槽位元信息
 *     db.json         各表行数据
 *     files/technical-plan/   招标与模板相关文件
 *     files/agent-task/       正文/图片工作区（Pi 任务根目录）
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { getTechnicalPlanDir } = require('../utils/paths.cjs');
const { getPersistentAgentTaskPaths } = require('./pi/piPersistentTaskStore.cjs');
const { CONTENT_GENERATION_AGENT_TASK_KEY } = require('./contentGenerationAgent.cjs');

/** 需要整体快照的表。technical_plan_tasks / task_logs 是运行态，不入槽位。 */
const SLOT_TABLES = [
  'technical_plan_meta',
  'technical_plan_generation_config',
  'technical_plan_generation_bid_tasks',
  'technical_plan_generation_reference_docs',
  'technical_plan_bid_items',
  'technical_plan_outline_nodes',
  'technical_plan_content_sections',
  'technical_plan_content_plans',
  'technical_plan_global_fact_groups',
  /**
   * 任务状态必须随项目快照，否则切项目后会把上一个项目的
   * 「目录生成/正文生成/事实生成/文档调整」状态带进新项目（复审 M-1）。
   */
  'technical_plan_tasks',
];

const MANIFEST_FILE = 'manifest.json';
const DB_FILE = 'db.json';
const FILES_DIR = 'files';

function nowIso() {
  return new Date().toISOString();
}

function safeSlotId(value) {
  const text = String(value || '').trim();
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(text)) {
    throw new Error('槽位标识只能包含字母、数字、点、下划线和连字符，长度 1-64');
  }
  /**
   * 拒绝 `.` 与 `..`：正则是逐字符校验，二者都能通过，
   * 但 path.join(rootDir, '..') 会解析到 rootDir 的上一级（即 userData），
   * 而 remove()/save() 对该路径做递归删除 —— 等于能删掉整个用户数据目录。
   */
  if (text === '.' || text === '..') {
    throw new Error('槽位标识不能是当前目录或上级目录');
  }
  return text;
}

function dirSize(dir) {
  let total = 0;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += dirSize(full);
    else if (entry.isFile()) {
      try {
        total += fs.statSync(full).size;
      } catch {
        // 单个文件读不到不影响总量统计。
      }
    }
  }
  return total;
}

/** 复制目录；源不存在时跳过（视为空工作区）。 */
function copyDirIfExists(source, target) {
  if (!fs.existsSync(source)) return false;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.cpSync(source, target, { recursive: true, force: true });
  return true;
}

function createWorkspaceSlotStore({ app, db }) {
  const rootDir = path.join(app.getPath('userData'), 'workspace-slots');

  function slotDir(slotId) {
    const dir = path.join(rootDir, safeSlotId(slotId));
    // 双保险：即使以后放开字符集，也不允许解析到槽位根目录之外。
    const resolvedRoot = path.resolve(rootDir);
    const resolved = path.resolve(dir);
    if (resolved !== resolvedRoot && !resolved.startsWith(`${resolvedRoot}${path.sep}`)) {
      throw new Error('槽位目录超出允许范围');
    }
    if (resolved === resolvedRoot) {
      throw new Error('槽位目录不能是槽位根目录本身');
    }
    return dir;
  }

  const CURRENT_FILE = path.join(rootDir, 'current.json');

  /** 判断槽位是否存在（用于"项目已有档则加载，没有则新建"）。 */
  function exists(slotId) {
    try {
      return fs.existsSync(path.join(slotDir(slotId), MANIFEST_FILE));
    } catch {
      return false;
    }
  }

  /**
   * 当前工作区归属。项目切换时必须先保存旧槽位再加载新槽位，
   * 因此需要一个持久化的"当前槽位"标记，而不是每次靠猜测。
   */
  function getCurrent() {
    try {
      return JSON.parse(fs.readFileSync(CURRENT_FILE, 'utf-8'));
    } catch {
      return null;
    }
  }

  function setCurrent(slotId, projectId = '') {
    try {
      fs.mkdirSync(rootDir, { recursive: true });
      const record = { slotId: String(slotId || ''), projectId: String(projectId || ''), at: nowIso() };
      fs.writeFileSync(CURRENT_FILE, JSON.stringify(record, null, 2), 'utf-8');
      return record;
    } catch (error) {
      console.warn('[workspace-slot] 记录当前槽位失败', error?.message || String(error));
      return null;
    }
  }
  function readManifest(slotId) {
    try {
      return JSON.parse(fs.readFileSync(path.join(slotDir(slotId), MANIFEST_FILE), 'utf-8'));
    } catch {
      return null;
    }
  }

  /** 读取当前工作区的项目名，用于槽位显示。 */
  function readCurrentProjectLabel() {
    try {
      const row = db.prepare('SELECT outline_project_name FROM technical_plan_meta WHERE id = 1').get();
      if (row?.outline_project_name) return String(row.outline_project_name);
    } catch {
      // 表不存在或字段缺失时退回默认名。
    }
    return '未命名项目';
  }

  function snapshotTables() {
    const payload = {};
    for (const table of SLOT_TABLES) {
      try {
        payload[table] = db.prepare(`SELECT * FROM ${table}`).all();
      } catch {
        payload[table] = [];
      }
    }
    return payload;
  }

  /** 保存当前工作区到槽位，同 id 覆盖。 */
  function save(slotId, options = {}) {
    const id = safeSlotId(slotId);
    const target = slotDir(id);
    const staging = path.join(rootDir, `.staging-${crypto.randomUUID()}`);

    fs.mkdirSync(staging, { recursive: true });
    try {
      fs.writeFileSync(path.join(staging, DB_FILE), JSON.stringify(snapshotTables()), 'utf-8');

      const filesRoot = path.join(staging, FILES_DIR);
      const technicalPlanSource = getTechnicalPlanDir(app);
      const agentTaskSource = getPersistentAgentTaskPaths(app, CONTENT_GENERATION_AGENT_TASK_KEY).taskRoot;
      const hasPlan = copyDirIfExists(technicalPlanSource, path.join(filesRoot, 'technical-plan'));
      const hasAgent = copyDirIfExists(agentTaskSource, path.join(filesRoot, 'agent-task'));

      const manifest = {
        slotId: id,
        name: String(options.name || '').trim() || readCurrentProjectLabel(),
        savedAt: nowIso(),
        tables: SLOT_TABLES.length,
        hasTechnicalPlanFiles: hasPlan,
        hasAgentTaskFiles: hasAgent,
        bytes: dirSize(staging),
        note: String(options.note || ''),
      };
      fs.writeFileSync(path.join(staging, MANIFEST_FILE), JSON.stringify(manifest, null, 2), 'utf-8');

      /**
       * S4-7：覆盖保存不能“先删旧目录再改名”。改名失败（被杀毒/索引占用、权限、磁盘问题）时
       * 旧存档与新存档会同时丢失。改为：旧目录先改名为隐藏备份 → staging 改名为正式目录；
       * 成功后再异步删除备份；失败则把备份改回原位，旧存档完好。
       */
      const backup = path.join(rootDir, `.replaced-${id}-${crypto.randomUUID()}`);
      let movedOld = false;
      try {
        if (fs.existsSync(target)) {
          fs.renameSync(target, backup);
          movedOld = true;
        }
        fs.renameSync(staging, target);
      } catch (renameError) {
        if (movedOld) {
          try {
            if (!fs.existsSync(target)) fs.renameSync(backup, target);
          } catch {
            // 还原失败保留备份目录（list() 会按 .replaced-<id>- 前缀尝试恢复）
          }
        }
        throw renameError;
      }
      if (movedOld) {
        try {
          fs.rmSync(backup, { recursive: true, force: true });
        } catch {
          // 旧备份清理失败不影响新存档；残留目录由 list() 清理
        }
      }
      return { success: true, slot: manifest };
    } catch (error) {
      try {
        fs.rmSync(staging, { recursive: true, force: true });
      } catch {
        // ignore
      }
      throw error;
    }
  }

  /**
   * S4-7：清理/恢复上次保存中断留下的隐藏目录：
   * - `.replaced-<slotId>-<uuid>`：正式槽位不存在时改名恢复（崩溃发生在两次改名之间）；
   *   正式槽位存在时说明是已成功保存后的备份残留，删除即可；
   * - `.staging-<uuid>`：未完成的暂存目录，直接清理。
   */
  function recoverHiddenEntries(entries) {
    const backupPattern = /^\.replaced-(.+)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.staging-')) {
        try { fs.rmSync(path.join(rootDir, entry.name), { recursive: true, force: true }); } catch { /* ignore */ }
        continue;
      }
      const match = backupPattern.exec(entry.name);
      if (!match) continue;
      const backupPath = path.join(rootDir, entry.name);
      let id = match[1];
      try {
        id = safeSlotId(id);
      } catch {
        try { fs.rmSync(backupPath, { recursive: true, force: true }); } catch { /* ignore */ }
        continue;
      }
      const target = slotDir(id);
      if (fs.existsSync(target)) {
        try { fs.rmSync(backupPath, { recursive: true, force: true }); } catch { /* ignore */ }
      } else {
        try { fs.renameSync(backupPath, target); } catch { /* ignore */ }
      }
    }
  }

  function list() {
    let entries = [];
    try {
      entries = fs.readdirSync(rootDir, { withFileTypes: true });
    } catch {
      return { slots: [] };
    }
    // S4-7：先恢复/清理上次保存中断留下的隐藏备份与暂存目录
    recoverHiddenEntries(entries);
    try {
      // 恢复回来的槽位目录不在上次 readdir 结果里，重新读取一次才能本次就列出来。
      entries = fs.readdirSync(rootDir, { withFileTypes: true });
    } catch {
      return { slots: [] };
    }
    const slots = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const manifest = readManifest(entry.name);
      if (manifest) slots.push(manifest);
    }
    slots.sort((a, b) => String(b.savedAt).localeCompare(String(a.savedAt)));
    return { slots };
  }

  /** 用槽位数据替换当前工作区。 */
  function load(slotId) {
    const id = safeSlotId(slotId);
    const source = slotDir(id);
    const manifest = readManifest(id);
    if (!manifest) throw new Error(`槽位不存在：${id}`);

    const payload = JSON.parse(fs.readFileSync(path.join(source, DB_FILE), 'utf-8'));

    // 外键含自引用（outline 父子），批量写入不保证顺序，恢复期间关闭检查。
    db.pragma('foreign_keys = OFF');
    try {
      // 只恢复当前库里真实存在的表：缺表（老版本升级/表结构变更）时跳过而不是整体失败
      const existingTables = new Set(
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name),
      );
      /**
       * H-2：快照是保存时 `SELECT *` 的整行，可能包含后续版本已删除的列
       * （v30 删 content_generation_template_id、v47 删 technical_plan_generation_config 的三个列等）。
       * 直接按快照列名 INSERT 会报 "has no column named ..."，整个恢复事务回滚，老存档永久打不开。
       * 这里对每张表求"快照列 ∩ 当前列"，只写入仍然存在的列；缺的列交给表默认值。
       */
      const tableColumns = new Map();
      const existingColumnsOf = (table) => {
        if (!tableColumns.has(table)) {
          tableColumns.set(table, new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((row) => row.name)));
        }
        return tableColumns.get(table);
      };
      const restore = db.transaction(() => {
        for (const table of SLOT_TABLES) {
          if (!existingTables.has(table)) continue;
          const rows = Array.isArray(payload[table]) ? payload[table] : [];
          db.prepare(`DELETE FROM ${table}`).run();
          if (!rows.length) continue;
          const currentColumns = existingColumnsOf(table);
          const columns = Object.keys(rows[0]).filter((column) => currentColumns.has(column));
          if (!columns.length) continue;
          const sql = `INSERT INTO ${table} (${columns.join(',')}) VALUES (${columns.map((c) => `@${c}`).join(',')})`;
          const insert = db.prepare(sql);
          for (const row of rows) {
            const params = {};
            for (const column of columns) params[column] = row[column];
            insert.run(params);
          }
        }
      });
      restore();
    } finally {
      db.pragma('foreign_keys = ON');
    }

    // 文件：先落到临时目录再替换，避免中途失败留下半套文件。
    const filesRoot = path.join(source, FILES_DIR);
    const staging = path.join(rootDir, `.restore-${crypto.randomUUID()}`);
    fs.mkdirSync(staging, { recursive: true });
    try {
      const planSource = path.join(filesRoot, 'technical-plan');
      const planTarget = getTechnicalPlanDir(app);
      if (fs.existsSync(planSource)) {
        fs.cpSync(planSource, path.join(staging, 'technical-plan'), { recursive: true, force: true });
      }
      const agentSource = path.join(filesRoot, 'agent-task');
      const agentTarget = getPersistentAgentTaskPaths(app, CONTENT_GENERATION_AGENT_TASK_KEY).taskRoot;
      if (fs.existsSync(agentSource)) {
        fs.cpSync(agentSource, path.join(staging, 'agent-task'), { recursive: true, force: true });
      }

      fs.rmSync(planTarget, { recursive: true, force: true });
      if (fs.existsSync(path.join(staging, 'technical-plan'))) {
        fs.mkdirSync(path.dirname(planTarget), { recursive: true });
        fs.renameSync(path.join(staging, 'technical-plan'), planTarget);
      }
      fs.rmSync(agentTarget, { recursive: true, force: true });
      if (fs.existsSync(path.join(staging, 'agent-task'))) {
        fs.mkdirSync(path.dirname(agentTarget), { recursive: true });
        fs.renameSync(path.join(staging, 'agent-task'), agentTarget);
      }
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }

    return { success: true, slot: manifest };
  }

  function remove(slotId) {
    const id = safeSlotId(slotId);
    fs.rmSync(slotDir(id), { recursive: true, force: true });
    return { success: true };
  }

  return { save, load, list, remove, slotDir, exists, getCurrent, setCurrent };
}

module.exports = { createWorkspaceSlotStore, SLOT_TABLES };
