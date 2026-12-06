#!/usr/bin/env python3
"""Scope native Codex test and debug code to the builds that use it."""
from pathlib import Path
import sys

root = Path(sys.argv[1]).resolve(strict=True) / 'codex-rs'


def replace(source, old, new):
    if source.count(old) != 1:
        raise SystemExit(f'Refusing changed native release warning context: {old[:80]!r}')
    return source.replace(old, new, 1)


manager = root / 'login/src/auth/manager.rs'
# The coordination patch leaves the storage wrapper for upstream unit tests.
# Normal refresh already holds the transaction guard and calls the inner helper.
manager_source = replace(
    manager.read_text(),
    'pub(super) fn persist_tokens(',
    '#[cfg(test)]\npub(super) fn persist_tokens(',
)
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
cloud = root / 'cloud-tasks/src/lib.rs'
cloud_source = cloud.read_text()
for name in ('HttpClientFactory', 'OutboundProxyPolicy'):
    line = f'use codex_http_client::{name};'
    cloud_source = replace(cloud_source, line, f'#[cfg(debug_assertions)]\n{line}')

manager.write_text(manager_source)
server.write_text(server_source)
cloud.write_text(cloud_source)
print('Scoped native Codex test and debug code to the builds that use it.')
