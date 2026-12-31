# Upstream agent installations

Install the official distribution of each CLI. Hive Mind keeps orchestration, provider configuration, credential mounts, storage and recovery outside the installed tool. Development, tests, images and releases must never build an agent from source or modify or republish its files. The CLI updater uses supported installers. A locally built Hive Mind client is allowed.

Older images could select a different account and separate history through split storage. Stop new work, drain running tasks and back up both profiles before migration. Inspect which account and history to keep. Use the official login flow for that account in the intended Codex profile (`CODEX_HOME`) or Gemini user home (`~/.gemini`). Verify account identity and history before resuming. Remove split auth, history, rollout, maintenance and identity selectors only after migration. Remove any setting that disables stock Codex. Replace old images and stale command links with official installations. Keep the backups. Never merge credentials or delete an old profile automatically.

The upstream tools do not implement the previous custom split storage protocol. Existing npm versions may reference historical optionalDependencies. Registry availability checks still recognize those exact versions. Current packages do not ship agent executables.
