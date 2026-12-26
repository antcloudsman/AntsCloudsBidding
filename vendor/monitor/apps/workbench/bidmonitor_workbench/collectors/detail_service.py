"""Background detail and attachment pipeline.

Detail fetching and attachment downloads run outside the list round so one slow
portal cannot delay every source. Everything here is bounded: batch size, retries,
file size, daily/notice quotas and accepted file types.
"""
import hashlib
import logging
import os
import re
import socket
import threading
import uuid
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path
from urllib.parse import urljoin, urlsplit

import requests

from .detail import MAX_BYTES, fetch_detail, public_url
from .transport import public_session
from ..storage import details as store_details

ALLOWED_SUFFIXES = {'.pdf', '.doc', '.docx', '.xls', '.xlsx', '.zip', '.rar'}
MAX_ATTACHMENT_BYTES = store_details.MAX_ATTACHMENT_BYTES
REJECTED_TYPES = ('text/html', 'image/svg')
MAX_REDIRECTS = 5
ALLOWED_CONTENT_TYPES = {
    '.pdf': {'application/pdf', 'application/x-pdf'},
    '.doc': {'application/msword', 'application/vnd.ms-word'},
    '.docx': {'application/vnd.openxmlformats-officedocument.wordprocessingml.document'},
    '.xls': {'application/vnd.ms-excel'},
    '.xlsx': {'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'},
    '.zip': {'application/zip', 'application/x-zip-compressed', 'application/x-zip'},
    '.rar': {'application/vnd.rar', 'application/x-rar-compressed', 'application/x-rar'},
}
OLE_MAGIC = b'\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1'
MAGIC_PREFIXES = {
    '.pdf': (b'%PDF-',),
    '.doc': (OLE_MAGIC,),
    '.docx': (b'PK\x03\x04', b'PK\x05\x06'),
    '.xls': (OLE_MAGIC,),
    '.xlsx': (b'PK\x03\x04', b'PK\x05\x06'),
    '.zip': (b'PK\x03\x04', b'PK\x05\x06'),
    '.rar': (b'Rar!\x1a\x07',),
}


class AttachmentRejected(ValueError):
    """Terminal attachment rejection (type, magic, quota, auth...)."""

    def __init__(self, message, *, retryable=False, retry_after=None):
        super().__init__(message)
        self.retryable = retryable
        self.retry_after = retry_after


class AttachmentRetryable(AttachmentRejected):
    """Transient failure that should be retried after a backoff."""

    def __init__(self, message, *, retry_after=None):
        super().__init__(message, retryable=True, retry_after=retry_after)


def _header(headers, name):
    if not headers:
        return ''
    value = headers.get(name)
    if value is not None:
        return value
    lowered = name.lower()
    for key, item in headers.items():
        if str(key).lower() == lowered:
            return item
    return ''


def _retry_after_seconds(headers, now=None):
    raw = str(_header(headers, 'Retry-After') or '').strip()
    if not raw:
        return None
    limit = store_details.ATTACHMENT_RETRY_AFTER_MAX_SECONDS
    if re.fullmatch(r'\d+(?:\.\d+)?', raw):
        return max(0.0, min(float(raw), float(limit)))
    try:
        parsed = parsedate_to_datetime(raw)
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        current = now or datetime.now(timezone.utc)
        return max(0.0, min((parsed - current).total_seconds(), float(limit)))
    except (TypeError, ValueError, OverflowError):
        return None


def _magic_ok(suffix, header):
    prefixes = MAGIC_PREFIXES.get(suffix)
    if not prefixes:
        return False
    return any(bytes(header).startswith(prefix) for prefix in prefixes)


def _describe_limit(limit, limits):
    megabytes = limit / (1024 * 1024)
    if limit >= limits['max_file_bytes']:
        return f'附件超过单文件大小限制（{megabytes:g} MB）'
    return f'附件超过剩余配额（{megabytes:g} MB）'


def download_attachment(url, root, *, max_bytes=None):
    """Fetch one public attachment into ``root`` and return its stored metadata.

    The body streams into a temporary ``.part`` while hashing; it is only renamed
    to ``<root>/<sha[:2]>/<sha><suffix>`` after size, type and magic checks pass.
    """
    suffix = Path(urlsplit(url).path).suffix.lower()
    if suffix not in ALLOWED_SUFFIXES:
        raise AttachmentRejected('附件类型不在允许范围内')
    limits = store_details.attachment_limits()
    limit = limits['max_file_bytes'] if max_bytes is None else min(int(max_bytes), limits['max_file_bytes'])
    if limit <= 0:
        raise AttachmentRejected('附件超过剩余配额')
    root = Path(root)
    current = url

    with public_session() as session:
        for hop in range(MAX_REDIRECTS + 1):
            try:
                current = public_url(current)
            except Exception as error:
                raise AttachmentRejected(str(error) or '附件地址不在允许的公网范围') from None
            if urlsplit(current).scheme not in ('http', 'https'):
                raise AttachmentRejected('仅允许 http/https 附件地址')
            try:
                request = session.get(current, stream=True, timeout=(8, 20),
                                      headers={'User-Agent': 'Mozilla/5.0'}, allow_redirects=False)
            except requests.RequestException as error:
                raise AttachmentRetryable(str(error) or type(error).__name__) from None
            with request as response:
                status = int(getattr(response, 'status_code', 200) or 200)
                headers = getattr(response, 'headers', {}) or {}
                if status in (301, 302, 303, 307, 308):
                    location = str(_header(headers, 'Location') or '').strip()
                    if not location:
                        raise AttachmentRejected(f'附件重定向缺少目标地址（HTTP {status}）')
                    if hop >= MAX_REDIRECTS:
                        raise AttachmentRejected('附件重定向次数过多')
                    current = urljoin(current, location)
                    continue
                if status in (401, 403):
                    raise AttachmentRejected(f'附件需要授权或禁止访问（HTTP {status}）')
                if status == 429:
                    raise AttachmentRetryable('附件请求被限流（HTTP 429）',
                                              retry_after=_retry_after_seconds(headers))
                if status >= 500:
                    raise AttachmentRetryable(f'附件服务器暂时不可用（HTTP {status}）',
                                              retry_after=_retry_after_seconds(headers))
                if status >= 400:
                    raise AttachmentRejected(f'附件请求失败（HTTP {status}）')
                # The final URL was validated by public_url() at the top of this hop.
                raw_type = str(_header(headers, 'Content-Type') or '')
                content_type = raw_type.split(';')[0].strip().lower()
                if any(bad in content_type for bad in REJECTED_TYPES):
                    raise AttachmentRejected('附件返回的是网页或图片，已跳过')
                if content_type not in ALLOWED_CONTENT_TYPES.get(suffix, set()):
                    raise AttachmentRejected(
                        f'附件 Content-Type 与扩展名不匹配（{content_type or "缺失"}）')
                declared = str(_header(headers, 'Content-Length') or '').strip()
                if declared.isdigit() and int(declared) > limit:
                    raise AttachmentRejected(_describe_limit(limit, limits))
                incoming = root / '.incoming'
                incoming.mkdir(mode=0o700, parents=True, exist_ok=True)
                temporary = incoming / (uuid.uuid4().hex + '.part')
                value = hashlib.sha256()
                header = bytearray()
                total = 0
                try:
                    with temporary.open('xb') as stream:
                        try:
                            for chunk in response.iter_content(65536):
                                if not chunk:
                                    continue
                                if len(header) < 8:
                                    header.extend(chunk[:8 - len(header)])
                                total += len(chunk)
                                if total > limit:
                                    raise AttachmentRejected(_describe_limit(limit, limits))
                                value.update(chunk)
                                stream.write(chunk)
                            if total == 0:
                                raise AttachmentRejected('附件为空')
                            if not _magic_ok(suffix, header):
                                raise AttachmentRejected('附件内容与扩展名不符（文件头校验失败）')
                            stream.flush()
                            os.fsync(stream.fileno())
                        except requests.RequestException as error:
                            raise AttachmentRetryable(str(error) or type(error).__name__) from None
                    os.chmod(temporary, 0o600)
                    digest = value.hexdigest()
                    storage_key = f'{digest[:2]}/{digest}{suffix}'
                    target = root / digest[:2] / (digest + suffix)
                    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                    if target.exists():
                        if _file_digest(target) == digest:
                            temporary.unlink(missing_ok=True)
                        else:
                            os.replace(temporary, target)
                            os.chmod(target, 0o600)
                    else:
                        os.replace(temporary, target)
                        os.chmod(target, 0o600)
                    return {'path': str(target), 'storage_key': storage_key, 'sha256': digest,
                            'size': total, 'content_type': content_type}
                finally:
                    try:
                        temporary.unlink()
                    except OSError:
                        pass
        raise AttachmentRejected('附件重定向次数过多')


def _file_digest(path):
    value = hashlib.sha256()
    with Path(path).open('rb') as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b''):
            value.update(chunk)
    return value.hexdigest()


class DetailService:
    def __init__(self, store, *, fetcher=fetch_detail, downloader=download_attachment,
                 root=None, batch=5, queue_batch=25, interval=5.0, worker_id=None,
                 lease_seconds=None, clock=None):
        self.store, self.fetcher, self.downloader = store, fetcher, downloader
        self.root = Path(root) if root else store_details.attachments_root(store)
        self.batch, self.queue_batch, self.interval = batch, queue_batch, interval
        self.worker_id = worker_id or f'{socket.gethostname()}:{os.getpid()}:{uuid.uuid4().hex[:8]}'
        self.lease_seconds = (store_details.DEFAULT_LEASE_SECONDS if lease_seconds is None
                              else int(lease_seconds))
        self.clock = clock or (lambda: datetime.now(timezone.utc))
        self.stop = threading.Event()
        self.worker = None
        self.counts = {'details': 0, 'attachments': 0, 'failed': 0}

    def _now(self):
        return self.clock()

    def start(self):
        if self.worker and self.worker.is_alive():
            return
        try:
            store_details.recover_expired(self.store, now=self._now())
        except Exception:
            logging.getLogger('bidmonitor.detail').exception('detail_recover_failed')
        self.stop.clear()
        self.worker = threading.Thread(target=self._loop, daemon=True, name='workbench-detail')
        self.worker.start()

    def close(self):
        """Stop and wait, then release claims still held by this worker."""
        self.stop.set()
        worker = self.worker
        if worker and worker.is_alive() and worker is not threading.current_thread():
            worker.join(timeout=5)
        try:
            store_details.release_worker(self.store, self.worker_id, now=self._now())
        except Exception:
            logging.getLogger('bidmonitor.detail').exception('detail_release_failed')

    def _loop(self):
        while not self.stop.is_set():
            try:
                self.tick()
            except Exception:
                logging.getLogger('bidmonitor.detail').exception('detail_tick_failed')
            self.stop.wait(self.interval)

    def tick(self):
        now = self._now()
        store_details.recover_expired(self.store, now=now)
        left = store_details.detail_budget_left(self.store)
        if left > 0:
            store_details.enqueue_pending(self.store, min(self.queue_batch, left))
        processed = 0
        claimed = store_details.claim(self.store, self.worker_id, self.batch, now,
                                      lease_seconds=self.lease_seconds)
        for index, project_id in enumerate(claimed):
            if self.stop.is_set():
                store_details.release_worker(self.store, self.worker_id, now=self._now())
                return self.counts
            self._detail(project_id)
            processed += 1
            remaining = claimed[index + 1:]
            if remaining:
                store_details.renew(self.store, self.worker_id, remaining, now=self._now(),
                                    lease_seconds=self.lease_seconds)
        if processed:
            store_details.count_detail(self.store, processed)
        if self.stop.is_set():
            return self.counts
        limits = store_details.attachment_limits()
        for attachment in store_details.pending_attachments(self.store, self.batch, now=self._now()):
            if self.stop.is_set():
                return self.counts
            outcome = self._attachment(attachment, limits)
            if outcome == 'daily_exhausted':
                break
        return self.counts

    def _detail(self, project_id):
        with self.store.connection() as db:
            row = db.execute('SELECT url FROM projects WHERE id=?', (project_id,)).fetchone()
        if not row or not row['url']:
            store_details.finish(self.store, project_id, ok=False, error='缺少原文链接',
                                 worker_id=self.worker_id, now=self._now())
            self.counts['failed'] += 1
            return
        try:
            data = self.fetcher(row['url'])
            self.store.set_detail(project_id, data)
            store_details.add_attachments(self.store, project_id, data.get('attachments'))
            store_details.finish(self.store, project_id, ok=True,
                                 worker_id=self.worker_id, now=self._now())
            self.counts['details'] += 1
        except Exception as error:
            store_details.finish(self.store, project_id, ok=False,
                                 error=str(error) or type(error).__name__,
                                 worker_id=self.worker_id, now=self._now())
            self.counts['failed'] += 1

    def _attachment(self, attachment, limits=None):
        limits = limits or store_details.attachment_limits()
        try:
            usage = store_details.attachment_usage(self.store)
            if usage['count'] >= limits['daily_count'] or usage['bytes'] >= limits['daily_bytes']:
                return 'daily_exhausted'
            notice_used = store_details.notice_attachment_bytes(self.store, attachment['project_id'])
            notice_remaining = limits['notice_max_bytes'] - notice_used
            if notice_remaining <= 0:
                store_details.fail_attachment(
                    self.store, attachment['id'],
                    error=f'超过单公告附件配额（{limits["notice_max_bytes"] // (1024 * 1024)} MB）',
                    retryable=False, now=self._now())
                self.counts['failed'] += 1
                return 'failed'
            daily_remaining = limits['daily_bytes'] - usage['bytes']
            max_bytes = min(limits['max_file_bytes'], notice_remaining, daily_remaining)
            if max_bytes <= 0:
                return 'daily_exhausted'
            if self.downloader is download_attachment:
                stored = self.downloader(attachment['url'], self.root, max_bytes=max_bytes)
            else:
                stored = self.downloader(attachment['url'], self.root)
            if not isinstance(stored, dict) or 'sha256' not in stored or 'size' not in stored:
                raise AttachmentRetryable('附件下载器未返回有效结果')
            size = int(stored.get('size') or 0)
            if size > limits['max_file_bytes']:
                raise AttachmentRejected('附件超过单文件大小限制')
            if notice_used + size > limits['notice_max_bytes']:
                raise AttachmentRejected('附件超过单公告附件配额')
            latest = store_details.attachment_usage(self.store)
            if latest['bytes'] + size > limits['daily_bytes'] or latest['count'] >= limits['daily_count']:
                return 'daily_exhausted'
            fields = {key: stored.get(key, '') for key in ('path', 'sha256', 'size', 'content_type')}
            if 'storage_key' in stored:
                fields['storage_key'] = stored.get('storage_key') or ''
            store_details.mark_attachment(self.store, attachment['id'], 'done', **fields)
            store_details.add_attachment_usage(self.store, count=1, bytes_=size)
            self.counts['attachments'] += 1
            return 'done'
        except AttachmentRejected as error:
            store_details.fail_attachment(self.store, attachment['id'],
                                          error=str(error) or type(error).__name__,
                                          retryable=bool(getattr(error, 'retryable', False)),
                                          retry_after=getattr(error, 'retry_after', None),
                                          now=self._now())
            self.counts['failed'] += 1
            return 'failed'
        except Exception as error:
            retryable = isinstance(error, (requests.RequestException, TimeoutError, ConnectionError, OSError))
            store_details.fail_attachment(self.store, attachment['id'],
                                          error=str(error) or type(error).__name__,
                                          retryable=retryable, now=self._now())
            self.counts['failed'] += 1
            return 'failed'
