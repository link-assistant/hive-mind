#!/usr/bin/env python3
"""Reproduce a canceled Gemini proxy preconnect on a bounded loopback socket."""
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import socket
import ssl
import struct
import subprocess
import tempfile
import threading

from gemini_tls_proxy import handle_gemini_tunnel


def read_headers(connection):
    headers = b''
    while b'\r\n\r\n' not in headers:
        part = connection.recv(1024)
        assert part and len(headers) < 4096, headers
        headers += part
    return headers


def verify_proxy(certificate, key):
    server_tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server_tls.load_cert_chain(certificate, key)
    client_tls = ssl.create_default_context(cafile=str(certificate))
    handled = threading.Event()
    errors = []
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_CONNECT(self):
            self.connection.settimeout(4)
            try:
                handle_gemini_tunnel(self, server_tls, errors)
            finally:
                handled.set()

        def do_GET(self):
            requests.append(self.path)
            self.send_response(204)
            self.end_headers()

    with ThreadingHTTPServer(('127.0.0.1', 0), Handler) as server:
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()

        def open_tunnel():
            peer = socket.create_connection(server.server_address, timeout=4)
            peer.sendall(b'CONNECT fixture.invalid:443 HTTP/1.1\r\nHost: fixture.invalid\r\n\r\n')
            assert b' 200 ' in read_headers(peer)
            return peer

        try:
            with open_tunnel() as canceled:
                canceled.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack('ii', 1, 0))
            assert handled.wait(4)
            assert not errors and not requests, (errors, requests)

            handled.clear()
            with open_tunnel() as malformed:
                malformed.sendall(b'plain text instead of TLS')
                assert handled.wait(4)
            assert errors == ['ProxyHandshake:SSLError'] and not requests, (errors, requests)

            errors.clear()
            handled.clear()
            with open_tunnel() as tunnel:
                with client_tls.wrap_socket(tunnel, server_hostname='fixture.invalid') as secure:
                    secure.sendall(b'GET /model HTTP/1.1\r\nHost: fixture.invalid\r\nConnection: close\r\n\r\n')
                    assert b' 204 ' in read_headers(secure)
            assert handled.wait(4)
            assert not errors and requests == ['/model'], (errors, requests)
        finally:
            server.shutdown()
            worker.join(4)


if __name__ == '__main__':
    with tempfile.TemporaryDirectory(prefix='hive-gemini-tls-') as temporary:
        certificate = Path(temporary) / 'cert.pem'
        key = Path(temporary) / 'key.pem'
        subprocess.run(
            ['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj',
             '/CN=fixture.invalid', '-keyout', str(key), '-out', str(certificate)],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True,
        )
        verify_proxy(certificate, key)
    print('Gemini TLS proxy preserves request checks after a canceled preconnect.')
