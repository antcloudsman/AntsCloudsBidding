# Code signing policy

## Current status: signing paused (unsigned releases)

**代码签名当前暂缓（unsigned）。** 经确认，现阶段所有 Windows / macOS 发布产物均为未签名构建，
`release.yml` 显式设置 `CSC_IDENTITY_AUTO_DISCOVERY=false` 且不再调用 `sign-windows.yml`。
用户在 Windows/macOS 上可能看到"未知发布者 / 无法验证开发者"提示，这是已知且已接受的临时状态。

完整性校验：每次发布由各构建 job 生成校验和并上传到同一 GitHub Release：

- `SHA256SUMS-windows-x64.txt`：Windows NSIS 安装包（`*.exe`）、便携 ZIP（MSI 当前暂不发布，因 WiX 1252 无法编码中文产品名）；
- `SHA256SUMS-macos-x64.txt` / `SHA256SUMS-macos-arm64.txt`：对应架构的 DMG 与 ZIP。

下载后校验：Windows（Git Bash）`sha256sum -c SHA256SUMS-windows-x64.txt`；macOS
`shasum -a 256 -c SHA256SUMS-macos-arm64.txt`。校验和只证明文件与发布时一致，不替代代码签名。

未来启用入口（用户批准后）：保留的手工工作流 `.github/workflows/sign-windows.yml`（SignPath）与
`packaging/sign.ps1`（本地证书），届时需从 `release.yml` 移除 unsigned 开关并恢复签名发布步骤。
`sign-windows.yml` 当前未启用（仅 `workflow_dispatch`，不随 tag 自动运行），其构建/校验目标只有 NSIS 安装包与主程序 EXE：**不构建 MSI、不校验 `*.msi`**（MSI 暂不发布，待修复 WiX 1252 中文产品名编码后再纳入）。

## SignPath application (future entry, paused)

This project **intends to seek free code signing through [SignPath Foundation](https://signpath.org/)**
(application paused with signing). Once approved and re-enabled:

> Free code signing provided by [SignPath.io](https://about.signpath.io), certificate by
> [SignPath Foundation](https://signpath.org).

Windows and macOS artifacts are currently **unsigned**; see the status section above. Every release
publishes SHA-256 checksums (`SHA256SUMS-*.txt`) so users can verify what they downloaded.
See [docs/BUILD.md](BUILD.md) §7 for the future local signing procedure (`packaging/sign.ps1`).

## What is signed

| Artifact | Signed | Built by |
| --- | --- | --- |
| Windows NSIS installer (`AntsClouds-*-win-x64.exe`) | Yes (once approved) | GitHub Actions, `sign-windows.yml` |
| Windows app executable (`蚁创云智慧标书系统.exe`) | Yes (once approved) | GitHub Actions, `sign-windows.yml` |
| Windows portable ZIP | Currently unsigned | GitHub Actions, `release.yml` |
| macOS artifacts (DMG/ZIP, x64 & arm64) | Not signed (signing paused); integrity via `SHA256SUMS-macos-*.txt` | GitHub Actions, `release.yml` |
| Linux artifacts | Not covered by this policy | — |

Brand note: all Windows installers (NSIS / ZIP; MSI temporarily not published) now use the `client/package.json` brand
(`蚁创云智慧标书系统` / publisher `AntsClouds contributors`); the previous MSI-only upstream brand
override (`OpenBidKit_Yibiao` / `mark`) has been removed from `release.yml` and `sign-windows.yml`.

Third-party OSS components bundled with the app (Electron/Chromium, Node.js, native
libraries, the vendored OpenBidKit and BidMonitor-AI code) are included as System Libraries
under their own open-source licenses; they are not separately signed with this project's
certificate. See [NOTICE](../NOTICE).

## Team roles

SignPath Foundation requires clearly assigned roles and multi-factor authentication for all
team members with access to SignPath and the source repository.

| Role | Responsibility | Members |
| --- | --- | --- |
| Authors / Committers | Modify source code without additional review | [antcloudsman](https://github.com/antcloudsman) (repository owner) |
| Reviewers | Review changes proposed by non-committers (pull requests) | [antcloudsman](https://github.com/antcloudsman) |
| Approvers | Approve each SignPath signing request for a release | [antcloudsman](https://github.com/antcloudsman) |

> MFA is required on GitHub and SignPath for all members listed above.
> Additional maintainers will be added here before being granted commit or signing rights.

## Signing process

0. (Future, after signing is re-enabled) A release tag (`v*`) or manual `sign-windows.yml` run builds the Windows artifacts on
   GitHub-hosted runners from the tagged commit.
2. Unsigned artifacts are uploaded as a GitHub Actions artifact and submitted to SignPath
   (`signpath/github-action-submit-signing-request`).
3. An **Approver** manually approves the signing request in SignPath.
4. Signed artifacts are downloaded, verified with `Get-AuthenticodeSignature` (`Valid`), and
   attached to the GitHub release.
5. The release notes state which artifacts are signed.

## Verification

After signing, verify with PowerShell:

```powershell
Get-AuthenticodeSignature .\AntsClouds-0.1.0-win-x64.exe | Format-List Status, SignerCertificate, TimeStamperCertificate
```

Expected: `Status: Valid`, signer `SignPath Foundation`, with a timestamp.

## Privacy

See [docs/PRIVACY.md](PRIVACY.md).

*This policy is based on the [SignPath Foundation conditions](https://signpath.org/terms.html)
(checked 2026-12-16). If the application is not accepted, this file and README will be updated
to state that releases are unsigned.*
