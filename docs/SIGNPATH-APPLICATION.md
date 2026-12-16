# SignPath 免费签名申请：准备清单与步骤

> 依据：SignPath Foundation 官方 [Terms](https://signpath.org/terms.html) 与
> [GitHub 集成文档](https://docs.signpath.io/trusted-build-systems/github)（2026-12-16 核对）。
> 申请由仓库管理员（GitHub `antcloudsman`）在 <https://signpath.org/apply> 提交；本仓库已完成
> 代码侧准备（政策文档、隐私政策、CI 工作流、制品配置模板）。

## 1. 已准备好的仓库材料

| 材料 | 位置 | 说明 |
| --- | --- | --- |
| Code signing policy | [docs/CODE-SIGNING-POLICY.md](CODE-SIGNING-POLICY.md) + README「Code signing policy」节 | 含官方要求的固定声明、团队角色、隐私链接 |
| 隐私政策 | [docs/PRIVACY.md](PRIVACY.md) | 逐项列出所有联网场景（含已停用的上报） |
| 签名工作流 | `.github/workflows/sign-windows.yml` | 手动触发：GitHub 托管 runner 构建 → 上传 Actions artifact → 提交 SignPath → 人工审批 → 校验签名 → 可发 Release |
| 制品配置模板 | [docs/SIGNPATH-ARTIFACT-CONFIG.xml](SIGNPATH-ARTIFACT-CONFIG.xml) | 安装包 EXE + 应用主程序 EXE 的 `<zip-file>` 根，带产品名/版本元数据约束 |
| 本地签名脚本 | `packaging/sign.ps1` | 取得自有 OV/EV 证书时使用（不走 SignPath 时） |

## 2. 申请前要确认/补齐的检查项

- [ ] **许可证**：整体 AGPL-3.0（OSI 认可），**无商业双授权**；确认仓库文档中没有"付费版/商业授权"表述。
- [ ] **无专有组件**：随包只有 OSS（Electron/Chromium、Node、原生库、openxmlhelper、agent-tools、
      整合的 OpenBidKit/BidMonitor 代码）。LibreOffice 未随包。可另外准备 SBOM/第三方清单。
- [ ] **项目归属**：仓库归 `antcloudsman`；上游整合关系在 [NOTICE](NOTICE) 与 README 说明。
      SignPath 对"修改的上游 OSS"有额外条件（上游需发布签名构建、用 fork、release 分支基于上游已签名分支等），
      **这是最可能被拒的点**；申请时应如实说明这是 fork 整合及我们的改动范围。
- [ ] **活跃维护/已发布/有文档**：GitHub Releases 已有发布；README 描述功能。
- [ ] **团队角色与 MFA**：在 SignPath 组织内分配 Author/Reviewer/Approver；所有成员开 MFA。
      （当前 Approver 仅为仓库所有者 `antcloudsman`，见签署政策。）
- [ ] **Code signing policy 用词**：README 与下载/发布页出现 "Code signing policy"，并包含
      `Free code signing provided by SignPath.io, certificate by SignPath Foundation` 原句（已写入）。
- [ ] **隐私政策**：安装时/项目主页可见；若存在自动外传数据的特性，必须能关闭。
      当前版本：AI 请求统计、远端公告、侧栏广告均**已停用**（代码中显式置空/空列表）。
- [x] **已签名二进制元数据**：SignPath 要求制品配置里设置并强制 product name/version 等属性。
      已在 `packaging/win-dist.ps1` 的 rcedit 步骤补 `--set-version-string OriginalFilename`（改为应用名），
      下次打包后生效；CI 侧（electron-builder 直接构建）的元数据需在首次申请前打印核对。
- [ ] **系统变更/卸载**：NSIS 安装包提供卸载入口；无静默修改系统配置的特性。

## 3. 获批后的配置步骤

1. SignPath 组织 → 创建 Project（GitHub.com connector），关联本仓库；安装
   [SignPath GitHub App](https://github.com/apps/signpath)（审计/权限需要）。
2. 创建 Signed policy（如 `release-signing`）与 Artifact configuration（导入
   docs/SIGNPATH-ARTIFACT-CONFIG.xml，并按实际产物调试）。
3. 在 GitHub 仓库 Settings → Secrets and variables 配置：
   - Secret `SIGNPATH_API_TOKEN`（submitter 权限）
   - Variable `SIGNPATH_ORGANIZATION_ID`、`SIGNPATH_PROJECT_SLUG`、
     `SIGNPATH_SIGNING_POLICY_SLUG`（可选 `SIGNPATH_ARTIFACT_CONFIGURATION_SLUG`）
4. 运行 Actions → **Sign Windows (SignPath)** → 填 tag（可选 publish）。
5. Approver 在 SignPath 网页人工批准 → 工作流下载已签名产物并校验
   （`Get-AuthenticodeSignature` 必须 `Valid`）→ 上传 artifact / Release。
6. 把该工作流接入正式发布流程（`release.yml` 的 build-windows 在签名前上传制品、签名后再上传 Release），
   或直接用本工作流发布签名版；两者不要并行。

## 4. 费用与备选

- SignPath Foundation：免费（需通过审核，审核可能拒绝；已有 OSS 项目被拒的先例）。
- 被拒后的备选：付费 OV/EV 代码签名证书（`packaging/sign.ps1 -SignThumbprint <指纹>` 已支持）、
  或 Azure Trusted Signing（订阅制）。
- **自签名证书对 SmartScreen 与未签名等效**（微软文档），仅可用于内部测试，不作为对外方案。

## 5. 申请表单要点（可直接使用）

- 项目名：AntsClouds Bidding System（蚁创云智慧标书系统）
- 仓库：https://github.com/antcloudsman/AntsCloudsBidding
- 许可证：AGPL-3.0（OSI 认可，无商业双授权）
- 发布页：GitHub Releases
- Code signing policy 链接：`https://github.com/antcloudsman/AntsCloudsBidding#code-signing-policy`
- 隐私政策链接：`https://github.com/antcloudsman/AntsCloudsBidding/blob/main/docs/PRIVACY.md`
- 签名对象：Windows x64 安装包与应用主程序 EXE（由 GitHub Actions 从本仓库源码构建）
- 团队角色：Author/Reviewer/Approver = `antcloudsman`（仓库所有者，已启用 MFA）
- 构建方式：GitHub 托管 runner；制品通过 `actions/upload-artifact` 上传后提交签名
