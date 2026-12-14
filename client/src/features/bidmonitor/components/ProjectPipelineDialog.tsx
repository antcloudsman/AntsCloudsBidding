import { useCallback, useEffect, useRef, useState } from 'react';
import { AppDialog, ProgressBar, useToast } from '../../../shared/ui';
import type { BidProject } from '../../../shared/types';
import type { TechnicalPlanState } from '../../technical-plan/types';
import { defaultContentGenerationOptions } from '../../technical-plan/contentGenerationOptions';
import { computePipelineView, type PipelineStep, type PipelineStepId } from '../services/pipelineView';
import OutlineSelectionDialog from '../../technical-plan/components/OutlineSelectionDialog';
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
  const [state, setState] = useState<TechnicalPlanState | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<PipelineStepId | ''>('');
  const [lastMessage, setLastMessage] = useState('');
  /** 本次会话已导出的文件（导出结果不在 TechnicalPlanState 里） */
  const [exportedPath, setExportedPath] = useState('');
  const [sectionChoiceId, setSectionChoiceId] = useState('');
  const [selectingSection, setSelectingSection] = useState(false);
  const [savingSelection, setSavingSelection] = useState(false);
  const [outlineConfirmOpen, setOutlineConfirmOpen] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    try {
      const next = await window.yibiao?.technicalPlan?.loadState();
      if (mountedRef.current && next) setState(next as TechnicalPlanState);
    } catch (error) {
      if (mountedRef.current) setLastMessage(error instanceof Error ? error.message : '读取项目状态失败');
    }
  }, []);

  // 打开时读取一次，之后在"有任务在跑"时轮询
  useEffect(() => {
    if (!open) return;
    setLoading(true);
    void refresh().finally(() => {
      if (mountedRef.current) setLoading(false);
    });
  }, [open, refresh]);

  const view = computePipelineView(state, { exported: Boolean(exportedPath), exportedPath });
  // 一级目录确认数据来自任务 stats（与「目录生成」页同源）
  const outlineSelection = (state?.outlineGenerationTask?.stats as { outline_selection?: OutlineSelectionState } | undefined)?.outline_selection;
  const anyRunning = view.steps.some((step) => step.status === 'running');

  // 只要向导开着就轮询：任务刚启动时状态可能还没置为 running，
  // 若只在 anyRunning 时轮询会形成死锁（界面永远停在"待开始"）。
  // loadState 是本地 SQLite 读，2 秒一次可以接受。
  useEffect(() => {
    if (!open) return;
    const timer = window.setInterval(() => void refresh(), anyRunning ? 1500 : 2500);
    return () => window.clearInterval(timer);
  }, [open, anyRunning, refresh]);

  const runStep = async (stepId: PipelineStepId) => {
    if (!state) return;
    setBusy(stepId);
    setLastMessage('');
    try {
      if (stepId === 'analysis') {
        const result = await window.yibiao?.tasks.startBidAnalysis({
          mode: state.bidAnalysisMode,
          selected_task_ids: state.bidAnalysisSelectedTaskIds,
          force_rerun: false,
        });
        if (result?.phase === 'waiting-selection') {
          setLastMessage('该项目包含多个标段，请到「投标文件 → 招标文件解析」选择要投的标段。');
        } else {
          setLastMessage('解析任务已启动，进度会自动刷新。');
        }
      } else if (stepId === 'outline') {
        const result = await window.yibiao?.tasks.startOutlineGeneration({ no_technical_score_mode: false });
        if (result && typeof result === 'object' && 'phase' in result && result.phase === 'waiting-selection') {
          setLastMessage('目录方案需要确认，请到「投标文件 → 目录生成」选择方案后继续。');
        } else {
          setLastMessage('目录生成任务已启动，进度会自动刷新。');
        }
      } else if (stepId === 'content') {
        // 与「投标文件」页一致：先生成全局事实，再生成正文
        if (!state.globalFacts?.length) {
          await window.yibiao?.tasks.startGlobalFactsGeneration({ globalFactsMode: state.globalFactsMode || 'omit' });
          setLastMessage('已启动全局事实设定，完成后会自动继续；稍后再点一次「生成正文」。');
        } else {
          await window.yibiao?.tasks.startContentGeneration({
            regenerate: true,
            generationOptions: state.contentGenerationOptions || defaultContentGenerationOptions,
          });
          setLastMessage('正文生成任务已启动，进度会自动刷新。');
        }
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

  /** 导出 Word：沿用既有导出链路（静默导出可传 output_path；此处走原生另存为对话框）。 */
  const handleExport = async () => {
    setBusy('export');
    setLastMessage('');
    try {
      const result = await window.yibiao?.export.exportWord({ source: 'technical-plan' });
      if (result?.success) {
        const path = result.path || result.target_path || '';
        setExportedPath(path);
        setLastMessage(path ? `已导出：${path}` : '已导出 Word');
        showToast('已导出 Word', 'success');
      } else {
        setLastMessage(result?.message || '导出未成功');
      }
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
    </AppDialog>
  );
}
