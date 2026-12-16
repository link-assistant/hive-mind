#!/usr/bin/env python3
"""Compile the affected pinned source fragments without building all of Codex."""
from pathlib import Path
import re
import subprocess
import sys
import tempfile

root = Path(sys.argv[1]) / 'codex-rs'


def fragment(name, pattern):
    matches = re.findall(pattern, (root / name).read_text(), re.MULTILINE | re.DOTALL)
    if len(matches) != 1:
        raise ValueError(f'Native source fragment changed in {name}')
    return matches[0]


server = fragment('app-server/src/lib.rs', r'^fn loader_overrides_with_test_user_config_file\(.*?^\}')
fixture = r'''
use std::io::Result as IoResult;
#[cfg(debug_assertions)]
use std::io::ErrorKind;
use std::path::PathBuf;
struct LoaderOverrides { user_config_path: Option<PathBuf> }
#[cfg(debug_assertions)]
struct AbsolutePathBuf;
#[cfg(debug_assertions)]
impl AbsolutePathBuf {
    fn from_absolute_path(path: PathBuf) -> IoResult<PathBuf> {
        if path.is_absolute() { Ok(path) } else { Err(ErrorKind::InvalidInput.into()) }
    }
}
#[cfg(debug_assertions)]
macro_rules! warn { ($($tokens:tt)*) => {} }
fn main() {
    let path = PathBuf::from("/debug-config.toml");
    let result = loader_overrides_with_test_user_config_file(LoaderOverrides { user_config_path: None }, Some(path.clone())).unwrap();
    assert_eq!(result.user_config_path, cfg!(debug_assertions).then_some(path));
}
#[test]
fn configured_behavior() { main(); }
'''
with tempfile.TemporaryDirectory() as work:
    rust = Path(work) / 'probe.rs'
    rust.write_text(f'{fixture}\n{server}')
    binary = Path(work) / 'probe'
    for profile, flags in (
        ('release', ['-C', 'debug-assertions=no']),
        ('debug', ['-C', 'debug-assertions=yes']),
        ('test', ['--test', '-C', 'debug-assertions=yes']),
    ):
        print(f'Checking native {profile} fragments', flush=True)
        subprocess.run(['rustc', '+1.99.1', '--edition=2024', '-Dunused_mut', '-Dunused_imports',
                        '-Ddead_code', *flags, str(rust), '-o', str(binary)], check=True)
        subprocess.run([str(binary)], check=True)
