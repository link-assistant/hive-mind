---
'@link-assistant/hive-mind': patch
---

Bundle the Codex 0.172.0 native storage adapter on Linux x64 and ARM64. For regular Codex and Claude Code tasks, default to the latest Sol and Opus available on the selected backend. Accept equivalent Codex version spellings such as `gpt-6-2-sol` and `gpt-6.2-sol`, preserve explicit model pins, and report model discovery failures and fallbacks.

Ship current agentic CLIs in Docker task images and refresh them before new tasks and model listings. Verify staged updates before activation and retain the working executable when a candidate fails. Keep native storage adapters isolated from the rolling upstream tools and pull refreshed task tags during managed deployments.

Make image tool and base versions configurable, refresh the supported tools and model inventories, and check dependency and public model catalogue freshness at the start and end of pull request validation.

Update the rolling Claude Fable alias to 5.2, match Claude Code's `best` alias to `opus`, and default Agent to the free Nemotron 3.5 Lightning model on Kilo Gateway.
