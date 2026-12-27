// 【整合差异】打赏服务停用：不再配置或访问任何上游 wiki / 打赏 / 支付接口，
// 也不创建本地累计定时器或读写打赏状态文件。
// 保留 no-op 服务与接口形状，确保现有调用方（IPC、生命周期清理）不报错。
function createDonationService({ app, onPrompt, onPaid }) {
  void app;
  void onPrompt;
  void onPaid;
  return {
    getConfig: async () => { throw new Error('打赏功能已停用'); },
    createTip: async () => { throw new Error('打赏功能已停用'); },
    getOrderStatus: async () => { throw new Error('打赏功能已停用'); },
    finalizeOrderStatus: async () => { throw new Error('打赏功能已停用'); },
    recordWordExport: () => null,
    showPrompt: () => undefined,
    close: () => undefined,
  };
}

module.exports = {
  createDonationService,
};
