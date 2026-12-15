/**
 * 订阅扫描器：把引擎里的公告库按订阅条件筛出来，写进站内收件箱。
 *
 * 关键设计：
 * 1. **时间水位而非 rowid**：引擎检索不返回 rowid，无法据此推进水位；
 *    这里用「上次扫描时间 - 重叠窗口」做 date_from，再按 notice_key 去重。
 *    重叠窗口是为了容忍跨天边界与少量延迟入库。
 * 2. **时效优先**：发布时间超过该类型保留天数的直接丢弃；已截止/已结束默认丢弃。
 *    这一步在写入收件箱之前，避免"采集到一堆过期公告"。
 * 3. **结构化条件**（地区/类型/来源）与关键词在本地过滤：
 *    引擎一次只接受单值参数，而订阅要支持多值；批量取回再筛更简单也更省请求。
 * 4. 扫描失败只记录在订阅上（scan_error），不影响其他订阅。
 */

  const SCAN_INTERVAL_MS = 60 * 1000;
  const SCAN_OVERLAP_HOURS = 6;
  const PAGE_SIZE = 100;
  const MAX_PAGES = 5;
  /** 有订阅要求回填历史时的单次上限（比常规扫描大，但不无限拉取）。 */
  const HISTORY_MAX_PAGES = 30;

/** 视为"已结束"的公告类型/标题特征（与引擎 availability 语义保持一致）。 */
const ENDED_TYPE_HINTS = ['中标', '成交', '结果', '合同', '验收', '废标', '终止', '流标'];
/** 属于"前置商机"的类型：用更长的保留天数。 */
const PLAN_TYPE_HINTS = ['意向', '计划', '预发布', '预报', '预告', '需求公示'];

function toChinaDate(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  // 统一按中国时区取日期前缀，避免跨时区导致"今天"判断错误
  const utc = date.getTime() + date.getTimezoneOffset() * 60 * 1000;
  const china = new Date(utc + 8 * 60 * 60 * 1000);
  return china.toISOString().slice(0, 10);
}

function daysSince(publishedAt, nowValue = Date.now()) {
  const text = String(publishedAt || '').trim();
  if (!text) return Number.POSITIVE_INFINITY;
  const stamp = new Date(text.replace(/\//g, '-').replace(' ', 'T'));
  if (Number.isNaN(stamp.getTime())) return Number.POSITIVE_INFINITY;
  return (nowValue - stamp.getTime()) / (24 * 60 * 60 * 1000);
}

function isEndedNotice(notice) {
  if (notice.availability === 'ended') return true;
  const text = `${notice.notice_type || ''} ${notice.title || ''}`;
  return ENDED_TYPE_HINTS.some((word) => text.includes(word));
}

function isPlanNotice(notice) {
  const text = `${notice.notice_type || ''} ${notice.title || ''}`;
  return PLAN_TYPE_HINTS.some((word) => text.includes(word));
}

/**
 * 订阅创建时刻。默认只推送"这之后发布"的公告：
 * 否则新建一个宽泛订阅会一次性灌入数百条历史公告（实测 924 条未读），用户无法使用。
 * 需要历史回填时由用户显式打开 includeHistory。
 */
function createdStamp(subscription) {
  const stamp = new Date(String(subscription.createdAt || ''));
  return Number.isNaN(stamp.getTime()) ? 0 : stamp.getTime();
}

function publishedStamp(notice) {
  const stamp = new Date(String(notice.published_at || '').replace(/\//g, '-').replace(' ', 'T'));
  return Number.isNaN(stamp.getTime()) ? 0 : stamp.getTime();
}
function maxAgeFor(subscription, notice) {
  if (isPlanNotice(notice)) return subscription.maxAgePlan;
  return notice.availability === 'open' ? subscription.maxAgeOpen : subscription.maxAgeUnknown;
}

/** 关键词三段匹配：任一关注词命中、无排除词、全部必须词命中。 */
function matchWords(notice, subscription) {
  const text = `${notice.title || ''} ${notice.notice_type || ''}`;
  const include = subscription.includeWords || [];
  const exclude = subscription.excludeWords || [];
  const must = subscription.mustWords || [];
  if (exclude.some((word) => text.includes(word))) return { matched: false, hits: [] };
  const hits = include.filter((word) => text.includes(word));
  if (!hits.length) return { matched: false, hits: [] };
  if (must.some((word) => !text.includes(word))) return { matched: false, hits: [] };
  return { matched: true, hits };
}

/** 结构化条件：多值任一命中即通过；空数组表示不限。 */
function matchDimensions(notice, subscription) {
  if (subscription.regions?.length) {
    const region = String(notice.region || '');
    if (!subscription.regions.some((item) => region.includes(item))) return false;
  }
  if (subscription.noticeTypes?.length) {
    const type = String(notice.notice_type || '');
    if (!subscription.noticeTypes.some((item) => type.includes(item))) return false;
  }
  if (subscription.sources?.length) {
    const source = String(notice.source || '');
    if (!subscription.sources.some((item) => source.includes(item))) return false;
  }
  return true;
}

function createSubscriptionScanner({ subscriptionStore, getSidecar }) {
  let timer = null;
  let inFlight = null;

  /**
   * 拉取公告（分页，直到不足一页或到上限）。
   *
   * 之前无论是否 `includeHistory` 都只取「近 6 小时」，导致勾选"回填历史公告"
   * 仍然拿不到历史（复审 N-4）。现在由调用方决定 `dateFrom` 与页数上限，
   * 并在达到上限且仍有数据时返回 truncated 标记，便于上层告警而不是静默丢弃。
   */
  async function fetchRecentNotices({ dateFrom = '', maxPages = MAX_PAGES } = {}) {
    const sidecar = getSidecar?.();
    if (!sidecar) throw new Error('监测引擎未就绪，无法扫描公告');
    const collected = [];
    let truncated = false;
    for (let page = 0; page < maxPages; page += 1) {
      const params = {
        availability: 'active', // 只要未截止/截止待核实，已结束的直接不取
        limit: PAGE_SIZE,
        offset: page * PAGE_SIZE,
      };
      if (dateFrom) params.date_from = dateFrom;
      const result = await sidecar.searchNotices(params);
      const items = Array.isArray(result?.items) ? result.items : [];
      collected.push(...items);
      if (items.length < PAGE_SIZE) break;
      if (page === maxPages - 1) truncated = true;
    }
    return { notices: collected, truncated };
  }

  async function scanSubscription(subscription, notices) {
    if (!subscription.enabled) return 0;
    let matched = 0;
    const nowValue = Date.now();
    const since = subscription.includeHistory ? 0 : createdStamp(subscription);
    for (const notice of notices) {
      if (isEndedNotice(notice)) continue;
      // 默认不回填历史：只推订阅创建之后发布的公告
      if (since && publishedStamp(notice) && publishedStamp(notice) < since) continue;
      const age = daysSince(notice.published_at, nowValue);
      const limit = maxAgeFor(subscription, notice);
      const expiredByAge = Number.isFinite(age) && Number.isFinite(limit) && age > limit;
      if (expiredByAge && !subscription.includeExpired) continue;
      if (!matchDimensions(notice, subscription)) continue;
      const words = matchWords(notice, subscription);
      if (!words.matched) continue;
      if (subscriptionStore.insertInbox(subscription.subscriptionId, notice, words.hits)) matched += 1;
    }
    return matched;
  }

  /**
   * 执行一次扫描。
   * 并发调用（例如启动时的自动扫描 + 用户点「立即检查」）**合并到同一个任务**并等待结果，
   * 而不是直接返回 skipped —— 否则用户点按钮看不到任何结果。
   */
  function scanOnce() {
    if (inFlight) return inFlight;
    /**
     * 注意：不要把 `inFlight = null` 写在 async 体内部的 finally。
     * 当没有订阅时，函数体是**同步**执行完的，finally 会在赋值完成前先把 inFlight 置空，
     * 随后赋值又把已解析的 Promise 写回去 —— 之后每次调用都返回那个旧 Promise，
     * 表现为"扫描永远返回 0 条"。这里用 finally 挂在赋值之后的 Promise 上。
     */
    const run = (async () => {
    try {
      const subscriptions = subscriptionStore.listSubscriptions().filter((item) => item.enabled);
      if (!subscriptions.length) return { scanned: 0, matched: 0 };
      /**
       * 历史回填是**一次性**动作：只有在"开启回填且还没扫过"时才放开时间下界。
       * 否则 includeHistory 的订阅会让每 60 秒的例行扫描都拉一次全量（实测 3000 条），
       * 既拖慢扫描，也会让后台反复写入/刷新，干扰其它操作。
       */
      const needsHistory = subscriptions.some((item) => item.includeHistory && !item.lastScanAt);
      const dateFrom = needsHistory ? '' : toChinaDate(Date.now() - SCAN_OVERLAP_HOURS * 60 * 60 * 1000);
      const maxPages = needsHistory ? HISTORY_MAX_PAGES : MAX_PAGES;
      let notices = [];
      let truncated = false;
      try {
        const fetched = await fetchRecentNotices({ dateFrom, maxPages });
        notices = fetched.notices;
        truncated = fetched.truncated;
      } catch (error) {
        const message = error?.message || String(error);
        for (const subscription of subscriptions) {
          subscriptionStore.touchScan(subscription.subscriptionId, { error: message });
        }
        return { scanned: 0, matched: 0, error: message };
      }
      let total = 0;
      for (const subscription of subscriptions) {
        try {
          const matched = await scanSubscription(subscription, notices);
          subscriptionStore.touchScan(subscription.subscriptionId, { matched });
          total += matched;
        } catch (error) {
          subscriptionStore.touchScan(subscription.subscriptionId, { error: error?.message || String(error) });
        }
      }
      return { scanned: notices.length, matched: total, truncated };
    } catch (error) {
      return { scanned: 0, matched: 0, error: error?.message || String(error) };
    }
    })();
    inFlight = run;
    void run.finally(() => {
      if (inFlight === run) inFlight = null;
    });
    return run;
  }

  function start() {
    if (timer) return;
    // 启动后先扫一次，避免用户要等一个完整周期
    void scanOnce().catch(() => undefined);
    timer = setInterval(() => {
      void scanOnce().catch(() => undefined);
    }, SCAN_INTERVAL_MS);
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return { start, stop, scanOnce, isRunning: () => Boolean(inFlight) };
}

module.exports = {
  createSubscriptionScanner,
  matchWords,
  matchDimensions,
  daysSince,
  isEndedNotice,
  isPlanNotice,
  SCAN_INTERVAL_MS,
};
