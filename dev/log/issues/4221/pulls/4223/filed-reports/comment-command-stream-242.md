Another affected downstream: link-assistant/hive-mind (issue link-assistant/hive-mind#4221, PR link-assistant/hive-mind#4223).

**Reproduction.** hive-mind's lockfile resolves three copies of command-stream, and each one pins `cross-spawn` exactly to `7.0.6`:

| Path | command-stream | `dependencies.cross-spawn` |
| --- | --- | --- |
| `node_modules/command-stream` (direct dependency) | 3.0.0 | `7.0.6` |
| `node_modules/@link-foundation/sensitive-data-sanitizer/node_modules/command-stream` | 2.6.0 | `7.0.6` |
| `node_modules/agent-commander/node_modules/command-stream` | 2.6.0 | `7.0.6` |

```bash
npm view command-stream@3.0.0 dependencies.cross-spawn   # 7.0.6
npm audit --package-lock-only --audit-level=high         # cross-spawn 7.0.0 - 7.0.6, critical, GHSA-ghv9-86vm-4v8m
```

Because the pin is exact, `npm audit fix` cannot help. It offers only `--force`, which downgrades command-stream.

**Workaround** (this is what hive-mind ships now): add an npm override and regenerate the lockfile.

```json
"overrides": { "cross-spawn": "^7.1.2" }
```

After `npm install --package-lock-only`, every copy resolves to `cross-spawn@7.1.2` and `npm audit --package-lock-only --audit-level=high` reports 0 high or critical advisories. command-stream's own tests are not affected: 7.1.x keeps the 7.x API.

**Suggested fix:** declare `"cross-spawn": "^7.1.2"` (a range instead of an exact pin) in `package.json`, then publish a patch release for the 2.x and 3.x lines. That lets consumers such as agent-commander and sensitive-data-sanitizer pick up the fix without overrides.
