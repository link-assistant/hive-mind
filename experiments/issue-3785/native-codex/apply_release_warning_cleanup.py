#!/usr/bin/env python3
"""Scope upstream Codex debug code to the builds that use it."""
from pathlib import Path
import sys

def replace(source, old, new):
    if source.count(old) != 1:
        raise SystemExit(f'Refusing changed native release warning context: {old[:80]!r}')
    return source.replace(old, new, 1)


def cleanup_app_server(root):
    server = root / 'app-server/src/lib.rs'
    server_source = replace(
        server.read_text(),
        'fn loader_overrides_with_test_user_config_file(\n    mut loader_overrides: LoaderOverrides,',
        'fn loader_overrides_with_test_user_config_file(\n    loader_overrides: LoaderOverrides,',
    )
    server_source = replace(
        server_source,
        '        loader_overrides.user_config_path = Some(path);\n    }',
        '        let mut loader_overrides = loader_overrides;\n'
        '        loader_overrides.user_config_path = Some(path);\n'
        '        return Ok(loader_overrides);\n    }',
    )
    server.write_text(server_source)


if __name__ == '__main__':
    root = Path(sys.argv[1]).resolve(strict=True) / 'codex-rs'
    cloud = root / 'cloud-tasks/src/lib.rs'
    cloud_source = cloud.read_text()
    for name in ('HttpClientFactory', 'OutboundProxyPolicy'):
        line = f'use codex_http_client::{name};'
        cloud_source = replace(cloud_source, line, f'#[cfg(debug_assertions)]\n{line}')

    cleanup_app_server(root)
    cloud.write_text(cloud_source)
    print('Scoped upstream Codex debug code to the builds that use it.')
