# 隐私政策 / Privacy policy

适用范围：蚁创云智慧标书系统（AntsClouds Bidding System）桌面客户端。生效日期：2026-12-16。

## 一句话

**本程序默认不向项目维护者或任何第三方服务器上报数据。** 网络通信只发生在下列
"为了完成用户请求"的场景，或者用户主动配置的服务上。

## 本地数据

所有业务数据都在本机：

- 工作区与数据库：`%APPDATA%\蚁创云智慧标书系统\`（SQLite、招标文件、导出的标书等）。
- 监测引擎数据库与配置：`%APPDATA%\蚁创云智慧标书系统\bidmonitor\`。
- 模型 API Key、Base URL、服务商配置：本机用户配置文件（`%APPDATA%\蚁创云智慧标书系统\user_config.json`）。

这些数据不会自动上传。删除本程序的用户数据目录即可清除本地数据。

## 网络通信场景

| 场景 | 目标 | 何时发生 | 发送内容 |
| --- | --- | --- | --- |
| 文本/图像模型调用 | 用户自行配置的服务商端点（如 DeepSeek、火山方舟、Google AI Studio、自定义 OpenAI 兼容地址、本地 ComfyUI 等） | 用户发起需要模型的解析/生成/检查任务，或点击"测试连接" | 任务所需的文本/图片与参数，以及你的 API Key（发送给该服务商） |
| 官方账户与官方模型 | `v3.yibiao.pro`（官方账户、官方模型通道） | 仅当用户在设置中选择官方账户/官方模型服务商并使用 | 账户登录信息与该次模型请求内容 |
| 检查更新 | GitHub Releases API（`api.github.com`、`github.com`） | 启动检查更新/用户点击检查更新时 | 当前版本号与平台信息（GitHub 的标准访问日志） |
| 招标公告采集 | 公开招投标网站（各省市公共资源交易平台、政府采购网等，来源清单随引擎内置/用户新增） | 监测引擎按计划采集或用户手动触发时 | 公开页面的 HTTP 请求（不发送本机文件/密钥） |
| 可选第三方服务 | MinerU 文档解析、Parallel 搜索等（由用户在设置中选择/启用） | 仅当用户选择该提供方并触发相应功能时 | 该功能所需的文件/查询内容，具体见对应服务方的隐私政策 |
| 远端公告/广告/使用统计 | 本整合版本中**已停用**：公告获取返回空、广告不拉取、AI 请求统计不发送 | 不联网 | 无 |
| 模型信息在线查询、插件市场/下载上报、打赏/支付 | **已停用**：客户端不再配置或访问这些上游端点；analytics Worker 的公开 `/model-info`、`/plugins`、`/plugins/download` 路由已下线（返回 404），仅保留带 `ADMIN_TOKEN` 的后台管理与内部定时任务 | 不联网 | 无 |

> 说明：官方通道和用户配置的模型服务均由用户自行选择；调用时发送的数据受对应服务商
> 隐私政策约束，本软件不代理、不转售模型额度。

## 我们不收集

- 不自动上传工作区文件、招标文件内容、标书正文、资信库资料。
- 不收集设备指纹、不内嵌崩溃上报、不内置统计 SDK。
- 不读取与本软件功能无关的本地文件。

## 用户控制

- 模型服务商、Base URL、API Key 由用户配置，可随时清空或切换。
- 监测来源可启用/禁用；可停止引擎。
- 不启用任何模型服务时，软件可作为本地文档处理工具离线使用（自动更新检查可忽略）。
- 卸载程序会移除安装目录；本机 `%APPDATA%\蚁创云智慧标书系统` 中的用户数据需自行删除。

## 敏感字段

- 身份证号、银行账号等敏感字段默认优先用系统密钥环加密存储（Windows 为 DPAPI）。
  系统没有可用密钥环时，默认改为明文存储并界面提示；可在设置中切换为"严格加密"
  （此时没有密钥环将拒绝保存这些字段）。
- 本机配置文件里的 API Key 目前以配置文件形式保存（未加密），请保护好本机账户与磁盘；
  后续版本计划迁移到系统密钥环。

## 联系与变更

- 项目仓库：<https://github.com/antcloudsman/AntsCloudsBidding>
- 政策变更会随版本更新写入本文件与仓库提交记录。

---

This program will not transfer any information to other networked systems unless specifically
requested by the user or the person installing or operating it (for example: calling the
model API the user configured, crawling the public procurement sites the user enabled, or
checking GitHub releases for updates). This policy describes those transfers.
