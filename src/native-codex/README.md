# Pinned custom Codex build

Stock `@openai/codex` is the default Codex CLI (issue #4248). Everything below
applies only to the optional custom adapter, built when a release or image check
is requested with `build_custom_codex` (`HIVE_MIND_BUILD_CUSTOM_CODEX=true`).

`recipe.json` identifies the upstream commit, all adapter inputs, the compiler,
release profile, supported Linux machines and upstream license notices.
`scripts/build-native-codex.py` applies those checked inputs to a fresh checkout,
records every changed source file, and builds the CLI and its Code Mode host.
It packages both executables with their source inventory and provenance. It
refuses changed inputs, changed prepared source, the wrong machine type,
oversized executables and unexpected CLI versions. Compilation uses the recipe's
`CARGO_BUILD_JOBS` (two jobs) with debug information disabled and a pinned optimized profile.
The build verifies Codex's sandboxed V8 archive and Rust binding against the
checksums in the pinned source before passing them to Cargo.

The opt-in `custom-codex-build.yml` workflow (renamed from
`native-codex-build.yml`) runs only on manual dispatch. It compiles on native x64
and arm64 Ubuntu runners, then
exercises actual status, reauthentication, logout and model request controls
against each packaged binary. Its artifacts are build outputs with finite CI
retention; they are not a production runtime download service.

The assembly job checks both platform manifests, source fingerprints, executable
identities and every license before copying any output. It restores both
executable modes lost by artifact downloads, then checks the assembled
payload again. Since issue #4050 each platform payload is its own npm variant
package (`@link-assistant/hive-mind@<version>-native-codex-linux-<arch>`), and the
main tarball carries only this recipe; see `PACKAGES.md`. A real `npm pack`
verifies each variant carries exactly its platform's bytes, the main archive
carries none, and the published main archive pins both variants. Synthetic
packaging unit fixtures never execute and do not establish native CLI behavior.

The installed npm module resolves the current machine's variant package, which
must pin this package's exact version, and checks its complete identity before
copying into a fresh private generation. It publishes only after the
copied bytes verify, preserves collisions and admits existing generations only
when they match this package's manifest. Dependent CI jobs install the actual
npm archive on both native machines and exercise authentication, model requests,
and a Code Mode shell command through that module's installed generation.
Earlier compiled-package controls passed on both native platforms at
`f7b1f506d`. The case study preserves exact output identities in
`evidence/ci-f7b1f506d-native-release.txt`.

When `build_custom_codex` is requested, the instant npm release job and the image
checks require the same successful custom build and assemble its two platform
artifacts. Push releases and default image checks use stock Codex and neither
build nor publish these variants.
The publish command packs, byte-verifies and publishes both variants, then
verifies a fresh actual npm archive after any version commit or pull, refusing
bundled executables, missing variant pins and stale recipe/source identities. This
release wiring still requires complete final image verification. Checked command
activation is implemented in both image definitions; final image verification
and removal of the launcher's credential copy remain required
before this adapter can replace the stock production CLI. This foundation does
not complete those acceptance criteria.

The current unreleased recipe reproduces 45 changed native source files. It includes
startup SQLite database/journal file admission and strict app-server handling
when canonical history is selected. The latter prevents upstream default-config
recovery from swallowing a storage-admission error. These changes have focused
filesystem and packaging controls. The actual development CLI passes automatic
strict-policy controls; optimized and installed-package controls for the previous
recipe pass on both native architectures at `f7b1f506d`.
See the case study's `evidence/codex-sqlite-fallback.txt` and
`evidence/ci-a3ca1a1a8-native.txt` for exact evidence and limits.

The candidate adds the selected SQLite operation adapter and refuses selected
startup failures before model execution. It pins the bundled SQLite FILESTAT
flag and removes inherited C compiler and SQLite library overrides. Development
CLI controls at `7d09cacbe` verify byte-preserving refusal after directory or
database replacement, native corruption recovery and three concurrent peers.
That build predates the startup-fallback and fortified compiler repairs. Both
optimized architectures, installed npm commands and final images now require
the strict operation, recovery, peer and startup controls; their results for
this candidate remain pending. Measured development startup rises from about
150 ms to 490 ms with the selected guard. Atomic external rename exclusion and
fresh-process rollback protection remain unfinished. See
`evidence/ci-7d09cacbe-sqlite-native.txt` and
`evidence/sqlite-release-candidate.txt` in the case study.

Selected native account usage requests capture credentials and their auth
revision together. They revalidate that revision before dispatch and response
publication, refusing retired usage after logout, replacement or malformed
canonical credentials. The actual prior CLI reproduces all three failures;
development, optimized, installed-command and both image checks require the
same real-process controls. The development and optimized x64 executables pass
these controls at f2e845cb3. Both optimized platforms and installed commands pass
at `f7b1f506d`; its image build fails at native activation after Bun installation.
The copyfile installation repair has real-Bun regression coverage; complete
image verification remains pending. This does not establish a filesystem
operation lease or complete default canonical selection. See the case study's
`evidence/codex-native-limits-generation.txt`,
`evidence/ci-f2e845cb3-native-codex.txt` and
`evidence/native-linux-platform-flags.txt` and
`evidence/ci-f7b1f506d-native-release.txt`.
