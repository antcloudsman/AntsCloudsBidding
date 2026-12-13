const { ipcMain } = require('electron');

/**
 * 投标项目存档槽位通道。
 * 保存/恢复都会整体替换工作区，因此复用 taskService 的「文档变更空闲」守卫，
 * 避免在解析/生成任务进行中被覆盖。
 */
function registerWorkspaceSlotIpc({ workspaceSlotStore, taskService }) {
  const assertIdle = () => {
    if (typeof taskService?.assertDocumentMutationIdle === 'function') {
      taskService.assertDocumentMutationIdle();
    }
  };

  ipcMain.handle('workspace-slot:list', () => workspaceSlotStore.list());

  ipcMain.handle('workspace-slot:save', (_event, payload = {}) => {
    assertIdle();
    return workspaceSlotStore.save(payload.slotId || payload.slot_id, {
      name: payload.name,
      note: payload.note,
    });
  });

  ipcMain.handle('workspace-slot:load', (_event, slotId) => {
    assertIdle();
    return workspaceSlotStore.load(slotId);
  });

  ipcMain.handle('workspace-slot:remove', (_event, slotId) => workspaceSlotStore.remove(slotId));
}

module.exports = { registerWorkspaceSlotIpc };
