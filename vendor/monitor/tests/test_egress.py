"""Security tests for public-target validation and the browser egress guard."""
import socket
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from unittest.mock import Mock, patch

from apps.workbench.bidmonitor_workbench.collectors import browser, egress, transport


def records(*addresses, port=443):
    output = []
    for address in addresses:
        family = socket.AF_INET6 if ':' in address else socket.AF_INET
        sockaddr = (address, port, 0, 0) if family == socket.AF_INET6 else (address, port)
        output.append((family, socket.SOCK_STREAM, 6, '', sockaddr))
    return output


class ValidationTests(unittest.TestCase):
    def test_direct_mode_rejects_all_non_public_addresses(self):
        for address in ('127.0.0.1', '10.0.0.1', '192.168.1.1', '169.254.169.254', '::1',
                        'fc00::1', '198.18.1.40', '2001:2::12a'):
            with self.subTest(address=address):
                with self.assertRaises(ValueError):
                    egress.resolve_public_target('public.example', 443, resolver=lambda *a, **k: records(address))

    def test_mixed_public_private_dns_is_rejected(self):
        with self.assertRaises(ValueError):
            egress.resolve_public_target('public.example', 443,
                                         resolver=lambda *a, **k: records('8.8.8.8', '10.0.0.1'))

    def test_public_target_is_accepted_and_literal_hosts_are_checked(self):
        resolved = egress.validate_public_target('https://public.example/path', environ={},
                                                  resolver=lambda *a, **k: records('8.8.8.8'))
        self.assertEqual(resolved, 'https://public.example/path')
        with self.assertRaises(ValueError):
            egress.validate_public_target('http://127.0.0.1/', environ={})
        with self.assertRaises(ValueError):
            egress.validate_public_target('http://localhost/', environ={})
        with self.assertRaises(ValueError):
            egress.validate_public_target('http://public.example@evil.example/', environ={})
        with self.assertRaises(ValueError):
            egress.validate_public_target('file:///etc/passwd', environ={})

    def test_proxy_mode_uses_configured_proxy_and_rejects_private_literals(self):
        env = {'BIDMONITOR_EGRESS_MODE': 'proxy', 'BIDMONITOR_EGRESS_PROXY': 'http://proxy.example:3128'}
        called = []
        egress.validate_public_target('https://public.example/', environ=env,
                                      resolver=lambda *a, **k: called.append(a))
        self.assertEqual(called, [])
        for url in ('http://127.0.0.1/', 'http://[::1]/', 'http://localhost/'):
            with self.subTest(url=url), self.assertRaises(ValueError):
                egress.validate_public_target(url, environ=env)
        with self.assertRaises(ValueError):
            egress.validate_public_target('https://public.example/', environ={'BIDMONITOR_EGRESS_MODE': 'proxy'})

    def test_proxy_mode_rejects_internal_local_and_single_label_literals(self):
        env = {'BIDMONITOR_EGRESS_MODE': 'proxy', 'BIDMONITOR_EGRESS_PROXY': 'http://proxy.example:3128'}
        called = []
        resolver = lambda *a, **k: called.append(a)
        for url in ('http://metadata.google.internal/computeMetadata/v1/', 'http://printer.local/',
                    'http://nas.internal/', 'http://intranet/', 'http://metadata/',
                    'https://service:8443/', 'http://localhost./'):
            with self.subTest(url=url), self.assertRaises(ValueError):
                egress.validate_public_target(url, environ=env, resolver=resolver)
            with self.subTest(diagnose=url):
                self.assertFalse(egress.diagnose(url, environ=env, resolver=resolver)['ok'])
        self.assertEqual(called, [])
        # Public multi-label domains are still delegated to the configured proxy.
        self.assertEqual(egress.validate_public_target('https://ggzy.guizhou.gov.cn/', environ=env,
                                                       resolver=resolver), 'https://ggzy.guizhou.gov.cn/')
        self.assertEqual(called, [])

    def test_diagnose_distinguishes_fake_ip_from_public(self):
        diag = egress.diagnose('https://www.ggzy.gov.cn/', environ={},
                               resolver=lambda *a, **k: records('198.18.1.40'))
        self.assertFalse(diag['ok'])
        self.assertIn('198.18.0.0/15', diag['reason'])
        diag = egress.diagnose('https://public.example/', environ={},
                               resolver=lambda *a, **k: records('8.8.8.8'))
        self.assertTrue(diag['ok'])


class GuardProxyTests(unittest.TestCase):
    def setUp(self):
        self.proxy = egress.PublicEgressProxy().start()

    def tearDown(self):
        self.proxy.close()

    def _request(self, payload):
        with socket.create_connection(('127.0.0.1', self.proxy.port), timeout=5) as client:
            client.sendall(payload)
            return client.recv(4096)

    def test_guard_blocks_connect_and_plain_requests_to_private_targets(self):
        for payload in (
            b'CONNECT 127.0.0.1:22 HTTP/1.1\r\nHost: 127.0.0.1:22\r\n\r\n',
            b'CONNECT localhost:80 HTTP/1.1\r\nHost: localhost:80\r\n\r\n',
            b'GET http://127.0.0.1:80/secret HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n',
            b'GET http://169.254.169.254/latest/meta-data/ HTTP/1.1\r\nHost: 169.254.169.254\r\n\r\n',
        ):
            with self.subTest(payload=payload[:35]):
                self.assertIn(b' 403 ', self._request(payload))

    def test_guard_tunnels_connect_when_resolver_returns_public_peer(self):
        listener = socket.socket()
        listener.bind(('127.0.0.1', 0))
        listener.listen(1)
        echo_port = listener.getsockname()[1]
        done = threading.Event()

        def echo():
            conn, _ = listener.accept()
            with conn:
                data = conn.recv(64)
                conn.sendall(b'echo:' + data)
            done.set()

        thread = threading.Thread(target=echo, daemon=True)
        thread.start()
        proxy = egress.PublicEgressProxy(
            resolver=lambda host, port, type=None: records('127.0.0.1', port=echo_port)).start()
        self.addCleanup(proxy.close)
        # Only this test substitutes a local peer for the public address check so
        # the tunnel mechanics can run without external network access.
        with patch.object(egress, 'is_public_address', return_value=True):
            with socket.create_connection(('127.0.0.1', proxy.port), timeout=5) as client:
                client.sendall(b'CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n')
                self.assertIn(b'200 Connection Established', client.recv(4096))
                client.sendall(b'ping')
                self.assertEqual(client.recv(64), b'echo:ping')
        self.assertTrue(done.wait(3))
        listener.close()

    def test_guard_forwards_plain_http_only_to_validated_host(self):
        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                body = self.path.encode('ascii')
                self.send_response(200)
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, *args):
                pass

        server = HTTPServer(('127.0.0.1', 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        port = server.server_address[1]
        proxy = egress.PublicEgressProxy(
            resolver=lambda host, p, type=None: records('127.0.0.1', port=port)).start()
        self.addCleanup(proxy.close)
        with patch.object(egress, 'is_public_address', return_value=True):
            with socket.create_connection(('127.0.0.1', proxy.port), timeout=5) as client:
                client.sendall(b'GET http://example.test/hello?x=1 HTTP/1.1\r\nHost: example.test\r\n\r\n')
                response = b''
                while True:
                    chunk = client.recv(4096)
                    if not chunk:
                        break
                    response += chunk
        self.assertIn(b'200 OK', response)
        self.assertTrue(response.endswith(b'/hello?x=1'))
        server.shutdown()
        server.server_close()


class SessionAndBrowserTests(unittest.TestCase):
    def test_public_session_uses_explicit_proxy_mode_and_never_env(self):
        with patch.dict('os.environ', {'BIDMONITOR_EGRESS_MODE': 'proxy',
                                       'BIDMONITOR_EGRESS_PROXY': 'http://proxy.example:3128'}, clear=False):
            with transport.public_session() as session:
                self.assertFalse(session.trust_env)
                self.assertEqual(session.proxies.get('https'), 'http://proxy.example:3128')
                self.assertEqual(session.proxies.get('http'), 'http://proxy.example:3128')
        with patch.dict('os.environ', {'BIDMONITOR_EGRESS_MODE': 'direct',
                                       'HTTP_PROXY': 'http://ignored.example:3128'}, clear=False):
            with transport.public_session() as session:
                self.assertFalse(session.trust_env)
                self.assertNotIn('http', session.proxies)

    def test_browser_arguments_force_proxy_and_disable_quic(self):
        with patch.object(browser.egress, 'browser_proxy_url', return_value='http://127.0.0.1:34567'):
            arguments = browser._browser_proxy_arguments()
        self.assertIn('--proxy-server=http://127.0.0.1:34567', arguments)
        self.assertIn('--proxy-bypass-list=<-loopback>', arguments)
        self.assertIn('--disable-quic', arguments)

    def test_rendered_page_rejects_private_start_before_creating_driver(self):
        with patch.object(browser, 'SELENIUM_AVAILABLE', True), \
                patch.object(browser, '_get_driver') as get_driver:
            with self.assertRaises(ValueError):
                browser.rendered_page('http://127.0.0.1/secret')
            get_driver.assert_not_called()

    def test_rendered_page_rejects_private_final_url(self):
        driver = Mock(current_url='http://10.0.0.8/secret', page_source='<html>secret</html>')
        calls = iter([None, ValueError('private')])

        def validate(url, **kwargs):
            value = next(calls)
            if isinstance(value, Exception):
                raise value
            return url

        with patch.object(browser, 'SELENIUM_AVAILABLE', True), \
                patch.object(browser, '_get_driver', return_value=driver), \
                patch.object(browser, '_record'), \
                patch.object(browser.transport, 'acquire_host'), \
                patch.object(browser.egress, 'validate_public_target', side_effect=validate):
            with self.assertRaises(browser.RenderUnavailable):
                browser.rendered_page('https://public.example/', wait=0)
        driver.get.assert_called_once_with('https://public.example/')


if __name__ == '__main__':
    unittest.main()
