#!/usr/bin/env python3
"""Compare uploads of untransformed JavaScript with Sentry CLI 3.8.3."""

from email import policy
from email.parser import BytesParser
from http.server import BaseHTTPRequestHandler, HTTPServer
from io import BytesIO
import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from threading import Thread
from zipfile import ZipFile


ORGANIZATION = "/api/0/organizations/example"
CHUNKS = f"{ORGANIZATION}/chunk-upload/"
ASSEMBLE = f"{ORGANIZATION}/artifactbundle/assemble/"
PLAIN_SOURCE = b"export const value = 42;\n"
MAPPED_SOURCE = b"export default 42;\n//# sourceMappingURL=mapped.mjs.map\n"


class FixtureSentry(BaseHTTPRequestHandler):
    uploaded_chunks = []

    def send_json(self, payload):
        body = json.dumps(payload).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path != CHUNKS:
            self.send_error(404)
            return
        self.send_json({
            "url": f"http://127.0.0.1:{self.server.server_port}{CHUNKS}",
            "chunkSize": 8388608,
            "chunksPerRequest": 1,
            "maxRequestSize": 16777216,
            "concurrency": 1,
            "hashAlgorithm": "sha1",
            "accept": [],
        })

    def do_POST(self):
        length = int(self.headers["Content-Length"])
        if length > 65536:
            self.send_error(413)
            return
        body = self.rfile.read(length)
        if self.path == CHUNKS:
            envelope = f"Content-Type: {self.headers['Content-Type']}\r\n\r\n".encode()
            message = BytesParser(policy=policy.default).parsebytes(envelope + body)
            self.uploaded_chunks.extend(part.get_payload(decode=True) for part in message.iter_parts())
            self.send_json([])
        elif self.path == ASSEMBLE:
            if self.uploaded_chunks:
                self.send_json({"state": "created", "missingChunks": []})
            else:
                self.send_json({"state": "not_found", "missingChunks": json.loads(body)["chunks"]})
        else:
            self.send_error(404)

    def log_message(self, *_):
        pass


def upload(directory, server, options):
    FixtureSentry.uploaded_chunks.clear()
    result = subprocess.run(
        [
            "npm", "exec", "--yes", "--package=@sentry/cli@3.8.3", "--", "sentry-cli",
            "sourcemaps", "upload", "./src", "--release", "1.0.0",
            "--org", "example", "--project", "untransformed", "--url-prefix", "~/src",
            *options,
        ],
        cwd=directory,
        env={
            **os.environ,
            "SENTRY_URL": f"http://127.0.0.1:{server.server_port}",
            "SENTRY_AUTH_TOKEN": "fixture",
        },
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        check=False,
    )
    print(result.stdout.strip())
    assert result.returncode == 0, "Sentry CLI must succeed against the fixture endpoint"
    assert "~/src/mapped.mjs (sourcemap at mapped.mjs.map)" in result.stdout
    assert len(FixtureSentry.uploaded_chunks) == 1, "The fixture must receive one bundle"
    with ZipFile(BytesIO(FixtureSentry.uploaded_chunks[0])) as bundle:
        contents = [bundle.read(name) for name in bundle.namelist()]
    assert PLAIN_SOURCE in contents, "The upload must retain the untransformed source"
    assert MAPPED_SOURCE in contents, "The upload must retain explicit map references"
    assert any(b'"version":3' in value and b'"mappings"' in value for value in contents)
    return result.stdout


def main():
    with TemporaryDirectory() as directory, HTTPServer(("127.0.0.1", 0), FixtureSentry) as server:
        sources = Path(directory) / "src"
        sources.mkdir()
        (sources / "plain.mjs").write_bytes(PLAIN_SOURCE)
        (sources / "mapped.mjs").write_bytes(MAPPED_SOURCE)
        (sources / "mapped.mjs.map").write_text(json.dumps({
            "version": 3,
            "sources": ["input.mjs"],
            "sourcesContent": ["export default 42;"],
            "names": [],
            "mappings": "AAAA",
        }), encoding="utf-8")
        worker = Thread(target=server.serve_forever)
        worker.start()
        try:
            warning = "warning: could not determine a source map reference"
            print("Default upload")
            assert warning in upload(directory, server, [])
            print("\nUpload with --no-sourcemap-reference")
            assert warning not in upload(directory, server, ["--no-sourcemap-reference"])
        finally:
            server.shutdown()
            worker.join()
    print("\nBoth uploads preserved the source and explicit map. Only the default emitted the warning.")


if __name__ == "__main__":
    main()
