# 本机启动/停止 BidMonitor 工作台（Docker）
$env:BIDMONITOR_COOKIE_SECURE='0'
docker compose -f docker/compose.yaml --profile run up -d runtime
