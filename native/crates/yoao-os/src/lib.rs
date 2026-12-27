pub mod env;
pub mod fs;
pub mod lock;
pub mod process;
pub mod safe_root;
#[cfg(windows)]
pub mod windows_appcontainer;
#[cfg(windows)]
pub mod windows_role;

use std::path::PathBuf;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum OsError {
    #[error("lock busy: {0}")]
    LockBusy(PathBuf),

    #[error("permission or ownership violation on {path}: {detail}")]
    PermissionViolation { path: PathBuf, detail: String },

    #[error("invalid path {path}: {detail}")]
    InvalidPath { path: PathBuf, detail: String },

    #[error("process identity unverifiable: {0}")]
    IdentityUnverifiable(String),

    #[error("i/o error: {0}")]
    Io(#[from] std::io::Error),
}
