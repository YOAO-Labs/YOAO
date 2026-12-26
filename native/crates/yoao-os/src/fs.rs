use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

use crate::OsError;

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
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return Err(OsError::PermissionViolation {
                path: path.to_path_buf(),
                detail: "path must not be a reparse point / junction".to_string(),
            });
        }
    }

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
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Authorization::{
        ConvertStringSecurityDescriptorToSecurityDescriptorW, SetNamedSecurityInfoW,
        SE_FILE_OBJECT,
    };
    use windows_sys::Win32::Security::{
        GetSecurityDescriptorDacl, DACL_SECURITY_INFORMATION,
        PROTECTED_DACL_SECURITY_INFORMATION,
    };

    // Owner-only full control DACL (D:P(A;OICI;FA;;;OW)).
    let sddl: Vec<u16> = "D:P(A;OICI;FA;;;OW)"
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    let mut sd = std::ptr::null_mut();
    let ok = unsafe {
        ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            1, // SDDL_REVISION_1
            &mut sd,
            std::ptr::null_mut(),
        )
    };
    if ok == 0 {
        return Err(OsError::Io(std::io::Error::last_os_error()));
    }

    let mut dacl_present = 0i32;
    let mut dacl = std::ptr::null_mut();
    let mut dacl_defaulted = 0i32;
    let got = unsafe { GetSecurityDescriptorDacl(sd, &mut dacl_present, &mut dacl, &mut dacl_defaulted) };
    if got == 0 || dacl_present == 0 {
        unsafe {
            LocalFree(sd as _);
        }
        return Err(OsError::Io(std::io::Error::last_os_error()));
    }

    let mut wide_path: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let status = unsafe {
        SetNamedSecurityInfoW(
            wide_path.as_mut_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            dacl,
            std::ptr::null_mut(),
        )
    };
    unsafe {
        LocalFree(sd as _);
    }
    if status != 0 {
        return Err(OsError::Io(std::io::Error::from_raw_os_error(status as i32)));
    }
    Ok(())
}

/// Atomically write bytes to `path` via a sibling temporary file, fsyncing both
/// the file and its parent directory (on Unix). On any failure, the temporary
/// file is removed and any existing destination file remains intact.
#[cfg_attr(windows, allow(unused_variables))]
pub fn atomic_write_bytes(path: &Path, data: &[u8], private: bool) -> Result<(), OsError> {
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
        let mut tmp_file = opts.open(&tmp_path)?;
        tmp_file.write_all(data)?;
        tmp_file.sync_all()?;
        drop(tmp_file);

        replace_file(&tmp_path, path)?;
        fsync_parent_dir(parent)?;
        Ok(())
    })();

    if write_result.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    write_result
}

#[cfg(unix)]
fn replace_file(src: &Path, dst: &Path) -> Result<(), OsError> {
    fs::rename(src, dst)?;
    Ok(())
}

#[cfg(windows)]
fn replace_file(src: &Path, dst: &Path) -> Result<(), OsError> {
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
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if ok == 0 {
        return Err(OsError::Io(std::io::Error::last_os_error()));
    }
    Ok(())
}

pub fn fsync_path(path: &Path) -> Result<(), OsError> {
    let file = File::open(path)?;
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
        atomic_write_bytes(&target, b"{\"v\":1}\n", true).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"{\"v\":1}\n");
        check_private_path(&target, false).unwrap();

        atomic_write_bytes(&target, b"{\"v\":2}\n", true).unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"{\"v\":2}\n");

        // No leftover temp files in directory.
        let entries: Vec<_> = fs::read_dir(&priv_dir)
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(entries.len(), 1);

        let _ = fs::remove_dir_all(&root);
    }
}
