<#
.SYNOPSIS
    在「未提权」的 Windows 机器上产出与 npm run dist:win 等价的正式安装包。

.DESCRIPTION
    npm run dist:win 的最后一步 electron-builder 默认会下载 winCodeSign 工具链。
    该归档内含 macOS 符号链接，未提权的账户无法创建符号链接，解包报
        ERROR: Cannot create symbolic link ... darwin\10.12\lib\libcrypto.dylib
    且其缓存目录名每次运行都随机（实测 552081943 / 578623487 / 825597771 / 456652359 …），
    所以"预热缓存"无效。

    本脚本用确定性等价流程绕开该步骤（不提权、不改 node_modules）：
      1) 复用已解包的 Electron（node_modules/electron/dist），省掉 electron zip 下载
      2) --dir 出包并跳过 rcedit（--config.win.signAndEditExecutable=false）
      3) 用 winCodeSign 归档里已有的 rcedit-x64.exe 自行盖章（产品名/版本/公司/版权/图标）
      4) --prepackaged 用已就绪目录打 NSIS 安装包

    已提权或已开启「开发者模式」的机器不需要本脚本，直接 npm run dist:win 即可。

.PARAMETER SkipPrep
    跳过 npm run build / openxmlhelper 发布 / 诊断资料导出（仅重打安装包时使用）。
#>
[CmdletBinding()]
param(
    [switch]$SkipPrep
)

$ErrorActionPreference = 'Stop'
$RepoRoot = Split-Path -Parent $PSScriptRoot
$ClientRoot = Join-Path $RepoRoot 'client'
$Pkg = Get-Content (Join-Path $ClientRoot 'package.json') -Raw | ConvertFrom-Json
$ProductName = $Pkg.productName
$Version = $Pkg.version
$BundleConfig = $Pkg.build
$AppId = $BundleConfig.appId

function Write-Step($text) { Write-Host "`n=== $text ===" -ForegroundColor Cyan }

if (-not (Test-Path $ClientRoot)) { throw "找不到 client 目录：$ClientRoot" }

Push-Location $ClientRoot
try {
    if (-not $SkipPrep) {
        Write-Step '1/5 构建渲染层（tsc + vite）'
        & npm run build
        if ($LASTEXITCODE -ne 0) { throw "npm run build 失败（exit $LASTEXITCODE）" }

        Write-Step '2/5 发布 Open XML 助手（需 .NET 10 SDK）'
        & node scripts\prepare-openxml-helper.cjs --platform win32 --arch x64
        if ($LASTEXITCODE -ne 0) { throw 'prepare-openxml-helper 失败：请确认 dotnet --list-sdks 含 10.x' }

        Write-Step '3/5 导出诊断资料（git archive HEAD）'
        & node scripts\prepare-diagnosis-source.cjs
        if ($LASTEXITCODE -ne 0) { throw 'prepare-diagnosis-source 失败：需在 git 仓库内且有提交' }

        Write-Step '3b/5 构建内置监测引擎（PyInstaller，产物 out/engine/engine.exe）'
        & node scripts\prepare-monitor-engine.cjs --platform win32 --arch x64
        if ($LASTEXITCODE -ne 0) { throw 'prepare-monitor-engine 失败：请确认构建用 Python 已安装 vendor/monitor/requirements.txt 与 pyinstaller（可用 BIDMONITOR_PYTHON 指定解释器）' }
    } else {
        Write-Host '已跳过准备步骤（-SkipPrep）'
    }

    $electronDist = (Resolve-Path 'node_modules\electron\dist').Path
    $outDir = Join-Path $ClientRoot 'release'
    if (Test-Path $outDir) { Remove-Item -Recurse -Force $outDir }
    $env:CSC_IDENTITY_AUTO_DISCOVERY = 'false'

    Write-Step '4/5 出 dir 包（跳过 rcedit）'
    & node node_modules\electron-builder\cli.js --win --dir "--config.electronDist=$electronDist" '--config.win.signAndEditExecutable=false'
    if ($LASTEXITCODE -ne 0) { throw "electron-builder --dir 失败（exit $LASTEXITCODE）" }

    Write-Step '5a/5 盖章（rcedit）'
    $rcedit = Get-ChildItem (Join-Path $env:LOCALAPPDATA 'electron-builder\Cache\winCodeSign') -Recurse -Filter 'rcedit-x64.exe' -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if (-not $rcedit) {
        throw @'
未找到 rcedit-x64.exe。它在 winCodeSign 工具链归档里，需要一次联网运行
electron-builder 才会落盘（该次运行会因符号链接失败，但 rcedit 已解出）。
或用提权/开发者模式的机器直接 npm run dist:win。
'@
    }
    $exe = Get-ChildItem (Join-Path $outDir 'win-unpacked\*.exe') | Where-Object { $_.Name -notmatch '^Uninstall' } | Select-Object -First 1
    if (-not $exe) { throw '未找到 win-unpacked 内的主程序' }
    $icon = Join-Path $ClientRoot 'assets\icon.ico'
    & $rcedit.FullName $exe.FullName `
        --set-icon $icon `
        --set-file-version $Version `
        --set-product-version $Version `
        --set-version-string 'ProductName' $ProductName `
        --set-version-string 'FileDescription' "$ProductName（AntsClouds Bidding System）" `
        --set-version-string 'OriginalFilename' "$ProductName.exe" `
        --set-version-string 'CompanyName' 'AntsClouds contributors' `
        --set-version-string 'LegalCopyright' 'Copyright (C) 2026 mark / yibiaoai; integration (C) AntsClouds contributors'
    if ($LASTEXITCODE -ne 0) { throw 'rcedit 盖章失败' }

    Write-Step '5b/5 打 NSIS 安装包'
    & node node_modules\electron-builder\cli.js --win nsis --prepackaged 'release\win-unpacked' '--config.win.signAndEditExecutable=false'
    if ($LASTEXITCODE -ne 0) { throw "electron-builder nsis 失败（exit $LASTEXITCODE）" }

    $installer = Get-ChildItem $outDir -Filter '*.exe' |
        Where-Object { $_.Name -notmatch '__uninstaller|^Uninstall' } |
        Select-Object -First 1
    Write-Host ''
    Write-Host "完成：$($installer.FullName)" -ForegroundColor Green
    Write-Host ("体积：{0:N1} MB　appId：{1}　版本：{2}" -f ($installer.Length / 1MB), $AppId, $Version)
    Write-Host '注意：当前为 unsigned 构建（签名暂缓），分发前请生成 SHA256SUMS，Windows 会提示未知发布者。'
}
finally {
    Pop-Location
}
