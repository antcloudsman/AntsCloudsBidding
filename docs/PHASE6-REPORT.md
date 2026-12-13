# Phase 6 · 真实模型全链路验证（解析 → 全局事实 → 目录 → 正文 → Word）

> 用户提供 DeepSeek Key，验证「解析 → 目录 → 正文 → Word」这条此前唯一未打通的主链。
> 环境：打包产物 `client/release/win-unpacked`，模型 `deepseek-flash`（服务端实际可用模型）。
> **结论：主链已打通。** 唯一未自动完成的是整本导出的原生「另存为」对话框（正常桌面交互）。

---

## 0. 安全说明（重要）

- Key 只用于本轮验证，**未写入仓库任何文件**（已全仓检索确认无残留），也未写进 git 提交。
- 但它**已写入本机应用配置**：`%APPDATA%\蚁创云智慧标书系统\user_config.json`（字段 `ai.api_key` 与 `text_model_profiles.deepseek.api_key`）。
- Key 曾出现在明文对话里，**建议立即到 DeepSeek 控制台吊销并重新签发**；重发后在「设置 → 文本模型」里替换即可。

---

## 1. Key 与连通性

```js
window.yibiao.config.save({ ai: { text_model_provider:'deepseek',
  base_url:'https://api.deepseek.com', model_name:'deepseek-flash', api_key:'<key>' } })
→ { success: true, config_path: "...\user_config.json" }

window.yibiao.config.listModels()   // 真实请求服务端
→ { success: true, models: ["deepseek-flash", "deepseek-v4-pro"] }
```

> 注意：Key 可用的模型是 `deepseek-flash` / `deepseek-v4-pro`，**`deepseek-chat` 不在此账号的模型列表里** —— 用户配置时应以 `listModels` 返回为准。

---

## 2. 各阶段实测结果

| 阶段 | 通道 | 结果 |
| --- | --- | --- |
| 招标文件解析（6 项） | `tasks.startBidAnalysis({mode:'key', selected_task_ids:[…6], force_rerun:true})` | `bid-analysis: success 100%`；`bidAnalysisTasks.projectOverview.status=success`，抽取出项目名称/建设对象/背景/实施内容；`techRequirements` 正确读出第二章表格里的「技术方案 40 分」 |
| 全局事实 | `tasks.startGlobalFactsGeneration({})` | 完成，产出 **14 组** 全局事实 |
| 一级目录 | `tasks.startOutlineGeneration({})` | Agent 走完 ls/read/write/json-validation，生成 `outline.json` 后停在**「等待用户确认」**（上游设计的人工门） |
| 目录确认 | `technicalPlan.saveOutlineSelection({taskId, items, selectedIds})` | `{success:true}`；随后 Agent 反问「是否按对应关系继续」 |
| Agent 反问 | `agent.answerQuestion({question_id, option_id:'option-1'})` | `{success:true}`，选推荐项「按推荐方案建立对应」 |
| 完整目录 | — | **30 个节点**（1 个一级 + 6 个二级 + 23 个叶子，叶子 `content_mode=ai-generate`） |
| 正文生成 | `tasks.startContentGeneration({regenerate:true})` | 完成，`contentGenerationSections` 中 **23 节 success / 0 error** |
| 章节 Word | `technicalPlan.previewContentWord(nodeId)` | 返回 docx 字节流（首字节 `80,75,3,4` = ZIP 头，内含 `word/` 目录） |

**产物落地核实**（用 python-docx 打开工作区里实际生成的 .docx）：

```
81deb61b…docx  6790 bytes   段落 18   表格 0   ← 系统运维/服务保障类正文（含 7×24 服务、3 年运维等真实内容）
5cb10051…docx  7634 bytes   段落 19   表格 0   ← 服务范围/责任分工类正文
fdb60e66…docx  7335 bytes   段落 27   表格 0   ← 项目组织/团队分工类正文
86e65e97…docx  8757 bytes   段落 28   表格 1   ← 测试验收类正文（含 1 张表格）
```

即：**模型生成正文 → OpenXML 助手渲染 → 真实 .docx 文件**，整段链路可用。

---

## 3. 踩到并记下的两个「流程护栏」（不是缺陷）

1. **正文生成前必须先有全局事实**：直接调 `startContentGeneration` 会立刻失败，数据库 `technical_plan_tasks.error` 明确写着
   「请先生成全局事实设定，再生成正文」。上游把这一步做成了硬前置，编排顺序必须是 解析 → 目录 → **全局事实** → 正文。
2. **目录与评分项对应关系要人工确认**：一级目录生成后任务停在 `waiting-outline-selection`；确认后 Agent 还会用 `ask-user` 反问
   「技术评分只有'技术方案'一个大项，是否按该对应关系继续」。这两处是设计上的人工门，脚本化时需要显式回答。

**排查方法记录**：任务瞬间结束且 UI 无错误时，直接读工作区 SQLite 最有效 ——
`workspace/yibiao.sqlite` 的 `technical_plan_tasks(type,status,progress,error)` 与 `task_logs`。

---

## 4. 仍未自动完成的一步

**整本导出 Word**（`export:word`）固定走 `dialog.showSaveDialog`（`exportService.cjs:2813`），
无 `targetPath` 旁路。无头自动化无法替用户点「保存」，属正常桌面交互，非缺陷。

**已验证的等价证据**：同一导出管线里的章节渲染（`previewContentWord`）产出了可打开的真实 docx。
正式验收请人工点一次「导出 Word」确认落盘路径即可。

---

## 5. 结论

| 项 | 状态 |
| --- | --- |
| 模型接入（客户自带 Key） | ✅ 真实连通，返回可用模型列表 |
| 招标文件解析 | ✅ 6 项全部 success，内容真实对应测试文件 |
| 全局事实 | ✅ 14 组 |
| 目录生成 | ✅ 30 节点，含人工确认门与 Agent 反问 |
| 正文生成 | ✅ 23 节成功、0 失败 |
| 正文 → Word（helper） | ✅ 真实 docx，含段落与表格 |
| 整本导出 | ⏸ 需人工在「另存为」对话框确认 |
