# 招标文件上传模块（Tender Upload）

> 入口：**商机监测 → 投标项目行 →「上传招标文件」**　代码：
> `client/features/bidmonitor/pages/BidMonitorPage.tsx`（UI）、`electron/ipc/bidProjectIpc.cjs`（通道）、
> `electron/services/bidProjectStore.cjs`（版本链）

---

## 1. 对应业务流程

用户给定流程里有两个人工硬门槛：**判断价值** 与 **缴费并人工下载标书**。本模块承担第二个门槛之后的动作：

```
监测公告 → 人工判断 → 建档为投标项目(candidate) → 缴费/下载招标文件
        → 【本模块】上传招标文件 → 阶段自动推进到 tender_uploaded
        → 深度分析（18 项解析）→ 目录 → 正文 → 检查 → 导出
```

## 2. 做了什么

| 层 | 内容 |
| --- | --- |
| UI | 投标项目行新增「上传招标文件」按钮；已上传的项目显示琥珀色「招标文件 xxx」标签 |
| 通道 | `bidproject:upload-tender`（上传）、`bidproject:tender-versions`（版本链） |
| 存储 | 新表 `bid_project_tender_version`（版本链），`bid_project.tender_version_id` 指向最新 |
| 阶段 | 上传成功后**自动**把阶段推进到 `tender_uploaded`（招标文件已上传），无需再手动改 |

### 复用而非重写

上传动作直接调用上游既有导入链 `taskService.importTenderDocument()`：

- 不传路径时由 `fileService` 弹出原生文件选择框（支持 docx/pdf/doc/wps 等，按解析器过滤）；
- 解析、去重（按文件名 + 内容哈希）、Word 原件保存都是既有逻辑，本模块**不做二次解析**；
- 成功后从 `technicalPlanStore.loadTechnicalPlan().tenderFiles` 读取**权威文件清单**记录版本。

## 3. 版本链

```sql
bid_project_tender_version(
  version_id PK, project_id, file_name, file_names_json,
  content_hash, markdown_chars, source, note, created_at
)
```

每次上传记一条，指向该项目的全部招标文件；`bid_project.tender_version_id` 指向最新一次。
这为后续「变更公告影响分析」留了钩子：新版本可与旧版本比对，判断哪些章节失效。

## 4. 实测（打包产物 + CDP）

```
新建测试项目 → 点击「上传招标文件」→ 传路径调用（绕过原生对话框）
  第一次（重复文件）：{ success:false, message:"已跳过 1 份重复文件" }
  第三次（新文件 v3）：{ success:true, message:"已导入招标文件：tender.docx、tender-v2.docx、tender-v3.docx" }
  项目阶段：candidate → tender_uploaded（招标文件已上传）
  tenderVersionId: SET
  版本链：2 条，最新一条记录了 3 个文件名与 405 字正文长度
```

> 去重行为来自上游：同一文件（文件名 + 内容哈希相同）不会重复导入。因此重复上传不会产生垃圾版本——**只有真正新增文件时才记版本**。

## 5. 已知边界

1. **不含「自动获取附件」**：按既定流程，招标文件由人工缴费下载后上传；公告附件直链抓取仍是后续增强项。
2. **版本不自动作废下游内容**：新版本上传后，已生成的目录/正文不会自动失效。等「变更公告影响分析」落地后补齐。
3. **一次上传记一条版本**：同一批上传多份文件算一个版本（符合"这一次提交的招标文件包"的语义）。
4. **`content_hash` 未落库**：导入链返回体不含哈希，`content_hash` 目前为空。若需要跨版本精确比对，应改为对合并后的 Markdown 计算哈希（下一轮可补）。

## 6. 相关：批量导出的进度条

同一轮给「项目档」页的批量导出补了进度条：

- 进度卡片显示 `批量导出中 n/N` + `ProgressBar`（进行中带扫光，完成后转 success 色）；
- 输出目录**记住上次选择**（`localStorage: pa-last-output-dir`），避免每次弹原生对话框；
- 记忆目录做了绝对路径校验（盘符或 UNC），否则重开对话框——相对路径会被解析成进程工作目录，文件落到意料之外的位置（本轮测试就踩到了这个）。
