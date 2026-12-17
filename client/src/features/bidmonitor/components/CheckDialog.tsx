import { useEffect, useRef, useState } from 'react';
import { AppDialog, useToast } from '../../../shared/ui';
import type { CheckAutoSyncSnapshot, CheckGateStatus, CheckIssue, CheckModuleSyncResult, CheckSeverity, CheckType } from '../../../shared/types';

interface CheckDialogProps {
  open: boolean;
  projectId: string;
  gate: CheckGateStatus | null;
  issues: CheckIssue[];
  onOpenChange: (open: boolean) => void;
  onChanged: () => void;
  /** 去「标书检查」页跑真实检查 */
  onOpenAdvanced?: () => void;
}

const CHECK_OPTIONS: Array<{ value: CheckType; label: string }> = [
  { value: 'blind', label: '暗标合规' },
  { value: 'rejection', label: '废标项' },
  { value: 'duplicate', label: '查重' },
  { value: 'typo', label: '错别字' },
  { value: 'logic', label: '逻辑谬误' },
];

const SEVERITY_OPTIONS: Array<{ value: CheckSeverity; label: string }> = [
  { value: 'high', label: '高（阻塞导出）' },
  { value: 'medium', label: '中' },
  { value: 'low', label: '低' },
];

interface DraftIssue {
  severity: CheckSeverity;
  title: string;
}

/**
 * 标书检查与门禁（P3）。
 *
 * 现状说明（诚实边界）：
 * 暗标/废标/查重三个真实检查模块跑在各自页面、各有自己的结果存储，
 * 本轮先把**门禁与报告模型**落地：可以记录一次检查结果、逐条处理问题、
 * 门禁据此放行或阻止导出。把三个模块的结果自动回写到这里是下一步的适配工作。
 */
export default function CheckDialog({
  open,
  projectId,
  gate,
  issues,
  onOpenChange,
  onChanged,
  onOpenAdvanced,
}: CheckDialogProps) {
  const { showToast } = useToast();
  const [checkType, setCheckType] = useState<CheckType>('blind');
  const [failed, setFailed] = useState(false);
  const [drafts, setDrafts] = useState<DraftIssue[]>([{ severity: 'medium', title: '' }]);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  /** P3：项目级必查项（默认三类，可增减错别字/逻辑） */
  const [required, setRequired] = useState<CheckType[]>([]);
  /** 用户是否已手动改动必查项勾选（异步加载结果回来时不能覆盖用户操作）。 */
  const requiredTouchedRef = useRef(false);
  const [savingRequired, setSavingRequired] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncResult, setSyncResult] = useState<CheckModuleSyncResult | null>(null);
  const [autoSync, setAutoSync] = useState<CheckAutoSyncSnapshot | null>(null);

  /** P3.1：从三个检查模块拉真实结果，写入门禁报告（只读模块数据）。 */
  const sync = async (silent = false) => {
    const bridge = window.yibiao?.bidprojects;
    if (!bridge?.syncChecks) return;
    setSyncing(true);
    try {
      const result = await bridge.syncChecks(projectId);
      setSyncResult(result || null);
      if (!silent) {
        const synced = (result?.results || []).filter((item) => item.synced);
        showToast(
          synced.length
            ? `已同步 ${synced.map((item) => item.label).join('、')} 的结果`
            : '没有可同步的新结果',
          synced.length ? 'success' : 'info',
        );
      }
      onChanged();
    } catch (error) {
      if (!silent) showToast(error instanceof Error ? error.message : '同步检查结果失败', 'error');
    } finally {
      setSyncing(false);
    }
  };

  useEffect(() => {
    if (open) {
      setDrafts([{ severity: 'medium', title: '' }]);
      setNote('');
      setFailed(false);
      requiredTouchedRef.current = false;
      // 打开即自动同步一次：用户不必记得先跑一遍"同步"
      void sync(true);
      /**
       * S7-06：门禁快照可能还没加载完（gate 为 null / 旧值），直接按它初始化会让必查项变成空集，
       * 后续保存就可以无确认地削弱必查项。这里以主进程当前的 checkGate 为准，gate 只作兜底。
       */
      const seedRequired = (types: CheckType[]) => {
        if (!requiredTouchedRef.current && types.length) setRequired(types);
      };
      seedRequired(((gate?.required || []).map((item) => item.type)) as CheckType[]);
      void window.yibiao?.bidprojects?.checkGate?.(projectId)
        .then((status) => {
          if (status?.required?.length) {
            seedRequired((status.required.map((item) => item.type)) as CheckType[]);
          }
        })
        .catch(() => undefined);
      void window.yibiao?.bidprojects?.checkAutoSyncStatus?.()
        .then((snapshot) => { if (snapshot) setAutoSync(snapshot); })
        .catch(() => undefined);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, projectId]);

  const save = async () => {
    const bridge = window.yibiao?.bidprojects;
    if (!bridge) return;
    const issuesPayload = drafts
      .filter((item) => item.title.trim())
      .map((item) => ({ severity: item.severity, title: item.title.trim() }));
    if (!failed && !issuesPayload.length) {
      // 无问题也允许记录（等价于"本次检查通过"）
    }
    setBusy(true);
    try {
      await bridge.recordCheck({
        projectId,
        checkType,
        failed,
        issues: issuesPayload,
        note: note.trim(),
      });
      showToast(failed ? '已记录检查失败' : issuesPayload.length ? `已记录 ${issuesPayload.length} 个问题` : '已记录检查通过', 'success');
      onChanged();
      onOpenChange(false);
    } catch (error) {
      showToast(error instanceof Error ? error.message : '记录检查结果失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  /** 保存项目级必查项。门禁会按新配置重算。 */
  const saveRequired = async () => {
    const bridge = window.yibiao?.bidprojects;
    if (!bridge?.setRequiredChecks) return;
    if (!required.length) {
      showToast('至少保留一项必查项', 'info');
      return;
    }
    /**
     * 削弱必查项会让门禁更容易通过（复审 M-6）：
     * 减少必查项时必须二次确认，避免在导出受阻时被当成绕过手段。
     */
    /**
     * S7-06：以主进程当前配置作为"削弱前"的基准，而不是可能为空的门禁快照；
     * 读不到基准时无法判断是否削弱，也要求确认。
     */
    let previous: CheckType[] | null = null;
    try {
      const status = await bridge.checkGate(projectId);
      if (status?.required?.length) previous = status.required.map((item) => item.type) as CheckType[];
    } catch {
      previous = null;
    }
    if (!previous && gate?.required?.length) {
      previous = gate.required.map((item) => item.type) as CheckType[];
    }
    const removed = previous ? previous.filter((type) => !required.includes(type)) : [];
    if (!previous || removed.length) {
      const names = removed
        .map((type) => CHECK_OPTIONS.find((option) => option.value === type)?.label || type)
        .join('、');
      const confirmed = window.confirm(
        previous
          ? `将从必查项中移除：${names}。\n移除后这些检查不再阻塞导出，操作会记入项目事件。确定继续？`
          : '无法读取当前必查项配置，保存会覆盖项目级必查项设置。确定继续？',
      );
      if (!confirmed) return;
    }
    setSavingRequired(true);
    try {
      await bridge.setRequiredChecks({ projectId, types: required });
      showToast('必查项已保存', 'success');
      onChanged();
    } catch (error) {
      showToast(error instanceof Error ? error.message : '保存必查项失败', 'error');
    } finally {
      setSavingRequired(false);
    }
  };

  const resolve = async (issueId: string, resolution: 'fixed' | 'accepted') => {
    const bridge = window.yibiao?.bidprojects;
    if (!bridge) return;
    setBusy(true);
    try {
      await bridge.resolveCheckIssue({ issueId, resolution });
      showToast(resolution === 'fixed' ? '已标记修复' : '已标记可接受', 'success');
      onChanged();
    } catch (error) {
      showToast(error instanceof Error ? error.message : '处理问题失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <AppDialog
      open={open}
      onOpenChange={onOpenChange}
      title="标书检查与导出门禁"
      description="标记「检查完成」和导出都要求必查项通过、且没有未处理的高风险问题。"
      actions={
        <>
          {onOpenAdvanced ? (
            <button type="button" className="secondary-action" onClick={onOpenAdvanced}>去标书检查页</button>
          ) : null}
          <button type="button" className="secondary-action" onClick={() => onOpenChange(false)}>关闭</button>
          <button type="button" className="primary-action" disabled={busy} onClick={() => void save()}>
            {busy ? '记录中…' : '记录本次检查'}
          </button>
        </>
      }
    >
      <div className="bm-check">
        {gate ? (
          <div className={`bm-check-gate${gate.ok ? ' is-ok' : ' is-blocked'}`}>
            {gate.ok ? '门禁已通过：可以标记检查完成并导出' : '门禁未通过：'}
            {!gate.ok ? (
              <ul>
                {gate.missing.map((item) => (
                  <li key={`m-${item.type}`}>
                    {item.reason === 'stale-version'
                      ? `${item.label}：招标文件已换版，需重新检查`
                      : `缺少检查：${item.label}`}
                  </li>
                ))}
                {gate.failed.map((item) => <li key={`f-${item.type}`}>{`检查未通过：${item.label}`}</li>)}
                {gate.blocking.map((item) => <li key={item.issueId}>{`高风险未处理：${item.title || item.checkLabel}`}</li>)}
              </ul>
            ) : null}
          </div>
        ) : null}

        <div className="bm-check-required">
          <div className="bm-check-required-head">
            <strong>本项目的必查项</strong>
            <button type="button" className="text-button" disabled={savingRequired} onClick={() => void saveRequired()}>
              {savingRequired ? '保存中…' : '保存'}
            </button>
          </div>
          <div className="bm-check-required-list">
            {CHECK_OPTIONS.map((option) => {
              const checked = required.includes(option.value);
              return (
                <label key={option.value} className={checked ? 'is-checked' : ''}>
                  <input
                    type="checkbox"
              checked={checked}
              onChange={() => {
                requiredTouchedRef.current = true;
                setRequired((prev) => (prev.includes(option.value)
                        ? prev.filter((item) => item !== option.value)
                        : [...prev, option.value]));
                    }}
                  />
                  <span>{option.label}</span>
                </label>
              );
            })}
          </div>
          <p className="bm-impact-hint">
            必查项未全部通过前，无法标记「检查完成」；导出也会被门禁拦住（可填跳过原因）。
          </p>
        </div>

        <div className="bm-check-sync">
          <div className="bm-check-sync-head">
            <strong>检查模块同步</strong>
            <button type="button" className="text-button" disabled={syncing} onClick={() => void sync()}>
              {syncing ? '同步中…' : '重新同步'}
            </button>
          </div>
          {syncResult ? (
            <ul className="bm-check-sync-list">
              {syncResult.results.map((item) => (
                <li key={item.type}>
                  <span className={`bm-tag ${item.synced ? 'bm-tag-done' : 'bm-tag-ready'}`}>
                    {item.synced ? '已同步' : '未同步'}
                  </span>
                  <span>{item.label}</span>
                  <em>{item.synced ? `${item.issueCount ?? 0} 项（高 ${item.high ?? 0}）` : item.reason || ''}</em>
                </li>
              ))}
            </ul>
          ) : (
            <p className="bm-impact-hint">打开时自动同步一次；也可点「重新同步」。</p>
          )}
          <p className="bm-impact-hint">
            {autoSync
              ? `上次自动同步：${autoSync.taskLabel}${autoSync.skipped ? `（跳过：${autoSync.reason || ''}）` : autoSync.error ? `（失败：${autoSync.error.slice(0, 30)}）` : ` · 同步 ${(autoSync.syncedTypes || []).length} 类 · 门禁${autoSync.gateOk ? '通过' : '未通过'}`} · ${autoSync.at.slice(11, 16)}`
              : '检查任务成功后会自动同步，无需手动点击。'}
          </p>
        </div>

        {issues.length ? (
          <div className="bm-check-block">
            <strong>{`未处理问题 ${issues.length} 个`}</strong>
            <ul className="bm-check-issues">
              {issues.map((issue) => (
                <li key={issue.issueId}>
                  <span className={`bm-tag ${issue.severity === 'high' ? 'bm-tag-stale' : 'bm-tag-attention'}`}>
                    {issue.severityLabel}
                  </span>
                  <span className="bm-check-title">{issue.title || issue.checkLabel}</span>
                  <span className="bm-check-actions">
                    <button type="button" className="text-button" disabled={busy} onClick={() => void resolve(issue.issueId, 'fixed')}>已修复</button>
                    <button type="button" className="text-button" disabled={busy} onClick={() => void resolve(issue.issueId, 'accepted')}>可接受</button>
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        <div className="bm-check-block">
          <strong>记录一次检查结果</strong>
          <div className="bm-check-form">
            <label>
              <span>检查类型</span>
              <select value={checkType} onChange={(e) => setCheckType(e.target.value as CheckType)}>
                {CHECK_OPTIONS.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
              </select>
            </label>
            <label className="bm-check-failed">
              <input type="checkbox" checked={failed} onChange={(e) => setFailed(e.target.checked)} />
              <span>本次检查执行失败（不计入通过）</span>
            </label>
          </div>

          {!failed ? (
            <div className="bm-check-drafts">
              {drafts.map((draft, index) => (
                <div key={index} className="bm-check-draft">
                  <select
                    value={draft.severity}
                    onChange={(e) => setDrafts((prev) => prev.map((item, i) => i === index ? { ...item, severity: e.target.value as CheckSeverity } : item))}
                  >
                    {SEVERITY_OPTIONS.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
                  </select>
                  <input
                    value={draft.title}
                    placeholder="问题描述（留空表示无此问题）"
                    onChange={(e) => setDrafts((prev) => prev.map((item, i) => i === index ? { ...item, title: e.target.value } : item))}
                  />
                  <button
                    type="button"
                    className="text-button"
                    onClick={() => setDrafts((prev) => (prev.length > 1 ? prev.filter((_, i) => i !== index) : prev))}
                  >
                    删除
                  </button>
                </div>
              ))}
              <button type="button" className="text-button" onClick={() => setDrafts((prev) => [...prev, { severity: 'medium', title: '' }])}>
                + 添加问题
              </button>
            </div>
          ) : null}

          <label className="bm-check-note">
            <span>备注（可选）</span>
            <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="例如：暗标检查由 31 条结论，均已处理" />
          </label>
        </div>
      </div>
    </AppDialog>
  );
}
