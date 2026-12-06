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
cloud_imports = '\n'.join(
    fragment('cloud-tasks/src/lib.rs', rf'^(?:#\[cfg\(debug_assertions\)\]\n)?use codex_http_client::{name};$')
    for name in ('HttpClientFactory', 'OutboundProxyPolicy')
)
mock_setup = fragment('cloud-tasks/src/lib.rs', r'^    #\[cfg\(debug_assertions\)\]\n    if use_mock \{\n(        let http_client_factory = [^\n]+;)')
manager = fragment('login/src/auth/manager.rs', r'^(?:#\[cfg\(test\)\]\n)?pub\(super\) fn persist_tokens\(.*?^\}')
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
pub mod codex_http_client {
    pub struct HttpClientFactory;
    pub enum OutboundProxyPolicy { ReqwestDefault }
    impl HttpClientFactory { pub fn new(_: OutboundProxyPolicy) -> Self { Self } }
}
fn mock_backend() {
    #[cfg(debug_assertions)]
    {
        CLOUD_SETUP
        let _ = http_client_factory;
    }
}
pub mod manager {
    use std::sync::Arc;
    pub trait AuthStorageBackend {}
    impl AuthStorageBackend for () {}
    pub struct TokenData;
    pub struct AccountOAuthProvenance;
    pub struct AuthDotJson;
    pub mod canonical_transaction {
        pub struct Transaction;
        impl Transaction {
            pub fn acquire() -> std::io::Result<Self> { Ok(Self) }
            pub fn assert_current(&self) -> std::io::Result<()> { Ok(()) }
        }
    }
    MANAGER
    fn persist_tokens_unlocked(
        _: &Arc<dyn AuthStorageBackend>, _: &TokenData, _: Option<AccountOAuthProvenance>,
        _: Option<String>, _: Option<String>, _: Option<String>,
    ) -> IoResult<AuthDotJson> { Ok(AuthDotJson) }
    use std::io::Result as IoResult;
    pub fn refresh() {
        let backend: Arc<dyn AuthStorageBackend> = Arc::new(());
        persist_tokens_unlocked(&backend, &TokenData, None, None, None, None).unwrap();
    }
    #[test]
    fn test_entry_point() {
        let backend: Arc<dyn AuthStorageBackend> = Arc::new(());
        assert!(persist_tokens(&backend, &TokenData, None, None, None, None).is_ok());
    }
}
fn main() {
    let path = PathBuf::from("/debug-config.toml");
    let result = loader_overrides_with_test_user_config_file(LoaderOverrides { user_config_path: None }, Some(path.clone())).unwrap();
    assert_eq!(result.user_config_path, cfg!(debug_assertions).then_some(path));
    mock_backend();
    manager::refresh();
}
#[test]
fn configured_behavior() { main(); }
'''
fixture = fixture.replace('MANAGER', manager).replace('CLOUD_SETUP', mock_setup)
with tempfile.TemporaryDirectory() as work:
    rust = Path(work) / 'probe.rs'
    rust.write_text(f'{fixture}\n{server}\n{cloud_imports}')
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
