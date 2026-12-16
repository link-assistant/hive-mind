#!/usr/bin/env python3
"""Exercise release input admission without compiling on a constrained host."""
import importlib.util
import fnmatch
import hashlib
import json
import os
import re
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True
ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("native_build", ROOT / "scripts/build-native-codex.py")
BUILD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(BUILD)


class NativeBuildAdmission(unittest.TestCase):
    def test_native_experiment_preserves_emitted_diagnostics(self):
        workflow = (ROOT / ".github/workflows/native-codex-auth-experiment.yml").read_text()
        emitted = set(re.findall(r'\$RUNNER_TEMP/(native-[^"\s<>]+\.log)', workflow))
        retained = re.findall(r'\$\{\{ runner.temp \}\}/([^\s]+\.log)', workflow)
        self.assertTrue(emitted, "The native diagnostic inventory must not be empty.")
        missing = []
        for name in sorted(emitted):
            # Shell loop variables represent independent diagnostics. The
            # artifact glob must retain every generated filename.
            example = re.sub(r'\$\{?\w+\}?', 'synthetic', name)
            if not any(fnmatch.fnmatchcase(example, pattern) for pattern in retained):
                missing.append(name)
        self.assertEqual(missing, [], "Native controls must preserve their diagnostics.")

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="native-codex-build-test-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.recipe = self.root / "recipe.json"
        shutil.copyfile(ROOT / "src/native-codex/recipe.json", self.recipe)
        self.inputs = self.root / "inputs"
        self.inputs.mkdir()
        for name in json.loads(self.recipe.read_text())["inputs"]:
            shutil.copyfile(ROOT / "experiments/issue-3785/native-codex" / name, self.inputs / name)

    def test_exact_native_release_inputs(self):
        recipe, digest = BUILD.load_recipe(self.recipe, self.inputs)
        self.assertEqual(recipe["version"], "0.172.0")
        self.assertEqual(len(digest), 64)
        inventory = json.loads((ROOT / "src/native-codex/source-files.json").read_text())
        self.assertEqual(BUILD.source_digest(inventory), recipe["sourceInventorySha256"])

    def test_changed_input_stops_before_source_mutation(self):
        (self.inputs / "canonical_auth.rs").write_text("changed native implementation\n")
        with self.assertRaisesRegex(ValueError, "input"):
            BUILD.load_recipe(self.recipe, self.inputs)

    def test_alias_input_is_not_admitted(self):
        original = self.inputs / "canonical_auth.rs"
        saved = original.with_suffix(".saved")
        original.rename(saved)
        original.symlink_to(saved.name)
        with self.assertRaisesRegex(ValueError, "regular"):
            BUILD.load_recipe(self.recipe, self.inputs)

    def test_wrong_platform_and_oversize_binary_are_not_executed(self):
        recipe, _ = BUILD.load_recipe(self.recipe, self.inputs)
        binary = self.root / "codex"
        # A regular executable ELF header with the other supported machine type
        # must fail admission before there is any opportunity to execute it.
        header = bytearray(64)
        header[:7] = b"\x7fELF\x02\x01\x01"
        header[16:20] = b"\x03\x00\xb7\x00"
        binary.write_bytes(header)
        binary.chmod(0o755)
        with self.assertRaisesRegex(ValueError, "platform"):
            BUILD.inspect_binary(binary, recipe, "linux-x64")
        with binary.open("r+b") as output:
            output.seek(18)
            output.write(b"\x3e\x00")
            output.truncate(recipe["maxBinaryBytes"] + 1)
        with self.assertRaisesRegex(ValueError, "size"):
            BUILD.inspect_binary(binary, recipe, "linux-x64")

    def test_build_override_environment_is_removed(self):
        recipe, _ = BUILD.load_recipe(self.recipe, self.inputs)
        env = BUILD.build_environment(recipe, {
            "PATH": "/usr/bin", "HOME": str(self.root),
            "RUSTFLAGS": "unexpected compiler arguments",
            "CARGO_ENCODED_RUSTFLAGS": "unexpected encoded arguments",
            "CARGO_PROFILE_RELEASE_OPT_LEVEL": "0",
            "CARGO_PROFILE_RELEASE_LTO": "false",
            "CARGO_PROFILE_RELEASE_CODEGEN_UNITS": "16",
            "CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER": "other-linker",
            "CARGO_BUILD_RUSTFLAGS": "unexpected build arguments",
            "RUSTY_V8_ARCHIVE": "unverified-v8.a",
            "RUSTY_V8_SRC_BINDING_PATH": "unverified-v8.rs",
            "V8_FROM_SOURCE": "1",
        })
        self.assertEqual(env["CARGO_PROFILE_RELEASE_OPT_LEVEL"], "2")
        self.assertEqual(env["CARGO_PROFILE_RELEASE_LTO"], "thin")
        self.assertEqual(env["CARGO_PROFILE_RELEASE_CODEGEN_UNITS"], "4")
        self.assertNotIn("RUSTFLAGS", env)
        self.assertNotIn("CARGO_ENCODED_RUSTFLAGS", env)
        self.assertNotIn("CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER", env)
        self.assertNotIn("CARGO_BUILD_RUSTFLAGS", env)
        self.assertNotIn("RUSTY_V8_ARCHIVE", env)
        self.assertNotIn("RUSTY_V8_SRC_BINDING_PATH", env)
        self.assertNotIn("V8_FROM_SOURCE", env)

    def test_native_c_and_sqlite_build_overrides_are_removed(self):
        recipe, _ = BUILD.load_recipe(self.recipe, self.inputs)
        overrides = {
            "CC": "unexpected-c-compiler",
            "CC_x86_64_unknown_linux_gnu": "unexpected-target-compiler",
            "HOST_CC": "unexpected-host-compiler",
            "TARGET_AR": "unexpected-target-archiver",
            "CXXSTDLIB": "unexpected-runtime",
            "CRATE_CC_NO_DEFAULTS": "1",
            "CFLAGS": "-USQLITE_ENABLE_FILESTAT",
            "CFLAGS_x86_64-unknown-linux-gnu": "-USQLITE_ENABLE_FILESTAT",
            "TARGET_CFLAGS": "-USQLITE_ENABLE_FILESTAT",
            "LIBSQLITE3_SYS_USE_PKG_CONFIG": "1",
            "SQLITE3_LIB_DIR": str(self.root / "unadmitted-library"),
            "X86_64_UNKNOWN_LINUX_GNU_SQLITE3_LIB_DIR": str(self.root / "unadmitted-target-library"),
            "SQLITE_MAX_VARIABLE_NUMBER": "1",
            "LIBSQLITE3_FLAGS": "SQLITE_OMIT_WAL",
        }
        env = BUILD.build_environment(recipe, {
            "PATH": "/usr/bin", "CARGO_HOME": str(self.root / "cargo-cache"),
            **overrides,
        })
        self.assertEqual(set(env["LIBSQLITE3_FLAGS"].split()),
                         {"SQLITE_ENABLE_FILESTAT", "SQLITE_ENABLE_WALSTAT"})
        for name in overrides:
            if name in recipe["cargoEnvironment"]:
                self.assertEqual(env[name], recipe["cargoEnvironment"][name])
            else:
                self.assertNotIn(name, env)
        self.assertEqual(env["PATH"], "/usr/bin")
        self.assertEqual(env["CARGO_HOME"], str(self.root / "cargo-cache"))


class NativeV8Inputs(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="native-v8-input-test-")
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)
        self.target = "aarch64-unknown-linux-gnu"
        self.archive = "librusty_v8_ptrcomp_sandbox_release_" + self.target + ".a.gz"
        self.binding = "src_binding_ptrcomp_sandbox_release_" + self.target + ".rs"
        self.files = {self.archive: b"test V8 archive", self.binding: b"test V8 binding"}
        ledger = "\n".join(f"{hashlib.sha256(data).hexdigest()}  {name}"
                           for name, data in self.files.items())
        sources = {"HEAD:codex-rs/Cargo.lock": b'[[package]]\nname = "v8"\nversion = "152.2.0"\n',
                   "HEAD:third_party/v8/rusty_v8_152_2_0.sha256": ledger.encode()}

        def git(root, operation, reference):
            self.assertEqual(operation, "show")
            return sources[reference]

        def download(arguments, *, check):
            self.assertTrue(check)
            destination = Path(arguments[arguments.index("--output") + 1])
            self.assertEqual(arguments[-1],
                             "https://github.com/openai/codex/releases/download/"
                             "rusty-v8-v152.2.0/" + destination.name)
            destination.write_bytes(self.files[destination.name])

        for target, name, implementation in [(BUILD, "git", git), (BUILD.subprocess, "run", download)]:
            mock = patch.object(target, name, implementation)
            mock.start()
            self.addCleanup(mock.stop)

    def test_stages_only_the_matching_verified_release_pair(self):
        self.assertEqual(BUILD.stage_v8_artifacts(self.directory, self.target, self.directory),
                         {"RUSTY_V8_ARCHIVE": str(self.directory / self.archive),
                          "RUSTY_V8_SRC_BINDING_PATH": str(self.directory / self.binding)})

    def test_rejects_a_changed_release_asset(self):
        self.files[self.archive] = b"unexpected V8 archive"
        with self.assertRaisesRegex(ValueError, "pinned Codex checksum"):
            BUILD.stage_v8_artifacts(self.directory, self.target, self.directory)


class NativeCompilerOutput(unittest.TestCase):
    """Cargo's internal executable alias must not become a distributed alias."""

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="native-cargo-output-test-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.recipe = json.loads((ROOT / "src/native-codex/recipe.json").read_text())
        license_bytes = b"Synthetic compiler packaging fixture license.\n"
        self.recipe["licenses"] = {"LICENSE": hashlib.sha256(license_bytes).hexdigest()}
        self.recipe_path = self.root / "recipe.json"
        self.recipe_path.write_text(json.dumps(self.recipe))
        self.digest = BUILD.sha256(self.recipe_path)
        self.source = self.root / "checkout"
        self.source.mkdir()
        (self.source / "LICENSE").write_bytes(license_bytes)
        target = self.recipe["targets"]["linux-x64"]["target"]
        self.binary = self.source / "codex-rs/target" / target / "release/codex"
        self.binary.parent.mkdir(parents=True)
        header = bytearray(64)
        header[:7] = b"\x7fELF\x02\x01\x01"
        header[16:20] = b"\x03\x00\x3e\x00"
        self.binary.write_bytes(header)
        self.binary.chmod(0o755)
        self.alias = self.binary.parent / "deps/codex-fixture"
        self.alias.parent.mkdir()
        os.link(self.binary, self.alias)
        self.host = self.binary.with_name("codex-code-mode-host")
        self.host.write_bytes(header + b"host")
        self.host.chmod(0o755)
        self.host_alias = self.alias.with_name("codex-code-mode-host-fixture")
        os.link(self.host, self.host_alias)
        self.output = self.root / "artifact"
        self.prepared = {
            "schema": 1, "recipeSha256": self.digest,
            "upstreamCommit": self.recipe["upstreamCommit"],
            "compiler": "rustc " + self.recipe["rustToolchain"] + " (packaging fixture)\nhost: " + target + "\n",
            "cargoEnvironment": self.recipe["cargoEnvironment"],
            "sourceFiles": json.loads((ROOT / "src/native-codex/source-files.json").read_text()),
        }
        for name, options in [
            ("load_recipe", {"return_value": (self.recipe, self.digest)}),
            ("verify_source", {"return_value": self.prepared}),
            ("compiler", {"return_value": self.prepared["compiler"]}),
            ("stage_v8_artifacts", {"return_value": {}}),
        ]:
            mock = patch.object(BUILD, name, **options)
            mock.start()
            self.addCleanup(mock.stop)
        for target_object, name, value in [
            (BUILD, "RECIPE", self.recipe_path),
            (BUILD.subprocess, "run", lambda *args, **kwargs: None),
        ]:
            mock = patch.object(target_object, name, value)
            mock.start()
            self.addCleanup(mock.stop)
        self.executed = []

        def admit_version(binary, recipe):
            self.assertNotEqual(binary, self.binary)
            self.assertEqual(binary.stat().st_nlink, 1)
            BUILD.inspect_binary(binary, recipe, "linux-x64")
            self.executed.append(binary)

        mock = patch.object(BUILD, "verify_version", side_effect=admit_version)
        mock.start()
        self.addCleanup(mock.stop)

    def build(self):
        BUILD.build(self.source, self.root / "source-state.json", "linux-x64", self.output)

    def test_cargo_hardlink_is_copied_before_native_admission(self):
        before = self.binary.stat()
        self.build()
        self.assertEqual(self.binary.stat().st_nlink, 2)
        self.assertEqual(self.binary.stat().st_ino, before.st_ino)
        self.assertEqual(self.alias.stat().st_ino, before.st_ino)
        self.assertEqual((self.output / "codex").stat().st_nlink, 1)
        self.assertEqual((self.output / "codex").read_bytes(), self.alias.read_bytes())
        self.assertEqual(self.host.stat().st_nlink, 2)
        self.assertEqual((self.output / self.host.name).stat().st_nlink, 1)
        self.assertEqual((self.output / self.host.name).read_bytes(), self.host_alias.read_bytes())
        self.assertEqual(self.executed, [self.output / "codex"])
        BUILD.verify_artifact(self.output, self.recipe, self.digest, "linux-x64", executable=True)

    def test_observed_optimized_size_survives_copy_and_artifact_admission(self):
        # Exact byte size of the preserved x64 release output from run
        # 41189998708. Sparse ELF-shaped bytes exercise packaging, not execution.
        observed_size = 350950272
        with self.binary.open("r+b") as output:
            output.truncate(observed_size)
        self.build()
        self.assertEqual((self.output / "codex").stat().st_size, observed_size)
        self.assertEqual(self.binary.stat().st_nlink, 2)
        self.assertEqual((self.output / "codex").stat().st_nlink, 1)
        BUILD.verify_artifact(self.output, self.recipe, self.digest, "linux-x64", executable=True)

    def test_copy_is_private_before_admission_even_with_permissive_umask(self):
        original_read = os.read
        names = {binary.stat().st_ino: binary.name for binary in (self.binary, self.host)}
        observed = set()

        def observe(descriptor, amount):
            name = names[os.fstat(descriptor).st_ino]
            self.assertEqual((self.output / name).stat().st_mode & 0o777, 0o600)
            observed.add(name)
            return original_read(descriptor, amount)

        previous_umask = os.umask(0)
        try:
            with patch.object(BUILD.os, "read", side_effect=observe):
                self.build()
        finally:
            os.umask(previous_umask)
        self.assertEqual(observed, set(names.values()))
        self.assertEqual(self.executed, [self.output / "codex"])

    def test_linked_compiler_path_is_refused_without_execution(self):
        self.binary.unlink()
        self.binary.symlink_to(self.alias)
        with self.assertRaises((ValueError, OSError)):
            self.build()
        self.assertEqual(self.executed, [])

    def test_fifo_compiler_path_is_refused_without_reading_or_execution(self):
        self.binary.unlink()
        os.mkfifo(self.binary, 0o600)
        with self.assertRaises(ValueError):
            self.build()
        self.assertEqual(self.executed, [])

    def test_growing_compiler_output_is_refused_before_execution(self):
        original_read = os.read
        changed = False

        def grow(descriptor, amount):
            nonlocal changed
            result = original_read(descriptor, amount)
            if not changed:
                changed = True
                with self.alias.open("ab") as writer:
                    writer.write(b"concurrent compiler change")
            return result

        with patch.object(BUILD.os, "read", side_effect=grow):
            with self.assertRaisesRegex(ValueError, "changed"):
                self.build()
        self.assertTrue(changed)
        self.assertEqual(self.executed, [])

    def test_oversize_compiler_output_is_refused_before_execution(self):
        self.recipe["maxBinaryBytes"] = 63
        with self.assertRaisesRegex(ValueError, r"codex compiler output size .*: 64 bytes \(limit 63\)"):
            self.build()
        self.assertEqual(self.executed, [])

    def test_replaced_compiler_path_is_refused_before_execution(self):
        original_read = os.read
        changed = False

        def replace(descriptor, amount):
            nonlocal changed
            result = original_read(descriptor, amount)
            if not changed:
                changed = True
                self.binary.unlink()
                self.binary.write_bytes(self.alias.read_bytes())
                self.binary.chmod(0o755)
            return result

        with patch.object(BUILD.os, "read", side_effect=replace):
            with self.assertRaisesRegex(ValueError, "changed"):
                self.build()
        self.assertTrue(changed)
        self.assertEqual(self.executed, [])


class NativeArtifactAssembly(unittest.TestCase):
    """Synthetic ELF identity fixtures exercise packaging, never native behavior."""

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="native-codex-artifact-test-")
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.recipe = json.loads((ROOT / "src/native-codex/recipe.json").read_text())
        license_bytes = b"Synthetic packaging fixture license, not upstream license text.\n"
        self.recipe["licenses"] = {"LICENSE": hashlib.sha256(license_bytes).hexdigest()}
        recipe_bytes = json.dumps(self.recipe).encode()
        self.digest = hashlib.sha256(recipe_bytes).hexdigest()
        self.artifacts = self.root / "artifacts"
        for platform, machine in self.recipe["targets"].items():
            directory = self.artifacts / ("native-codex-runtime-" + platform)
            directory.mkdir(parents=True)
            header = bytearray(64)
            header[:7] = b"\x7fELF\x02\x01\x01"
            header[16:18] = b"\x03\x00"
            header[18:20] = machine["elfMachine"].to_bytes(2, "little")
            identities = {}
            for name in self.recipe["executables"]:
                binary = directory / name
                binary.write_bytes(header + name.encode())
                # upload-artifact loses Unix executable modes. Assembly must
                # admit bytes before restoring each executable's mode.
                binary.chmod(0o644)
                identities[name] = {"sha256": BUILD.sha256(binary), "bytes": binary.stat().st_size}
            (directory / "recipe.json").write_bytes(recipe_bytes)
            (directory / "licenses").mkdir()
            (directory / "licenses/LICENSE").write_bytes(license_bytes)
            compiler = "rustc " + self.recipe["rustToolchain"] + " (synthetic packaging fixture)\nhost: " + machine["target"] + "\n"
            prepared = {
                "schema": 1, "recipeSha256": self.digest, "upstreamCommit": self.recipe["upstreamCommit"],
                "compiler": compiler, "cargoEnvironment": self.recipe["cargoEnvironment"],
                "sourceFiles": json.loads((ROOT / "src/native-codex/source-files.json").read_text()),
            }
            BUILD.write_json(directory / "source.json", prepared)
            BUILD.write_json(directory / "manifest.json", {
                "schema": 2, "platform": platform, "target": machine["target"], "compiler": compiler,
                "version": self.recipe["version"], "upstreamCommit": self.recipe["upstreamCommit"],
                "recipeSha256": self.digest, "sourceSha256": BUILD.sha256(directory / "source.json"),
                "cargoEnvironment": self.recipe["cargoEnvironment"], "licenses": self.recipe["licenses"],
                "executables": identities,
            })
        self.mock = patch.object(BUILD, "load_recipe", return_value=(self.recipe, self.digest))
        self.mock.start()
        self.addCleanup(self.mock.stop)
        self.output = self.root / "runtime"
        self.x64 = self.artifacts / "native-codex-runtime-linux-x64"

    def test_download_modes_are_restored_after_complete_identity_admission(self):
        BUILD.assemble(self.artifacts, self.output)
        for platform in self.recipe["targets"]:
            BUILD.verify_artifact(self.output / platform, self.recipe, self.digest, platform, executable=True)
            for name in self.recipe["executables"]:
                self.assertEqual((self.output / platform / name).stat().st_mode & 0o777, 0o755)
                self.assertEqual((self.x64 / name).stat().st_mode & 0o777, 0o644)

    def test_changed_binary_is_refused_before_assembly(self):
        with (self.x64 / "codex").open("ab") as target:
            target.write(b"changed")
        with self.assertRaisesRegex(ValueError, "identity"):
            BUILD.assemble(self.artifacts, self.output)
        self.assertFalse(self.output.exists())

    def test_changed_or_missing_code_mode_host_is_refused_before_assembly(self):
        host = self.x64 / "codex-code-mode-host"
        with host.open("r+b") as target:
            target.seek(64)
            target.write(b"X")
        with self.assertRaisesRegex(ValueError, "identity changed: codex-code-mode-host"):
            BUILD.assemble(self.artifacts, self.output)
        host.unlink()
        with self.assertRaisesRegex(ValueError, "Missing: codex-code-mode-host"):
            BUILD.assemble(self.artifacts, self.output)
        self.assertFalse(self.output.exists())

    def test_distributed_hardlinked_binary_still_refuses_admission(self):
        os.link(self.x64 / "codex", self.root / "unadmitted-alias")
        with self.assertRaisesRegex(ValueError, "unaliased"):
            BUILD.assemble(self.artifacts, self.output)
        self.assertFalse(self.output.exists())

    def test_missing_license_or_added_payload_is_refused(self):
        extra = self.x64 / "extra-payload"
        extra.write_text("unadmitted\n")
        with self.assertRaisesRegex(ValueError, "Unexpected"):
            BUILD.assemble(self.artifacts, self.output)
        extra.unlink()
        (self.x64 / "licenses/LICENSE").unlink()
        with self.assertRaisesRegex(ValueError, "incomplete"):
            BUILD.assemble(self.artifacts, self.output)
        self.assertFalse(self.output.exists())

    def test_recipe_source_and_platform_cannot_be_relabeled(self):
        manifest_path = self.x64 / "manifest.json"
        manifest = json.loads(manifest_path.read_text())
        for key, value in (("recipeSha256", "0" * 64), ("sourceSha256", "0" * 64),
                           ("platform", "linux-arm64")):
            bad = {**manifest, key: value}
            manifest_path.write_text(json.dumps(bad))
            with self.assertRaisesRegex(ValueError, "provenance"):
                BUILD.assemble(self.artifacts, self.output)
        manifest_path.write_text(json.dumps(manifest))

    def test_existing_destination_is_preserved(self):
        self.output.mkdir()
        (self.output / "kept").write_text("existing generation\n")
        with self.assertRaisesRegex(ValueError, "fresh"):
            BUILD.assemble(self.artifacts, self.output)
        self.assertEqual((self.output / "kept").read_text(), "existing generation\n")

    def pack(self, directory, *extra):
        env = {**os.environ, "NODE_OPTIONS": "--max-old-space-size=128"}
        out = Path(tempfile.mkdtemp(prefix="pack-", dir=self.root))
        packed = subprocess.run(["npm", "pack", "--ignore-scripts", "--json", "--pack-destination", str(out), *extra],
                                cwd=directory, env=env, check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        entries = json.loads(packed.stdout)
        [entry] = entries.values() if isinstance(entries, dict) else entries
        return out / entry["filename"]

    def test_actual_npm_file_allowlist_ships_recipe_and_pins_variants(self):
        """Issue #4050: the executables left the 249,862,346-byte main tarball."""
        package = self.root / "package"
        package.mkdir()
        shutil.copyfile(ROOT / "package.json", package / "package.json")
        (package / ".gitignore").write_text("src/native-codex/runtime/\n")
        destination = package / "src/native-codex/runtime"
        destination.parent.mkdir(parents=True)
        (destination.parent / "recipe.json").write_text(json.dumps(self.recipe))
        BUILD.assemble(self.artifacts, destination)
        archive = self.pack(package)
        BUILD.verify_package(archive, wired=False)
        with self.assertRaisesRegex(ValueError, "pin both"):
            BUILD.verify_package(archive)
        manifest = json.loads((package / "package.json").read_text())
        name, version = manifest["name"], manifest["version"]
        manifest["optionalDependencies"] = {
            name + "-native-codex-" + platform: "npm:" + name + "@" + version + "-native-codex-" + platform
            for platform in self.recipe["targets"]}
        (package / "package.json").write_text(json.dumps(manifest))
        BUILD.verify_package(self.pack(package))
        with self.assertRaisesRegex(ValueError, "already pins"):
            BUILD.verify_package(self.pack(package), wired=False)
        del manifest["optionalDependencies"][name + "-native-codex-linux-arm64"]
        (package / "package.json").write_text(json.dumps(manifest))
        with self.assertRaisesRegex(ValueError, "pin both"):
            BUILD.verify_package(self.pack(package))
        manifest["files"] = [entry for entry in manifest["files"] if not entry.startswith("!")]
        (package / "package.json").write_text(json.dumps(manifest))
        with self.assertRaisesRegex(ValueError, "bundles native executables"):
            BUILD.verify_package(self.pack(package))

    def test_each_variant_package_carries_exactly_its_platform(self):
        runtime = self.root / "assembled"
        BUILD.assemble(self.artifacts, runtime)
        variants = self.root / "variants"
        subprocess.run(["node", str(ROOT / "scripts/native-codex-packages.mjs"), "pack", str(variants),
                        "--runtime", str(runtime), "--no-verify"],
                       check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        main = json.loads((ROOT / "package.json").read_text())
        packed = json.loads((variants / "variants.json").read_text())
        self.assertEqual([entry["platform"] for entry in packed], list(self.recipe["targets"]))
        for entry in packed:
            BUILD.verify_variant(Path(entry["archive"]), entry["platform"], main["name"], main["version"])
            other = "linux-arm64" if entry["platform"] == "linux-x64" else "linux-x64"
            with self.assertRaisesRegex(ValueError, "outside its runtime|platform"):
                BUILD.verify_variant(Path(entry["archive"]), other, main["name"], main["version"])
            with self.assertRaisesRegex(ValueError, "manifest differs"):
                BUILD.verify_variant(Path(entry["archive"]), entry["platform"], main["name"], "0.0.0")
        # A variant that carries anything beyond its runtime is refused.
        stage = self.root / "tampered"
        shutil.copytree(runtime / "linux-x64", stage / "runtime/linux-x64")
        manifest = {"name": main["name"], "version": main["version"] + "-native-codex-linux-x64",
                    "os": ["linux"], "cpu": ["x64"], "files": ["runtime", "extra.js"]}
        (stage / "package.json").write_text(json.dumps(manifest))
        (stage / "extra.js").write_text("process.exit(1)\n")
        with self.assertRaisesRegex(ValueError, "outside its runtime"):
            BUILD.verify_variant(self.pack(stage), "linux-x64", main["name"], main["version"])
        (stage / "extra.js").unlink()
        manifest["files"] = ["runtime"]
        manifest["scripts"] = {"postinstall": "node -e 0"}
        (stage / "package.json").write_text(json.dumps(manifest))
        with self.assertRaisesRegex(ValueError, "manifest differs"):
            BUILD.verify_variant(self.pack(stage), "linux-x64", main["name"], main["version"])

    def test_variant_admits_an_executable_larger_than_the_other_file_limit(self):
        """Issue #4050, job 131520166341: the real 351,203,584-byte linux-x64 codex was
        refused because only names ending in "/codex" got the executable size limit."""
        manifest = json.loads((self.x64 / "manifest.json").read_text())
        for name in self.recipe["executables"]:
            binary = self.x64 / name
            with binary.open("r+b") as target:
                target.truncate(BUILD.VARIANT_FILE_LIMIT + 1)
            manifest["executables"][name] = {"sha256": BUILD.sha256(binary), "bytes": binary.stat().st_size}
        (self.x64 / "manifest.json").unlink()
        BUILD.write_json(self.x64 / "manifest.json", manifest)
        runtime = self.root / "assembled-large"
        BUILD.assemble(self.artifacts, runtime)
        variants = self.root / "variants-large"
        subprocess.run(["node", str(ROOT / "scripts/native-codex-packages.mjs"), "pack", str(variants),
                        "--runtime", str(runtime), "--no-verify"],
                       check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        main = json.loads((ROOT / "package.json").read_text())
        entry = next(item for item in json.loads((variants / "variants.json").read_text())
                     if item["platform"] == "linux-x64")
        BUILD.verify_variant(Path(entry["archive"]), "linux-x64", main["name"], main["version"])
        # Other runtime files keep the small limit.
        stage = self.root / "large-license"
        shutil.copytree(runtime / "linux-x64", stage / "runtime/linux-x64")
        (stage / "runtime/linux-x64/licenses/LICENSE").write_bytes(bytes(BUILD.VARIANT_FILE_LIMIT + 1))
        (stage / "package.json").write_text(json.dumps({
            "name": main["name"], "version": main["version"] + "-native-codex-linux-x64",
            "os": ["linux"], "cpu": ["x64"], "files": ["runtime"]}))
        with self.assertRaisesRegex(ValueError, "Unexpected native payload"):
            BUILD.verify_variant(self.pack(stage), "linux-x64", main["name"], main["version"])

if __name__ == "__main__":
    unittest.main()
