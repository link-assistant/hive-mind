"""Verify installed stock fixtures against their locked npm registry archives."""
import base64
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import sys
import tarfile


def digest(stream):
    return hashlib.file_digest(stream, "sha512").digest()


def verify(root, cache, package):
    root = Path(root)
    key = "node_modules/" + package
    lock = json.loads((root / "package-lock.json").read_text())["packages"][key]
    name = lock.get("name", package)
    version = lock["version"]
    if name != package and not (package == "@openai/codex-linux-x64" and
                                name == "@openai/codex" and version.endswith("-linux-x64")):
        raise ValueError("Unapproved package alias")
    url = f"https://registry.npmjs.org/{name}/-/{name.split('/')[-1]}-{version}.tgz"
    if lock["resolved"] != url or not lock["integrity"].startswith("sha512-"):
        raise ValueError("Expected a locked registry.npmjs.org package")
    expected = base64.b64decode(lock["integrity"][7:], validate=True)
    token = expected.hex()
    archive = Path(cache) / "_cacache/content-v2/sha512" / token[:2] / token[2:4] / token[4:]
    installed = root / key
    if installed.resolve() != root.resolve() / key:
        raise ValueError("Redirected agent package")
    manifest = json.loads((installed / "package.json").read_text())
    if (manifest["name"], manifest["version"]) != (name, version):
        raise ValueError("Agent identity differs from lock")
    files = set()
    with archive.open("rb") as source:
        if digest(source) != expected:
            raise ValueError("Registry archive failed its SHA-512 check")
        source.seek(0)
        with tarfile.open(fileobj=source, mode="r|gz") as tar:
            for entry in tar:
                if entry.isdir():
                    continue
                parts = PurePosixPath(entry.name).parts
                if len(parts) < 2 or parts[0] != "package" or ".." in parts or not entry.isfile():
                    raise ValueError("Unexpected archive member")
                target = installed.joinpath(*parts[1:])
                if (target.resolve() != target.absolute() or target in files or
                        not target.is_file() or target.stat().st_nlink != 1):
                    raise ValueError("Redirected or repeated package entry")
                with target.open("rb") as actual, tar.extractfile(entry) as original:
                    if digest(actual) != digest(original):
                        raise ValueError("Modified installed file " + str(target.relative_to(installed)))
                files.add(target)
    extras = [file for file in installed.rglob("*") if file.relative_to(installed).parts[0] != "node_modules"
              and (file.is_symlink() or (not file.is_dir() and file not in files))]
    if not files or extras:
        raise ValueError("Unexpected files in agent package")
    print(f"Verified {len(files)} files from {name}@{version}")


if __name__ == "__main__":
    verify(sys.argv[1], os.environ.get("npm_config_cache", Path.home() / ".npm"), sys.argv[2])
