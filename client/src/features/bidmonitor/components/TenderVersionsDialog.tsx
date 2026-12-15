import { useCallback, useEffect, useState } from 'react';
import { AppDialog, useToast } from '../../../shared/ui';
import type { BidProject, BidProjectTenderVersion, TenderImpactResult } from '../../../shared/types';

interface TenderVersionsDialogProps {
  open: boolean;
  project: BidProject | null;
  onOpenChange: (open: boolean) => void;
  /** 标记失效后通知父组件刷新列表徽标 */
  onMarked?: () => void;
}

/**
 * 招标文件版本链（P4）。
 *
 * 解决什么问题：改版招标文件后，用户不知道"现在这份是第几版、和上一版差在哪、
 * 哪些章节要重做"。此前这些动作散落在两个按钮里（影响分析 / 标记失效），
 * 且看不到版本历史。
 *
 * 这里把三件事收到一个视图：版本列表 → 对比最近两版 → 标记受影响章节。
 */
export default function TenderVersionsDialog({ open, project, onOpenChange, onMarked }: TenderVersionsDialogProps) {
  const { showToast } = useToast();
  const [versions, setVersions] = useState<BidProjectTenderVersion[]>([]);
  const [loading, setLoading] = useState(false);
  const [impact, setImpact] = useState<TenderImpactResult | null>(null);
  const [comparing, setComparing] = useState(false);
  const [marking, setMarking] = useState(false);

  const bridge = window.yibiao?.bidprojects;
  const projectId = project?.projectId || '';

  const refresh = useCallback(async () => {
    if (!bridge || !projectId) return;
    try {
      const list = await bridge.listTenderVersions(projectId);
      setVersions(list || []);
    } catch (error) {
      showToast(error instanceof Error ? error.message : '读取版本链失败', 'error');
    }
  }, [bridge, projectId, showToast]);

  useEffect(() => {
    if (!open) return;
    setImpact(null);
    setLoading(true);
    void refresh().finally(() => setLoading(false));
  }, [open, refresh]);

  /** 对比最近两版：必须传当前目录标题才能定位受影响章节。 */
  const compare = async () => {
    if (!bridge || !projectId) return;
    setComparing(true);
    try {
      const state = await window.yibiao?.technicalPlan?.loadState().catch(() => null);
      const nodes: Array<{ nodeId: string; title: string }> = [];
      const walk = (list: Array<Record<string, unknown>>) => {
        for (const node of list) {
          const title = typeof node.title === 'string' ? node.title.trim() : '';
          const nodeId = typeof node.id === 'string' ? node.id : '';
          if (title && nodeId) nodes.push({ nodeId, title });
          const children = (node.children as Array<Record<string, unknown>> | undefined) || [];
          if (children.length) walk(children);
        }
      };
      walk(((state?.outlineData?.outline as unknown as Array<Record<string, unknown>>) || []));
      const result = await bridge.tenderImpact({
        projectId,
        outlineTitles: nodes as unknown as string[],
      });
      setImpact(result);
      if (!result?.ready) showToast(result?.message || '无法对比', 'info');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '对比失败', 'error');
    } finally {
      setComparing(false);
    }
  };

  /** 把受影响章节标记为失效（复用既有 markStale）。 */
  const markStale = async () => {
    if (!bridge || !projectId || !impact?.affectedOutline?.length) return;
    const nodes = impact.affectedOutline
      .filter((item) => item.nodeId)
      .map((item) => ({ nodeId: item.nodeId as string, title: item.title }));
    if (!nodes.length) {
      showToast('当前工作区没有载入该项目，无法定位章节', 'info');
      return;
    }
    setMarking(true);
    try {
      await bridge.markStale({ projectId, nodes, reason: impact.summary || '招标文件变更' });
      showToast(`已标记 ${nodes.length} 个章节为失效`, 'success');
      setImpact(null);
      onMarked?.();
      onOpenChange(false);
    } catch (error) {
      showToast(error instanceof Error ? error.message : '标记失败', 'error');
    } finally {
      setMarking(false);
    }
  };

  const formatTime = (value: string) => (value ? value.slice(0, 16).replace('T', ' ') : '—');

  return (
    <AppDialog
      open={open}
      onOpenChange={onOpenChange}
      title="招标文件版本"
      description={project ? `${project.title}｜改版后先看差异，再决定重做哪些章节` : ''}
      actions={
        <>
          <button type="button" className="secondary-action" disabled={comparing || versions.length < 2} onClick={() => void compare()}>
            {comparing ? '对比中…' : '对比最近两版'}
          </button>
          <button type="button" className="primary-action" onClick={() => onOpenChange(false)}>关闭</button>
        </>
      }
    >
      <div className="bm-versions">
        {loading ? (
          <p className="bm-impact-hint">读取中…</p>
        ) : versions.length ? (
          <ul className="bm-version-list">
            {versions.map((version, index) => (
              <li key={version.versionId} className={index === 0 ? 'is-current' : ''}>
                <div className="bm-version-main">
                  <div className="bm-version-head">
                    <strong>{`v${versions.length - index}`}</strong>
                    {index === 0 ? <span className="bm-tag bm-tag-active">当前</span> : null}
                    <span className="bm-tag">{version.source === 'attachment-fetch' ? '附件抓取' : '手工上传'}</span>
                  </div>
                  <p className="bm-version-files">{version.fileNames.join('、') || version.fileName || '（未命名）'}</p>
                  <p className="bm-version-meta">
                    {`${formatTime(version.createdAt)} · 正文 ${version.markdownChars} 字`}
                    {version.contentHash ? ` · sha1 ${version.contentHash.slice(0, 10)}…` : ' · 无哈希'}
                  </p>
                </div>
              </li>
            ))}
          </ul>
        ) : (
          <p className="bm-impact-hint">该项目还没有上传过招标文件。</p>
        )}

        {impact ? (
          <div className="bm-version-impact">
            <p className="bm-impact-block">
              <strong>{impact.ready ? impact.summary : impact.message}</strong>
            </p>
            {impact.ready && !impact.identical ? (
              <>
                <div className="bm-impact-counts">
                  <span className="bm-tag bm-tag-warn">{`新增 ${impact.addedCount} 行`}</span>
                  <span className="bm-tag bm-tag-warn">{`删除 ${impact.removedCount} 行`}</span>
                </div>
                {(impact.risks || []).length ? (
                  <ul className="bm-impact-list">
                    {(impact.risks || []).map((risk) => (
                      <li key={risk.id}>
                        <span className="bm-tag bm-tag-stage">{`${risk.label} × ${risk.count}`}</span>
                      </li>
                    ))}
                  </ul>
                ) : null}
                {(impact.affectedOutline || []).length ? (
                  <>
                    <ul className="bm-impact-list">
                      {(impact.affectedOutline || []).map((hit) => (
                        <li key={hit.title}>
                          <span>{hit.title}</span>
                          <em>{`命中 ${hit.hitCount} 行变更`}</em>
                        </li>
                      ))}
                    </ul>
                    <button type="button" className="primary-action" disabled={marking} onClick={() => void markStale()}>
                      {marking ? '标记中…' : '标记这些章节为失效'}
                    </button>
                  </>
                ) : (
                  <p className="bm-impact-hint">
                    未在当前目录中匹配到受影响章节；若变更涉及资格或评分条款，建议重新解析招标文件。
                  </p>
                )}
                <p className="bm-impact-advice">{impact.advice}</p>
              </>
            ) : null}
          </div>
        ) : null}
      </div>
    </AppDialog>
  );
}
