"""Audit the recorded migration against the pre-refactor tree from the repo root."""
import collections
import json
import posixpath
import re
import subprocess
from pathlib import Path

BASE = 'ca4610d10733e13d3ce1a1026e28287c04cad91c'
DATA = Path('dev/log/issues/1422/pulls/4429')
moves = dict(line.split('\t') for line in (DATA / 'moves.tsv').read_text().splitlines()[1:])
before = set(subprocess.check_output(['git', 'ls-tree', '-r', '--name-only', BASE], text=True).splitlines())
after = set(subprocess.check_output(['git', 'ls-files'], text=True).splitlines())
assert not moves.keys() - before, moves.keys() - before
assert not set(moves.values()) - after, set(moves.values()) - after
assert len(moves) == len(set(moves.values()))


def inventory(files):
    source = [name for name in files if name.startswith('src/')]
    counts = collections.Counter(map(posixpath.dirname, source))
    return {
        'sourceFiles': len(source),
        'directlyInSrc': counts['src'],
        'overWarning': {name: counts[name] for name in sorted(counts) if counts[name] > 15},
        'githubFiles': sum(name.startswith('src/lib/github/') for name in source),
        'legacyLibraryNames': sum(bool(re.search(r'\.lib\.[cm]?js$', name)) for name in files),
    }


# Only literal relative module specifiers. Runtime paths and fixture source
# strings require separate tests. Skip specifiers absent from the base tree.
specifier = re.compile(rb"""(?:from\s+|import\s*\(?\s*)['"](\.{1,2}/[^'"\s]+\.(?:[cm]?js|json))['"]""")


def imports(name, source):
    directory = posixpath.dirname(name)
    return {posixpath.normpath(posixpath.join(directory, ref.decode())) for ref in specifier.findall(source)}


print(json.dumps({'base': BASE, 'before': inventory(before), 'after': inventory(after), 'moves': len(moves)}, indent=2))
checked = 0
extracted = 0
with subprocess.Popen(['git', 'cat-file', '--batch'], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as git:
    for old in sorted(before):
        if not old.endswith('.mjs') or not old.startswith(('src/', 'scripts/', 'tests/', 'examples/', 'experiments/')):
            continue
        new = moves.get(old, old)
        git.stdin.write(f'{BASE}:{old}\n'.encode())
        git.stdin.flush()
        size = int(git.stdout.readline().split()[-1])
        original = imports(old, git.stdout.read(size)) & before
        assert git.stdout.read(1) == b'\n'
        current = imports(new, Path(new).read_bytes())
        for target in sorted(original):
            checked += 1
            if moves.get(target, target) not in current and target not in current & after:
                # A mixed module can now reach a dependency via an extracted adapter.
                assert any(
                    moves.get(target, target) in imports(adapter, Path(adapter).read_bytes())
                    for adapter in current if adapter.startswith('src/lib/github/') and adapter in after
                ), (new, target)
                extracted += 1
    git.stdin.close()
print(f'Checked {checked} original imports including {extracted} via extracted adapters')
