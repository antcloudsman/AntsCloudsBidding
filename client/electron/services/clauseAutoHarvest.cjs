/**
 * 检查任务完成 → 自动沉淀废标条款（P5 前置）。
 *
 * 两个来源：
 * 1. `bid-analysis`（技术方案里的招标文件解析）→ technical_plan_bid_items.discardedBids
 * 2. `rejection-items-extraction`（废标项检查里的"无效与废标项解析"）
 *    → rejectionCheckStore.loadRejectionCheck().invalidBidAndRejectionItems.content
 *
 * 为什么两个都要：两条解析链路各自产出同样格式的条款 markdown，
 * 用户实际用哪条不应该影响条款库的积累速度。
 *
 * 约束：只读既有解析结果，不额外调模型；失败静默，仅记录最近状态。
 */

const BID_ANALYSIS_TASK_TYPE = 'bid-analysis';
const REJECTION_EXTRACTION_TASK_TYPE = 'rejection-items-extraction';
const HARVEST_TASK_TYPES = new Set([BID_ANALYSIS_TASK_TYPE, REJECTION_EXTRACTION_TASK_TYPE]);

function createClauseAutoHarvest({
  rejectionClauseStore,
  technicalPlanStore,
  rejectionCheckStore,
  projectWorkspaceService,
  getTaskService,
}) {
  const handled = new Set();
  const MAX_HANDLED = 200;
  /** 有界记忆（复审 L-5）。 */
  function rememberHandled(taskId) {
    if (!taskId) return;
    handled.add(taskId);
    while (handled.size > MAX_HANDLED) {
      const oldest = handled.values().next().value;
      if (oldest === undefined) break;
      handled.delete(oldest);
    }
  }
  /** 任务 id → 启动时项目（同 checkAutoSync：避免运行中切项目导致沉淀归属错误）。 */
  const projectByTask = new Map();
  const MAX_TRACKED_TASKS = 200;
  let lastRun = null;

  /** 按任务类型取条款 markdown 与来源标题。 */
  function readSource(taskType) {
    if (taskType === REJECTION_EXTRACTION_TASK_TYPE) {
      const state = rejectionCheckStore?.loadRejectionCheck?.();
      const content = state?.invalidBidAndRejectionItems?.content || '';
      const tenderName = state?.tenderDocument?.fileName || '';
      return { content, sourceTitle: tenderName || '废标项解析·未命名招标文件', from: 'rejection-check' };
    }
    const plan = technicalPlanStore?.loadTechnicalPlan?.();
    const content = plan?.bidAnalysisTasks?.discardedBids?.content || '';
    const sourceTitle = plan?.outlineData?.project_name || plan?.tenderFile?.fileName || '未命名项目';
    return { content, sourceTitle, from: 'technical-plan' };
  }

  function handleTaskEvent(event) {
    const task = event?.task;
    const taskType = String(task?.type || '');
    if (!HARVEST_TASK_TYPES.has(taskType)) return null;
    const taskId = String(task.task_id || '');
    // 先在任何状态事件上锁定归属，再判断是否成功
    if (taskId && !projectByTask.has(taskId)) {
      projectByTask.set(taskId, projectWorkspaceService?.describe?.()?.projectId || '');
      while (projectByTask.size > MAX_TRACKED_TASKS) {
        const oldest = projectByTask.keys().next().value;
        if (oldest === undefined) break;
        projectByTask.delete(oldest);
      }
    }
    if (String(task?.status || '') !== 'success') return null;
    if (taskId && handled.has(taskId)) return null;

    let source = null;
    try {
      source = readSource(taskType);
    } catch (error) {
      lastRun = { at: new Date().toISOString(), harvested: false, message: `读取解析结果失败：${error?.message || error}` };
      return lastRun;
    }
    if (!String(source.content || '').trim()) {
      lastRun = {
        at: new Date().toISOString(),
        harvested: false,
        message: taskType === REJECTION_EXTRACTION_TASK_TYPE
          ? '本次解析未产出废标条款内容'
          : '本次解析未包含废标条款结果',
      };
      return lastRun;
    }

    const current = projectWorkspaceService?.describe?.();
    const projectId = (taskId && projectByTask.get(taskId)) || current?.projectId || '';
    if (taskId) projectByTask.delete(taskId);
    rememberHandled(taskId);
    try {
      const result = rejectionClauseStore.harvestFromMarkdown({
        projectId,
        sourceTitle: source.sourceTitle,
        markdown: source.content,
      });
      lastRun = {
        at: new Date().toISOString(),
        harvested: true,
        from: source.from,
        projectId,
        ...result,
        message: `新增 ${result.added} 条，合并 ${result.updated} 条`,
      };
    } catch (error) {
      lastRun = { at: new Date().toISOString(), harvested: false, message: `沉淀失败：${error?.message || error}` };
    }
    return lastRun;
  }

  function start() {
    const taskService = getTaskService?.();
    if (typeof taskService?.subscribeCallback !== 'function') return () => {};
    return taskService.subscribeCallback((event) => {
      try {
        handleTaskEvent(event);
      } catch {
        // 静默：不影响解析任务
      }
    });
  }

  return { start, handleTaskEvent, snapshot: () => (lastRun ? { ...lastRun } : null) };
}

module.exports = {
  createClauseAutoHarvest,
  BID_ANALYSIS_TASK_TYPE,
  REJECTION_EXTRACTION_TASK_TYPE,
  HARVEST_TASK_TYPES,
};
