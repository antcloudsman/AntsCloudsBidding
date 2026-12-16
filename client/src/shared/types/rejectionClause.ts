/** P4 前置：废标条款库类型。 */

export type RejectionClauseCategory = 'invalid' | 'rejection';
export type RejectionClauseBasis = 'tender' | 'experience';

export interface RejectionClause {
  clauseId: string;
  category: RejectionClauseCategory;
  categoryLabel: string;
  basis: RejectionClauseBasis;
  basisLabel: string;
  text: string;
  /** 在多少份招标文件中出现过（库厚度指标） */
  sourceCount: number;
  projectCount: number;
  firstSourceTitle: string;
  lastSourceTitle: string;
  createdAt: string;
  updatedAt: string;
}

export interface RejectionClauseListResult {
  total: number;
  items: RejectionClause[];
  limit: number;
  offset: number;
}

export interface RejectionClauseStats {
  total: number;
  repeated: number;
  byCategory: Record<string, number>;
  top: RejectionClause[];
}

export interface ClauseHarvestResult {
  harvested: boolean;
  message: string;
  parsed?: number;
  added?: number;
  updated?: number;
  skipped?: number;
}

export interface ClauseAutoHarvestSnapshot {
  at: string;
  harvested: boolean;
  projectId?: string;
  parsed?: number;
  added?: number;
  updated?: number;
  skipped?: number;
  message: string;
}

/** 风险补全：库中条款与当前招标文件的覆盖情况。 */
/** 第二轮：风险补全处置状态（提示非判定，只记录人工处理结果）。 */
export type ClauseGapDispositionStatus = '' | 'confirmed' | 'ignored' | 'added_to_checklist';

export interface ClauseGapDisposition {
  projectId?: string;
  clauseId: string;
  status: ClauseGapDispositionStatus | string;
  note?: string;
  decidedAt?: string;
}

export interface ClauseGapItem {
  clauseId: string;
  category: RejectionClauseCategory;
  categoryLabel: string;
  basis: RejectionClauseBasis;
  basisLabel: string;
  text: string;
  /** 库中出现次数（库厚度） */
  sourceCount: number;
  /** 与当前文件中最接近条款的相似度（0~1） */
  bestScore: number;
  /** 最接近的当前条款（为空表示完全没有同类表述） */
  closestText: string;
  /** 该项目下此条款的人工处置（没有则为 null） */
  disposition?: ClauseGapDisposition | null;
}

export interface ClauseGapResult {
  ready: boolean;
  reason?: 'no-current-clauses' | 'read-failed';
  message?: string;
  threshold?: number;
  minSourceCount?: number;
  currentCount?: number;
  libraryCount?: number;
  coveredCount?: number;
  gapCount?: number;
  gaps?: ClauseGapItem[];
  disposedCount?: number;
  projectId?: string;
  summary?: string;
}
