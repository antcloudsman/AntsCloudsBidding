# Code signing policy

This project **is seeking free code signing through [SignPath Foundation](https://signpath.org/)**
(application pending). Once approved:

> Free code signing provided by [SignPath.io](https://about.signpath.io), certificate by
> [SignPath Foundation](https://signpath.org).

Until then, Windows installers are **unsigned** and Windows may show the "unknown publisher"
prompt. Every release also publishes SHA-256 checksums so users can verify what they downloaded.
See [docs/BUILD.md](BUILD.md) §7 for the local signing procedure (`packaging/sign.ps1`).

## What is signed

| Artifact | Signed | Built by |
| --- | --- | --- |
| Windows NSIS installer (`AntsClouds-*-win-x64.exe`) | Yes (once approved) | GitHub Actions, `sign-windows.yml` |
| Windows app executable (`蚁创云智慧标书系统.exe`) | Yes (once approved) | GitHub Actions, `sign-windows.yml` |
| Portable ZIP (contains the signed app executable) | Covered via its signed executable | GitHub Actions |
| macOS / Linux artifacts | Not covered by this policy | GitHub Actions |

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

1. A release tag (`v*`) or manual `sign-windows.yml` run builds the Windows artifacts on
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
