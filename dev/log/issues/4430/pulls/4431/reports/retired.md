An open update for a removed multi-ecosystem group can exceed the age budget without blocking any of the new groups. This matters when using the template as a signal for deferred updates. A repository that wants a strict review SLA for every open PR may prefer today's behavior.

### Reproduce

See link-assistant/hive-mind#4245. The group was replaced by four independent update entries in link-assistant/hive-mind@be5620569. The replacement npm job evaluated its own group in [run 51083608280](https://github.com/link-assistant/hive-mind/actions/runs/51083608280). The old PR still triggered [an age failure](https://github.com/link-assistant/hive-mind/actions/runs/51165448518). From the template root, with the original group absent from the configuration, run

```sh
PYTHONPATH=scripts python3 - <<'PY'
from datetime import datetime
import check_dependabot_health as h
p = dict(number=4245, user=dict(login="dependabot[bot]"), state="open", created_at="2026-12-07T15:38:01Z",
         title='Bump the "all-dependencies" group with 1 update across multiple ecosystems',
         head=dict(ref="dependabot/all_dependencies-92a3611f03"))
now = datetime.fromisoformat("2026-12-22T20:46:42+00:00")
print(h.find_stuck([p],now=now) if hasattr(h,"find_stuck") else h.stale_pulls([p],now,14))
PY
```

The result contains 4245 at age 15.21 days regardless of group configuration.

### Workaround and proposed change

Review and close obsolete bot PRs during group migrations. Consider a config-aware policy that reports a retired group as a separate actionable notice when both generated title and branch match and a valid config confirms the group is gone. Keep current enforcement for unknown and active groups and independent rebase failures. Test with and without the original group using the same PR.
