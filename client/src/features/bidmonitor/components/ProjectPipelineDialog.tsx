import { useCallback, useEffect, useRef, useState } from 'react';
import { AppDialog, ProgressBar, usePromptDialog, useToast } from '../../../shared/ui';
import type { BidProject, CheckGateStatus, CheckIssue, CheckType } from '../../../shared/types';
import type { TechnicalPlanState } from '../../technical-plan/types';
import { defaultContentGenerationOptions } from '../../technical-plan/contentGenerationOptions';
import { computePipelineView, type PipelineStep, type PipelineStepId } from '../services/pipelineView';
import OutlineSelectionDialog from '../../technical-plan/components/OutlineSelectionDialog';
import CheckDialog from './CheckDialog';
import type { OutlineSelectionItem, OutlineSelectionState } from '../../technical-plan/types';

interface ProjectPipelineDialogProps {
  open: boolean;
  project: BidProject | null;
  onOpenChange: (open: boolean) => void;
  /** 需要用户去处理高级设置时的跳转（例如打开投标文件页） */
  onOpenAdvanced?: () => void;
  /** 打开附件抓取（复用监测页已有的面板） */
  onOpenAttachments?: () => void;
  /** 上传本地招标文件 */
  onUploadTender?: () => void;
}

/**
 * 引导式生成向导：把「解析 → 目录 → 正文」收敛成四步，每步一个主按钮。
 *
 * 设计原则：
 * - 只做编排，不重写任务链路：所有动作都调用既有 tasks/technicalPlan IPC；
 * - 每步状态来自真实技术方案状态（`computePipelineView`），不做本地猜测；
 * - 需要人工决策的环节（选标段、确认目录方案）不在这里硬做，而是明确提示并给跳转；
 * - 轮询 + 任务事件双保险，避免"点了按钮但界面不动"。
 */
export default function ProjectPipelineDialog({
  open,
  project,
  onOpenChange,
  onOpenAdvanced,
  onOpenAttachments,
  onUploadTender,
}: ProjectPipelineDialogProps) {
  const { showToast } = useToast();
  /** H-6：应用内输入弹窗（替代 Electron 不支持的 window.prompt）。 */
  const promptDialog = usePromptDialog();
  const [state, setState] = useState<TechnicalPlanState | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<PipelineStepId | ''>('');
  const [lastMessage, setLastMessage] = useState('');
  /** 本次会话已导出的文件（导出结果不在 TechnicalPlanState 里） */
  const [exportedPath, setExportedPath] = useState('');
  /**
   * 静默导出目录（第二轮）：选定后导出不再弹「另存为」，直接写入
   * `${dir}\\<项目名>-<时间>.docx`；留空则保持原生对话框。
   */
  const [silentExportDir, setSilentExportDir] = useState(() => {
    try {
      return localStorage.getItem('yibiao:silent-export-dir') || '';
    } catch {
      return '';
    }
  });
  const [sectionChoiceId, setSectionChoiceId] = useState('');
  const [selectingSection, setSelectingSection] = useState(false);
  const [savingSelection, setSavingSelection] = useState(false);
  const [outlineConfirmOpen, setOutlineConfirmOpen] = useState(false);
  /** P2：当前工作区归属（进入向导时强制建立/校验，防止串项目） */
  const [workspace, setWorkspace] = useState<{ slotId: string; projectId: string } | null>(null);
  const [gate, setGate] = useState<CheckGateStatus | null>(null);
  const [checkIssues, setCheckIssues] = useState<CheckIssue[]>([]);
  const [checkDialogOpen, setCheckDialogOpen] = useState(false);
  const [bindingError, setBindingError] = useState('');
  const mountedRef = useRef(true);
  /** 上一次门禁是否通过：用于把"自动标记检查完成"做成边缘触发（N-8）。 */
  const previousGateOkRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  /** P3：读取检查门禁与未处理问题（门禁不在 TechnicalPlanState 里，需要单独拉）。 */
  const refreshGate = useCallback(async () => {
    const projectId = project?.projectId;
    if (!projectId) return;
    try {
      const [status, issues] = await Promise.all([
        window.yibiao?.bidprojects?.checkGate(projectId),
        window.yibiao?.bidprojects?.listCheckIssues({ projectId }),
      ]);
      if (!mountedRef.current) return;
      setGate(status || null);
      setCheckIssues((issues || []).filter((item) => item.resolution === 'open'));
      /**
       * 门禁通过后自动把阶段推进到「检查完成」。
       * 只在「未通过 → 通过」的跳变时触发一次（复审 N-8）：
       * 早期实现每 2.5 秒轮询都会调用，阶段已是 checked 后每次都被状态机拒绝、
       * 产生大量注定失败的 IPC。
       */
      const becameOk = Boolean(status?.ok) && !previousGateOkRef.current;
      previousGateOkRef.current = Boolean(status?.ok);
      if (becameOk) {
        void window.yibiao?.bidprojects
          ?.transition({ projectId, action: 'mark-checked' })
          .catch(() => undefined);
      }
    } catch {
      // 门禁读取失败不阻断界面；导出时仍会被后端拒绝
    }
  }, [project?.projectId]);

  const refresh = useCallback(async () => {
    try {
      const next = await window.yibiao?.technicalPlan?.loadState();
      if (mountedRef.current && next) setState(next as TechnicalPlanState);
    } catch (error) {
      if (mountedRef.current) setLastMessage(error instanceof Error ? error.message : '读取项目状态失败');
    }
  }, []);

  /**
   * P2：进入向导必须先建立/校验工作区归属。
   * 这是"项目 A 的生成绝不能读到项目 B 的工作区"的唯一保证点。
   */
  const bindWorkspace = useCallback(async () => {
    const projectId = project?.projectId;
    if (!projectId) return false;
    try {
      const info = await window.yibiao?.bidprojects?.ensureWorkspace(projectId);
      if (!mountedRef.current) return true;
      if (info?.slotId) {
        setWorkspace({ slotId: info.slotId, projectId });
        setBindingError('');
      }
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : '工作区绑定失败';
      if (mountedRef.current) {
        setBindingError(message);
        setWorkspace(null);
      }
      return false;
    }
  }, [project?.projectId]);

  // 打开时：先绑工作区，再读取状态
  useEffect(() => {
    if (!open) return;
    setLoading(true);
    setExportedPath('');
    void (async () => {
      const ok = await bindWorkspace();
      if (ok) {
        await refresh();
        await refreshGate();
      }
    })().finally(() => {
      if (mountedRef.current) setLoading(false);
    });
  }, [open, bindWorkspace, refresh]);

  const checkSummary = gate
    ? [
      gate.missing.length ? `缺 ${gate.missing.map((item) => item.label).join('/')}` : '',
      gate.failed.length ? `未通过 ${gate.failed.map((item) => item.label).join('/')}` : '',
      gate.blocking.length ? `${gate.blocking.length} 个高风险未处理` : '',
    ].filter(Boolean).join('；')
    : '';
  const view = computePipelineView(state, {
    exported: Boolean(exportedPath),
    exportedPath,
    checkOk: Boolean(gate?.ok),
    checkSummary,
  });
  // 一级目录确认数据来自任务 stats（与「目录生成」页同源）
  const outlineSelection = (state?.outlineGenerationTask?.stats as { outline_selection?: OutlineSelectionState } | undefined)?.outline_selection;
  const anyRunning = view.steps.some((step) => step.status === 'running');

  // 只要向导开着就轮询：任务刚启动时状态可能还没置为 running，
  // 若只在 anyRunning 时轮询会形成死锁（界面永远停在"待开始"）。
  // loadState 是本地 SQLite 读，2 秒一次可以接受。
  useEffect(() => {
    if (!open) return;
    const timer = window.setInterval(() => {
      void refresh();
      void refreshGate();
    }, anyRunning ? 1500 : 2500);
    return () => window.clearInterval(timer);
  }, [open, anyRunning, refresh]);

  /** P2：动作执行前复核工作区归属；不匹配则重新绑定一次（并如实报错）。 */
  const ensureBound = async () => {
    const projectId = project?.projectId;
    if (!projectId) throw new Error('缺少项目标识，无法执行');
    try {
      const bound = await window.yibiao?.bidprojects?.assertWorkspace(projectId);
      if (bound?.slotId) return bound.slotId;
    } catch {
      // 归属不匹配 → 尝试重建绑定（会保存/加载槽位），失败则抛出
      const ok = await bindWorkspace();
      if (!ok) throw new Error(bindingError || '当前工作区不属于该项目，已阻止操作');
      const bound = await window.yibiao?.bidprojects?.assertWorkspace(projectId);
      if (bound?.slotId) return bound.slotId;
    }
    throw new Error('当前工作区不属于该项目，已阻止操作');
  };

  /** P2：驱动 P0 状态机；已推进过的阶段不重复报错。 */
  const advanceStage = async (action: string) => {
    const projectId = project?.projectId;
    if (!projectId) return;
    try {
      await window.yibiao?.bidprojects?.transition({ projectId, action });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // 已经是目标阶段或更后阶段时不算失败
      if (/不能执行/.test(message)) return;
      throw error;
    }
  };

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  const runStep = async (stepId: PipelineStepId) => {
    if (!state) return;
    setBusy(stepId);
    setLastMessage('');
    try {
      await ensureBound();
      if (stepId === 'analysis') {
        await advanceStage('start-analysis');
        const result = await window.yibiao?.tasks.startBidAnalysis({
          mode: state.bidAnalysisMode,
          selected_task_ids: state.bidAnalysisSelectedTaskIds,
          force_rerun: false,
        });
        if (result?.phase === 'waiting-selection') {
          setLastMessage('该项目包含多个标段，请在下方选择投标范围继续。');
        } else {
          setLastMessage('解析任务已启动，进度会自动刷新。');
        }
      } else if (stepId === 'outline') {
        const result = await window.yibiao?.tasks.startOutlineGeneration({ no_technical_score_mode: false });
        if (result && typeof result === 'object' && 'phase' in result && result.phase === 'waiting-selection') {
          setLastMessage('目录方案需要确认，请在下方「确认目录方案」中处理。');
        } else {
          setLastMessage('目录生成任务已启动，进度会自动刷新。');
        }
      } else if (stepId === 'content') {
        // P2：一次点击完成"全局事实 → 正文"的自动衔接，用户不必再点第二次
        if (!state.globalFacts?.length) {
          await window.yibiao?.tasks.startGlobalFactsGeneration({ globalFactsMode: state.globalFactsMode || 'omit' });
          setLastMessage('正在生成全局事实，完成后会自动开始生成正文…');
          let facts = 0;
          for (let i = 0; i < 160; i += 1) {
            await sleep(3000);
            const fresh = await window.yibiao?.technicalPlan?.loadState();
            facts = (fresh?.globalFacts || []).length;
            if (facts > 0) break;
          }
          if (!facts) {
            setLastMessage('全局事实生成超时，请稍后重试或到「投标文件」页手动触发。');
            await refresh();
            return;
          }
          setLastMessage(`全局事实已生成（${facts} 组），正在启动正文生成…`);
        }
        await advanceStage('start-drafting');
        await window.yibiao?.tasks.startContentGeneration({
          regenerate: true,
          generationOptions: state.contentGenerationOptions || defaultContentGenerationOptions,
        });
        setLastMessage('正文生成任务已启动，进度会自动刷新。');
      }
      await refresh();
    } catch (error) {
      const message = error instanceof Error ? error.message : '启动失败';
      setLastMessage(message);
      showToast(message, 'error');
    } finally {
      if (mountedRef.current) setBusy('');
    }
  };

  /** 内嵌标段选择：直接调用既有 selectBidSection，成功后刷新状态。 */
  const handleSelectSection = async (sectionId: string) => {
    const selectedSection = (state?.bidSections || []).find((section) => section.id === sectionId);
    if (!selectedSection) {
      showToast('未找到选择的投标范围', 'error');
      return;
    }
    setSelectingSection(true);
    try {
      const result = await window.yibiao?.technicalPlan.selectBidSection(selectedSection);
      if (!result?.success) {
        showToast(result?.message || '投标范围选择失败', 'error');
        return;
      }
      showToast(result.message || '已选择投标范围', 'success');
      setSectionChoiceId('');
      await refresh();
    } catch (error) {
      showToast(error instanceof Error ? error.message : '投标范围选择失败', 'error');
    } finally {
      if (mountedRef.current) setSelectingSection(false);
    }
  };

  /** 内嵌目录确认：把选中的一级目录提交给正在等待的任务。 */
  const handleConfirmOutline = async (items: OutlineSelectionItem[], selectedIds: string[]) => {
    const taskId = state?.outlineGenerationTask?.task_id;
    if (!taskId) {
      showToast('当前没有等待确认的目录任务', 'error');
      return;
    }
    setSavingSelection(true);
    try {
      await window.yibiao?.technicalPlan.saveOutlineSelection({ taskId, items, selectedIds });
      showToast('已确认目录选择', 'success');
      await refresh();
    } catch (error) {
      showToast(error instanceof Error ? error.message : '保存目录选择失败', 'error');
    } finally {
      if (mountedRef.current) setSavingSelection(false);
    }
  };

  /**
   * 导出 Word 并登记产物。
   * P2：导出前复核工作区归属；成功后写 bid_project_export（绑定项目+槽位+招标文件版本+哈希），
   * 并把阶段推进到 exported。登记失败不影响文件本身，但要如实告知。
   */
  /** 选择静默导出目录（记住上次选择；清空后恢复原生另存为）。 */
  const pickSilentExportDir = async () => {
    try {
      const picked = await window.yibiao?.file?.selectDirectory({
        title: '选择静默导出目录',
        defaultPath: silentExportDir || undefined,
      });
      if (!picked?.success || !picked.path) return;
      setSilentExportDir(picked.path);
      try {
        localStorage.setItem('yibiao:silent-export-dir', picked.path);
      } catch {
        // 记不住目录不影响本次导出
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : '选择目录失败', 'error');
    }
  };

  const handleExport = async () => {
    setBusy('export');
    setLastMessage('');
    try {
      await ensureBound();
      let overrideReason = '';
      if (!gate?.ok) {
        /**
         * H-6：Electron 渲染层没有 window.prompt（调用即抛错，会被当成"导出失败"）。
         * 改为应用内弹窗收集跳过原因。
         */
        const input = await promptDialog.ask({
          title: '跳过检查门禁',
          description: `检查门禁未通过${checkSummary ? `（${checkSummary}）` : ''}。如确需导出，请填写跳过原因，会记入项目事件。`,
          placeholder: '例如：客户要求先出草案，检查稍后补做',
          requiredMessage: '跳过检查必须填写原因',
          confirmLabel: '继续导出',
        });
        if (input === null) {
          setLastMessage('已取消导出');
          return;
        }
        overrideReason = input;
      }
      let outputPath = '';
      if (silentExportDir) {
        const baseTitle = String(project?.title || project?.projectId || '标书').replace(/[\\/:*?"<>|]/g, '_').trim() || '标书';
        const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
        outputPath = `${silentExportDir}\\${baseTitle}-${stamp}.docx`;
      }
      const exportPayload = outputPath
        ? { source: 'technical-plan', output_path: outputPath, overwrite: false }
        : { source: 'technical-plan' };
      const result = await window.yibiao?.export.exportWord(exportPayload);
      if (!result?.success) {
        setLastMessage(result?.message || '导出未成功');
        return;
      }
      const path = result.path || result.target_path || '';
      setExportedPath(path);
      const projectId = project?.projectId;
      if (projectId && path) {
        try {
          const recorded = await window.yibiao?.bidprojects?.recordExport({ projectId, filePath: path, overrideReason });
          const hash = recorded?.artifact?.fileHash ? recorded.artifact.fileHash.slice(0, 12) : '';
          setLastMessage(`已导出并登记：${path}${hash ? `（sha256 ${hash}…）` : ''}`);
        } catch (error) {
          setLastMessage(`已导出：${path}；但产物登记失败：${error instanceof Error ? error.message : String(error)}`);
        }
      } else {
        setLastMessage(path ? `已导出：${path}` : '已导出 Word');
      }
      showToast('已导出 Word', 'success');
    } catch (error) {
      const message = error instanceof Error ? error.message : '导出失败';
      setLastMessage(message);
      showToast(message, 'error');
    } finally {
      if (mountedRef.current) setBusy('');
    }
  };
  const statusLabel: Record<PipelineStep['status'], string> = {
    done: '已完成',
    running: '进行中',
    ready: '待开始',
    blocked: '未就绪',
    attention: '需确认',
    error: '出错',
  };

  const actionLabel = (step: PipelineStep, running: boolean) => {
    if (running) return '进行中…';
    if (step.status === 'done') return '重新执行';
    if (step.id === 'analysis') return '开始解析';
    if (step.id === 'outline') return '生成目录';
    if (step.id === 'content') return state?.globalFacts?.length ? '生成正文' : '开始生成正文';
    return '开始';
  };

  return (
    <AppDialog
      open={open}
      onOpenChange={onOpenChange}
      title="一键生成标书"
      description={project ? `${project.title}` : ''}
      actions={
        <>
          {onOpenAdvanced ? (
            <button type="button" className="secondary-action" onClick={onOpenAdvanced}>打开投标文件页</button>
          ) : null}
          <button type="button" className="primary-action" onClick={() => onOpenChange(false)}>关闭</button>
        </>
      }
    >
      <div className="bm-pipe">
        <div className="bm-pipe-head">
          <strong>{`第 ${Math.min(view.doneCount + 1, view.total)} 步 / 共 ${view.total} 步`}</strong>
          <span>{loading ? '读取中…' : `已完成 ${view.doneCount}/${view.total}`}</span>
        </div>
        {project ? (
          <p className={`bm-pipe-binding${bindingError ? ' is-error' : ''}`}>
            {bindingError
              ? `工作区绑定失败：${bindingError}`
              : workspace
                ? `当前工作区已绑定本项目 · ${workspace.slotId}`
                : '正在绑定项目工作区…'}
          </p>
        ) : null}
        {bindingError ? (
          <button type="button" className="secondary-action" onClick={() => void bindWorkspace().then((ok) => { if (ok) void refresh(); })}>
            重新绑定工作区
          </button>
        ) : null}
        {project && !['paid', 'not_required'].includes(String(project.feeStatus || 'unknown')) ? (
          <p className="bm-pipe-binding is-error">
            缴费状态未确认：请先在项目行把缴费状态设为「已缴费」或「无需缴费」，否则无法上传招标文件。
          </p>
        ) : null}
        <ProgressBar value={view.progress} active={anyRunning} tone={anyRunning ? 'primary' : 'success'} label={`生成进度 ${view.progress}%`} />

        <ol className="bm-pipe-steps">
          {view.steps.map((step, index) => {
            const running = step.status === 'running';
            const current = step.id === view.currentStepId;
            return (
              <li key={step.id} className={`bm-pipe-step is-${step.status}${current ? ' is-current' : ''}`}>
                <div className="bm-pipe-index">{String(index + 1).padStart(2, '0')}</div>
                <div className="bm-pipe-body">
                  <div className="bm-pipe-title">
                    <strong>{step.title}</strong>
                    <span className={`bm-tag bm-tag-${step.status}`}>{statusLabel[step.status]}</span>
                  </div>
                  <p className="bm-pipe-desc">{step.desc}</p>
                  <p className="bm-pipe-detail">{step.detail}</p>
                  {running && typeof step.progress === 'number' ? (
                    <ProgressBar value={step.progress} active label={`${step.title}进度 ${step.progress}%`} />
                  ) : null}
                  {step.attentionHint ? <p className="bm-pipe-hint">{step.attentionHint}</p> : null}

                  {/* 内嵌标段选择：多标段项目不必跳页 */}
                  {step.id === 'analysis' && step.status === 'attention' && (state?.bidSections || []).length ? (
                    <div className="bm-pipe-inline">
                      <p className="bm-pipe-inline-title">请选择本次投标范围</p>
                      <div className="bm-pipe-sections" role="radiogroup" aria-label="投标范围">
                        {(state?.bidSections || []).map((section) => (
                          <label key={section.id} className="bm-pipe-section">
                            <input
                              type="radio"
                              name="pipeline-bid-section"
                              checked={sectionChoiceId === section.id}
                              onChange={() => setSectionChoiceId(section.id)}
                            />
                            <span>{section.title || section.id}</span>
                          </label>
                        ))}
                      </div>
                      <button
                        type="button"
                        className="primary-action"
                        disabled={!sectionChoiceId || selectingSection}
                        onClick={() => void handleSelectSection(sectionChoiceId)}
                      >
                        {selectingSection ? '提交中…' : '确认投标范围'}
                      </button>
                    </div>
                  ) : null}

                  {/* 内嵌目录确认：直接复用「目录生成」页的同一套确认对话框 */}
                  {step.id === 'outline' && step.status === 'attention' ? (
                    <div className="bm-pipe-inline">
                      <p className="bm-pipe-inline-title">一级目录已生成，请确认要保留的章节</p>
                      <button type="button" className="primary-action" onClick={() => setOutlineConfirmOpen(true)}>
                        确认目录方案
                      </button>
                    </div>
                  ) : null}

                  {/* P3：标书检查（门禁） */}
                  {step.id === 'check' ? (
                    <div className="bm-pipe-inline">
                      <p className="bm-pipe-inline-title">{gate?.ok ? '门禁已通过' : '尚未完成必查项'}</p>
                      {checkIssues.length ? (
                        <p className="bm-pipe-inline-title">{`${checkIssues.length} 个未处理问题（其中高风险 ${checkIssues.filter((item) => item.severity === 'high').length} 个）`}</p>
                      ) : null}
                      {/* 允许随时打开查看门禁要求：门禁本身会保护导出，界面不必提前禁用 */}
                      <button
                        type="button"
                        className={step.status === 'ready' ? 'primary-action' : 'secondary-action'}
                        onClick={() => setCheckDialogOpen(true)}
                      >
                        打开检查与门禁
                      </button>
                    </div>
                  ) : null}

                  {/* 导出：正文完成后直接出 Word */}
                  {step.id === 'export' ? (
                    <div className="bm-pipe-inline">
                      <button
                        type="button"
                        className={step.status === 'ready' ? 'primary-action' : 'secondary-action'}
                        disabled={Boolean(busy) || step.status === 'blocked'}
                        onClick={() => void handleExport()}
                      >
                        {busy === 'export' ? '导出中…' : step.status === 'done' ? '重新导出' : '导出 Word'}
                      </button>
                      <button
                        type="button"
                        className="secondary-action"
                        disabled={Boolean(busy)}
                        onClick={() => void pickSilentExportDir()}
                        title="选定目录后导出不再弹「另存为」，直接写入该目录"
                      >
                        选择静默导出目录
                      </button>
                      {silentExportDir ? (
                        <>
                          <span className="bm-pipe-inline-title" title={silentExportDir}>静默导出到：{silentExportDir}</span>
                          <button
                            type="button"
                            className="text-button"
                            disabled={Boolean(busy)}
                            onClick={() => {
                              setSilentExportDir('');
                              try { localStorage.removeItem('yibiao:silent-export-dir'); } catch { /* ignore */ }
                            }}
                          >
                            清除
                          </button>
                        </>
                      ) : null}
                    </div>
                  ) : null}
                </div>
                <div className="bm-pipe-action">
                  {step.id === 'tender' ? (
                    <>
                      {onOpenAttachments ? (
                        <button type="button" className="text-button" onClick={onOpenAttachments}>抓取附件</button>
                      ) : null}
                      {onUploadTender ? (
                        <button type="button" className="text-button" onClick={onUploadTender}>上传文件</button>
                      ) : null}
                    </>
                  ) : (
                    <button
                      type="button"
                      className={step.status === 'ready' || step.status === 'error' ? 'primary-action' : 'secondary-action'}
                      disabled={Boolean(busy) || running || step.status === 'blocked' || step.status === 'attention'}
                      onClick={() => void runStep(step.id)}
                    >
                      {busy === step.id ? '启动中…' : actionLabel(step, running)}
                    </button>
                  )}
                </div>
              </li>
            );
          })}
        </ol>

        {lastMessage ? <p className="bm-pipe-message">{lastMessage}</p> : null}
      </div>

      {project ? (
        <CheckDialog
          open={checkDialogOpen}
          projectId={project.projectId}
          gate={gate}
          issues={checkIssues}
          onOpenChange={setCheckDialogOpen}
          onChanged={() => void refreshGate()}
          onOpenAdvanced={onOpenAdvanced ? () => { setCheckDialogOpen(false); onOpenAdvanced(); } : undefined}
        />
      ) : null}

      {/* 目录确认复用「目录生成」页同一个对话框，行为与高级页一致（含自动确认开关） */}
      {outlineSelection ? (
        <OutlineSelectionDialog
          open={outlineConfirmOpen && Boolean(outlineSelection)}
          selection={outlineSelection}
          saving={savingSelection}
          onDismiss={() => setOutlineConfirmOpen(false)}
          onInteraction={() => {
            const taskId = state?.outlineGenerationTask?.task_id;
            if (taskId) {
              void window.yibiao?.tasks
                .suppressOutlineSelectionAutoConfirmation({ taskId })
                .catch(() => undefined);
            }
          }}
          onConfirm={(items, selectedIds) => {
            void handleConfirmOutline(items, selectedIds).then(() => setOutlineConfirmOpen(false));
          }}
        />
      ) : null}
      {/* H-6：跳过检查原因等必填输入的应用内弹窗 */}
      {promptDialog.dialog}
    </AppDialog>
  );
}
