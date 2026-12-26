# 镜像同步 Workflow 凭据配置（Sync Code to Mirrors）

`Sync Code to Mirrors` 会把本仓库同步到 Gitee 与 AtomGit。当前仓库的 GitHub Actions
Secrets/Variables 中尚未配置镜像凭据，因此工作流会：

- 在缺少凭据时输出 `::notice` 并安全跳过对应同步步骤（工作流成功，不再每个 push/PR 报红）；
- 一旦凭据配置完整，就自动恢复执行实际同步（若配置错误/过期仍会失败并暴露真实错误）。

## 必需配置

在 GitHub 仓库 `Settings → Secrets and variables → Actions` 配置：

| 类型 | 名称 | 说明 |
| --- | --- | --- |
| Secret | `GITEE_ACCESS_TOKEN` | Gitee 私人令牌，需有对应仓库的推送/镜像触发权限 |
| Variable | `GITEE_OWNER` | Gitee 命名空间/用户名，例如 `antcloudsman` 或组织名 |
| Variable | `GITEE_REPO` | Gitee 镜像仓库名（需已在 Gitee 配置 Pull Remote Mirror） |
| Secret | `ATOMGIT_ACCESS_TOKEN` | AtomGit 访问令牌，需有目标仓库推送权限 |
| Variable | `ATOMGIT_OWNER` | AtomGit 命名空间/用户名 |
| Variable | `ATOMGIT_REPO` | AtomGit 镜像仓库名 |

注意：
- Gitee 的 `remote_mirror/pull` API 只会触发 Gitee 仓库已配置的 Pull Remote Mirror；
  若仓库未配置镜像，即使 token 正确也会返回 API 错误。
- AtomGit 同步脚本会把 GitHub 的全部分支与标签强制推到
  `https://atomgit.com/<owner>/<repo>.git`，目标仓库和 token 必须提前存在。
- 任何 token 都只保存为 GitHub Actions Secret，不写入代码、日志、文档或提交历史。

## 配置命令（需要管理员权限；token 请从安全渠道输入，不要写入脚本历史）

```bash
gh secret set GITEE_ACCESS_TOKEN --repo antcloudsman/AntsCloudsBidding
gh variable set GITEE_OWNER --repo antcloudsman/AntsCloudsBidding --body "<gitee-owner>"
gh variable set GITEE_REPO --repo antcloudsman/AntsCloudsBidding --body "<gitee-repo>"
gh secret set ATOMGIT_ACCESS_TOKEN --repo antcloudsman/AntsCloudsBidding
gh variable set ATOMGIT_OWNER --repo antcloudsman/AntsCloudsBidding --body "<atomgit-owner>"
gh variable set ATOMGIT_REPO --repo antcloudsman/AntsCloudsBidding --body "<atomgit-repo>"
```

配置完成后可手动验证：

```bash
gh workflow run sync-mirrors.yml --repo antcloudsman/AntsCloudsBidding --ref main
gh run list --repo antcloudsman/AntsCloudsBidding --workflow sync-mirrors.yml --limit 3
```

## 当前状态（2026-12-26）

- 仓库 Actions Secrets 列表为空、Variables 列表为空（`gh secret list` / `gh variable list` 均无输出）；
- 本机没有 Gitee/AtomGit token（只有 GitHub 凭据）；
- 因此无法凭空创建外部平台 token：工作流已改为“缺凭据时跳过并提示”，
  需要仓库管理员在 GitHub 设置页/通过 `gh secret set` 注入上述 Secret 与 Variable 后才真正执行镜像同步。
