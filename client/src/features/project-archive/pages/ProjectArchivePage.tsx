import { useCallback, useEffect, useRef, useState } from 'react';
import { AppDialog, InlineSpinner, ProgressBar, useToast } from '../../../shared/ui';
import type { WorkspaceSlotManifest } from '../../../shared/types';

interface BatchItemResult {
  slotId: string;
  name: string;
  success: boolean;
  message: string;
  path?: string;
}

/** 批量导出时记住上一次的输出目录，避免每次弹原生对话框。 */
const LAST_OUTPUT_DIR_KEY = 'pa-last-output-dir';

/**
 * 生成槽位标识。
 * 主进程只接受 ASCII 的 [A-Za-z0-9._-]，所以这里不能用项目名（可能含中文），
 * 统一用「proj-时间戳-随机后缀」；人类可读的名称另存在 manifest.name。
 */
function createSlotId() {
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '');
  const suffix = Math.random().toString(36).slice(2, 7);
  return `proj-${stamp}-${suffix}`;
}

/** 打开弹窗时的默认名称：带时间戳，避免用户直接点保存时同名的困惑。 */
function createDefaultName() {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `投标项目 ${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '—';
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatTime(value: string) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function ProjectArchivePage() {
  const { showToast } = useToast();
  const bridge = window.yibiao?.workspaceSlots;
  const exportBridge = window.yibiao?.export;
  const fileBridge = window.yibiao?.file;

  const [slots, setSlots] = useState<WorkspaceSlotManifest[]>([]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState('');
  const [saveOpen, setSaveOpen] = useState(false);
  const [saveName, setSaveName] = useState('');
  const [pendingDelete, setPendingDelete] = useState<WorkspaceSlotManifest | null>(null);
  const [loadedSlotId, setLoadedSlotId] = useState('');
  const [batchResults, setBatchResults] = useState<BatchItemResult[]>([]);
  const [batchMessage, setBatchMessage] = useState('');
  const [batchProgress, setBatchProgress] = useState({ done: 0, total: 0 });
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refresh = useCallback(async () => {
    if (!bridge) return;
    try {
      const result = await bridge.list();
      if (mountedRef.current) setSlots(result?.slots || []);
    } catch (error) {
      if (mountedRef.current) showToast(error instanceof Error ? error.message : '读取项目档失败', 'error');
    }
  }, [bridge, showToast]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const handleSave = async () => {
    if (!bridge) return;
    const name = saveName.trim();
    if (!name) {
      showToast('请填写项目名称', 'info');
      return;
    }
    setBusy('save');
    try {
      const result = await bridge.save({ slotId: createSlotId(), name });
      showToast(`已另存为项目档：${result?.slot?.name || name}`, 'success');
      setSaveOpen(false);
      setSaveName('');
      await refresh();
    } catch (error) {
      showToast(error instanceof Error ? error.message : '另存为项目档失败', 'error');
    } finally {
      if (mountedRef.current) setBusy('');
    }
  };

  const handleLoad = async (slot: WorkspaceSlotManifest) => {
    if (!bridge) return;
    setBusy(`load:${slot.slotId}`);
    try {
      await bridge.load(slot.slotId);
      setLoadedSlotId(slot.slotId);
      showToast(`已载入项目档：${slot.name}`, 'success');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '载入项目档失败', 'error');
    } finally {
      if (mountedRef.current) setBusy('');
    }
  };

  const handleDelete = async () => {
    if (!bridge || !pendingDelete) return;
    setBusy(`remove:${pendingDelete.slotId}`);
    try {
      await bridge.remove(pendingDelete.slotId);
      setSelected((prev) => {
        const next = new Set(prev);
        next.delete(pendingDelete.slotId);
        return next;
      });
      if (loadedSlotId === pendingDelete.slotId) setLoadedSlotId('');
      showToast(`已删除项目档：${pendingDelete.name}`, 'success');
      setPendingDelete(null);
      await refresh();
    } catch (error) {
      showToast(error instanceof Error ? error.message : '删除项目档失败', 'error');
    } finally {
      if (mountedRef.current) setBusy('');
    }
  };

  const toggleSelected = (slotId: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(slotId)) next.delete(slotId);
      else next.add(slotId);
      return next;
    });
  };

  /**
   * 批量导出：逐个载入槽位 → 导出 Word → 汇总。结束后尽量载回原项目。
   * 输出目录记住上次选择（localStorage），避免每次都弹原生对话框；
   * 传 forcePick 时强制重新选择。
   */
  const handleBatchExport = async (forcePick = false) => {
    if (!bridge || !exportBridge || !fileBridge) return;
    const targets = slots.filter((slot) => selected.has(slot.slotId));
    if (!targets.length) {
      showToast('请先勾选要导出的项目档', 'info');
      return;
    }

    let outputDir = '';
    if (!forcePick) {
      try {
        outputDir = localStorage.getItem(LAST_OUTPUT_DIR_KEY) || '';
      } catch {
        outputDir = '';
      }
      // 记忆目录必须是绝对路径（盘符或 UNC），否则重开对话框：
      // 相对路径会被解析成进程工作目录，文件会落到意料之外的位置。
      if (outputDir && !/^(?:[A-Za-z]:[\\/]|\\\\)/.test(outputDir)) {
        outputDir = '';
      }
    }
    if (!outputDir) {
      const picked = await fileBridge.selectDirectory({ title: '选择批量导出目录' });
      if (!picked?.success || !picked.path) {
        if (!picked?.canceled) showToast(picked?.message || '未选择输出目录', 'error');
        return;
      }
      outputDir = picked.path;
      try {
        localStorage.setItem(LAST_OUTPUT_DIR_KEY, outputDir);
      } catch {
        // 记不住目录不影响本次导出。
      }
    }
    /**
     * H-7：恢复目标不能取页面局部状态。
     * `loadedSlotId` 初始是 ''，只有"本次访问页面里点过载入"才有值，
     * 于是典型路径下批量导出结束不会恢复，当前工作区被留在最后一个被导出档案上（串项目）。
     * 改为从主进程当前槽位读取：项目槽位用 ensureWorkspace 恢复，普通存槽用 load 恢复。
     */
    let restoreTarget: { slotId: string; projectId: string } | null = null;
    try {
      const currentList = await bridge.list();
      const currentSlot = (currentList?.slots || []).find((item) => item.isCurrent);
      if (currentSlot?.slotId) {
        restoreTarget = { slotId: currentSlot.slotId, projectId: currentSlot.boundProjectId || '' };
      } else if (loadedSlotId) {
        restoreTarget = { slotId: loadedSlotId, projectId: '' };
      }
    } catch {
      restoreTarget = loadedSlotId ? { slotId: loadedSlotId, projectId: '' } : null;
    }

    setBusy('batch');
    setBatchResults([]);
    setBatchMessage('');
    setBatchProgress({ done: 0, total: targets.length });

    const results: BatchItemResult[] = [];
    /**
     * S7-05：同名档案（例如多个项目都叫「标书」或同名存档）会算出同一个输出文件名，
     * 而批量导出用 overwrite:true ——后一份静默覆盖前一份，结果里却记两条「已导出」。
     * 这里为本次批量内的每个目标生成唯一文件名（Windows 文件名不区分大小写，按小写判重）。
     */
    const usedNames = new Set<string>();
    const uniqueOutputName = (slot: { slotId: string; name: string }) => {
      const base = `${slot.name || slot.slotId}`.replace(/[\\/:*?"<>|]/g, '_').trim() || slot.slotId;
      let candidate = `${base}.docx`;
      if (usedNames.has(candidate.toLowerCase())) {
        const shortId = String(slot.slotId || '').slice(0, 8);
        candidate = `${base}-${shortId}.docx`;
        let suffix = 2;
        while (usedNames.has(candidate.toLowerCase())) {
          candidate = `${base}-${shortId}-${suffix}.docx`;
          suffix += 1;
        }
      }
      usedNames.add(candidate.toLowerCase());
      return candidate;
    };
    for (let index = 0; index < targets.length; index += 1) {
      const slot = targets[index];
      setBatchMessage(`正在导出 ${index + 1}/${targets.length}：${slot.name}`);
      try {
        await bridge.load(slot.slotId);
        const fileName = uniqueOutputName(slot);
        const outcome = await exportBridge.exportWordBatch({
          batchId: `archive-${slot.slotId}`,
          overwrite: true,
          tasks: [{ source: 'technical-plan', output_path: `${outputDir}\\${fileName}`, label: slot.name }],
        });
        const item = outcome?.successItems?.[0];
        results.push({
          slotId: slot.slotId,
          name: slot.name,
          success: Boolean(outcome?.success),
          message: item ? '已导出' : (outcome?.failedItems?.[0]?.reason || outcome?.message || '导出未成功'),
          path: item?.path,
        });
      } catch (error) {
        results.push({
          slotId: slot.slotId,
          name: slot.name,
          success: false,
          message: error instanceof Error ? error.message : String(error),
        });
      }
      if (mountedRef.current) {
        setBatchResults([...results]);
        setBatchProgress({ done: index + 1, total: targets.length });
      }
    }

    if (restoreTarget) {
      try {
        // 项目槽位必须走项目流程（ensureWorkspace），否则会被 workspace-slot:load 的绑定校验拒绝。
        if (restoreTarget.projectId) {
          await window.yibiao?.bidprojects?.ensureWorkspace(restoreTarget.projectId);
          setLoadedSlotId(restoreTarget.slotId);
        } else {
          await bridge.load(restoreTarget.slotId);
          setLoadedSlotId(restoreTarget.slotId);
        }
      } catch (error) {
        setLoadedSlotId('');
        showToast(`批量导出后恢复原工作区失败：${error instanceof Error ? error.message : String(error)}`, 'error');
      }
    }

    const ok = results.filter((item) => item.success).length;
    const message = `批量导出完成：成功 ${ok} 项，失败 ${results.length - ok} 项`;
    if (mountedRef.current) {
      setBatchMessage(message);
      setBusy('');
    }
    showToast(message, ok === results.length ? 'success' : 'error');
  };

  const allSelected = slots.length > 0 && slots.every((slot) => selected.has(slot.slotId));

  return (
    <div className="pa-page">
      <header className="pa-header">
        <div>
          <p className="pa-kicker">项目档</p>
          <h1>投标项目档案</h1>
          <p className="pa-subtitle">
            工作区同一时间只容纳一个投标项目。把当前项目另存为档案后即可切换；勾选多个档案可一键批量导出 Word。
          </p>
        </div>
        <div className="pa-actions">
          <button
            type="button"
            className="primary-action"
            onClick={() => {
              // 预填默认名称：用户不改也能直接保存，避免空名导致保存无反应。
              setSaveName(createDefaultName());
              setSaveOpen(true);
            }}
            disabled={Boolean(busy)}
          >
            另存为项目档
          </button>
          <button
            type="button"
            className="secondary-action"
            onClick={() => void handleBatchExport(false)}
            disabled={Boolean(busy) || selected.size === 0}
          >
            {busy === 'batch' ? '批量导出中…' : `批量导出（${selected.size}）`}
          </button>
        </div>
      </header>

      {busy === 'batch' || batchProgress.total > 0 ? (
        <section className="pa-progress-card">
          <div className="pa-progress-head">
            <strong>
              {busy === 'batch'
                ? `批量导出中 ${batchProgress.done}/${batchProgress.total}`
                : `批量导出已完成 ${batchProgress.done}/${batchProgress.total}`}
            </strong>
            <span>{batchMessage || '准备中…'}</span>
          </div>
          <ProgressBar
            value={batchProgress.total ? (batchProgress.done / batchProgress.total) * 100 : 0}
            active={busy === 'batch'}
            tone={busy === 'batch' ? 'primary' : 'success'}
            label={`批量导出进度 ${batchProgress.done}/${batchProgress.total}`}
          />
        </section>
      ) : null}

      {batchMessage && busy !== 'batch' ? <div className="pa-banner">{batchMessage}</div> : null}

      <section className="pa-card">
        <div className="pa-card-head">
          <strong>{`共 ${slots.length} 个项目档`}</strong>
          <div className="pa-card-head-actions">
            {busy === 'save' || busy.startsWith('load:') || busy.startsWith('remove:') ? <InlineSpinner /> : null}
            <button type="button" className="text-button" disabled={Boolean(busy)} onClick={() => void refresh()}>
              刷新
            </button>
            <button
              type="button"
              className="text-button"
              disabled={slots.length === 0 || Boolean(busy)}
              onClick={() => setSelected(allSelected ? new Set() : new Set(slots.map((slot) => slot.slotId)))}
            >
              {allSelected ? '取消全选' : '全选'}
            </button>
          </div>
        </div>

        {!bridge ? (
          <div className="pa-empty">
            <strong>当前不在桌面客户端内运行</strong>
            <p>项目档保存在本机客户端。</p>
          </div>
        ) : slots.length === 0 ? (
          <div className="pa-empty">
            <strong>还没有项目档</strong>
            <p>先在「投标文件」里准备好项目，再点右上角「另存为项目档」。</p>
          </div>
        ) : (
          <ul className="pa-list">
            {slots.map((slot) => (
              <li key={slot.slotId} className={`pa-item${loadedSlotId === slot.slotId ? ' is-loaded' : ''}`}>
                <label className="pa-item-check">
                  <input
                    type="checkbox"
                    checked={selected.has(slot.slotId)}
                    onChange={() => toggleSelected(slot.slotId)}
                    aria-label={`选择 ${slot.name}`}
                  />
                </label>
                <div className="pa-item-main">
                  <div className="pa-item-title">
                    <strong>{slot.name}</strong>
                    {loadedSlotId === slot.slotId ? <span className="pa-tag pa-tag-active">已载入</span> : null}
                    {slot.boundProjectId ? (
                      <span className="pa-tag">项目占有：{slot.boundProjectTitle || slot.boundProjectId.slice(0, 8)}</span>
                    ) : null}
                  </div>
                  <div className="pa-item-meta">
                    <span>保存于 {formatTime(slot.savedAt)}</span>
                    <span>体量 {formatBytes(slot.bytes)}</span>
                    <span>{slot.hasAgentTaskFiles ? '含正文工作区' : '无正文文件'}</span>
                    <span className="pa-item-id">{slot.slotId}</span>
                  </div>
                </div>
                <div className="pa-item-actions">
                  <button
                    type="button"
                    className="text-button"
                    disabled={Boolean(busy) || Boolean(slot.boundProjectId)}
                    title={slot.boundProjectId ? '属于投标项目的工作区，请到商机监测的项目里进入' : ''}
                    onClick={() => void handleLoad(slot)}
                  >
                    {busy === `load:${slot.slotId}` ? '载入中…' : '载入'}
                  </button>
                  <button
                    type="button"
                    className="text-button pa-danger"
                    disabled={Boolean(busy) || Boolean(slot.boundProjectId) || Boolean(slot.isCurrent)}
                    title={slot.boundProjectId
                      ? '属于投标项目的工作区，请先删除项目'
                      : slot.isCurrent ? '当前正在使用，不能删除' : ''}
                    onClick={() => setPendingDelete(slot)}
                  >
                    删除
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      {batchResults.length ? (
        <section className="pa-card">
          <div className="pa-card-head">
            <strong>批量导出结果</strong>
            <span>{`成功 ${batchResults.filter((item) => item.success).length} / ${batchResults.length}`}</span>
          </div>
          <ul className="pa-list">
            {batchResults.map((item) => (
              <li key={item.slotId} className="pa-item">
                <div className="pa-item-main">
                  <div className="pa-item-title">
                    <strong>{item.name}</strong>
                    <span className={`pa-tag ${item.success ? 'pa-tag-ok' : 'pa-tag-fail'}`}>
                      {item.success ? '成功' : '失败'}
                    </span>
                  </div>
                  <div className="pa-item-meta">
                    <span>{item.success ? item.path : item.message}</span>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <AppDialog
        open={saveOpen}
        onOpenChange={setSaveOpen}
        title="另存为项目档"
        description="把当前工作区的目录、正文、招标文件和模板整体保存为一个项目档，之后可随时载入。"
        actions={
          <>
            <button type="button" className="secondary-action" onClick={() => setSaveOpen(false)}>
              取消
            </button>
            <button type="button" className="primary-action" onClick={() => void handleSave()} disabled={busy === 'save'}>
              {busy === 'save' ? '保存中…' : '保存'}
            </button>
          </>
        }
      >
        <label className="pa-field">
          <span>项目名称</span>
          <input
            type="text"
            value={saveName}
            placeholder="例如：某某医院智慧系统投标"
            onChange={(event) => setSaveName(event.target.value)}
          />
        </label>
      </AppDialog>

      <AppDialog
        open={Boolean(pendingDelete)}
        onOpenChange={(open) => { if (!open) setPendingDelete(null); }}
        title="删除项目档"
        description={`将删除「${pendingDelete?.name || ''}」及其所有文件，且不可恢复。`}
        actions={
          <>
            <button type="button" className="secondary-action" onClick={() => setPendingDelete(null)}>
              取消
            </button>
            <button type="button" className="danger-action" onClick={() => void handleDelete()}>
              确认删除
            </button>
          </>
        }
      />
    </div>
  );
}

export default ProjectArchivePage;
