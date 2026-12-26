"""Public-only sockets: DNS results are validated and used without re-resolution."""
import socket
import threading
import time
from collections import OrderedDict
from urllib.parse import urlsplit

import requests
from requests.adapters import HTTPAdapter
from urllib3.connection import HTTPConnection, HTTPSConnection
from urllib3.connectionpool import HTTPConnectionPool, HTTPSConnectionPool
from urllib3.exceptions import NewConnectionError

from . import egress

_host_lock=threading.Lock()
_next_request={}
_connect_failures = OrderedDict()
_host_cooldown = {}
CONNECT_COOLDOWN_SECONDS = 60


class SourceConnectionCooldown(requests.ConnectionError):
    """Multiple channels could not establish a connection to this endpoint."""


def is_public_address(address):
    return egress.is_public_address(address)


def acquire_host(host, *, interval=1.0):
    """Apply the shared per-host interval/cooldown to browser and HTTP requests."""
    host = (host or '').lower()
    if not host:
        return
    with _host_lock:
        now = time.monotonic()
        blocked = _host_cooldown.get(host, 0)
        if blocked and blocked > now:
            raise SourceConnectionCooldown('该来源处于访问限制冷却期，请稍后再试')
        delay = max(0.0, _next_request.get(host, 0.0) - now)
        _next_request[host] = now + delay + interval
        if len(_next_request) > 10000:
            for name in list(_next_request):
                if _next_request[name] < now - 60:
                    _next_request.pop(name, None)
    if delay:
        time.sleep(delay)


def record_host_cooldown(host, seconds):
    """Persist an in-memory cooldown for a host hit by a limit/verification page."""
    host = (host or '').lower()
    if not host or not seconds:
        return
    with _host_lock:
        until = time.monotonic() + min(float(seconds), 86400.0)
        _host_cooldown[host] = max(_host_cooldown.get(host, 0.0), until)
        if len(_host_cooldown) > 4096:
            now = time.monotonic()
            for name in list(_host_cooldown):
                if _host_cooldown[name] <= now:
                    _host_cooldown.pop(name, None)


def public_socket(connection):
    addresses=socket.getaddrinfo(connection._dns_host,connection.port,type=socket.SOCK_STREAM)
    if not addresses or any(not is_public_address(item[4][0]) for item in addresses):
        raise ValueError('不能连接本机、内网或非公开地址')
    last=None
    for family,kind,protocol,_,address in addresses:
        sock=socket.socket(family,kind,protocol)
        try:
            for option in connection.socket_options or []:sock.setsockopt(*option)
            sock.settimeout(connection.timeout if isinstance(connection.timeout,(float,int)) else None)
            if connection.source_address:sock.bind(connection.source_address)
            sock.connect(address)
            return sock
        except OSError as error:
            last=error;sock.close()
    raise NewConnectionError(connection,'公开来源连接失败') from last


class PublicHTTPConnection(HTTPConnection):
    def _new_conn(self):return public_socket(self)

class PublicHTTPSConnection(HTTPSConnection):
    def _new_conn(self):return public_socket(self)

class PublicHTTPPool(HTTPConnectionPool):
    ConnectionCls=PublicHTTPConnection

class PublicHTTPSPool(HTTPSConnectionPool):
    ConnectionCls=PublicHTTPSConnection

class PublicAdapter(HTTPAdapter):
    def init_poolmanager(self,*args,**kwargs):
        super().init_poolmanager(*args,**kwargs)
        self.poolmanager.pool_classes_by_scheme={'http':PublicHTTPPool,'https':PublicHTTPSPool}

    def send(self,request,**kwargs):
        parsed = urlsplit(request.url)
        host = parsed.hostname
        endpoint = (host, parsed.port or (443 if parsed.scheme == 'https' else 80))
        with _host_lock:
            now=time.monotonic()
            blocked = _host_cooldown.get(host, 0)
            if blocked and blocked > now:
                raise SourceConnectionCooldown('该来源处于访问限制冷却期，暂缓连接')
            count, last_failure = _connect_failures.get(endpoint, (0, 0))
            if count >= 3 and now - last_failure < CONNECT_COOLDOWN_SECONDS:
                raise SourceConnectionCooldown('同一来源服务器连续连接失败，暂缓连接')
            delay=max(0,_next_request.get(host,0)-now)
            _next_request[host]=now+delay+1
            if len(_next_request)>10000:
                for name in list(_next_request):
                    if _next_request[name]<now-60:_next_request.pop(name,None)
        if delay:time.sleep(delay)
        try:
            response = super().send(request, **kwargs)
        except requests.ConnectionError as error:
            # urllib3 attaches the actual connection failure to MaxRetryError.reason.
            # A missing page, slow response or TLS error is not a host-wide outage.
            reason = getattr(error.args[0], 'reason', None) if error.args else None
            if isinstance(reason, NewConnectionError) or isinstance(error, requests.ConnectTimeout):
                with _host_lock:
                    now = time.monotonic()
                    count, previous = _connect_failures.pop(endpoint, (0, 0))
                    _connect_failures[endpoint] = (count + 1 if now - previous < 300 else 1, now)
                    if len(_connect_failures) > 2048:
                        _connect_failures.popitem(last=False)
            raise
        with _host_lock:
            _connect_failures.pop(endpoint, None)
        return response


def public_session():
    session=requests.Session();session.trust_env=False
    session.mount('http://',PublicAdapter());session.mount('https://',PublicAdapter())
    config = egress.egress_config()
    if config.mode == 'proxy':
        proxy = egress.proxy_url_for(config)
        session.proxies.update({'http': proxy, 'https': proxy})
    return session
