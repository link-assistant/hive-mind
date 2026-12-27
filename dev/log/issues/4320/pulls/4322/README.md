# GPT-6.3 Astra and model compatibility

[Issue #4320](https://github.com/link-assistant/hive-mind/issues/4320) · [PR #4322](https://github.com/link-assistant/hive-mind/pull/4322) · 2026-12-16

The [request](issue.json) names GPT-6.3 Astra as the new Codex default. A user who omits the model should reach it on stock Codex without losing the ability to select Sol or use an operator's provider. The issue had no comments or required sub-issues at intake.

## Requirements and decisions

| Requirement | Options and chosen plan | Evidence |
| --- | --- | --- |
| Select GPT-6.3 Astra by default for Codex | A fixed CLI argument would bypass custom providers and prevent rolling upgrades. Use the Astra family for the bundled default, rank the visible backend catalogue numerically and keep explicit pins. | `tests/astra-default-4320.test.mjs`, `tests/issue-4283-codex-provider.test.mjs`, `scripts/test-rolling-tool-catalogue.sh` |
| Check all current and older models across every tool | Sampling only defaults would miss old pins. Enumerate all mappings and outputs, walk fallback chains, check long-context suffixes and exercise the effort resolver, launchers and metadata readers. | [Inventory and provider evidence](catalogues.json), `tests/model-coverage-4320.test.mjs` and the checks below |
| Collect data, investigate the rationale and compare existing components | Compare the release catalogue with installed and live listings, inspect public model sources and use first-party prices where published. Keep reduced data without configuration, credentials or model instructions. | [Issue snapshot](issue.json), [catalogues](catalogues.json), sources below |
| Explain and implement the solution in one PR | Ship the selection, compatibility fixes, automated regression coverage, localized guidance and a minor changeset together. Extend the existing upstream check to catch effort changes. | [Branch diff](https://github.com/link-assistant/hive-mind/pull/4322/files) and `tests/model-catalogue-freshness-4162.test.mjs` |

## Reproduction and causes

With both `gpt-6.2-sol` and `gpt-6.3-astra` advertised, run the following from the repository root with dependencies installed. No model executes.

```sh
node --input-type=module <<'JS'
import { resolveRuntimeDefaultModel } from './src/models/index.mjs';
console.log(await resolveRuntimeDefaultModel('codex', {
  availableCodexModels: ['gpt-6.2-sol', 'gpt-6.3-astra'],
}));
JS
```

The previous result was `gpt-6.2-sol`. Astra already had an ID, an alias and a fallback. The bundled default, runtime ranking and solve/hive argument normalization all independently preferred Sol. Changing just the bundled string left the live paths selecting Sol. The first three regression cases failed on the parent implementation. The result is now `gpt-6.3-astra`.

- The default follows the latest visible Astra from GPT-6.3 onward. This preserves the rolling catalogue policy of [PR #4164](https://github.com/link-assistant/hive-mind/pull/4164). Earlier previews do not displace Sol. Older deployments can use Sol or the existing lower tiers. An unreachable catalogue falls back to the bundle. An authoritative empty catalogue cannot authorize a launch.
- [Provider precedence](https://github.com/link-assistant/hive-mind/pull/4284) still applies. Use the operator's advertised model when configured. Router jobs use the router's inventory. A default and an explicit `--model sol` now travel separately through parsing. Dotted and dashed versions resolve to the spelling the backend accepts.
- An automatic fallback to an absent Sol could reject an otherwise valid Astra-only job before launch. Preflight and capacity retries now skip unavailable automatic hops. Explicit fallbacks still require validation. An explicit missing primary remains an error.
- The offline validator omitted provider-qualified IDs that Agent and OpenCode printed. Derive identity entries from the same mappings. The first matrix run failed for both tools, a persistent-effort planning override and missing context in merged listings. The matrix now passes. Organization planning retains its xhigh ceiling.
- The catalogue discarded provider fields during merging. Prefer fresh typed fields, including limits, modalities, tool support, service tiers and effort lists. Provider-specific capabilities remain subject to the selected CLI, plan and backend. Discovery cannot grant access. The existing model-resolution trace is available with `HIVE_MIND_MODEL_DEBUG=1`.

## Coverage and limits

The unit of coverage is a Hive Mind integration, including model selection, options passed to tools and reported capabilities. The inventory includes legacy pins, provider-qualified spellings and Formal AI routes. Its 409 map entries resolve to 270 distinct IDs counted separately per tool. Some describe the same underlying model. The automated matrix checks every entry and every canonical result, including defaults and fallback validity and termination.

| Tool | Additional checks |
| --- | --- |
| Codex | All 94 IDs against nine effort requests. Confirm the selected effort is supported or omitted when unknown. Check native new, resume and connection arguments, Agent Commander, organization planning, provider aliases, Telegram forwarding, context and pricing tiers. |
| Claude | Check family aliases against Anthropic, legacy IDs and `[1m]` eligibility, adaptive versus manual effort and pricing controls. |
| Agent | Check the Kilo free overlay against zero input/output prices, tools and context/output limits. Preserve qualified IDs and retired pins. |
| OpenCode | Compare free Zen inventory, routed configuration and offline IDs. Preserve provider prefixes. |
| Gemini and Qwen | Compare visible release IDs and preset lists, verify family aliases and compaction settings. Surface declared input/output limits when supplied. |
| Antigravity | Exercise the [native list and tier handling](https://github.com/link-assistant/hive-mind/pull/4275) with a fixture CLI, including worker, plan, fallback, typo suggestions and effort conflicts. Live `agy models` requires sign-in here. |

The tests use catalogue reads and simulated launches. They establish Hive Mind's integration behavior. They cannot establish account entitlements, the quality of generated answers or provider-side behavior for every retired model. No paid inference or benchmark was run. The Antigravity solve fixture passed with an isolated home after the host configuration audit stopped its first run.

## External evidence and alternatives

- The [OpenAI Codex model guide](https://developers.openai.com/codex/models/) describes persistent multi-stage work and parallel delegation in ultra. The [0.178.0 model catalogue](https://github.com/openai/codex/blob/rust-v0.178.0/codex-rs/models-manager/models.json) and `codex debug models --bundled` agreed on all 15 projected records. The live listing had 13. Both give Astra 272,000 context tokens, an 872,000 maximum, text/image/audio inputs, search and a priority option. Stock defaults to low and the live listing reported medium. Hive Mind requests the lowest supported level for off, which is low here. Ultra alone gets the default 500,000 rollout budget. Older IDs that support none keep it.
- Public checks covered [Claude IDs](https://platform.claude.com/docs/en/models/overview), [Claude aliases](https://code.claude.com/docs/en/model-config), [Zen](https://opencode.ai/zen/v1/models), [Kilo](https://api.kilo.ai/api/gateway/models), [Gemini CLI](https://github.com/google-gemini/gemini-cli/blob/v0.74.0/packages/core/src/config/models.ts) and [Qwen Code](https://github.com/QwenLM/qwen-code/tree/v0.30.3/packages/core/src/providers/presets) alongside Codex. All six inventory comparisons returned no stale records or errors.
- [models.dev](https://github.com/anomalyco/models.dev) already supplies cross-provider metadata. Its [API](https://models.dev/api.json) listed OpenAI Astra at $8 input and $40 output per million tokens, versus Anthropic Opus 5.5 at $4 and $20. The published rates differ by a factor of two. This snapshot cannot substantiate equivalent cost or superior capability. The first reseller listed different rates for both models. The old first-match lookup could display those prices. Prefer the original provider for bare IDs and honor explicit routing during lookup. No price is hardcoded in production.
- [LiteLLM](https://github.com/BerriAI/litellm) offers centralized provider routing and cost tracking. Adding a proxy would introduce another set of credentials, model names and release dependencies. The existing token-free readers and native CLI discovery already distinguish availability from specification, so the change extends those components.

## Repeat the checks

```sh
node tests/astra-default-4320.test.mjs
node tests/model-coverage-4320.test.mjs
node tests/issue-2526-native-codex.test.mjs
node tests/issue-2526-reasoning-effort.test.mjs
node tests/issue-4283-codex-provider.test.mjs
node tests/pricing-tier-2771.test.mjs
node tests/antigravity-models-4274.test.mjs
node tests/model-catalogue-freshness-4162.test.mjs
node --input-type=module <<'JS'
import { checkBundledModelCatalogues } from './scripts/model-catalogue-freshness.lib.mjs';
console.log(await checkBundledModelCatalogues({ codexVersion: '0.178.0', geminiVersion: '0.74.0', qwenVersion: '0.30.3' }));
JS
```

To compare a later installation, project only the fields listed in `codexColumns` from `codex debug models --bundled` and `codex debug models`. The online sources can change independently of this snapshot.
