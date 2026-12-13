<#
.SYNOPSIS
    对已构建的 Windows 安装包与主程序做 Authenticode 代码签名（需已取得代码签名证书）。

.DESCRIPTION
    2023-06-01 起 CA/B 论坛要求所有 OV/EV 代码签名私钥必须存放在硬件加密模块：
    - USB token（SafeNet eToken / Thales 等）：安装供应商驱动后证书出现在系统「个人」证书库，
      用本脚本的 -SignThumbprint 即可（私钥不离开硬件）。
    - DigiCert KeyLocker / Azure Artifact Signing 云 HSM：请用其官方工具签名，本脚本不适用。

    签名两个目标：
      1) release/win-unpacked/蚁创云智慧标书系统.exe（主程序，可执行文件图标与元数据所在）
      2) release/AntsClouds-<version>-win-x64.exe（安装包）

    用法第一步（拿到证书后）先找指纹：
      Get-ChildItem Cert:\CurrentUser\My | Where-Object { $_.HasPrivateKey } | Select Subject, Thumbprint

    示例：
      pwsh -File packaging/sign.ps1 -SignThumbprint "AB12..." -TimestampUrl "http://timestamp.digicert.com"

.PARAMETER SignThumbprint
    证书 SHA1 指纹（证书须已装入当前用户「个人」证书库且含私钥）。

.PARAMETER TimestampUrl
    时间戳服务器，默认 DigiCert SHA256 RFC3161 时间戳。
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$SignThumbprint,
    [string]$TimestampUrl = 'http://timestamp.digicert.com'
)

$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot
$ReleaseDir = Join-Path $RepoRoot 'client\release'
if (-not (Test-Path $ReleaseDir)) { throw "找不到发布目录：$ReleaseDir" }

# ---- 定位 signtool.exe ----
$signtool = $null
$kitRoots = @(
    "${env:ProgramFiles(x86)}\Windows Kits\10\bin",
    "$env:ProgramFiles\Windows Kits\10\bin"
)
foreach ($root in $kitRoots) {
    if (Test-Path $root) {
        $candidate = Get-ChildItem $root -Recurse -Filter 'signtool.exe' -ErrorAction SilentlyContinue |
            Where-Object { $_.FullName -match '\\x64\\' } |
            Sort-Object FullName -Descending |
            Select-Object -First 1
        if ($candidate) { $signtool = $candidate.FullName; break }
    }
}
if (-not $signtool -and (Get-Command signtool.exe -ErrorAction SilentlyContinue)) {
    $signtool = (Get-Command signtool.exe).Source
}
if (-not $signtool) {
    throw '未找到 signtool.exe。请安装 Windows SDK（Windows Kits\10\bin\x64\signtool.exe）后重试。'
}
Write-Host "signtool: $signtool"

# ---- 确认证书可用 ----
$cert = Get-ChildItem Cert:\CurrentUser\My -ErrorAction SilentlyContinue |
    Where-Object { $_.Thumbprint -eq $SignThumbprint -and $_.HasPrivateKey } |
    Select-Object -First 1
if (-not $cert) {
    throw "未在「当前用户\个人」证书库找到指纹 $SignThumbprint 且含私钥的证书。请先安装 USB token / 导入证书。"
}
Write-Host "证书: CN=$($cert.Subject)"

# ---- 待签名文件 ----
$targets = @()
$mainExe = Get-ChildItem (Join-Path $ReleaseDir 'win-unpacked\*.exe') -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -notmatch '^Uninstall' }
$targets += ($mainExe | Select-Object -ExpandProperty FullName)
$targets += (Get-ChildItem (Join-Path $ReleaseDir 'AntsClouds-*.exe') -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -notmatch '__uninstaller' } |
    Select-Object -ExpandProperty FullName)

if ($targets.Count -eq 0) {
    throw '未找到可签名文件。请先运行 packaging/win-dist.ps1 产出安装包。'
}

foreach ($file in $targets) {
    Write-Host "签名: $file"
    & $signtool sign `
        /sha1 $SignThumbprint `
        /fd SHA256 `
        /tr $TimestampUrl `
        /td SHA256 `
        /v `
        $file
    if ($LASTEXITCODE -ne 0) {
        throw "签名失败（exit $LASTEXITCODE）：$file"
    }
}

Write-Host ''
Write-Host '签名完成。可用 Get-AuthenticodeSignature 校验：' -ForegroundColor Green
foreach ($file in $targets) {
    $sig = Get-AuthenticodeSignature $file
    Write-Host ("  {0} -> {1}" -f (Split-Path $file -Leaf), $sig.Status)
}

# 提示 SmartScreen 信誉需下载量累积，首次分发仍可能提示「更多信息」。
Write-Host '注意：新证书签名后 SmartScreen 信誉需下载量积累；若客户仍见「未知发布者」，选 OV 并已签名后通常需数日到数周累积信誉。'
