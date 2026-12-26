"""Public-target validation and the local egress guard used by browser rendering.

Direct HTTP fetches validate DNS results and pin the validated address in
``transport.public_socket``.  Browser fetches cannot use that socket hook because
Chrome resolves and connects itself.  In direct mode Chrome is therefore pointed
at a loopback-only HTTP proxy owned by this module which validates every
CONNECT/HTTP destination before opening the upstream socket.  In configured
proxy mode Chrome uses the operator-provided egress proxy; the application still
rejects obvious loopback/private literals and invalid target syntax.
"""
import ipaddress
import os
import select
import socket
import socketserver
import threading
from dataclasses import dataclass
from urllib.parse import urlsplit

DEFAULT_PORTS = {'http': 80, 'https': 443}
FORBIDDEN_HOSTNAMES = frozenset({
    'localhost', 'localhost.localdomain', 'metadata.google.internal', 'metadata',
})
_MAX_HEADER_BYTES = 64 * 1024


@dataclass(frozen=True)
class EgressConfig:
    mode: str = 'direct'
    proxy: str = ''


def egress_config(environ=None):
    """Read explicit egress settings. Never inherit HTTP(S)_PROXY automatically."""
    env = os.environ if environ is None else environ
    mode = (env.get('BIDMONITOR_EGRESS_MODE') or 'direct').strip().lower()
    if mode not in ('direct', 'proxy'):
        mode = 'direct'
    return EgressConfig(mode=mode, proxy=(env.get('BIDMONITOR_EGRESS_PROXY') or '').strip())


def proxy_url_for(config=None):
    """Return the configured proxy URL or raise if proxy mode is incomplete."""
    config = egress_config() if config is None else config
    if config.mode != 'proxy':
        return ''
    parsed = urlsplit(config.proxy or '')
    if parsed.scheme not in ('http', 'https') or not parsed.hostname:
        raise ValueError('代理出口配置无效，请检查 BIDMONITOR_EGRESS_PROXY')
    return config.proxy


def is_public_address(address):
    try:
        ip = ipaddress.ip_address(str(address))
    except ValueError:
        return False
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        ip = ip.ipv4_mapped
    return bool(ip.is_global and not ip.is_multicast)


def _literal(host):
    try:
        return ipaddress.ip_address((host or '').strip('[]'))
    except ValueError:
        return None


def target_host_port(url):
    """Validate URL syntax and return (scheme, host, port)."""
    try:
        parsed = urlsplit(url)
    except ValueError:
        raise ValueError('来源链接格式无效') from None
    if parsed.scheme not in ('http', 'https') or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError('来源链接必须是公开的 HTTP/HTTPS 网页')
    try:
        port = parsed.port or DEFAULT_PORTS[parsed.scheme]
    except ValueError:
        raise ValueError('来源链接端口无效') from None
    if not 1 <= port <= 65535:
        raise ValueError('来源链接端口无效')
    return parsed.scheme, parsed.hostname.rstrip('.').lower(), port


def _forbidden_hostname(host):
    host = (host or '').rstrip('.').lower()
    if (host in FORBIDDEN_HOSTNAMES or host.endswith('.localhost')
            or host.endswith('.local') or host.endswith('.internal')):
        return True
    # Literal single-label names (intranet, docker service names, metadata, ...)
    # are never public DNS names. Domain resolution itself is left to the
    # operator proxy in proxy mode so Clash fake-IP setups keep working.
    if host and '.' not in host and _literal(host) is None:
        return True
    return False


def resolve_public_target(host, port, resolver=None):
    """Resolve and validate all addresses; return connectable getaddrinfo records.

    Direct HTTP uses this before opening sockets (and binds to one returned
    address); the browser guard proxy uses it before opening Chrome's upstream
    socket.  Rejecting mixed public/private DNS answers matches ``public_socket``.
    """
    host = (host or '').strip().rstrip('.').lower()
    literal = _literal(host)
    if literal is not None:
        if not is_public_address(str(literal)):
            raise ValueError('不能采集本机或内网地址')
        family = socket.AF_INET6 if literal.version == 6 else socket.AF_INET
        sockaddr = (str(literal), int(port), 0, 0) if family == socket.AF_INET6 else (str(literal), int(port))
        return [(family, socket.SOCK_STREAM, 6, '', sockaddr)]
    if _forbidden_hostname(host):
        raise ValueError('不能采集本机或内网地址')
    resolver = resolver or socket.getaddrinfo
    try:
        records = resolver(host, int(port), type=socket.SOCK_STREAM)
    except (socket.gaierror, UnicodeError, OSError):
        raise ValueError('无法解析来源域名，请检查网络或出口配置') from None
    valid = []
    for family, socktype, proto, canonname, sockaddr in records:
        if not is_public_address(sockaddr[0]):
            raise ValueError('不能采集本机或内网地址')
        valid.append((family, socktype, proto, canonname, sockaddr))
    if not valid:
        raise ValueError('无法解析来源域名，请检查网络或出口配置')
    return valid


def validate_public_target(url, *, environ=None, resolver=None):
    """Validate one public target before any HTTP/client request is made."""
    _scheme, host, port = target_host_port(url)
    config = egress_config(environ)
    if config.mode == 'proxy':
        proxy_url_for(config)
        literal = _literal(host)
        if literal is not None and not is_public_address(str(literal)):
            raise ValueError('不能采集本机或内网地址')
        if _forbidden_hostname(host):
            raise ValueError('不能采集本机或内网地址')
        # Domain DNS is enforced by the operator-configured egress proxy.
        return url
    resolve_public_target(host, port, resolver=resolver)
    return url


def diagnose(url, *, environ=None, resolver=None):
    """Return a non-secret diagnostic dict for ``manage egress-check``."""
    config = egress_config(environ)
    result = {'mode': config.mode, 'proxy_configured': bool(config.proxy)}
    try:
        _scheme, host, port = target_host_port(url)
    except ValueError as error:
        return result | {'ok': False, 'reason': str(error)}
    result.update(host=host, port=port)
    if config.mode == 'proxy':
        try:
            proxy_url_for(config)
        except ValueError as error:
            return result | {'ok': False, 'reason': str(error)}
        literal = _literal(host)
        if (literal is not None and not is_public_address(str(literal))) or _forbidden_hostname(host):
            return result | {'ok': False, 'reason': '不能采集本机或内网地址'}
        return result | {'ok': True, 'reason': 'proxy 模式：目标域名由受控出口代理解析并限制为公网'}
    try:
        records = (resolver or socket.getaddrinfo)(host, port, type=socket.SOCK_STREAM)
    except (socket.gaierror, UnicodeError, OSError) as error:
        return result | {'ok': False, 'reason': '无法解析来源域名，请检查网络或出口配置'}
    addresses = []
    for record in records:
        address = record[4][0]
        addresses.append({'address': address, 'public': is_public_address(address)})
    if not addresses:
        return result | {'ok': False, 'reason': '无法解析来源域名，请检查网络或出口配置', 'addresses': []}
    if any(not item['public'] for item in addresses):
        reason = '不能采集本机或内网地址'
        benchmark = ipaddress.ip_network('198.18.0.0/15')
        if any(ipaddress.ip_address(item['address']) in benchmark for item in addresses):
            reason = 'DNS 返回 198.18.0.0/15（常见代理 fake-IP），直连模式会拒绝；请配置受控代理出口'
        return result | {'ok': False, 'reason': reason, 'addresses': addresses}
    return result | {'ok': True, 'reason': '公网目标', 'addresses': addresses}


def _connect_any(records):
    last_error = None
    for family, socktype, proto, _canonname, sockaddr in records:
        sock = socket.socket(family, socktype, proto)
        try:
            sock.settimeout(20)
            sock.connect(sockaddr)
            return sock
        except OSError as error:
            last_error = error
            sock.close()
    raise last_error or OSError('无法连接目标')


def _relay(left, right):
    sockets = (left, right)
    try:
        while True:
            readable, _, _ = select.select(sockets, [], [], 30)
            if not readable:
                continue
            for source in readable:
                try:
                    chunk = source.recv(65536)
                except OSError:
                    return
                if not chunk:
                    return
                target = right if source is left else left
                try:
                    target.sendall(chunk)
                except OSError:
                    return
    finally:
        for sock in sockets:
            try:
                sock.close()
            except OSError:
                pass


class _GuardHandler(socketserver.BaseRequestHandler):
    def handle(self):
        try:
            self.server.owner.handle(self.request)
        except Exception:
            try:
                self.request.close()
            except OSError:
                pass


class _GuardServer(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True


class PublicEgressProxy:
    """Loopback HTTP proxy that only connects to validated public addresses."""

    def __init__(self, resolver=None):
        self.resolver = resolver
        self.port = None
        self._server = None
        self._thread = None
        self._lock = threading.Lock()

    @property
    def url(self):
        if not self.port:
            raise RuntimeError('egress guard proxy is not running')
        return f'http://127.0.0.1:{self.port}'

    def start(self):
        with self._lock:
            if self._server is not None:
                return self
            server = _GuardServer(('127.0.0.1', 0), _GuardHandler)
            server.owner = self
            self._server = server
            self.port = server.server_address[1]
            self._thread = threading.Thread(target=server.serve_forever, daemon=True,
                                            name='bidmonitor-egress-guard')
            self._thread.start()
        return self

    def close(self):
        with self._lock:
            server, self._server = self._server, None
            thread, self._thread = self._thread, None
            self.port = None
        if server is not None:
            try:
                server.shutdown()
            finally:
                server.server_close()
            if thread is not None:
                thread.join(timeout=2)

    def _send_error(self, client, status, text='Forbidden'):
        try:
            client.sendall(f'HTTP/1.1 {status} {text}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'.encode('ascii'))
        except OSError:
            pass

    def _read_head(self, client):
        data = bytearray()
        while b'\r\n\r\n' not in data:
            if len(data) > _MAX_HEADER_BYTES:
                raise ValueError('请求头过大')
            chunk = client.recv(4096)
            if not chunk:
                return None, b''
            data.extend(chunk)
        head, _, rest = bytes(data).partition(b'\r\n\r\n')
        return head, rest

    def handle(self, client):
        client.settimeout(20)
        try:
            head, rest = self._read_head(client)
        except (OSError, ValueError):
            return
        if not head:
            return
        lines = head.split(b'\r\n')
        try:
            method, target, version = lines[0].decode('latin1').split(' ', 2)
        except (UnicodeDecodeError, ValueError):
            self._send_error(client, 400, 'Bad Request')
            return
        method_upper = method.upper()
        if method_upper == 'CONNECT':
            host, _, raw_port = target.rpartition(':')
            if not host or not raw_port.isdigit():
                self._send_error(client, 400, 'Bad Request')
                return
            host = host.strip('[]')
            port = int(raw_port)
            try:
                records = resolve_public_target(host, port, resolver=self.resolver)
            except ValueError:
                self._send_error(client, 403, 'Forbidden')
                return
            try:
                upstream = _connect_any(records)
            except OSError:
                self._send_error(client, 502, 'Bad Gateway')
                return
            try:
                client.sendall(b'HTTP/1.1 200 Connection Established\r\n\r\n')
                if rest:
                    upstream.sendall(rest)
            except OSError:
                upstream.close()
                return
            _relay(client, upstream)
            return
        if method_upper not in ('GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'PATCH'):
            self._send_error(client, 405, 'Method Not Allowed')
            return
        if target.startswith(('http://', 'https://')):
            parsed = urlsplit(target)
            if parsed.scheme.lower() != 'http' or not parsed.hostname:
                self._send_error(client, 400, 'Bad Request')
                return
            host, port = parsed.hostname, parsed.port or 80
            origin = parsed.path or '/'
            if parsed.query:
                origin += '?' + parsed.query
            host_header = parsed.netloc.rsplit('@', 1)[-1]
        else:
            if not target.startswith('/'):
                self._send_error(client, 400, 'Bad Request')
                return
            host_value = next((line.split(b':', 1)[1].strip().decode('latin1')
                               for line in lines[1:] if line.lower().startswith(b'host:')), '')
            if not host_value:
                self._send_error(client, 400, 'Bad Request')
                return
            host_header = host_value
            port = 80
            if host_value.startswith('['):
                host = host_value[1:].split(']', 1)[0]
                port_text = host_value.split(']:', 1)[1] if ']:' in host_value else ''
            else:
                host, _, port_text = host_value.partition(':')
            if port_text.isdigit():
                port = int(port_text)
            origin = target
        try:
            records = resolve_public_target(host, port, resolver=self.resolver)
        except ValueError:
            self._send_error(client, 403, 'Forbidden')
            return
        try:
            upstream = _connect_any(records)
        except OSError:
            self._send_error(client, 502, 'Bad Gateway')
            return
        filtered = []
        has_host = False
        for line in lines[1:]:
            name = line.split(b':', 1)[0].strip().lower()
            if name in (b'proxy-connection', b'proxy-authorization'):
                continue
            if name == b'host':
                has_host = True
            filtered.append(line)
        if not has_host:
            filtered.insert(0, b'Host: ' + host_header.encode('latin1'))
        request = (f'{method} {origin} {version}\r\n'.encode('latin1')
                   + b'\r\n'.join(filtered) + b'\r\n\r\n')
        try:
            upstream.sendall(request + rest)
        except OSError:
            upstream.close()
            return
        _relay(client, upstream)


_guard_lock = threading.Lock()
_guard_proxy = None


def browser_proxy_url(environ=None):
    """Return the proxy Chrome must use for all requests (never bypass loopback)."""
    global _guard_proxy
    config = egress_config(environ)
    if config.mode == 'proxy':
        return proxy_url_for(config)
    with _guard_lock:
        if _guard_proxy is None:
            _guard_proxy = PublicEgressProxy().start()
        return _guard_proxy.url
