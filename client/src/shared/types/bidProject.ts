/** 投标项目主档（bid_project）类型。字段与 electron/services/bidProjectStore.cjs 的 mapRow 一一对应。 */

export type BidProjectStage =
  | 'candidate'
  | 'reviewing'
  | 'discarded'
  | 'approved'
  | 'tender_uploaded'
  | 'analyzing'
  | 'drafting'
  | 'checked'
  | 'exported'
  | 'won'
  | 'lost';

export interface BidProject {
  projectId: string;
  sourceEngine: string;
  /** 引擎公告主键：建档时写入 = 公告的 notice.id（不是 url）；列表 key/勾选键均以它为准。 */
  sourceKey: string;
  title: string;
  url: string;
  noticeType: string;
  region: string;
  publishedAt: string;
  deadline: string;
  purchaser: string;
  /** 建档时的公告快照（原样保存，便于日后溯源）。 */
  originNotice: Record<string, unknown>;
  stage: BidProjectStage;
  stageLabel: string;
  note: string;
  tenderVersionId: string;
  workspaceSlotId: string;
  /** P0：缴费状态。unknown 时必须先确认才能上传招标文件。 */
  feeStatus?: BidProjectFeeStatus;
  feeStatusLabel?: string;
  /** P0：审核意见与审核时间（由状态机动作写入）。 */
  reviewNote?: string;
  reviewedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface BidProjectListResult {
  total: number;
  items: BidProject[];
  limit: number;
  offset: number;
}

export interface BidProjectStageOption {
  stage: BidProjectStage;
  label: string;
}

export interface BidProjectEvent {
  id: number;
  action: string;
  detail: string;
  createdAt: string;
}

export interface BidProjectCreateResult {
  project: BidProject;
  created: boolean;
}

/** 招标文件版本链中的一条（每次人工上传记一条）。 */
export interface BidProjectTenderVersion {
  versionId: string;
  projectId: string;
  fileName: string;
  fileNames: string[];
  contentHash: string;
  markdownChars: number;
  source: string;
  note: string;
  createdAt: string;
}

export interface BidProjectTenderUploadResult {
  success: boolean;
  canceled?: boolean;
  message: string;
  version?: BidProjectTenderVersion;
  project?: BidProject;
}

/** 变更影响分类命中（按条款关键词）。 */
export interface TenderImpactRisk {
  id: 'qualification' | 'scoring' | 'rejection' | 'deadline' | 'deposit' | 'scope' | 'format';
  label: string;
  count: number;
  samples: string[];
}

export interface TenderImpactOutlineHit {
  /** 目录节点 id；仅当调用方传入 { nodeId, title } 时有值。 */
  nodeId?: string;
  title: string;
  hitCount: number;
}

/** 已标记为失效（需重做）的目录节点。 */
export interface StaleOutlineNode {
  nodeId: string;
  title: string;
  reason: string;
  createdAt: string;
}

/** 变更公告影响分析结果。ready=false 时只有 reason/message。 */
export interface TenderImpactResult {
  ready: boolean;
  reason?: 'no-baseline' | 'snapshot-missing' | 'missing-project';
  message?: string;
  identical?: boolean;
  needsRework?: boolean;
  versionCount?: number;
  latest?: { versionId: string; fileName: string; createdAt: string; markdownChars: number };
  previous?: { versionId: string; fileName: string; createdAt: string; markdownChars: number };
  addedCount?: number;
  removedCount?: number;
  addedSamples?: string[];
  removedSamples?: string[];
  risks?: TenderImpactRisk[];
  affectedOutline?: TenderImpactOutlineHit[];
  summary?: string;
  advice?: string;
}

/** 公告附件的可下载性分类。 */
export interface TenderAttachment {
  name: string;
  url: string;
  /**
   * 引擎归档附件 id（来自 GET /api/projects/{key}/attachments 的 items[].id）；直链兜底发现项无此字段。
   * UI 列表 key 与勾选键取 `id || url`：引擎条目优先 id（同一 URL 可对应多个归档项），兜底项才用 url。
   */
  id?: string;
  /** 引擎归档状态：仅 done=可下载/可解析；pending/running 等（kind=pending）与 failed（kind=failed）均不可下载；直链兜底项无此字段。 */
  status?: string;
  /** 引擎归档大小（字节）。 */
  size?: number;
  /** 引擎侧最近一次归档失败原因（原样保留，UI 与 reason 一并展示）。 */
  engineError?: string;
  /**
   * importable=可直接解析（引擎项必须 status=done）；ignored=压缩包/图片；unsupported=非直链；
   * unknown=未知扩展名（仍尝试，引擎项同样要求 status=done）；pending=引擎尚未归档完成；
   * failed=引擎归档失败。pending/failed 均不可下载、不可 importable。
   */
  kind: 'importable' | 'ignored' | 'unsupported' | 'unknown' | 'pending' | 'failed';
  extension?: string;
  /** 不可下载/不解析的原因（pending/failed 会带引擎状态或 engineError，供 UI 直接展示）。 */
  reason?: string;
  /** 下载来源：engine=经引擎 /api/attachments/{id}/download（带会话 Cookie）；direct=公告页直链兜底。 */
  source?: 'engine' | 'direct';
  /** 下载结果（仅 downloadAttachments 返回时存在） */
  success?: boolean;
  path?: string;
  bytes?: number;
}

export interface TenderAttachmentListResult {
  success: boolean;
  message: string;
  /** engine=引擎归档清单（GET /api/projects/{key}/attachments）；page/render=引擎清单为空时桌面端解析公告页兜底 */
  source?: 'engine' | 'page' | 'render';
  attachments?: TenderAttachment[];
  importableCount?: number;
  /** 渲染层诊断（排查「有附件字样但抓不到」时用）。 */
  diagnostics?: Record<string, unknown>;
  /** 附件需登录才能下载（页面出现 checkLogin / 登录文案 / 密码框）。 */
  loginRequired?: boolean;
  /** 需登录的页面证据，用于向用户说明原因。 */
  loginEvidence?: Record<string, unknown> | null;
}

export interface TenderAttachmentDownloadResult {
  success: boolean;
  message: string;
  results?: TenderAttachment[];
  downloadedPaths?: string[];
  version?: BidProjectTenderVersion;
  project?: BidProject;
}

/** P0：缴费状态。unknown 需先确认才能上传招标文件。 */
export type BidProjectFeeStatus = 'unknown' | 'not_required' | 'unpaid' | 'paid';

/** P0：当前阶段可执行的动作。 */
export interface BidProjectAction {
  action: string;
  label: string;
  to: BidProjectStage;
  blocked: boolean;
  blockedReason: string;
}

/** P0：导出产物（绑定项目 + 槽位 + 招标文件版本 + 文件哈希）。 */
export interface BidProjectExportArtifact {
  artifactId: string;
  projectId: string;
  workspaceSlotId: string;
  tenderVersionId: string;
  templateId: string;
  filePath: string;
  fileHash: string;
  fileBytes: number;
  note: string;
  createdAt: string;
}

export interface WorkspaceBindingInfo {
  slotId: string;
  projectId: string;
  switched: boolean;
  created: boolean;
  saved: boolean;
}

/* ---------- P3：检查报告与导出门禁 ---------- */

export type CheckType = 'blind' | 'rejection' | 'duplicate' | 'typo' | 'logic';
export type CheckSeverity = 'high' | 'medium' | 'low';
export type CheckRunStatus = 'pass' | 'issues' | 'failed';
export type CheckIssueResolution = 'open' | 'fixed' | 'accepted';

export interface CheckRun {
  runId: string;
  projectId: string;
  checkType: CheckType;
  checkLabel: string;
  status: CheckRunStatus;
  issueTotal: number;
  issueHigh: number;
  issueMedium: number;
  issueLow: number;
  summary: Record<string, unknown>;
  note: string;
  createdAt: string;
}

export interface CheckIssue {
  issueId: string;
  runId: string;
  projectId: string;
  checkType: CheckType;
  checkLabel: string;
  severity: CheckSeverity;
  severityLabel: string;
  title: string;
  detail: string;
  resolution: CheckIssueResolution;
  decidedAt: string;
  createdAt: string;
}

export interface CheckGateStatus {
  ok: boolean;
  required: Array<{ type: CheckType; label: string }>;
  missing: Array<{
    type: CheckType;
    label: string;
    /** not-run=从未检查；stale-version=招标文件换版后需重新检查 */
    reason?: 'not-run' | 'stale-version';
    staleRunId?: string;
  }>;
  failed: Array<{ type: CheckType; label: string; runId: string }>;
  blocking: CheckIssue[];
  pendingMedium: number;
  runs: number;
  /** 门禁判定的招标文件版本（换版后旧记录自动失效） */
  tenderVersionId?: string;
  }

/** P3.1：单个检查模块的同步结果。 */
export interface CheckModuleSyncItem {
  type: CheckType;
  label: string;
  synced: boolean;
  /** 未同步时的原因（没跑过 / 结果一致 / 读取失败） */
  reason?: string;
  issueCount?: number;
  high?: number;
}

export interface CheckModuleSyncResult {
  results: CheckModuleSyncItem[];
  gate: CheckGateStatus;
}

/** P3.1：检查任务完成后的自动同步状态。 */
export interface CheckAutoSyncSnapshot {
  at: string;
  taskType: string;
  taskLabel: string;
  projectId: string;
  skipped: boolean;
  reason?: string;
  syncedTypes?: string[];
  gateOk?: boolean;
  error?: string;
}
