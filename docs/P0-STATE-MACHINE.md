# P0：项目状态机、缴费门禁与工作区强绑定

> 阶段目标：在多项目、多状态的真实使用中，**杜绝串项目、杜绝绕过业务前置条件**。
> 代码：`bidProjectStore.cjs`（状态机 + 门禁）、`projectWorkspaceService.cjs`（工作区绑定）、
> `bidProjectIpc.cjs`（通道）、`BidMonitorPage.tsx`（动作化 UI）

---

## 1. 为什么必须先做 P0

此前三套状态互不约束：

1. `bid_project.stage` —— 用户可任意下拉修改；
2. `workspace-slot` —— 项目档快照，但不确定"当前是哪个项目的工作区"；
3. `technical_plan_*` —— 单例工作区，实际只有一个项目的数据。

后果是真实风险：

- A 项目点「一键生成」，读到的可能是 B 的招标文件；
- 未确认缴费就能上传招标文件；
- 未上传招标文件就能进入解析；
- 导出产物无法追溯到具体项目与招标文件版本。

P0 把这三者用**命令式状态机 + 强绑定**串起来。

---

## 2. 命令式状态机（不再允许任意改阶段）

`ACTION_DEFS` 声明每个动作的可用阶段、目标阶段与守卫，UI 只渲染 `allowedActions`：

| 动作 | 从 | 到 | 守卫 |
|---|---|---|---|
| `submit-review` 开始评估 | candidate | reviewing | — |
| `approve` 确认跟进 | candidate / reviewing | approved | — |
| `discard` 舍弃 | candidate / reviewing / approved | discarded | **必须填写原因** |
| `reopen` 重新打开 | discarded | reviewing | — |
| `start-analysis` 启动 AI 解析 | tender_uploaded | analyzing | **必须已上传招标文件** |
| `start-drafting` 开始编写 | analyzing | drafting | — |
| `mark-checked` 检查完成 | drafting | checked | — |
| `mark-won` / `mark-lost` | exported / checked | won / lost | — |

非法动作会明确报错，例如实测：

```
当前阶段「已确认跟进」不能执行「检查完成」
```

> 旧的 `bidproject:set-stage` 通道保留仅为兼容，UI 已不再使用。

---

## 3. 缴费门禁

新增 `fee_status`：

| 值 | 含义 | 允许上传招标文件 |
|---|---|---|
| `unknown` | 缴费待确认（老项目默认） | ❌ |
| `not_required` | 无需缴费 | ✅ |
| `unpaid` | 待缴费 | ❌ |
| `paid` | 已缴费 | ✅ |

守卫放在 **store 层**（`assertTenderUploadAllowed`），因此 IPC、批处理、脚本调用都绕不过去。

实测两条拦截：

```
未确认缴费 → 请先确认该项目的缴费状态（已缴费 / 无需缴费）后再上传招标文件
已确认缴费但阶段仍是「待判断」 → 当前阶段「待判断」不能上传招标文件，请先确认跟进
```

---

## 4. 项目 ↔ 工作区强绑定

新增 `projectWorkspaceService`：

- `ensureLoaded(projectId)`：项目有槽位则加载，没有则**创建并绑定**；
- 切换前先保存旧项目槽位，保存失败则**取消切换**（宁可不让切也不丢数据）；
- 有后台任务运行时拒绝切换；
- `assertBound(projectId)`：只校验不切换，供生成/导出前复核；
- `describe()`：供 UI 显示当前工作区归属。

槽位标识由项目 id 派生：`proj-<项目id去连字符前24位>`，ASCII 且稳定。

### 4.1 修掉的关键缺陷：新建槽位必须清空单例工作区

首次实现时新槽位创建后直接绑定，结果新项目**继承了上一个项目的招标文件**（实测上传提示里列出了 5 个历史文件）。

原因：`technical_plan_*` 是单例，槽位为空并不代表工作区为空。

修法：`created === true` 时先 `technicalPlanStore.clearTechnicalPlan()` 再绑定。修复后实测：

```
项目A：创建槽位(created=true) → 上传 → tenderFiles=1
项目B：切换时 created=true → 清空 → tenderFilesAfterSwitch=0, outlineNodes=0
切回A：created=false → 加载槽位 → tenderFiles=1   ← 数据未丢
```

---

## 5. 导出产物表

新表 `bid_project_export`：项目 + 槽位 + 招标文件版本 + 模板 + 路径 + SHA-256 + 字节数。

- 登记产物同时把阶段推进到 `exported`；
- 未上传招标文件时拒绝登记；
- 哈希在文件存在时自动计算，读不到则留空（表示未校验）。

---

## 6. 实测汇总（打包产物 + CDP）

```
① 建项目            stage=candidate, fee=unknown
② 可用动作          submit-review / approve / discard(阻断:舍弃必须填写原因)
③ 未确认缴费上传    拒绝（缴费待确认提示）
④ 已缴费但未确认跟进 拒绝（阶段不允许）
⑤ approve            stage=approved，reviewNote 写入
⑥ 非法动作           明确报错，不静默改阶段
⑦ 工作区绑定         首次创建槽位并绑定；再次进入 switched=false
⑦c 归属校验          通过
⑧ 上传招标文件       success，stage=tender_uploaded，tenderVersionId=SET
⑨ start-analysis     stage=analyzing
⑩ 导出产物           表就绪，当前 0 条（尚未导出）
隔离：A(1 份) → B(0 份) → 切回 A(1 份)，当前工作区归属正确
```

---

## 7. 本次未覆盖 / 后续（P2 起）

1. **UI 未做独立审核视图**：舍弃原因用 `window.prompt` 收集，待 P1 的审核视图替换；
2. **导出登记尚未接进向导**：`recordExport` 通道已就绪，等 P2 向导导出成功后调用；
3. **检查门禁未生效**：`mark-checked` 目前不校验检查报告，P3 接入检查结果模型后补；
4. **任务运行中禁止切换**依赖 `assertDocumentMutationIdle`，未做并发压力测试；
5. **多标段真实样本**仍未验证（历史遗留）。
