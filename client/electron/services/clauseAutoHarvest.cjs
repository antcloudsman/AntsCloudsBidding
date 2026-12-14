/**
 * 招标文件解析完成后，自动把废标条款沉淀进条款库。
 *
 * 为什么放这里而不是让用户点按钮：条款库的价值在于"越跑越厚"，
 * 依赖用户主动沉淀就永远攒不起来。解析结果本来就已经在库里，顺手写一次几乎零成本。
 *
 * 约束：
 * - 只处理 `bid-analysis` 的 success；
 * - 只读既有解析结果，不额外调用模型；
 * - 失败静默（不打断解析链路），但记录最近一次状态供排查。
 */

const BID_ANALYSIS_TASK_TYPE = 'bid-analysis';

function createClauseAutoHarvest({ rejectionClauseStore, technicalPlanStore, projectWorkspaceService, getTaskService }) {
  const handled = new Set();
  let lastRun = null;

  function handleTaskEvent(event) {
    const task = event?.task;
    if (String(task?.type || '') !== BID_ANALYSIS_TASK_TYPE) return null;
    if (String(task?.status || '') !== 'success') return null;
    const taskId = String(task.task_id || '');
    if (taskId && handled.has(taskId)) return null;

    let plan = null;
    try {
      plan = technicalPlanStore.loadTechnicalPlan();
    } catch (error) {
      lastRun = { at: new Date().toISOString(), harvested: false, message: `读取解析结果失败：${error?.message || error}` };
      return lastRun;
    }
    const content = plan?.bidAnalysisTasks?.discardedBids?.content || '';
    if (!String(content).trim()) {
      lastRun = { at: new Date().toISOString(), harvested: false, message: '本次解析未包含废标条款结果' };
      return lastRun;
    }

    const current = projectWorkspaceService.describe();
    const projectId = current?.projectId || '';
    const sourceTitle = plan?.outlineData?.project_name || plan?.tenderFile?.fileName || '未命名项目';
    if (taskId) handled.add(taskId);
    try {
      const result = rejectionClauseStore.harvestFromMarkdown({ projectId, sourceTitle, markdown: content });
      lastRun = {
        at: new Date().toISOString(),
        harvested: true,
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

module.exports = { createClauseAutoHarvest, BID_ANALYSIS_TASK_TYPE };
