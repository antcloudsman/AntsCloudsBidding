const { ipcMain } = require('electron');

/**
 * 订阅与站内收件箱通道（P1）。
 *
 * 设计原则：站点配置仍在引擎（唯一事实源），而"订阅规则 + 收件箱"属于产品侧数据，
 * 存产品 SQLite。两者通过公告 id（notice_key）关联，不做数据库层面的耦合。
 */
function registerSubscriptionIpc({ subscriptionStore, subscriptionScanner, bidProjectStore }) {
  ipcMain.handle('subscription:list', () => subscriptionStore.listSubscriptions());
  ipcMain.handle('subscription:get', (_event, subscriptionId) => subscriptionStore.getSubscription(subscriptionId));
  ipcMain.handle('subscription:save', (_event, payload) => {
    const saved = subscriptionStore.saveSubscription(payload || {});
    // 有启用的订阅才启动后台扫描，避免应用冷启动就去拉起引擎
    if (saved?.enabled) subscriptionScanner.start();
    return saved;
  });
  ipcMain.handle('subscription:remove', (_event, subscriptionId) => subscriptionStore.removeSubscription(subscriptionId));

  /** 手动立即扫描（UI 的"立即检查"按钮）。 */
  ipcMain.handle('subscription:scan-now', () => subscriptionScanner.scanOnce());

  ipcMain.handle('inbox:list', (_event, query) => subscriptionStore.listInbox(query || {}));
  ipcMain.handle('inbox:unread-count', () => subscriptionStore.unreadCount());
  ipcMain.handle('inbox:set-status', (_event, payload = {}) => {
    const itemId = String(payload.itemId || '').trim();
    if (!itemId) throw new Error('缺少收件箱条目标识');
    return subscriptionStore.updateInboxStatus(itemId, String(payload.status || 'read'));
  });

  /**
   * 人工审核：确认跟进。
   * 建档 → 状态机 approve → 收件箱条目标记已读并关联项目。
   * 走 P0 状态机而不是直接改 stage，保证缴费/上传等门禁依旧生效。
   */
  ipcMain.handle('inbox:approve-to-project', async (_event, payload = {}) => {
    const itemId = String(payload.itemId || '').trim();
    if (!itemId) throw new Error('缺少收件箱条目标识');
    const inbox = subscriptionStore.getInboxItem(itemId);
    if (!inbox) throw new Error('收件箱条目不存在');
    if (inbox.projectId) {
      return { created: false, project: bidProjectStore.get(inbox.projectId) };
    }
    const notice = {
      id: inbox.noticeKey,
      title: inbox.title,
      url: inbox.url,
      notice_type: inbox.noticeType,
      region: inbox.region,
      published_at: inbox.publishedAt,
      deadline: inbox.deadline,
      source: inbox.source,
    };
    const created = bidProjectStore.createFromNotice({ notice, sourceKey: inbox.noticeKey });
    // 幂等：同一公告可能被多个订阅命中，或用户重复点击审核。
    // 已经推进过阶段的项目不应再执行 approve（状态机会拒绝），这里按当前阶段决定动作。
    const current = created.project;
    const advanced = ['approved', 'tender_uploaded', 'analyzing', 'drafting', 'checked', 'exported', 'won', 'lost'];
    let project = current;
    if (advanced.includes(current.stage)) {
      // 已确认跟进或更后面的阶段：只补审核意见，不重复流转
      if (payload.note) project = bidProjectStore.setReviewNote(current.projectId, String(payload.note));
    } else {
      if (current.stage === 'discarded') {
        project = bidProjectStore.transition(current.projectId, 'reopen');
      }
      project = bidProjectStore.transition(project.projectId, 'approve', {
        note: String(payload.note || '收件箱审核确认跟进'),
      });
    }
    subscriptionStore.linkInboxProject(itemId, project.projectId);
    return { created: created.created, project, alreadyAdvanced: advanced.includes(current.stage) };
  });

  /** 人工审核：舍弃（不建档，只标记忽略并记录原因）。 */
  ipcMain.handle('inbox:discard', (_event, payload = {}) => {
    const itemId = String(payload.itemId || '').trim();
    if (!itemId) throw new Error('缺少收件箱条目标识');
    const reason = String(payload.reason || '').trim();
    if (!reason) throw new Error('舍弃必须填写原因');
    // 原因必须落库，否则"为什么舍弃"无迹可查（复审 N-5）
    return subscriptionStore.updateInboxStatus(itemId, 'ignored', { reason });
  });
}

module.exports = { registerSubscriptionIpc };
