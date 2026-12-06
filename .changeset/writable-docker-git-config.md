---
'@link-assistant/hive-mind': patch
---

Make global Git config writable in Docker-isolated tasks. Copy launcher Git config into the task when it is a standalone file or the Docker daemon cannot mount its directory. Prevent stale image identities from shadowing the selected Git config, diagnose busy config files, and verify identity after automated repair.
