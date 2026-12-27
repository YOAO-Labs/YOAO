use std::fs::File;
use std::path::{Path, PathBuf};

use crate::OsError;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LockMode {
    Exclusive,
    Shared,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LockOptions {
    pub blocking: bool,
    pub inheritable: bool,
}

impl Default for LockOptions {
    fn default() -> Self {
        Self {
            blocking: true,
            inheritable: false,
        }
    }
}

#[derive(Debug)]
pub struct FileLock {
    path: PathBuf,
    file: Option<File>,
}

impl FileLock {
    pub fn acquire(path: &Path, mode: LockMode, opts: LockOptions) -> Result<Self, OsError> {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)?;
            }
        }
        acquire_impl(path, mode, opts)
    }

    pub fn lock_exclusive(path: &Path) -> Result<Self, OsError> {
        Self::acquire(path, LockMode::Exclusive, LockOptions::default())
    }

    pub fn try_lock_exclusive(path: &Path) -> Result<Self, OsError> {
        Self::acquire(
            path,
            LockMode::Exclusive,
            LockOptions {
                blocking: false,
                inheritable: false,
            },
        )
    }

    pub fn lock_shared(path: &Path) -> Result<Self, OsError> {
        Self::acquire(path, LockMode::Shared, LockOptions::default())
    }

    pub fn try_lock_shared(path: &Path) -> Result<Self, OsError> {
        Self::acquire(
            path,
            LockMode::Shared,
            LockOptions {
                blocking: false,
                inheritable: false,
            },
        )
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    #[cfg(unix)]
    pub fn raw_fd(&self) -> Option<i32> {
        use std::os::fd::AsRawFd;
        self.file.as_ref().map(|f| f.as_raw_fd())
    }

    #[cfg(not(unix))]
    pub fn raw_fd(&self) -> Option<i32> {
        None
    }

    #[cfg(windows)]
    pub fn raw_handle(&self) -> Option<usize> {
        use std::os::windows::io::AsRawHandle;
        self.file.as_ref().map(|file| file.as_raw_handle() as usize)
    }

    pub fn unlock(mut self) -> Result<(), OsError> {
        self.unlock_in_place()
    }

    pub fn unlock_in_place(&mut self) -> Result<(), OsError> {
        if let Some(file) = self.file.take() {
            unlock_impl(&file)?;
        }
        Ok(())
    }
}

impl Drop for FileLock {
    fn drop(&mut self) {
        let _ = self.unlock_in_place();
    }
}

#[cfg(unix)]
fn acquire_impl(path: &Path, mode: LockMode, opts: LockOptions) -> Result<FileLock, OsError> {
    use std::ffi::CString;
    use std::os::fd::FromRawFd;
    use std::os::unix::ffi::OsStrExt;

    let c_path = CString::new(path.as_os_str().as_bytes()).map_err(|_| OsError::InvalidPath {
        path: path.to_path_buf(),
        detail: "path contains interior NUL byte".to_string(),
    })?;

    let mut flags = libc::O_CREAT | libc::O_RDWR | libc::O_NOFOLLOW;
    if !opts.inheritable {
        flags |= libc::O_CLOEXEC;
    }

    let fd = unsafe { libc::open(c_path.as_ptr(), flags, 0o600 as libc::c_uint) };
    if fd < 0 {
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() == Some(libc::ELOOP) {
            return Err(OsError::PermissionViolation {
                path: path.to_path_buf(),
                detail: "lock target must not be a symlink".to_string(),
            });
        }
        return Err(OsError::Io(err));
    }

    let file = unsafe { File::from_raw_fd(fd) };

    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(fd, &mut st) } != 0 {
        return Err(OsError::Io(std::io::Error::last_os_error()));
    }
    if (st.st_mode & libc::S_IFMT) != libc::S_IFREG {
        return Err(OsError::PermissionViolation {
            path: path.to_path_buf(),
            detail: "lock target must be a regular file".to_string(),
        });
    }

    let mut op = match mode {
        LockMode::Exclusive => libc::LOCK_EX,
        LockMode::Shared => libc::LOCK_SH,
    };
    if !opts.blocking {
        op |= libc::LOCK_NB;
    }

    loop {
        let rc = unsafe { libc::flock(fd, op) };
        if rc == 0 {
            break;
        }
        let err = std::io::Error::last_os_error();
        match err.raw_os_error() {
            Some(libc::EINTR) => continue,
            #[allow(unreachable_patterns)]
            Some(libc::EWOULDBLOCK) | Some(libc::EAGAIN) => {
                return Err(OsError::LockBusy(path.to_path_buf()));
            }
            _ => return Err(OsError::Io(err)),
        }
    }

    Ok(FileLock {
        path: path.to_path_buf(),
        file: Some(file),
    })
}

#[cfg(unix)]
fn unlock_impl(file: &File) -> Result<(), OsError> {
    use std::os::fd::AsRawFd;
    let fd = file.as_raw_fd();
    let rc = unsafe { libc::flock(fd, libc::LOCK_UN) };
    if rc != 0 {
        return Err(OsError::Io(std::io::Error::last_os_error()));
    }
    Ok(())
}

#[cfg(windows)]
fn acquire_impl(path: &Path, mode: LockMode, opts: LockOptions) -> Result<FileLock, OsError> {
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::fs::MetadataExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, RawHandle};
    use windows_sys::Win32::Foundation::{ERROR_LOCK_VIOLATION, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, LockFileEx, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
        FILE_SHARE_WRITE, LOCKFILE_EXCLUSIVE_LOCK, LOCKFILE_FAIL_IMMEDIATELY, OPEN_ALWAYS,
    };
    use windows_sys::Win32::System::IO::OVERLAPPED;

    let wide: Vec<u16> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let sa = SECURITY_ATTRIBUTES {
        nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: std::ptr::null_mut(),
        bInheritHandle: if opts.inheritable { 1 } else { 0 },
    };

    const GENERIC_READ: u32 = 0x8000_0000;
    const GENERIC_WRITE: u32 = 0x4000_0000;

    let handle = unsafe {
        CreateFileW(
            wide.as_ptr(),
            GENERIC_READ | GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            &sa,
            OPEN_ALWAYS,
            FILE_FLAG_OPEN_REPARSE_POINT,
            std::ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(OsError::Io(std::io::Error::last_os_error()));
    }

    let file = unsafe { File::from_raw_handle(handle as RawHandle) };
    let meta = file.metadata()?;
    if !meta.is_file() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(OsError::PermissionViolation {
            path: path.to_path_buf(),
            detail: "expected a regular lock file".into(),
        });
    }

    let mut flags = 0u32;
    if mode == LockMode::Exclusive {
        flags |= LOCKFILE_EXCLUSIVE_LOCK;
    }
    if !opts.blocking {
        flags |= LOCKFILE_FAIL_IMMEDIATELY;
    }

    let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
    let ok = unsafe {
        LockFileEx(
            file.as_raw_handle() as _,
            flags,
            0,
            1,
            0,
            &mut overlapped,
        )
    };
    if ok == 0 {
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() == Some(ERROR_LOCK_VIOLATION as i32) {
            return Err(OsError::LockBusy(path.to_path_buf()));
        }
        return Err(OsError::Io(err));
    }

    Ok(FileLock {
        path: path.to_path_buf(),
        file: Some(file),
    })
}

#[cfg(windows)]
fn unlock_impl(file: &File) -> Result<(), OsError> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::UnlockFileEx;
    use windows_sys::Win32::System::IO::OVERLAPPED;

    let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
    let ok = unsafe { UnlockFileEx(file.as_raw_handle() as _, 0, 1, 0, &mut overlapped) };
    if ok == 0 {
        return Err(OsError::Io(std::io::Error::last_os_error()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::process::Command;

    #[test]
    fn exclusive_lock_blocks_nonblocking_contender() {
        let dir = std::env::temp_dir().join(format!("yoao-lock-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let lock_path = dir.join("中文 锁.lock");

        let lock1 = FileLock::lock_exclusive(&lock_path).unwrap();
        let err = FileLock::try_lock_exclusive(&lock_path).unwrap_err();
        assert!(matches!(err, OsError::LockBusy(_)));

        lock1.unlock().unwrap();
        let lock2 = FileLock::try_lock_exclusive(&lock_path).unwrap();
        lock2.unlock().unwrap();

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn cloexec_prevents_child_inheritance_unless_requested() {
        let dir = std::env::temp_dir().join(format!("yoao-inherit-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let lock_path = dir.join("child.lock");

        // Default non-inheritable: child does not hold lock fd.
        let lock = FileLock::lock_exclusive(&lock_path).unwrap();
        let fd = lock.raw_fd().unwrap();
        let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
        assert_ne!(flags & libc::FD_CLOEXEC, 0, "default lock must have FD_CLOEXEC");
        lock.unlock().unwrap();

        // Inheritable: FD_CLOEXEC is NOT set so child inherits lock.
        let inh_lock = FileLock::acquire(
            &lock_path,
            LockMode::Exclusive,
            LockOptions {
                blocking: true,
                inheritable: true,
            },
        )
        .unwrap();
        let inh_fd = inh_lock.raw_fd().unwrap();
        let inh_flags = unsafe { libc::fcntl(inh_fd, libc::F_GETFD) };
        assert_eq!(inh_flags & libc::FD_CLOEXEC, 0, "inheritable lock must clear FD_CLOEXEC");

        // Spawn a short child that keeps the inherited fd open briefly while parent drops its handle.
        let mut child = Command::new("/bin/sh")
            .args(["-c", "sleep 0.4"])
            .spawn()
            .unwrap();
        // Close parent's fd without calling flock(LOCK_UN), simulating parent crash/close while child holds it.
        let file = inh_lock.file.as_ref().unwrap();
        let _ = file;
        std::mem::forget(inh_lock);
        unsafe {
            libc::close(inh_fd);
        }

        // Because child inherited the open file description, flock must still be held!
        let busy = FileLock::try_lock_exclusive(&lock_path);
        assert!(
            matches!(busy, Err(OsError::LockBusy(_))),
            "expected child to keep inherited lock busy, got {busy:?}"
        );
        let _ = child.wait();

        // After child exits, lock is released.
        let acquired = FileLock::try_lock_exclusive(&lock_path).unwrap();
        acquired.unlock().unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
