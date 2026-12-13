# Phase 4 · 既有业务逻辑可用性（监测工作台嵌入）

> 背景：用户指示「先按两套源码原有的采集、分析、编辑等既有逻辑进行」，暂缓新增功能（招标文件上传）。
> 本文记录第一项：**把监测引擎自带的整套业务界面接进统一壳**，而不是重写。

---

## 1. 问题

Phase 1 的「商机监测」页只做了**只读列表**（搜索/筛选/打开原文）。而监测引擎（BidMonitor-AI）原有的大量业务逻辑——
采集运行与停止、来源管理与导入、订阅、收藏、线索跟进、数据与成员、智能预警、审计——**在统一壳里完全无法触达**。

两条路：

| 方案 | 代价 | 风险 |
| --- | --- | --- |
| 在 React 里重写这些界面 | 大（60+ 路由、多角色、预警多渠道配置） | 高（行为漂移、与上游重复建设） |
| **打开引擎自带的原版工作台界面** ← 采用 | 小 | 低（100% 复用既有逻辑） |

## 2. 关键障碍：引擎必须登录

引擎的 `/api/*`（除 health/login）都要求会话（`docs/INTEGRATION_PLAN.md` §3.2 已记录）。而 sidecar 用的账号
`antsclouds-engine` 的密码是**机器随机生成并经 safeStorage 加密**的，人工不可能输入。

解决：**Main 侧注入会话 Cookie**。

```
sidecar.getSession() → { port, cookie }        # Main 内部方法，不经 preload 暴露给 Renderer
  ↓
BrowserWindow 的 session.cookies.set({
  url: http://127.0.0.1:<port>, name: 'bidmonitor_session',
  value: cookie, path: '/', httpOnly: true, sameSite: 'strict' })
  ↓
win.loadURL('http://127.0.0.1:<port>/')        # 直接进工作台，不经过登录页
```

## 3. 实现

| 文件 | 变更 |
| --- | --- |
| `electron/services/bidMonitorSidecar.cjs` | 新增 `getSession()`（内部方法，先确保引擎就绪；返回端口与 Cookie，不含密码） |
| `electron/ipc/bidMonitorIpc.cjs` | 新增通道 `bidmonitor:open-workbench`：单例窗口、注入 Cookie、加载首页、失败回滚 |
| `electron/preload.cjs` | `window.yibiao.bidmonitor.openWorkbench()` |
| `src/shared/types/ipc.ts` | 补 `openWorkbench` 类型 |
| `BidMonitorPage.tsx` | 引擎状态条新增「监测工作台」按钮（仅在引擎 running 时出现） |

**窗口隔离**：工作台窗口**不加载主界面 preload**（`contextIsolation: true / nodeIntegration: false / sandbox: true`），
避免两套 bridge 冲突；它是上游原样的自力页面。

## 4. 验证（真实应用 + CDP，实测输出）

```
engine bar: 监测引擎运行中 · 版本 2.3.1
workbench button present: true
workbench target: http://127.0.0.1:1608/
title: BidMonitor · 招标与销售线索工作台
body head: B · BidMonitor 招标与销售线索 团 我的团队工作台 团队版 工作空间 ⌘ 标讯搜索 0
           ◉ 我的订阅 ☆ 我的收藏 ▤ 线索跟进 0 ⚙ 数据与成员 … antsclouds-engine 账号 退出
           服务已运行 0 小时 0 分 10 秒
is login page? false
has collection UI? true          （页面含「采集/来源/订阅/预警」）
api/meta status from page: 200   （会话注入生效）
```

即：点一次按钮，引擎原有的采集、来源、订阅、收藏、线索、数据与成员、预警全部可用。

## 5. 已知边界（如实记录）

1. **工作台以 `antsclouds-engine` 身份运行**：这是 sidecar 的机器账号（引擎管理员）。后续可支持「把该账号改成用户自定密码」或「另建人工账号并注入其会话」，但这属于产品决策，不在本阶段。
2. **两套界面并存**：壳内「商机监测」是统一风格的轻视图，工作台是上游原版界面。长期应由轻视图逐步覆盖高频操作，工作台退化为「高级设置」入口。
3. **引擎停掉后工作台页面会失效**：属预期（同进程）。关闭应用时 sidecar 会终止引擎。

## 6. 下一步（既有逻辑可用性清单）

- [ ] 打包态验证 OpenBidKit 既有链路：招标文件解析 → 目录/正文编辑 → 检查 → **Word 导出**（需验证随包的 `openxmlhelper.exe`）。
- [ ] 监测侧真实采集一次（来源启用 → 运行采集 → 公告入库 → 订阅/预警触发），确认采集链路在集成环境未被破坏。
- [ ] 模型配置（客户自带 Key）在壳内的既有配置页可用性与连通性测试。
