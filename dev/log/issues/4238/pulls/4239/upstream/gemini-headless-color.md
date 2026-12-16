### What happened?

Gemini CLI 0.65.0 writes a terminal-rendering warning to stderr for a successful headless JSON invocation. The expected output is valid JSON on stdout and actionable diagnostics on stderr. A headless invocation has no interactive UI that needs 256 colors.

### Reproduction

Use Gemini CLI 0.65.0 from npm in a trusted working directory with working Gemini authentication and run the following command with redirected stdout and stderr. This submits one small prompt.

```sh
env -u TERM -u COLORTERM NO_COLOR=1 gemini --prompt 'Reply OK' --output-format json > outcome.json 2> stderr.log
jq -e '.response' outcome.json
rg -n '256-color support not detected' stderr.log
```

The command returns usable JSON and prints `Warning: 256-color support not detected.` to stderr. We also reproduced this without a paid request or real credentials using the locked npm release and Hive Mind's loopback-only synthetic provider. Three passing hosted diagnostic archives contain 72 instances of this headless warning. The separate 120 truecolor messages came from pseudo-terminal sessions.

[Hosted history diagnostics](https://github.com/link-assistant/hive-mind/actions/runs/47716306376/artifacts/16015897396) · [Hosted tracker diagnostics](https://github.com/link-assistant/hive-mind/actions/runs/47716306376/artifacts/16016346651) · [Hive Mind PR](https://github.com/link-assistant/hive-mind/pull/4239)

### Workaround

Merge `{"ui":{"showCompatibilityWarnings":false}}` into the user settings for the dedicated CI account. Keep stderr available for other startup diagnostics. For interactive PTY users, real 24-bit terminal capability can be communicated with `COLORTERM=truecolor`.

### Suggested change

Pass `config.isInteractive()` to `getUserStartupWarnings` and skip the terminal compatibility group when the resolved mode is non-interactive. Keep root-directory, workspace trust, configuration and authentication diagnostics in both modes. Add a test with no `TERM` or `COLORTERM` and piped JSON output, plus an interactive low-color control that still emits the existing warning.

The release and current source both collect terminal warnings before the interactive-mode branch. [CLI call site](https://github.com/google-gemini/gemini-cli/blob/v0.65.0/packages/cli/src/gemini.tsx#L880-L904) · [User startup warning implementation](https://github.com/google-gemini/gemini-cli/blob/v0.65.0/packages/cli/src/utils/userStartupWarnings.ts#L116-L138)
