/**
 * H-1 / H-2 修复验证（纯内存，不触碰用户数据）
 * H-1：解密失败返回空串时，整行回写不得清空密文
 * H-2：快照含已删除列时，槽位恢复应跳过缺失列而不是整体失败
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('E:/Project/AntsCloudsBidding/client/node_modules/better-sqlite3');

const results = [];
function check(id, title, fn) {
  try { const d = fn(); results.push({ id, status: 'PASS', detail: d }); console.log(`PASS ${id} ${title} ${JSON.stringify(d).slice(0, 220)}`); }
  catch (e) { results.push({ id, status: 'FAIL', detail: String(e?.message || e) }); console.log(`FAIL ${id} ${title} ${e?.message || e}`); }
}
const assert = (c, m) => { if (!c) throw new Error(m); };

// ---- H-2 用独立内存库 ----
const { createWorkspaceSlotStore } = require('E:/Project/AntsCloudsBidding/client/electron/services/workspaceSlotStore.cjs');
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'h2slot-'));
const app = { getPath: () => userData, isPackaged: true };
const db = new Database(':memory:');
db.exec(`
  CREATE TABLE technical_plan_meta (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    step TEXT NOT NULL DEFAULT '',
    project_overview TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL DEFAULT ''
  );
  CREATE TABLE technical_plan_generation_config (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    use_ai_images INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT ''
  );
`);
db.prepare("INSERT INTO technical_plan_meta (id, step, updated_at) VALUES (1, 'document-analysis', '2026-01-01')").run();
db.prepare("INSERT INTO technical_plan_generation_config (id, use_ai_images) VALUES (1, 1)").run();

const slotStore = createWorkspaceSlotStore({ app, db });

check('H-2', '快照含已删除列时恢复跳过缺失列而非整体失败', () => {
  // 手工构造旧版本槽位快照（含 v47 已删除的三列）
  const slotId = 'legacy-slot';
  const dir = slotStore.slotDir(slotId);
  fs.mkdirSync(dir, { recursive: true });
  const payload = {
    technical_plan_meta: [{ id: 1, step: 'outline', project_overview: '旧存档', updated_at: '2026-01-01' }],
    technical_plan_generation_config: [{
      id: 1,
      use_mermaid_images: 1,
      html_image_types: 'a,b',
      html_image_optimization: 1,
      use_ai_images: 0,
      updated_at: '2026-01-01',
    }],
  };
  fs.writeFileSync(path.join(dir, 'db.json'), JSON.stringify(payload), 'utf-8');
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    slotId, name: '旧存档', savedAt: '2026-01-01T00:00:00.000Z', tables: Object.keys(payload).length,
    bytes: 0, note: '',
  }, null, 2), 'utf-8');
  const result = slotStore.load(slotId);
  const meta = db.prepare('SELECT * FROM technical_plan_meta WHERE id = 1').get();
  const config = db.prepare('SELECT * FROM technical_plan_generation_config WHERE id = 1').get();
  assert(result && typeof result === 'object', 'load 未返回结果');
  assert(meta.step === 'outline', `meta 未恢复: ${meta.step}`);
  assert(config.use_ai_images === 0, `现存列未恢复: ${config.use_ai_images}`);
  return { step: meta.step, use_ai_images: config.use_ai_images, skippedMissingColumns: true };
});

// ---- H-1 用独立内存库 + 真实服务 ----
const { createCredentialLibraryService } = require('E:/Project/AntsCloudsBidding/client/electron/services/credentialLibraryService.cjs');
const h1Data = fs.mkdtempSync(path.join(os.tmpdir(), 'h1cred-'));
const db2 = new Database(':memory:');
db2.exec(`
  CREATE TABLE credential_library_profile (
    id INTEGER PRIMARY KEY, company_name TEXT, unified_social_credit_code TEXT, phone TEXT, email TEXT,
    legal_representative TEXT, registered_capital TEXT, operating_period_start TEXT, operating_period_end TEXT,
    address TEXT, business_scope TEXT, industry TEXT, company_type TEXT, insured_employee_count TEXT,
    postal_code TEXT, fax TEXT, legal_representative_id_number TEXT, last_year_employee_count TEXT,
    last_year_revenue TEXT, last_year_total_assets TEXT, company_intro TEXT, tax_certificate_date TEXT,
    tax_certificate_note TEXT, audit_report_date TEXT, audit_report_note TEXT, social_security_certificate_date TEXT,
    social_security_certificate_note TEXT, bank_account_name TEXT, bank_account_number TEXT, bank_name TEXT,
    bank_routing_number TEXT, watermark_enabled INTEGER, watermark_content TEXT, created_at TEXT, updated_at TEXT
  );
  CREATE TABLE credential_library_certificates (certificate_id TEXT PRIMARY KEY, name TEXT, number TEXT, validity_mode TEXT, valid_from TEXT, valid_to TEXT, created_at TEXT, updated_at TEXT);
  CREATE TABLE credential_library_employees (employee_id TEXT PRIMARY KEY, name TEXT, id_number TEXT, position TEXT, professional_title TEXT, gender TEXT, phone TEXT, id_validity_mode TEXT, id_valid_from TEXT, id_valid_to TEXT, education TEXT, school TEXT, major TEXT, introduction TEXT, created_at TEXT, updated_at TEXT);
  CREATE TABLE credential_library_projects (project_id TEXT PRIMARY KEY, project_name TEXT, project_number TEXT, customer_name TEXT, project_type TEXT, project_manager TEXT, contract_amount TEXT, start_date TEXT, end_date TEXT, project_status TEXT, created_at TEXT, updated_at TEXT);
  CREATE TABLE credential_library_other_materials (material_id TEXT PRIMARY KEY, name TEXT, note TEXT, created_at TEXT, updated_at TEXT);
  CREATE TABLE credential_library_images (image_id TEXT PRIMARY KEY, owner_type TEXT, owner_id TEXT, field_key TEXT, original_name TEXT, relative_path TEXT, custom_name TEXT, sort_order INTEGER, created_at TEXT);
`);
const service = createCredentialLibraryService({
  app: { getPath: () => h1Data, isPackaged: true },
  db: db2,
  getSensitiveStoragePolicy: () => 'prefer-encrypt',
});

check('H-1', '库里是密文且读取为空时，整行保存不清空密文', () => {
  // 直接用 SQL 写入"密文"形态，模拟另一台机器/另一个系统用户保存的值
  db2.prepare(`INSERT INTO credential_library_profile (id, company_name, bank_account_number, legal_representative_id_number, updated_at)
    VALUES (1, '旧公司', 'enc:v1:AAAABBBBCCCC', 'enc:v1:DDDDEEEEFFFF', '2026-01-01')`).run();
  // 读取路径在无密钥环环境下解密失败 → 返回空串（模拟 UI 拿到空值后回写）
  const loaded = service.load();
  assert(loaded.profile.bankAccountNumber === '', `读取应为空（模拟解密失败）: ${loaded.profile.bankAccountNumber}`);
  // 用户只改了公司名，其余整行回写（敏感字段是空串）
  service.saveProfile({ companyName: '新公司', bankAccountNumber: '', legalRepresentativeIdNumber: '' });
  const row = db2.prepare('SELECT company_name, bank_account_number, legal_representative_id_number FROM credential_library_profile WHERE id = 1').get();
  assert(row.company_name === '新公司', `普通字段未更新: ${row.company_name}`);
  assert(row.bank_account_number === 'enc:v1:AAAABBBBCCCC', `银行账号密文被清空: ${row.bank_account_number}`);
  assert(row.legal_representative_id_number === 'enc:v1:DDDDEEEEFFFF', `身份证密文被清空: ${row.legal_representative_id_number}`);
  return { company: row.company_name, bankPreserved: true, idPreserved: true };
});

check('H-1b', '用户重新输入敏感值时可以正常覆盖', () => {
  service.saveProfile({ bankAccountNumber: '6222020000000000009' });
  const row = db2.prepare('SELECT bank_account_number FROM credential_library_profile WHERE id = 1').get();
  assert(row.bank_account_number === '6222020000000000009', `覆盖失败: ${row.bank_account_number}`);
  return { overwritten: true };
});

const pass = results.filter((r) => r.status === 'PASS').length;
const fail = results.filter((r) => r.status === 'FAIL').length;
console.log(`SUMMARY total=${results.length} pass=${pass} fail=${fail}`);
db.close(); db2.close();
setTimeout(() => {
  try { fs.rmSync(userData, { recursive: true, force: true }); fs.rmSync(h1Data, { recursive: true, force: true }); } catch {}
  process.exit(fail > 0 ? 2 : 0);
}, 200);

