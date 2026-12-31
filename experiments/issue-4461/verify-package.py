"""Exercise archive mismatch, local drift and an extra file without agent code."""
import base64
import hashlib
import io
import json
from pathlib import Path
import runpy
import tarfile
import tempfile

verify = runpy.run_path("scripts/verify-agent-package.py")["verify"]
with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    folder = root / "node_modules/synthetic"
    folder.mkdir(parents=True)
    manifest = folder / "package.json"
    manifest.write_text('{"name":"synthetic","version":"1.0.0"}')
    data = io.BytesIO()
    with tarfile.open(fileobj=data, mode="w:gz") as tar:
        tar.add(manifest, arcname="package/package.json")
    digest = hashlib.sha512(data.getvalue()).digest()
    key = digest.hex()
    cache = root / "_cacache/content-v2/sha512" / key[:2] / key[2:4] / key[4:]
    cache.parent.mkdir(parents=True)
    cache.write_bytes(data.getvalue())
    lock = {"version": "1.0.0", "resolved": "https://registry.npmjs.org/synthetic/-/synthetic-1.0.0.tgz",
            "integrity": "sha512-" + base64.b64encode(digest).decode()}
    (root / "package-lock.json").write_text(json.dumps({"packages": {"node_modules/synthetic": lock}}))
    verify(root, root, "synthetic")
    extra = folder / "untracked"
    for target in (extra, manifest, cache):
        original = target.read_bytes() if target.exists() else None
        target.write_bytes((original or b"") + b" ")
        try:
            verify(root, root, "synthetic")
        except ValueError:
            pass
        else:
            raise AssertionError("modified file accepted")
        if original is None:
            target.unlink()
        else:
            target.write_bytes(original)

    nested = folder / "node_modules"
    nested.mkdir()
    verify(root, root, "synthetic")
    for candidate in (nested / "injected.js", nested / "unlocked", nested / ".bin"):
        candidate.symlink_to(manifest)
        try:
            verify(root, root, "synthetic")
        except ValueError:
            pass
        else:
            raise AssertionError("nested substitution accepted")
        candidate.unlink()
    nested.rmdir()
    nested.symlink_to(root, target_is_directory=True)
    try:
        verify(root, root, "synthetic")
    except ValueError:
        pass
    else:
        raise AssertionError("redirected dependencies accepted")
    nested.unlink()

    # A second locked copy must be checked against its own archive even if
    # the parent package is intact.
    child = nested / "synthetic"
    child.mkdir(parents=True)
    copy = child / "package.json"
    copy.write_bytes(manifest.read_bytes())
    (root / "package-lock.json").write_text(json.dumps({"packages": {
        "node_modules/synthetic": lock,
        "node_modules/synthetic/node_modules/synthetic": lock,
    }}))
    verify(root, root, "synthetic")
    for replacement in (manifest.read_bytes() + b" ", None):
        if replacement is None:
            copy.unlink()
            child.rmdir()
        else:
            copy.write_bytes(replacement)
        try:
            verify(root, root, "synthetic")
        except ValueError:
            pass
        else:
            raise AssertionError("modified or missing nested dependency accepted")

    for key, value in (("name", "fork"), ("name", "@openai/codex")):
        fake = dict(lock, **{key: value})
        (root / "package-lock.json").write_text(json.dumps({"packages": {"node_modules/synthetic": fake}}))
        try:
            verify(root, root, "synthetic")
        except ValueError as error:
            assert "alias" in str(error)
        else:
            raise AssertionError("unapproved alias accepted")
