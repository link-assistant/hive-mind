While auditing link-assistant/hive-mind#4430 I found a false negative in `scripts/unacquired-jobs.py` at 73cf342af3746784fd4605865765c9b97d1e9574. Missing jobs data produces a definite claim about runner acquisition.

### Offline reproduction

From the template root run

```sh
cd scripts
python3 - <<'PY'
import runpy
from types import SimpleNamespace
rerun = runpy.run_path("unacquired-jobs.py")["command_rerun"]
rerun.__globals__["gh_json"] = lambda *args: [{}]
rerun(SimpleNamespace(repository="owner/repo", run_id=1, attempt=1, max_attempts=3))
PY
```

It prints “every job reached a runner” although there was no jobs field. An empty outer array has the same effect. Missing annotation pages also erase the evidence for an unstarted job. This is a mocked invalid response, not evidence that a specific hosted run lost data.

### Workaround and proposed change

Inspect the run attempt and its check annotations manually before deciding whether to rerun. In `fetch_unacquired`, validate a nonempty list of pages, an array of job objects per page and an array of annotation objects for each annotation page. Raise ValueError on absent data so the existing best-effort list path reports an inspection problem and automatic recovery takes no action. Test absent pages separately from valid empty arrays. An absence of matching annotations only establishes that no acquisition failure was confirmed.
