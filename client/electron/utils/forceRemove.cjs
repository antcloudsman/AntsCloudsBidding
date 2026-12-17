const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// Windows 句柄延迟释放与只读属性都会让删除报这些错误码。
const lockErrorCodes = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY']);

function isFileLockError(error) {
  return lockErrorCodes.has(error?.code);
}

/** Windows 上 fs.copyFile 会连带拷贝只读属性,删除前统一清掉。 */
function clearReadonlyDeep(targetPath) {
  let stats;
  try {
    stats = fs.lstatSync(targetPath);
  } catch {
    return;
  }
  try {
    fs.chmodSync(targetPath, stats.isDirectory() ? 0o777 : 0o666);
  } catch {
    // 清属性失败不阻断,交给删除重试
  }
  if (!stats.isDirectory()) return;
  let names = [];
  try {
    names = fs.readdirSync(targetPath);
  } catch {
    return;
  }
  for (const name of names) {
    clearReadonlyDeep(path.join(targetPath, name));
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** 自实现重试:新版 Node 的 rmSync 原生 maxRetries 对 EPERM 并不可靠,句柄释放延迟需手动等待。 */
function rmWithRetrySync(targetPath) {
  let lastError;
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      fs.rmSync(targetPath, { recursive: true, force: true });
      return;
    } catch (error) {
      lastError = error;
      if (!isFileLockError(error)) throw error;
      sleepSync(120);
    }
  }
  throw lastError;
}

/**
 * 删除用完即弃的临时目录，失败只交给 onError，不抛出，不影响已经得到的结果。
 * 外部程序（杀毒、索引等）以共享删除方式打开其中文件时，rmSync 会报 ENOTEMPTY 且自带重试不等待；
 * 异步 rm 可以直接删除，遇到强占用时按 retryDelay 递增等待后重试。
 */
async function removeTemporaryDir(targetPath, onError) {
  try {
    await fs.promises.rm(targetPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  } catch (error) {
    onError?.(error);
  }
}

/** 软锁(句柄带 share-delete)时可把目标改名移入回收目录,物理删除延迟到下次清理。 */
function moveToTrashSync(targetPath, trashDir) {
  fs.mkdirSync(trashDir, { recursive: true });
  const trashName = `${Date.now()}-${crypto.randomBytes(4).toString('hex')}-${path.basename(targetPath)}`;
  const trashPath = path.join(trashDir, trashName);
  fs.renameSync(targetPath, trashPath);
  return trashPath;
}

const pendingDeletesFileName = 'pending-deletes.json';
const pendingDeletesLimit = 100;

function getEntryFingerprint(targetPath) {
  try {
    const stats = fs.lstatSync(targetPath);
    return {
      type: stats.isDirectory() ? 'dir' : 'file',
      size: stats.size,
      mtime_ms: stats.mtimeMs,
    };
  } catch {
    return null;
  }
}

function readPendingDeletes(trashDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(trashDir, pendingDeletesFileName), 'utf-8'));
    return Array.isArray(parsed) ? parsed.filter((item) => item && typeof item.path === 'string' && item.path) : [];
  } catch {
    return [];
  }
}

function writePendingDeletes(trashDir, entries) {
  try {
    const filePath = path.join(trashDir, pendingDeletesFileName);
    if (!entries.length) {
      fs.rmSync(filePath, { force: true });
      return;
    }
    fs.mkdirSync(trashDir, { recursive: true });
    fs.writeFileSync(filePath, `${JSON.stringify(entries.slice(-pendingDeletesLimit), null, 2)}\n`, 'utf-8');
  } catch {
    // 登记失败不阻断清理流程
  }
}

/**
 * 硬锁(占用者是本应用进程等无法强杀/移动的情况)时登记延迟删除:
 * 自有进程的句柄在应用重启后必然释放,下次启动统一补删。
 * 记录文件指纹,若路径后来被合法新内容复用则放弃补删,避免误删用户数据。
 */
function deferRemoval(targetPath, trashDir) {
  const fingerprint = getEntryFingerprint(targetPath);
  if (!fingerprint) return;
  const resolved = path.resolve(targetPath);
  const entries = readPendingDeletes(trashDir).filter((item) => item.path !== resolved);
  entries.push({ path: resolved, ...fingerprint });
  writePendingDeletes(trashDir, entries);
}

/**
 * 强制删除工作区文件或目录,按五级递进:
 * 1. 清只读属性 + 重试删除(覆盖句柄延迟释放);
 * 2. 仍被占用时定位占用进程,外部进程与自有子进程(openxmlhelper 等)一律强杀;
 * 3. 占用者属于本应用进程(Main/渲染进程)时无法自杀,记录 self-locked 日志;
 * 4. 强杀后仍删不掉且提供 trashDir 时,尝试改名移入回收目录(对软锁有效);
 * 5. 改名也失败且 deferOnFailure 开启时,登记延迟删除并放行,重启后由启动清理补删。
 * 走不到第 5 级(未开启 defer)且仍失败时抛出原始错误,由调用方包装提示。
 */
function forceRemoveSync(targetPath, { onEvent, trashDir, deferOnFailure = false } = {}) {
  if (!fs.existsSync(targetPath)) return;
  clearReadonlyDeep(targetPath);
  /**
   * S8-05：删除时不再同步探测占用进程（PowerShell Add-Type + Restart Manager，最长 30 秒）
   * 也不强杀外部进程（用户可能正在编辑同一份 Word/WPS 文档，强杀会丢未保存内容）。
   * 两步走：
   * 1) 少量同步重试删除（处理句柄延迟释放，最多约 1 秒阻塞）；
   * 2) 仍被占用时改名移入回收目录（软锁有效），失败则登记延迟删除（重启后补删）。
   * deferOnFailure=false 的调用方（投标模版等以文件存在判定状态）仍直接抛错，由调用方提示用户。
   */
  try {
    rmWithRetrySync(targetPath);
    return;
  } catch (error) {
    if (!isFileLockError(error)) throw error;
    onEvent?.('force-remove.locked', { target_path: targetPath, code: error?.code });
    if (!trashDir) throw error;
    try {
      const trashPath = moveToTrashSync(targetPath, trashDir);
      onEvent?.('force-remove.moved-to-trash', { target_path: targetPath, trash_path: trashPath });
      return;
    } catch (renameError) {
      onEvent?.('force-remove.trash-move-failed', {
        target_path: targetPath,
        code: renameError?.code,
        error: renameError?.message || String(renameError),
      });
    }
    if (!deferOnFailure) throw error;
    deferRemoval(targetPath, trashDir);
    onEvent?.('force-remove.deferred', { target_path: targetPath });
  }
}

function processPendingDeletes(trashDir, onEvent) {
  const entries = readPendingDeletes(trashDir);
  if (!entries.length) return;
  const remaining = [];
  for (const entry of entries) {
    const fingerprint = getEntryFingerprint(entry.path);
    if (!fingerprint) continue;
    if (fingerprint.type !== entry.type || fingerprint.size !== entry.size || fingerprint.mtime_ms !== entry.mtime_ms) {
      onEvent?.('force-remove.pending-delete-dropped', { target_path: entry.path });
      continue;
    }
    try {
      clearReadonlyDeep(entry.path);
      fs.rmSync(entry.path, { recursive: true, force: true });
      onEvent?.('force-remove.pending-delete-completed', { target_path: entry.path });
    } catch (error) {
      remaining.push(entry);
      onEvent?.('force-remove.pending-delete-skipped', { target_path: entry.path, code: error?.code });
    }
  }
  writePendingDeletes(trashDir, remaining);
}

/** 启动时调用:补删延迟删除条目,并清空回收目录中已移入的残留;仍被占用的留到下次。 */
function cleanupTrashDirSync(trashDir, { onEvent } = {}) {
  processPendingDeletes(trashDir, onEvent);
  let names = [];
  try {
    names = fs.readdirSync(trashDir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name === pendingDeletesFileName) continue;
    const targetPath = path.join(trashDir, name);
    try {
      clearReadonlyDeep(targetPath);
      fs.rmSync(targetPath, { recursive: true, force: true });
    } catch (error) {
      onEvent?.('force-remove.trash-cleanup-skipped', { target_path: targetPath, code: error?.code });
    }
  }
}

module.exports = {
  cleanupTrashDirSync,
  clearReadonlyDeep,
  forceRemoveSync,
  isFileLockError,
  removeTemporaryDir,
};
