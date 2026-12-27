#!/usr/bin/env node
/**
 * 构建内置监测引擎并断言产物存在（electron-builder 之前的强制步骤）。
 *
 * 用法（任意 cwd；npm scripts 会自动 cd 到 client/）：
 *   node scripts/prepare-monitor-engine.cjs                    # 宿主平台 + 宿主架构
 *   node scripts/prepare-monitor-engine.cjs --platform win32 --arch x64
 *
 * 说明：
 * - PyInstaller 不支持交叉编译，引擎必须在目标平台/架构的机器上原生构建。
 *   发布工作流用 windows-latest(x64) 与 macos-15-intel(x64) / macos-15(arm64) 分别构建。
 * - 指定 --platform/--arch 时会校验是否等于宿主；不一致直接失败，避免把错误架构的引擎塞进安装包。
 * - Python 解释器优先级：--python > 环境变量 BIDMONITOR_PYTHON > 平台默认（Windows: python，其他: python3）。
 *   构建前检查 PyInstaller 是否可用，缺失时给出明确安装指引，不自动联网安装。
 * - 产物：packaging/monitor-engine/out/engine/engine.exe（Windows）或 .../engine（macOS/Linux），
 *   由 client/package.json 的 build.win/mac.extraResources 拷入 resources/monitor/engine。
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key.startsWith('--')) {
      const name = key.slice(2);
      const value = argv[i + 1];
      if (!value || value.startsWith('--')) throw new Error(`参数 ${key} 缺少取值`);
      out[name] = value;
      i += 1;
    } else {
      throw new Error(`未知参数：${key}`);
    }
  }
  return out;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const hostPlatform = process.platform;
  const hostArch = process.arch;
  const platform = args.platform || hostPlatform;
  const arch = args.arch || hostArch;
  const scriptDir = __dirname;
  const clientDir = path.resolve(scriptDir, '..');
  const repoRoot = path.resolve(clientDir, '..');
  const buildScript = path.join(repoRoot, 'packaging', 'monitor-engine', 'build.py');
  const outDir = path.join(repoRoot, 'packaging', 'monitor-engine', 'out', 'engine');
  const exeName = platform === 'win32' ? 'engine.exe' : 'engine';
  const exePath = path.join(outDir, exeName);

  if (!fs.existsSync(buildScript)) throw new Error(`未找到引擎构建脚本：${buildScript}`);

  // PyInstaller 不能交叉编译：目标必须等于宿主，否则产物架构与安装包不匹配。
  if (platform !== hostPlatform) {
    throw new Error(
      `monitor-engine 需在目标平台原生构建：请求平台 ${platform}，当前宿主 ${hostPlatform}。` +
      ' 请在对应平台的 runner/机器上运行（CI 使用 windows-latest / macos-15(-intel) 矩阵）。'
    );
  }
  if (arch !== hostArch) {
    throw new Error(
      `monitor-engine 需按目标架构原生构建：请求架构 ${arch}，当前宿主架构 ${hostArch}。` +
      ' macOS 请在对应架构的 runner 上分别运行（如 macos-15-intel→x64、macos-15→arm64）。'
    );
  }

  const python = args.python || process.env.BIDMONITOR_PYTHON || (hostPlatform === 'win32' ? 'python' : 'python3');

  const probe = spawnSync(python, ['-c', 'import PyInstaller, sys; print(PyInstaller.__version__); print(sys.version)'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (probe.status !== 0) {
    console.error(probe.stdout || '');
    console.error(probe.stderr || '');
    throw new Error(
      `Python 解释器 "${python}" 不可用或未安装 PyInstaller。` +
      ` 请先执行：${python} -m pip install --require-hashes -r vendor/monitor/deploy/requirements.lock && ${python} -m pip install "pyinstaller==6.22.3"`
    );
  }
  console.log(`[monitor-engine] 目标 ${platform}/${arch}，Python=${python}，PyInstaller=${probe.stdout.trim().split(/\r?\n/)[0]}`);

  // 清掉旧产物，避免上一次构建残留被误当成本次结果；build.py 也会 --clean --noconfirm。
  fs.rmSync(outDir, { recursive: true, force: true });

  const result = spawnSync(python, [buildScript], {
    cwd: repoRoot,
    stdio: 'inherit',
    env: {
      ...process.env,
      PYTHONUTF8: '1',
      PYTHONIOENCODING: 'utf-8',
      BUILD_PLATFORM: platform,
      BUILD_ARCH: arch,
    },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`monitor-engine 构建失败：exit ${result.status}`);

  // 存在性断言：electron-builder 的 extraResources 缺文件时不会总是报错，必须在这里卡住。
  const stat = fs.statSync(exePath, { throwIfNoEntry: false });
  if (!stat || !stat.isFile() || stat.size === 0) {
    throw new Error(`未生成监测引擎可执行文件：${exePath}`);
  }
  const totalBytes = fs.readdirSync(outDir, { withFileTypes: true }).reduce((sum, entry) => {
    const full = path.join(outDir, entry.name);
    if (entry.isFile()) return sum + fs.statSync(full).size;
    if (entry.isDirectory()) {
      const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).reduce((acc, item) => {
        const p = path.join(dir, item.name);
        if (item.isFile()) return acc + fs.statSync(p).size;
        return item.isDirectory() ? acc + walk(p) : acc;
      }, 0);
      return sum + walk(full);
    }
    return sum;
  }, 0);
  console.log(`[monitor-engine] OK：${exePath}（目录 ${(totalBytes / 1024 / 1024).toFixed(1)} MB）`);
}

try {
  main();
} catch (error) {
  console.error(`[monitor-engine] 失败：${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
