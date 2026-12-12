# BidMonitor-AI 容器化构建流水线
# 在仓库根目录执行：  powershell -ExecutionPolicy Bypass -File docker/build.ps1
# 参数：
#   -SkipTest     跳过单元测试
#   -SkipRuntime  跳过运行时容器冒烟启动
#   -Port 18765   冒烟启动使用的宿主端口
param(
    [switch]$SkipTest,
    [switch]$SkipRuntime,
    [int]$Port = 18765
)
$repo = Split-Path -Parent $PSScriptRoot
$log = Join-Path $PSScriptRoot '.build-logs'
New-Item -ItemType Directory -Force -Path $log | Out-Null
$compose = @('compose', '-f', 'docker/compose.yaml')
Set-Location $repo

# docker 会把进度信息写 stderr，PowerShell 5.1 下不能配合 *> 与 Stop 偏好使用
function Invoke-Docker {
    param([string[]]$Command, [string]$LogFile)
    if ($LogFile) { & docker @Command 2>&1 | Out-File -FilePath $LogFile -Encoding utf8 }
    else { & docker @Command 2>&1 | Out-Null }
    return $LASTEXITCODE
}

function Invoke-Step {
    param([string]$Name, [string[]]$Command)
    Write-Host "`n=== $Name ===" -ForegroundColor Cyan
    $file = Join-Path $log "$Name.log"
    $code = Invoke-Docker -Command $Command -LogFile $file
    if ($code -ne 0) {
        Write-Host "失败：$Name（详见 docker/.build-logs/$Name.log）" -ForegroundColor Red
        Get-Content $file -Tail 25
        exit $code
    }
    Write-Host "OK: $Name" -ForegroundColor Green
}

# 1) 安装锁定依赖（deploy/requirements.lock，带 hash 校验）
Invoke-Step 'deps' ($compose + @('build', 'deps'))

# 2) 单元测试 + 前端静态语法检查
if (-not $SkipTest) {
    Invoke-Step 'test' ($compose + @('--profile', 'verify', 'build', 'test'))
}

# 3) 编译（compileall）与发布包构建 + 自校验
Invoke-Step 'release' ($compose + @('--profile', 'build', 'build', 'release'))

# 4) 导出 dist 产物到宿主仓库
Invoke-Step 'artifact' ($compose + @('--profile', 'build', 'run', '--rm', 'artifact'))

# 5) 运行时镜像冒烟启动
if (-not $SkipRuntime) {
    Invoke-Step 'runtime' ($compose + @('--profile', 'run', 'build', 'runtime'))
    Write-Host "`n=== 冒烟启动 ===" -ForegroundColor Cyan
    Invoke-Docker -Command @('rm', '-f', 'bidmonitor-smoke') | Out-Null
    Invoke-Docker -Command @('run', '-d', '--name', 'bidmonitor-smoke', '-p', "${Port}:8765", 'bidmonitor-ai:runtime') | Out-Null
    $health = $null
    for ($i = 0; $i -lt 20; $i++) {
        Start-Sleep -Seconds 2
        try {
            $health = (Invoke-WebRequest -Uri "http://127.0.0.1:$Port/api/health" -UseBasicParsing -TimeoutSec 5).Content
            break
        } catch { }
    }
    Invoke-Docker -Command @('rm', '-f', 'bidmonitor-smoke') | Out-Null
    if ($health) { Write-Host "健康检查：$health" -ForegroundColor Green }
    else { Write-Host "健康检查未通过（见 docker/.build-logs/）" -ForegroundColor Red; exit 1 }
}

Write-Host "`n=== 产物 ===" -ForegroundColor Cyan
Get-ChildItem (Join-Path $repo 'dist') -File | Select-Object Name, Length | Format-Table -AutoSize
