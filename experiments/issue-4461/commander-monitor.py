"""Read-only contract tests for the installed monitor, using synthetic rows only."""
from pathlib import Path
import runpy
import time
import unittest

ROOT = Path(__file__).resolve().parents[2]
monitor = runpy.run_path(str(ROOT / "node_modules/agent-commander/src/monitor.py"))
SESSION = "11111111-2222-3333-4444-555555555555"
OTHER = "22222222-2222-3333-4444-555555555555"
OPEN_CODE = "ses_123456abcdef1234567890abcd"
PROMPT = "fixture-private-value"


def process(tool, *argv):
    row = monitor["invocation"](tool, [tool, *argv])
    row.update(pid=3456, ppid=1, start="100", state="S", uptime=600, recentCpu=0)
    return row


class Evidence(unittest.TestCase):
    def test_requested_identity_is_not_proof_of_a_live_session(self):
        for tool, args in [
            ("claude", ["-p", PROMPT, "--resume", SESSION]),
            ("qwen", ["-p", PROMPT, "--resume", SESSION]),
            ("codex", ["-p", PROMPT, "exec", "resume", SESSION]),
        ]:
            with self.subTest(tool=tool):
                row = process(tool, *args)
                self.assertEqual(row.get("requestedId"), SESSION)
                self.assertIsNone(row["session"])
                self.assertNotIn(PROMPT, repr(row))
        for tool, args in [
            ("gemini", ["--resume", "latest"]),
            ("codex", ["exec", "--model", "resume", PROMPT]),
        ]:
            row = process(tool, *args)
            self.assertIsNone(row.get("requestedId"))
            self.assertNotIn(PROMPT, repr(row))
        for tool, args, source in [
            ("claude", ["--resume", SESSION, "--fork-session"], SESSION),
            ("opencode", ["run", "--session", OPEN_CODE, "--fork"], OPEN_CODE),
        ]:
            row = process(tool, *args)
            self.assertEqual(row.get("sourceId"), source)
            self.assertIsNone(row.get("requestedId"))
            self.assertIsNone(row["session"])

    def test_conflicting_identity_never_justifies_cleanup(self):
        record = dict(tool="codex", pid=3456, start="100", sessionId=SESSION, status="completed")
        for conflict in [dict(tool="claude"), dict(pid=9999), dict(start="88"), dict(boot="old")]:
            row = process("codex", "exec")
            row.update(session=SESSION)
            self.assertNotEqual(monitor["classify"](row, [record | conflict]), "orphan")
        row = process("codex", "exec")
        row.update(session=SESSION)
        self.assertEqual(monitor["classify"](row, [record | dict(status="running")]), "active")
        monitor["prepare"](row, [], [record, record | dict(sessionId=OTHER)], "boot", False)
        self.assertTrue(row["ambiguous"])
        self.assertIsNone(row["session"])

    def test_fresh_launcher_evidence_and_stale_control(self):
        for tool in ("claude", "agent", "codex", "qwen", "gemini", "agy", "antigravity", "opencode"):
            for age in (0, 600):
                with self.subTest(tool=tool, age=age):
                    sid = OPEN_CODE if tool in ("agent", "opencode") else SESSION
                    row = process(tool)
                    record = dict(tool=tool, sessionId=sid, activity="active", prompt=PROMPT)
                    monitor["prepare"](row, [(record, time.time() - age)], [], "boot", False)
                    self.assertEqual(row["session"], sid)
                    self.assertEqual(row["associations"][0]["activity"], "observed" if age else "active")
                    self.assertNotIn(PROMPT, repr(row))

    def test_low_cpu_does_not_authorize_service_or_unknown_client_cleanup(self):
        for args, role in [
            (["app-server", "daemon", "pid-update-loop"], "supervisor"),
            (["app-server", "--listen", "unix://", "--managed-daemon"], "daemon"),
        ]:
            row = process("codex", *args)
            self.assertEqual(row["role"], role)
            self.assertTrue(monitor["blocked"](row))
        for evidence in [{}, dict(peers=[1234]), dict(unresolvedSockets=True), dict(unavailable=True)]:
            row = process("codex", "exec")
            row.update(evidence)
            self.assertTrue(monitor["blocked"](row))


if __name__ == "__main__":
    unittest.main()
