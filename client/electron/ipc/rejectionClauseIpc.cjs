const { ipcMain } = require('electron');

/**
 * 废标条款库通道。
 *
 * 沉淀来源：解析任务 `discardedBids` 的 markdown（存在 technical_plan_bid_items 里）。
 * 这里只读那份解析结果，不重新调模型——所以沉淀是"顺手完成"，不额外消耗额度。
 */
function registerRejectionClauseIpc({ rejectionClauseStore, technicalPlanStore, bidProjectStore, clauseAutoHarvest, clauseGapService, projectWorkspaceService }) {
  ipcMain.handle('clause:list', (_event, query) => rejectionClauseStore.list(query || {}));
  ipcMain.handle('clause:stats', () => rejectionClauseStore.stats());
  ipcMain.handle('clause:remove', (_event, clauseId) => rejectionClauseStore.remove(clauseId));
  /** 自动沉淀的最近状态（解析成功后是否写过库）。 */
  ipcMain.handle('clause:autoharvest-status', () => clauseAutoHarvest?.snapshot?.() || null);

  /**
   * 风险补全：用条款库比对当前招标文件是否漏了同类常见条款。
   * 不传 markdown 时读当前工作区已解析的废标条款。
   */
  ipcMain.handle('clause:gaps', (_event, payload = {}) => {
    let markdown = String(payload.markdown || '');
    if (!markdown) {
      try {
        const plan = technicalPlanStore.loadTechnicalPlan();
        markdown = plan?.bidAnalysisTasks?.discardedBids?.content || '';
      } catch (error) {
        return { ready: false, reason: 'read-failed', message: `读取解析结果失败：${error?.message || error}`, gaps: [], coveredCount: 0 };
      }
    }
    return clauseGapService.analyze({
      markdown,
      minSourceCount: payload.minSourceCount,
      threshold: payload.threshold,
      limit: payload.limit,
      projectId: payload.projectId || projectWorkspaceService?.describe?.()?.projectId || '',
    });
  });
  /** 第二轮：风险补全处置（已核对 / 忽略 / 加入核对清单），按当前项目隔离。 */
  ipcMain.handle('clause:gap-disposition', (_event, payload = {}) => rejectionClauseStore.saveGapDisposition({
    projectId: payload.projectId || projectWorkspaceService?.describe?.()?.projectId || '',
    clauseId: payload.clauseId,
    status: payload.status,
    note: payload.note,
  }));
  ipcMain.handle('clause:gap-dispositions', (_event, projectId) => rejectionClauseStore.listGapDispositions(
    projectId || projectWorkspaceService?.describe?.()?.projectId || '',
  ));
  /** 诊断用：模拟"招标文件解析完成"以触发自动沉淀（只读既有结果，不伪造数据）。 */
  ipcMain.handle('clause:trigger-autoharvest', (_event, taskType) => clauseAutoHarvest.handleTaskEvent({
    task: {
      type: String(taskType || 'bid-analysis'),
      status: 'success',
      task_id: `diagnostic-${Date.now()}`,
    },
  }));

  /**
   * 从当前技术方案工作区里已解析的废标条款沉淀一次。
   * 没有解析结果时返回可读原因，不假装成功。
   */
  ipcMain.handle('clause:harvest-current', () => {
    let plan = null;
    try {
      plan = technicalPlanStore.loadTechnicalPlan();
    } catch (error) {
      return { harvested: false, message: `读取技术方案失败：${error?.message || error}` };
    }
    const content = plan?.bidAnalysisTasks?.discardedBids?.content || '';
    if (!String(content).trim()) {
      return {
        harvested: false,
        message: '当前工作区还没有「无效标与废标项」解析结果，请先完成招标文件解析',
      };
    }
    const title = plan?.outlineData?.project_name || plan?.tenderFile?.fileName || '未命名项目';
    /**
     * S3-03：当前工作区若已绑定项目，必须归属到该项目。
     * 之前固定传空 projectId，手动沉淀与「按项目沉淀/自动沉淀」用的身份不一致，
     * 同一条款在同一项目里会被当成不同来源计两次。
     */
    const currentProjectId = String(projectWorkspaceService?.describe?.()?.projectId || '').trim();
    const result = rejectionClauseStore.harvestFromMarkdown({
      projectId: currentProjectId,
      sourceTitle: title,
      markdown: content,
    });
    return {
      harvested: true,
      ...result,
      message: `解析出 ${result.parsed} 条，新增 ${result.added} 条，合并 ${result.updated} 条`,
    };
  });

  /**
   * 从指定投标项目沉淀：读取该项目必须先在工作区里。
   * 用于"审核通过后顺手沉淀"的流程入口。
   */
  ipcMain.handle('clause:harvest-project', (_event, projectId) => {
    const id = String(projectId || '').trim();
    if (!id) return { harvested: false, message: '缺少项目标识' };
    const project = bidProjectStore.get(id);
    if (!project) return { harvested: false, message: '项目不存在' };
    let plan = null;
    try {
      plan = technicalPlanStore.loadTechnicalPlan();
    } catch (error) {
      return { harvested: false, message: `读取技术方案失败：${error?.message || error}` };
    }
    const content = plan?.bidAnalysisTasks?.discardedBids?.content || '';
    if (!String(content).trim()) {
      return { harvested: false, message: '当前工作区还没有废标条款解析结果' };
    }
    const result = rejectionClauseStore.harvestFromMarkdown({
      projectId: id,
      sourceTitle: project.title,
      markdown: content,
    });
    return {
      harvested: true,
      ...result,
      message: `解析出 ${result.parsed} 条，新增 ${result.added} 条，合并 ${result.updated} 条`,
    };
  });
}

module.exports = { registerRejectionClauseIpc };
