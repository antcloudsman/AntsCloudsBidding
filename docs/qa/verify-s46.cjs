/**
 * S4-5 / S4-6 验证：真实 technicalPlanStore + 内存 SQLite（执行 workspace_schema.sql）+ 临时工作区。
 * 不触碰用户数据、不调用模型/网络。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('E:/Project/AntsCloudsBidding/client/node_modules/better-sqlite3');
const { createTechnicalPlanStore } = require('E:/Project/AntsCloudsBidding/client/electron/services/technicalPlanStore.cjs');
const paths = require('E:/Project/AntsCloudsBidding/client/electron/utils/paths.cjs');

const results = [];
function check(id, title, fn) {
  return Promise.resolve().then(fn).then(
    (detail) => { results.push({ id, status: 'PASS' }); console.log(`PASS ${id} ${title} ${JSON.stringify(detail).slice(0, 220)}`); },
    (error) => { results.push({ id, status: 'FAIL' }); console.log(`FAIL ${id} ${title} ${error?.message || error}`); },
  );
}
const assert = (c, m) => { if (!c) throw new Error(m); };

const SCHEMA = fs.readFileSync('E:/Project/AntsCloudsBidding/sql/workspace_schema.sql', 'utf-8');

function makeEnv({ failImport = false, failPersist = false, failMetaUpdate = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 's46-'));
  const app = { getPath: () => root, isPackaged: false };
  const realDb = new Database(':memory:');
  realDb.exec(SCHEMA);
  const state = { failMetaUpdate, failPersist };
  const db = new Proxy(realDb, {
    get(target, prop) {
      if (prop === 'prepare') {
        return (sql) => {
          const stmt = target.prepare(sql);
          if (/UPDATE\s+technical_plan_meta/i.test(sql)) {
            return new Proxy(stmt, {
              get(t, p) {
                if (p === 'run') return (...args) => { if (state.failMetaUpdate) throw new Error('INJECTED_DB_FAILURE'); return t.run(...args); };
                const v = t[p]; return typeof v === 'function' ? v.bind(t) : v;
              },
            });
          }
          return stmt;
        };
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const fileService = {
    async importDocument() {
      if (failImport) throw new Error('IMPORT_FAILED');
      return state.nextImportResult;
    },
    async persistTenderSourceDocx(src, dest) {
      if (state.failPersist) throw new Error('PERSIST_FAILED');
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(src, dest);
      return true;
    },
  };
  const store = createTechnicalPlanStore({
    app,
    db,
    fileService,
    agentService: { deletePersistentTask: () => {}, loadPersistentTask: () => null },
    taskLogStore: { list: () => [], sync: () => {} },
    configStore: { load: () => ({ technical_plan_default_export_template_id: 'default' }) },
  });
  return { root, app, db, store, state, cleanup: () => { try { realDb.close(); } catch {} fs.rmSync(root, { recursive: true, force: true }); } };
}
function tenderPaths(app) {
  const dir = paths.getTechnicalPlanDir(app);
  return {
    dir,
    bidTemplate: paths.getTechnicalPlanBidTemplatePath(app),
    fields: paths.getTechnicalPlanBidTemplateFieldsPath(app),
    blank: paths.getTechnicalPlanBidTemplateBlankPath(app),
    source: paths.getTechnicalPlanBidTemplateSourcePath(app),
    base: path.join(dir, 'bid-template-base.docx'),
    rule: path.join(dir, 'rule-page-tables.json'),
    md: paths.getTechnicalPlanTenderMarkdownPath(app),
    originals: paths.getTechnicalPlanTenderOriginalsDir(app),
    sourceFiles: path.join(dir, 'tender-files'),
  };
}
function seedTemplate(p) {
  fs.mkdirSync(p.dir, { recursive: true });
  fs.writeFileSync(p.bidTemplate, 'TEMPLATE-DOCX');
  fs.writeFileSync(p.source, 'TEMPLATE-SOURCE');
  fs.writeFileSync(p.fields, JSON.stringify({ chapters: [{ id: 'c1' }], fields: [{ id: 'f1', label: '名称', value: '已填写' }] }));
  fs.writeFileSync(p.blank, 'TEMPLATE-BLANK');
  fs.writeFileSync(p.base, 'TEMPLATE-BASE');
  fs.writeFileSync(p.rule, '{"rules":[1]}');
}
function readAll(p) {
  const snap = {};
  for (const [k, f] of Object.entries({ bidTemplate: p.bidTemplate, source: p.source, fields: p.fields, blank: p.blank, base: p.base, rule: p.rule, md: p.md })) {
    snap[k] = fs.existsSync(f) ? fs.readFileSync(f, 'utf-8') : null;
  }
  return snap;
}

(async () => {
  // ---------- S4-5 ----------
  const envA = makeEnv();
  try {
    const p = tenderPaths(envA.app);
    fs.mkdirSync(p.dir, { recursive: true });
    fs.writeFileSync(p.bidTemplate, 'TEMPLATE-DOCX');
    fs.writeFileSync(p.fields, '{ broken json !!!');
    const loaded = envA.store.loadTechnicalPlan();
    assert(loaded && typeof loaded === 'object', 'loadTechnicalPlan 返回异常');
    assert(loaded.bidTemplateExists === true, '应仍识别到模版存在');
    assert(Array.isArray(loaded.bidTemplateChapterIds) && loaded.bidTemplateChapterIds.length === 0, '损坏清单应降级为空章节列表');
    const corrupt = fs.readdirSync(p.dir).filter((n) => n.startsWith('bid-template-fields.json.corrupt-'));
    assert(corrupt.length === 1, '坏文件应改名留证');
    assert(!fs.existsSync(p.fields), '原损坏文件应已改名');
    console.log('  S4-5a detail', JSON.stringify({ bidTemplateExists: loaded.bidTemplateExists, chapters: loaded.bidTemplateChapterIds, corrupt: corrupt[0] }));
  } catch (e) {
    throw new Error('S4-5a: ' + (e?.message || e));
  } finally { envA.cleanup(); }
  // S4-5b 原子写断言
  check('S4-5', '坏清单降级 + 清单写入原子化', () => {
    const src = fs.readFileSync('E:/Project/AntsCloudsBidding/client/electron/services/technicalPlanStore.cjs', 'utf-8');
    assert(src.includes('bid-template.fields-corrupt'), '缺少坏文件留证日志');
    assert(/writeBidTemplateFile\(bidTemplateFieldsPath, tempPath => fs\.writeFileSync\(tempPath, `\$\{JSON\.stringify\(blankPayload/.test(src), 'stageBusinessTemplateReset 未改用原子写');
    return { corruptDegrade: true, atomicWrite: true };
  });

  // ---------- S4-6：新导入原件落盘失败 ----------
  await check('S4-6a', '导入时保存原件失败：模版/旧原件/markdown 全部保留', async () => {
    const env = makeEnv();
    try {
      const p = tenderPaths(env.app);
      const srcDir = path.join(env.root, 'incoming'); fs.mkdirSync(srcDir, { recursive: true });
      const v1 = path.join(srcDir, 'v1.docx'); fs.writeFileSync(v1, 'V1-DOCX');
      const v2 = path.join(srcDir, 'v2.docx'); fs.writeFileSync(v2, 'V2-DOCX');
      env.state.nextImportResult = { success: true, file_content: '招标正文 V1', documents: [{ file_content: '招标正文 V1', file_name: 'v1.docx', source_path: v1 }] };
      const r1 = await env.store.importTenderDocument([v1]);
      assert(r1.success === true, 'v1 导入失败: ' + r1.message);
      seedTemplate(p);
      const before = readAll(p);
      const originalsBefore = fs.readdirSync(p.originals).sort();
      env.state.failPersist = true;
      env.state.nextImportResult = { success: true, file_content: '招标正文 V2', documents: [{ file_content: '招标正文 V2', file_name: 'v2.docx', source_path: v2 }] };
      let threw = null;
      try { await env.store.importTenderDocument([v2]); } catch (e) { threw = e; }
      assert(threw && /PERSIST_FAILED/.test(threw.message), '应因保存原件失败抛错: ' + threw?.message);
      const after = readAll(p);
      assert(JSON.stringify(before) === JSON.stringify(after), '失败后模版/旧原件/markdown 应保持不变');
      assert(JSON.stringify(fs.readdirSync(p.originals).sort()) === JSON.stringify(originalsBefore), '原件目录不应变化');
      return { preserved: Object.keys(before).filter((k) => before[k] !== null).length };
    } finally { env.cleanup(); }
  });

  // ---------- S4-6：DB 提交失败时暂存文件回滚 ----------
  await check('S4-6b', '导入时数据库事务失败：模版/旧原件/主 markdown 回滚还原，新建副本移除', async () => {
    const env = makeEnv();
    try {
      const p = tenderPaths(env.app);
      const srcDir = path.join(env.root, 'incoming'); fs.mkdirSync(srcDir, { recursive: true });
      const v1 = path.join(srcDir, 'v1.docx'); fs.writeFileSync(v1, 'V1-DOCX');
      const v2 = path.join(srcDir, 'v2.docx'); fs.writeFileSync(v2, 'V2-DOCX');
      env.state.nextImportResult = { success: true, file_content: '招标正文 V1', documents: [{ file_content: '招标正文 V1', file_name: 'v1.docx', source_path: v1 }] };
      const r1 = await env.store.importTenderDocument([v1]);
      assert(r1.success === true, 'v1 导入失败: ' + r1.message);
      seedTemplate(p);
      const before = readAll(p);
      const originalsBefore = fs.readdirSync(p.originals).sort();
      env.state.failMetaUpdate = true;
      env.state.nextImportResult = { success: true, file_content: '招标正文 V2', documents: [{ file_content: '招标正文 V2', file_name: 'v2.docx', source_path: v2 }] };
      let threw = null;
      try { await env.store.importTenderDocument([v2]); } catch (e) { threw = e; }
      env.state.failMetaUpdate = false;
      assert(threw && /INJECTED_DB_FAILURE/.test(threw.message), '应因注入的 DB 失败抛错: ' + threw?.message);
      const after = readAll(p);
      assert(JSON.stringify(before) === JSON.stringify(after), `失败后文件应回滚\nbefore=${JSON.stringify(before).slice(0, 300)}\nafter=${JSON.stringify(after).slice(0, 300)}`);
      assert(JSON.stringify(fs.readdirSync(p.originals).sort()) === JSON.stringify(originalsBefore), `原件目录应回滚: ${fs.readdirSync(p.originals)} vs ${originalsBefore}`);
      const leftovers = fs.readdirSync(p.dir).filter((n) => n.startsWith('__content_word_'));
      assert(leftovers.length === 0, `不应残留暂存文件: ${leftovers.join(',')}`);
      // 数据库 meta 也应回滚为 V1
      const row = env.db.prepare('SELECT tender_file_name FROM technical_plan_meta WHERE id = 1').get();
      assert(row?.tender_file_name === 'v1.docx', `数据库 meta 未回滚: ${row?.tender_file_name}`);
      return { restored: true, tenderFile: row.tender_file_name };
    } finally { env.cleanup(); }
  });

  // ---------- S4-6：成功导入确实清理旧模版/旧原件 ----------
  await check('S4-6c', '导入成功后旧模版与旧原件被清理，新内容生效', async () => {
    const env = makeEnv();
    try {
      const p = tenderPaths(env.app);
      const srcDir = path.join(env.root, 'incoming'); fs.mkdirSync(srcDir, { recursive: true });
      const v1 = path.join(srcDir, 'v1.docx'); fs.writeFileSync(v1, 'V1-DOCX');
      const v2 = path.join(srcDir, 'v2.docx'); fs.writeFileSync(v2, 'V2-DOCX');
      env.state.nextImportResult = { success: true, file_content: '招标正文 V1', documents: [{ file_content: '招标正文 V1', file_name: 'v1.docx', source_path: v1 }] };
      const r1 = await env.store.importTenderDocument([v1]);
      assert(r1.success === true, 'v1 导入失败: ' + r1.message);
      seedTemplate(p);
      // 放一个未被任何 meta 引用的孤儿原件：成功导入后应被 prune 掉（走事务暂存删除）
      fs.writeFileSync(path.join(p.originals, 'tender-99-orphan.docx'), 'ORPHAN');
      env.state.nextImportResult = { success: true, file_content: '招标正文 V2', documents: [{ file_content: '招标正文 V2', file_name: 'v2.docx', source_path: v2 }] };
      const r2 = await env.store.importTenderDocument([v2]);
      assert(r2.success === true, 'v2 导入失败: ' + r2.message);
      for (const key of ['bidTemplate', 'source', 'fields', 'blank', 'base', 'rule']) {
        assert(!fs.existsSync(p[key]), `${key} 应在成功后清理: ${p[key]}`);
      }
      const mdText = fs.readFileSync(p.md, 'utf-8');
      assert(mdText.includes('招标正文 V2') && mdText.includes('招标正文 V1'), '主 markdown 应合并 V1+V2');
      const originalsAfter = fs.readdirSync(p.originals).sort();
      assert(!originalsAfter.includes('tender-99-orphan.docx'), '孤儿旧原件应在成功后清理: ' + originalsAfter.join(','));
      assert(originalsAfter.length === 2, `应保留被引用的两份原件: ${originalsAfter.join(',')}`);
      const meta = JSON.parse(env.db.prepare('SELECT tender_files_json FROM technical_plan_meta WHERE id = 1').get().tender_files_json);
      assert(meta.length === 2 && meta.some((f) => f.fileName === 'v2.docx') && meta.some((f) => f.fileName === 'v1.docx'), `meta 应含 v1+v2: ${JSON.stringify(meta.map((f) => f.fileName))}`);
      const row = env.db.prepare('SELECT tender_file_name FROM technical_plan_meta WHERE id = 1').get();
      assert(row.tender_file_name === '2 份招标文件', `tender_file_name=${row.tender_file_name}`);
      const leftovers = fs.readdirSync(p.dir).filter((n) => n.startsWith('__content_word_'));
      assert(leftovers.length === 0, `不应残留暂存文件: ${leftovers.join(',')}`);
      return { templateCleared: true, originalsReplaced: true, mdUpdated: true };
    } finally { env.cleanup(); }
  });

  const pass = results.filter((r) => r.status === 'PASS').length;
  const fail = results.filter((r) => r.status === 'FAIL').length;
  console.log(`SUMMARY total=${results.length} pass=${pass} fail=${fail}`);
  process.exit(fail > 0 ? 2 : 0);
})().catch((e) => { console.error('FATAL', e && e.stack || e); process.exit(1); });



