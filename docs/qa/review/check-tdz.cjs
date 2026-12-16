// 静态校验：确认 logs 的所有赋值都发生在 let 声明之后（防 TDZ）
const fs = require('node:fs');
const src = fs.readFileSync('E:/Project/AntsCloudsBidding/client/electron/services/contentGenerationTask.cjs', 'utf8');
const decl = src.indexOf('let logs = [');
const assignRe = /(^|[^\w.])logs\s*=\s*\[\s*\.\.\.logs/gm;
const assigns = [];
for (const m of src.matchAll(assignRe)) assigns.push(m.index);
const before = assigns.filter((i) => i < decl);
console.log('let logs 声明位置:', decl);
console.log('logs 赋值处数:', assigns.length, '| 声明前赋值:', before.length);
if (before.length) {
  const line = src.slice(0, before[0]).split('\n').length;
  console.error('发现声明前赋值，行:', line);
  process.exit(1);
}
console.log('OK: 无 TDZ 风险');
