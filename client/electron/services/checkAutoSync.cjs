/**
 * 检查任务完成 → 自动写门禁（P3.1 续）。
 *
 * 背景：P3.1 已能把三个检查模块的真实结果映射进门禁报告，但需要用户手动点「重新同步」。
 * 实际使用中用户跑完检查就去点导出，若忘了同步，门禁仍显示"缺少检查"，
 * 会让人误以为门禁坏了。这里在任务成功回调里自动同步。
 *
 * 设计要点：
 * - **只处理成功**：检查失败/取消不改门禁，避免用半截结果污染记录；
 * - **按任务 id 去重**：同一个任务完成可能触发多次事件（进度帧也走同一通道）；
 * - **归属保护**：只同步"当前工作区所属项目"，没有归属则跳过——
 *   绝不能在项目 B 的检查结果上写项目 A 的门禁；
 * - **失败静默**：同步出错只记录状态，不打断任务链路。
 */

/** 完成后应触发同步的任务类型。 */
const CHECK_TASK_TYPES = new Set([
  'blind-check-run',
  'rejection-check-run',
  'duplicate-analysis',
]);

const TASK_LABELS = {
  'blind-check-run': '暗标合规检查',
  'rejection-check-run': '废标项检查',
  'duplicate-analysis': '查重分析',
};

function createCheckAutoSync({ checkModuleBridge, projectWorkspaceService, getTaskService }) {
  /** 已经处理过的任务 id（避免同一任务多次事件重复同步）。 */
  const handled = new Set();
  let lastRun = null;

  function snapshot() {
    return lastRun ? { ...lastRun } : null;
  }

  /** 处理一条任务事件；返回 null 表示忽略。 */
  function handleTaskEvent(event) {
    const task = event?.task;
    const type = String(task?.type || '');
    if (!CHECK_TASK_TYPES.has(type)) return null;
    if (String(task?.status || '') !== 'success') return null;
    const taskId = String(task.task_id || '');
    if (taskId && handled.has(taskId)) return null;

    // 只同步当前工作区所属项目：没有归属就不要凭空写门禁
    const current = projectWorkspaceService.describe();
    if (!current?.projectId) {
      lastRun = {
        at: new Date().toISOString(),
        taskType: type,
        taskLabel: TASK_LABELS[type] || type,
        projectId: '',
        skipped: true,
        reason: '当前没有绑定的项目工作区',
      };
      return lastRun;
    }

    if (taskId) handled.add(taskId);
    try {
      const result = checkModuleBridge.syncFromModules(current.projectId);
      const synced = (result?.results || []).filter((item) => item.synced);
      lastRun = {
        at: new Date().toISOString(),
        taskType: type,
        taskLabel: TASK_LABELS[type] || type,
        projectId: current.projectId,
        skipped: false,
        syncedTypes: synced.map((item) => item.type),
        gateOk: Boolean(result?.gate?.ok),
      };
    } catch (error) {
      lastRun = {
        at: new Date().toISOString(),
        taskType: type,
        taskLabel: TASK_LABELS[type] || type,
        projectId: current.projectId,
        skipped: false,
        error: error?.message || String(error),
      };
    }
    return lastRun;
  }

  /** 订阅 Main 侧任务事件；返回取消订阅函数。 */
  function start() {
    const taskService = getTaskService?.();
    if (typeof taskService?.subscribeCallback !== 'function') return () => {};
    return taskService.subscribeCallback((event) => {
      try {
        handleTaskEvent(event);
      } catch {
        // 自动同步失败不影响任务本身
      }
    });
  }

  return { start, handleTaskEvent, snapshot };
}

module.exports = { createCheckAutoSync, CHECK_TASK_TYPES };
