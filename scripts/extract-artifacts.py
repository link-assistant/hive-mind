#!/usr/bin/env python3
"""Extract raw ZIPs saved by actions/download-artifact with skip-decompress.

Issue #4221: v8's own extractor (unzip-stream -> binary) calls the deprecated
Buffer() constructor and prints DEP0005 on every download. The download action
still verifies each ZIP against the artifact digest; this script only extracts.
It validates every member before writing anything, rejects absolute paths,
`..`, backslashes, symlinks and special files, and refuses to overwrite a file,
so merged artifacts cannot silently shadow each other.

The layout follows v8: a single matched artifact is saved directly in the raw
directory and extracts into the destination; several are saved one directory
per artifact and extract into destination/<artifact> unless --merge-multiple.
Ported from link-foundation/rust-ai-driven-development-pipeline-template.
"""
import argparse
from contextlib import ExitStack
from itertools import groupby
from pathlib import Path, PurePosixPath, PureWindowsPath
import shutil
import stat
import sys
import zipfile


def safe_destination(root, name):
    path = PurePosixPath(name)
    if (not name or '\\' in name or '\x00' in name or path.is_absolute()
            or PureWindowsPath(name).drive or '..' in path.parts):
        raise ValueError(f'Unsafe artifact member: {name!r}')
    destination = root.joinpath(*path.parts)
    # Reject existing symlinks even when they happen to point inside the root.
    for parent in (destination, *destination.parents):
        if parent.is_symlink():
            raise ValueError(f'Artifact destination contains a symlink: {parent}')
    if not destination.resolve().is_relative_to(root.resolve()):
        raise ValueError(f'Artifact member escapes destination: {name!r}')
    return destination


def extract_artifacts(raw, destination, merge_multiple=False):
    raw, destination = Path(raw), Path(destination).absolute()
    downloads = sorted(raw.iterdir())
    if not downloads:
        raise ValueError('No downloaded artifacts')
    plans = []
    seen = set()
    directories = set()
    for download in downloads:
        if download.is_symlink():
            raise ValueError(f'Unexpected download symlink: {download}')
        archives = sorted(download.iterdir()) if download.is_dir() else [download]
        if len(archives) != 1 or not archives[0].is_file() or archives[0].is_symlink():
            raise ValueError(f'Expected one raw ZIP per artifact: {download}')
        output = destination / download.name if download.is_dir() and not merge_multiple else destination
        with zipfile.ZipFile(archives[0]) as archive:
            if not any(not member.is_dir() for member in archive.infolist()):
                raise ValueError(f'Artifact contains no files: {download}')
            for member in archive.infolist():
                kind = stat.S_IFMT(member.external_attr >> 16)
                if kind not in (0, stat.S_IFREG, stat.S_IFDIR):
                    raise ValueError(f'Unsupported artifact member type: {member.filename}')
                target = safe_destination(output, member.filename)
                key = str(target).casefold()
                parents = {str(parent).casefold() for parent in target.parents}
                if key in seen or seen.intersection(parents):
                    raise ValueError(f'Duplicate artifact destination: {target}')
                directories.update(parents)
                if member.is_dir():
                    directories.add(key)
                else:
                    if key in directories or target.exists():
                        raise ValueError(f'Duplicate artifact destination: {target}')
                    seen.add(key)
                plans.append((archives[0], member, target))
    # Roll back files we created on a late CRC, disk or close failure.
    # Exclusive creation protects earlier downloads and unrelated files.
    with ExitStack() as rollback:
        for path, entries in groupby(plans, key=lambda plan: plan[0]):
            with zipfile.ZipFile(path) as archive:
                for _, member, target in entries:
                    if member.is_dir():
                        target.mkdir(parents=True, exist_ok=True)
                        continue
                    target.parent.mkdir(parents=True, exist_ok=True)
                    with archive.open(member) as source, target.open('xb') as sink:
                        rollback.callback(target.unlink, missing_ok=True)
                        shutil.copyfileobj(source, sink, length=1024 * 1024)
        rollback.pop_all()
    return len(seen)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('raw', type=Path)
    parser.add_argument('destination', type=Path)
    parser.add_argument('--merge-multiple', action='store_true')
    args = parser.parse_args()
    try:
        count = extract_artifacts(args.raw, args.destination, args.merge_multiple)
    except (ValueError, zipfile.BadZipFile) as error:
        print(f'::error::{error}', file=sys.stderr)
        sys.exit(1)
    print(f'Extracted {count} file(s) into {args.destination}')
