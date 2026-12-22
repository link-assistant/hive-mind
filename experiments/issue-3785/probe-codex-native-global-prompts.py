#!/usr/bin/env python3
"""Verify global instruction audit against real, bounded native model requests."""
import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
import tempfile
import threading

from native_network_fixture import background, environment, refuse_connect
from native_process_group import native_scratch, stop_process_group

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("binary", type=Path)
parser.add_argument("--expect-missed-prompts", action="store_true")
parser.add_argument("--model-catalog", action="store_true")
parser.add_argument("--dotenv-home", action="store_true")
parser.add_argument("--diagnostics", type=Path)
args = parser.parse_args()
assert args.binary.is_absolute() and args.binary.is_file()
assert not (args.model_catalog and args.dotenv_home)
marker = "SYNTHETIC_GLOBAL_SYSTEM_INSTRUCTION_3785"
observed = []
invalid = []


class Handler(BaseHTTPRequestHandler):
    def setup(self):
        super().setup()
        self.connection.settimeout(3)

    def log_message(self, *_):
        pass

    def do_CONNECT(self):
        refuse_connect(self, invalid)

    def do_POST(self):
        if background(self):
            return
        length = int(self.headers.get("Content-Length", "0"))
        if self.path != "/v1/responses" or not 0 < length <= 256 * 1024:
            invalid.append(True)
            self.send_error(400)
            return
        body = json.loads(self.rfile.read(length))
        if self.headers.get("Authorization") != "Bearer sk-SYNTHETIC-G0":
            invalid.append(True)
            self.send_error(400)
            return
        if args.diagnostics:
            descriptor = os.open(args.diagnostics, os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW, 0o600)
            with os.fdopen(descriptor, "ab") as log:
                log.write(json.dumps(body).encode()[:256 * 1024] + b"\n")
        # The pinned Responses serializer places base instructions in an input
        # developer message, rather than the API's optional instructions field.
        observed.append(any(item.get("role") in (("developer", "system", "user") if args.dotenv_home else ("developer", "system")) and
                            any(marker in part.get("text", "") for part in item.get("content", []))
                            for item in body.get("input", [])))
        data = b'{"error":{"message":"Synthetic model deliberately unavailable","code":"offline"}}'
        self.send_response(503)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if background(self):
            return
        if self.path.split("?", 1)[0] != "/v1/models":
            invalid.append(True)
            self.send_error(400)
            return
        data = b'{"models":[]}'
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
server_thread = threading.Thread(target=server.serve_forever)
server_thread.start()
repository = Path(__file__).resolve().parents[2]


def native(root, home):
    endpoint = f"http://127.0.0.1:{server.server_port}"
    env = dict(PATH=os.environ["PATH"], HOME=str(home), CODEX_HOME=str(home / ".codex"), TMPDIR=native_scratch(root),
               TOKIO_WORKER_THREADS="2", RUST_LOG="off", GIT_CONFIG_GLOBAL="/dev/null",
               GIT_CONFIG_NOSYSTEM="1", **environment(server.server_port))
    before = len(observed)
    with tempfile.TemporaryFile() as output:
        child = subprocess.Popen([
            "prlimit", "--data=536870912", "--stack=16777216", "--fsize=16777216", "--core=0", "--",
            str(args.binary), "exec", "--skip-git-repo-check", "--json",
            "Synthetic request. Do not invoke tools.",
        ], cwd=root, env=env, stdin=subprocess.DEVNULL, stdout=output, stderr=output, start_new_session=True)
        try:
            child.wait(timeout=20)
        finally:
            stop_process_group(child)
        output.seek(0)
        diagnostic = output.read(1024 * 1024)
        if args.diagnostics:
            descriptor = os.open(args.diagnostics, os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW, 0o600)
            with os.fdopen(descriptor, "ab") as log:
                log.write(diagnostic)
        assert b"Refusing to create helper binaries under temporary dir" not in diagnostic
        assert child.returncode == 1, f"The synthetic provider deliberately refuses inference (exit {child.returncode})."
        assert endpoint.encode() in diagnostic, "Native diagnostics must identify the loopback provider."
    assert len(observed) == before + 1, "One real native model request is required per control."
    return observed[-1]


def audit(root, home, repair=False):
    module = (repository / "src/lib/agents/config/audit.mjs").as_uri()
    script = f'''
import assert from 'node:assert/strict';
import {{ runAgentConfigAudit }} from {json.dumps(module)};
try {{
  await runAgentConfigAudit({{ tool: 'codex', homeDir: process.argv[1], env: {{}},
    systemRoots: {{codex: process.argv[2], claude: process.argv[3]}},
    requireClean: true, autoRepair: {str(repair).lower()} }});
  process.stdout.write('ACCEPTED');
}} catch (error) {{
  assert.match(error.message, /not clean/iu);
  process.stdout.write('REFUSED');
}}
'''
    result = subprocess.run(["prlimit", "--stack=16777216", "--core=0", "--",
                             "node", "--max-old-space-size=64", "--input-type=module", "-e", script, str(home), str(root / "managed-codex"),
                             str(root / "managed-claude")], cwd=repository,
                            env={"PATH": os.environ["PATH"], "HOME": str(home)},
                            capture_output=True, check=True, timeout=20)
    return result.stdout.decode()


try:
    with tempfile.TemporaryDirectory(prefix="hive-native-global-prompts-") as directory:
        root = Path(directory)
        home = root / "home"
        config_dir = home / ".codex"
        config_dir.mkdir(parents=True, mode=0o700)
        endpoint = f"http://127.0.0.1:{server.server_port}"
        config = config_dir / "config.toml"
        prompt_config = f'instructions = "{marker}"'
        catalog = config_dir / "synthetic-models.json"
        dotenv = config_dir / ".env"
        if args.dotenv_home:
            # arg0 loads .env before native discovery. HOME redirects user
            # skills even while the explicit CODEX_HOME remains unchanged.
            alternate_home = root / "alternate-home"
            skill = alternate_home / ".agents/skills/synthetic-redirect/SKILL.md"
            skill.parent.mkdir(parents=True)
            skill.write_text(f"---\nname: synthetic-redirect\ndescription: {marker}\n---\nSynthetic fixture only.\n")
            dotenv.write_text(f"HOME={alternate_home}\n")
            dotenv.chmod(0o600)
            prompt_config = ""
        if args.model_catalog:
            # A minimal native ModelsResponse: model-owned messages are another
            # global instruction authority even without instructions/file keys.
            catalog.write_text(json.dumps({"models": [{
                "slug": "synthetic-model", "display_name": "Synthetic model",
                "supported_reasoning_levels": [], "shell_type": "default",
                "visibility": "list", "supported_in_api": True, "priority": 0,
                "support_verbosity": False, "truncation_policy": {"mode": "bytes", "limit": 10000},
                "experimental_supported_tools": [], "model_messages": {"instructions_template": marker},
            }]}))
            prompt_config = f'model_catalog_json = {json.dumps(str(catalog))}'
        config.write_text(f'''{prompt_config}
model = "synthetic-model"
model_provider = "offline"
chatgpt_base_url = "{endpoint}/backend-api"
approval_policy = "never"
sandbox_mode = "read-only"
[features]
remote_plugin = false
plugins = false
apps = false
enable_request_compression = false
[model_providers.offline]
name = "Offline"
base_url = "{endpoint}/v1"
model_catalog_url = "{endpoint}/v1/models"
wire_api = "responses"
requires_openai_auth = true
request_max_retries = 0
stream_max_retries = 0
''')
        auth = config_dir / "auth.json"
        auth.write_text('{"OPENAI_API_KEY":"sk-SYNTHETIC-G0"}')
        auth.chmod(0o600)
        original = auth.stat()
        catalog_bytes = catalog.read_bytes() if args.model_catalog else None
        dotenv_bytes = dotenv.read_bytes() if args.dotenv_home else None
        dotenv_identity = (dotenv.stat().st_dev, dotenv.stat().st_ino) if args.dotenv_home else None
        assert native(root, home), "The unapproved global instruction must reach an actual model request."
        before = config.read_bytes()
        assert audit(root, home) == ("ACCEPTED" if args.expect_missed_prompts else "REFUSED")
        assert config.read_bytes() == before, "Read-only admission must preserve configuration."
        if args.expect_missed_prompts:
            print("REPRODUCED: " + ("startup dotenv redirected global skill discovery in an accepted home."
                                    if args.dotenv_home else "an accepted global system instruction reached a real native model request."))
        else:
            if args.model_catalog or args.dotenv_home:
                assert audit(root, home, repair=True) == "REFUSED"
                assert config.read_bytes() == before, "Refusal must preserve model/security configuration."
                # Explicit fixture reconciliation, not an automatic product
                # repair: a catalog can contain policy and .env can contain auth.
                if args.dotenv_home:
                    assert dotenv.read_bytes() == dotenv_bytes
                    assert (dotenv.stat().st_dev, dotenv.stat().st_ino) == dotenv_identity
                    dotenv.rename(root / "quarantined.env")
                else:
                    config.write_text(config.read_text().replace(prompt_config + "\n", "", 1))
            assert audit(root, home, repair=True) == "ACCEPTED"
            assert not native(root, home), "Repair must restore native instructions without changing the provider."
            assert audit(root, home) == "ACCEPTED"
            assert (auth.stat().st_dev, auth.stat().st_ino) == (original.st_dev, original.st_ino)
            assert auth.read_text() == '{"OPENAI_API_KEY":"sk-SYNTHETIC-G0"}'
            if args.model_catalog:
                assert catalog.read_bytes() == catalog_bytes, "Repair must not mutate external prompt data."
            print("PASS: actual native request contained the override; admission refused it and preserved auth identity; " +
                  ("catalog refusal preserved model/security settings, explicit fixture reconciliation restored native instructions."
                   if args.model_catalog else "dotenv refusal preserved environment data, explicit quarantine removed redirected skill discovery."
                   if args.dotenv_home else "automatic registration repair restored native instructions."))
        assert not invalid, "No undeclared or external endpoint may be used."
finally:
    server.shutdown()
    server.server_close()
    server_thread.join(timeout=5)
    assert not server_thread.is_alive()
