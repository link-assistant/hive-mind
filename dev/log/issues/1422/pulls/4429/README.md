# Moving GitHub operations into a provider directory

[Issue #1422](https://github.com/link-assistant/hive-mind/issues/1422) · [Pull request #4429](https://github.com/link-assistant/hive-mind/pull/4429)

## What made the change necessary

At the 2.62.0 baseline, 618 files shared the top level of `src/`. A filename search for “github” missed operations such as owner lookup in Hive, creating child issues in Task, archive visibility checks in the manager and GitHub Actions run queries in change detection. Renaming only the files with a GitHub prefix would leave those callers constructing provider-specific requests. A future GitLab or GitHub App implementation would have to find them all again.

The [original request](issue.json) had no follow-up comments or required child issues when surveyed. The [inventory](inventory.json) compares tracked files against commit `ca4610d10733e13d3ce1a1026e28287c04cad91c`. The [migration table](moves.tsv) records old and new implementation paths. For CLI entry points the old path can still exist as a launcher.

| Measurement | Before | After |
| --- | ---: | ---: |
| Direct files in src | 618 | 27 |
| Largest direct file count anywhere in src | 618 | 27 |
| Directories above 50 | 1 | 0 |
| Directories above 15 | 2 | 13 |
| Files under src/lib/github | 0 | 185 |
| JavaScript files with a legacy library suffix in the repository | 631 | 0 |

Splitting a single oversized directory increased the number of warnings. The largest remaining groups include stable entry points, a pinned 26-file Gemini recipe and 25 solve helpers. Each is below the hard limit. Counting descendants would make the root fail whenever the project had more than 50 files in total. The check counts files in each directory independently, including assets.

## Requirements and decisions

| Requested outcome | Options considered and plan used | Evidence |
| --- | --- | --- |
| Group all direct GitHub CLI and API work | A name-based move misses mixed modules. Inventory commands, URL construction and injected runners, move complete GitHub modules, then extract individual operations from orchestrators. | `src/lib/github/` contains auth, URLs, requests, retry, issues, pulls, comments, CI, reviews, merge, automation and feature-specific adapters. `tests/github/boundary.test.mjs` checks common direct command and endpoint patterns. |
| Prepare for glab, GitLab and token-based GitHub Apps while keeping current semantics | Keep the current client, argument vectors, pagination, return shapes, retry classifications and logging. Separate provider calls from decisions about when to perform them. | View and search tests, issue completion tests, shell retry tests and incident recovery tests. No new provider or credentials required. |
| Traditional module names throughout the repository | Expose the requested `index.js` entry and re-export the same implementation used by internal `.mjs` imports. Group by feature, remove the extra library suffix, update imports and path consumers. | Migration table, inventory and import audit. The public package entry points, executable names and workflow script paths remain stable. Deep imports of moved files can be translated with the table. |
| Reorganize tests and protect behavior before moving | Add offline characterization tests first, then move related tests to `tests/github/`, update source assertions and retain integration coverage. | Commit `da3ba2d95` exercises the original implementation with a fake gh on PATH. The same cases exercise the new entry. They check raw output, parsed data, failures, malformed JSON and URL recovery. |
| Enforce 50 files and warn after 15 across src | Prefer a small recursive Node check over a glob that ignores unregistered extensions or misses the root. Run it at the start of lint. | `tests/source-layout.test.mjs` covers 15, 16, 50 and 51, nested folders, non-JavaScript files and legacy names. |
| Automate a readable repository-wide migration | Generate a path map, rewrite relative specifiers, inspect string-based paths, then compare the old and new dependency graphs. Keep test doubles and historical evidence separate from production code. | `experiments/issue-1422/verify.py`, the inventory and the 663-row mapping. |
| Collect evidence, research existing tools and deliver in one PR | Keep the issue snapshot, decision record, measurements and reproduction steps together with the code and patch changeset. | This directory and the linked pull request. |

## Existing tools and tradeoffs

The [GitHub CLI manual](https://cli.github.com/manual/gh_api) describes authenticated REST and GraphQL requests and pagination. Those capabilities underpin the code's existing command and output contracts. [Octokit](https://github.com/octokit/octokit.js) offers an SDK for JavaScript clients and is a possible future implementation behind the provider modules. Replacing the transport now would mix changes in authentication, error handling and pagination with relocation. The existing [retry work](https://github.com/link-assistant/hive-mind/pull/2173) and shared operation retry loop provide behavior to preserve.

[Node's ESM documentation](https://nodejs.org/api/esm.html#mandatory-file-extensions) requires explicit extensions on relative imports, including directory indexes. The code uses explicit paths such as `./lib/github/index.mjs`. The test in `tests/github/view.test.mjs` compares every named export and the default export with `index.js` by identity. [jscodeshift](https://github.com/facebook/jscodeshift) can transform JavaScript syntax trees. This migration also involved workflow filters, Docker probes, Python packaging scripts, shell helpers, test doubles and Markdown links. A common mapping across formats let us review the destination of each move without introducing a build dependency.

## Reproduction and verification

Run the following from the repository root with the baseline commit available locally. The first command shows the original crowded folder. The audit streams original blobs through Git, checks that every destination is tracked and compares literal module imports. It verified 6,168 original dependencies, including ten now reached through an extracted adapter. Dynamic paths and executable behavior require the focused tests below.

```sh
git ls-tree ca4610d10:src | grep -c ' blob '
python3 experiments/issue-1422/verify.py
node scripts/check-source-layout.mjs
node --test --test-concurrency=1 tests/source-layout.test.mjs tests/github/*.mjs tests/hive-manager-auth-4095.test.mjs tests/test-git-identity.mjs
node scripts/check-github-retry-shell.mjs
```

The manager travels as a single shell program over SSH and can be piped into Bash. Loading a sibling file there would break standalone installs. Its GitHub argument builder is maintained under `src/lib/github/manager/commands.sh` and embedded verbatim in the launcher. A test checks synchronization. Workflow YAML continues to invoke the retry CLI, and examples, experiments and mock executables can demonstrate commands. The boundary test is a regression check for common call forms. It cannot prove the behavior of arbitrary dynamically assembled strings.

## Failures found during migration

- A Docker probe resolves model data relative to the installed solver. Import rewriting alone could not update that base. A focused launch test exposed the stale reference.
- An ignore rule for logs hid moved source files. A path-specific exception and the tracked-destination audit protect the GitHub log modules.
- In the first CI run, [Gemini](https://github.com/link-assistant/hive-mind/actions/runs/51088254173) and [Qwen](https://github.com/link-assistant/hive-mind/actions/runs/51088253883) refused the changed OAuth transaction input at log lines 10391 and 10318. The only change was the shared-lock import. After the packager's substitution both versions produced SHA-256 `763d60a05674d0581c5d9e9045c8c5ad349592a6debcebf60c1645b9271bc1af`. Both source pins were updated and the lock pin stayed intact.
- [Link checking](https://github.com/link-assistant/hive-mind/actions/runs/51088254001) found 11 links in the changelog beginning at log line 10269. The targets now resolve to the moved modules and the labels retain their historical text.
- The [freshness gate](https://github.com/link-assistant/hive-mind/actions/runs/51088254644) identified ten stale entries at lines 9953–9962. The three image definitions now agree on the new Claude Code, Qwen and OpenCode versions. The lockfile updates lru-cache. The [pin check](https://github.com/link-assistant/hive-mind/actions/runs/51088966690) at line 9947 exposed the matching runtime defaults and assertions, now updated together.
- A [cancelled test run](https://github.com/link-assistant/hive-mind/actions/runs/51090655800) exposed a stale assertion at log lines 48849–48852. The test read the old Git wrapper after the retry implementation moved. It now checks the new module for both failure classification and repair. All 37 targeted retry tests passed.
- A relative path in the stock Codex cache points to the installed launcher's manifest. Rewriting it as if it were an import broke cache validation. A new synthetic launch test failed before the correction. The two suites in the command below passed all 11 tests after the correction and fixture directory repairs.
- Scripts replaying historical revisions need the original names when reading Git blobs. The historical module helper resolves their dependencies against the current tree. Prompt extraction retains the original catalog keys. The Bun image fixture now creates its nested scripts directory and explicitly tests the optional native build. All three image layouts passed with synthetic packages.

```sh
node --test --test-concurrency=1 tests/issue-3785-native-codex-command.test.mjs tests/validate-changeset-stacked-pr-4248.test.mjs
node experiments/issue-3785/probe-bun-native-package.mjs
```

## Full test suite findings

The [first complete PR suite](https://github.com/link-assistant/hive-mind/actions/runs/51090745261) ran 941 files and listed 12 failures at log lines 77813–77825. Running those 12 files sequentially after the corrections passed all 80 tests.

| Log lines | Cause and correction |
| --- | --- |
| 49288, 56593 | The anonymous retry and terminal CI tests now inspect the implementation and the shared decision import at their moved paths. |
| 51971, 58544–58595 | The installation-token VM resolves imports against the referring module. The PR description fixture also recognizes parent-relative dynamic imports. |
| 53908, 55966 | The CONNECT check includes nested scripts. The Docker gate now inlines the storage dependency using its path relative to the installed validator, so the isolated task can run without the package filesystem. |
| 54474, 54555, 57770, 77632 | Three native packaging suites and the stacked-PR suite needed the directory trees created by the updated fixtures. |
| 62825–62834 | The new source location brings automation under the command-stream guard. GitHub release detection and draft creation convert subprocess output to text before applying a fallback. |
| 62850 | The sanitizer test follows a launcher only if its entire body is a single side-effect import. It verifies the real review entry installs the interceptor. |
