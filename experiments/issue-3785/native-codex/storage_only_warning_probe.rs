//! Compile the exact storage-only adapter with its uncoordinated callers.
//! The workflow copies this next to the generated module before running rustc.
mod canonical_auth;

fn main() -> std::io::Result<()> {
    let Some(shared) = canonical_auth::CanonicalAuth::configured()? else {
        return Ok(());
    };
    if shared.conflicts_with(std::path::Path::new(".codex")) {
        return Ok(());
    }
    shared.read()?;
    shared.write(b"{}")?;
    shared.delete()?;
    Ok(())
}
