In `scripts/check_dependabot_health.py` at d91bf24b5d48e170730a8eb50aecae08567978e7, the outer list returned by `gh api --paginate --slurp` may be empty and the health check still returns success. I reproduced this during link-assistant/hive-mind#4430.

### Offline reproduction

```sh
PYTHONPATH=scripts python3 -c 'import check_dependabot_health as h; h.gh=lambda *args: "[]"; print(h.main(["--repository","owner/repo"]))'
```

The script prints “No open Dependabot pull requests older than 14 days.” and returns 0. This test simulates missing evidence. An actual empty list response wrapped by slurp is `[[]]`.

### Workaround and proposed change

Inspect the open PR list manually or validate the page count in a wrapper. Add `or not pages` to the shape check in `fetch_open_pulls` and assert that `[]` fails while `[[]]` succeeds. The Python pipeline template already does this.
