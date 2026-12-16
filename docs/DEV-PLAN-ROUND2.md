# 第二轮开发计划（基于事实）

> 制定日期：2026-12-16　|　基线提交：`c54a4dd`（工作区干净）
> 口径：**【事实】**= 本机源码/数据库/官方页面直接取证；**【待验证】**= 需要实施时核实，不做假设；**【决策】**= 需要产品负责人拍板。
> 本计划只出方案，尚未改动代码。

---

## 0. 事实基线（决定计划的前提）

| # | 事实 | 证据 |
|---|---|---|
| F1 | 安装包未签名（`BUILD.md §7` 已有 `packaging/sign.ps1`，缺证书）；自签名证书对 SmartScreen 的效果与未签名相同 | `docs/BUILD.md:121-143`；[Microsoft SmartScreen 文档](https://learn.microsoft.com/zh-cn/windows/apps/package-and-deploy/smartscreen-reputation?view=winui-2.0) |
| F2 | 静默导出 **已实现**：`exportService.cjs:2747` 支持 `output_path`/`outputPath` 跳过另存为；`batchExportService.cjs` + `export:word-batch` 已实现批量（串行、失败隔离、进度事件、单批上限 100）；**但向导主导出按钮仍只调 `exportWord({ source: 'technical-plan' })`（不带路径 → 弹另存为）**，随后才 `recordExport`；批量入口仅内部/存档页在用 | `docs/SILENT-EXPORT.md` §0.1；`ProjectPipelineDialog.tsx:340,350` |
| F3 | `.doc/.wps` 依赖本机 Word/WPS/LibreOffice；探测链：`LIBREOFFICE_PATH` → PATH → macOS → `ProgramFiles`；转换失败给出 `LIBREOFFICE_REQUIRED_MESSAGE` 与下载地址；本机已装 LibreOffice 26.8.3 并实测 `.doc` 导入成功（97,159 字） | `doc2markdown/convert.mjs:1263`、`documentParseErrors.cjs`、`docs/REAL-DATA-REJECTION-AND-CLAUSE-LIBRARY.md` §8 |
| F4 | 资信库当前为 **fail-closed**：密钥环不可用时拒绝保存身份证号/银行账号（`SENSITIVE_STORAGE_UNAVAILABLE`），页面显示警告 | `credentialLibraryService.cjs`、`docs/FIXES-LOW-RISK-AND-KEY-POLICY.md` |
| F5 | 采集：**3453 个来源**（3377 启用 / 76 禁用）；有产出（`stored_count>0`）**1017 个**；**最近一次运行状态** `error=1707 / needs_adapter=1642 / blocked=76 / partial=19 / success=9`（status 记最近一次结果，`stored_count` 保留历史产出，两者不矛盾）；最近 5000 次运行 `success=583 / error=3361 / needs_adapter=999 / blocked=30 / partial=26`；失败主因：无法从列表页提取发布时间或条目（约 2368）、未识别公告列表（1487）、连续失败熔断（424）、无法解析来源页（241）、DNS（191）、404/412/403/超时/502 等。公告库 33,528 条、覆盖 853 个来源 | 本机 `bids.db` 聚合查询；`vendor/monitor/apps/workbench/bidmonitor_workbench/collectors/*` |
| F6 | 采集实现：`requests` + `Session`（`transport.public_session`，UA `Mozilla/5.0`，超时 8/20s），`ThreadPoolExecutor`；适配器 29 个 collect/parse 函数（provincial 8 / provincial_more 15 / generic 2 / feeds 4）；有来源冷却与 SSRF 防护（`is_public_address`、`SourceConnectionCooldown`）；**详情抓取仅对 `ec.ceec.net.cn` 一个来源有 Selenium（headless Chrome）兜底**（`detail.py:33-52,613-620`），但**冻结引擎未打包 selenium / playwright**（`resources/monitor/engine/_internal` 实测无对应目录）→ 该来源走浏览器分支时会失败 | `collectors/feeds.py`、`collectors/collection.py`、`collectors/transport.py`、`collectors/detail.py`；打包产物实测 |
| F7 | 模型接入：文本 provider = `official / jinlong / volcengine / deepseek / agnes / custom`；图片 provider = `official / jinlong / volcengine / google-ai-studio / agnes / custom / comfyui`；官方通道指向 `v3.yibiao.pro`；当前本机配置文本 provider=`deepseek`、模型 `deepseek-flash`；本机无图片 provider 配置 | `configStore.cjs:10-11,29-107`、`officialApiEndpoints.cjs`、本机 `user_config.json` |
| F8 | 未验证项：模型类任务（AI 解析/目录/正文/检查本体）、H-3 真实并发、N-3 存档端到端、多标段、macOS/Linux、`.wps` | `docs/TEST-REPORT.md` §8、`docs/FIXES-VERIFICATION.md` §5 |
| F9 | 商机列表：已实现 `listWithSummary` 聚合与窗口 `focus` 刷新（5s 节流）；**无显式刷新按钮、无定时刷新**；风险补全为纯提示，无处置记录 | `BidMonitorPage.tsx`、`ClauseLibraryDialog.tsx` |

---

## 1. 签名免费路径（对应第 1 点）

### 1.1 结论

**免费且能真正消除 SmartScreen 警告的路径只有一条：SignPath Foundation（开源免费签名）。**
自签名证书对 SmartScreen 与未签名等效【事实，见 Microsoft 文档】，只能用于内部测试。

### 1.2 SignPath Foundation 条件与我们的对照（【事实】来自官网 terms，2026-12-16 读取）

| 条件 | 我方现状 | 判断 |
|---|---|---|
| 无恶意/不良软件 | 无 | 满足 |
| OSI 批准的开源许可、**无商业双授权** | 整体 AGPL-3.0；上游 OpenBidKit（AGPL-3.0）+ BidMonitor（MIT）均为 OSS | **大致满足**；需确认 `docs` 中无"付费版/商业授权"表述 |
| 无专有组件（可含 System Libraries） | 运行时依赖 Electron/Chromium 等 OSS；当前不打包 LibreOffice | 需梳理随包二进制清单 |
| 活跃维护、已发布、有功能文档 | 有仓库、发布与文档 | 需补齐项目主页隐私/签名政策 |
| 二进制须由**可验证的 CI** 从源码构建 | 目前是本地 `packaging/win-dist.ps1` 构建，**无 GitHub Actions 工作流** | **需新建 CI 构建**（关键工作量） |
| 每次签名**人工批准** | 机制上可行（发布流程加审批） | 流程改造 |
| 项目主页须有 **Code signing policy**（含提供的固定措辞、团队角色、隐私政策） | 尚无 | 需新增页面/节 |
| 仅签自己的项目与二进制；对"修改的上游"有额外条件 | 我们是上游 fork 的整合（未见上游发布签名构建） | **存在被拒风险**，需如实申报并确认代码归属 |
| 申请结果由对方裁剪决定，无申诉机制 | — | 计划中保留 fallback |

来源：[SignPath Foundation 官网](https://signpath.org/)、[Terms](https://signpath.org/terms)。

### 1.3 实施计划

1. **P-Sign-1（1d）** 建立 GitHub Actions 发布工作流：Windows 构建（复用 `packaging/win-dist.ps1`，`ELECTRON_RUN_AS_NODE` 等环境变量固定）+ 产出校验和 + 上传 artifact。
2. **P-Sign-2（0.5d）** 补齐仓库材料：`docs/CODE-SIGNING-POLICY.md`（按官网固定措辞 + 团队角色 + 隐私政策链接）、README 增加"Code signing policy"小节、隐私政策（说明无自动外传、模型 key 仅本地）。
3. **P-Sign-3（0.5d）** 提交申请；获批后接 SignPath GitHub Action：`submit-signing-request` → 人工 approve → 下载签名产物。
4. **P-Sign-4（0.5d）** 验证：`Get-AuthenticodeSignature` 显示 `Valid`、时间戳有效；写入发布说明。
5. **Fallback**：若被拒 → 评估 **付费 OV/EV**（`packaging/sign.ps1` 已支持 thumbprint）或 **Azure Trusted Signing**（订阅制，需核实当期价格/资格）。**自签名仅内部使用**，不宣传为解决方案。

**验收**：安装包与主程序 `AuthenticodeStatus=Valid`；SmartScreen 不再提示"未知发布者"（新签名发布者首日仍可能出现"新发布者"低声誉提示，属微软声誉机制，会随下载量累积下降【事实，见 SmartScreen 文档】）。

---

## 2. 静默 / 批量导出完善（对应第 2 点）

### 2.1 现状（F2）

后端能力已具备（`output_path` 跳过另存为、批量任务、失败隔离、进度、覆盖策略、上限 100），**缺口在 UI 接通与项目留痕**。

### 2.2 计划

1. **P-Exp-1（1d）** 向导导出接入静默路径：
   - 在检查弹窗/导出按钮前先选输出目录（默认 `userData/exports/<项目名>/`，可改），调用 `exportWord({ output_path, overwrite? })`；
   - 成功后 `recordExport` 登记 `filePath`（现有逻辑已把文件路径、sha256、版本绑定写入 `bid_project_export`）；
   - 导出失败保留现有提示，不登记。
2. **P-Exp-2（1d）** 商机监测「批量导出」入口：
   - 项目多选 → 选择输出目录 → 逐个「确保工作区绑定（`ensureWorkspace`，受 H-3 守卫保护）→ 导出 → 登记 → 切回原项目」；
   - 复用 `exportWordBatch` 或逐项调用；展示每项成功/失败原因；**不能绕过项目绑定**（不能直接 `workspaceSlots.load` 项目槽位）。
3. **P-Exp-3（0.5d）** 冲突与覆盖策略 UI：目标已存在时让用户选"跳过/覆盖/重命名"。
4. **P-Exp-4（1d）** 回归用例：单项目静默导出落盘 + sha256；批量 3 项（成功/冲突/缺路径）失败隔离；进度事件；跨项目切换后产物各自绑定正确版本。

**验收**：向导导出不再弹另存为（可配置回退）；批量 3 项目全部落盘且各项目产物记录正确；失败项不中断。

---

## 3. `.doc/.wps` 健壮性与提示（对应第 3 点）

### 3.1 现状（F3）

已有：探测链、`LIBREOFFICE_REQUIRED_MESSAGE`、上传处提示与下载链接、`LIBREOFFICE_PATH` 覆盖、Word/WPS COM 回退。
缺口：启动/设置页无依赖状态；用户无法自定义路径（只能环境变量）；转换超时/重试/清理策略与 `.wps` 区分不明确；错误文案未按"缺组件 / 文件损坏 / 加密文档 / 转换失败"细分。

### 3.2 计划

1. **P-Doc-1（0.5d）** 设置页「文档解析组件」状态：显示检测到的 LibreOffice/Word/WPS 与路径；提供"自定义路径"（写入配置，替代环境变量）；一键打开官网下载。
2. **P-Doc-2（0.5d）** 错误分类：把 `documentParseErrors` 扩为 `office_missing / convert_timeout / convert_failed / encrypted_or_corrupt / unsupported_format`，各自给出下一步动作（下载/关闭已打开的 Office/另存为 docx）。
3. **P-Doc-3（0.5d）** 转换健壮性：超时（如 90s）+ 超时杀进程 + 临时文件清理；对 COM 转换失败做一次回退 LibreOffice；`.wps` 优先 WPS COM，明确提示。
4. **P-Doc-4（1d）** 测试：有 LibreOffice 环境（真实 `.doc` 两份，已通过）；模拟"无组件"（以配置禁用/剥离探测做测试钩子）验证提示；`.wps` 需用户提供 1 份样本（**决策项**）；加密/损坏文档各 1 份。

**验收**：无组件时上传即给出可操作提示（不抛原始异常）；有组件时 `.doc` 稳定转换；设置里能看到当前使用的转换器。

---

## 4. 敏感字段策略放宽（对应第 4 点）

### 4.1 现状（F4）

fail-closed 的代价：无密钥环（部分 Linux/精简系统）完全不能录入身份证号/银行账号，影响流畅使用。

### 4.2 计划

1. **P-Key-1（0.5d）** 配置项 `security.sensitiveStoragePolicy`：`encrypt-only`（严格） / `prefer-encrypt`（**默认**）：
   - `prefer-encrypt`：密钥环可用 → 加密；不可用 → 允许明文保存，但每次写入记录事件并在页面持续显示黄色警告条；首次保存弹一次确认。
   - `encrypt-only`：保持现在的拒绝行为。
2. **P-Key-2（0.5d）** 页面上增加策略切换（设置-安全），IPC 暴露策略读写。
3. **P-Key-3（0.5d）** 测试：无密钥环（测试运行时）下默认策略保存成功 + 产生警告事件；严格策略仍拒绝；有密钥环（Windows 打包产物）写入密文、读取明文；保存后数据库直查验证。

**验收**：默认策略下任何环境都可正常录入；严格模式可用；警告可见；数据库在有密钥环时确为 `enc:v1:` 密文。

---

## 5. 采集覆盖率与健壮性（对应第 5 点）

### 5.1 现状（F5/F6）

- 来源 3453，**有产出 1017（29%）**；启用源中 error 1707、needs_adapter 1642。
- 失败主因可分为：① 列表页无发布时间/选择器不匹配（~2368+1487 次）；② 需要专用接口或已改版（999 needs_adapter）；③ 连续失败熔断（424）；④ 网络/DNS/HTTP 错误（191+64+40+36+31+15+12+14…）；⑤ 被限流/封锁（blocked 76）。
- 现有能力：每源状态机（status/failures/retry_at）、冷却与 SSRF 防护、3 页/次、自建解析器 29 个、通用 HTML 解析、发现栏目页（discovery）、覆盖度统计字段（`coverage`）。

### 5.2 原则

**不写验证码/反爬绕过**（合规风险、且 SignPath 条款明确禁止破坏安全机制的软件）。提升覆盖率优先做"官方数据源适配 + 通用解析 + 渲染兜底 + 稳定性"。

### 5.3 分阶段计划

**阶段 A：可观测与分诊（1–2d）**
- 在现有 `collection_runs` 与 `workbench_sources` 基础上，输出按省/行业/解析器/失败类型的覆盖率报表（只读 SQL + 工作台页）；
- 对 1642 个 `needs_adapter` 做抽样（30 个）人工/半自动分诊：JS 渲染 / 接口变化 / 需登录 / 已关闭 / 反爬；得到**优先级排序**。
- 验收：一张"失败原因 × 可修性"表，明确先修哪 50 个高价值来源。

**阶段 B：通用声明式适配器（3–5d）**
- 给引擎加"站点规则"配置（JSON/YAML：列表 URL、分页参数、条目选择器或 JSON 路径、标题/时间/链接字段、详情页规则），不改代码即可接入；
- 规则支持"查找替代"（多个候选选择器逐个尝试），并在解析失败时记录命中的规则段，便于修；
- 复用现有试采/手动采集入口（以 `api.py` 实际路由为准）；规则版本化（规则变更可回滚）。
- 验收：从 1642 个 needs_adapter 中挑选 20 个高价值站点，用声明式规则接入并试采成功 ≥10 个。

**阶段 C：渲染兜底（3–4d）**
- 对确认是 JS 渲染的站点，引入**可选**无头浏览器采集（优先 Playwright + 系统/独立 Chromium；打包体积与离线安装策略另评估），仅用于 needs_adapter 且非登录站点；
- 与 requests 分离的进程/线程隔离、超时与资源回收；
- 验收：5 个已知 JS 渲染站点采集成功，且不影响普通来源耗时。

**阶段 D：网络健壮性（2–3d）**
- 传输层改进：按 host 限速、指数退避 + 抖动、`Retry-After` 解析、429/403/412 分类计数、代理配置（系统/手动）、连接复用；
- 失败熔断策略参数化（现有"连续失败"→ 指数延长冷却，成功后恢复）；
- 记录每次运行耗时与状态码，支持按来源查看。
- 验收：模拟 429/超时/5xx 注入测试通过；连续失败后冷却生效并自动恢复。

**阶段 E：开源项目选型评估（PoC，1–2d）**
- 候选（均需实测后结论，不预设采用）：`Scrapy`（成熟调度/重试/中间件）、`Playwright`（渲染）、`Crawl4AI`（LLM 友好抽取）、`Trafilatura`（正文抽取）、`feedparser`（RSS/Atom）；对比维度：体积/离线打包、Python 版本、许可证、与我们现有规则的复用成本。
- 产出：一份 PoC 记录（是否引入、引入哪个、替代哪些自研部分），**不达标就不引入**。

**目标（验收指标，需 90 天观察，不承诺）**：
- 有产出来源数 1017 → ≥1500；
- needs_adapter 1642 → 下降 ≥30%；
- 单轮采集成功率 `success/(success+error)` 583/3944 → ≥35%（排除 blocked 后）；
- 采集耗时 P95 不显著上升（记录基线）。

> 说明：这些是**目标值**，受目标网站的改版/反爬影响，需按阶段复盘；不把它写成承诺。

---

## 6. 未验证项补齐（对应第 6 点）

| 项目 | 现状 | 计划 | 所需条件 |
|---|---|---|---|
| 模型类任务回归 | 未重跑（会消耗额度） | 用固定小样本（`tender-v5.docx` + `silent-export.docx`）跑：解析 → 目录 → 全局事实 → 正文（1–2 节即可）→ 查重 → 暗标 → 废标项；记录 each 的 status/token/耗时/输出片段，形成"模型冒烟"脚本 | 用户授权消耗额度（当前配置 deepseek-flash，成本需估算） |
| H-3 真实并发 | 仅静态+单元 | 启动查重任务（running 期间）调用 `ensureWorkspace(另一项目)`，断言 `WORKSPACE_SWITCH_BUSY`；任务结束后再切换成功 | 本机即可（查重本地解析，不耗模型） |
| N-3 存档端到端 | 仅代码与 UI 置灰 | 临时项目绑定槽位 → 存档页载入（应被拒）→ 非项目槽位载入（应成功且 current 清空）→ 切回项目 | 本机即可（用临时项目/槽位，结束清理） |
| 多标段 | 无真实样本 | 造一份 2 标段招标文件（或用户提供真实多标段）；跑标段提取/选择/解析，验证 `bidSections` 与项目绑定 | 样本（可用 docx 构造） |
| macOS / Linux | 未验证 | GitHub Actions matrix 跑 `npm run build` + 单测；Runtime 验证需 mac/linux 环境（本地无） | CI（免费） |
| `.wps` | 未验证 | 用户提供 1 份 `.wps` 样本；配合 WPS/LibreOffice 转换验证 | 样本 |

**验收**：每项产生"可复现脚本 + 结果记录"，并更新 `docs/TEST-REPORT.md` 的"未验证"清单。

---

## 7. 列表刷新与风险补全优化（对应第 7 点）

### 7.1 商机列表刷新（F9）

1. **P-UI-1（0.5d）** 标题栏加「刷新」按钮（立即 `loadProjects` + `loadNotices`），保留 focus 刷新；
2. **P-UI-2（0.5d）** 可选自动刷新：设置里 `商机自动刷新间隔`（关/30s/60s，默认关）；启用时只用聚合接口 `listWithSummary`，避免 4×N。
3. 验收：点刷新后新增项目/公告出现；开启自动刷新 60s 内出现。

### 7.2 风险补全（F9）

1. **P-Gap-1（1d）** 处置记录表：`clause_gap_disposition`（project_id, clause_id, status: confirmed/ignored/added_to_checklist, note, decided_at）；UI 每条漏项可标「已核对/忽略/加入核对清单」；
2. **P-Gap-2（0.5d）** 「加入核对清单」导出 Markdown/复选清单（不自动写入招标文件，保持"提示非判定"）；
3. **P-Gap-3（0.5d）** 文案显式标注"提示，不是判定"，并统计已处置数量。
4. 验收：处置状态持久化；再次分析不重复提示已忽略项（或折叠显示）。

---

## 8. 模型接入完善与国内主流支持（对应第 8 点）

### 8.1 现状（F7）

- 文本：OpenAI 兼容协议为主，预设 6 家（含官方/自有中转）；当前配置 DeepSeek。
- 图片：OpenAI 兼容（含官方/中转/火山/自定义/ComfyUI）+ Google AI Studio 专有分支。
- 设置页已有"获取模型列表 / 测试连接"按钮（见截图），但 provider 定义写死在 `configStore.cjs`，新增服务商需改代码。

### 8.2 计划

**阶段 1：Provider 注册表（2–3d）**
- 把 provider 定义抽到外部 JSON（`providers.json`，签名/校验后随包 + 可热更新）：base_url、协议类型（openai/自定义）、鉴权方式、默认模型、能力（流式/工具调用/视觉/JSON/reasoning）、模型列表端点；
- 去掉 `configStore.cjs` 里写死的 provider 分支；`aiService` 按"协议适配器"调用（OpenAI Chat Completions 为主，保留 Google 图片分支与 official 特殊 headers）。
- 验收：新增一个 provider 只改 JSON 不改代码；现有 6 家文本 + 7 家图片全部回归通过。

**阶段 2：国内主流服务商接入（逐家 PoC 后列清单，4–6d）**
候选（**每家先按官方文档核实 base_url、协议、模型名与参数差异，再做连通性 PoC；不预写不验证的 endpoint**）：
- 文本：DeepSeek（已有）、火山方舟/豆包（已有）、阿里云百炼·通义千问、智谱 GLM、月之暗面 Kimi、百度千帆、腾讯混元、MiniMax、SiliconFlow；
- 图片：通义万相（DashScope）、火山 Seedream（已有）、智谱 CogView、MiniMax 图像、SiliconFlow 图像、ComfyUI（本地，已有）；
- 每家验收：连接测试 + 列模型 + 一次真实对话（含 system/user）+ 一次流式（若支持）+ 一次结构化 JSON；图片：一次生成 + 落地文件；记录官方文档链接与差异点。
- **注意**：部分国产服务商是"OpenAI 兼容"（可直接走统一适配器），部分有专有协议（如 DashScope 原生、百度千帆旧版），由 PoC 决定是否需要独立适配器。

**阶段 3：健壮性（3–4d）**
- 统一错误分类（401 key 无效 / 403 / 404 模型不存在 / 429 限流 / 5xx 服务端 / 超时 / 内容审核 / 网络）；界面给出下一步动作；
- 重试：仅对 429/5xx/网络超时（指数退避，2 次），401/403/404 不重试；
- 超时：连接/读取分别超时；流式中断处理；
- 模型能力缓存与回退链（主子模型失败可按配置切备用，如 DeepSeek → 通义）；
- 按任务覆写模型（解析/目录/正文/检查分别配置）；
- token/费用统计（已有 `developerTokenStats`？复核接入）与按任务显示；
- 密钥安全：`api_key` 存储若为明文则改为 safeStorage（先核实当前存储位置与形式）；
- 月度模型冒烟：固定小样本脚本（与第 6 点共用）。
- 验收：注入 401/429/超时模拟，行为符合预期；回退链切换生效。

### 8.3 验收总表（模型）

| 项 | 验收 |
|---|---|
| 文本 provider | 6 现有 + 新增国产（至少 5 家）连通；连接测试返回模型列表 |
| 图片 provider | 现有 + 新增（至少 3 家）一次出图成功并落盘 |
| 健壮性 | 401 不重试；429/5xx 退避重试；超时可控 |
| 回归 | 模型冒烟脚本通过（解析/目录/正文/检查） |

---

## 9. 优先级与排期建议

按"风险 × 价值 × 依赖"排序（人日）：

| 阶段 | 内容 | 估算 | 依赖 |
|---|---|---|---|
| S1 | H-3 并发 + N-3 端到端 + 列表刷新/风险补全小项（低风险、立即验证） | 2–3d | 无 |
| S2 | 静默/批量导出 UI 接通 | 2.5–3.5d | 无 |
| S3 | `.doc/.wps` 健壮性 + 敏感字段策略放宽 | 2–2.5d | 无 |
| S4 | 签名：CI 构建 + 政策文档 + 申请 | 2.5d + 等待审批 | GitHub 仓库管理权限 |
| S5 | 模型 provider 注册表 + 国内接入 + 健壮性 | 8–12d | 各厂商 API key（用户提供/申请） |
| S6 | 采集：可观测 → 声明式适配 → 渲染兜底 → 健壮性 → 选型 | 10–16d | 需要可联网实测环境 |
| S7 | 模型类任务冒烟 + 多标段 + `.wps` + CI matrix | 3–5d | 用户授权额度 / 样本 / CI |

**建议顺序**：S1 → S2 → S3 → S4（提交申请后并行 S5/S6）→ S5 → S6 → S7。
每阶段结束更新 `docs/TEST-REPORT.md` 与验收记录；模型回归只在用户确认额度后执行。

---

## 10. 需要你拍板的 5 件事

1. **签名申请**：是否同意我准备 `CODE-SIGNING-POLICY.md` + GitHub Actions 构建工作流并提交 SignPath 申请？（被拒则走付费 OV/EV，需你决定预算）
2. **模型回归额度**：是否授权用当前 DeepSeek 配置跑一次固定小样本的完整模型链路（预计消耗少量 token）？
3. **敏感字段默认策略**：默认 `prefer-encrypt`（无密钥环允许明文 + 警告）还是保持 `encrypt-only`？（按你的第 4 点，我默认按 `prefer-encrypt` 设计）
4. **新增模型服务商范围**：第 8 点的候选清单里，哪些是你优先要的？（都需要对应 API key 才能实测）
5. **`.wps` 与多标段样本**：能否各提供 1 份样本？否则 `.wps` 验证只能标"未验证"。

---

## 11. 明确不做 / 边界

- 不写验证码/反爬绕过；不做违反网站条款的抓取。
- 不修改 `vendor/monitor` 上游业务逻辑（季度 rebase 基线）；采集增强优先放在壳侧/可配置规则层；如需改引擎，按"上游补丁 + 记录"流程。
- macOS/Linux 仅做 CI 构建与单测，不做运行时验证（除非提供环境）。
- 模型服务商接口以官方文档与实测为准，**未 PoC 的 endpoint 不写进代码**。
- 本计划中的目标数值（覆盖率、成功率）是目标，不是承诺。
