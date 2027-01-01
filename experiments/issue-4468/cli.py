"""Compare every --help entry point in two disposable Linux checkouts."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from tempfile import TemporaryDirectory

from replay import offline


def help_flags(root, path):
    with TemporaryDirectory() as home:
        env = {"HOME": home, "TMPDIR": home, "PATH": os.environ["PATH"],
               "NODE_OPTIONS": "--max-old-space-size=192", "npm_config_offline": "true"}
        runtime = "bash" if path.endswith(".sh") else "node"
        child = subprocess.run([runtime, path, "--help"], env=env, cwd=root,
                               stdin=subprocess.DEVNULL, capture_output=True)
        output = child.stdout + child.stderr
        assert child.returncode == 0 and output, (path, child.returncode)
        return set(re.findall(r"(?<![\w-])--[a-z][\w-]*", output.decode()))


if __name__ == "__main__":
    base, candidate = map(Path, sys.argv[1:])
    first, second = (json.loads((root / "package.json").read_text()) for root in (base, candidate))
    assert first["bin"] == second["bin"]
    assert first["engines"]["node"] == second["engines"]["node"]
    offline()
    for command, binary in first["bin"].items():
        old = help_flags(base, binary)
        new = help_flags(candidate, binary)
        print(command, len(old), len(new), "added", sorted(new - old), "removed", sorted(old - new))
        assert old <= new, command
