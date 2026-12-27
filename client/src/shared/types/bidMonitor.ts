/**
 * 内置监测引擎（vendor/monitor）的数据形状。
 *
 * 全部字段来自 2026-12-12 对真实引擎的实测响应（P1 冒烟）与 api.py 源码核对，
 * 不做推测性补全：未实测到的部分宁可留 unknown，也不臆造字段。
 */

/** 引擎进程状态（由 Main 侧 bidMonitorSidecar 维护）。 */
export type BidMonitorEngineState = 'stopped' | 'starting' | 'ready' | 'error';

export interface BidMonitorEngineStatus {
  status: BidMonitorEngineState;
  error: string;
  port: number;
  version: string;
  pythonPath: string;
  monitorRoot: string;
  dataHome: string;
  uptimeSeconds: number;
  /** 引擎最近输出（调试用，已截断）。 */
  logTail: string;
}

/** GET /api/projects 的 availability 取值（api.py 的 Literal 枚举）。 */
export type BidMonitorAvailability = 'active' | 'open' | 'unknown' | 'closed';

/** 检索参数，与 GET /api/projects 的 query 一一对应（空值会被丢弃）。 */
export interface BidMonitorSearchParams {
  q?: string;
  region?: string;
  notice_type?: string[];
  source?: string;
  date_from?: string;
  date_to?: string;
  scope?: 'all' | 'title';
  limit?: number;
  offset?: number;
  tracked?: boolean;
  industry?: string;
  category?: string;
  availability?: BidMonitorAvailability | 'all';
  refine?: string;
  source_sector?: string;
  exclude?: string;
  recent_days?: number;
}

/**
 * 公告列表项（实测字段集，23 项）。
 * 注意 `id` 是侧车内部的项目主键（64 位十六进制），不是 `key`。
 * `id` 即该公告的稳定唯一键（id == key）：建档时原样写入 BidProject.sourceKey，
 * React 列表 key、创建中/选中状态都按 `notice.id` 关联，不要用 `url` 或标题代替。
 */
export interface BidMonitorNotice {
  /** 稳定唯一键：= 建档后的 BidProject.sourceKey（id == key），列表 key/状态键用它。 */
  id: string;
  title: string;
  url: string;
  source: string;
  region: string;
  industry: string;
  category: string;
  notice_type: string;
  published_at: string;
  deadline: string;
  budget: string;
  purchaser: string;
  detail_status: string;
  created_at: string;
  excerpt: string;
  lead_id: string | null;
  owner: string | null;
  stage: string | null;
  availability: BidMonitorAvailability;
  availability_label: string;
  source_locked: boolean;
  source_access: boolean;
  source_access_status: string;
  has_original: boolean;
}

/** GET /api/projects 的响应（实测）。 */
export interface BidMonitorSearchResult {
  total: number;
  items: BidMonitorNotice[];
  limit: number;
  offset: number;
  availability: string;
  checked_at: string;
  deadline_timezone: string;
}

/** 采集任务快照（实测字段）。 */
export interface BidMonitorCollectionJob {
  running: boolean;
  message: string;
  count: number;
  completed: number;
  total: number;
  failures: number;
}

/** GET /api/collection/status 的响应（实测键）。 */
export interface BidMonitorCollectionStatus {
  collection: BidMonitorCollectionJob;
  schedule: Record<string, unknown>;
  source_access: boolean;
  source_access_revision: string;
  uptime_seconds: number;
}

/**
 * GET /api/meta?compact=true 中本阶段用到的部分。
 * notice_types 已实测为字符串数组；其余大字段（sources / source_configs 等）
 * 结构复杂且本阶段不使用，保持 unknown 以免把猜测写进类型。
 */
export interface BidMonitorMeta {
  notice_types: string[];
  projects: number;
  leads: number;
  details_ready: number;
  members: string[];
  industries: string[];
  categories: string[];
  source_access: boolean;
  library_read_only: boolean;
  timezone: string;
  collection: BidMonitorCollectionJob;
  [key: string]: unknown;
}
