# 产物按版本分组 + 必查项项目级配置

> 两个收尾补丁：让"哪一版导出了哪个文件"一眼可辨；让必查项按项目可配。
> 代码：`BidMonitorPage.tsx`（产物分组）、`CheckDialog.tsx`（必查项配置）、
> `bidProjectStore.cjs`（修 requiredChecks 映射）

---

## 1. 产物按招标文件版本分组

**之前**：产物列表是扁平的，多个版本的导出文件混在一起，只有一行小字"已绑招标文件版本"。

**现在**：产物弹窗按 `tenderVersionId` 分组，组头显示 `v2` / `v1`（版本链倒序编号），并标"N 份产物"；未绑定版本的归到最后，显示"未绑定版本"。

**实测**：

```
② 产物弹窗 → 分组数 2
③ 分组标题：["v2 1 份产物", "v1 1 份产物"]
④ 分组内容：v2 → silent2.docx；v1 → silent-export.docx
```

---

## 2. 必查项项目级配置

**之前**：后端早就有 `setRequiredChecks`，但界面没暴露，所有项目固定三类（暗标/废标/查重）。

**现在**：检查弹窗顶部新增「本项目的必查项」，五个可选项（暗标合规 / 废标项 / 查重 / 错别字 / 逻辑谬误），勾选后保存；门禁按新配置重算。

**实测**：

```
⑤ 当前勾选：["暗标合规"]        ← 读的是已保存的项目级配置
⑥ 勾回「废标项」「查重」
⑦ 保存后 gate.required：["blind","rejection","duplicate"]
```

---

## 3. 顺带修掉的 bug：必查项配置写了不生效

**现象**：点保存无报错，但门禁的 `required` 始终是默认三项。

**根因**：写和读用的不是同一个字段——

```js
// 写入
db.prepare('UPDATE bid_project SET required_checks_json=? ...')
// 读取（错）
const list = JSON.parse(project?.requiredChecksJson || '[]');   // mapRow 从未映射这个字段
```

`mapRow` 只输出驼峰字段，`requiredChecksJson` 永远是 `undefined` → 永远走默认值。

**修法**：`mapRow` 里解析并输出 `requiredChecks`，`requiredChecks()` 改读该字段。

```js
requiredChecks: (() => { try { const l = JSON.parse(row.required_checks_json || '[]'); return Array.isArray(l) ? l : []; } catch { return []; } })(),
```

修复后实测：保存"只勾暗标合规"→ 重开门禁显示 `["blind"]` → 勾回三项保存 → `["blind","rejection","duplicate"]`。

> 这是典型的"写读字段名不一致"：没有报错、没有异常，只是**静默不生效**。
> 只有端到端点一遍界面才能发现——纯后端单测会直接断言 DB 里的 json 而通过。

---

## 4. 未覆盖

1. **产物分组不显示每份产物的时间先后顺序提示**（组内仍按返回顺序）；
2. **必查项配置变更不会让已通过的检查失效**：例如把「查重」加进必查项后，门禁立即变成"缺少查重"，
   但之前已通过的记录仍在——这是符合预期的（记录是历史事实），只是没有"配置变更"事件留痕；
3. 必查项不支持自定义检查类型（只能从五个内置项里选）。
