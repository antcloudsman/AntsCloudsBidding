"""Isolated real-network Guizhou collection E2E drill.

Always writes to a throwaway temp directory (never the user's data volume and
never the running service on 8766). It performs one manual listing round for
one source, then reports what was actually persisted. Site rate limits, captcha
or network/egress refusals are reported as-is; nothing is faked.

Usage (from vendor/monitor):
    python scripts/ops/guizhou_e2e.py --source direct-gov-52 --pages 1
    python scripts/ops/guizhou_e2e.py --source direct-trade-52 --pages 1
    python scripts/ops/guizhou_e2e.py --source direct-gov-52 --pages 1 --out evidence.json
"""
import argparse
import json
import os
import sys
import tempfile
import time
from pathlib import Path

SOURCES = {
    'direct-gov-52': dict(id='direct-gov-52', name='贵州政府采购网', province='贵州', kind='政府采购',
                          adapter='province_zcy', url='http://www.ccgp-guizhou.gov.cn/', channel='省站直采'),
    'direct-trade-52': dict(id='direct-trade-52', name='贵州公共资源交易', province='贵州', kind='公共资源',
                            adapter='province_guizhou', url='https://ggzy.guizhou.gov.cn/', channel='省站直采'),
}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--source', default='direct-gov-52', choices=sorted(SOURCES))
    parser.add_argument('--pages', type=int, default=1)
    parser.add_argument('--timeout', type=int, default=150)
    parser.add_argument('--out', default='')
    args = parser.parse_args()

    home = tempfile.mkdtemp(prefix='bidmonitor-guizhou-e2e-')
    os.environ['BIDMONITOR_WORKBENCH_HOME'] = home
    os.environ['BIDMONITOR_DB'] = str(Path(home) / 'data' / 'bids.db')
    os.environ['BIDMONITOR_GUIZHOU_OPS'] = '0'
    os.environ['BIDMONITOR_EGRESS_MODE'] = 'direct'
    os.environ['BIDMONITOR_COLLECT_REGION'] = ''
    sys.path.insert(0, str(Path(__file__).resolve().parents[2]))

    from apps.workbench.bidmonitor_workbench.collectors.collection import CollectionService
    from apps.workbench.bidmonitor_workbench.storage.workbench import WorkbenchStore

    store = WorkbenchStore(os.environ['BIDMONITOR_DB'])
    service = CollectionService(store, sources=[SOURCES[args.source]])
    result = {'db': os.environ['BIDMONITOR_DB'], 'source': args.source, 'started': time.time()}
    try:
        service.configure(enabled=False, interval_minutes=60, pages_per_source=args.pages)
        service.start(key=args.source, automatic=False)
        deadline = time.time() + args.timeout
        while time.time() < deadline and service.snapshot().get('running'):
            time.sleep(2)
        result['job'] = service.snapshot()
        with store.connection() as db:
            result['projects'] = db.execute('SELECT count(*) FROM projects').fetchone()[0]
            result['detail_done'] = db.execute("SELECT count(*) FROM projects WHERE detail_status='done'").fetchone()[0]
            result['detail_pending'] = db.execute("SELECT count(*) FROM projects WHERE detail_status='pending'").fetchone()[0]
            result['sample'] = [dict(r) for r in db.execute(
                "SELECT id,title,url,substr(content,1,300) content,attachments,detail_status,detail_error "
                "FROM projects ORDER BY created_at DESC LIMIT 3").fetchall()]
            result['runs'] = [dict(r) for r in db.execute(
                'SELECT source_id,status,http_status,listed_count,new_count,message FROM collection_run_stats '
                'ORDER BY id DESC LIMIT 3').fetchall()]
            result['rate_limits'] = [dict(r) for r in db.execute(
                'SELECT kind,http_status,message,cooldown_until FROM collection_rate_limits ORDER BY id DESC LIMIT 5').fetchall()]
            result['source_health'] = [dict(r) for r in db.execute(
                'SELECT id,status,last_error,retry_at,failures FROM workbench_sources').fetchall()]
    except Exception:
        import traceback
        result['error'] = traceback.format_exc()[-1500:]
    result['elapsed_s'] = round(time.time() - result['started'], 1)
    text = json.dumps(result, ensure_ascii=False, indent=2)
    print(text)
    if args.out:
        Path(args.out).write_text(text, encoding='utf-8')


if __name__ == '__main__':
    main()
