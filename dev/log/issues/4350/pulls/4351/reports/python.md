At d22a817e the last newline creates a phantom record in `scripts/check_file_size.py`. A file with exactly 1,000 source lines is rejected, and an empty file counts as one line.

Reproduce from a checkout with the project's Python.

```bash
PYTHONPATH=scripts python3 - <<'PY'
from tempfile import TemporaryDirectory
from pathlib import Path
from check_file_size import count_lines, classify_line_count
with TemporaryDirectory() as d:
    p = Path(d) / 'edge.py'
    p.write_text('pass\n' * 1000)
    print(len(p.read_text().splitlines()), count_lines(p), classify_line_count(count_lines(p)))
PY
```

I got `1000 1001 LineStatus.VIOLATION`. Expect 1000 with a warning only. A workaround is to keep one line of headroom. Please iterate over the file with `sum(1 for _ in handle)` as the C++ template does, and cover empty files, the warning and hard boundaries with and without trailing newlines. Related comparison in link-assistant/hive-mind#4351.
