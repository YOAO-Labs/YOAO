use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use crate::OsError;

#[cfg(windows)]
mod windows;
#[cfg(windows)]
pub use windows::{check_role_dir, open_private_file, open_regular_file, stage_role_input};

/// Ensure a private directory exists (0700 on Unix, owner-only DACL on Windows).
/// Rejects symlinks / reparse points at the target path.
pub fn ensure_private_dir(path: &Path) -> Result<(), OsError> {
    if let Ok(meta) = fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() {
            return Err(OsError::PermissionViolation {
                path: path.to_path_buf(),
                detail: "private directory must not be a symlink".to_string(),
            });
        }
        if !meta.is_dir() {
            return Err(OsError::PermissionViolation {
                path: path.to_path_buf(),
                detail: "target exists and is not a directory".to_string(),
            });
        }
    } else {
        fs::create_dir_all(path)?;
    }

    enforce_private_dir_permissions(path)?;
    check_private_path(path, true)?;
    Ok(())
}

/// Verify that `path` is a non-symlink file or directory owned by the current user
/// with private permissions (no group/other access on Unix).
pub fn check_private_path(path: &Path, expect_dir: bool) -> Result<(), OsError> {
    let meta = fs::symlink_metadata(path).map_err(OsError::Io)?;
    if meta.file_type().is_symlink() {
        return Err(OsError::PermissionViolation {
            path: path.to_path_buf(),
            detail: "path must not be a symlink".to_string(),
        });
    }
    if expect_dir && !meta.is_dir() {
        return Err(OsError::PermissionViolation {
            path: path.to_path_buf(),
            detail: "expected a directory".to_string(),
        });
    }
    if !expect_dir && !meta.is_file() {
        return Err(OsError::PermissionViolation {
            path: path.to_path_buf(),
            detail: "expected a regular file".to_string(),
        });
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let euid = unsafe { libc::geteuid() };
        if meta.uid() != euid {
            return Err(OsError::PermissionViolation {
                path: path.to_path_buf(),
                detail: format!("owner uid {} does not match current euid {}", meta.uid(), euid),
            });
        }
        let mode = meta.mode() & 0o777;
        if (mode & 0o077) != 0 {
            return Err(OsError::PermissionViolation {
                path: path.to_path_buf(),
                detail: format!("permissions {:04o} expose group/other access", mode),
            });
        }
    }

    #[cfg(windows)]
    windows::check_private(path)?;

    Ok(())
}

#[cfg(unix)]
fn enforce_private_dir_permissions(path: &Path) -> Result<(), OsError> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    Ok(())
}

#[cfg(windows)]
fn enforce_private_dir_permissions(path: &Path) -> Result<(), OsError> {
    let dir = windows::open_security(path, true)?;
    windows::protect(&dir, true)?;
    Ok(())
}

/// Atomically write bytes to `path` via a sibling temporary file, fsyncing both
/// the file and its parent directory (on Unix). On any failure, the temporary
/// file is removed and any existing destination file remains intact.
pub fn atomic_write_bytes(path: &Path, data: &[u8], private: bool) -> Result<(), OsError> {
    write_atomic(path, data, private, true)
}

/// Publish the first complete credential without replacing a concurrent winner.
pub fn atomic_create_private(path: &Path, data: &[u8]) -> Result<(), OsError> {
    write_atomic(path, data, true, false)
}

fn write_atomic(path: &Path, data: &[u8], private: bool, replace: bool) -> Result<(), OsError> {
    let parent = path.parent().ok_or_else(|| OsError::InvalidPath {
        path: path.to_path_buf(),
        detail: "target path has no parent directory".to_string(),
    })?;
    if !parent.as_os_str().is_empty() && !parent.exists() {
        fs::create_dir_all(parent)?;
    }

    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("file");
    let tmp_name = format!(
        ".{}.{}.{}.tmp",
        file_name,
        std::process::id(),
        uuid::Uuid::new_v4().simple()
    );
    let tmp_path: PathBuf = parent.join(tmp_name);

    let write_result = (|| -> Result<(), OsError> {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(if private { 0o600 } else { 0o644 });
            opts.custom_flags(libc::O_CLOEXEC);
        }
        #[cfg(windows)]
        if private {
            use std::os::windows::fs::OpenOptionsExt;
            use windows_sys::Win32::Foundation::GENERIC_WRITE;
            use windows_sys::Win32::Storage::FileSystem::{WRITE_DAC, WRITE_OWNER};
            opts.share_mode(0)
                .access_mode(GENERIC_WRITE | WRITE_DAC | WRITE_OWNER);
        }
        let mut tmp_file = opts.open(&tmp_path)?;
        #[cfg(windows)]
        if private {
            windows::protect(&tmp_file, false)?;
        }
        tmp_file.write_all(data)?;
        tmp_file.sync_all()?;
        drop(tmp_file);

        publish_file(&tmp_path, path, replace)?;
        fsync_parent_dir(parent)?;
        Ok(())
    })();

    if write_result.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    write_result
}

#[cfg(unix)]
fn publish_file(src: &Path, dst: &Path, replace: bool) -> Result<(), OsError> {
    if replace {
        fs::rename(src, dst)?;
    } else {
        fs::hard_link(src, dst)?;
        fs::remove_file(src)?;
    }
    Ok(())
}

#[cfg(windows)]
pub fn publish_staged(src: &Path, dst: &Path, seal_blob: bool) -> Result<(), OsError> {
    if seal_blob {
        windows::seal_blob(src)?;
    }
    publish_file(src, dst, true)
}

#[cfg(windows)]
fn publish_file(src: &Path, dst: &Path, replace: bool) -> Result<(), OsError> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        MoveFileExW, MOVEFILE_REPLACE_EXISTING, MOVEFILE_WRITE_THROUGH,
    };

    let src_w: Vec<u16> = src.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    let dst_w: Vec<u16> = dst.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    let ok = unsafe {
        MoveFileExW(
            src_w.as_ptr(),
            dst_w.as_ptr(),
            MOVEFILE_WRITE_THROUGH | if replace { MOVEFILE_REPLACE_EXISTING } else { 0 },
        )
    };
    if ok == 0 {
        return Err(OsError::Io(std::io::Error::last_os_error()));
    }
    Ok(())
}

pub fn fsync_path(path: &Path) -> Result<(), OsError> {
    // FlushFileBuffers requires a writable handle, even without a pending write.
    let file = File::options().read(true).write(cfg!(windows)).open(path)?;
    file.sync_all()?;
    Ok(())
}

#[cfg(unix)]
fn fsync_parent_dir(dir: &Path) -> Result<(), OsError> {
    use std::os::unix::fs::OpenOptionsExt;
    let dir_file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_DIRECTORY | libc::O_CLOEXEC)
        .open(dir)?;
    dir_file.sync_all()?;
    Ok(())
}

#[cfg(not(unix))]
fn fsync_parent_dir(_dir: &Path) -> Result<(), OsError> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn extra_read_grant_invalidates_a_private_path() {
        let root = std::env::temp_dir().join(format!("yoao-acl-{}", uuid::Uuid::new_v4()));
        ensure_private_dir(&root).unwrap();
        let file = root.join("receipt.json");
        atomic_write_bytes(&file, b"{}", true).unwrap();
        for path in [&file, &root] {
            let status = std::process::Command::new("icacls.exe")
                .arg(path)
                .args(["/grant", "*S-1-5-32-545:(R)"])
                .status()
                .unwrap();
            assert!(status.success());
            assert!(matches!(
                check_private_path(path, path == &root),
                Err(OsError::PermissionViolation { .. })
            ));
        }
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn atomic_write_and_private_dir_unicode_paths() {
        let root = std::env::temp_dir().join(format!(
            "yoao-fs-测试 目录-{}",
            uuid::Uuid::new_v4()
        ));
        let priv_dir = root.join("私有 目录");
        ensure_private_dir(&priv_dir).unwrap();
        check_private_path(&priv_dir, true).unwrap();

        let target = priv_dir.join("状态 文件.json");
        atomic_create_private(&target, b"{\"v\":1}\n").unwrap();
        assert!(matches!(
            atomic_create_private(&target, b"other"),
            Err(OsError::Io(err)) if err.kind() == std::io::ErrorKind::AlreadyExists
        ));
        assert_eq!(fs::read(&target).unwrap(), b"{\"v\":1}\n");
        check_private_path(&target, false).unwrap();

        atomic_write_bytes(&target, b"{\"v\":2}\n", true).unwrap();
        fsync_path(&target).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"{\"v\":2}\n");
        check_private_path(&target, false).unwrap();

        // No leftover temp files in directory.
        let entries: Vec<_> = fs::read_dir(&priv_dir)
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(entries.len(), 1);

        let _ = fs::remove_dir_all(&root);
    }
}
