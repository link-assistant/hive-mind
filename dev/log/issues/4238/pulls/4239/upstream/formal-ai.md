## Reproduction

A normal Hive Mind issue-to-draft job used Formal AI backend 0.358.1 to process a documentation issue with text and two public GitHub attachments. The session ended at `AttachmentEvidenceUnavailable` without reading a repository file or producing the requested change. The workflow correctly failed with exit 5.

- [Issue and inputs](https://github.com/link-assistant/hive-mind/issues/4236)
- [Workflow log](https://github.com/link-assistant/hive-mind/actions/runs/47548445536)
- [Session summary](https://github.com/link-assistant/hive-mind/pull/4237#issuecomment-7442533120)

Use a disposable public repository with an open, unoccupied issue that asks for a small documentation change using an attached image. Attach both a PNG and an SVG and provide the expected content in a separate test assertion. With Hive Mind 2.51.1, the reported command is equivalent to:

```sh
solve "$ISSUE_URL" --tool agent --model formal-ai --attach-logs --verbose --no-auto-continue
```

The original attachments can be downloaded independently to reproduce the evidence boundary:

```sh
curl -fL -o evidence.png https://github.com/user-attachments/assets/47e021de-a258-43b7-8085-ad81f1a3cb0d
curl -fL -o evidence.svg https://github.com/user-attachments/assets/d5a41657-8ea0-4c50-bca1-b6ca1cd54365
file evidence.png evidence.svg
```

These are a 2400 × 2400 PNG and a 1200 × 1200 SVG. The [Rust implementation at the affected tag](https://github.com/link-assistant/formal-ai/blob/v0.358.1/rust/src/agentic_coding/work_item_evidence.rs#L259-L262) unconditionally records attachment URLs as unresolved. This is the attachment capability gap described in [#1483](https://github.com/link-assistant/formal-ai/issues/1483) as observed in the hosted Hive path.

## Workaround and suggested fix

Put a human-verified transcription and any required diagram relationships in the issue text or checked-in Markdown. Use a task with that text as the source of truth when the current release cannot consume the attachments. Preserve the original issue evidence.

Extend the existing work-item evidence interface to accept typed, caller-materialized attachment observations. Validate provenance, media type and byte limits before registering each observation. Treat SVG as inert content and keep OCR uncertainty explicit. Keep repository reads and independent obligations available even when one observation remains blocked. Return a structured `blocked_missing_evidence` result naming the unsatisfied obligation when a required item still cannot be used. Add qualification tests for a public PNG, an SVG, an unavailable fixture, and a text-only control through the same Agent/OpenCode adapter. Relevant outcome work is tracked in [#1488](https://github.com/link-assistant/formal-ai/issues/1488).
