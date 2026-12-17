/**
 * 在独立子进程中执行 Anatomy iso-kit 构图脚本（H-4 修复）。
 *
 * 背景：脚本由模型生成、写入工作区，属于不可信代码。
 * 主进程的 `vm.runInNewContext` 注入了宿主 `Object/Math/...`，因此
 * `Object.constructor('return process')()` 能拿到主进程 —— vm 不是安全边界。
 *
 * 这里改用子进程执行：
 * - 与主进程内存/Electron API 隔离（逃逸最多拿到子进程权限）；
 * - 子进程以 `ELECTRON_RUN_AS_NODE=1` 启动，并尝试开启 Node 权限模型
 *   （`--permission` + 只读 kit 目录），进一步限制文件访问；
 * - 超时强杀，输出限长，主进程只接收 SVG 字符串。
 */

const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const RENDER_DIR = path.join(__dirname, '../resources/coding-render');


const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_STDERR_CHARS = 4000;

let permissionSupport = null;
/** 子进程执行时使用的真实文件目录（打包后资源在 asar 内，子进程直接 import asar 路径不可靠）。 */
let runtimeDir = null;

const RUNTIME_FILES = ['iso-script-runner.mjs', 'iso-kit.mjs', 'bid-iso-kit.mjs'];

/**
 * 把 runner 与 kit 复制到系统临时目录，保证子进程拿到的是真实文件路径。
 * 打包后这些文件在 app.asar 内，`spawn` 出来的 Node 子进程不一定能读 asar 虚拟路径。
 */
function prepareRuntime() {
  if (runtimeDir) return runtimeDir;
  try {
    const dir = path.join(os.tmpdir(), 'yibiao-iso-runner-v1');
    fs.mkdirSync(dir, { recursive: true });
    for (const file of RUNTIME_FILES) {
      fs.copyFileSync(path.join(RENDER_DIR, file), path.join(dir, file));
    }
    runtimeDir = dir;
  } catch (error) {
    // 复制失败时退回资源目录（开发态可直接工作；打包态若不可读会由子进程报错）。
    console.warn('[iso-runner] 复制运行文件失败，回退到资源目录', error?.message || String(error));
    runtimeDir = RENDER_DIR;
  }
  return runtimeDir;
}

/** 探测当前 Electron 内置 Node 是否支持权限模型（只做一次）。 */
function supportsPermissionModel() {
  if (permissionSupport !== null) return permissionSupport;
  try {
    const probe = spawnSync(process.execPath, ['--permission', '-e', 'process.exit(0)'], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      windowsHide: true,
      stdio: 'ignore',
      timeout: 8000,
    });
    // 支持时 exit 0；不支持的旧版本 Node 会以非零退出并提示 bad option。
    permissionSupport = probe.status === 0 && !probe.error;
  } catch {
    permissionSupport = false;
  }
  return permissionSupport;
}

/**
 * 执行脚本并返回 SVG 源码。
 * @param {{ scriptSource: string, width: number, height: number, timeoutMs?: number }} options
 * @returns {Promise<string>}
 */
function compileIsoScriptInChild({ scriptSource, width, height, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    const runnerDir = prepareRuntime();
    const payload = JSON.stringify({
      source: String(scriptSource || ''),
      width: Number(width) || 1240,
      height: Number(height) || 1754,
      kitPath: path.join(runnerDir, 'iso-kit.mjs'),
      bidKitPath: path.join(runnerDir, 'bid-iso-kit.mjs'),
      timeoutMs,
    });

    // Node 24 的权限模型：只读渲染目录，禁止子进程/worker（不给对应 allow 标志即可）。
    const args = [];
    const runnerPath = path.join(runnerDir, 'iso-script-runner.mjs');
    if (supportsPermissionModel()) {
      args.push(
        '--permission',
        `--allow-fs-read=${runnerDir}`,
        runnerPath,
      );
    } else {
      args.push(runnerPath);
    }

    const child = spawn(process.execPath, args, {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let killedByTimeout = false;

    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };

    const timer = setTimeout(() => {
      killedByTimeout = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }, timeoutMs + 1000);

    child.on('error', (error) => finish(new Error(`构图子进程启动失败：${error.message}`)));
    child.stdout?.on('data', (chunk) => {
      if (stdout.length > MAX_OUTPUT_BYTES) {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        finish(new Error('Anatomy 脚本输出过大，已终止'));
        return;
      }
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < MAX_STDERR_CHARS) stderr += chunk.toString('utf8');
      else if (stderr.length < MAX_STDERR_CHARS + 200) stderr += '…';
    });
    child.on('close', (code) => {
      if (killedByTimeout) {
        finish(new Error(`Anatomy 脚本执行超时（${timeoutMs}ms），已终止`));
        return;
      }
      if (code !== 0) {
        const detail = (stderr || '').trim().split('\n').slice(0, 4).join(' | ').slice(0, 600);
        finish(new Error(`Anatomy 脚本执行失败（exit ${code}）${detail ? `：${detail}` : ''}`));
        return;
      }
      const svg = stdout.trim();
      if (!/^<svg[\s>]/i.test(svg)) {
        finish(new Error('Anatomy 脚本没有返回合法 SVG 源码'));
        return;
      }
      finish(null, svg);
    });

    child.stdin?.on('error', () => { /* 子进程提前退出时忽略写失败 */ });
    child.stdin?.end(payload, 'utf8');
  });
}

module.exports = { compileIsoScriptInChild, RENDER_DIR, prepareRuntime };
