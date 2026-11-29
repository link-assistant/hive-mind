---
'@link-assistant/hive-mind': patch
---

Show a Telegram status while a command waits for GitHub API limits to reset (#4193):

- `/solve` and its aliases (`/claude`, `/codex`, …, `/after`, `/enqueue`) post a "waiting for GitHub API limits" message with the reset and retry times. It switches to "continuing" after the reset and is then replaced by the normal answer, so the command no longer needs to be sent again.
- `/merge`, `/accept_invites`, `/task` issue creation and `/organize` show the wait in their status message.
- GraphQL's "API rate limit already exceeded" wording is now treated as a rate limit.
- `gh` calls no longer discard their error output with `2>/dev/null` or `|| echo`, which had hidden rate limits from the retry loop. The new `gh-rate-limit/no-hidden-gh-errors` lint rule keeps it that way.
