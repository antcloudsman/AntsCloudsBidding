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
