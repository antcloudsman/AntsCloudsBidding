"""Smoke-test a frozen monitor engine before packaging it into desktop releases.

Usage: python packaging/monitor-engine/smoke_test.py <engine-or-engine.exe>
Starts the frozen engine on a free loopback port, waits for /api/health
({app: bidmonitor-workbench, ready: true}), then terminates it.
This catches missing hidden imports/data files in CI/release builds.
"""
import json
import socket
import subprocess
import sys
import time
import urllib.request
from pathlib import Path


def free_port():
    sock = socket.socket()
    sock.bind(('127.0.0.1', 0))
    port = sock.getsockname()[1]
    sock.close()
    return port


def main():
    engine = Path(sys.argv[1]).resolve()
    if not engine.is_file():
        raise SystemExit(f'engine not found: {engine}')
    port = free_port()
    proc = subprocess.Popen(
        [str(engine), 'serve', '--port', str(port)], cwd=str(engine.parent),
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
    )
    last = ''
    try:
        deadline = time.time() + 90
        while time.time() < deadline:
            if proc.poll() is not None:
                output = proc.stdout.read() if proc.stdout else ''
                raise SystemExit(f'engine exited early code={proc.returncode}: {output[-2000:]}')
            try:
                with urllib.request.urlopen(f'http://127.0.0.1:{port}/api/health', timeout=3) as response:
                    data = json.loads(response.read().decode('utf-8'))
                if data.get('app') == 'bidmonitor-workbench' and data.get('ready') is True:
                    print(json.dumps(data, ensure_ascii=False))
                    return
                last = str(data)
            except Exception as error:
                last = str(error)
            time.sleep(1)
        raise SystemExit(f'engine health timeout: {last}')
    finally:
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    pass


if __name__ == '__main__':
    main()
