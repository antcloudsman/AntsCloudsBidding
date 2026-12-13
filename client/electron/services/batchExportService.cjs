/**
 * 批量 Word 导出调度器。
 *
 * 设计要点（对应 docs/SILENT-EXPORT.md §2.2）：
 * - **串行**执行：导出会占用 technicalExport.beginExport() 的互斥锁，并发会互相打断；
 * - **失败隔离**：单个任务失败只记入 failed 清单，不中断整批；
 * - **进度聚合**：每项前后各推一次事件，便于 UI 显示 n/N；
 * - 只依赖 exportService.exportWord，不碰它的内部实现。
 *
 * 任务的两种形态：
 * 1. { source: 'technical-plan', output_path, export_format? }
 *    ——导出**当前**工作区里的投标项目。注意 prepare() 读的是当前工作区状态，
 *      因此一批任务实际是同一项目的多次导出（不同模板/不同路径）。
 *      跨项目批量导出需要「存档槽位」能力，见 INTEGRATION_PLAN §4.4，尚未实现。
 * 2. { source: 'payload', output_path, payload: {...} }
 *    ——调用方自带完整快照（outline + export_format），不读工作区。
 */

const MAX_TASKS = 100;

function normalizeTask(raw, index) {
  if (!raw || typeof raw !== 'object') {
    return { error: '任务必须是对象' };
  }
  const outputPath = String(raw.output_path || raw.outputPath || '').trim();
  if (!outputPath) {
    return { error: '缺少 output_path' };
  }
  const source = raw.source === 'payload' ? 'payload' : 'technical-plan';
  if (source === 'payload' && (!raw.payload || typeof raw.payload !== 'object')) {
    return { error: 'source=payload 时必须提供 payload 快照' };
  }
  return {
    index,
    source,
    outputPath,
    overwrite: raw.overwrite === true,
    exportFormat: raw.export_format || raw.exportFormat,
    payload: raw.payload,
    label: String(raw.label || '').trim() || outputPath,
  };
}

function createBatchExportService({ exportService }) {
  let running = false;

  /**
   * 串行导出。
   * @param {{ tasks: unknown[], overwrite?: boolean }} request
   * @param {(progress: object) => void} [onProgress]
   */
  async function run(request = {}, onProgress) {
    if (running) {
      return { success: false, message: '已有批量导出任务在运行', busy: true, successItems: [], failedItems: [] };
    }
    const rawTasks = Array.isArray(request.tasks) ? request.tasks : [];
    if (!rawTasks.length) {
      return { success: false, message: '没有要导出的任务', successItems: [], failedItems: [] };
    }
    if (rawTasks.length > MAX_TASKS) {
      return { success: false, message: `一次最多 ${MAX_TASKS} 个任务，当前 ${rawTasks.length} 个`, successItems: [], failedItems: [] };
    }

    running = true;
    const successItems = [];
    const failedItems = [];
    const total = rawTasks.length;
    const globalOverwrite = request.overwrite === true;

    const report = (payload) => {
      try {
        onProgress?.({ total, done: successItems.length + failedItems.length, ...payload });
      } catch {
        // 进度回调失败不影响导出本身。
      }
    };

    report({ phase: 'started', message: `开始批量导出，共 ${total} 项` });

    try {
      for (let index = 0; index < total; index += 1) {
        const task = normalizeTask(rawTasks[index], index);
        if (task.error) {
          failedItems.push({ index, label: `第 ${index + 1} 项`, reason: task.error, phase: 'validate' });
          report({ phase: 'item-failed', index, message: `第 ${index + 1} 项：${task.error}` });
          continue;
        }

        report({ phase: 'item-started', index, label: task.label, message: `正在导出：${task.label}` });

        try {
          const payload = task.source === 'payload'
            ? { ...task.payload, output_path: task.outputPath, overwrite: task.overwrite || globalOverwrite }
            : {
              source: 'technical-plan',
              ...(task.exportFormat ? { export_format: task.exportFormat } : {}),
              output_path: task.outputPath,
              overwrite: task.overwrite || globalOverwrite,
            };

          const result = await exportService.exportWord(payload);
          if (result?.success) {
            successItems.push({ index, label: task.label, path: result.path || task.outputPath });
            report({ phase: 'item-success', index, label: task.label, message: `已导出：${task.label}` });
          } else {
            failedItems.push({
              index,
              label: task.label,
              reason: result?.message || '导出未成功',
              conflict: Boolean(result?.conflict),
              phase: result?.conflict ? 'conflict' : 'export',
            });
            report({ phase: 'item-failed', index, label: task.label, message: `${task.label}：${result?.message || '导出未成功'}` });
          }
        } catch (error) {
          failedItems.push({ index, label: task.label, reason: error?.message || String(error), phase: 'export' });
          report({ phase: 'item-failed', index, label: task.label, message: `${task.label}：${error?.message || error}` });
        }
      }
    } finally {
      running = false;
    }

    const message = failedItems.length
      ? `批量导出完成：成功 ${successItems.length} 项，失败 ${failedItems.length} 项`
      : `批量导出完成：全部 ${successItems.length} 项成功`;
    report({ phase: 'done', message });

    return {
      success: failedItems.length === 0,
      message,
      total,
      successCount: successItems.length,
      failedCount: failedItems.length,
      successItems,
      failedItems,
    };
  }

  return { run, isRunning: () => running };
}

module.exports = { createBatchExportService, MAX_TASKS };
