import { useCallback, useEffect, useState } from 'react';
import { AppDialog, useToast } from '../../../shared/ui';
import type {
  ClauseAutoHarvestSnapshot,
  ClauseGapResult,
  RejectionClause,
  RejectionClauseStats,
} from '../../../shared/types';

interface ClauseLibraryDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const DISPOSITION_LABELS: Record<string, string> = {
  confirmed: '已核对',
  ignored: '已忽略',
  added_to_checklist: '加入核对清单',
};

/**
 * 废标条款库（P4 前置）。
 *
 * 定位：不是"检查工具"，而是**积累型资产**——每解析一份招标文件，就把其中的
 * 无效投标/废标项条款沉淀下来。出现次数越多，越能说明"这类项目最容易踩哪条"。
 *
 * 数据全部来自既有解析结果，沉淀不额外调模型。
 */
export default function ClauseLibraryDialog({ open, onOpenChange }: ClauseLibraryDialogProps) {
  const { showToast } = useToast();
  const [stats, setStats] = useState<RejectionClauseStats | null>(null);
  const [items, setItems] = useState<RejectionClause[]>([]);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('');
  const [loading, setLoading] = useState(false);
  const [harvesting, setHarvesting] = useState(false);
  const [autoStatus, setAutoStatus] = useState<ClauseAutoHarvestSnapshot | null>(null);
  const [gaps, setGaps] = useState<ClauseGapResult | null>(null);
  const [gapping, setGapping] = useState(false);
  const [view, setView] = useState<'library' | 'gap'>('library');
  /**
   * 默认只看出现 ≥1 次的条款（复审 N-7）。
   * 早期默认 2 次：新库（全部条款只出现 1 次）点"开始比对"直接得到空结果，
   * 功能看起来像"没效果"。库足够厚时用户可以自己调到 2/3。
   */
  const [minSourceCount, setMinSourceCount] = useState('1');

  const bridge = window.yibiao?.rejectionClauses;

  const refresh = useCallback(async () => {
    if (!bridge) return;
    try {
      const [s, list, auto] = await Promise.all([
        bridge.stats(),
        bridge.list({ q: query.trim(), category, limit: 200 }),
        bridge.autoHarvestStatus(),
      ]);
      setStats(s || null);
      setItems(list?.items || []);
      setAutoStatus(auto || null);
    } catch (error) {
      showToast(error instanceof Error ? error.message : '读取条款库失败', 'error');
    }
  }, [bridge, query, category, showToast]);

  useEffect(() => {
    if (!open) return;
    setLoading(true);
    void refresh().finally(() => setLoading(false));
  }, [open, refresh]);

  /** 风险补全：用条款库比对当前招标文件，列出疑似漏掉的常见条款。 */
  const runGap = async () => {
    if (!bridge?.gaps) return;
    setGapping(true);
    try {
      const result = await bridge.gaps({ minSourceCount: Number(minSourceCount) || 1, limit: 100 });
      setGaps(result || null);
      setView('gap');
      if (result?.ready) {
        showToast(result.summary || `疑似漏掉 ${result.gapCount ?? 0} 条`, (result.gapCount ?? 0) ? 'success' : 'info');
      } else {
        showToast(result?.message || '无法分析', 'info');
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : '风险补全失败', 'error');
    } finally {
      setGapping(false);
    }
  };

  /** 第二轮：刷新风险补全结果（保留当前阈值，不改变视图）。 */
  const reloadGaps = async () => {
    if (!bridge?.gaps) return;
    const result = await bridge.gaps({ minSourceCount: Number(minSourceCount) || 1, limit: 100 });
    setGaps(result || null);
  };

  /** 第二轮：给一条疑似漏项打处置标记（再点一次取消）。 */
  const markGap = async (clauseId: string, currentStatus: string | undefined, nextStatus: string) => {
    if (!bridge?.saveGapDisposition) return;
    setGapping(true);
    try {
      await bridge.saveGapDisposition({ clauseId, status: currentStatus === nextStatus ? '' : nextStatus });
      await reloadGaps();
    } catch (error) {
      showToast(error instanceof Error ? error.message : '保存处置失败', 'error');
    } finally {
      setGapping(false);
    }
  };

  /** 第二轮：导出（复制）核对清单——只是提示清单，不改招标文件。 */
  const copyChecklist = async () => {
    const selected = (gaps?.gaps || []).filter((item) => item.disposition?.status === 'added_to_checklist');
    const text = [
      '# 风险补全核对清单（提示，不是判定）',
      '',
      ...(selected.length
        ? selected.map((item) => `- [ ] [${item.categoryLabel}] ${item.text}（库中出现 ${item.sourceCount} 次，相似度 ${item.bestScore}）`)
        : ['（还没有标记为「加入核对清单」的条目）']),
    ].join('\n');
    try {
      await navigator.clipboard.writeText(text);
      showToast(`已复制核对清单（${selected.length} 条）到剪贴板`, 'success');
    } catch {
      // H-6：Electron 渲染层没有 window.prompt，不能拿它做兜底。
      showToast('剪贴板不可用，请手动选择清单文本复制', 'error');
    }
  };

  const harvest = async () => {
    if (!bridge) return;
    setHarvesting(true);
    try {
      const result = await bridge.harvestCurrent();
      showToast(result?.message || (result?.harvested ? '已沉淀' : '没有可沉淀的解析结果'), result?.harvested ? 'success' : 'info');
      await refresh();
    } catch (error) {
      showToast(error instanceof Error ? error.message : '沉淀失败', 'error');
    } finally {
      setHarvesting(false);
    }
  };

  return (
    <AppDialog
      open={open}
      onOpenChange={onOpenChange}
      title="废标条款库"
      description="每解析一份招标文件，就把其中的无效投标/废标项条款沉淀进来。出现次数越多，说明这类项目越容易踩这条。"
      actions={
        <>
          <button type="button" className="secondary-action" disabled={harvesting} onClick={() => void harvest()}>
            {harvesting ? '沉淀中…' : '从当前项目沉淀'}
          </button>
          <button type="button" className="primary-action" onClick={() => onOpenChange(false)}>关闭</button>
        </>
      }
    >
      <div className="bm-clauses">
        {stats ? (
          <div className="bm-clause-stats">
            <span className="bm-tag bm-tag-stage">{`共 ${stats.total} 条`}</span>
            <span className="bm-tag bm-tag-attention">{`重复出现 ${stats.repeated} 条`}</span>
            <span className="bm-tag">{`无效投标 ${stats.byCategory.invalid || 0}`}</span>
            <span className="bm-tag">{`废标项 ${stats.byCategory.rejection || 0}`}</span>
          </div>
        ) : null}

        {autoStatus ? (
          <p className="bm-impact-hint">
            {autoStatus.harvested
              ? `上次自动沉淀：${autoStatus.message}（${autoStatus.at.slice(11, 16)}）`
              : `自动沉淀：${autoStatus.message}`}
          </p>
        ) : (
          <p className="bm-impact-hint">招标文件解析成功后会自动沉淀，无需手动操作。</p>
        )}

        <div className="bm-clause-viewtabs">
          <button type="button" className={`text-button${view === 'library' ? ' is-active' : ''}`} onClick={() => setView('library')}>条款库</button>
          <button type="button" className={`text-button${view === 'gap' ? ' is-active' : ''}`} onClick={() => setView('gap')}>风险补全</button>
          <span className="bm-clause-threshold">
            只看出现 ≥
            <input
              type="number"
              min={1}
              value={minSourceCount}
              onChange={(event) => setMinSourceCount(event.target.value)}
            />
            次的条款
            <button type="button" className="text-button" disabled={gapping} onClick={() => void runGap()}>
              {gapping ? '分析中…' : '开始比对'}
            </button>
          </span>
        </div>

        <div className="bm-clause-toolbar" hidden={view !== 'library'}>
          <input
            type="text"
            value={query}
            placeholder="搜索条款关键词，例如 保证金 / 签章 / 密封"
            onChange={(event) => setQuery(event.target.value)}
          />
          <select value={category} onChange={(event) => setCategory(event.target.value)}>
            <option value="">全部类别</option>
            <option value="invalid">无效投标</option>
            <option value="rejection">废标项</option>
          </select>
        </div>

        {view === 'gap' ? (
          <div className="bm-gap">
            {gaps ? (
              <>
                <p className="bm-gap-summary">{gaps.ready ? gaps.summary : gaps.message}</p>
                {gaps.ready ? (
                  <div className="bm-gap-toolbar">
                    <span className="bm-impact-hint">{`已处置 ${gaps.disposedCount ?? 0} 条（提示，不是判定）`}</span>
                    <button type="button" className="text-button" onClick={() => void copyChecklist()}>
                      复制核对清单
                    </button>
                  </div>
                ) : null}
                {(gaps.gaps || []).length ? (
                  <ul className="bm-gap-list">
                    {(gaps.gaps || []).map((item) => (
                      <li key={item.clauseId}>
                        <div className="bm-gap-head">
                          <span className={`bm-tag ${item.category === 'invalid' ? 'bm-tag-stale' : 'bm-tag-attention'}`}>
                            {item.categoryLabel}
                          </span>
                          <span className="bm-tag">{`库中 ${item.sourceCount} 次`}</span>
                          <span className="bm-gap-score">{`相似度 ${item.bestScore}`}</span>
                        </div>
                        <p className="bm-clause-text">{item.text}</p>
                        <p className="bm-clause-source">
                          {item.closestText
                            ? `本文件最接近：${item.closestText.slice(0, 60)}`
                            : '本文件中没有同类表述'}
                        </p>
                        <div className={`bm-gap-actions${item.disposition?.status === 'ignored' ? ' is-ignored' : ''}`}>
                          {item.disposition?.status ? (
                            <span className="bm-tag">{DISPOSITION_LABELS[item.disposition.status] || item.disposition.status}</span>
                          ) : null}
                          <button
                            type="button"
                            className="text-button"
                            disabled={gapping}
                            onClick={() => void markGap(item.clauseId, item.disposition?.status, 'confirmed')}
                          >
                            已核对
                          </button>
                          <button
                            type="button"
                            className="text-button"
                            disabled={gapping}
                            onClick={() => void markGap(item.clauseId, item.disposition?.status, 'ignored')}
                          >
                            忽略
                          </button>
                          <button
                            type="button"
                            className="text-button"
                            disabled={gapping}
                            onClick={() => void markGap(item.clauseId, item.disposition?.status, 'added_to_checklist')}
                          >
                            加入核对清单
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                ) : gaps.ready ? (
                  <p className="bm-impact-hint">没有发现疑似遗漏的常见条款。</p>
                ) : null}
              </>
            ) : (
              <p className="bm-impact-hint">
                点「开始比对」：用条款库里的高频条款，检查当前招标文件是否漏了同类标书常见的废标条款。
                相似度低于阈值的会被列出（这是提示，不是判定）。
              </p>
            )}
          </div>
        ) : loading ? (
          <p className="bm-impact-hint">读取中…</p>
        ) : items.length ? (
          <ul className="bm-clause-list">
            {items.map((item) => (
              <li key={item.clauseId}>
                <div className="bm-clause-main">
                  <div className="bm-clause-head">
                    <span className={`bm-tag ${item.category === 'invalid' ? 'bm-tag-stale' : 'bm-tag-attention'}`}>
                      {item.categoryLabel}
                    </span>
                    <span className="bm-tag">{item.basisLabel}</span>
                    <span className="bm-clause-count">{`出现 ${item.sourceCount} 次`}</span>
                  </div>
                  <p className="bm-clause-text">{item.text}</p>
                  {item.lastSourceTitle ? <p className="bm-clause-source">{`最近：${item.lastSourceTitle}`}</p> : null}
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className="bm-impact-hint">
            条款库还是空的。先到「投标文件」完成一次招标文件解析（含“无效标与废标项”），再回来点「从当前项目沉淀」。
          </p>
        )}
      </div>
    </AppDialog>
  );
}
