#!/usr/bin/env node
// SQL schema v47 一致性检查（无需加载 Electron）：
// 1) runtime schemaVersion === sql/workspace_schema.sql 的 PRAGMA user_version
// 2) runtime migrations 列表最大 version === schemaVersion
// 3) v47 目标列 coding_image_optimization 存在于 schema、旧列（html_image_optimization /
//    use_mermaid_images / html_image_types）不出现在 v47 目标结构的 technical_plan_generation_config 中
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const runtime = fs.readFileSync(path.join(root, 'client/electron/services/sqliteDatabase.cjs'), 'utf8');
const schema = fs.readFileSync(path.join(root, 'sql/workspace_schema.sql'), 'utf8');

const errors = [];
const runtimeVersion = Number(runtime.match(/const schemaVersion\s*=\s*(\d+)/)?.[1]);
const sqlVersion = Number(schema.match(/PRAGMA user_version\s*=\s*(\d+)/)?.[1]);
if (!Number.isInteger(runtimeVersion)) errors.push('无法读取 runtime schemaVersion');
if (runtimeVersion !== sqlVersion) errors.push(`版本不一致：runtime=${runtimeVersion} sql=${sqlVersion}`);
if (!new RegExp(`version:\\s*${runtimeVersion},\\s*\\r?\\n`).test(runtime)) {
  errors.push(`runtime migrations 缺少 version ${runtimeVersion}`);
}

const tableMatch = schema.match(/CREATE TABLE IF NOT EXISTS technical_plan_generation_config \(([\s\S]*?)\n\);/);
if (!tableMatch) {
  errors.push('schema 缺少 technical_plan_generation_config 表');
} else {
  const columns = new Set([...tableMatch[1].matchAll(/^\s{2}([a-z_]+)\s+(?:INTEGER|TEXT|REAL|BLOB)/gm)].map((m) => m[1]));
  for (const required of ['coding_image_optimization', 'use_ai_images', 'use_html_images', 'export_template_id']) {
    if (!columns.has(required)) errors.push(`v47 表缺少列 ${required}`);
  }
  for (const legacy of ['html_image_optimization', 'use_mermaid_images', 'html_image_types']) {
    if (columns.has(legacy)) errors.push(`v47 表仍残留旧列 ${legacy}`);
  }
  if (!/coding_image_optimization INTEGER NOT NULL DEFAULT 0/.test(tableMatch[1])) {
    errors.push('coding_image_optimization 列定义与迁移不一致（应为 INTEGER NOT NULL DEFAULT 0）');
  }
}

if (errors.length) {
  console.error(`[schema-check] FAIL\n- ${errors.join('\n- ')}`);
  process.exit(1);
}
console.log(`[schema-check] OK：runtime schemaVersion=${runtimeVersion}，sql user_version=${sqlVersion}，v47 列已同步`);
