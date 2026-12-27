import { useCallback, useEffect, useRef, useState } from 'react';
import { AppDialog, usePromptDialog, useToast } from '../../../shared/ui';
import { useInboxUnread } from '../../../shared/hooks/useInboxUnread';
import ProjectPipelineDialog from '../components/ProjectPipelineDialog';
import SubscriptionPanel from '../components/SubscriptionPanel';
import ClauseLibraryDialog from '../components/ClauseLibraryDialog';
import TenderVersionsDialog from '../components/TenderVersionsDialog';
import type { SectionId } from '../../../shared/types/navigation';
import type {
  BidMonitorEngineStatus,
  BidMonitorMeta,
  BidMonitorNotice,
  BidMonitorSearchResult,
  BidProject,
  BidProjectListResult,
  BidProjectStage,
  BidProjectStageOption,
  BidProjectAction,
  BidProjectExportArtifact,
  BidProjectFeeStatus,
  StaleOutlineNode,
  TenderAttachment,
  TenderImpactResult,
} from '../../../shared/types';

const PAGE_SIZE = 20;

const recentDayOptions = [
  { value: 0, label: '全部时间' },
  { value: 1, label: '今天' },
  { value: 7, label: '近 7 天' },
  { value: 30, label: '近 30 天' },
];

/**
 * 附件在列表 key 与勾选集合中的稳定键：优先用引擎归档 id，其次 URL。
 * 直链兜底项没有 id，引擎多项共用同一 URL 时也不会碰撞。
 */
function attachmentKey(item: TenderAttachment) {
  return String(item.id || item.url || '');
}

/** 可勾选下载：引擎归档项必须 status === 'done'；直链兜底项（无 id）按类型判断。 */
function isAttachmentSelectable(item: TenderAttachment) {
  if (item.kind !== 'importable' && item.kind !== 'unknown') return false;
  if (item.id && String(item.status || '').trim() !== 'done') return false;
  return true;
}

/** 附件状态标签：引擎未完成/失败时明确展示归档状态，而不是「可解析」。 */
function attachmentLabel(item: TenderAttachment) {
  if (item.kind === 'pending') return '引擎归档中';
  if (item.kind === 'failed') return '引擎归档失败';
  if (item.kind === 'importable') return '可解析';
  if (item.kind === 'unknown') return '尝试下载';
  if (item.kind === 'ignored') return '非招标文件';
  return '需人工下载';
}

/** 不可下载时展示的原因：优先服务端给出的人话原因，其次引擎错误。 */
function attachmentReason(item: TenderAttachment) {
  return item.reason || item.engineError || '';
}

/** 引擎状态的展示文案；把「不可用」和「启动中」明确区分，避免用户误以为没有数据。 */
function describeStatus(status: BidMonitorEngineStatus | null, bridgeMissing: boolean) {
  if (bridgeMissing) return { tone: 'error', text: '当前不在桌面客户端内运行，监测引擎不可用' };
  if (!status) return { tone: 'info', text: '正在读取监测引擎状态…' };
  if (status.status === 'ready') return { tone: 'ok', text: `监测引擎运行中 · 版本 ${status.version || '未知'}` };
  if (status.status === 'starting') return { tone: 'info', text: '监测引擎启动中…' };
  if (status.status === 'error') return { tone: 'error', text: status.error || '监测引擎启动失败' };
  return { tone: 'info', text: '监测引擎尚未启动' };
}

interface BidMonitorPageProps {
  /** 允许跳转到其它页面（引导式流程里需要去「投标文件」处理人工确认的环节）。 */
  onNavigate?: (section: SectionId) => void;
}

function BidMonitorPage({ onNavigate }: BidMonitorPageProps) {
  const { showToast } = useToast();
  const bridge = window.yibiao?.bidmonitor;
  const projectBridge = window.yibiao?.bidprojects;
  /** H-6：应用内输入弹窗（替代 Electron 不支持的 window.prompt）。 */
  const promptDialog = usePromptDialog();
  const bridgeMissing = !bridge;

  const [status, setStatus] = useState<BidMonitorEngineStatus | null>(null);
  const [meta, setMeta] = useState<BidMonitorMeta | null>(null);
  const [result, setResult] = useState<BidMonitorSearchResult | null>(null);
  const [projects, setProjects] = useState<BidProjectListResult | null>(null);
  const [stageOptions, setStageOptions] = useState<BidProjectStageOption[]>([]);
  const [actionsByProject, setActionsByProject] = useState<Record<string, BidProjectAction[]>>({});
  const [transitionFor, setTransitionFor] = useState('');
  const [creatingFor, setCreatingFor] = useState('');
  const [uploadingFor, setUploadingFor] = useState('');
  const [analyzingFor, setAnalyzingFor] = useState('');
  const [impactOpen, setImpactOpen] = useState(false);
  const [impactResult, setImpactResult] = useState<TenderImpactResult | null>(null);
  const [impactProjectId, setImpactProjectId] = useState('');
  const [markingStale, setMarkingStale] = useState(false);
  const [regeneratingFor, setRegeneratingFor] = useState('');
  const [staleNodes, setStaleNodes] = useState<StaleOutlineNode[]>([]);
  const [staleCounts, setStaleCounts] = useState<Record<string, number>>({});
  const [artifactCounts, setArtifactCounts] = useState<Record<string, number>>({});
  const [versionCounts, setVersionCounts] = useState<Record<string, number>>({});
  const [versionsOpen, setVersionsOpen] = useState(false);
  const [versionsProject, setVersionsProject] = useState<BidProject | null>(null);
  const [artifactOpen, setArtifactOpen] = useState(false);
  const [artifactProject, setArtifactProject] = useState<BidProject | null>(null);
  const [artifacts, setArtifacts] = useState<BidProjectExportArtifact[]>([]);
  /** 产物按招标文件版本分组：versionId -> 展示名（v2/v1…） */
  const [versionLabels, setVersionLabels] = useState<Record<string, string>>({});
  const [subscriptionsOpen, setSubscriptionsOpen] = useState(false);
  const [clausesOpen, setClausesOpen] = useState(false);
  const [unreadTotal, setUnreadTotal] = useState(0);
  /** 第二轮：商机页批量静默导出（勾选项目 → 选择目录 → 逐个绑定并导出）。 */
  const [batchExportSelected, setBatchExportSelected] = useState<Set<string>>(new Set());
  const [batchExportBusy, setBatchExportBusy] = useState('');
  const [batchExportMessage, setBatchExportMessage] = useState('');
  const [pipelineOpen, setPipelineOpen] = useState(false);
  const [pipelineProject, setPipelineProject] = useState<BidProject | null>(null);
  const [attachOpen, setAttachOpen] = useState(false);
  const [attachLoading, setAttachLoading] = useState(false);
  const [attachBusy, setAttachBusy] = useState(false);
  const [attachments, setAttachments] = useState<TenderAttachment[]>([]);
  const [attachSelected, setAttachSelected] = useState<Set<string>>(new Set());
  const [attachProjectId, setAttachProjectId] = useState('');
  const [attachMessage, setAttachMessage] = useState('');
  const [loginRequired, setLoginRequired] = useState(false);
  const [loginBusy, setLoginBusy] = useState(false);
  const [tenderVersions, setTenderVersions] = useState<Record<string, string>>({});
  const [starting, setStarting] = useState(false);
  const [loading, setLoading] = useState(false);
  const [page, setPage] = useState(0);
  const [query, setQuery] = useState('');
  const [noticeType, setNoticeType] = useState('');
  const [recentDays, setRecentDays] = useState(0);
  const [showEngineDetail, setShowEngineDetail] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!bridge) return undefined;
    let disposed = false;
    void bridge.getStatus().then((next) => {
      if (!disposed) setStatus(next);
    }).catch((error) => {
      if (disposed) return;
      showToast(error instanceof Error ? error.message : '读取监测引擎状态失败', 'error');
    });
    const unsubscribe = bridge.onStatus((next) => {
      if (!disposed) setStatus(next);
    });
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [bridge]);

  const ensureStarted = useCallback(async () => {
    if (!bridge) return;
    setStarting(true);
    try {
      const next = await bridge.start();
      if (mountedRef.current) setStatus(next);
    } catch (error) {
      const message = error instanceof Error ? error.message : '监测引擎启动失败';
      if (mountedRef.current) showToast(message, 'error');
    } finally {
      if (mountedRef.current) setStarting(false);
    }
  }, [bridge, showToast]);

  // 进入本页即视为有使用意图，直接拉起引擎；失败会显示状态与日志入口。
  useEffect(() => {
    if (!bridge) return;
    if (status === null || status.status === 'stopped' || status.status === 'error') {
      void ensureStarted();
    }
    // 只在首次拿到状态时触发，之后由 onStatus 驱动。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bridge, status === null ? 'init' : status.status === 'stopped' ? 'stopped' : 'settled']);

  const ready = status?.status === 'ready';

  useEffect(() => {
    if (!bridge || !ready) return;
    void bridge.getMeta().then((next) => {
      if (mountedRef.current) setMeta(next);
    }).catch((error) => {
      if (!mountedRef.current) return;
      showToast(error instanceof Error ? error.message : '读取监测引擎元信息失败', 'error');
    });
  }, [bridge, ready, showToast]);

  /**
   * S7-04：搜索请求序号。旧请求（慢响应）晚到时会覆盖新结果，
   * 因此只接受最新一次请求的响应；配合下方 300ms 防抖，避免每敲一个字符就发一次 IPC。
   */
  const searchSeqRef = useRef(0);
  const loadNotices = useCallback(async (targetPage: number) => {
    if (!bridge || !ready) return;
    const seq = searchSeqRef.current + 1;
    searchSeqRef.current = seq;
    setLoading(true);
    try {
      const data = await bridge.search({
        q: query.trim(),
        notice_type: noticeType ? [noticeType] : undefined,
        recent_days: recentDays || undefined,
        limit: PAGE_SIZE,
        offset: targetPage * PAGE_SIZE,
      });
      if (!mountedRef.current || seq !== searchSeqRef.current) return;
      setResult(data);
      setPage(targetPage);
    } catch (error) {
      if (!mountedRef.current || seq !== searchSeqRef.current) return;
      showToast(error instanceof Error ? error.message : '读取公告失败', 'error');
    } finally {
      if (mountedRef.current && seq === searchSeqRef.current) setLoading(false);
    }
  }, [bridge, ready, query, noticeType, recentDays, showToast]);

  useEffect(() => {
    if (!ready) return;
    // 输入/筛选条件变化时先让在途请求失效，再延迟 300ms 搜索（回车与刷新按钮仍立即搜索）
    searchSeqRef.current += 1;
    const timer = window.setTimeout(() => {
      void loadNotices(0);
    }, 300);
    return () => window.clearTimeout(timer);
  }, [ready, loadNotices]);

  const handleOpenOriginal = async (notice: BidMonitorNotice) => {
    if (!bridge) return;
    if (!notice.url) {
      showToast('这条公告没有原始链接', 'info');
      return;
    }
    try {
      const outcome = await bridge.openOriginal(notice.url);
      if (!outcome?.success) showToast(outcome?.message || '打开原文失败', 'error');
    } catch (error) {
      showToast(error instanceof Error ? error.message : '打开原文失败', 'error');
    }
  };

  const loadProjects = useCallback(async () => {
    if (!projectBridge) return;
    try {
      // M-5：优先用聚合接口，一次拿到失效章节/版本/产物/动作，避免 4×N 次 IPC
      if (typeof projectBridge.listWithSummary === 'function') {
        const data = await projectBridge.listWithSummary({ limit: 50 });
        if (!mountedRef.current) return;
        setProjects(data);
        const counts: Record<string, number> = {};
        const versions: Record<string, number> = {};
        const artifactMap: Record<string, number> = {};
        const actions: Record<string, BidProjectAction[]> = {};
        for (const [projectId, summary] of Object.entries(data.summaries || {})) {
          if (summary.staleCount) counts[projectId] = summary.staleCount;
          if (summary.versionCount) versions[projectId] = summary.versionCount;
          if (summary.artifactCount) artifactMap[projectId] = summary.artifactCount;
          actions[projectId] = summary.actions || [];
        }
        setStaleCounts(counts);
        setVersionCounts(versions);
        setArtifactCounts(artifactMap);
        setActionsByProject(actions);
        return;
      }
      const data = await projectBridge.list({ limit: 50 });
      if (!mountedRef.current) return;
      setProjects(data);
      // 顺带拉每个项目的失效章节数，用于列表徽标
      const counts: Record<string, number> = {};
      await Promise.all((data.items || []).map(async (item) => {
        try {
          const stale = await projectBridge.staleNodes(item.projectId);
          if (stale?.length) counts[item.projectId] = stale.length;
        } catch {
          // 单个项目查询失败不影响列表
        }
      }));
      if (mountedRef.current) setStaleCounts(counts);

      // P4：统计招标文件版本数，供行内「版本(N)」入口
      const versionMap: Record<string, number> = {};
      await Promise.all((data.items || []).map(async (item) => {
        try {
          const list = await projectBridge.listTenderVersions(item.projectId);
          if (list?.length) versionMap[item.projectId] = list.length;
        } catch {
          // 单个项目查询失败不影响列表
        }
      }));
      if (mountedRef.current) setVersionCounts(versionMap);

      // P3/P4：统计每个项目的导出产物数量，供行内「产物(N)」入口
      const artifactMap: Record<string, number> = {};
      await Promise.all((data.items || []).map(async (item) => {
        try {
          const list = await projectBridge.listExportArtifacts(item.projectId);
          if (list?.length) artifactMap[item.projectId] = list.length;
        } catch {
          // 单个项目查询失败不影响列表
        }
      }));
      if (mountedRef.current) setArtifactCounts(artifactMap);

      // P0：拉取每个项目当前允许的动作（阻断项带原因，直接渲染成按钮）
      const actions: Record<string, BidProjectAction[]> = {};
      await Promise.all((data.items || []).map(async (item) => {
        try {
          actions[item.projectId] = await projectBridge.allowedActions(item.projectId);
        } catch {
          actions[item.projectId] = [];
        }
      }));
      if (mountedRef.current) setActionsByProject(actions);
    } catch (error) {
      if (mountedRef.current) showToast(error instanceof Error ? error.message : '读取投标项目失败', 'error');
    }
  }, [projectBridge, showToast]);

  // P1：未读提醒计数。轮询收敛到 useInboxUnread 单例，与侧边栏徽标共用同一个定时器（L-6）。
  const inboxUnreadShared = useInboxUnread();
  useEffect(() => {
    setUnreadTotal(inboxUnreadShared);
  }, [inboxUnreadShared]);

  /**
   * N-9：窗口重新获得焦点时刷新项目列表。
   * 列表此前只在挂载与自身动作后加载，外部变化（另一个窗口/后台任务）不会反映出来。
   * 用节流避免频繁切窗口造成重复请求。
   */
  useEffect(() => {
    let lastRefresh = 0;
    const onFocus = () => {
      const now = Date.now();
      if (now - lastRefresh < 5000) return;
      lastRefresh = now;
      void loadProjects();
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [loadProjects]);

  /** 第二轮：手动刷新（项目列表 + 当前页公告）。 */
  const refreshMonitor = useCallback(() => {
    void loadProjects();
    if (ready) void loadNotices(page);
  }, [loadProjects, loadNotices, page, ready]);

  /** 第二轮：可选自动刷新间隔（关 / 30s / 60s，仅走聚合接口 listWithSummary）。 */
  const [autoRefreshSeconds, setAutoRefreshSeconds] = useState(0);
  useEffect(() => {
    try {
      const stored = Number(localStorage.getItem('yibiao:monitor-auto-refresh') || '0');
      if (stored === 30 || stored === 60) setAutoRefreshSeconds(stored);
    } catch {
      // 读不到设置就用默认（关闭）
    }
  }, []);
  useEffect(() => {
    if (!autoRefreshSeconds) return;
    const timer = window.setInterval(() => {
      if (!mountedRef.current) return;
      void loadProjects();
    }, autoRefreshSeconds * 1000);
    return () => window.clearInterval(timer);
  }, [autoRefreshSeconds, loadProjects]);

  /**
   * 第二轮：商机页批量静默导出。
   * 逐个 ensureWorkspace → 导出到指定目录（不弹另存为）→ recordExport 登记；
   * 结束后切回原项目。任何一步失败只记入结果，不中断整批。
   */
  const handleBatchExport = async () => {
    const ids = [...batchExportSelected];
    if (!ids.length) {
      showToast('请先勾选要导出的项目', 'error');
      return;
    }
    if (batchExportBusy) return;
    const picked = await window.yibiao?.file?.selectDirectory({ title: '选择批量导出目录' });
    if (!picked?.success || !picked.path) return;
    const outputDir = picked.path;
    let originalProjectId = '';
    try {
      originalProjectId = (await projectBridge.workspaceInfo())?.projectId || '';
    } catch {
      originalProjectId = '';
    }
    if (!originalProjectId) {
      showToast('请先打开一个项目建立工作区，再执行批量导出（结束后会切回当前项目）', 'error');
      return;
    }
    setBatchExportBusy('exporting');
    setBatchExportMessage('准备批量导出…');
    const lines: string[] = [];
    for (let index = 0; index < ids.length; index += 1) {
      const id = ids[index];
      const project = (projects?.items || []).find((item) => item.projectId === id);
      const label = project?.title || id;
      setBatchExportMessage(`正在导出 ${index + 1}/${ids.length}：${label}`);
      try {
        await projectBridge.ensureWorkspace(id);
        const base = String(label).replace(/[\\/:*?"<>|]/g, '_').trim() || id;
        const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
        const outputPath = `${outputDir}\\${base}-${stamp}.docx`;
        const result = await window.yibiao?.export.exportWord({
          source: 'technical-plan',
          output_path: outputPath,
          overwrite: false,
        });
        if (!result?.success) {
          lines.push(`✗ ${label}: ${result?.message || '导出失败'}`);
          continue;
        }
        const filePath = result.path || result.target_path || outputPath;
        try {
          await projectBridge.recordExport({ projectId: id, filePath });
          lines.push(`✓ ${label}: ${filePath}`);
        } catch (recordError) {
          lines.push(`△ ${label}: 已导出 ${filePath}，但产物登记失败：${recordError instanceof Error ? recordError.message : String(recordError)}`);
        }
      } catch (error) {
        lines.push(`✗ ${label}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    try {
      await projectBridge.ensureWorkspace(originalProjectId);
    } catch (restoreError) {
      lines.push(`✗ 切回原项目（${originalProjectId}）失败：${restoreError instanceof Error ? restoreError.message : String(restoreError)}`);
    }
    setBatchExportMessage(lines.join('\n'));
    const okCount = lines.filter((line) => line.startsWith('✓')).length;
    showToast(`批量导出完成：成功 ${okCount}/${ids.length}`, okCount === ids.length ? 'success' : 'error');
    setBatchExportBusy('');
    await loadProjects();
  };

  useEffect(() => {
    if (!projectBridge) return;
    void loadProjects();
    void projectBridge.stages().then((options) => {
      if (mountedRef.current) setStageOptions(options);
    }).catch(() => undefined);
  }, [projectBridge, loadProjects]);

  const handleCreateProject = async (notice: BidMonitorNotice) => {
    if (!projectBridge) {
      showToast('当前不在桌面客户端内运行，无法建档', 'error');
      return;
    }
    setCreatingFor(notice.id);
    try {
      const outcome = await projectBridge.createFromNotice({ notice: { ...notice }, sourceKey: notice.id });
      showToast(outcome.created ? '已建档为投标项目' : '该项目已存在，已打开原档案', outcome.created ? 'success' : 'info');
      await loadProjects();
    } catch (error) {
      showToast(error instanceof Error ? error.message : '建档失败', 'error');
    } finally {
      if (mountedRef.current) setCreatingFor('');
    }
  };

  /** P3/P4：查看该项目的导出产物（含哈希与绑定版本，可追溯）。 */
  const handleOpenArtifacts = async (project: BidProject) => {
    if (!projectBridge) return;
    setArtifactProject(project);
    setArtifacts([]);
    setVersionLabels({});
    setArtifactOpen(true);
    try {
      const [list, versions] = await Promise.all([
        projectBridge.listExportArtifacts(project.projectId),
        projectBridge.listTenderVersions(project.projectId),
      ]);
      // 版本链按时间倒序：最新一版是 vN，最早是 v1
      const labels: Record<string, string> = {};
      (versions || []).forEach((version, index) => {
        labels[version.versionId] = `v${(versions || []).length - index}`;
      });
      if (mountedRef.current) {
        setArtifacts(list || []);
        setVersionLabels(labels);
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : '读取导出产物失败', 'error');
    }
  };

  /** 把产物按招标文件版本分组（未绑定版本的归到最后）。 */
  const groupArtifacts = (list: BidProjectExportArtifact[]) => {
    const groups = new Map<string, BidProjectExportArtifact[]>();
    for (const item of list) {
      const key = item.tenderVersionId || '';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(item);
    }
    return [...groups.entries()]
      .sort((a, b) => {
        if (!a[0]) return 1;
        if (!b[0]) return -1;
        return String(b[1][0]?.createdAt || '').localeCompare(String(a[1][0]?.createdAt || ''));
      })
      .map(([versionId, items]) => ({
        versionId,
        label: versionId ? (versionLabels[versionId] || '未知版本') : '未绑定版本',
        items,
      }));
  };

  /** P0：执行状态机动作。需要填写原因的（舍弃）先弹窗收集。 */
  const handleTransition = async (project: BidProject, item: BidProjectAction) => {
    if (!projectBridge) return;
    if (item.blocked) {
      showToast(item.blockedReason || '当前条件不允许该操作', 'info');
      return;
    }
    let reason: string | undefined;
    if (item.action === 'discard') {
      /**
       * H-6：Electron 渲染层不支持 window.prompt（调用即抛错，且抛在 try 之外会变成未处理拒绝，
       * 导致「舍弃」这个唯一弃标出口静默失效）。改用应用内弹窗。
       */
      const input = await promptDialog.ask({
        title: '舍弃项目',
        description: `${project.title}｜舍弃原因必填，会记入项目事件。`,
        placeholder: '例如：不满足资格要求、已过截止时间',
        requiredMessage: '舍弃必须填写原因',
        confirmLabel: '确认舍弃',
      });
      if (input === null) return;
      reason = input;
    }
    setTransitionFor(project.projectId);
    try {
      await projectBridge.transition({ projectId: project.projectId, action: item.action, reason });
      showToast(`已${item.label}`, 'success');
      await loadProjects();
    } catch (error) {
      showToast(error instanceof Error ? error.message : '状态流转失败', 'error');
    } finally {
      if (mountedRef.current) setTransitionFor('');
    }
  };

  /** P0：缴费状态。未确认（unknown）时上传招标文件会被拒绝。 */
  const handleFeeChange = async (project: BidProject, status: BidProjectFeeStatus) => {
    if (!projectBridge) return;
    try {
      await projectBridge.setFeeStatus({ projectId: project.projectId, status });
      await loadProjects();
    } catch (error) {
      showToast(error instanceof Error ? error.message : '更新缴费状态失败', 'error');
    }
  };

  /** 打开附件面板：从引擎读取该公告的附件清单。 */
  const handleOpenAttachments = async (project: BidProject) => {
    if (!projectBridge) return;
    setAttachProjectId(project.projectId);
    setAttachOpen(true);
    setAttachments([]);
    setAttachSelected(new Set());
    setAttachMessage('');
    setAttachLoading(true);
    try {
      const result = await projectBridge.listAttachments({ projectId: project.projectId });
      if (!result.success) {
        setAttachMessage(result.message || '读取附件失败');
        return;
      }
      const list = result.attachments || [];
      setAttachments(list);
      setLoginRequired(Boolean(result.loginRequired) && list.length === 0);
      // 默认只勾选引擎已归档完成（done）且可解析的附件；pending/failed 不勾选、不可下载
      setAttachSelected(new Set(list.filter(isAttachmentSelectable).map(attachmentKey)));
      setAttachMessage(list.length ? '' : (result.message || '该公告没有可用附件'));
    } catch (error) {
      setAttachMessage(error instanceof Error ? error.message : '读取附件失败');
    } finally {
      if (mountedRef.current) setAttachLoading(false);
    }
  };

  /**
   * 打开内嵌登录窗口；用户关窗后自动重试抓取附件。
   * 登录态与隐藏渲染窗口共用同一 session，因此重试即可拿到附件。
   */
  const handleOpenLogin = async () => {
    if (!projectBridge) return;
    setLoginBusy(true);
    try {
      const result = await projectBridge.openLoginWindow({ projectId: attachProjectId });
      if (!result?.success) {
        showToast(result?.message || '打开登录窗口失败', 'error');
        return;
      }
      if (result.closed) {
        showToast('登录窗口已关闭，正在重试抓取附件…', 'info');
        await handleOpenAttachmentsById(attachProjectId);
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : '打开登录窗口失败', 'error');
    } finally {
      if (mountedRef.current) setLoginBusy(false);
    }
  };

  /** 按项目 id 重新抓取附件（登录后重试用）。 */
  const handleOpenAttachmentsById = async (projectId: string) => {
    if (!projectBridge) return;
    setAttachLoading(true);
    setAttachMessage('正在重新抓取…');
    try {
      const result = await projectBridge.listAttachments({ projectId });
      const list = result.attachments || [];
      setAttachments(list);
      setLoginRequired(Boolean(result.loginRequired) && list.length === 0);
      setAttachSelected(new Set(list.filter(isAttachmentSelectable).map(attachmentKey)));
      setAttachMessage(result.success ? (list.length ? '' : (result.message || '')) : (result.message || '读取附件失败'));
    } catch (error) {
      setAttachMessage(error instanceof Error ? error.message : '读取附件失败');
    } finally {
      if (mountedRef.current) setAttachLoading(false);
    }
  };

  /** 下载选中附件并导入。 */
  const handleDownloadAttachments = async () => {
    if (!projectBridge) return;
    // 兜底过滤：即使勾选状态残留，也绝不把 pending/failed/不可解析项交给下载链（避免逐个 409）
    const selected = attachments.filter((item) => isAttachmentSelectable(item) && attachSelected.has(attachmentKey(item)));
    if (!selected.length) {
      const hasUnavailable = attachments.some((item) => attachSelected.has(attachmentKey(item)));
      showToast(hasUnavailable ? '所选附件尚未归档完成或不可下载，请等待归档完成后再试' : '请先勾选要下载的附件', 'info');
      return;
    }
    setAttachBusy(true);
    setAttachMessage('正在下载…');
    try {
      const result = await projectBridge.downloadAttachments({ projectId: attachProjectId, attachments: selected });
      setAttachMessage(result.message || '');
      if (result.success) {
        showToast(result.message || '附件已导入', 'success');
        setAttachOpen(false);
        await loadProjects();
      } else {
        showToast(result.message || '下载失败', 'error');
      }
    } catch (error) {
      setAttachMessage(error instanceof Error ? error.message : '下载失败');
    } finally {
      if (mountedRef.current) setAttachBusy(false);
    }
  };

  /** 把命中的章节标记为失效，供「只重做失效章节」使用。 */
  const handleMarkStale = async () => {
    if (!projectBridge || !impactResult?.affectedOutline?.length) return;
    const nodes = impactResult.affectedOutline
      .filter((hit) => hit.nodeId)
      .map((hit) => ({ nodeId: hit.nodeId as string, title: hit.title }));
    if (!nodes.length) {
      showToast('没有可标记的节点', 'info');
      return;
    }
    setMarkingStale(true);
    try {
      const stale = await projectBridge.markStale({
        projectId: impactProjectId,
        nodes,
        reason: impactResult.summary || '招标文件变更',
      });
      setStaleNodes(stale || []);
      showToast(`已标记 ${nodes.length} 个章节为失效`, 'success');
      setImpactOpen(false);
      await loadProjects();
    } catch (error) {
      showToast(error instanceof Error ? error.message : '标记失效失败', 'error');
    } finally {
      if (mountedRef.current) setMarkingStale(false);
    }
  };

  /**
   * 只重生成失效章节：按节点逐个调用上游「按节点重生成」（startContentGeneration + targetItemId）。
   * 上游要求：已启用 AI 调整时不允许；正文任务运行中不允许。这里逐条串行，失败即停并提示。
   */
  const handleRegenerateStale = async (project: BidProject) => {
    const tasksBridge = window.yibiao?.tasks;
    if (!projectBridge || !tasksBridge) return;
    setRegeneratingFor(project.projectId);
    try {
      const stale = await projectBridge.staleNodes(project.projectId);
      if (!stale?.length) {
        showToast('没有失效章节', 'info');
        return;
      }
      /**
       * S7-03：上游在正文任务运行时拒绝单节重生成。
       * 之前循环里连续提交，第二次开始必然被拒（实际只重做第一节），却提示"整批失败"。
       * 这里改为：提交一节 → 等任务结束 → 再提交下一节；失败即停，并只清除已成功的标记。
       */
      const waitContentTaskDone = async (timeoutMs: number) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 3000));
          const fresh = await window.yibiao?.technicalPlan?.loadState().catch(() => null);
          const task = (fresh as { contentGenerationTask?: { status?: string; error?: string } } | null)?.contentGenerationTask;
          const status = String(task?.status || '');
          if (['success', 'error', 'canceled', 'paused', 'interrupted'].includes(status)) {
            return { status, error: String(task?.error || '') };
          }
        }
        return { status: 'timeout', error: '等待单节重生成结束超时' };
      };

      const doneNodeIds: string[] = [];
      let failure = '';
      for (let index = 0; index < stale.length; index += 1) {
        const node = stale[index];
        showToast(`重生成 ${index + 1}/${stale.length}：${node.title || node.nodeId}`, 'info');
        try {
          await tasksBridge.startContentGeneration({ regenerate: true, targetItemId: node.nodeId });
        } catch (error) {
          failure = `${node.title || node.nodeId}：${error instanceof Error ? error.message : String(error)}`;
          break;
        }
        const outcome = await waitContentTaskDone(10 * 60 * 1000);
        if (outcome.status !== 'success') {
          failure = `${node.title || node.nodeId}：${outcome.error || outcome.status}`;
          break;
        }
        doneNodeIds.push(node.nodeId);
        if (mountedRef.current) setStaleNodes((previous) => previous.filter((item) => item.nodeId !== node.nodeId));
      }
      // 只清除真正重做成功的标记；失败节点保留，便于重试且不会误导。
      if (doneNodeIds.length) {
        await projectBridge.clearStale({ projectId: project.projectId, nodeIds: doneNodeIds });
      }
      if (failure) {
        showToast(`重生成中断：${failure}（已完成 ${doneNodeIds.length}/${stale.length} 节）`, 'error');
      } else {
        showToast(`已完成 ${doneNodeIds.length} 个章节的重生成`, 'success');
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : '重生成失效章节失败', 'error');
    } finally {
      if (mountedRef.current) setRegeneratingFor('');
    }
  };
  const handleAnalyzeImpact = async (project: BidProject) => {
    if (!projectBridge) return;
    setAnalyzingFor(project.projectId);
    try {
      // 目录标题来自当前工作区（若该项目恰好是当前载入的项目才有意义）
      const state = await window.yibiao?.technicalPlan?.loadState().catch(() => null);
      const flat: Array<{ nodeId: string; title: string }> = [];
      const walk = (nodes: Array<Record<string, unknown>>) => {
        for (const node of nodes) {
          const title = typeof node.title === 'string' ? node.title.trim() : '';
          const nodeId = typeof node.id === 'string' ? node.id : '';
          if (title && nodeId) flat.push({ nodeId, title });
          const children = (node.children as Array<Record<string, unknown>> | undefined) || [];
          if (children.length) walk(children);
        }
      };
      walk((state?.outlineData?.outline as unknown as Array<Record<string, unknown>>) || []);
      const impact = await projectBridge.tenderImpact({
        projectId: project.projectId,
        outlineTitles: flat,
      });
      setImpactProjectId(project.projectId);
      setImpactResult(impact);
      setImpactOpen(true);
    } catch (error) {
      showToast(error instanceof Error ? error.message : '影响分析失败', 'error');
    } finally {
      if (mountedRef.current) setAnalyzingFor('');
    }
  };
  const handleUploadTender = async (project: BidProject) => {
    if (!projectBridge) {
      showToast('当前不在桌面客户端内运行，无法导入招标文件', 'error');
      return;
    }
    setUploadingFor(project.projectId);
    try {
      const outcome = await projectBridge.uploadTender({ projectId: project.projectId });
      if (!outcome.success) {
        if (!outcome.canceled) showToast(outcome.message || '导入招标文件失败', 'error');
        return;
      }
      showToast(outcome.message || '招标文件已导入', 'success');
      await loadProjects();
      // 记录导入的版本信息，供列表标签显示
      if (outcome.version) {
        setTenderVersions((prev) => ({ ...prev, [outcome.version!.versionId]: outcome.version!.fileName }));
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : '导入招标文件失败', 'error');
    } finally {
      if (mountedRef.current) setUploadingFor('');
    }
  };

  const tenderVersionLabel = (versionId: string) => tenderVersions[versionId] || '已上传';

  const statusView = describeStatus(status, bridgeMissing);
  const total = result?.total ?? 0;
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const items = result?.items ?? [];

  const handleOpenWorkbench = async () => {
    if (!bridge) return;
    const outcome = await bridge.openWorkbench();
    if (!outcome.success) showToast(outcome.message || '打开监测工作台失败', 'error');
  };

  return (
    <div className="bm-page">
      <header className="bm-header">
        <div>
          <p className="bm-kicker">商机监测</p>
          <h1>招标公告监测</h1>
          <p className="bm-subtitle">
            监测到的公告先人工核对价值，确认后再决定舍弃或下载招标文件。本页只做信息呈现与筛选，不抓取正文。
          </p>
        </div>
        <div className={`bm-engine bm-engine-${statusView.tone}`}>
          <span className="bm-engine-dot" aria-hidden="true" />
          <span className="bm-engine-text">{statusView.text}</span>
          <button type="button" className="text-button" onClick={() => setClausesOpen(true)}>
            条款库
          </button>
          <button type="button" className="text-button bm-subscription-trigger" onClick={() => setSubscriptionsOpen(true)}>
            监测订阅
            {unreadTotal ? <em className="bm-unread-badge">{unreadTotal > 99 ? '99+' : unreadTotal}</em> : null}
          </button>
          {(status?.status === 'error' || status?.status === 'stopped') && !starting && (
            <button type="button" className="text-button" onClick={() => void ensureStarted()}>
              重新启动
            </button>
          )}
          {starting && <span className="bm-engine-text">启动中…</span>}
          {ready && (
            <button type="button" className="text-button" onClick={() => void handleOpenWorkbench()}>
              监测工作台
            </button>
          )}
          {status?.logTail ? (
            <button type="button" className="text-button" onClick={() => setShowEngineDetail((prev) => !prev)}>
              {showEngineDetail ? '收起日志' : '查看日志'}
            </button>
          ) : null}
        </div>
      </header>

      {showEngineDetail && status?.logTail ? (
        <pre className="bm-engine-log">{status.logTail.slice(-4000)}</pre>
      ) : null}

      <section className="bm-filters">
        <label className="bm-field bm-field-grow">
          <span>关键词</span>
          <input
            type="search"
            value={query}
            placeholder="标题关键词，多个词用空格分隔"
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void loadNotices(0);
            }}
          />
        </label>
        <label className="bm-field">
          <span>公告类型</span>
          <select value={noticeType} onChange={(event) => setNoticeType(event.target.value)}>
            <option value="">全部类型</option>
            {(meta?.notice_types ?? []).map((type) => (
              <option key={type} value={type}>{type}</option>
            ))}
          </select>
        </label>
        <label className="bm-field">
          <span>发布时间</span>
          <select value={recentDays} onChange={(event) => setRecentDays(Number(event.target.value))}>
            {recentDayOptions.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
        </label>
        <button type="button" className="primary-action" onClick={() => void loadNotices(0)} disabled={!ready || loading}>
          {loading ? '查询中…' : '查询'}
        </button>
      </section>

      <section className="bm-result">
        <div className="bm-result-head">
          <strong>{`共 ${total} 条公告`}</strong>
          <span>{result ? `第 ${page + 1} / ${pageCount} 页` : '尚未查询'}</span>
        </div>

        {!ready ? (
          <div className="bm-empty">
            <strong>监测引擎尚未就绪</strong>
            <p>引擎启动后才能显示公告。首次启动需要几秒，请稍候或点击右上角重新启动。</p>
          </div>
        ) : items.length === 0 ? (
          <div className="bm-empty">
            <strong>{loading ? '正在读取…' : '没有匹配的公告'}</strong>
            <p>公告库为空时需要先在来源管理中配置并运行采集；本页不负责采集配置。</p>
          </div>
        ) : (
          <ul className="bm-list">
            {items.map((notice) => (
              <li key={notice.id} className="bm-item">
                <div className="bm-item-main">
                  <button type="button" className="bm-item-title" onClick={() => void handleOpenOriginal(notice)}>
                    {notice.title}
                  </button>
                  <div className="bm-item-meta">
                    <span className="bm-tag">{notice.notice_type}</span>
                    {notice.availability_label ? <span className="bm-tag bm-tag-warn">{notice.availability_label}</span> : null}
                    <span>{notice.source}</span>
                    {notice.region ? <span>{notice.region}</span> : null}
                    {notice.published_at ? <span>发布 {notice.published_at}</span> : null}
                    {notice.purchaser ? <span>{notice.purchaser}</span> : null}
                  </div>
                </div>
                <div className="bm-item-actions">
                  <button
                    type="button"
                    className="text-button"
                    disabled={creatingFor === notice.id}
                    onClick={() => void handleCreateProject(notice)}
                  >
                    {creatingFor === notice.id ? '建档中…' : '转为投标项目'}
                  </button>
                  <button type="button" className="text-button" onClick={() => void handleOpenOriginal(notice)}>
                    打开原文
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}

        {ready && total > PAGE_SIZE ? (
          <div className="bm-pager">
            <button type="button" className="text-button" disabled={page === 0 || loading} onClick={() => void loadNotices(page - 1)}>
              上一页
            </button>
            <span>{`${page + 1} / ${pageCount}`}</span>
            <button type="button" className="text-button" disabled={page + 1 >= pageCount || loading} onClick={() => void loadNotices(page + 1)}>
              下一页
            </button>
          </div>
        ) : null}
      </section>

      <section className="bm-result">
        <div className="bm-result-head">
          <strong>{`投标项目 ${projects?.total ?? 0} 个`}</strong>
          <span>从公告建档后会出现在这里，按阶段推进</span>
          <div className="bm-result-head-actions">
            <button type="button" className="secondary-action" onClick={() => refreshMonitor()} disabled={loading}>
              刷新
            </button>
            <select
              aria-label="自动刷新间隔"
              value={autoRefreshSeconds}
              onChange={(event) => {
                const next = Number(event.target.value) === 30 || Number(event.target.value) === 60 ? Number(event.target.value) : 0;
                setAutoRefreshSeconds(next);
                try { localStorage.setItem('yibiao:monitor-auto-refresh', String(next)); } catch { /* ignore */ }
              }}
            >
              <option value={0}>不自动刷新</option>
              <option value={30}>每 30 秒</option>
              <option value={60}>每 60 秒</option>
            </select>
            <button
              type="button"
              className="secondary-action"
              disabled={batchExportBusy === 'exporting' || batchExportSelected.size === 0}
              onClick={() => void handleBatchExport()}
              title="勾选项目后选择输出目录，逐个静默导出并登记产物"
            >
              {batchExportBusy === 'exporting' ? '批量导出中…' : `批量导出所选（${batchExportSelected.size}）`}
            </button>
            {batchExportSelected.size ? (
              <button type="button" className="text-button" onClick={() => setBatchExportSelected(new Set())}>
                清空选择
              </button>
            ) : null}
          </div>
        </div>
        {batchExportMessage ? (
          <pre className="bm-batch-export-message">{batchExportMessage}</pre>
        ) : null}
        {!projectBridge ? (
          <div className="bm-empty">
            <strong>当前不在桌面客户端内运行</strong>
            <p>项目主档由客户端本地数据库保存。</p>
          </div>
        ) : (projects?.items.length ?? 0) === 0 ? (
          <div className="bm-empty">
            <strong>还没有投标项目</strong>
            <p>在上面的公告列表点「转为投标项目」，即把该公告登记为主档条目。</p>
          </div>
        ) : (
          <ul className="bm-list">
            {(projects?.items ?? []).map((project) => (
              <li key={project.projectId} className="bm-item">
                <input
                  type="checkbox"
                  className="bm-item-select"
                  aria-label={`选择项目 ${project.title}`}
                  checked={batchExportSelected.has(project.projectId)}
                  onChange={(event) => {
                    setBatchExportSelected((previous) => {
                      const next = new Set(previous);
                      if (event.target.checked) next.add(project.projectId);
                      else next.delete(project.projectId);
                      return next;
                    });
                  }}
                />
                <div className="bm-item-main">
                  <span className="bm-item-title bm-item-title-static">{project.title}</span>
                  <div className="bm-item-meta">
                    <span className="bm-tag bm-tag-stage">{project.stageLabel}</span>
                    {project.noticeType ? <span className="bm-tag">{project.noticeType}</span> : null}
                    {project.region ? <span>{project.region}</span> : null}
                    {project.publishedAt ? <span>发布 {project.publishedAt}</span> : null}
                    <span>{`建档 ${project.createdAt.slice(0, 10)}`}</span>
                    {project.tenderVersionId ? (
                      <span className="bm-tag bm-tag-tender">
                        {`招标文件 ${tenderVersionLabel(project.tenderVersionId)}`}
                      </span>
                    ) : null}
                    {staleCounts[project.projectId] ? (
                      <span className="bm-tag bm-tag-stale">{`${staleCounts[project.projectId]} 章待重做`}</span>
                    ) : null}
                  </div>
                </div>
                <div className="bm-item-actions">
                  <button
                    type="button"
                    className="text-button bm-pipeline-trigger"
                    onClick={() => { setPipelineProject(project); setPipelineOpen(true); }}
                  >
                    一键生成标书
                  </button>
                  {versionCounts[project.projectId] > 1 ? (
                    <button
                      type="button"
                      className="text-button"
                      onClick={() => { setVersionsProject(project); setVersionsOpen(true); }}
                    >
                      {`版本(${versionCounts[project.projectId]})`}
                    </button>
                  ) : null}
                  {artifactCounts[project.projectId] ? (
                    <button type="button" className="text-button" onClick={() => void handleOpenArtifacts(project)}>
                      {`产物(${artifactCounts[project.projectId]})`}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className="text-button"
                    disabled={uploadingFor === project.projectId}
                    onClick={() => void handleUploadTender(project)}
                  >
                    {uploadingFor === project.projectId ? '导入中…' : '上传招标文件'}
                  </button>
                  <button
                    type="button"
                    className="text-button"
                    onClick={() => void handleOpenAttachments(project)}
                  >
                    抓取附件
                  </button>
                  {project.tenderVersionId ? (
                    <button
                      type="button"
                      className="text-button"
                      disabled={analyzingFor === project.projectId}
                      onClick={() => void handleAnalyzeImpact(project)}
                    >
                      {analyzingFor === project.projectId ? '分析中…' : '影响分析'}
                    </button>
                  ) : null}
                  {staleCounts[project.projectId] ? (
                    <button
                      type="button"
                      className="text-button"
                      disabled={regeneratingFor === project.projectId}
                      onClick={() => void handleRegenerateStale(project)}
                    >
                      {regeneratingFor === project.projectId ? '提交中…' : '重生成失效章节'}
                    </button>
                  ) : null}
                  {/* P0：阶段不再用下拉框任意修改，只渲染当前阶段允许的动作 */}
                  {(actionsByProject[project.projectId] || []).map((item) => (
                    <button
                      key={item.action}
                      type="button"
                      className={item.action === 'approve' ? 'text-button bm-pipeline-trigger' : 'text-button'}
                      disabled={item.blocked || transitionFor === project.projectId}
                      title={item.blocked ? item.blockedReason : ''}
                      onClick={() => void handleTransition(project, item)}
                    >
                      {transitionFor === project.projectId ? '提交中…' : item.label}
                    </button>
                  ))}
                  <select
                    className="bm-stage-select"
                    value={project.feeStatus || 'unknown'}
                    onChange={(event) => void handleFeeChange(project, event.target.value as BidProjectFeeStatus)}
                    title="缴费状态：未确认时不能上传招标文件"
                  >
                    <option value="unknown">缴费待确认</option>
                    <option value="not_required">无需缴费</option>
                    <option value="unpaid">待缴费</option>
                    <option value="paid">已缴费</option>
                  </select>
                  <button
                    type="button"
                    className="text-button"
                    disabled={!project.url}
                    onClick={() => void bridge?.openOriginal(project.url).then((outcome) => {
                      if (!outcome.success) showToast(outcome.message || '打开原文失败', 'error');
                    })}
                  >
                    打开原文
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <AppDialog
        open={impactOpen}
        onOpenChange={setImpactOpen}
        title="招标文件变更影响分析"
        description={impactResult?.ready
          ? (impactResult.summary || '')
          : (impactResult?.message || '')}
        actions={<button type="button" className="primary-action" onClick={() => setImpactOpen(false)}>关闭</button>}
      >
        {impactResult?.ready ? (
          <div className="bm-impact">
            <div className="bm-impact-versions">
              <div>
                <span>上一版</span>
                <strong>{impactResult.previous?.fileName || '未命名'}</strong>
                <em>{impactResult.previous?.createdAt?.slice(0, 16).replace('T', ' ')}</em>
              </div>
              <div>
                <span>当前版</span>
                <strong>{impactResult.latest?.fileName || '未命名'}</strong>
                <em>{impactResult.latest?.createdAt?.slice(0, 16).replace('T', ' ')}</em>
              </div>
            </div>

            {impactResult.identical ? (
              <p className="bm-impact-ok">两版招标正文内容一致，通常无需重做。</p>
            ) : (
              <>
                <div className="bm-impact-counts">
                  <span className="bm-tag bm-tag-warn">{`新增 ${impactResult.addedCount} 行`}</span>
                  <span className="bm-tag bm-tag-warn">{`删除 ${impactResult.removedCount} 行`}</span>
                </div>

                {(impactResult.risks?.length ?? 0) > 0 ? (
                  <div className="bm-impact-block">
                    <strong>变更涉及的条款类别</strong>
                    <ul className="bm-impact-list">
                      {impactResult.risks!.map((risk) => (
                        <li key={risk.id}>
                          <span className="bm-tag bm-tag-stage">{`${risk.label} × ${risk.count}`}</span>
                          {risk.samples[0] ? <em>{risk.samples[0].slice(0, 60)}</em> : null}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}

                {(impactResult.affectedOutline?.length ?? 0) > 0 ? (
                  <div className="bm-impact-block">
                    <strong>建议复核的章节</strong>
                    <ul className="bm-impact-list">
                      {impactResult.affectedOutline!.map((hit) => (
                        <li key={hit.title}>
                          <span>{hit.title}</span>
                          <em>{`命中 ${hit.hitCount} 行变更`}</em>
                        </li>
                      ))}
                    </ul>
                    <button
                      type="button"
                      className="primary-action"
                      disabled={markingStale || impactResult.affectedOutline!.every((hit) => !hit.nodeId)}
                      onClick={() => void handleMarkStale()}
                    >
                      {markingStale ? '标记中…' : '标记这些章节为失效'}
                    </button>
                    {impactResult.affectedOutline!.every((hit) => !hit.nodeId) ? (
                      <p className="bm-impact-hint">
                        当前工作区没有载入这个项目，无法自动对应目录节点；请先切换到该项目再分析。
                      </p>
                    ) : null}
                  </div>
                ) : (
                  <p className="bm-impact-hint">未在变更行中匹配到当前目录的章节标题；若变更涉及资格或评分条款，仍建议重新解析招标文件。</p>
                )}

                <p className="bm-impact-advice">{impactResult.advice}</p>
              </>
            )}
          </div>
        ) : null}
      </AppDialog>
      <AppDialog
        open={artifactOpen}
        onOpenChange={setArtifactOpen}
        title="导出产物"
        description={artifactProject
          ? `${artifactProject.title}｜产物绑定项目、工作区与招标文件版本，可追溯`
          : ''}
        actions={<button type="button" className="primary-action" onClick={() => setArtifactOpen(false)}>关闭</button>}
      >
        <div className="bm-artifacts">
          {artifacts.length ? (
            groupArtifacts(artifacts).map((group) => (
              <div key={group.versionId || 'unbound'} className="bm-artifact-group">
                <div className="bm-artifact-group-head">
                  <strong>{group.label}</strong>
                  <span>{`${group.items.length} 份产物`}</span>
                </div>
                <ul className="bm-artifact-list">
                  {group.items.map((item) => (
                <li key={item.artifactId}>
                  <div className="bm-artifact-main">
                    <strong>{item.filePath.split(/[\\/]/).pop()}</strong>
                    <span className="bm-artifact-meta">
                      {`${item.createdAt.slice(0, 16).replace('T', ' ')} · ${(item.fileBytes / 1024).toFixed(0)} KB`}
                      {item.fileHash ? ` · sha256 ${item.fileHash.slice(0, 10)}…` : ' · 未校验哈希'}
                      {item.tenderVersionId ? ' · 已绑招标文件版本' : ''}
                    </span>
                    <span className="bm-artifact-path">{item.filePath}</span>
                  </div>
                  <button
                    type="button"
                    className="text-button"
                    disabled={!item.filePath}
                    onClick={() => void window.yibiao?.export?.openFile(item.filePath)
                      .catch((error) => showToast(error instanceof Error ? error.message : '打开失败', 'error'))}
                  >
                    打开
                  </button>
                    </li>
                  ))}
                </ul>
              </div>
            ))
          ) : (
            <p className="bm-impact-hint">该项目还没有导出记录。导出成功后会自动登记产物与哈希。</p>
          )}
        </div>
      </AppDialog>

      <ClauseLibraryDialog open={clausesOpen} onOpenChange={setClausesOpen} />

      <TenderVersionsDialog
        open={versionsOpen}
        project={versionsProject}
        onOpenChange={setVersionsOpen}
        onMarked={() => void loadProjects()}
      />

      <SubscriptionPanel
        open={subscriptionsOpen}
        onOpenChange={setSubscriptionsOpen}
        onProjectsChanged={() => void loadProjects()}
      />

      <ProjectPipelineDialog
        open={pipelineOpen}
        project={pipelineProject}
        onOpenChange={setPipelineOpen}
        onOpenAttachments={() => {
          if (pipelineProject) {
            setPipelineOpen(false);
            void handleOpenAttachments(pipelineProject);
          }
        }}
        onUploadTender={() => {
          if (pipelineProject) {
            setPipelineOpen(false);
            void handleUploadTender(pipelineProject);
          }
        }}
        onOpenAdvanced={() => {
          setPipelineOpen(false);
          onNavigate?.('technical-plan');
        }}
      />

      <AppDialog
        open={attachOpen}
        onOpenChange={setAttachOpen}
        title="抓取公告附件"
        description="从监测引擎读取该公告已解析的附件清单，可直链下载的会自动下载并接入解析；需要登录或缴费才能下载的会标注原因。"
        actions={
          <>
            <button type="button" className="secondary-action" onClick={() => setAttachOpen(false)}>取消</button>
            <button
              type="button"
              className="primary-action"
              disabled={attachBusy || attachLoading || attachSelected.size === 0}
              onClick={() => void handleDownloadAttachments()}
            >
              {attachBusy ? '下载中…' : `下载并导入（${attachSelected.size}）`}
            </button>
          </>
        }
      >
        <div className="bm-attach">
          {attachLoading ? <p className="bm-impact-hint">正在读取附件清单…</p> : null}
          {loginRequired ? (
            <div className="bm-login-guide">
              <strong>该公告的附件需要登录后才能下载</strong>
              <p>
                页面上的下载入口点开后会要求登录（已检测到登录门槛）。在下面打开登录窗口完成登录后，
                关掉窗口会自动重试抓取——登录状态与抓取共用同一会话，不需要再上传一次。
              </p>
              <button type="button" className="primary-action" disabled={loginBusy} onClick={() => void handleOpenLogin()}>
                {loginBusy ? '登录窗口中…' : '打开登录窗口'}
              </button>
            </div>
          ) : null}
          {attachMessage ? <p className="bm-impact-hint">{attachMessage}</p> : null}
          {attachments.length ? (
            <ul className="bm-attach-list">
              {attachments.map((item) => {
                const key = attachmentKey(item);
                const selectable = isAttachmentSelectable(item);
                // 引擎原始状态（done/pending/failed/running…）与失败原因如实展示，便于判断何时重试
                const rawStatus = item.id && item.status ? `引擎状态：${item.status}` : '';
                const engineError = item.engineError || '';
                const reason = attachmentReason(item);
                return (
                  <li key={key} className={selectable ? '' : 'is-skip'}>
                    <label>
                      <input
                        type="checkbox"
                        checked={selectable && attachSelected.has(key)}
                        disabled={!selectable}
                        onChange={() => {
                          if (!selectable) return;
                          setAttachSelected((prev) => {
                            const next = new Set(prev);
                            if (next.has(key)) next.delete(key);
                            else next.add(key);
                            return next;
                          });
                        }}
                      />
                      <span className="bm-attach-name">{item.name}</span>
                    </label>
                    <span className={`bm-tag ${selectable ? 'bm-tag-stage' : item.kind === 'pending' ? 'bm-tag-warn' : 'bm-tag-stale'}`}>
                      {attachmentLabel(item)}
                    </span>
                    {rawStatus ? <span className="bm-tag">{rawStatus}</span> : null}
                    {reason ? <em>{reason}</em> : null}
                    {engineError && engineError !== reason && !reason.includes(engineError) ? (
                      <em>{`引擎错误：${engineError}`}</em>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      </AppDialog>
      {/* H-6：舍弃原因等必填输入的应用内弹窗 */}
      {promptDialog.dialog}
    </div>
  );
}

export default BidMonitorPage;
