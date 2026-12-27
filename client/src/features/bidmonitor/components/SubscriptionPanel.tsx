import { useCallback, useEffect, useRef, useState } from 'react';
import { AppDialog, useToast } from '../../../shared/ui';
import type { InboxItem, InboxStatus, MonitorSubscription } from '../../../shared/types';

interface SubscriptionPanelProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 审核确认跟进后通知父组件刷新项目列表 */
  onProjectsChanged?: () => void;
}

/**
 * 订阅 + 站内收件箱（P1）。
 *
 * 职责边界：
 * - 这里只做「订阅配置 → 命中列表 → 人工审核」；
 * - 审核通过后走 P0 状态机（inbox:approve-to-project → 建档 + approve），
 *   缴费、上传、生成等门禁仍由状态机保证，本组件不直接改阶段。
 */
export default function SubscriptionPanel({ open, onOpenChange, onProjectsChanged }: SubscriptionPanelProps) {
  const { showToast } = useToast();
  const [subscriptions, setSubscriptions] = useState<MonitorSubscription[]>([]);
  const [inbox, setInbox] = useState<InboxItem[]>([]);
  const [unread, setUnread] = useState(0);
  const [filter, setFilter] = useState<InboxStatus | ''>('unread');
  const [busy, setBusy] = useState('');
  const [scanning, setScanning] = useState(false);
  const [editing, setEditing] = useState<MonitorSubscription | null>(null);
  const [editOpen, setEditOpen] = useState(false);
  const [reviewing, setReviewing] = useState<InboxItem | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    const bridge = window.yibiao;
    if (!bridge?.subscriptions || !bridge?.inbox) return;
    try {
      const [subs, list, count] = await Promise.all([
        bridge.subscriptions.list(),
        bridge.inbox.list({ status: filter, limit: 100 }),
        bridge.inbox.unreadCount(),
      ]);
      if (!mountedRef.current) return;
      setSubscriptions(subs || []);
      setInbox(list?.items || []);
      setUnread(Number(count) || 0);
    } catch (error) {
      if (mountedRef.current) showToast(error instanceof Error ? error.message : '读取订阅失败', 'error');
    }
  }, [filter, showToast]);

  useEffect(() => {
    if (open) void refresh();
  }, [open, refresh]);

  const handleScan = async () => {
    const bridge = window.yibiao;
    if (!bridge?.subscriptions) return;
    setScanning(true);
    try {
      const result = await bridge.subscriptions.scanNow();
      if (result?.error) {
        showToast(result.error, 'error');
      } else {
        // S4-4：结果被截断时如实提示，否则用户以为已经扫完、实际还有更早的公告没取回。
        const truncatedHint = result?.truncated ? '（结果被截断，还有更早的公告未取回）' : '';
        showToast(`扫描 ${result?.scanned ?? 0} 条公告，新增 ${result?.matched ?? 0} 条命中${truncatedHint}`, result?.truncated ? 'info' : 'success');
      }
      await refresh();
    } catch (error) {
      showToast(error instanceof Error ? error.message : '扫描失败', 'error');
    } finally {
      if (mountedRef.current) setScanning(false);
    }
  };

  const handleApprove = async (item: InboxItem, note: string) => {
    const bridge = window.yibiao;
    if (!bridge?.inbox) return;
    setBusy(item.itemId);
    try {
      const result = await bridge.inbox.approveToProject({ itemId: item.itemId, note });
      showToast(result?.created ? '已建档并确认跟进' : '该项目已存在，已关联', 'success');
      setReviewing(null);
      await refresh();
      onProjectsChanged?.();
    } catch (error) {
      showToast(error instanceof Error ? error.message : '确认跟进失败', 'error');
    } finally {
      if (mountedRef.current) setBusy('');
    }
  };

  const handleDiscard = async (item: InboxItem, reason: string) => {
    const bridge = window.yibiao;
    if (!bridge?.inbox) return;
    setBusy(item.itemId);
    try {
      await bridge.inbox.discard({ itemId: item.itemId, reason });
      showToast('已舍弃该公告', 'success');
      setReviewing(null);
      await refresh();
    } catch (error) {
      showToast(error instanceof Error ? error.message : '舍弃失败', 'error');
    } finally {
      if (mountedRef.current) setBusy('');
    }
  };

  const availabilityLabel = (value: string) => {
    if (value === 'open') return '未截止';
    if (value === 'unknown') return '截止待核实';
    if (value === 'expired') return '已截止';
    if (value === 'ended') return '已结束';
    return value || '—';
  };

  return (
    <>
      <AppDialog
        open={open}
        onOpenChange={onOpenChange}
        title="监测订阅与提醒"
        description="按关键词、地区、类型、来源筛选新公告；命中的公告进入收件箱，人工审核后再提交 AI 生成。"
        actions={
          <>
            <button type="button" className="secondary-action" onClick={() => void handleScan()} disabled={scanning}>
              {scanning ? '扫描中…' : '立即检查'}
            </button>
            <button
              type="button"
              className="secondary-action"
              onClick={() => {
                setEditing(null);
                setEditOpen(true);
              }}
            >
              新建订阅
            </button>
            <button type="button" className="primary-action" onClick={() => onOpenChange(false)}>关闭</button>
          </>
        }
      >
        <div className="bm-subs">
          <div className="bm-subs-head">
            <strong>{`订阅 ${subscriptions.length} 个`}</strong>
            <span className={`bm-tag ${unread ? 'bm-tag-attention' : 'bm-tag-ready'}`}>
              {unread ? `${unread} 条未读` : '暂无未读'}
            </span>
          </div>

          {subscriptions.length ? (
            <ul className="bm-subs-list">
              {subscriptions.map((sub) => (
                <li key={sub.subscriptionId}>
                  <div className="bm-subs-main">
                    <strong>{sub.name}</strong>
                    <span className="bm-subs-words">
                      {sub.includeWords.join('、')}
                      {sub.mustWords.length ? `（必须含：${sub.mustWords.join('、')}）` : ''}
                    </span>
                    <span className="bm-subs-meta">
                      {sub.enabled ? '启用中' : '已停用'}
                      {sub.lastScanAt ? ` · 上次扫描 ${sub.lastScanAt.slice(5, 16).replace('T', ' ')}` : ''}
                      {sub.scanError ? ` · 错误：${sub.scanError.slice(0, 40)}` : ''}
                    </span>
                  </div>
                  <div className="bm-subs-actions">
                    <button type="button" className="text-button" onClick={() => { setEditing(sub); setEditOpen(true); }}>编辑</button>
                    <button
                      type="button"
                      className="text-button pa-danger"
                      onClick={() => void window.yibiao?.subscriptions
                        ?.remove(sub.subscriptionId)
                        .then(() => void refresh())
                        .catch((error) => showToast(error instanceof Error ? error.message : '删除失败', 'error'))}
                    >
                      删除
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className="bm-impact-hint">还没有订阅。点「新建订阅」填写关注词与筛选条件。</p>
          )}

          <div className="bm-subs-filter">
            {(['unread', 'read', 'ignored', ''] as const).map((value) => (
              <button
                key={value || 'all'}
                type="button"
                className={`text-button${filter === value ? ' is-active' : ''}`}
                onClick={() => setFilter(value)}
              >
                {value === 'unread' ? '未读' : value === 'read' ? '已读' : value === 'ignored' ? '已忽略' : '全部'}
              </button>
            ))}
          </div>

          {inbox.length ? (
            <ul className="bm-inbox">
              {inbox.map((item) => (
                <li key={item.itemId}>
                  <div className="bm-inbox-main">
                    <div className="bm-inbox-title">
                      <strong>{item.title}</strong>
                      <span className={`bm-tag ${item.availability === 'open' ? 'bm-tag-done' : 'bm-tag-attention'}`}>
                        {availabilityLabel(item.availability)}
                      </span>
                    </div>
                    <div className="bm-inbox-meta">
                      {item.source ? <span>{item.source}</span> : null}
                      {item.region ? <span>{item.region}</span> : null}
                      {item.noticeType ? <span>{item.noticeType}</span> : null}
                      {item.publishedAt ? <span>发布 {item.publishedAt.slice(0, 10)}</span> : null}
                      {item.matchedWords.length ? <span>{`命中：${item.matchedWords.join('、')}`}</span> : null}
                    </div>
                  </div>
                  <div className="bm-inbox-actions">
                    <button type="button" className="text-button" disabled={busy === item.itemId} onClick={() => setReviewing(item)}>
                      审核
                    </button>
                    <button
                      type="button"
                      className="text-button"
                      disabled={!item.url}
                      onClick={() => {
                        const monitorBridge = window.yibiao?.bidmonitor;
                        if (!monitorBridge) {
                          showToast('当前不在桌面客户端内运行，无法打开原文', 'error');
                          return;
                        }
                        void monitorBridge.openOriginal(item.url)
                          .then((outcome) => { if (!outcome?.success) showToast(outcome?.message || '打开原文失败', 'error'); })
                          .catch((error) => showToast(error instanceof Error ? error.message : '打开原文失败', 'error'));
                      }}
                    >
                      原文
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <p className="bm-impact-hint">当前筛选下没有命中公告。点「立即检查」拉取一次。</p>
          )}
        </div>
      </AppDialog>

      <SubscriptionEditor
        open={editOpen}
        subscription={editing}
        onOpenChange={setEditOpen}
        onSaved={() => {
          setEditOpen(false);
          void refresh();
        }}
      />

      {reviewing ? (
        <ReviewDialog
          item={reviewing}
          busy={busy === reviewing.itemId}
          onClose={() => setReviewing(null)}
          onApprove={(note) => void handleApprove(reviewing, note)}
          onDiscard={(reason) => void handleDiscard(reviewing, reason)}
        />
      ) : null}
    </>
  );
}

/** 订阅编辑器：数组字段用逗号/换行分隔，降低输入成本。 */
function SubscriptionEditor({
  open,
  subscription,
  onOpenChange,
  onSaved,
}: {
  open: boolean;
  subscription: MonitorSubscription | null;
  onOpenChange: (open: boolean) => void;
  onSaved: () => void;
}) {
  const { showToast } = useToast();
  const [name, setName] = useState('');
  const [includeWords, setIncludeWords] = useState('');
  const [excludeWords, setExcludeWords] = useState('');
  const [mustWords, setMustWords] = useState('');
  const [regions, setRegions] = useState('');
  const [noticeTypes, setNoticeTypes] = useState('');
  const [sources, setSources] = useState('');
  const [maxAgeOpen, setMaxAgeOpen] = useState('30');
  const [maxAgePlan, setMaxAgePlan] = useState('90');
  const [includeHistory, setIncludeHistory] = useState(false);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName(subscription?.name || '');
    setIncludeWords((subscription?.includeWords || []).join('、'));
    setExcludeWords((subscription?.excludeWords || []).join('、'));
    setMustWords((subscription?.mustWords || []).join('、'));
    setRegions((subscription?.regions || []).join('、'));
    setNoticeTypes((subscription?.noticeTypes || []).join('、'));
    setSources((subscription?.sources || []).join('、'));
    setMaxAgeOpen(String(subscription?.maxAgeOpen ?? 30));
    setMaxAgePlan(String(subscription?.maxAgePlan ?? 90));
    setIncludeHistory(Boolean(subscription?.includeHistory));
  }, [open, subscription]);

  const split = (text: string) => text
    .split(/[、,，\n]/)
    .map((item) => item.trim())
    .filter(Boolean);

  const save = async () => {
    const bridge = window.yibiao;
    if (!bridge?.subscriptions) return;
    setSaving(true);
    try {
      await bridge.subscriptions.save({
        subscriptionId: subscription?.subscriptionId,
        name: name.trim(),
        includeWords: split(includeWords),
        excludeWords: split(excludeWords),
        mustWords: split(mustWords),
        regions: split(regions),
        noticeTypes: split(noticeTypes),
        sources: split(sources),
        maxAgeOpen: Number(maxAgeOpen) || 30,
        maxAgePlan: Number(maxAgePlan) || 90,
        includeHistory,
        enabled: true,
      });
      showToast('订阅已保存', 'success');
      onSaved();
    } catch (error) {
      showToast(error instanceof Error ? error.message : '保存失败', 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <AppDialog
      open={open}
      onOpenChange={onOpenChange}
      title={subscription ? '编辑订阅' : '新建订阅'}
      description="关键词用顿号或逗号分隔；地区、类型、来源留空表示不限。"
      actions={
        <>
          <button type="button" className="secondary-action" onClick={() => onOpenChange(false)}>取消</button>
          <button type="button" className="primary-action" onClick={() => void save()} disabled={saving}>
            {saving ? '保存中…' : '保存'}
          </button>
        </>
      }
    >
      <div className="bm-sub-editor">
        <label><span>订阅名称</span><input value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：光伏 + 无人机" /></label>
        <label><span>关注词（任一命中）</span><input value={includeWords} onChange={(e) => setIncludeWords(e.target.value)} placeholder="光伏、无人机" /></label>
        <label><span>排除词</span><input value={excludeWords} onChange={(e) => setExcludeWords(e.target.value)} placeholder="废标、终止" /></label>
        <label><span>必须包含词</span><input value={mustWords} onChange={(e) => setMustWords(e.target.value)} placeholder="可选" /></label>
        <label><span>地区</span><input value={regions} onChange={(e) => setRegions(e.target.value)} placeholder="安徽、新疆（留空不限）" /></label>
        <label><span>公告类型</span><input value={noticeTypes} onChange={(e) => setNoticeTypes(e.target.value)} placeholder="招标公告、采购意向（留空不限）" /></label>
        <label><span>来源</span><input value={sources} onChange={(e) => setSources(e.target.value)} placeholder="留空表示所有来源" /></label>
        <label><span>未截止公告保留天数</span><input type="number" min={0} value={maxAgeOpen} onChange={(e) => setMaxAgeOpen(e.target.value)} /></label>
        <label><span>招标计划/意向保留天数</span><input type="number" min={0} value={maxAgePlan} onChange={(e) => setMaxAgePlan(e.target.value)} /></label>
        <label className="bm-sub-checkbox">
          <input type="checkbox" checked={includeHistory} onChange={(e) => setIncludeHistory(e.target.checked)} />
          <span>回填历史公告（默认只推订阅之后的新公告，避免一次灌入数百条）</span>
        </label>
      </div>
    </AppDialog>
  );
}

/** 人工审核：确认跟进（走 P0 状态机）或舍弃（必须填原因）。 */
function ReviewDialog({
  item,
  busy,
  onClose,
  onApprove,
  onDiscard,
}: {
  item: InboxItem;
  busy: boolean;
  onClose: () => void;
  onApprove: (note: string) => void;
  onDiscard: (reason: string) => void;
}) {
  const [note, setNote] = useState('');
  const [mode, setMode] = useState<'approve' | 'discard'>('approve');

  return (
    <AppDialog
      open
      onOpenChange={(next) => { if (!next) onClose(); }}
      title="公告审核"
      description="确认有跟进价值后建档并推进到「已确认跟进」；后续缴费、上传、生成由状态机把关。"
      actions={
        <>
          <button type="button" className="secondary-action" onClick={onClose}>取消</button>
          {mode === 'approve' ? (
            <button type="button" className="primary-action" disabled={busy} onClick={() => onApprove(note.trim())}>
              {busy ? '提交中…' : '确认跟进'}
            </button>
          ) : (
            <button type="button" className="danger-action" disabled={busy || !note.trim()} onClick={() => onDiscard(note.trim())}>
              {busy ? '提交中…' : '确认舍弃'}
            </button>
          )}
        </>
      }
    >
      <div className="bm-review">
        <div className="bm-review-head">
          <strong>{item.title}</strong>
          <span className="bm-tag bm-tag-ready">{item.availability === 'open' ? '未截止' : '截止待核实'}</span>
        </div>
        <ul className="bm-review-meta">
          <li><span>来源</span><em>{item.source || '—'}</em></li>
          <li><span>地区</span><em>{item.region || '—'}</em></li>
          <li><span>类型</span><em>{item.noticeType || '—'}</em></li>
          <li><span>发布</span><em>{item.publishedAt || '—'}</em></li>
          <li><span>截止</span><em>{item.deadline || '未提供'}</em></li>
          <li><span>命中词</span><em>{item.matchedWords.join('、') || '—'}</em></li>
        </ul>
        <div className="bm-review-toggle">
          <button type="button" className={`text-button${mode === 'approve' ? ' is-active' : ''}`} onClick={() => setMode('approve')}>确认跟进</button>
          <button type="button" className={`text-button${mode === 'discard' ? ' is-active' : ''}`} onClick={() => setMode('discard')}>舍弃</button>
        </div>
        <label className="bm-review-note">
          <span>{mode === 'approve' ? '审核意见（可选）' : '舍弃原因（必填）'}</span>
          <textarea
            rows={3}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder={mode === 'approve' ? '为什么值得跟进：预算规模、与现有资质匹配…' : '例如：需求不匹配、已过报名期'}
          />
        </label>
      </div>
    </AppDialog>
  );
}
