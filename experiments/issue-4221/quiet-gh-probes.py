"""Issue #4221: bind QUIET_PROBE to every read-only `gh` probe that still mirrored its raw answer into the log.

Usage: python3 -I experiments/issue-4221/quiet-gh-probes.py <probes.txt>
probes.txt is `grep -rn` output ("file:line:text") of the call sites to convert.
"""
import os, re, sys

SKIP = {('src/protect-branch.mjs', 71), ('src/protect-branch.mjs', 102), ('src/protect-branch.mjs', 122), ('src/protect-branch.mjs', 139), ('src/lib.mjs', 639)}
sites = {}
for row in open(sys.argv[1]):
    path, line, _ = row.split(':', 2)
    if (path, int(line)) in SKIP:
        continue
    sites.setdefault(path, []).append(int(line))

for path, lines in sorted(sites.items()):
    src = open(path).read().split('\n')
    needs_import = False
    for n in lines:
        text = src[n - 1]
        if 'rawDollar$`gh' in text:
            src[n - 1] = text.replace('rawDollar$`gh', 'rawDollar$(QUIET_PROBE)`gh', 1)
            continue
        new = re.sub(r'(?<![\w)])\$`gh', 'quietProbe($)`gh', text, count=1)
        assert new != text, (path, n, text)
        src[n - 1] = new
        needs_import = True
    body = '\n'.join(src)
    if needs_import and not re.search(r'\bquietProbe\b[^\n]*from', body) and 'quietProbe } = await import' not in body:
        rel = os.path.relpath('src/lib/runtime/quiet-probe.mjs', os.path.dirname(path))
        rel = rel if rel.startswith('.') else './' + rel
        stmt = f"import {{ quietProbe }} from '{rel}'; // issue #4221: keep read-only probe answers out of the attached log"
        last = max((i for i, l in enumerate(src) if re.match(r"^import .* from '[^']+';", l) or re.match(r"^import '[^']+';", l)), default=None)
        if last is None:
            first = 1 if src[0].startswith('#!') else 0
            src.insert(first, stmt)
        else:
            src.insert(last + 1, stmt)
        body = '\n'.join(src)
    open(path, 'w').write(body)
    print(path, len(lines))
