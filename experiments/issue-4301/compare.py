"""Compare complete Git tree listings and fingerprint CI files from four GitHub tarballs."""
import gzip
import hashlib
from pathlib import Path
import re
import subprocess
import sys
import tarfile

out = Path('dev/log/issues/4301/pulls/4303')
local = subprocess.check_output(['git', 'ls-tree', '-r', '--name-only', 'HEAD'], text=True).splitlines()
ci = re.compile(r'^(?:\.github/|\.husky/|scripts/|Dockerfile|coolify/|.*(?:ci[-_]|workflow|pipeline|release|audit|changeset|dependabot|preflight|codeql|lockfile|secretlint|shellcheck|actionlint|zizmor|lychee)|[^/]+\.(?:lock|toml|json)$)', re.I)


def fingerprint(source):
    text = source.decode('utf-8', 'replace')
    signals = ['timeout-minutes', 'concurrency', 'cancel-in-progress', 'persist-credentials', 'permissions:', 'fail-fast', 'git ls-files', 'audit', 'retry', 'changeset', 'preflight', 'yanked', 'shellcheck', 'zizmor', 'actionlint', 'codeql', 'secretlint', 'lychee']
    return [hashlib.sha256(source).hexdigest(), ','.join(key for key in signals if key in text.lower()) or '-']


def selected(path):
    return not path.startswith(('docs/', 'dev/', 'node_modules/')) and ci.search(path)


ours = {p: fingerprint(Path(p).read_bytes()) for p in local if selected(p) and Path(p).is_file()}
with (out / 'comparison.tsv').open('w') as report, gzip.open(out / 'trees.tsv.gz', 'wt') as tree:
    print('revision', 'path', 'same path in hive-mind', 'sha256', 'signals', sep='\t', file=report)
    for p in local:
        print('hive-mind', p, sep='\t', file=tree)
    for p, values in ours.items():
        print('hive-mind', p, 'local', *values, sep='\t', file=report)
    for archive in sys.argv[1:]:
        seen = count = 0
        with tarfile.open(archive, 'r|gz') as tar:
            for entry in tar:
                if not entry.isfile() and not entry.issym():
                    continue
                rev, p = entry.name.split('/', 1)
                print(rev, p, sep='\t', file=tree)
                seen += 1
                if selected(p) and entry.isfile():
                    values = fingerprint(tar.extractfile(entry).read())
                    match = 'identical' if ours.get(p) == values else 'different' if p in ours else 'absent'
                    print(rev, p, match, *values, sep='\t', file=report)
                    count += 1
        print(rev, seen, count)
print('hive-mind', len(local), len(ours))
