const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('E:/Project/AntsCloudsBidding/client/node_modules/better-sqlite3');
const { createCredentialLibraryService } = require('E:/Project/AntsCloudsBidding/client/electron/services/credentialLibraryService.cjs');
const { createConfigStore } = require('E:/Project/AntsCloudsBidding/client/electron/services/configStore.cjs');

const results = [];
function check(id, title, fn) {
  try {
    const detail = fn();
    results.push({ id, title, status: 'PASS', detail });
    console.log(`PASS ${id} ${title} ${JSON.stringify(detail).slice(0, 200)}`);
  } catch (e) {
    results.push({ id, title, status: 'FAIL', detail: String(e.message || e) });
    console.log(`FAIL ${id} ${title} ${e.message || e}`);
  }
}
const assert = (c, m) => { if (!c) throw new Error(m); };

const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'antz-policy-'));
const app = { getPath: () => userData, isPackaged: true };
const configStore = createConfigStore(app);
const db = new Database(':memory:');
db.exec(`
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

check('POLICY-0', 'configStore 默认策略为 prefer-encrypt', () => {
  const cfg = configStore.load();
  assert(cfg.sensitive_storage_policy === 'prefer-encrypt', `默认=${cfg.sensitive_storage_policy}`);
  return { default: cfg.sensitive_storage_policy };
});

let policy = 'prefer-encrypt';
const service = createCredentialLibraryService({ app, db, getSensitiveStoragePolicy: () => policy });

check('POLICY-1', 'prefer-encrypt：无密钥环时允许明文并暴露警告状态', () => {
  const before = service.load();
  assert(before.atRestEncryption.available === false, '测试环境应无密钥环');
  assert(before.atRestEncryption.policy === 'prefer-encrypt', '策略读取错误');
  const saved = service.saveProfile({ bankAccountNumber: '6222020000000000001' });
  assert(saved.profile.bankAccountNumber === '6222020000000000001', '明文保存后回读不一致');
  const warn = service.load();
  assert(warn.atRestEncryption.hasPlaintext === true, '未报告存在明文敏感字段');
  const row = db.prepare('SELECT bank_account_number FROM credential_library_profile WHERE id = 1').get();
  assert(row.bank_account_number === '6222020000000000001', '库内应为明文（无密钥环）');
  return { available: false, storedPlaintext: true, hasPlaintextFlag: warn.atRestEncryption.hasPlaintext };
});

check('POLICY-2', 'encrypt-only：无密钥环时拒绝写入', () => {
  policy = 'encrypt-only';
  let threw = null;
  try {
    service.saveProfile({ legalRepresentativeIdNumber: '110101199001011234' });
  } catch (e) {
    threw = e;
  }
  assert(threw && threw.code === 'SENSITIVE_STORAGE_UNAVAILABLE', `未拒绝: ${threw?.message}`);
  return { rejected: threw.code };
});

check('POLICY-3', '非敏感字段两种策略下都可保存', () => {
  policy = 'encrypt-only';
  const saved = service.saveProfile({ companyName: '贵州人安消防工程有限公司' });
  assert(saved.profile.companyName === '贵州人安消防工程有限公司', '严格模式下非敏感字段保存失败');
  return { companyName: saved.profile.companyName };
});

const pass = results.filter((r) => r.status === 'PASS').length;
const fail = results.filter((r) => r.status === 'FAIL').length;
console.log(`SUMMARY total=${results.length} pass=${pass} fail=${fail}`);
db.close();
setTimeout(() => {
  try { fs.rmSync(userData, { recursive: true, force: true }); } catch {}
  process.exit(fail > 0 ? 2 : 0);
}, 200);
