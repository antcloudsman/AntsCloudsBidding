import { useCallback, useEffect, useState } from 'react';
import { AppDialog, useToast } from '../../../shared/ui';
import type {
  ClauseAutoHarvestSnapshot,
  RejectionClause,
  RejectionClauseStats,
} from '../../../shared/types';

interface ClauseLibraryDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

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

        <div className="bm-clause-toolbar">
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

        {loading ? (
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
