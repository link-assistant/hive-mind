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
    packages = json.loads((root / "package-lock.json").read_text())["packages"]
    verify_tree(root, cache, packages, "node_modules/" + package, package)


def verify_tree(root, cache, packages, key, package):
    lock = packages[key]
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
    metadata = installed / "package.json"
    if metadata.is_symlink() or not metadata.is_file():
        raise ValueError("Missing or redirected package manifest")
    manifest = json.loads(metadata.read_text())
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
    if metadata not in files:
        raise ValueError("Missing archive manifest")
    # iterdir propagates enumeration errors. A partial listing cannot prove
    # that no additional module is shadowing an installed dependency.
    pending = [installed]
    while pending:
        for file in pending.pop().iterdir():
            if file.is_symlink():
                raise ValueError("Unexpected link in agent package")
            if file == installed / "node_modules":
                continue
            if file.is_dir():
                pending.append(file)
            elif file not in files:
                raise ValueError("Unexpected files in agent package")
    verify_nested(root, cache, packages, key)
    print(f"Verified {len(files)} files from {name}@{version}")


def verify_nested(root, cache, packages, key):
    prefix = key + "/node_modules/"
    nested = root / prefix
    expected = {k[len(prefix):]: record for k, record in packages.items()
                if k.startswith(prefix) and "/node_modules/" not in k[len(prefix):]}
    try:
        entries = list(nested.iterdir())
    except FileNotFoundError:
        entries = []
    found = set()
    bins = {}
    for entry in entries:
        if entry.is_symlink() or not entry.is_dir():
            raise ValueError("Redirected or unexpected dependency")
        if entry.name == ".bin":
            continue
        for child in entry.iterdir() if entry.name.startswith("@") else [entry]:
            name = child.relative_to(nested).as_posix()
            if name not in expected:
                raise ValueError("Unlocked nested dependency")
            verify_tree(root, cache, packages, prefix + name, name)
            found.add(name)
            for command, target in expected[name].get("bin", {}).items():
                binary = child / target
                if not binary.resolve().is_relative_to(child.resolve()) or not binary.is_file():
                    raise ValueError("Invalid nested command")
                bins[command] = binary.resolve()
    if any(not record.get("optional") and name not in found for name, record in expected.items()):
        raise ValueError("Missing nested dependency")
    if nested / ".bin" in entries:
        for link in (nested / ".bin").iterdir():
            if not link.is_symlink() or link.resolve() != bins.pop(link.name, None):
                raise ValueError("Unexpected nested command")
    if bins:
        raise ValueError("Missing nested command")


if __name__ == "__main__":
    verify(sys.argv[1], os.environ.get("npm_config_cache", Path.home() / ".npm"), sys.argv[2])
