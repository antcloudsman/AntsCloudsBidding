const { ipcMain, app, BrowserWindow } = require('electron');
const path = require('node:path');
const { analyzeTenderImpact } = require('../services/tenderImpactService.cjs');
const { fetchAttachmentList, downloadAttachments, discoverAttachmentsFromPage, classifyAttachment, isAttachmentDownloadable } = require('../services/tenderAttachmentService.cjs');
const { renderAndExtractAttachments } = require('../services/tenderAttachmentRenderer.cjs');
const { openLoginWindow, sameOrigin } = require('../services/tenderLoginWindow.cjs');

/**
 * 投标项目主档的 IPC 通道（竞标侧唯一的项目事实源）。
 *
 * 招标文件上传走既有导入链（taskService.importTenderDocument）：
 * 不传路径时由 fileService 弹出原生选择框，导入成功后把版本记入版本链，
 * 并把项目阶段推进到 tender_uploaded。
 */
function registerBidProjectIpc({ bidProjectStore, taskService, technicalPlanStore, getBidMonitorSidecar, projectWorkspaceService, checkModuleBridge, checkAutoSync }) {
  /** 渲染公告页时拿到的会话上下文（projectId -> { cookieHeader, referer }），供下载复用。 */
  const renderContextCache = new Map();
  ipcMain.handle('bidproject:create-from-notice', (_event, payload) => bidProjectStore.createFromNotice(payload || {}));
  ipcMain.handle('bidproject:list', (_event, query) => bidProjectStore.list(query || {}));
  /** M-5：列表页聚合（失效章节/版本/产物/动作），把 4×N 次 IPC 合并为 1 次。 */
  ipcMain.handle('bidproject:list-summary', (_event, query) => bidProjectStore.listWithSummary(query || {}));
  ipcMain.handle('bidproject:get', (_event, projectId) => bidProjectStore.get(projectId));
  /**
   * 不再暴露 `bidproject:set-stage`。
   * 直接写 stage 会绕过缴费门禁、上传门禁与检查门禁（可一步置为 checked/exported），
   * 阶段变化只允许通过 `bidproject:transition` 的状态机动作发生。
   * store 内的 setStage 仅保留给迁移脚本，IPC 与 preload 均不暴露。
   */
  ipcMain.handle('bidproject:remove', (_event, projectId) => {
    const id = String(projectId || '').trim();
    if (!id) throw new Error('缺少项目标识');
    const result = bidProjectStore.remove(id);
    // 解除工作区绑定，避免 current.json 悬空指向已删除项目（复审发现）
    projectWorkspaceService.releaseProject(id);
    return result;
  });
  ipcMain.handle('bidproject:stats', () => bidProjectStore.stats());
  ipcMain.handle('bidproject:events', (_event, projectId) => bidProjectStore.events(projectId));
  ipcMain.handle('bidproject:stages', () => bidProjectStore.STAGES.map((stage) => ({
    stage,
    label: bidProjectStore.STAGE_LABELS[stage] || stage,
  })));
  ipcMain.handle('bidproject:tender-versions', (_event, projectId) => bidProjectStore.listTenderVersions(projectId));
  /* ---------- P0：命令式状态机 ---------- */
  ipcMain.handle('bidproject:allowed-actions', (_event, projectId) => bidProjectStore.allowedActions(projectId));
  ipcMain.handle('bidproject:transition', (_event, payload = {}) => {
    const projectId = String(payload.projectId || '').trim();
    if (!projectId) throw new Error('缺少项目标识');
    return bidProjectStore.transition(projectId, String(payload.action || ''), payload);
  });
  ipcMain.handle('bidproject:set-fee-status', (_event, payload = {}) => {
    const projectId = String(payload.projectId || '').trim();
    if (!projectId) throw new Error('缺少项目标识');
    return bidProjectStore.setFeeStatus(projectId, String(payload.status || ''));
  });
  ipcMain.handle('bidproject:set-review-note', (_event, payload = {}) => {
    const projectId = String(payload.projectId || '').trim();
    if (!projectId) throw new Error('缺少项目标识');
    return bidProjectStore.setReviewNote(projectId, String(payload.note || ''));
  });
  ipcMain.handle('bidproject:export-artifacts', (_event, projectId) => bidProjectStore.listExportArtifacts(projectId));
  ipcMain.handle('bidproject:record-export', (_event, payload = {}) => {
    const projectId = String(payload.projectId || '').trim();
    if (!projectId) throw new Error('缺少项目标识');
    // 异步：产物哈希改为流式计算（大文件不进内存），不接受调用方传入的哈希
    return bidProjectStore.recordExportArtifact(projectId, payload);
  });

/* ---------- P3：检查报告与导出门禁 ---------- */
  ipcMain.handle('bidproject:check-gate', (_event, projectId) => bidProjectStore.checkGate(projectId));
  ipcMain.handle('bidproject:check-runs', (_event, projectId) => bidProjectStore.listCheckRuns(projectId));
  ipcMain.handle('bidproject:check-issues', (_event, payload = {}) => {
    const projectId = String(payload.projectId || '').trim();
    if (!projectId) throw new Error('缺少项目标识');
    return bidProjectStore.listCheckIssues(projectId, { resolution: String(payload.resolution || '') });
  });
  ipcMain.handle('bidproject:record-check', (_event, payload = {}) => {
    const projectId = String(payload.projectId || '').trim();
    if (!projectId) throw new Error('缺少项目标识');
    return bidProjectStore.recordCheckRun(projectId, payload);
  });
  ipcMain.handle('bidproject:resolve-check-issue', (_event, payload = {}) => {
    const issueId = String(payload.issueId || '').trim();
    if (!issueId) throw new Error('缺少问题标识');
    return bidProjectStore.resolveCheckIssue(issueId, String(payload.resolution || ''), String(payload.note || ''));
  });
  ipcMain.handle('bidproject:set-required-checks', (_event, payload = {}) => {
    const projectId = String(payload.projectId || '').trim();
    if (!projectId) throw new Error('缺少项目标识');
    return bidProjectStore.setRequiredChecks(projectId, payload.types || []);
  });
/* ---------- P3.1：从三个检查模块同步真实结果 ---------- */
  ipcMain.handle('bidproject:sync-checks', (_event, projectId) => {
    const id = String(projectId || '').trim();
    if (!id) throw new Error('缺少项目标识');
    return checkModuleBridge.syncFromModules(id);
  });
  ipcMain.handle('bidproject:peek-checks', (_event, projectId) => {
    const id = String(projectId || '').trim();
    if (!id) throw new Error('缺少项目标识');
    return checkModuleBridge.peek(id);
  });
/* ---------- P3.1：检查任务完成后的自动同步 ---------- */
  ipcMain.handle('bidproject:check-autosync-status', () => checkAutoSync?.snapshot?.() || null);
  /**
   * 诊断用：模拟"某类检查任务已完成"，触发一次自动同步。
   * 只做同步（读模块真实结果写门禁），不伪造检查数据，因此可安全暴露。
   */
  ipcMain.handle('bidproject:trigger-check-autosync', (_event, taskType) => {
    const type = String(taskType || '').trim();
    if (!type) throw new Error('缺少任务类型');
    return checkAutoSync.handleTaskEvent({
      task: { type, status: 'success', task_id: `diagnostic-${Date.now()}` },
    });
  });
  /* ---------- P0：项目 ↔ 工作区强绑定 ---------- */
  ipcMain.handle('bidproject:ensure-workspace', (_event, projectId) => projectWorkspaceService.ensureLoaded(projectId));
  ipcMain.handle('bidproject:assert-workspace', (_event, projectId) => projectWorkspaceService.assertBound(projectId));
  ipcMain.handle('bidproject:workspace-info', () => projectWorkspaceService.describe());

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
    const pageUrl = String(payload.pageUrl || project.url || '').trim();

    // 1) 先问引擎归档清单：GET /api/projects/{key}/attachments（{items,root}）。
    //    引擎明确报错（401/403/404/429/5xx）时直接返回失败，绝不静默吞成「无附件」；
    //    只有接口成功且 items 为空时，才回退到公告页 HTML/渲染发现。
    let engineAttachments = [];
    let engineListError = '';
    let engineListed = false;
    if (noticeKey) {
      const sidecar = getBidMonitorSidecar?.();
      if (!sidecar) {
        return { success: false, source: 'engine', message: '监测引擎未就绪，无法读取附件清单，请先启动监测引擎后重试' };
      }
      try {
        engineAttachments = await fetchAttachmentList({ sidecar, noticeKey });
        engineListed = true;
      } catch (error) {
        engineListError = error?.message || String(error);
      }
      if (engineListError) {
        return {
          success: false,
          source: 'engine',
          attachments: [],
          importableCount: 0,
          message: `读取监测引擎附件清单失败：${engineListError}`,
        };
      }
    }
    if (engineAttachments.length) {
      // 只统计引擎已归档完成（status === 'done'）且类型可解析的项；pending/failed 不计入、也不默认下载。
      const importableCount = engineAttachments.filter(isAttachmentDownloadable).length;
      const pendingCount = engineAttachments.filter((item) => item.kind === 'pending').length;
      const failedCount = engineAttachments.filter((item) => item.kind === 'failed').length;
      const unfinishedParts = [
        pendingCount ? `${pendingCount} 个引擎尚未归档完成` : '',
        failedCount ? `${failedCount} 个引擎归档失败` : '',
      ].filter(Boolean);
      return {
        success: true,
        source: 'engine',
        attachments: engineAttachments,
        importableCount,
        message: unfinishedParts.length
          ? `找到 ${engineAttachments.length} 个附件（其中 ${unfinishedParts.join('、')}，暂不能下载）`
          : `找到 ${engineAttachments.length} 个附件`,
      };
    }

    // 2) 引擎清单成功但为空（或项目没有 sourceKey，未经引擎收录）：静态解析公告页 HTML
    if (!pageUrl) return { success: false, message: '该项目没有公告链接，无法解析附件' };
    const discovered = await discoverAttachmentsFromPage({ pageUrl });
    if (discovered.attachments.length) {
      return {
        success: true,
        source: 'page',
        attachments: discovered.attachments,
        importableCount: discovered.attachments.filter((item) => item.kind === 'importable' || item.kind === 'unknown').length,
        message: discovered.message,
      };
    }

    // 3) 真渲染：多数平台把附件块交给前端 JS 渲染，静态 HTML 没有 href。
    //    用隐藏 BrowserWindow 渲染一次再取 DOM，一套代码覆盖所有 JS 渲染站点。
    const rendered = await renderAndExtractAttachments({ pageUrl });
    if (rendered.cookieHeader || rendered.referer || rendered.cookieByHost) {
      renderContextCache.set(projectId, {
        cookieHeader: rendered.cookieHeader || '',
        cookieByHost: rendered.cookieByHost || {},
        referer: rendered.referer || pageUrl,
      });
    }
    const renderedAttachments = rendered.attachments.map((item) => classifyAttachment(item));
    if (renderedAttachments.length) {
      return {
        success: true,
        source: 'render',
        attachments: renderedAttachments,
        importableCount: renderedAttachments.filter((item) => item.kind === 'importable' || item.kind === 'unknown').length,
        diagnostics: rendered.diagnostics,
        loginRequired: Boolean(rendered.loginRequired),
        message: rendered.message,
      };
    }
    return {
      success: true,
      source: 'page',
      attachments: [],
      importableCount: 0,
      // 带上渲染诊断：说明是「真没附件」还是「有附件但抓不到」，便于支持与后续适配
      diagnostics: rendered.diagnostics,
      // 需登录时页面上的证据（checkLogin/登录文案/密码框），UI 据此引导用户登录
      loginRequired: Boolean(rendered.loginRequired),
      loginEvidence: rendered.loginEvidence || null,
      message: `${discovered.message}；${rendered.message}`,
    };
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
    const ctx = renderContextCache.get(projectId) || {};
    const results = await downloadAttachments({
      attachments: selected,
      targetDir,
      cookieHeader: ctx.cookieHeader || '',
      cookieByHost: ctx.cookieByHost || {},
      referer: ctx.referer || String(project.url || ''),
      // 引擎归档项（带 id）走 /api/attachments/{id}/download；直链兜底项忽略 sidecar。
      sidecar: getBidMonitorSidecar?.() || null,
    });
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
/**
   * 打开内嵌登录窗口：登录态与后续抓取共用同一 session，
   * 关窗后用户直接重试「抓取附件」即可。只允许打开与公告同源的地址。
   */
  ipcMain.handle('bidproject:open-login-window', async (_event, payload = {}) => {
    const projectId = String(payload.projectId || '').trim();
    if (!projectId) return { success: false, closed: false, message: '缺少项目标识' };
    const project = bidProjectStore.get(projectId);
    if (!project) return { success: false, closed: false, message: '项目不存在' };
    const projectUrl = String(project.url || '').trim();
    const targetUrl = String(payload.url || projectUrl || '').trim();
    if (!targetUrl) return { success: false, closed: false, message: '该项目没有公告链接' };
    /**
     * S8-03：只允许打开与项目公告同源的地址。
     * 之前渲染层传任意 http(s) URL 都会在默认 session 的登录窗口里打开（可被诱导打开钓鱼站点）。
     */
    if (projectUrl && !sameOrigin(targetUrl, projectUrl)) {
      return { success: false, closed: false, message: '登录窗口只能打开与项目公告链接同源的地址' };
    }
    const parentWindow = BrowserWindow.getFocusedWindow() || undefined;
    return openLoginWindow({ pageUrl: targetUrl, parentWindow });
  });
  /** 上传招标文件：导入成功后记版本并推进阶段。 */
  ipcMain.handle('bidproject:upload-tender', async (_event, payload = {}) => {
    const projectId = String(payload.projectId || '').trim();
    if (!projectId) return { success: false, message: '缺少项目标识' };
    const project = bidProjectStore.get(projectId);
    if (!project) return { success: false, message: '项目不存在' };

    // P0：上传前先把该项目的工作区准备好并校验归属，避免文件导进别的项目。
    try {
      projectWorkspaceService.ensureLoaded(projectId);
      projectWorkspaceService.assertBound(projectId);
    } catch (error) {
      return { success: false, message: error?.message || '工作区绑定失败' };
    }

    // 上传守卫（缴费 + 阶段）在 store 层，这里提前给出可读提示。
    try {
      bidProjectStore.assertTenderUploadAllowed(projectId);
    } catch (error) {
      return { success: false, message: error?.message || '当前状态不允许上传招标文件' };
    }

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
