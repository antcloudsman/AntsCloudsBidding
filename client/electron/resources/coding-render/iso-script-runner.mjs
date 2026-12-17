/**
 * Anatomy iso-kit 构图脚本的执行进程（独立子进程内运行）。
 *
 * 安全前提：脚本由模型生成并写入工作区，等同于不可信代码。
 * - 不能放在主进程的 `vm` 里跑：注入宿主对象后 `Object.constructor('return process')()` 可逃逸到主进程。
 * - 这里在独立进程中执行，逃逸只能拿到**子进程**权限；主进程通过权限模型进一步收紧文件访问。
 *
 * 协议：stdin 读入 JSON { source, width, height, kitPath, bidKitPath }；
 * stdout 输出 SVG 字符串；stderr 输出错误。
 */
import vm from 'node:vm';
import { pathToFileURL } from 'node:url';

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', reject);
  });
}

function isStandaloneFunctionExpression(source) {
  if (!/^(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/.test(source)) return false;
  try {
    new vm.Script(`(${source})`);
    return true;
  } catch {
    return false;
  }
}

async function main() {
  const raw = await readStdin();
  const payload = JSON.parse(raw || '{}');
  const source = String(payload.source || '').trim().replace(/;+\s*$/, '');
  if (!source) throw new Error('Anatomy 等轴测脚本不能为空');
  const width = Number(payload.width) || 1240;
  const height = Number(payload.height) || 1754;

  const [rawKit, enhanced] = await Promise.all([
    import(pathToFileURL(String(payload.kitPath || '')).href),
    import(pathToFileURL(String(payload.bidKitPath || '')).href),
  ]);
  const kit = enhanced.buildBidIsoKit(rawKit);

  const wrapped = isStandaloneFunctionExpression(source)
    ? `('use strict', (${source}))(kit, width, height)`
    : `(function(kit, width, height) {\n'use strict';\n${source}\n})(kit, width, height)`;

  const output = vm.runInNewContext(wrapped, {
    kit,
    width,
    height,
    Math,
    Array,
    Object,
    Number,
    String,
    Boolean,
    JSON,
    Map,
    Set,
  }, {
    timeout: Number(payload.timeoutMs) || 10000,
    displayErrors: false,
  });

  const svg = String(output || '').trim();
  if (!svg) throw new Error('Anatomy 脚本没有返回 SVG 源码');
  process.stdout.write(svg);
}

main().catch((error) => {
  process.stderr.write(String(error && error.stack || error));
  process.exitCode = 1;
});
