"""Run from the repo root with a directory containing extracted js, python, rust and cpp trees."""

import hashlib
from pathlib import Path
import re
import subprocess
import sys

out = Path("dev/log/issues/4350/pulls/4351/templates")
root = Path(sys.argv[1])
ref = sys.argv[2] if len(sys.argv) > 2 else "HEAD"
local = {}
for entry in subprocess.check_output(["git", "ls-tree", "-rz", ref]).decode().split("\0"):
    if entry:
        info, path = entry.split("\t", 1)
        local[path] = info.split()[-1]
blobs = set(local.values())

# A review index, not a claim that two implementations with similar names are equivalent.
roles = {
    "sources": r"apt-get|ubuntu\.sources|cran\.list",
    "inventory": r"ls-files|git diff|git_diff|changed.files",
    "size": r"wc -l|line.limit|file.size|count.lines|line.count",
    "dependencies": r"npm audit|dependabot|lockfile|cargo audit|pip-audit|dependency.review",
    "gates": r"needs:|pipeline-status|cancelled\(|always\(",
    "resilience": r"retry|retries|timeout|cancel-in-progress|concurrency:",
    "trust": r"secretlint|codeql|sarif|permissions:|persist-credentials",
    "release": r"changeset|changelog|publish|preflight|version.bump",
    "docker": r"docker|buildx|container",
    "quality": r"lint|format|syntax|lychee|prettier",
}
patterns = {name: re.compile(pattern, re.I) for name, pattern in roles.items()}


def describe(path, data):
    if path.startswith((".github/", "scripts/", ".husky/", "cmake/")) or "Dockerfile" in path:
        kind = "automation"
    elif "/" not in path:
        kind = "root"
    else:
        kind = path.split("/")[0]
    if b"\0" in data:
        return [kind, "binary", "-"]
    text = data.decode(errors="replace")
    matches = ",".join(key for key, pattern in patterns.items() if pattern.search(text))
    return [kind, str(len(text.splitlines())), matches or "-"]


for tree in sorted(out.glob("*.tree")):
    with tree.open() as paths, tree.with_suffix(".tsv").open("w") as report:
        next(paths)
        print("file", "same path", "identical blob anywhere", "area", "lines", "content signals", sep="\t", file=report)
        for line in paths:
            path, sha = line.rstrip().rsplit(" ", 1)
            data = (root / tree.stem / path).read_bytes()
            digest = hashlib.sha1(f"blob {len(data)}\0".encode() + data).hexdigest()
            if digest != sha:
                raise ValueError(f"{tree.stem}/{path} differs from snapshot")
            match = "identical" if local.get(path) == sha else "different" if path in local else "absent"
            print(path, match, int(sha in blobs), *describe(path, data), sep="\t", file=report)

with (out / "hive.tsv").open("w") as report:
    print("file", "blob", "area", "lines", "content signals", sep="\t", file=report)
    for path, sha in local.items():
        if path.startswith((".github/", "scripts/", ".husky/")) or "/" not in path or "Dockerfile" in path and path.startswith("coolify/"):
            data = subprocess.check_output(["git", "cat-file", "blob", sha])
            print(path, sha, *describe(path, data), sep="\t", file=report)
