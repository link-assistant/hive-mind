The size check at ad2664ed counts newline bytes with `wc -l`. A 1,501-line source without a terminal newline gets a warning and exit 0. The same file with a trailing newline correctly fails. A failed `git ls-files` in process substitution can also yield a partial list without propagating its error.

Reproduce from a template checkout with Bash in a disposable directory.

```bash
gate=$PWD/scripts/check-file-line-limits.sh
cd "$(mktemp -d)"
git init -q
printf '// line\n%.0s' {1..1500} >edge.mjs
printf '// last' >>edge.mjs
git add edge.mjs
awk 'END {print NR}' edge.mjs
bash "$gate"
```

I measured 1501 records and a reported 1500. A workaround is to enforce final newlines before running this gate. Please count records (for example with `awk 'END {print NR}'`), stage the NUL-delimited inventory in a checked step and test both newline variants at the limit and one over. A comparable regression test is in link-assistant/hive-mind#4351.
