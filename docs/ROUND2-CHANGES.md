# 第二轮改动记录（用户拍板后实施）

> 基线：`fdf535c`（开发计划）→ 本次实施
> 用户决定：批准 SignPath 申请材料、授权 DeepSeek 模型冒烟、敏感字段默认 prefer-encrypt、
> **暂不新增模型厂商**、**暂不提供 .wps/多标段样本**。

---

## 1. 敏感字段存储策略（M-8 放宽）

| 项 | 改动 |
| --- | --- |
| 配置 | `configStore` 新增 `sensitive_storage_policy`，默认 `prefer-encrypt`（值为 `encrypt-only` 才是严格模式） |
| 服务 | `credentialLibraryService` 支持策略注入：`prefer-encrypt` 下无密钥环时允许明文并告警；`encrypt-only` 仍抛 `SENSITIVE_STORAGE_UNAVAILABLE` |
| 状态 | `load()` 的 `atRestEncryption` 增加 `policy` 与 `hasPlaintext`（是否仍有明文敏感字段） |
| 接口 | `credential-library:get-storage-policy` / `set-storage-policy`（preload + TS 类型） |
| 界面 | 资信库页顶部策略条：显示加密状态 + 切换下拉框（优先加密/严格加密） |
| 验证 | `verify-policy.cjs` 4/4：默认策略允许明文且 `hasPlaintext=true`；严格模式拒绝；非敏感字段两策略均可 |

## 2. SignPath 申请准备（未提交外部申请，材料已就绪）

| 文件 | 说明 |
| --- | --- |
| `.github/workflows/sign-windows.yml` | 手动触发：GitHub 托管 runner 构建 → `actions/upload-artifact@v4` → `signpath/github-action-submit-signing-request@v3` → 下载 → `Get-AuthenticodeSignature` 校验 → 可发 Release。未配置 SignPath 变量时只产出未签名 artifact |
| `docs/CODE-SIGNING-POLICY.md` | 官方要求的固定声明、团队角色、隐私链接 |
| `docs/PRIVACY.md` | 逐项联网场景（含已停用的统计/公告/广告） |
| `docs/SIGNPATH-APPLICATION.md` | 申请检查清单、配置步骤、表单要点、风险说明 |
| `docs/SIGNPATH-ARTIFACT-CONFIG.xml` | 制品配置模板（zip-file 根 + 安装包/应用 exe 的元数据约束） |
| `README.md` | 新增「Code signing policy」「Privacy」节 |
| `packaging/win-dist.ps1` | rcedit 补 `OriginalFilename`（改为应用名），下次本地打包生效 |

**待用户操作**：在 <https://signpath.org/apply> 提交申请（表单要点见申请文档）；获批后配置
GitHub Secrets/Variables（`SIGNPATH_API_TOKEN` 与四个 slug/id），再运行本工作流。

## 3. 静默 / 批量导出 UI 接通

| 位置 | 行为 |
| --- | --- |
| `ProjectPipelineDialog` 导出步骤 | 新增「选择静默导出目录」；选定后按钮「导出 Word」直接写 `${dir}\<项目名>-<时间>.docx`（`output_path`，不弹另存为），并记录产物；可清除目录恢复原生另存为；目录记在 `localStorage` |
| `BidMonitorPage` 项目列表 | 每行勾选框 +「批量导出所选」：逐个 `ensureWorkspace` → `exportWord(output_path)` → `recordExport` → 结束后切回原项目；逐项失败不中断，结果文本显示在列表上方 |
| 验证 | 构建通过；批量导出后端（`export:word-batch`）沿用既有回归 |

## 4. 列表刷新 / 风险补全处置

| 项 | 改动 |
| --- | --- |
| 商机列表刷新 | 「刷新」按钮（项目列表 + 当前页公告）；自动刷新下拉（关/30s/60s，记在 localStorage，仅走 `listWithSummary`）；保留 focus 刷新 |
| 风险补全处置 | 新表 `clause_gap_disposition`（project_id + clause_id 主键）；`rejectionClauseStore` 新增 `listGapDispositions` / `saveGapDisposition`；`clauseGapService.analyze` 注入 `disposition` 与 `disposedCount`；IPC `clause:gap-disposition(s)`；对话框每条可标「已核对/忽略/加入核对清单」（再点取消）+「复制核对清单」（复制 Markdown 到剪贴板，失败回退 prompt） |

## 5. `.doc/.wps` 健壮性与提示

| 项 | 改动 |
| --- | --- |
| 状态探测 | 新 IPC `document-parser:status`（复用 `buildLegacyWordConversionBackends`）：返回可用后端（LibreOffice / Word / WPS）、自定义路径、下载链接 |
| 自定义路径 | 新 IPC `document-parser:set-libreoffice-path`：校验路径存在 → 写 `configStore.libreoffice_path` → 同步 `process.env.LIBREOFFICE_PATH`；启动时也注入 |
| 设置页 | 「文档解析组件」：显示已检测到的转换器；LibreOffice 路径输入 + 保存 + 下载链接 |
| 错误分类 | `documentParseErrors.classifyDocumentParseError`：`office_missing / encrypted / office_timeout / office_conversion_failed / other`；`fileService.formatImportError` 使用分类后的可执行提示；`.wps` 转换失败追加 WPS 另存建议 |
| 既有能力 | 转换后端回退链、180s 超时、临时目录清理本来就存在，未改动 |

**未验证**：`.wps` 样本（用户暂无法提供）；真实加密文档样本；无 Office 环境下的提示（状态探测显示未检测到）。

## 6. 模型接入（按用户决定暂不改动）

- 未新增厂商/未改 provider 定义。`docs/DEV-PLAN-ROUND2.md` §8 留作后续。
- 当前配置：文本 provider=`deepseek`、模型 `deepseek-flash`（本机）。

## 7. 验证与测试记录

| 验证 | 结果 |
| --- | --- |
| `verify-policy.cjs`（策略行为） | **4 / 4** |
| `verify-fixes.cjs`（上一轮 12 项） | **12 / 12** |
| `verify-low.cjs`（低风险 10 项，M-8 现为严格模式断言） | **10 / 10** |
| `qa-round2.mjs`（H-3 真实并发、N-3 存档端到端、文档组件、策略、桥接、清理） | **6 / 6** |
| 端到端回归 `qa-suite.mjs`（24 例） | **24 / 24** |

### 模型冒烟（已获授权，配置：DeepSeek / deepseek-flash）

| 样本 | 阶段 | 结果 |
| --- | --- | --- |
| `tender-v5.docx`（36KB 真实招标文件） | AI 解析 | **success** 12s，6 项全 success（projectOverview / techRequirements / projectInfo / partAInfo / deliveryAndServiceRequirements / responseFileRequirements） |
| | 目录生成 | **success** 82s，需确认「无技术评分项模式」后生成；16 个一级 / 117 个节点；有字数控制快照 |
| | 全局事实 | **success** 45s，15 条 |
| | 单节正文 | **被正确拒绝**：「原正文 Agent 会话不存在，无法修改小节」——单节重生成依赖已有正文会话，这是预期行为（非首次生成路径） |
| `tender-tiny.docx`（自建 1 页小样本） | AI 解析 | **success** 9s |
| | 目录生成 | **success** 136s，14 个一级 / **241 个节点**（目录扩写把节点数放大） |
| | 全局事实 | **success** 39s，15 条 |
| | 全量正文 | **133/173 节正文生成完成后停在配图阶段**：正文文本已逐节生成并保存（约 42 分钟），图片阶段 51 张中 31 张 AI 图失败（本机未配置生图模型）、2 张 SVG 成功、18 张生成中，任务一直处于 running（用户侧暂停） |

### 冒烟中发现的真实问题（进入下一轮计划）

1. **无生图模型配置时，正文任务不会提前跳过配图**：AI 图片全部失败并把任务拖在图片阶段（本次 31 张失败）。应在任务开始前检测生图能力并显式跳过/告警。
2. **目录扩写把节点数放大**（1 页小样本 → 241 个节点、173 节正文），全量正文耗时约 42 分钟；需要给用户"目录规模"预警或可配置的扩写上限。
3. **单节正文再生依赖既有正文会话**：首次生成必须走全量（或先建立会话），UI 未见提示；错误信息可更早给出引导。
4. 冒烟消耗了实际 DeepSeek 额度（解析/目录/事实/正文），正文阶段约 173 节；后续月度冒烟需改用带字数/节点上限的固定样本，避免无界消耗。

## 8. 未做 / 未验证（诚实记录）

- SignPath 申请未提交（需用户在官网操作）；CI 工作流未在 GitHub 上实际运行过（本机无法验证）。
- 「检查本体」AI 任务（暗标/废标项检查）本轮未做（本次冒烟覆盖解析/目录/全局事实/正文）。
- 全量正文的**图片阶段**未完成（缺生图模型配置）；本次只验证了正文文本生成。
- 多标段、`.wps` 样本仍未验证（用户暂无法提供）。
- 新增厂商支持未做（用户决定暂缓）。
- 冒烟脚本已清理 QA 项目并恢复原工作区（`ebed8dd1`）；残留槽位目录已手工清理。

