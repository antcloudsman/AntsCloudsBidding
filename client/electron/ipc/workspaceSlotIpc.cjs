const { ipcMain } = require('electron');

/**
 * 投标项目存档槽位通道。
 *
 * 安全约束（2026-12-15 复审修复）：
 * - 保存/恢复都会整体替换工作区，因此用**专用**切换守卫（覆盖解析/目录/正文/查重/暗标/废标），
 *   而不是宽松的 assertDocumentMutationIdle；
 * - 恢复存档前自动保存当前工作区，并**清除项目绑定**（current.projectId 置空），
 *   否则系统会误以为"当前工作区仍属于该项目"，下一次 ensureLoaded 会跳过恢复、切项目时还会把存档写进项目槽位；
 * - 属于某个投标项目的槽位（bid_project.workspace_slot_id）不允许在这里恢复或删除，
 *   必须走项目流程（ensureLoaded），避免绕过绑定校验造成串项目。
 */
function registerWorkspaceSlotIpc({ workspaceSlotStore, taskService, bidProjectStore }) {
  const assertIdle = () => {
    const taskServiceRef = taskService;
    const guard = taskServiceRef?.assertWorkspaceSwitchIdle || taskServiceRef?.assertDocumentMutationIdle;
    if (typeof guard === 'function') guard.call(taskServiceRef);
  };

  /** 槽位 -> 占用它的投标项目（用于阻止绕过项目流程的操作）。 */
  function findBoundProject(slotId) {
    if (!bidProjectStore?.listBoundSlots) return null;
    const id = String(slotId || '').trim();
    if (!id) return null;
    return bidProjectStore.listBoundSlots().find((item) => item.slotId === id) || null;
  }

  ipcMain.handle('workspace-slot:list', () => {
    const result = workspaceSlotStore.list();
    const bound = bidProjectStore?.listBoundSlots?.() || [];
    const boundById = new Map(bound.map((item) => [item.slotId, item]));
    const current = workspaceSlotStore.getCurrent?.();
    return {
      ...result,
      slots: (result?.slots || []).map((slot) => ({
        ...slot,
        isCurrent: Boolean(current?.slotId && current.slotId === slot.slotId),
        boundProjectId: boundById.get(slot.slotId)?.projectId || '',
        boundProjectTitle: boundById.get(slot.slotId)?.projectTitle || '',
      })),
    };
  });

  ipcMain.handle('workspace-slot:save', (_event, payload = {}) => {
    assertIdle();
    const slotId = String(payload.slotId || payload.slot_id || '').trim();
    // 不允许把存档写进"项目正在使用"的槽位（那会覆盖项目数据）
    const bound = slotId ? findBoundProject(slotId) : null;
    if (bound) {
      throw new Error(`槽位 ${slotId} 正被项目「${bound.projectTitle || bound.projectId}」使用，请用新的槽位标识保存`);
    }
    return workspaceSlotStore.save(slotId, {
      name: payload.name,
      note: payload.note,
    });
  });

  ipcMain.handle('workspace-slot:load', (_event, slotId) => {
    assertIdle();
    const id = String(slotId || '').trim();
    if (!id) throw new Error('缺少槽位标识');

    // 项目槽位必须走项目流程，否则会绕过绑定校验（N-3）
    const bound = findBoundProject(id);
    if (bound) {
      throw new Error(
        `该存档属于项目「${bound.projectTitle || bound.projectId}」，请到商机监测的项目里用「一键生成标书」进入，不要直接恢复`,
      );
    }

    // 先保存当前工作区，避免"载入存档"覆盖掉未保存的进度
    const current = workspaceSlotStore.getCurrent?.();
    let savedCurrent = false;
    if (current?.slotId && current.slotId !== id) {
      workspaceSlotStore.save(current.slotId, {
        name: current.projectId ? `切换存档前自动保存` : undefined,
        note: '载入其他存档前自动保存',
      });
      savedCurrent = true;
    }

    const result = workspaceSlotStore.load(id);
    // 关键：清除项目绑定——当前工作区已不再属于那个项目
    workspaceSlotStore.setCurrent(id, '');
    return { ...result, savedCurrent, projectBindingCleared: true };
  });

  ipcMain.handle('workspace-slot:remove', (_event, slotId) => {
    const id = String(slotId || '').trim();
    if (!id) throw new Error('缺少槽位标识');
    const bound = findBoundProject(id);
    if (bound) {
      throw new Error(
        `该存档属于项目「${bound.projectTitle || bound.projectId}」，不能在这里删除；请先删除项目`,
      );
    }
    const current = workspaceSlotStore.getCurrent?.();
    if (current?.slotId === id) {
      throw new Error('该存档是当前正在使用的工作区，不能删除');
    }
    return workspaceSlotStore.remove(id);
  });
}

module.exports = { registerWorkspaceSlotIpc };
