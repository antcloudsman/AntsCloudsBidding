import type { TechnicalPlanState } from '../../technical-plan/types';

/**
 * 投标项目「引导式生成」流程的状态机（纯函数，便于单测与复用）。
 *
 * 为什么需要它：真实操作里「解析 → 目录 → 正文」分散在三个页面，
 * 且每步都有各自的入口按钮和前置校验，新用户很容易卡在"下一步该点哪里"。
 * 这里把技术方案状态压缩成四个用户能理解的步骤，并明确每步当前该做什么。
 */

export type PipelineStepId = 'tender' | 'analysis' | 'outline' | 'content' | 'check' | 'export';

export type PipelineStepStatus =
  /** 已完成 */
  | 'done'
  /** 正在跑（后台任务进行中） */
  | 'running'
  /** 前置已满足，可以开始 */
  | 'ready'
  /** 前置未满足 */
  | 'blocked'
  /** 需要用户去高级页面做一个决定（选标段 / 确认目录方案） */
  | 'attention'
  /** 上次执行出错 */
  | 'error';

export interface PipelineStep {
  id: PipelineStepId;
  title: string;
  /** 一句话说明这一步在做什么，用业务语言而不是实现术语 */
  desc: string;
  status: PipelineStepStatus;
  /** 当前状态的补充说明，直接展示给用户 */
  detail: string;
  /** 0-100，仅 running 时使用 */
  progress?: number;
  /** 需要在「投标文件」页面处理时给出提示文案 */
  attentionHint?: string;
}

export interface PipelineView {
  steps: PipelineStep[];
  /** 建议的下一步（第一个非 done 的步骤） */
  currentStepId: PipelineStepId;
  doneCount: number;
  total: number;
  /** 整体进度 0-100（按已完成步骤数折算，running 时带上当前步进度） */
  progress: number;
}

function numbers(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

/** 解析步骤是否完成：所选的解析项全部成功。 */
function analysisDone(state: TechnicalPlanState): boolean {
  const selected = state.bidAnalysisSelectedTaskIds || [];
  if (!selected.length) return false;
  const tasks = state.bidAnalysisTasks || {};
  return selected.every((id) => tasks[id]?.status === 'success');
}

function analysisRunning(state: TechnicalPlanState): boolean {
  // 任务对象是权威信号：解析刚开始时进度可能还是 0，只靠进度会漏判。
  if (state.bidAnalysisTask?.status === 'running') return true;
  if (state.bidSectionExtractionTask?.status === 'running') return true;
  const tasks = state.bidAnalysisTasks || {};
  if (Object.values(tasks).some((task) => task?.status === 'running')) return true;
  return numbers(state.bidAnalysisProgress) > 0 && numbers(state.bidAnalysisProgress) < 100;
}

function outlineDone(state: TechnicalPlanState): boolean {
  return Boolean(state.outlineData?.outline?.length);
}

function contentStats(state: TechnicalPlanState) {
  const sections = Object.values(state.contentGenerationSections || {});
  const total = sections.length;
  const success = sections.filter((item) => item?.status === 'success').length;
  const error = sections.filter((item) => item?.status === 'error').length;
  const running = sections.filter((item) => item?.status === 'running').length;
  return { total, success, error, running };
}

/** 后台任务 stats 是宽松结构（上游按任务类型塞不同字段），这里按需取。 */
function statsOf(task: unknown): Record<string, any> {
  const stats = (task as { stats?: unknown } | undefined)?.stats;
  return stats && typeof stats === 'object' ? (stats as Record<string, any>) : {};
}

/**
 * 一级目录已生成但等用户确认：任务状态仍是 running，但 stats.outline_selection 已就绪且未确认。
 * 这是结构化信号（不是日志字符串匹配），上游改动字段时会显式失败而不是静默误判。
 */
function outlineWaitingConfirm(state: TechnicalPlanState): boolean {
  const selection = statsOf(state.outlineGenerationTask).outline_selection;
  return Boolean(selection) && selection.confirmed !== true;
}

/** 商务模版字段值等待确认（正文任务会卡在这一步）。 */
function businessFillWaitingReview(state: TechnicalPlanState): boolean {
  const businessFill = statsOf(state.contentGenerationTask).business_fill;
  return Boolean(businessFill) && businessFill.phase === 'reviewing';
}
export interface PipelineContext {
  /** 本次会话是否已成功导出过（导出结果不在 TechnicalPlanState 里，由调用方传入）。 */
  exported?: boolean;
  /** 已导出的文件路径，用于展示。 */
  exportedPath?: string;
  /** P3：检查门禁是否通过（来自 checkGate，不在 TechnicalPlanState 里）。 */
  checkOk?: boolean;
  /** 门禁未通过的原因摘要，用于步骤说明。 */
  checkSummary?: string;
}

/**
 * 需要用户选择标段的判定，与「招标文件解析」页保持一致：
 * 多标段 + 识别成功 + 至少两个标段 + 尚未选定。
 */
function needsSectionChoice(state: TechnicalPlanState): boolean {
  return state.bidSectionMode === 'multiple'
    && state.bidSectionExtractionStatus === 'success'
    && (state.bidSections || []).length >= 2
    && !state.tenderFile?.selectedSectionTitle;
}

export function computePipelineView(
  state: TechnicalPlanState | null | undefined,
  context: PipelineContext = {},
): PipelineView {
  const empty: PipelineView = {
    steps: [],
    currentStepId: 'tender',
    doneCount: 0,
    total: 6,
    progress: 0,
  };
  if (!state) return empty;

  const hasTender = Boolean(state.tenderFile) || (state.tenderFiles || []).length > 0;
  const analysisOk = analysisDone(state);
  const outlineOk = outlineDone(state);
  const { total, success, error, running } = contentStats(state);

  // ① 招标文件
  const tenderStep: PipelineStep = hasTender
    ? {
      id: 'tender',
      title: '准备招标文件',
      desc: '拿到招标文件（抓取公告附件或本地上传），系统会解析成可检索的正文',
      status: 'done',
      detail: (state.tenderFiles || []).length
        ? `已导入 ${(state.tenderFiles || []).length} 份`
        : '已导入招标文件',
    }
    : {
      id: 'tender',
      title: '准备招标文件',
      desc: '拿到招标文件（抓取公告附件或本地上传），系统会解析成可检索的正文',
      status: 'ready',
      detail: '还没有招标文件',
    };

  // ② 招标文件解析
  let analysisStep: PipelineStep;
  if (!hasTender) {
    analysisStep = {
      id: 'analysis',
      title: '解析招标文件',
      desc: '拆出资格要求、评分办法、技术需求等关键条款',
      status: 'blocked',
      detail: '先准备招标文件',
    };
  } else if (analysisOk) {
    analysisStep = {
      id: 'analysis',
      title: '解析招标文件',
      desc: '拆出资格要求、评分办法、技术需求等关键条款',
      status: 'done',
      detail: '关键条款已拆出',
    };
  } else if (analysisRunning(state)) {
    analysisStep = {
      id: 'analysis',
      title: '解析招标文件',
      desc: '拆出资格要求、评分办法、技术需求等关键条款',
      status: 'running',
      detail: '正在解析…',
      progress: Math.max(0, Math.min(100, numbers(state.bidAnalysisProgress) || numbers(state.bidAnalysisTask?.progress))),
    };
  } else if (needsSectionChoice(state)) {
    analysisStep = {
      id: 'analysis',
      title: '解析招标文件',
      desc: '拆出资格要求、评分办法、技术需求等关键条款',
      status: 'attention',
      detail: `检测到 ${(state.bidSections || []).length} 个标段，等待选择`,
      attentionHint: '',
    };
  } else if (state.bidSectionExtractionStatus === 'error') {
    analysisStep = {
      id: 'analysis',
      title: '解析招标文件',
      desc: '拆出资格要求、评分办法、技术需求等关键条款',
      status: 'error',
      detail: state.bidSectionExtractionError || '标段识别失败',
      attentionHint: '标段识别失败，请到「投标文件 → 招标文件解析」手动选择标段后重试。',
    };
  } else {
    analysisStep = {
      id: 'analysis',
      title: '解析招标文件',
      desc: '拆出资格要求、评分办法、技术需求等关键条款',
      status: 'ready',
      detail: '可以开始解析',
    };
  }

  // ③ 目录生成
  let outlineStep: PipelineStep;
  if (!analysisOk) {
    outlineStep = {
      id: 'outline',
      title: '生成目录',
      desc: '按评分办法与技术需求自动编排章节结构',
      status: 'blocked',
      detail: '先完成招标文件解析',
    };
  } else if (outlineOk) {
    outlineStep = {
      id: 'outline',
      title: '生成目录',
      desc: '按评分办法与技术需求自动编排章节结构',
      status: 'done',
      detail: `已生成 ${state.outlineData?.outline?.length || 0} 个章节`,
    };
  } else if (outlineWaitingConfirm(state)) {
    outlineStep = {
      id: 'outline',
      title: '生成目录',
      desc: '按评分办法与技术需求自动编排章节结构',
      status: 'attention',
      detail: '一级目录已生成，等待确认',
      attentionHint: '系统已生成一级目录方案，请到「投标文件 → 目录生成」确认后才会继续生成完整目录。',
    };  } else if (state.outlineGenerationTask?.status === 'running') {
    outlineStep = {
      id: 'outline',
      title: '生成目录',
      desc: '按评分办法与技术需求自动编排章节结构',
      status: 'running',
      detail: '正在生成目录…',
      progress: Math.max(0, Math.min(100, numbers(state.outlineGenerationTask?.progress))),
    };

  } else if (state.outlineGenerationTask?.status === 'error') {
    outlineStep = {
      id: 'outline',
      title: '生成目录',
      desc: '按评分办法与技术需求自动编排章节结构',
      status: 'error',
      detail: state.outlineGenerationTask?.error || '目录生成失败',
    };
  } else {
    outlineStep = {
      id: 'outline',
      title: '生成目录',
      desc: '按评分办法与技术需求自动编排章节结构',
      status: 'ready',
      detail: '可以开始生成目录',
    };
  }

  // ④ 正文生成
  let contentStep: PipelineStep;
  if (!outlineOk) {
    contentStep = {
      id: 'content',
      title: '生成正文',
      desc: '逐章生成技术方案正文，并做表格与配图排版',
      status: 'blocked',
      detail: '先生成目录',
    };
  } else if (total > 0 && success === total) {
    contentStep = {
      id: 'content',
      title: '生成正文',
      desc: '逐章生成技术方案正文，并做表格与配图排版',
      status: 'done',
      detail: `${success}/${total} 章已完成`,
    };
  } else if (businessFillWaitingReview(state)) {
    contentStep = {
      id: 'content',
      title: '生成正文',
      desc: '逐章生成技术方案正文，并做表格与配图排版',
      status: 'attention',
      detail: '商务模版字段值等待确认',
      attentionHint: '正文任务在等商务模版字段值确认，请到「投标文件 → 生成正文」确认后继续。',
    };
  } else if (state.contentGenerationTask?.status === 'running' || running > 0) {
    contentStep = {
      id: 'content',
      title: '生成正文',
      desc: '逐章生成技术方案正文，并做表格与配图排版',
      status: 'running',
      detail: `正在生成 ${success}/${total || '?'} 章`,
      progress: total ? Math.round((success / total) * 100) : numbers(state.contentGenerationTask?.progress),
    };
  } else if (error > 0) {
    contentStep = {
      id: 'content',
      title: '生成正文',
      desc: '逐章生成技术方案正文，并做表格与配图排版',
      status: 'error',
      detail: `${error} 章生成失败，可重试`,
    };
  } else {
    contentStep = {
      id: 'content',
      title: '生成正文',
      desc: '逐章生成技术方案正文，并做表格与配图排版',
      status: 'ready',
      detail: total ? `已完成 ${success}/${total} 章` : '可以开始生成正文',
    };
  }

  // ⑤ 标书检查（门禁）
  let checkStep: PipelineStep;
  if (context.checkOk) {
    checkStep = {
      id: 'check',
      title: '标书检查',
      desc: '暗标合规、废标项、查重等必查项通过后才能导出',
      status: 'done',
      detail: '必查项已通过',
    };
  } else if (contentStep.status === 'done') {
    checkStep = {
      id: 'check',
      title: '标书检查',
      desc: '暗标合规、废标项、查重等必查项通过后才能导出',
      status: 'ready',
      detail: context.checkSummary || '尚未完成必查项',
    };
  } else {
    checkStep = {
      id: 'check',
      title: '标书检查',
      desc: '暗标合规、废标项、查重等必查项通过后才能导出',
      status: 'blocked',
      detail: '先完成正文生成',
    };
  }

  // ⑥ 导出 Word（要求检查门禁通过）
  let exportStep: PipelineStep;
  if (context.exported) {
    exportStep = {
      id: 'export',
      title: '导出 Word',
      desc: '生成可提交的 .docx，含目录、表格与配图',
      status: 'done',
      detail: context.exportedPath ? `已导出：${context.exportedPath}` : '已导出',
    };
  } else if (checkStep.status === 'done') {
    exportStep = {
      id: 'export',
      title: '导出 Word',
      desc: '生成可提交的 .docx，含目录、表格与配图',
      status: 'ready',
      detail: '检查已通过，可以导出',
    };
  } else {
    exportStep = {
      id: 'export',
      title: '导出 Word',
      desc: '生成可提交的 .docx，含目录、表格与配图',
      status: 'blocked',
      detail: '先完成正文生成',
    };
  }

  const steps = [tenderStep, analysisStep, outlineStep, contentStep, checkStep, exportStep];
  const doneCount = steps.filter((step) => step.status === 'done').length;
  const current = steps.find((step) => step.status !== 'done') || steps[steps.length - 1];
  // 整体进度：已完成步骤按整格算，running 的步骤按自身进度折算半格
  const runningStep = steps.find((step) => step.status === 'running');
  const progress = Math.min(
    100,
    Math.round(((doneCount + (runningStep ? (runningStep.progress || 0) / 100 : 0)) / steps.length) * 100),
  );

  return {
    steps,
    currentStepId: current.id,
    doneCount,
    total: steps.length,
    progress,
  };
}
