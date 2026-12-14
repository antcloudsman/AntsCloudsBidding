/**
 * 项目 ↔ 标书工作区 的强绑定。
 *
 * 背景（P0 的核心问题）：上游把投标工作区做成单例，同一时间只有一个项目能"在工作区里"。
 * 而产品里有 bid_project（用户选中的项目）与 workspace-slot（工作区快照）两个概念，
 * 若不强制绑定，会出现"A 项目点生成、实际改的是 B 的工作区"这类串项目事故。
 *
 * 本服务提供唯一入口 ensureLoaded(projectId)：
 *   1. 项目有槽位 → 加载该槽位；没有 → 创建并绑定；
 *   2. 当前是别的项目 → 先保存旧槽位，再加载目标槽位；
 *   3. 有后台任务在跑 → 直接拒绝切换（不允许中途换项目）。
 *
 * 约定：任何"进入 AI 生成流程"的入口都必须先调 ensureLoaded 并校验返回值，
 * 不允许直接操作 technicalPlan（那是未绑定归属的工作区）。
 */

const SLOT_PREFIX = 'proj-';

function slotIdForProject(projectId) {
  // 槽位标识只允许 ASCII：用项目 id 去掉连字符的前 24 位，稳定且可读
  const compact = String(projectId || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 24);
  if (!compact) throw new Error('项目标识无效，无法建立工作区');
  return `${SLOT_PREFIX}${compact}`;
}

function createProjectWorkspaceService({ bidProjectStore, workspaceSlotStore, getTaskService, resetWorkspace }) {
  /** 建立/加载项目对应的工作区。返回 { slotId, projectId, switched, created, saved } */
  function ensureLoaded(projectId) {
    const id = String(projectId || '').trim();
    if (!id) throw new Error('缺少项目标识');
    const project = bidProjectStore.get(id);
    if (!project) throw new Error('项目不存在');

    // 有后台任务在跑时不允许切换工作区，否则会覆盖正在写入的数据。
    // taskService 在 index.cjs 中晚于本服务创建，故用 getter 惰性取（避免 TDZ）。
    const taskService = getTaskService?.();
    if (typeof taskService?.assertDocumentMutationIdle === 'function') {
      taskService.assertDocumentMutationIdle();
    }

    const slotId = project.workspaceSlotId || slotIdForProject(id);
    const current = workspaceSlotStore.getCurrent();
    if (current?.slotId === slotId) {
      // 已在该项目的工作区：绑定缺失就补上（老项目首次进入）
      if (project.workspaceSlotId !== slotId) {
        bidProjectStore.setWorkspaceSlot(id, slotId);
      }
      return { slotId, projectId: id, switched: false, created: false, saved: false };
    }

    // 先保存当前项目的进度，避免切换丢失
    let saved = false;
    if (current?.slotId) {
      try {
        const owner = current.projectId ? bidProjectStore.get(current.projectId) : null;
        workspaceSlotStore.save(current.slotId, {
          name: owner?.title || current.slotId,
          note: '切换项目前自动保存',
        });
        saved = true;
      } catch (error) {
        // 自动保存失败要阻断切换：宁可不让切，也不能丢数据。
        const failure = new Error(`保存当前项目工作区失败，已取消切换：${error?.message || error}`);
        failure.code = 'SAVE_FAILED';
        throw failure;
      }
    }

    const created = !workspaceSlotStore.exists(slotId);
    if (created) {
      // 关键：新建槽位时必须先清空单例工作区。
      // 否则上游 technical_plan_* 里残留的上一个项目的招标文件/目录/正文会被新项目继承
      // ——这正是 P0 要防的串项目事故。
      resetWorkspace?.();
    } else {
      workspaceSlotStore.load(slotId);
    }
    workspaceSlotStore.setCurrent(slotId, id);
    bidProjectStore.setWorkspaceSlot(id, slotId);
    return { slotId, projectId: id, switched: true, created, saved };
  }

  /**
   * 校验"当前工作区确实属于这个项目"，供生成/导出等动作执行前复核。
   * 与 ensureLoaded 分开：这里不切换，只判定，避免动作中途悄悄换项目。
   */
  function assertBound(projectId) {
    const id = String(projectId || '').trim();
    const project = bidProjectStore.get(id);
    if (!project) throw new Error('项目不存在');
    const current = workspaceSlotStore.getCurrent();
    if (!project.workspaceSlotId) {
      const error = new Error('该项目尚未建立工作区，请先进入生成流程');
      error.code = 'WORKSPACE_UNBOUND';
      throw error;
    }
    if (!current || current.slotId !== project.workspaceSlotId) {
      const error = new Error('当前工作区不属于该项目，请重新进入该项目的生成流程');
      error.code = 'WORKSPACE_MISMATCH';
      throw error;
    }
    return { slotId: project.workspaceSlotId, projectId: id };
  }

  /** 只读查询：UI 用来显示"当前工作区是哪个项目"。 */
  function describe() {
    const current = workspaceSlotStore.getCurrent();
    if (!current?.slotId) return { bound: false };
    const project = current.projectId ? bidProjectStore.get(current.projectId) : null;
    return {
      bound: true,
      slotId: current.slotId,
      projectId: current.projectId,
      projectTitle: project?.title || '',
      at: current.at,
    };
  }

  return { ensureLoaded, assertBound, describe };
}

module.exports = { createProjectWorkspaceService, slotIdForProject };
