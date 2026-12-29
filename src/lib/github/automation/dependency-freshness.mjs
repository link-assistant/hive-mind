import { fetchJsonWithRetry, fetchWithRetry } from '../../network/retry.mjs';
/**
 * Inventory and verify dependency versions declared outside the lockfile.
 *
 * `npm outdated` sees package.json, but Hive Mind also pins dependencies in
 * Dockerfiles, use-m's runtime package map and literal use-m specifiers,
 * GitHub Actions, base images and setup-action inputs. Issue #2264 requires
 * one fail-closed check over all of those surfaces for pull requests; issue
 * #2625 keeps it advisory elsewhere.
 */

import fs from 'node:fs/promises';
import path from 'node:path';

import { USE_M_PACKAGE_VERSIONS } from '../../runtime/modules/use-with-retry.mjs';

/**
 * Blank whole-line comments, keeping line numbers: a version mentioned in prose
 * (`# 0.353.0 was tagged but never published`) is not a declaration, and a
 * `FROM line below` sentence is not a build stage.
 */
const blankCommentLines = (source, marker = /^\s*#/) =>
  source
    .split('\n')
    .map(line => (marker.test(line) ? '' : line))
    .join('\n');

const JS_COMMENT_LINE = /^\s*(?:\/\/|\/?\*)/;

const VERSION = /\d+(?:\.\d+){0,2}(?:-[0-9A-Za-z.-]+)?/;

const parseVersion = value => {
  const match = String(value ?? '').match(VERSION);
  if (!match) return null;
  const [core, prerelease = ''] = match[0].split('-', 2);
  const [major = 0, minor = 0, patch = 0] = core.split('.').map(Number);
  return { raw: match[0], major, minor, patch, prerelease };
};

const compareParsedVersions = (left, right) => left.major - right.major || left.minor - right.minor || left.patch - right.patch || (left.prerelease ? (right.prerelease ? left.prerelease.localeCompare(right.prerelease) : -1) : right.prerelease ? 1 : 0);

const minimumNodeVersion = range => /^>=\s*(\d+\.\d+\.\d+)$/.exec(range)?.[1];

// One npm range comparator, `x`/`*` wildcards allowed: `>=24`, `^22.22.2`, `~1.2`, `24.x`, `=1.0.0`.
const COMPARATOR = /^(<=|>=|<|>|=|\^|~)?v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?$/;

/** The [lower, upper) bounds of one comparator, `null` meaning unbounded. */
const comparatorBounds = comparator => {
  const match = COMPARATOR.exec(comparator);
  if (!match) return null;
  const [, operator = '=', ...rawParts] = match;
  const parts = rawParts.map(part => (part === undefined || /^[xX*]$/.test(part) ? null : Number(part)));
  const known = parts.findIndex(part => part === null);
  const precision = known === -1 ? 3 : known; // how many leading parts are numbers
  if (parts.slice(precision).some(part => part !== null)) return null; // `1.x.3`
  const floor = [0, 1, 2].map(index => parts[index] ?? 0);
  const bump = position => (position < 0 ? null : floor.map((part, index) => (index < position ? part : index === position ? part + 1 : 0)));
  const asVersion = parts => parts && { major: parts[0], minor: parts[1], patch: parts[2], prerelease: '' };
  // The first version past every release this comparator's precision covers.
  const ceiling = asVersion(bump(precision - 1));
  switch (operator) {
    case '>=':
      return { lower: asVersion(floor), upper: null };
    case '>':
      return { lower: ceiling ?? asVersion([Infinity, 0, 0]), upper: null };
    case '<':
      return { lower: null, upper: asVersion(floor) };
    case '<=':
      return { lower: null, upper: ceiling };
    case '~':
      return { lower: asVersion(floor), upper: asVersion(bump(Math.min(precision, 2) - 1)) };
    case '^': {
      const firstNonZero = floor.findIndex((part, index) => part !== 0 || index >= precision - 1);
      return { lower: asVersion(floor), upper: asVersion(bump(Math.min(firstNonZero, precision - 1))) };
    }
    default:
      return { lower: asVersion(floor), upper: ceiling };
  }
};

/**
 * Whether `version` satisfies an npm `engines` range.
 *
 * Issue #4221: the gate used to accept only `>=X.Y.Z` and threw on anything
 * else, so a dependency declaring `^22.22.2 || ^24.15.0 || >=26.0.0` failed the
 * whole freshness check. This covers what engines ranges use — `||` unions,
 * space-separated intersections, hyphen ranges, ^ ~ < <= > >= = and x-ranges —
 * without depending on `semver`: the detect-changes job has no node_modules.
 * Returns null for a range it cannot read, so callers stay fail-closed.
 */
export const satisfiesNodeRange = (version, range) => {
  const target = parseVersion(version);
  if (!target || typeof range !== 'string') return null;
  let satisfied = false;
  for (const alternative of range.split('||')) {
    const text = alternative.trim().replace(/(<=|>=|<|>|=|\^|~)\s+/g, '$1');
    const hyphen = /^(\S+)\s+-\s+(\S+)$/.exec(text);
    const comparators = hyphen ? [`>=${hyphen[1]}`, `<=${hyphen[2]}`] : text === '' ? ['*'] : text.split(/\s+/);
    let inside = true;
    for (const comparator of comparators) {
      const bounds = comparatorBounds(comparator);
      if (!bounds) return null;
      if (bounds.lower && compareParsedVersions(target, bounds.lower) < 0) inside = false;
      if (bounds.upper && compareParsedVersions(target, bounds.upper) >= 0) inside = false;
    }
    if (inside) satisfied = true;
  }
  return satisfied;
};

/** Compare a declaration at the precision promised by its update mechanism. */
export const assessVersionPin = ({ current, latest, policy = 'exact' }) => {
  const currentVersion = parseVersion(current);
  const latestVersion = parseVersion(latest);
  if (!currentVersion || !latestVersion) return { current: false, reason: 'unparseable version', currentVersion, latestVersion };

  let isCurrent;
  if (policy === 'major') isCurrent = currentVersion.major === latestVersion.major;
  else if (policy === 'minor') isCurrent = currentVersion.major === latestVersion.major && currentVersion.minor === latestVersion.minor;
  else isCurrent = compareParsedVersions(currentVersion, latestVersion) === 0;

  return { current: isCurrent, currentVersion, latestVersion };
};

const lineNumberAt = (source, index) => source.slice(0, index).split('\n').length;

/** A declaration found at `match` in `file`: where to edit it and any exception linked on its line. */
const pinAt = (source, file, match, record) => ({ policy: 'exact', ...record, location: `${file}:${lineNumberAt(source, match.index)}`, exception: pinException(source, match.index) });

/** Parse owner/repository action refs. Action subpaths normalize to their repo. */
export const parseGitHubActionPins = (source, file) => {
  const records = [];
  const expression = /uses:\s*([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\/[^\s@]+)?@([^\s#]+)(?:\s+#\s*v?(\d+\.\d+\.\d+))?/g;
  for (const match of source.matchAll(expression)) {
    const ref = match[2];
    const documentedVersion = match[3];
    const semanticRef = ref.match(/^v?(\d+(?:\.\d+){0,2})$/)?.[0];
    if (!documentedVersion && !semanticRef) {
      records.push({ kind: 'unresolved', name: match[1], current: ref, location: `${file}:${lineNumberAt(source, match.index)}`, error: 'Action refs require a semantic version or a SHA with a version comment', exception: pinException(source, match.index) });
      continue;
    }
    const current = documentedVersion ?? semanticRef;
    const components = current.replace(/^v/, '').split('.').length;
    records.push({
      kind: 'github',
      exception: pinException(source, match.index),
      name: match[1],
      current,
      policy: documentedVersion || components === 3 ? 'exact' : components === 2 ? 'minor' : 'major',
      location: `${file}:${lineNumberAt(source, match.index)}`,
    });
  }

  const dockerAction = /uses:\s*docker:\/\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+):v?(\d+\.\d+\.\d+)/g;
  for (const match of source.matchAll(dockerAction)) {
    records.push({ kind: 'github', name: match[1], current: match[2], policy: 'exact', location: `${file}:${lineNumberAt(source, match.index)}` });
  }
  return records;
};

/** Parse exact npm package pins embedded in image build commands. */
export const parseNpmPackagePins = (source, file) => {
  const expression = /(?:^|[\s"'=])((?:@[a-z0-9._-]+\/)?[a-z0-9._-]+)@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/gim;
  return [...source.matchAll(expression)].map(match => pinAt(source, file, match, { kind: 'npm', name: match[1], current: match[2] }));
};

/**
 * Parse version literals passed to use-m, such as a `use()` call whose
 * specifier is `yargs@17.7.2`. Runtime code should import through
 * USE_M_PACKAGE_VERSIONS; a literal left in a maintained script is still
 * checked, so it cannot silently fall behind.
 */
export const parseUseMLiteralPins = (source, file) => [...source.matchAll(/\buse\(\s*['"`]((?:@[a-z0-9._-]+\/)?[a-z0-9._-]+)@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\/[^'"`]*)?['"`]\s*\)/g)].map(match => pinAt(source, file, match, { kind: 'npm', name: match[1], current: match[2] }));

/**
 * Parse container images pinned as string literals in code, such as the task
 * base image or the router sidecar. They are pulled at runtime, so they fall
 * behind as silently as a Dockerfile FROM line. Comment lines are prose.
 */
export const parseSourceImagePins = (rawSource, file) => {
  const source = blankCommentLines(rawSource, JS_COMMENT_LINE);
  return [...source.matchAll(/['"`]((?:[a-z0-9-]+\.)+[a-z]+(?::\d+)?(?:\/[a-z0-9._-]+)+:v?\d[0-9A-Za-z.-]*)['"`]/g)].flatMap(match => {
    const record = imagePinRecord(match[1]);
    return record ? [pinAt(source, file, match, record)] : [];
  });
};

const MAINTAINED_SCRIPT = /\.(?:c|m)?js$/;

/** Shipped and maintained code: root scripts, src/ and scripts/. Tests and experiments pin on purpose. */
const discoverMaintainedScripts = async root => {
  const files = [];
  const walk = async relative => {
    for (const entry of await fs.readdir(path.join(root, relative), { withFileTypes: true })) {
      const target = path.join(relative, entry.name);
      if (entry.isDirectory()) await walk(target);
      else if (MAINTAINED_SCRIPT.test(entry.name)) files.push(target);
    }
  };
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    if (entry.isFile() && MAINTAINED_SCRIPT.test(entry.name)) files.push(entry.name);
    else if (entry.isDirectory() && ['src', 'scripts'].includes(entry.name)) await walk(entry.name);
  }
  return files;
};

const walkYamlFiles = async directory => {
  const entries = await fs.readdir(directory, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await walkYamlFiles(target)));
    else if (/\.ya?ml$/i.test(entry.name)) files.push(target);
  }
  return files;
};

const readIfPresent = async target => {
  try {
    return await fs.readFile(target, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
};

const pinException = (source, index) => source.split('\n')[lineNumberAt(source, index) - 1]?.match(/https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)/)?.[0];

const ARG_SOURCES = {
  AGENT_CLI_VERSION: { kind: 'npm', name: '@link-assistant/agent' },
  CLAUDE_CODE_VERSION: { kind: 'npm', name: '@anthropic-ai/claude-code' },
  CODEX_CLI_VERSION: { kind: 'npm', name: '@openai/codex' },
  COPILOT_CLI_VERSION: { kind: 'npm', name: '@github/copilot' },
  GEMINI_CLI_VERSION: { kind: 'npm', name: '@google/gemini-cli' },
  // The embedded binary and the sidecar image share a version. The resolver
  // requires the crate and image to be published before either pin moves.
  FORMAL_AI_VERSION: { kind: 'crate', name: 'formal-ai' },
  HIVE_MIND_BUN_VERSION: { kind: 'github', name: 'oven-sh/bun', tagPrefix: 'bun-v' },
  HIVE_MIND_COREPACK_VERSION: { kind: 'npm', name: 'corepack' }, // Issue #4082: Node >= 25 ships without corepack
  HIVE_MIND_NODE_VERSION: { kind: 'node', name: 'nodejs/node' },
  HIVE_MIND_VERSION: { kind: 'npm', name: '@link-assistant/hive-mind' },
  LINK_CLI_VERSION: { kind: 'crate', name: 'link-cli' }, // Issue #4143: `clink` for the bot state doublets store
  OPENCODE_VERSION: { kind: 'npm', name: '@opencode/cli' },
  QWEN_CODE_VERSION: { kind: 'npm', name: '@qwen-code/qwen-code' },
  START_COMMAND_VERSION: { kind: 'npm', name: 'start-command' },
};

// Docker installs the upstream packages selected by these adapter recipes.
const NATIVE_CLI_PINS = [
  { file: 'src/native-codex/recipe.json', name: '@openai/codex', exception: 'https://github.com/link-assistant/hive-mind/issues/4027' },
  { file: 'src/native-gemini/recipe/manifest.json', name: '@google/gemini-cli', exception: 'https://github.com/link-assistant/hive-mind/issues/4027' },
];

/** The box base images (`box`, `box-dind`, `box-essentials-dind`, ...) share link-foundation/box releases. */
const BOX_IMAGE = /^ghcr\.io\/link-foundation\/box(?:-[a-z]+)*$/;

/** Classify an `image:tag` reference wherever it is declared. Local, floating and non-version tags are not pins. */
export const imagePinRecord = reference => {
  const image = String(reference ?? '').replace(/@sha256:[0-9a-f]+$/i, '');
  const colon = image.lastIndexOf(':');
  if (colon < 0 || image.lastIndexOf('/') > colon) return null;
  const name = image.slice(0, colon),
    tag = image.slice(colon + 1);
  if (!/^v?\d+(?:\.\d+)*(?:-[0-9A-Za-z.-]+)?$/.test(tag)) return null;
  if (BOX_IMAGE.test(name)) return { kind: 'github', name: 'link-foundation/box', current: tag };
  // The pin names a Docker Hub image, not a rust-lang/rust tag: a toolchain
  // release is only adoptable once the official image publishes it, which can
  // lag the GitHub tag by hours (issue #2395: 1.99.0 was tagged before
  // `rust:1.99-*` existed, so the gate demanded a FROM line that cannot pull).
  if (name === 'rust') return { kind: 'docker', name: 'library/rust', imageSuffix: containerTagSuffix(tag), current: tag.match(/^\d+\.\d+/)?.[0] ?? tag, policy: 'minor' };
  return { kind: 'container', name, current: tag };
};

/** Unknown version arguments are errors, so adding a pin cannot evade CI. */
export const parseDockerDependencyPins = (rawSource, file) => {
  const source = blankCommentLines(rawSource);
  const records = parseNpmPackagePins(source, file);
  const args = new Map();
  const add = (record, match) => records.push(pinAt(source, file, match, record));
  for (const match of source.matchAll(/^[ \t]*ARG\s+(\w+)=([^\s#]+)/gim)) {
    args.set(match[1], { value: match[2], match });
    if (!match[1].endsWith('_VERSION')) continue; // Image refs are checked where FROM uses them.
    if (['latest', 'stable'].includes(match[2])) continue; // Floating refs follow the publisher automatically.
    add({ ...(ARG_SOURCES[match[1]] ?? { kind: 'unresolved', name: match[1], error: 'Map this version argument to its publisher' }), current: match[2] }, match);
  }
  for (const match of source.matchAll(/cargo\s+install\s+([\w-]+)[^\n]*?--version\s+["']?([^"'\s]+)/g)) {
    const current = match[2].replace(/\$\{(\w+)\}/g, (_, name) => args.get(name)?.value ?? `unresolved:${name}`);
    add({ kind: 'crate', name: match[1], current }, match);
  }
  for (const match of source.matchAll(/^[ \t]*FROM\s+(?:--platform=\S+\s+)?(\S+)/gim)) {
    // A version ARG used in a tag is checked above; an image ARG is resolved here.
    if (/\$\{?\w+_VERSION\b/.test(match[1])) continue;
    // Report an image ARG where it is edited, not where FROM expands it.
    let declaration = match;
    const record = imagePinRecord(
      match[1].replace(/\$\{(\w+)\}|\$(\w+)/g, (whole, braced, bare) => {
        const arg = args.get(braced ?? bare);
        if (!arg) return whole;
        declaration = arg.match;
        return arg.value;
      })
    );
    if (record) add(record, declaration);
  }
  return records;
};

const discoverDockerfiles = async (root, relative = '') => {
  const files = [];
  for (const entry of await fs.readdir(path.join(root, relative), { withFileTypes: true })) {
    // Experiments and tests pin historical versions on purpose.
    if (['.git', 'node_modules', 'reports', 'experiments', 'tests'].includes(entry.name)) continue;
    const target = path.join(relative, entry.name);
    if (entry.isDirectory()) files.push(...(await discoverDockerfiles(root, target)));
    else if (entry.name.startsWith('Dockerfile')) files.push(target);
  }
  return files;
};

/** Discover every dependency surface maintained by the freshness gate. */
export const collectDependencyRecords = async ({ root = process.cwd() } = {}) => {
  const records = [];
  const manifest = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  for (const section of ['dependencies', 'devDependencies']) {
    for (const [name, current] of Object.entries(manifest[section] ?? {})) {
      if (!parseVersion(current)) continue;
      const record = { kind: 'npm', name, current, policy: 'exact', location: `package.json#${section}` };
      // The shipped application loads the sanitizer under Node, so it must
      // support the minimum runtime declared by Hive Mind.
      if (name === '@link-foundation/sensitive-data-sanitizer') {
        record.minimumNode = minimumNodeVersion(manifest.engines?.node);
        if (!record.minimumNode) throw new Error(`Cannot determine the minimum supported Node version from ${manifest.engines?.node}`);
      }
      records.push(record);
    }
  }

  for (const [name, current] of Object.entries(USE_M_PACKAGE_VERSIONS)) {
    records.push({ kind: 'npm', name, current, policy: 'exact', location: 'src/lib/runtime/modules/use-with-retry.mjs#USE_M_PACKAGE_VERSIONS' });
  }

  const bootstrapSource = await fs.readFile(path.join(root, 'src', 'lib/runtime/modules/use-m-bootstrap.mjs'), 'utf8');
  for (const match of bootstrapSource.matchAll(/(?:unpkg\.com|cdn\.jsdelivr\.net\/npm)\/use-m@(\d+\.\d+\.\d+)\/use\.js/g)) {
    records.push({ kind: 'npm', name: 'use-m', current: match[1], policy: 'exact', location: `src/lib/runtime/modules/use-m-bootstrap.mjs:${lineNumberAt(bootstrapSource, match.index)}` });
  }

  for (const { file, name, exception } of NATIVE_CLI_PINS) {
    const source = await readIfPresent(path.join(root, file));
    if (source === null) continue;
    const { version } = JSON.parse(source);
    records.push({ kind: 'npm', name, current: version, policy: 'exact', location: `${file}#version`, exception });
  }

  for (const relative of await discoverMaintainedScripts(root)) {
    const source = blankCommentLines(await fs.readFile(path.join(root, relative), 'utf8'), JS_COMMENT_LINE);
    records.push(...parseUseMLiteralPins(source, relative), ...parseSourceImagePins(source, relative));
  }

  for (const relative of await discoverDockerfiles(root)) {
    const source = await readIfPresent(path.join(root, relative));
    if (!source) continue;
    records.push(...parseDockerDependencyPins(source, relative));
  }

  // Example workflows are copied into other repositories as they are, so they are held to the same pins.
  const workflowFiles = [...(await walkYamlFiles(path.join(root, '.github'))), ...(await walkYamlFiles(path.join(root, 'examples')).catch(() => []))];
  for (const target of workflowFiles) {
    const relative = path.relative(root, target);
    const source = blankCommentLines(await fs.readFile(target, 'utf8'));
    records.push(...parseGitHubActionPins(source, relative));
    for (const match of source.matchAll(/ACT_VERSION:\s*v?(\d+\.\d+\.\d+)/g)) records.push({ kind: 'github', name: 'nektos/act', current: match[1], policy: 'exact', location: `${relative}:${lineNumberAt(source, match.index)}`, exception: pinException(source, match.index) });
    for (const match of source.matchAll(/\bversion:\s*v(\d+\.\d+\.\d+)/g)) {
      const preceding = source.slice(Math.max(0, match.index - 250), match.index);
      if (preceding.includes('azure/setup-helm@')) {
        records.push({ kind: 'github', name: 'helm/helm', current: match[1], policy: 'exact', location: `${relative}:${lineNumberAt(source, match.index)}` });
      }
    }
  }

  const seen = new Set();
  return records.filter(record => {
    const key = `${record.kind}|${record.name}|${record.current}|${record.policy}|${record.location}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

/**
 * Lockfile packages that `npm update --package-lock-only` would change. A
 * transitive package cannot always be at its registry latest, because a
 * parent's range may exclude it, but it can always be at the newest version its
 * dependents allow: anything older is a lockfile nobody refreshed. Versions are
 * compared per package name rather than per path, so a different hoisting by
 * another npm release is not reported as staleness.
 */
export const lockfileLagRecords = (before, after) => {
  const versionsByName = lock => {
    const versions = new Map();
    for (const [key, entry] of Object.entries(lock?.packages ?? {})) {
      const name = key.split('node_modules/').at(-1);
      if (!key.includes('node_modules/') || !entry?.version || entry.link) continue;
      if (!versions.has(name)) versions.set(name, new Set());
      versions.get(name).add(entry.version);
    }
    return versions;
  };
  const listed = versions => (versions?.size ? [...versions].sort().join(', ') : 'absent');
  const previous = versionsByName(before),
    refreshed = versionsByName(after);
  const records = [];
  for (const name of new Set([...previous.keys(), ...refreshed.keys()])) {
    const current = listed(previous.get(name)),
      latest = listed(refreshed.get(name));
    if (current !== latest) records.push({ kind: 'lockfile', name, current, latest, policy: 'npm update', location: `package-lock.json#${name}` });
  }
  return records.sort((a, b) => a.name.localeCompare(b.name));
};

const fetchJson = async (url, { fetchImpl = globalThis.fetch, token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN } = {}) => {
  const isGitHub = url.startsWith('https://api.github.com/');
  const headers = { accept: isGitHub ? 'application/vnd.github+json' : 'application/json', 'user-agent': 'hive-mind-dependency-freshness' };
  if (isGitHub && token) headers.authorization = `Bearer ${token}`;
  try {
    const { response, data } = await fetchJsonWithRetry(url, { headers }, { fetchImpl });
    if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
    return data;
  } catch (error) {
    throw new Error(`${url}: ${error.message}`, { cause: error });
  }
};

export const resolveNpmLatest = async (name, { minimumNode } = {}, options = {}) => {
  const url = `https://registry.npmjs.org/${encodeURIComponent(name)}`;
  const metadata = await fetchJson(`${url}/latest`, options);
  if (!parseVersion(metadata?.version)) throw new Error(`npm returned no semantic latest version for ${name}`);
  if (!minimumNode) return metadata.version;

  const supportsNode = release => {
    const range = release.engines?.node;
    if (range === undefined) return true;
    // The release must run on the oldest Node we support (issue #4221).
    const supported = satisfiesNodeRange(minimumNode, range);
    if (supported === null) throw new Error(`Cannot check ${name}@${release.version} Node range ${range} against ${minimumNode}`);
    return supported;
  };
  if (supportsNode(metadata)) return metadata.version;

  const history = await fetchJson(url, options);
  const versions = Object.keys(history.versions ?? {})
    .filter(version => /^\d+\.\d+\.\d+$/.test(version))
    .map(parseVersion)
    .sort((left, right) => compareParsedVersions(right, left));
  const compatible = versions.find(version => supportsNode(history.versions[version.raw]));
  if (!compatible) throw new Error(`npm returned no stable release of ${name} supporting Node ${minimumNode}`);
  return compatible.raw;
};

export const resolveGitHubLatest = async (repository, record = {}, options = {}) => {
  const tags = await fetchJson(`https://api.github.com/repos/${repository}/tags?per_page=100`, options);
  const prefix = record.tagPrefix ? record.tagPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : 'v?';
  const tagPattern = new RegExp(`^${prefix}(\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?)$`);
  const semanticTags = tags
    .map(tag => ({ tag: tag.name, parsed: tagPattern.test(tag.name) ? parseVersion(tag.name) : null }))
    .filter(candidate => candidate.parsed && (record.includePrerelease || !candidate.parsed.prerelease) && (record.versionMajor === undefined || candidate.parsed.major === record.versionMajor))
    .sort((left, right) => compareParsedVersions(right.parsed, left.parsed));
  if (semanticTags.length === 0) throw new Error(`GitHub returned no semantic tags for ${repository}`);
  return semanticTags[0].tag;
};

export const resolveCrateLatest = async (name, options = {}) => {
  const metadata = await fetchJson(`https://crates.io/api/v1/crates/${encodeURIComponent(name)}`, options);
  if (name !== 'formal-ai') return metadata.crate.max_stable_version;

  // A release can publish its crate and then fail before publishing the
  // cold-start sidecar (formal-ai#1203). Keep the last usable shared pin.
  const allowedTags = new Set(metadata.versions.filter(({ num, yanked }) => !yanked && /^\d+\.\d+\.\d+$/.test(num)).map(({ num }) => num));
  return resolveContainerLatest('ghcr.io/link-assistant/formal-ai', { current: metadata.crate.max_stable_version }, { ...options, allowedTags });
};

/** NVM needs published checksums; a GitHub tag or index entry can precede them. */
export const resolveNodeLatest = async (_name, _record = {}, options = {}) => {
  const releases = await fetchJson('https://nodejs.org/dist/index.json', options);
  const candidates = releases
    .filter(release => /^v\d+\.\d+\.\d+$/.test(release?.version ?? ''))
    .sort((left, right) => compareParsedVersions(parseVersion(right.version), parseVersion(left.version)))
    .slice(0, 10);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  for (const { version } of candidates) {
    const { response, text } = await fetchWithRetry(`https://nodejs.org/dist/${version}/SHASUMS256.txt`, {}, { fetchImpl, read: async response => ({ response, text: response.ok ? await response.text() : null }) });
    if (response.status === 404) continue; // Release publication is not complete.
    if (!response.ok) throw new Error(`Node checksum manifest returned ${response.status}`);
    const files = new Set(
      text
        .split('\n')
        .map(line => line.match(/^[a-f0-9]{64}\s+(.+)$/)?.[1])
        .filter(Boolean)
    );
    if (['x64', 'arm64'].every(arch => files.has(`node-${version}-linux-${arch}.tar.xz`))) return version;
  }
  throw new Error('Node distribution returned no installable stable release in its newest 10 candidates');
};

/** Newest stable `X.Y.Z` tag of a Docker Hub repository such as `library/rust`. */
export const resolveDockerHubLatest = async (repository, { imageSuffix } = {}, options = {}) => {
  const page = await fetchJson(`https://hub.docker.com/v2/repositories/${repository}/tags?page_size=100&ordering=last_updated`, options);
  const semanticTags = (page?.results ?? [])
    .map(tag => ({ tag: tag?.name, parsed: /^\d+\.\d+\.\d+$/.test(tag?.name ?? '') ? parseVersion(tag.name) : null }))
    .filter(candidate => candidate.parsed)
    .sort((left, right) => compareParsedVersions(right.parsed, left.parsed));
  if (semanticTags.length === 0) throw new Error(`Docker Hub returned no semantic tags for ${repository}`);
  if (imageSuffix === undefined) return semanticTags[0].tag;
  // Docker Hub can publish the release and the specific builder in stages.
  // Require both Linux architectures on the actual minor tag used by FROM.
  // An incomplete registry response cannot certify an older pin as current.
  for (const { tag } of semanticTags) {
    const variant = tag.slice(0, tag.lastIndexOf('.')) + imageSuffix;
    const candidate = page.results.find(row => row.name === variant);
    if (!Array.isArray(candidate?.images) || !candidate.images.length) throw new Error('Missing platform evidence for ' + repository + ':' + variant);
    const platforms = candidate.images.filter(image => image?.os === 'linux');
    if (platforms.some(image => !image.architecture || !image.status || !/^sha256:[a-f0-9]{64}$/.test(image.digest))) throw new Error('Invalid platform evidence for ' + repository + ':' + variant);
    const available = new Set(platforms.filter(image => image.status === 'active').map(image => image.architecture));
    if (!available.size) throw new Error('Invalid platform evidence for ' + repository + ':' + variant);
    if (available.has('amd64') && available.has('arm64')) return tag;
  }
  throw new Error('No supported Linux builder for ' + repository + imageSuffix);
};

const containerTagSuffix = current => String(current ?? '').replace(/^v?\d+(?:\.\d+){0,2}/, '');

/**
 * Docker Registry v2 supports Docker Hub and registries advertising Bearer auth.
 * Registries page their tag lists (GHCR returns a few dozen per page), so every
 * `Link: rel="next"` page is read: stopping at the first page made the router
 * image resolve to 0.82.0 while 1.24.1 was published. A candidate must have as
 * many version components as the pin, so a date tag such as `20260621` is not
 * read as major version twenty million.
 */
export const resolveContainerLatest = async (name, record = {}, { fetchImpl = globalThis.fetch, maxPages = 50, allowedTags } = {}) => {
  const parts = name.split('/');
  const custom = parts[0].includes('.') || parts[0].includes(':');
  const registry = custom ? parts.shift() : 'registry-1.docker.io';
  const repository = !custom && parts.length === 1 ? `library/${parts[0]}` : parts.join('/');
  let authorization = null;
  const fetchPage = async url => {
    let { response, data } = await fetchJsonWithRetry(url, authorization ? { headers: { authorization } } : undefined, { fetchImpl });
    if (response.status === 401 && !authorization) {
      const auth = response.headers.get('www-authenticate') ?? '';
      const realm = auth.match(/realm="([^"]+)"/)?.[1];
      if (!realm?.startsWith('https://')) throw new Error('Registry has no HTTPS Bearer authentication realm');
      const tokenUrl = new URL(realm);
      for (const key of ['service', 'scope']) {
        const value = auth.match(new RegExp(`${key}="([^"]+)"`))?.[1];
        if (value) tokenUrl.searchParams.set(key, value);
      }
      const credentials = await fetchJson(tokenUrl.toString(), { fetchImpl });
      authorization = `Bearer ${credentials.token ?? credentials.access_token}`;
      ({ response, data } = await fetchJsonWithRetry(url, { headers: { authorization } }, { fetchImpl }));
    }
    if (!response.ok) throw new Error(`Registry returned ${response.status}`);
    return { response, data };
  };
  const tags = [];
  let url = `https://${registry}/v2/${repository}/tags/list?n=1000`;
  for (let page = 0; url; page++) {
    if (page === maxPages) throw new Error(`Registry tag list for ${name} exceeds ${maxPages} pages`);
    const { response, data } = await fetchPage(url);
    tags.push(...(data.tags ?? []));
    const next = response.headers?.get?.('link')?.match(/<([^>]+)>\s*;\s*rel="?next"?/)?.[1];
    url = next ? new URL(next, `https://${registry}`).toString() : null;
  }
  const suffix = containerTagSuffix(record.current).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const components =
    String(record.current ?? '')
      .match(/^v?(\d+(?:\.\d+){0,2})/)?.[1]
      .split('.').length ?? 3;
  const tagPattern = new RegExp(`^v?(\\d+${'(?:\\.\\d+)'.repeat(components - 1)})${suffix}$`);
  const candidates = tags
    .filter(tag => !allowedTags || allowedTags.has(tag))
    .map(tag => ({ tag, version: parseVersion(tag.match(tagPattern)?.[1]) }))
    .filter(candidate => candidate.version)
    .sort((a, b) => compareParsedVersions(b.version, a.version));
  if (!candidates.length) throw new Error(`No stable container tags found for ${name}${allowedTags ? ' matching a published crate version' : ''}`);
  return candidates[0].tag;
};

export const resolveOpenIssue = async (url, options = {}) => {
  const match = url.match(/^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/(\d+)$/);
  if (!match) throw new Error('Exceptions must link a GitHub issue on the declaration line');
  const issue = await fetchJson(`https://api.github.com/repos/${match[1]}/issues/${match[2]}`, options);
  return issue.state === 'open' && !issue.pull_request;
};

/**
 * Issues that a pull request body closes on merge, as canonical issue URLs.
 * An exception that links one of them stops being valid the moment the pull
 * request merges: PR #3786 closed #3785, the 12 pins linked to it turned into
 * errors, and every later pull request failed (issue #4025).
 */
export const issuesClosedBy = (body, repository) => {
  const closed = new Set();
  if (!body || !repository) return closed;
  const pattern = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+(?:https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/issues\/|([\w.-]+\/[\w.-]+)?#)(\d+)\b/gi;
  for (const match of body.matchAll(pattern)) closed.add(`https://github.com/${(match[1] ?? match[2] ?? repository).toLowerCase()}/issues/${match[3]}`);
  return closed;
};

const canonicalIssueUrl = url => url.replace(/^(https:\/\/github\.com\/[\w.-]+\/[\w.-]+)/, owner => owner.toLowerCase());

/** Registry errors and unrecognized pins fail closed; only verified open issues waive pins. */
export const checkDependencyRecords = async (records, { resolveNpmLatest: npmResolver = resolveNpmLatest, resolveGitHubLatest: githubResolver = resolveGitHubLatest, resolveCrateLatest: crateResolver = resolveCrateLatest, resolveNodeLatest: nodeResolver = resolveNodeLatest, resolveDockerHubLatest: dockerResolver = resolveDockerHubLatest, resolveContainerLatest: containerResolver = resolveContainerLatest, resolveOpenIssue: issueResolver = resolveOpenIssue, closingIssues = new Set() } = {}) => {
  const latestByDependency = new Map(),
    current = [],
    stale = [],
    errors = [],
    exceptions = [];
  const resolvers = { npm: npmResolver, github: githubResolver, crate: crateResolver, node: nodeResolver, docker: dockerResolver, container: containerResolver };
  await Promise.all(
    records.map(async record => {
      try {
        if (record.exception) {
          if (closingIssues.has(canonicalIssueUrl(record.exception))) throw new Error(`Exception issue closes when this pull request merges: ${record.exception}. Link a separate open tracking issue.`);
          if (!(await issueResolver(record.exception))) throw new Error(`Exception issue is closed or invalid: ${record.exception}`);
        }
        if (!resolvers[record.kind]) {
          if (record.exception) {
            exceptions.push(record);
            return;
          }
          throw new Error(record.error ?? `Unknown dependency kind ${record.kind}`);
        }
        const key = `${record.kind}:${record.name}:${record.tagPrefix ?? ''}:${record.versionMajor ?? ''}:${record.minimumNode ?? ''}:${record.kind === 'container' ? containerTagSuffix(record.current) : (record.imageSuffix ?? '')}`;
        if (!latestByDependency.has(key)) latestByDependency.set(key, resolvers[record.kind](record.name, record));
        const latest = await latestByDependency.get(key);
        const assessment = assessVersionPin({ current: record.current, latest, policy: record.policy });
        const result = { ...record, latest, reason: assessment.reason };
        (assessment.current ? current : record.exception ? exceptions : stale).push(result);
      } catch (error) {
        errors.push({ ...record, error: error?.message ?? String(error) });
      }
    })
  );
  const byLocation = (a, b) => a.location.localeCompare(b.location) || a.name.localeCompare(b.name);
  for (const results of [current, stale, errors, exceptions]) results.sort(byLocation);
  return { records, current, stale, errors, exceptions };
};

/**
 * Pull requests must converge on the newest releases before they merge (issue
 * #2264). After the merge, a release published in the meantime is a reason
 * for a new pull request, not for skipping main's tests and release (issue
 * #2625), so every other event only warns. Local runs stay strict.
 */
export const freshnessEnforcement = eventName => (!eventName || eventName === 'pull_request' || eventName === 'merge_group' ? 'fail' : 'warn');

/** Render the outcome for the given enforcement mode without printing it. */
export const formatFreshnessReport = ({ stale, errors, mode }) => {
  const staleText = record => `${record.location}: ${record.name} ${record.current} -> ${record.latest} (${record.policy})`;
  const errorText = record => `${record.location}: ${record.name}: ${record.error}`;
  if (stale.length === 0 && errors.length === 0) return { exitCode: 0, lines: ['All tracked dependency declarations are current.'], summary: '' };
  const heading = `${stale.length} stale, ${errors.length} unresolved`;
  const summary = [`### Dependency freshness: ${heading}`, '', ...stale.map(record => `- Stale: \`${staleText(record)}\``), ...errors.map(record => `- Unresolved: \`${errorText(record)}\``), ''].join('\n');
  if (mode === 'warn') {
    return {
      exitCode: 0,
      lines: [...stale.map(record => `::warning title=Stale dependency::${staleText(record)}`), ...errors.map(record => `::warning title=Unresolved dependency::${errorText(record)}`), `Dependency freshness: ${heading}; only pull requests are blocked, so open one to update.`],
      summary,
    };
  }
  return { exitCode: 1, lines: [...stale.map(record => `STALE ${staleText(record)}`), ...errors.map(record => `ERROR ${errorText(record)}`), `Dependency freshness failed: ${heading}.`], summary };
};
