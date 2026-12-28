# Dependency Update Best Practices for AI-Driven Development (languages: en • [zh](DEPENDENCY-UPDATE-BEST-PRACTICES.zh.md) • [hi](DEPENDENCY-UPDATE-BEST-PRACTICES.hi.md) • [ru](DEPENDENCY-UPDATE-BEST-PRACTICES.ru.md))

This document describes how to bring every dependency of a repository — in every language it uses — to its latest version, and how to keep it there. It is the document referenced by every issue that `fix <repository-url> --update-all-dependencies` generates and by the `--update-all-dependencies` prompt that `solve`, `hive` and the Telegram bot inject, so the practices below are the ones the AI solver is asked to follow.

## Why Dependency Updates Matter for AI Development

A stale dependency tree costs more than the security advisories everyone talks about:

1. **The model works from an outdated API.** An AI solver writes code against the version it finds installed. Four years of pinned versions means four years of workarounds that the current release made unnecessary.
2. **Hand-rolled code accumulates.** Almost every "small helper" in a mature repository exists because the dependency did not have that feature _at the time_. It usually does now.
3. **Advisories pile up silently.** `dependency-review-action` only inspects the dependencies a pull request _changes_. An advisory published for a package pinned a year ago is invisible to it forever (see [Audit the tree you actually ship](#9-audit-the-tree-you-actually-ship)).
4. **Drift becomes unfixable.** Six majors behind is not six times the work of one major behind; migration guides assume you came from the previous release.

Updating everything at once, deliberately, is cheaper than updating nothing until something forces it.

## The Meaning of "All Dependencies"

"All" is literal. A dependency is anything the build resolves from outside the repository:

| Category                     | Examples                                                                       |
| ---------------------------- | ------------------------------------------------------------------------------ |
| Runtime dependencies         | `dependencies`, `[dependencies]`, `require`, `install_requires`                |
| Development dependencies     | test runners, linters, formatters, type checkers, build plugins                |
| Transitive lockfile entries  | `package-lock.json`, `Cargo.lock`, `uv.lock`, `composer.lock`, `Gemfile.lock`  |
| Base images                  | every `FROM` in every `Dockerfile`, `docker-compose.yml`, `devcontainer.json`  |
| CI/CD actions                | every `uses:` in `.github/workflows/*.yml` and in composite `action.yml` files |
| Toolchains and language pins | `engines`, `rust-version`, the `go` directive, `TargetFramework`, `.nvmrc`     |
| Infrastructure modules       | Terraform modules and providers, Helm chart dependencies, git submodules       |
| Pre-commit hooks             | `.pre-commit-config.yaml` revisions                                            |

If a version number is written down somewhere in the repository, it is in scope.

## Per-Ecosystem Update Commands

The default command of most package managers deliberately stays **inside** the constraints already written in the manifest, so it can never cross a major version. The right-hand column is the command that actually rewrites the constraints. Each was verified against the tool's own documentation; the citations are in [`docs/case-studies/issue-2184/data/ecosystem-update-commands.json`](./case-studies/issue-2184/data/ecosystem-update-commands.json).

| Ecosystem             | Stays inside constraints         | Updates to latest, crossing majors                                              |
| --------------------- | -------------------------------- | ------------------------------------------------------------------------------- |
| JavaScript/TypeScript | `npm update`                     | `npx npm-check-updates -u && npm install`                                       |
| Python                | `pip install -U`                 | `uv lock --upgrade` • `pip-compile --upgrade` • `poetry update`                 |
| Rust                  | `cargo update`                   | `cargo upgrade --incompatible && cargo update` (cargo-edit)                     |
| Go                    | —                                | `go get -u ./... && go mod tidy`                                                |
| C#/.NET               | `dotnet list package --outdated` | `dotnet outdated -u` (dotnet-outdated)                                          |
| Java/Kotlin/Scala     | `./gradlew dependencyUpdates`    | `mvn versions:use-latest-releases versions:update-properties`                   |
| PHP                   | `composer update`                | `composer require vendor/pkg:^X` then `composer update --with-all-dependencies` |
| Ruby                  | `bundle update`                  | `bundle update --all` after raising the Gemfile constraints                     |
| Elixir/Erlang         | `mix deps.update --all`          | edit `mix.exs`, then `mix deps.update --all`                                    |
| Dart/Flutter          | `dart pub upgrade`               | `dart pub upgrade --major-versions`                                             |
| Swift                 | `swift package update`           | edit `Package.swift` requirements, then `swift package update`                  |
| Haskell               | `cabal outdated`                 | `cabal update` • `stack upgrade --resolver latest`                              |
| GitHub Actions        | —                                | bump every `uses:` to the newest release (tag or pinned digest)                 |
| Docker                | —                                | bump every `FROM` tag and re-pin the digest                                     |
| Infrastructure        | —                                | `terraform init -upgrade` • `helm dependency update` • `pre-commit autoupdate`  |

Three traps hide in that table:

- **`npm update` never crosses a major.** It resolves inside the `^`/`~` ranges in `package.json`. Only `npm-check-updates -u` rewrites the ranges themselves; `--target latest` is its default.
- **`cargo update --breaking` is nightly-only** (`-Z unstable-options`). On stable, crossing a major means `cargo upgrade --incompatible` from `cargo-edit`.
- **Maven pins versions in `<properties>`.** `versions:use-latest-releases` alone leaves every property-pinned version behind — run `versions:update-properties` in the same invocation.

## Key Principles

### 1. Produce a Table Before Changing Anything

For each ecosystem, list every dependency with the version pinned today and the version released today, **resolved from the registry, not from memory**. A model's training data has a cutoff; the registry does not. Use `npm view <pkg> version`, `cargo search`, `pip index versions`, `gh release list`, or the ecosystem equivalent.

The table is what makes the result reviewable: a reader can see at a glance what moved, what did not, and what was skipped.

### 2. Anything Left Behind Needs a Written Reason

A dependency that stayed on an old version is a decision, and decisions get recorded — an upstream bug with a link, a dropped platform, a paid tier, a peer dependency that has not caught up. Silence is indistinguishable from an oversight, and the next person will spend an hour rediscovering it.

### 3. Cross Major Versions Deliberately

For every major bump: read the changelog and the migration guide, adapt the code to the new API, and delete the shims the old version needed.

**A constraint loosened or a test skipped to make a major "pass" is not an update.** The two anti-patterns to watch for:

```diff
- "some-lib": "^3.0.0"
+ "some-lib": "*"          # not an update: a range that hides the problem
```

```diff
- it('serialises nested nodes', () => { ... })
+ it.skip('serialises nested nodes', () => { ... })   # not an update: a deleted signal
```

### 4. Adopt the New Features and Delete the Hand-Rolled Copies

This is the principle with the highest payoff and the one most often skipped. When a newer version ships something the repository implements by hand, remove the local copy and use the upstream feature. Concretely:

- a local `deepMerge`/`retry`/`debounce` helper the library now exports,
- a polyfill for a platform API that the new runtime baseline provides,
- a custom CLI parser the framework now covers,
- a bespoke cache the client library gained natively.

**There should be less duplicated code and logic after the update than before it.** If the diff only moves version numbers, the update was not finished.

### 5. Make the Constraints Honest

- **Raise floors** that sit years below what is actually installed. A `>=1.0` floor with `4.2` in the lockfile means CI and a fresh `pip install` are not testing the same tree.
- **Drop upper bounds** that exclude the current release. `<5` written when `4` was current is a pin nobody decided on.
- **Regenerate and commit every lockfile.** An updated manifest with a stale lockfile is a repository where the CI result and the consumer's install disagree.

### 6. One Version per Dependency Across the Whole Repository

If the same dependency is pinned in more than one place — several language implementations of the same protocol, a `Dockerfile`, a workflow, a docs snippet — bring every pin to the same version. A repository that pins one library at four different versions has four different behaviours and only tests one of them.

### 7. Update the Toolchain, Not Only the Packages

The language version is a dependency:

- `engines.node` / `.nvmrc` / `actions/setup-node@v5` `node-version`
- `rust-version` and `edition` in `Cargo.toml`
- the `go` directive in `go.mod`
- `TargetFramework` in `*.csproj`, and `global.json`
- `maven.compiler.source`/`target`, the Gradle wrapper version
- `requires-python` in `pyproject.toml`

A test SDK or an assertion library major usually moves together with the toolchain, so update them in the same pass.

### 8. Green CI and Zero New Deprecation Warnings

Run the full build, test and lint suite of **every** ecosystem after updating — not only the one you changed last — and make CI green. Then resolve the deprecation warnings the update introduced. A warning left in place today is the breaking change that blocks the next update.

### 9. Audit the Tree You Actually Ship

After the update, check the advisories for the resulting tree:

```bash
npm audit --package-lock-only --audit-level=high   # JavaScript/TypeScript
cargo audit                                        # Rust
pip-audit                                          # Python
bundle audit                                       # Ruby
dotnet list package --vulnerable                   # C#/.NET
govulncheck ./...                                  # Go
```

`--package-lock-only` matters: it audits the lockfile **as committed**, so the result is what a consumer would get and cannot be turned green by a resolution that only happens on this runner. Put the equivalent job on a schedule, because a scheduled run is the only thing that can notice an advisory published after the code stopped changing. See [CI/CD Best Practices](./CI-CD-BEST-PRACTICES.md) for the workflow job itself.

When an advisory has no patched release at all, do not weaken `--audit-level` or drop the job. Record the advisory, package, exact vulnerable range and the reason it does not apply in an exceptions file, and let the gate fail again as soon as the advisory's range changes (a fix shipped) or it is no longer reported (the exception is stale). This repository does it in `scripts/check-npm-audit.mjs` with `scripts/npm-audit-exceptions.json`.

### 10. Report Blockers Upstream

When an update is blocked by a bug in a dependency, open an issue on that project's GitHub with a reproducible example, the workaround used here, and a suggested fix in code — then link that report from the work instead of silently pinning back. A pin with a link is a tracked decision; a pin without one is permanent.

## Keeping It Current Automatically

Updating once and stopping produces the same backlog again in a year. Configure an updater so the next drift arrives as a pull request instead of another issue.

### Dependabot

Dependabot accepts 33 `package-ecosystem` values, covering every ecosystem in the table above except Haskell. Each `updates:` entry needs three keys: `package-ecosystem`, where the manifests are, and `schedule.interval`. Where they are is `directory` for a single path or `directories` for a list — and only `directories` accepts the `*` wildcard, so a monorepo with three `package.json` files is one `npm` entry with three `directories`, not three entries.

Declare a value only where the file that value reads is actually committed. `npm`, `yarn` and `bun` all read `package.json` and differ only in the lockfile (there is no `pnpm` value — `pnpm-lock.yaml` is covered by `npm`), and `terraform` and `opentofu` both read `.tf`. Declaring one whose manifest is absent makes Dependabot fail that entry on every run; declaring two that read the same files opens two pull requests for one bump.

```yaml
# .github/dependabot.yml
version: 2
updates:
  - package-ecosystem: npm
    directory: /
    schedule:
      interval: weekly
    groups:
      all-dependencies:
        patterns: ['*']
  - package-ecosystem: github-actions
    directory: /
    schedule:
      interval: weekly
  - package-ecosystem: docker
    directory: /
    schedule:
      interval: weekly
```

Two settings do most of the work:

- **`groups`** collapses what would otherwise be dozens of single-dependency pull requests into one, so the CI cost and the review cost stay bounded.
- **`open-pull-requests-limit`** (default 5) silently stops opening pull requests once reached — if Dependabot seems to have stopped, this is usually why.

Note that Dependabot alone will not do the work described in principles 3 and 4: it bumps the version and stops. It keeps small drift from accumulating; it does not migrate an API or delete a shim.

### Renovate

[Renovate](https://github.com/renovatebot/renovate) covers a broader set of managers and can be self-hosted. Its `rangeStrategy: bump` and grouping presets serve the same purpose as the configuration above; pick one updater and configure it properly rather than running both.

## Automatic Dependency Remediation

You do not have to apply any of this by hand. The `fix` command automates the whole flow, exactly as `fix --ci-cd` does for pipelines:

```bash
fix https://github.com/owner/repo --update-all-dependencies
```

This command:

1. **Merges every open Dependabot pull request without waiting for CI/CD** ([issue #3413](https://github.com/link-assistant/hive-mind/issues/3413)), oldest first, before anything else is inspected — so the issue describes the repository after Dependabot's updates have landed and the solver does not redo them by hand.
2. **Detects the repository's languages** using the GitHub Linguist API (`GET /repos/{owner}/{repo}/languages`), ordered by bytes per language.
3. **Lists the default branch's file tree** (`GET /repos/{owner}/{repo}/git/trees/{branch}?recursive=1`) and finds every committed manifest and lockfile, skipping vendored directories such as `node_modules/`, `vendor/`, `.venv/` and `target/`.
4. **Maps both signals onto package ecosystems.** Either signal alone is wrong: Linguist misses ecosystems with no source code of their own (GitHub Actions, Docker, Terraform), and manifests miss a language whose manifest is unusual or absent.
5. **Creates a maintenance issue** listing every detected ecosystem with the manifests found, the lockfiles to regenerate, the command that crosses majors there, a ready `.github/dependabot.yml` for exactly those ecosystems, and the standard prompt built from the principles above. The issue is created as a **Task** with a `dependencies` label.
6. **Hands the issue off to `/solve --development-log --deep-analysis --auto-merge --update-all-dependencies`**, which iterates until the update is merged. Every option `fix` does not consume itself (for example `--tool`, `--model`, `--think`) is forwarded to `/solve`.

Use `--dry-run` to preview the issue without creating it, and `--no-solve` to create the issue without starting `/solve`:

```bash
fix owner/repo --update-all-dependencies --dry-run
fix owner/repo --update-all-dependencies --no-solve
```

For each base branch, the tool immediately requests cancellation of active GitHub Actions push workflows on intermediate Dependabot merge commits. The last successful merge keeps its CI/CD. If later attempts fail or are skipped, the tool reruns the workflows it cancelled on that last merge. It leaves required PR checks, manual runs and unrelated pushes alone. Cancellation and reruns require Actions write access. A workflow can start before GitHub lists it. Use `--verbose` to inspect merge SHAs and matching runs, and check the generated issue for any recovery warnings.

The issue starts with an **Open Dependabot pull requests handled before this issue was created** section: every merged pull request with the checks that were not passing at merge time, and a bold instruction to fix every build, test, lint, security and deprecation error those merges introduced until the default branch CI/CD is green again — without reverting the updates. Merging uses the first merge method the repository allows (merge commit, squash, rebase), pins `--match-head-commit` to the head that was inspected, and retries once with `--admin` when only branch rules (required checks, required reviews, an out-of-date branch) block it. Mergeability that GitHub has not computed yet (`UNKNOWN`) is re-read first. Every pull request is first compared with its base branch: when the base branch already pins every dependency it bumps at the same or a newer version — the .NET SDK in `global.json` and the Rust toolchain included — it is closed as superseded with a comment that names those versions, even when GitHub reports it as mergeable ([issue #4061](https://github.com/link-assistant/hive-mind/issues/4061)). A pull request that conflicts with its base branch (GitHub's "the merge commit cannot be cleanly created") is never retried with `--admin`; Dependabot is asked to rebuild it (`@dependabot recreate`) instead. When a ruleset that requires the branch to be up to date rejects the merge even with `--admin` ("Repository rule violations found"), the ruleset and its required checks are named, Dependabot is asked to rebase the pull request (`@dependabot rebase`), and it is merged once its required checks pass. Dependabot has three minutes to push the rebuilt or rebased head, and the whole wait is bounded by `--dependabot-wait-timeout <minutes>` (default 30; `0` does not wait). Dependabot does not close such pull requests by itself when its configuration no longer covers their file ([issue #3863](https://github.com/link-assistant/hive-mind/issues/3863)). Pull requests that still cannot be merged — drafts, failing required checks, recreations or rebases that did not finish within the wait — stay open and are listed in the issue so their updates are applied in the solver's pull request. `--dry-run` only lists what would be merged, closed or recreated (`--verbose` also prints each supersession verdict and the branch rules that blocked a merge), and `--no-merge-dependabot-prs` turns the step off. `/task --update-all-dependencies` follows the same rules:

```bash
fix owner/repo --update-all-dependencies --no-merge-dependabot-prs
```

The issue is created as soon as the repository has been inspected, but `/solve` starts only after no GitHub Actions run is pending on the default branch, so the AI work never starts from a moving default branch or reasons about runs that are about to change. The wait polls every 30 seconds, gives up after `--ci-wait-timeout <minutes>` (default 60) and is skipped with `--no-wait-for-ci`. While it lasts, the Telegram reply shows a separate "⏳ Waiting for CI/CD" status with the runs still in progress, and when runs finished during the wait their latest results are commented on the issue ([issue #3326](https://github.com/link-assistant/hive-mind/issues/3326)):

```bash
fix owner/repo --update-all-dependencies
fix owner/repo --update-all-dependencies --ci-wait-timeout 30
fix owner/repo --update-all-dependencies --no-wait-for-ci
```

### Why the Issue Is a Task, and What It Leaves Out

`/solve --deep-analysis` emits its root-cause and debug-output guidance **only for bug-typed issues**, and a dependency bump has no root cause to find. Creating the issue as a `Task` selects the non-bug variant of that prompt — research, requirement coverage, solution planning — which is the useful one here. Issue types are configured per organization and labels per repository, so if the target repository accepts neither, the issue is still created without them.

`--update-all-dependencies` enables `--report-dependencies-issues` independently of `--deep-analysis`. Generated dependency issues include the upstream-reporting paragraph even when deep analysis is forwarded. Report general logic, duplicated code, missing features and bugs requiring local workarounds to the relevant dependency upstreams. Search existing reports first, include a minimal reproducer, affected versions, the workaround and a proposed fix or feature, and link reports from the pull request. Keep workarounds when needed so upstream fixes do not block the pull request. Use `--no-report-dependencies-issues` (or `--report-dependencies-issues=false`) to omit this instruction from both the generated issue and solver prompt. Reporting can also be enabled alone with `--report-dependencies-issues`.

```bash
fix owner/repo --update-all-dependencies --no-report-dependencies-issues
solve https://github.com/owner/repo/issues/123 --report-dependencies-issues
```

## The `--update-all-dependencies` Option

The same prompt is available as an option on every command that runs a solver, disabled by default:

```bash
solve https://github.com/owner/repo/issues/123 --update-all-dependencies
hive https://github.com/owner/repo --update-all-dependencies
```

In the Telegram bot, the flag is accepted on `/solve`, `/hive`, `/fix` and `/task` in the same form.

Turning it on appends a dependency-update section to the solver's system prompt, so the work the issue asks for is done **with** every dependency brought current, rather than on top of a stale tree. It is disabled by default because bundling an unrequested dependency migration into an unrelated bug fix makes the pull request unreviewable — turn it on when the update is part of what you want, or use `fix --update-all-dependencies` when it is the whole point.

Supported for `--tool claude`, `--tool codex`, `--tool opencode`, `--tool agent`, `--tool qwen` and `--tool gemini`.

## References

- [CI/CD Best Practices](./CI-CD-BEST-PRACTICES.md)
- [Configuration Reference](./CONFIGURATION.md)
- [Case study: issue #2184](./case-studies/issue-2184/README.md)
- [Dependabot options reference](https://docs.github.com/en/code-security/dependabot/working-with-dependabot/dependabot-options-reference)
- [npm-check-updates](https://github.com/raineorshine/npm-check-updates)
- [cargo-edit](https://github.com/killercup/cargo-edit)
- [versions-maven-plugin](https://www.mojohaus.org/versions/versions-maven-plugin/index.html)
