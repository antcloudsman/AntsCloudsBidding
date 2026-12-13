const { ipcMain, app } = require('electron');
const path = require('node:path');
const { analyzeTenderImpact } = require('../services/tenderImpactService.cjs');
const { fetchAttachmentList, downloadAttachments } = require('../services/tenderAttachmentService.cjs');

/**
 * 投标项目主档的 IPC 通道（竞标侧唯一的项目事实源）。
 *
 * 招标文件上传走既有导入链（taskService.importTenderDocument）：
 * 不传路径时由 fileService 弹出原生选择框，导入成功后把版本记入版本链，
 * 并把项目阶段推进到 tender_uploaded。
 */
function registerBidProjectIpc({ bidProjectStore, taskService, technicalPlanStore, getBidMonitorSidecar }) {
  ipcMain.handle('bidproject:create-from-notice', (_event, payload) => bidProjectStore.createFromNotice(payload || {}));
  ipcMain.handle('bidproject:list', (_event, query) => bidProjectStore.list(query || {}));
  ipcMain.handle('bidproject:get', (_event, projectId) => bidProjectStore.get(projectId));
  ipcMain.handle('bidproject:set-stage', (_event, payload) => {
    const { projectId, stage, note } = payload || {};
    return bidProjectStore.setStage(projectId, stage, note);
  });
  ipcMain.handle('bidproject:remove', (_event, projectId) => bidProjectStore.remove(projectId));
  ipcMain.handle('bidproject:stats', () => bidProjectStore.stats());
  ipcMain.handle('bidproject:events', (_event, projectId) => bidProjectStore.events(projectId));
  ipcMain.handle('bidproject:stages', () => bidProjectStore.STAGES.map((stage) => ({
    stage,
    label: bidProjectStore.STAGE_LABELS[stage] || stage,
  })));
  ipcMain.handle('bidproject:tender-versions', (_event, projectId) => bidProjectStore.listTenderVersions(projectId));

  /** 变更影响分析：比对最近两版招标文件，给出变更条款与受影响章节。 */
  ipcMain.handle('bidproject:tender-impact', (_event, payload = {}) => {
    const projectId = String(payload.projectId || '').trim();
    if (!projectId) return { ready: false, reason: 'missing-project', message: '缺少项目标识' };
    const versions = bidProjectStore.listTenderVersions(projectId);
    return analyzeTenderImpact({
      versions,
      outlineTitles: Array.isArray(payload.outlineTitles) ? payload.outlineTitles : [],
    });
  });

/** 目录节点失效标记：招标文件改版后按命中章节打标，用于驱动「只重做失效章节」。 */
  ipcMain.handle('bidproject:mark-stale', (_event, payload = {}) => {
    const projectId = String(payload.projectId || '').trim();
    if (!projectId) throw new Error('缺少项目标识');
    return bidProjectStore.markNodesStale(projectId, payload.nodes || [], payload.reason || '');
  });
  ipcMain.handle('bidproject:clear-stale', (_event, payload = {}) => {
    const projectId = String(payload.projectId || '').trim();
    if (!projectId) throw new Error('缺少项目标识');
    return bidProjectStore.clearStaleNodes(projectId, Array.isArray(payload.nodeIds) ? payload.nodeIds : null);
  });
  ipcMain.handle('bidproject:stale-nodes', (_event, projectId) => bidProjectStore.listStaleNodes(projectId));

/**
   * 抓取公告附件清单：从监测引擎读已解析的附件（不重复抓 HTML）。
   * 需要 sidecar 与项目上的 sourceKey（公告 key）。
   */
  ipcMain.handle('bidproject:list-attachments', async (_event, payload = {}) => {
    const projectId = String(payload.projectId || '').trim();
    if (!projectId) return { success: false, message: '缺少项目标识' };
    const project = bidProjectStore.get(projectId);
    if (!project) return { success: false, message: '项目不存在' };
    const noticeKey = String(project.sourceKey || '').trim();
    if (!noticeKey) return { success: false, message: '该项目没有关联的公告标识，无法抓取附件' };
    try {
      const sidecar = getBidMonitorSidecar?.();
      if (!sidecar) return { success: false, message: '监测引擎未初始化，无法读取附件' };
      const attachments = await fetchAttachmentList({ sidecar, noticeKey });
      return {
        success: true,
        attachments,
        importableCount: attachments.filter((item) => item.kind === 'importable' || item.kind === 'unknown').length,
        message: attachments.length ? `找到 ${attachments.length} 个附件` : '该公告没有可用附件',
      };
    } catch (error) {
      return { success: false, message: error?.message || '读取附件清单失败' };
    }
  });

  /**
   * 下载选中附件并按既有导入链导入，成功后记录版本并推进阶段。
   * 只下载调用方明确选中的项（前端默认只勾选可解析的）。
   */
  ipcMain.handle('bidproject:download-attachments', async (_event, payload = {}) => {
    const projectId = String(payload.projectId || '').trim();
    if (!projectId) return { success: false, message: '缺少项目标识' };
    const project = bidProjectStore.get(projectId);
    if (!project) return { success: false, message: '项目不存在' };
    const selected = Array.isArray(payload.attachments) ? payload.attachments : [];
    if (!selected.length) return { success: false, message: '没有选中要下载的附件' };

    const targetDir = path.join(app.getPath('userData'), 'bid-projects', projectId, 'attachments');
    const results = await downloadAttachments({ attachments: selected, targetDir });
    const downloadedPaths = results.filter((item) => item.success && item.path).map((item) => item.path);

    if (!downloadedPaths.length) {
      return {
        success: false,
        message: results[0]?.reason || '全部附件下载失败',
        results,
      };
    }

    const imported = await taskService.importTenderDocument(downloadedPaths);
    if (!imported?.success) {
      return {
        success: false,
        message: imported?.message || '附件已下载，但解析失败',
        results,
        downloadedPaths,
      };
    }

    let fileNames = [];
    try {
      const state = technicalPlanStore.loadTechnicalPlan();
      fileNames = (state?.tenderFiles || []).map((file) => String(file.fileName || '')).filter(Boolean);
    } catch {
      fileNames = downloadedPaths.map((item) => path.basename(item));
    }

    const mergedMarkdown = String(imported.markdown || '');
    const recorded = bidProjectStore.recordTenderVersion(projectId, {
      fileNames,
      fileName: fileNames[0] || '',
      markdownChars: mergedMarkdown.length,
      markdown: mergedMarkdown,
      source: 'attachment-fetch',
      note: String(payload.note || ''),
    });

    return {
      success: true,
      message: `已下载并导入 ${downloadedPaths.length} 个附件`,
      results,
      version: recorded.version,
      project: recorded.project,
    };
  });
  /** 上传招标文件：导入成功后记版本并推进阶段。 */
  ipcMain.handle('bidproject:upload-tender', async (_event, payload = {}) => {
    const projectId = String(payload.projectId || '').trim();
    if (!projectId) return { success: false, message: '缺少项目标识' };
    const project = bidProjectStore.get(projectId);
    if (!project) return { success: false, message: '项目不存在' };

    const imported = await taskService.importTenderDocument(Array.isArray(payload.filePaths) ? payload.filePaths : []);
    if (!imported?.success) {
      return { success: false, canceled: Boolean(imported?.canceled), message: imported?.message || '招标文件导入失败' };
    }

    const documents = Array.isArray(imported.documents) && imported.documents.length ? imported.documents : [];
    // 导入成功时返回体不带文件清单，权威清单在技术方案状态里（tenderFiles）。
    let fileNames = documents.map((item) => String(item.file_name || '')).filter(Boolean);
    if (!fileNames.length) {
      try {
        const state = technicalPlanStore.loadTechnicalPlan();
        fileNames = (state?.tenderFiles || []).map((file) => String(file.fileName || '')).filter(Boolean);
      } catch {
        // 读不到状态不影响版本记录，fileNames 留空并用首文件名兜底。
      }
    }
    const contentHash = String(documents[0]?.content_hash || '');
    const markdownChars = String(imported.markdown || '').length;

    const recorded = bidProjectStore.recordTenderVersion(projectId, {
      fileNames,
      fileName: fileNames[0] || '',
      contentHash,
      markdownChars,
      markdown: String(imported.markdown || ''),
      source: 'manual-upload',
      note: String(payload.note || ''),
    });
    return {
      success: true,
      message: `已导入招标文件：${fileNames.join('、') || '（未命名）'}`,
      version: recorded.version,
      project: recorded.project,
    };
  });
}

module.exports = { registerBidProjectIpc };
