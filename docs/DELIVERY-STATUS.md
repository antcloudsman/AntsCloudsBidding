# 最终交付状态表（收尾全量回归 + 审查项闭环核对）

> **历史文档声明（2026-12-27）**：本文件记录的是 **2026-12-15 / 提交 `e6c57c4`** 的交付快照与当时本机回归证据，**仅作历史存档，不代表当前 HEAD 的验证结论、代码状态或发布状态**。当前状态请以 [PROD-READINESS-FIXES-2026-12-26.md](PROD-READINESS-FIXES-2026-12-26.md)（v0.1.3 发布核验、P2 收尾与 Windows 实机验收）和 [PRE-RELEASE-AUDIT-2026-12-26.md](PRE-RELEASE-AUDIT-2026-12-26.md) 为准；当前最新正式 Release 为 v0.1.3（v0.1.0/v0.1.1 已撤回，v0.1.2 为前一版）。

| 项 | 值 |
|---|---|
| 日期 | 2026-12-15 |
| 提交 | `e6c57c4`（工作区干净） |
| 被测产物 | `client/release/win-unpacked/蚁创云智慧标书系统.exe`（23:12:24 重新打包）、安装包 `AntsClouds-0.1.0-win-x64.exe`（237.9 MB, 23:13:17） |
| 运行环境 | Windows x64，Electron 41.10.2 / Chrome 146，CDP 驱动打包产物 |
| 结论 | **审查项 24/24 闭环；行为验证 24+12+10 全通过；测试数据已清理** |

---

## 一、验证总览

| 套件 | 内容 | 结果 |
|---|---|---|
| 闭环静态核对 `verify-closure.cjs` | 逐条验证 24 个审查项的修复仍在源码中 | **24 / 24** |
| 端到端回归 `qa-suite.mjs` | 打包产物 24 例（应用/引擎/项目/门禁/版本/隔离/同步/条款/查重/订阅/UI） | **24 / 24** |
| 修复行为验证 `verify-fixes.cjs` | 内存 SQLite 12 例（H-1/H-2/N-2/M-1/M-2/M-4/M-5/M-8/N-4/N-5 等） | **12 / 12** |
| 低风险验证 `verify-low.cjs` | 内存 SQLite 10 例（L-1/3/4/5/6/7、N-7/8/9、M-8 策略） | **10 / 10** |

---

## 二、审查项闭环表

### 高危（原 3 + 复审新增 3）

| 编号 | 问题 | 修复 | 闭环证据 |
|---|---|---|---|
| H-1 | `setStage` 直通后门 | 移除 IPC/preload/类型暴露 | 闭环核对 + 产物 `setStage===undefined` |
| H-2 | 检查结果不随版本失效 | `bid_check_run.tender_version_id` + 门禁按当前版本 + UI 提示 | `v1 通过 → 换版 false → 重跑 true` |
| H-3 | 切工作区保护不足 | 专用 `assertWorkspaceSwitchIdle`（4 组任务）+ 同项目快速返回 | 闭环核对 + 回归 ISO-01/02 |
| N-1 | 槽位 ID 路径穿越 | 拒绝 `.`/`..` + 根目录包含断言 | `remove('..')` 抛错、userData 完好 |
| N-2 | 门禁被历史问题永久阻塞 | 只取当前版本每类最新 run 的问题 | `修复后重跑 → gate.ok=true`；`pendingMedium 1→1` |
| N-3 | 存档载入绕过绑定 | 恢复前保存、恢复后清绑定、项目槽位禁操作 | 闭环核对 + 存档页置灰 |

### 中危（12）

| 编号 | 问题 | 修复 | 闭环证据 |
|---|---|---|---|
| M-1 | 槽位快照漏任务表 | 加入 `technical_plan_tasks` + 缺表跳过 | 任务行保存→清空→恢复成功 |
| M-2 | 删除项目留孤儿 | 事务级联 6 表 + 快照目录 | 删除后全部子表 0、目录不存在 |
| M-3 | 同步归属竞态 | 任务首见锁定 projectId | 回归 SYNC-02/DUP-01 归属正确 |
| M-4 | 条款库 500 上限截断 | `listAll()` 分页取全 | 520 条全量、补全 libraryCount=520 |
| M-5 | 列表 4×N IPC | `list-summary` 聚合 | items=5/summaries=5，一次调用 |
| M-6 | 必查项可静默削弱 | 减少时二次确认 | 闭环核对 |
| M-7 | 整文件哈希 | 流式 `createReadStream` | 哈希与真实文件一致 |
| M-8 | 资信库明文 | `safeStorage` 字段加密 + fail-closed | 库内 `enc:v1:` 密文；无密钥环拒绝写入 |
| M-9(M-12) | 历史回填无效/500 条丢弃 | 一次性回填 + 页数上限 + truncated | 首次 3000 条，后续增量 |
| M-10 | 舍弃原因被丢弃 | `discard_reason` 列 + IPC 透传 | 原因持久化验证 |
| M-11 | 存档绕过绑定 | 同 N-3 | 同 N-3 |
| M-12 | 产物哈希可伪造 | 忽略 `payload.fileHash`，用 stat | 闭环核对（源码无该字段读取） |

### 低危（9）

| 编号 | 问题 | 修复 | 验证 |
|---|---|---|---|
| L-1 | `allowedActions` 死逻辑 | 删除置空分支 | `blocked=true` 且原因正确 |
| L-3 | `outlineTitles` 类型撒谎 | 联合类型 + 去强制转换 | 两文件 0 处转换 |
| L-4 | 去重只比计数 | 增加 `issuesDigest` | 同内容去重、异内容写入 |
| L-5 | `handled` 无界 | 200 条上限 | 闭环核对 ×2 模块 |
| L-6 | 双份 30s 轮询 | `useInboxUnread` 单例 | 两处独立轮询已移除 |
| L-7 | 通知键缺失静默丢弃 | `synth:` 兜底键 | 入库/去重/空白丢弃 |
| N-7 | 风险补全默认空结果 | 默认阈值 2→1 | 阈值 1 有结果、2 为空 |
| N-8 | 轮询内自动 mark-checked | 边缘触发 | `previousGateOkRef` + 单调用点 |
| N-9 | 列表不随外部刷新 | focus 刷新（5s 节流） | 闭环核对 |

---

## 三、最终回归明细（24/24）

```
APP-01 标题/版本      PASS  蚁创云智慧标书系统 / 0.1.0
APP-02 命名空间       PASS  13 个
ENG-01 引擎启动       PASS  ready
ENG-02 公告检索       PASS  total=33528
PROJ-01 建档幂等      PASS  created=true / dedupe=true
PROJ-02 缴费上传门禁  PASS  unknown/unpaid 拦截 → not_required 放行
PROJ-03 状态机        PASS  非法流转被拒
CHK-01 未检查拦截     PASS  mark-checked 与导出均阻止
CHK-02 三类通过放行   PASS  gate.ok=true, stage=checked
CHK-03 高风险阻塞     PASS  阻塞→fixed→放行
CHK-04 必查项配置     PASS  读回一致
CHK-05 导出留痕       PASS  sha256=c0b567d1fc80…, bytes=75732, 版本绑定
VER-01 版本链/影响    PASS  2 版，新增 5 行
ISO-01 多项目隔离     PASS  A/B 互不污染
ISO-02 跳过门禁导出   PASS  备注留痕
SYNC-01 模块桥接      PASS  暗标/查重 synced，废标给原因
SYNC-02 自动同步钩子  PASS  归属正确
CLAUSE-01 条款库      PASS  34 条，补全计算一致
CLAUSE-02 空数据降级  PASS  返回可读原因
DUP-01 查重全链路     PASS  四分区 success
SUB-01 订阅/收件箱    PASS  matched=1, 徽标="1", 舍弃原因落库
UI-01 列表布局        PASS  40 行 0 重叠
UI-02 向导检查入口    PASS  必查项弹窗 + 换版提示
CLEAN-01 清理恢复     PASS  项目删除、工作区恢复
```

---

## 四、交付环境状态

| 项 | 值 |
|---|---|
| 项目数 | 18（无 QA 残留） |
| 条款库 | 34 条真实条款（19 无效投标 / 15 废标项） |
| 订阅 / 未读 | 0 / 0 |
| 当前工作区 | `ebed8dd1`（消防维保真实废标检查），招标文件 0 份 |
| 资信库 | 敏感字段未写入测试值 |
| 查重模块 | 桌面 3 份真实响应文件（上一轮恢复） |

---

## 五、仍开放的事项（交付时需明示）

| 类别 | 事项 | 影响 |
|---|---|---|
| 阻断分发 | **R1 未代码签名** | Windows 提示未知发布者，企业客户可能拒绝安装 |
| 能力边界 | 整本导出走原生「另存为」，无静默/批量导出 | 批量投标需人工确认 |
| 环境依赖 | `.doc/.wps` 需本机 LibreOffice/WPS/Word | 无 Office 的机器提示手动转 .docx |
| 合规 | 无密钥环环境**敏感字段不可录**（fail-closed） | 需写入交付说明 |
| 覆盖 | 采集覆盖率有限（大量来源需适配/反爬） | 验收话术需说明 |
| 未验证 | 模型类任务回归（AI 解析/生成/检查本体）、H-3 真实并发、N-3 存档端到端、多标段、macOS/Linux、`.wps` | 属"未验证"，不等于"可用" |
| 已知限制 | 商机列表不自动轮询（仅 focus 刷新）；条款库风险补全为提示非判定 | 使用预期 |

---

## 六、复现方式

> 以下命令在仓库根目录执行；`client\release\win-unpacked` 为本机打包输出相对路径（可用环境变量 `ANTS_RELEASE_UNPACKED` 覆盖）。

```powershell
# 1) 端到端 24 例（需先启动打包产物并开启调试端口）
$dir = if ($env:ANTS_RELEASE_UNPACKED) { $env:ANTS_RELEASE_UNPACKED } else { "client\release\win-unpacked" }
Start-Process "$dir\蚁创云智慧标书系统.exe" --remote-debugging-port=20020 -WorkingDirectory $dir
$env:CDP_PORT = "20020"
node docs\qa\qa-suite.mjs

# 2) 闭环静态核对（纯 Node）
node docs\qa\verify-closure.cjs

# 3) 两套内存 DB 行为验证（必须用 Electron 自带 Node 以匹配 ABI）
$env:ELECTRON_RUN_AS_NODE = "1"
& "$dir\蚁创云智慧标书系统.exe" docs\qa\verify-fixes.cjs
& "$dir\蚁创云智慧标书系统.exe" docs\qa\verify-low.cjs
```
