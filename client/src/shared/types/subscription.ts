/** P1：监测订阅与站内收件箱的类型。 */

export interface MonitorSubscription {
  subscriptionId: string;
  name: string;
  includeWords: string[];
  excludeWords: string[];
  mustWords: string[];
  regions: string[];
  noticeTypes: string[];
  sources: string[];
  /** 未截止公告的保留天数 */
  maxAgeOpen: number;
  /** 截止待核实公告的保留天数 */
  maxAgeUnknown: number;
  /** 招标计划/采购意向等前置商机的保留天数 */
  maxAgePlan: number;
  includeExpired: boolean;
  /** 是否回填订阅创建之前的历史公告（默认否，避免一次灌入数百条） */
  includeHistory: boolean;
  enabled: boolean;
  lastScanAt: string;
  lastMatchAt: string;
  scanError: string;
  createdAt: string;
  updatedAt: string;
}

export interface SubscriptionSaveRequest {
  subscriptionId?: string;
  name: string;
  includeWords: string[];
  excludeWords?: string[];
  mustWords?: string[];
  regions?: string[];
  noticeTypes?: string[];
  sources?: string[];
  maxAgeOpen?: number;
  maxAgeUnknown?: number;
  maxAgePlan?: number;
  includeExpired?: boolean;
  includeHistory?: boolean;
  enabled?: boolean;
}

export type InboxStatus = 'unread' | 'read' | 'ignored';

export interface InboxItem {
  itemId: string;
  subscriptionId: string;
  noticeKey: string;
  title: string;
  url: string;
  source: string;
  region: string;
  noticeType: string;
  publishedAt: string;
  deadline: string;
  /** 引擎给出的时效状态：open / unknown / expired / ended */
  availability: string;
  matchedWords: string[];
  status: InboxStatus;
  projectId: string;
  createdAt: string;
  updatedAt: string;
}

export interface InboxListResult {
  total: number;
  items: InboxItem[];
  limit: number;
  offset: number;
}

export interface SubscriptionScanResult {
  scanned?: number;
  matched?: number;
  skipped?: boolean;
  /** 扫描结果是否因页数上限被截断（还有更早的公告未取回）。 */
  truncated?: boolean;
  error?: string;
}
