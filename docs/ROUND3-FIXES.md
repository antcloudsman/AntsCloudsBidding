# 第三轮：模型冒烟暴露的 4 个问题的修复

> 基线：`74963a5`（第二轮）→ 本次
> 触发：第二轮模型冒烟中，正文 173 节文本生成完成后卡在配图阶段（31 张 AI 图失败）；
> 目录被扩写到 241 节点；单节重做因无会话直接失败；月度冒烟缺额度上限。

---

## 1. 生图不可用时不再"全失败 + 卡住"

**问题**：开启 AI 图片但生图模型未配置时，31 张 AI 图逐个失败，任务停在图片阶段（实测 42 分钟仍未结束）。

**修复**：
- `contentImageKinds.resolveImageKindsWithAvailability(options, availability)`：AI 不可用时把 `ai` 从配图方式中降级（SVG 兜底保留），返回可读原因；
- `contentGenerationTask` 启动时用 `aiService.getImageModelAvailability()` 判定，降级后写一条任务日志：
  「生图模型不可用（…），本次已自动关闭 AI 图片，其余配图方式照常生成。」
- 同时修掉两处**配置漂移**：
  1. `imageQuantity` 原读 `storedPlan.contentGenerationOptions`，忽略 payload → 现已改为读**本次生效的 options**；
  2. `payload.generationOptions` 之前只在本轮局部变量里，Agent 仍读旧值 → 现在通过 `saveContentGenerationOptions` 落盘，Agent 与正文文件构建统一使用生效值。

**验证**：
- 单测：不可用 → `['html','svg']` 且 `demoted=['ai']`；可用 → 保留 `ai`；`imageQuantity:0` → 无配图；
- 端到端（有界冒烟）：解析 18s → 目录 66s（59 节）→ 全局事实 54s（21 条）→ **正文 421s 成功，59 节正文 + 60 个 docx，无图片阶段挂起**；实测正文 294 KB 真实文本。

---

## 2. 目录规模预警

**问题**：1 页招标文件被扩写成 241 节点 / 173 个正文小节，全量正文约 42 分钟，用户在开始前无从得知。

**修复**：新增 `electron/services/outlineScaleWarning.cjs`：
- 阈值：≥120 节点或 ≥60 个 AI 正文小节；
- 目录生成完成时写入任务日志：「目录规模较大：共 N 个节点，其中 M 个 AI 正文小节……建议确认目录是否拆分过细，或分批生成。」
- 只提示，不阻断。

**验证**：130 节点 → 触发；1 节点 → 不触发；任务已接入日志。

---

## 3. 单节重做缺会话的前置引导

**问题**：首次生成走单节入口时，任务启动后立刻失败，只报「原正文 Agent 会话不存在，无法修改小节」。

**修复**：
- `taskService.startContentGeneration`：在入口判断 `sectionRegeneration && !hasPersistentTaskSession`，直接抛出带 `CONTENT_SESSION_MISSING` 的引导错误；
- `contentSectionRegenerationTask` 内部错误文案同步改为可执行指引：「请先用「生成正文」完整生成一次……」。

**验证**：源码断言错误码与文案；入口检查存在。

---

## 4. 有界的月度冒烟

新增 `docs/qa/qa-model-smoke-bounded.mjs`：
- 强制 `imageQuantity: 0`、`tableRequirement: 'none'`、关闭图片/字数修复/版面检查；
- 生成正文前检查 AI 小节数，超过 `SMOKE_MAX_AI_LEAVES`（默认 40，可调）**直接中止**，不烧额度；
- 目录阶段给 20 分钟预算并按分钟输出进度；
- **自动开启 `agent_auto_answer_enabled` 并在结束时恢复**——这是本轮发现的隐藏坑：目录 Agent 会调用 `ask-user` 提问，无人回答时任务会一直 `running`（实测卡 9 分钟，日志停在"开始生成技术文件目录"）。

**验证**：三次运行依次暴露并验证了 节点上限 → 自动回答 → 完整跑通。

---

## 验证汇总

| 验证 | 结果 |
|---|---|
| `verify-round3.cjs`（本轮 7 项） | **7 / 7** |
| `qa-suite.mjs`（24 例回归） | **24 / 24** |
| 有界模型冒烟（DeepSeek，小样本） | 解析/目录/全局事实/正文 **全部成功**；正文 59 节、7 分钟、无图片挂起 |

测试数据已清理（项目回到 18 个、无 QA 残留、工作区恢复 `ebed8dd1`、`agent_auto_answer_enabled` 已还原为 false）。

## 仍未解决 / 待观察

1. **目录规模本身没有上限**：本轮只做预警。若要真正控制，需要产品决策（例如限制扩写层级/叶子数，或按批次生成正文）。
2. **正文耗时的度量仍粗**：59 节 7 分钟属可接受，但 173 节 42 分钟的样本说明耗时随节点数近似线性；月度冒烟应固定 30–60 节样本。
3. **模型只验证了 DeepSeek 一家**（用户决定暂不新增厂商）。
4. 第二轮遗留未变：SignPath 申请未提交、`.wps`/多标段样本缺失、AI 检查本体（暗标/废标项）未跑。
