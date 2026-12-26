$env:BIDMONITOR_COOKIE_SECURE='0'
docker compose -f docker/compose.yaml --profile run down
