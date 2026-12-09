#!/usr/bin/env python3
"""Prepare and build the pinned Linux adapter; never download a runtime binary.

Compilation runs on provisioned CI runners. The prepared source inventory and
compiler/profile inputs accompany every output. Runtime installation is separate.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import resource
import shutil
import stat
import subprocess
import tempfile
import tarfile
import tomllib

ROOT = Path(__file__).resolve().parents[1]
RECIPE = ROOT / "src/native-codex/recipe.json"
ADAPTERS = ROOT / "experiments/issue-3785/native-codex"
MANIFEST_SCHEMA = 2


def sha256(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def regular(path, limit):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise ValueError("Native build input must be an unaliased regular file.")
    if info.st_size <= 0 or info.st_size > limit:
        raise ValueError("Native build file size is outside the admitted bound.")
    return info


def load_recipe(path=RECIPE, inputs=ADAPTERS):
    regular(path, 1024 * 1024)
    recipe = json.loads(path.read_text())
    if recipe["schema"] != 1 or recipe["profile"] != "release":
        raise ValueError("Unsupported native build recipe.")
    for name, expected in recipe["inputs"].items():
        if Path(name).name != name:
            raise ValueError("Invalid native build input name.")
        source = inputs / name
        regular(source, 4 * 1024 * 1024)
        if sha256(source) != expected:
            raise ValueError("Native build input does not match its pinned recipe.")
    return recipe, sha256(path)


def git(root, *arguments):
    return subprocess.check_output(["git", "-C", str(root), *arguments])


def check_revision(root, recipe):
    if git(root, "rev-parse", "HEAD").decode().strip() != recipe["upstreamCommit"]:
        raise ValueError("Refusing an unpinned native source checkout.")


def source_inventory(root):
    names = set(git(root, "diff", "--name-only", "-z", "HEAD").split(b"\0"))
    names.update(git(root, "ls-files", "--others", "--exclude-standard", "-z").split(b"\0"))
    inventory = {}
    for raw in sorted(names - {b""}):
        name = raw.decode()
        target = root / name
        info = regular(target, 8 * 1024 * 1024)
        inventory[name] = {"sha256": sha256(target), "bytes": info.st_size,
                           "mode": stat.S_IMODE(info.st_mode)}
    return inventory


def source_digest(inventory):
    content = {name: {key: item[key] for key in ("sha256", "bytes")}
               for name, item in inventory.items()}
    return hashlib.sha256(json.dumps(content, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def build_environment(recipe, inherited=None):
    inherited = os.environ if inherited is None else inherited
    # The selected VFS needs checked bundled SQLite and its FILESTAT flag.
    # The pinned amalgamation also registers sqlite_walstat under FILESTAT.
    # libsqlite3-sys also accepts environment-only switches to another library.
    native_inputs = ("CC", "CXX", "AR", "RANLIB", "CFLAGS", "CXXFLAGS", "CPPFLAGS", "CXXSTDLIB")
    sqlite_targets = tuple(item["target"].upper().replace("-", "_") + "_SQLITE3_"
                           for item in recipe["targets"].values())

    def native_override(name):
        return name.startswith(("LIBSQLITE3_", "SQLITE3_", "SQLITE_MAX_", "CRATE_CC_") + sqlite_targets) or any(
            name == item or name.startswith(item + "_")
            or name in ("HOST_" + item, "TARGET_" + item)
            for item in native_inputs
        )

    env = {name: value for name, value in inherited.items()
           if not name.startswith(("CARGO_", "RUSTFLAGS", "RUSTUP_TOOLCHAIN", "RUSTY_V8_", "V8_"))
           and name != "RUSTC_WRAPPER" and name != "RUSTC_WORKSPACE_WRAPPER"
           and not native_override(name)}
    # Keep only cache locations from Cargo's inherited configuration. Compiler,
    # target, flags, profile and parallelism always come from the pinned recipe.
    for name in ("CARGO_HOME", "RUSTUP_HOME"):
        if name in inherited:
            env[name] = inherited[name]
    env.pop("RUSTC", None)
    env.pop("CARGO_ENCODED_RUSTFLAGS", None)
    env.update(recipe["cargoEnvironment"])
    env["RUSTUP_TOOLCHAIN"] = recipe["rustToolchain"]
    return env


def write_json(path, value):
    with path.open("x", encoding="utf8") as output:
        json.dump(value, output, indent=2, sort_keys=True)
        output.write("\n")


def compiler(recipe, env):
    version = subprocess.check_output(["rustc", "+" + recipe["rustToolchain"],
                                       "--version", "--verbose"], env=env, text=True)
    if not version.startswith("rustc " + recipe["rustToolchain"] + " "):
        raise ValueError("Native build compiler differs from the pinned toolchain.")
    return version


def prepare(root, state):
    recipe, digest = load_recipe()
    check_revision(root, recipe)
    if git(root, "status", "--porcelain", "--untracked-files=all") or state.exists():
        raise ValueError("Native preparation requires a fresh checkout and a new state file.")
    env = build_environment(recipe)
    version = compiler(recipe, env)
    for name, expected in recipe["licenses"].items():
        source = root / name
        regular(source, 4 * 1024 * 1024)
        if sha256(source) != expected:
            raise ValueError("Pinned upstream license input differs.")
    for step in recipe["steps"]:
        subprocess.run(["python3", str(ADAPTERS / ("apply_" + step + ".py")),
                        str(root)], env=env, check=True)
    inventory = source_inventory(root)
    if source_digest(inventory) != recipe["sourceInventorySha256"]:
        raise ValueError("Native preparation differs from the pinned complete source inventory.")
    write_json(state, {"schema": 1, "upstreamCommit": recipe["upstreamCommit"],
                       "recipeSha256": digest, "compiler": version,
                       "cargoEnvironment": recipe["cargoEnvironment"],
                       "sourceFiles": inventory})
    print("Prepared the pinned native Codex release source and checked inventory.")


def verify_source(root, state, recipe, digest):
    regular(state, 4 * 1024 * 1024)
    prepared = json.loads(state.read_text())
    check_revision(root, recipe)
    if (prepared["recipeSha256"] != digest
            or prepared["upstreamCommit"] != recipe["upstreamCommit"]
            or prepared["cargoEnvironment"] != recipe["cargoEnvironment"]
            or source_digest(prepared["sourceFiles"]) != recipe["sourceInventorySha256"]
            or prepared["sourceFiles"] != source_inventory(root)):
        raise ValueError("Native prepared source or recipe changed before packaging.")
    return prepared


def inspect_binary(binary, recipe, platform, executable=True):
    info = regular(binary, recipe["maxBinaryBytes"])
    with binary.open("rb") as source:
        header = source.read(64)
    if (len(header) != 64 or header[:7] != b"\x7fELF\x02\x01\x01"
            or int.from_bytes(header[16:18], "little") not in (2, 3)
            or int.from_bytes(header[18:20], "little") != recipe["targets"][platform]["elfMachine"]
            or (executable and not info.st_mode & 0o111)):
        raise ValueError("Native binary does not match the admitted Linux platform.")
    return {"sha256": sha256(binary), "bytes": info.st_size}


def process_limits():
    resource.setrlimit(resource.RLIMIT_DATA, (536870912, 536870912))
    resource.setrlimit(resource.RLIMIT_STACK, (16777216, 16777216))
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))


def verify_version(binary, recipe):
    with tempfile.TemporaryDirectory(prefix="hive-native-codex-version-") as temporary:
        home = Path(temporary)
        config = home / "config"
        config.mkdir(mode=0o700)
        env = {"PATH": "/usr/bin:/bin", "HOME": temporary, "CODEX_HOME": str(config),
               "XDG_CONFIG_HOME": str(home / "xdg-config"),
               "XDG_CACHE_HOME": str(home / "xdg-cache"),
               "XDG_DATA_HOME": str(home / "xdg-data"), "RUST_LOG": "off"}
        result = subprocess.run([str(binary), "--version"], cwd=home, env=env,
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                timeout=30, check=True, preexec_fn=process_limits)
        if result.stdout.strip() != ("codex-cli " + recipe["version"]).encode():
            raise ValueError("Native binary reported a different pinned CLI version.")


def copy_compiler_binary(source, destination, limit):
    # Cargo hardlinks its executable to target/.../deps. Admit that compiler-owned
    # input through a held descriptor, then apply artifact admission to a new inode.
    descriptor = os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        before = os.fstat(descriptor)
        if (not stat.S_ISREG(before.st_mode) or before.st_uid != os.getuid()
                or not before.st_mode & 0o111):
            raise ValueError("Compiler output must be an owned regular executable.")
        if before.st_size <= 0 or before.st_size > limit:
            raise ValueError(f"{source.name} compiler output size is outside the admitted bound: "
                             f"{before.st_size} bytes (limit {limit}).")

        def revision(info):
            return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns,
                    info.st_ctime_ns, info.st_nlink, info.st_uid, info.st_mode)

        target = os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(target, "wb") as output:
            remaining = before.st_size
            while remaining:
                chunk = os.read(descriptor, min(65536, remaining))
                if not chunk:
                    raise ValueError("Compiler output changed while copying.")
                output.write(chunk)
                remaining -= len(chunk)
            if (os.read(descriptor, 1)
                    or revision(os.fstat(descriptor)) != revision(before)
                    or revision(source.lstat()) != revision(before)):
                raise ValueError("Compiler output changed while copying.")
            output.flush()
            os.fsync(output.fileno())
        destination.chmod(0o755)
    finally:
        os.close(descriptor)


def stage_v8_artifacts(root, target, directory):
    lock = tomllib.loads(git(root, "show", "HEAD:codex-rs/Cargo.lock").decode())
    versions = [package["version"] for package in lock["package"] if package["name"] == "v8"]
    if len(versions) != 1:
        raise ValueError("The pinned Codex lockfile must select exactly one V8 version.")
    version = versions[0]
    ledger = "third_party/v8/rusty_v8_" + version.replace(".", "_") + ".sha256"
    checksums = {name: digest for digest, name in
                 (line.split() for line in git(root, "show", "HEAD:" + ledger).decode().splitlines())}
    # Codex enables V8's pointer compression and sandbox. Its release publishes
    # these build inputs under a different tag from the default crate downloader.
    suffix = "ptrcomp_sandbox_release_" + target
    base = "https://github.com/openai/codex/releases/download/rusty-v8-v" + version
    inputs = {
        "RUSTY_V8_ARCHIVE": "librusty_v8_" + suffix + ".a.gz",
        "RUSTY_V8_SRC_BINDING_PATH": "src_binding_" + suffix + ".rs",
    }
    if not all(name in checksums for name in inputs.values()):
        raise ValueError("The pinned Codex source lacks a checksum for the V8 archive or binding.")
    limit = 64 * 1024 * 1024
    environment = {}
    for variable, name in inputs.items():
        destination = directory / name
        subprocess.run(["curl", "--disable", "--fail", "--silent", "--show-error", "--location",
                        "--proto", "=https", "--proto-redir", "=https", "--retry", "3",
                        "--max-filesize", str(limit), "--output", str(destination), base + "/" + name],
                       check=True)
        regular(destination, limit)
        if sha256(destination) != checksums[name]:
            raise ValueError("V8 build input does not match its pinned Codex checksum: " + name)
        environment[variable] = str(destination)
    print("Verified the pinned Codex V8 archive and binding for " + target + ".", flush=True)
    return environment


def build(root, state, platform, output, sccache=False):
    recipe, digest = load_recipe()
    prepared = verify_source(root, state, recipe, digest)
    if output.exists() or output.is_symlink():
        raise ValueError("Native output must be a fresh directory.")
    env = build_environment(recipe)
    if sccache:
        env["RUSTC_WRAPPER"] = "/usr/bin/sccache"
    if compiler(recipe, env) != prepared["compiler"]:
        raise ValueError("Compiler changed after native source preparation.")
    target = recipe["targets"][platform]["target"]
    workspace = root / "codex-rs"
    executables = recipe["executables"]
    packages = [argument for package in executables.values() for argument in ("-p", package)]
    binaries = [argument for name in executables for argument in ("--bin", name)]
    with tempfile.TemporaryDirectory(prefix="hive-native-codex-v8-") as artifacts:
        env.update(stage_v8_artifacts(root, target, Path(artifacts)))
        subprocess.run(["cargo", "+" + recipe["rustToolchain"], "build", "--locked", "--verbose",
                        "--release", "--manifest-path", str(workspace / "Cargo.toml"),
                        "--target-dir", str(workspace / "target"), "--target", target,
                        *packages, *binaries],
                       cwd=workspace, env=env, check=True)
    verify_source(root, state, recipe, digest)
    release = workspace / "target" / target / "release"
    output.mkdir(mode=0o755)
    identities = {}
    for name in executables:
        copied = output / name
        copy_compiler_binary(release / name, copied, recipe["maxBinaryBytes"])
        identities[name] = inspect_binary(copied, recipe, platform)
    verify_version(output / "codex", recipe)
    for name, expected in recipe["licenses"].items():
        source = root / name
        if sha256(source) != expected:
            raise ValueError("Native license changed during compilation.")
        destination = output / "licenses" / name
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, destination)
    shutil.copyfile(RECIPE, output / "recipe.json")
    write_json(output / "source.json", prepared)
    write_json(output / "manifest.json", {
        "schema": MANIFEST_SCHEMA, "platform": platform, "target": target, "version": recipe["version"],
        "upstreamCommit": recipe["upstreamCommit"], "recipeSha256": digest,
        "sourceSha256": sha256(output / "source.json"), "executables": identities,
        "compiler": prepared["compiler"], "cargoEnvironment": recipe["cargoEnvironment"],
        "licenses": recipe["licenses"],
    })
    print("Built and verified the pinned native Codex release artifact.")


def artifact_paths(recipe):
    return set(recipe["executables"]) | {"manifest.json", "source.json", "recipe.json"} | {
        "licenses/" + name for name in recipe["licenses"]}


VARIANT_FILE_LIMIT = 4 * 1024 * 1024


def artifact_file_limit(name, recipe):
    return recipe["maxBinaryBytes"] if name in recipe["executables"] else VARIANT_FILE_LIMIT


def verify_artifact(root, recipe, digest, platform, executable=False):
    if root.is_symlink() or not root.is_dir() or root.resolve() != root:
        raise ValueError("Native artifact must use a canonical directory.")
    expected = artifact_paths(recipe)
    directories = {parent.as_posix() for name in expected for parent in Path(name).parents
                   if parent.as_posix() != "."}
    seen = set()
    for path in root.rglob("*"):
        name = path.relative_to(root).as_posix()
        mode = path.lstat().st_mode
        if stat.S_ISDIR(mode) and name in directories:
            continue
        if not stat.S_ISREG(mode) or name not in expected:
            raise ValueError("Unexpected native artifact entry.")
        regular(path, artifact_file_limit(name, recipe))
        seen.add(name)
    if seen != expected:
        raise ValueError("Native artifact is incomplete. Missing: " + ", ".join(sorted(expected - seen)))
    if sha256(root / "recipe.json") != digest:
        raise ValueError("Native artifact recipe differs from the checked-out recipe.")
    manifest = json.loads((root / "manifest.json").read_text())
    prepared = json.loads((root / "source.json").read_text())
    target = recipe["targets"][platform]["target"]
    expected_manifest = {"schema": MANIFEST_SCHEMA, "platform": platform, "target": target,
                         "version": recipe["version"], "upstreamCommit": recipe["upstreamCommit"],
                         "recipeSha256": digest, "sourceSha256": sha256(root / "source.json"),
                         "cargoEnvironment": recipe["cargoEnvironment"], "licenses": recipe["licenses"]}
    if any(manifest.get(key) != value for key, value in expected_manifest.items()):
        raise ValueError("Native artifact provenance differs from its pinned inputs.")
    if (prepared.get("schema") != 1 or prepared.get("recipeSha256") != digest
            or prepared.get("upstreamCommit") != recipe["upstreamCommit"]
            or prepared.get("cargoEnvironment") != recipe["cargoEnvironment"]
            or source_digest(prepared["sourceFiles"]) != recipe["sourceInventorySha256"]
            or prepared.get("compiler") != manifest.get("compiler")
            or not prepared["compiler"].startswith("rustc " + recipe["rustToolchain"] + " ")
            or ("host: " + target) not in prepared["compiler"].splitlines()):
        raise ValueError("Native artifact source or compiler differs from its pinned inputs.")
    identities = manifest.get("executables")
    if not isinstance(identities, dict) or identities.keys() != recipe["executables"].keys():
        raise ValueError("Native artifact manifest has an invalid executable set.")
    for name, identity in identities.items():
        if identity != inspect_binary(root / name, recipe, platform, executable):
            raise ValueError("Native artifact executable identity changed: " + name)
    for name, expected_hash in recipe["licenses"].items():
        if sha256(root / "licenses" / name) != expected_hash:
            raise ValueError("Native artifact license identity changed.")
    return manifest


def assemble(artifacts, output):
    """Assemble in an exclusively owned CI workspace; download never executes."""
    recipe, digest = load_recipe()
    for platform in recipe["targets"]:
        verify_artifact(artifacts / ("native-codex-runtime-" + platform), recipe, digest, platform)
    if output.exists() or output.is_symlink():
        raise ValueError("Native runtime assembly requires a fresh output directory.")
    staging = Path(tempfile.mkdtemp(prefix=".native-codex-runtime-", dir=output.parent))
    try:
        for platform in recipe["targets"]:
            source = artifacts / ("native-codex-runtime-" + platform)
            destination = staging / platform
            for name in sorted(artifact_paths(recipe)):
                target = destination / name
                target.parent.mkdir(parents=True, exist_ok=True)
                with target.open("xb") as writer, (source / name).open("rb") as reader:
                    shutil.copyfileobj(reader, writer, 64 * 1024)
                target.chmod(0o755 if name in recipe["executables"] else 0o644)
            verify_artifact(destination, recipe, digest, platform, executable=True)
        staging.chmod(0o755)
        staging.rename(output)
    finally:
        if staging.exists():
            shutil.rmtree(staging)
    print("Assembled both verified native Codex platforms for the variant packages.")


def extract_members(package, members, prefix, allowed, recipe, root):
    """Copy admitted tar members below root; reject anything unexpected.

    Names are relative to one platform's runtime. The recipe's executables
    have a separate size limit from manifests and licenses.
    """
    seen = set()
    for member in members:
        name = member.name[len(prefix):]
        if (name not in allowed or name in seen or not member.isfile()
                or member.size <= 0 or member.size > artifact_file_limit(name, recipe)):
            raise ValueError("Unexpected native payload in the npm artifact.")
        seen.add(name)
        destination = root / name
        destination.parent.mkdir(parents=True, exist_ok=True)
        with package.extractfile(member) as reader, destination.open("xb") as writer:
            shutil.copyfileobj(reader, writer, 64 * 1024)
        destination.chmod(member.mode & 0o777)
    return seen


def read_member_json(package, name):
    member = package.getmember(name)
    if not member.isfile() or member.size <= 0 or member.size > VARIANT_FILE_LIMIT:
        raise ValueError("Unexpected npm package manifest.")
    with package.extractfile(member) as reader:
        return json.loads(reader.read())


def variant_identity(name, version, platform):
    return name + "-native-codex-" + platform, version + "-native-codex-" + platform


def verify_variant(archive, platform, name, version):
    """One platform's executable package: exactly its runtime (issue #4050)."""
    recipe, digest = load_recipe()
    if platform not in recipe["targets"]:
        raise ValueError("Unsupported native platform.")
    prefix = "package/runtime/" + platform + "/"
    allowed = set(artifact_paths(recipe))
    with tempfile.TemporaryDirectory(prefix="native-codex-variant-") as temporary:
        root = Path(temporary) / platform
        with tarfile.open(archive, "r:gz") as package:
            members = package.getmembers()
            payload = [member for member in members if member.name.startswith(prefix)]
            others = {member.name for member in members if not member.name.startswith(prefix)}
            if others != {"package/package.json"}:
                raise ValueError("The native variant package carries files outside its runtime.")
            manifest = read_member_json(package, "package/package.json")
            _, expected_version = variant_identity(name, version, platform)
            if (manifest.get("name") != name or manifest.get("version") != expected_version
                    or manifest.get("os") != ["linux"]
                    or manifest.get("cpu") != [platform.split("-", 1)[1]]
                    or any(key in manifest for key in ("scripts", "bin", "dependencies",
                                                       "optionalDependencies"))):
                raise ValueError("The native variant package manifest differs from its platform.")
            root.mkdir()
            seen = extract_members(package, payload, prefix, allowed, recipe, root)
        if seen != allowed:
            raise ValueError("The native variant package omitted: " + ", ".join(sorted(allowed - seen)))
        verify_artifact(root, recipe, digest, platform, executable=True)
    print("Verified the complete " + platform + " native Codex variant package.")


def verify_package(archive, wired=True):
    """The main npm artifact ships the recipe, never the executables (issue #4050).

    Both platforms in one tarball (249,862,346 bytes) were refused by npm with
    E413; each executable now ships in its own variant package, which the main
    package lists under optionalDependencies at publication. An unwired archive
    (a pull request or CI build) must not pin variants that were never published.
    """
    recipe, _ = load_recipe()
    with tarfile.open(archive, "r:gz") as package:
        names = set(package.getnames())
        if any(name.startswith("package/src/native-codex/runtime") for name in names):
            raise ValueError("The npm artifact bundles native executables; publish them as variant packages.")
        if "package/src/native-codex/recipe.json" not in names:
            raise ValueError("The npm artifact omitted the native Codex recipe.")
        manifest = read_member_json(package, "package/package.json")
    expected = {}
    for platform in recipe["targets"]:
        alias, version = variant_identity(manifest["name"], manifest["version"], platform)
        expected[alias] = "npm:" + manifest["name"] + "@" + version
    pinned = manifest.get("optionalDependencies", {})
    if not wired:
        if any(alias in pinned for alias in expected):
            raise ValueError("The unwired npm artifact already pins native variant packages.")
        print("Verified the unwired npm artifact carries the native Codex recipe and no executable.")
        return
    if pinned != expected:
        raise ValueError("The npm artifact does not pin both native variant packages.")
    print("Verified the npm artifact pins both native Codex variant packages and bundles neither.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    subcommands = parser.add_subparsers(dest="command", required=True)
    assembly = subcommands.add_parser("assemble")
    assembly.add_argument("artifacts", type=Path)
    assembly.add_argument("output", type=Path)
    package = subcommands.add_parser("verify-package")
    package.add_argument("archive", type=Path)
    package.add_argument("--unwired", action="store_true")
    variant = subcommands.add_parser("verify-variant")
    variant.add_argument("archive", type=Path)
    variant.add_argument("platform", choices=("linux-x64", "linux-arm64"))
    variant.add_argument("name")
    variant.add_argument("version")
    artifact = subcommands.add_parser("verify-artifact")
    artifact.add_argument("directory", type=Path)
    artifact.add_argument("platform", choices=("linux-x64", "linux-arm64"))
    for command in ("prepare", "verify-source", "build"):
        sub = subcommands.add_parser(command)
        sub.add_argument("source", type=Path)
        sub.add_argument("state", type=Path)
        if command == "build":
            sub.add_argument("platform", choices=("linux-x64", "linux-arm64"))
            sub.add_argument("output", type=Path)
            sub.add_argument("--sccache", action="store_true")
    arguments = parser.parse_args()
    if arguments.command == "assemble":
        assemble(arguments.artifacts.resolve(strict=True), arguments.output.absolute())
        return
    if arguments.command == "verify-package":
        verify_package(arguments.archive.resolve(strict=True), wired=not arguments.unwired)
        return
    if arguments.command == "verify-variant":
        verify_variant(arguments.archive.resolve(strict=True), arguments.platform,
                       arguments.name, arguments.version)
        return
    if arguments.command == "verify-artifact":
        recipe, digest = load_recipe()
        verify_artifact(arguments.directory.absolute(), recipe, digest, arguments.platform)
        return
    root = arguments.source.resolve(strict=True)
    state = arguments.state.absolute()
    if state.is_relative_to(root):
        raise ValueError("Keep build state outside the pinned source checkout.")
    if arguments.command == "prepare":
        prepare(root, state)
    elif arguments.command == "verify-source":
        recipe, digest = load_recipe()
        verify_source(root, state, recipe, digest)
        print("Verified the complete prepared native source inventory.")
    else:
        build(root, state, arguments.platform, arguments.output.absolute(), sccache=arguments.sccache)


if __name__ == "__main__":
    main()
