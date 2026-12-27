use std::fs::File;
use std::io;
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::Path;
use std::ptr::{null, null_mut};

use windows_sys::Win32::Foundation::LocalFree;
use windows_sys::Win32::Security::Authorization::{
    ConvertStringSecurityDescriptorToSecurityDescriptorW, GetSecurityInfo, SetSecurityInfo,
    SDDL_REVISION_1, SE_FILE_OBJECT,
};
use windows_sys::Win32::Security::{
    EqualSid, GetAce, GetSecurityDescriptorDacl, GetTokenInformation, IsWellKnownSid, TokenUser,
    WinCreatorOwnerRightsSid, ACCESS_ALLOWED_ACE, ACE_HEADER, DACL_SECURITY_INFORMATION,
    OWNER_SECURITY_INFORMATION, PROTECTED_DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID,
    SECURITY_MAX_SID_SIZE, TOKEN_QUERY, TOKEN_USER,
};
use windows_sys::Win32::Storage::FileSystem::{
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
    FILE_READ_ATTRIBUTES, READ_CONTROL, WRITE_DAC, WRITE_OWNER,
};
use windows_sys::Win32::System::SystemServices::{ACCESS_ALLOWED_ACE_TYPE, ACCESS_DENIED_ACE_TYPE};
use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

use crate::windows_role::{active_role, role_descriptor, Sid};
use crate::OsError;

struct Descriptor(PSECURITY_DESCRIPTOR);

impl Drop for Descriptor {
    fn drop(&mut self) {
        unsafe { LocalFree(self.0) };
    }
}

// TokenUser contains a pointer into its own buffer, so consume it before returning.
fn with_user_sid<T>(use_sid: impl FnOnce(PSID) -> io::Result<T>) -> io::Result<T> {
    let mut handle = null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut handle) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let token = unsafe { OwnedHandle::from_raw_handle(handle) };
    #[repr(C)]
    struct UserBuffer {
        user: TOKEN_USER,
        sid: [u8; SECURITY_MAX_SID_SIZE as usize],
    }
    let mut buffer = std::mem::MaybeUninit::<UserBuffer>::uninit();
    let mut size = 0;
    if unsafe {
        GetTokenInformation(
            token.as_raw_handle(),
            TokenUser,
            buffer.as_mut_ptr().cast(),
            size_of::<UserBuffer>() as u32,
            &mut size,
        )
    } == 0
    {
        return Err(io::Error::last_os_error());
    }
    use_sid(unsafe { (*buffer.as_ptr()).user.User.Sid })
}

pub(super) fn open_security(path: &Path, write: bool) -> Result<File, OsError> {
    let access = if write {
        READ_CONTROL | WRITE_DAC | WRITE_OWNER
    } else {
        READ_CONTROL
    };
    let handle = File::options()
        .access_mode(access | FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
        .open(path)?;
    if handle.metadata()?.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(OsError::PermissionViolation {
            path: path.to_path_buf(),
            detail: "private path must not be a reparse point or junction".into(),
        });
    }
    Ok(handle)
}

pub(super) fn protect(file: &File, directory: bool) -> io::Result<()> {
    if let Some(role) = active_role()? {
        let descriptor = role_descriptor(&role, directory, true)?;
        return apply_private_acl(file, descriptor.as_ptr());
    }
    let sddl = if directory {
        windows_sys::core::w!("D:P(A;OICI;FA;;;OW)")
    } else {
        windows_sys::core::w!("D:P(A;;FA;;;OW)")
    };
    apply_private_acl(file, sddl)
}

pub(super) fn seal_blob(path: &Path) -> Result<(), OsError> {
    let file = open_security(path, true)?;
    if !file.metadata()?.is_file() {
        return Err(OsError::PermissionViolation {
            path: path.to_path_buf(),
            detail: "expected a regular model blob".into(),
        });
    }
    // Allow read and deletion, not writes. FILE_ATTRIBUTE_READONLY would also
    // prevent unlinking any hard link when a version is retired or repaired.
    apply_private_acl(&file, windows_sys::core::w!("D:P(A;;FRSD;;;OW)"))?;
    Ok(())
}

pub fn stage_role_input(src: &Path, dest: &Path, id: [u32; 4]) -> Result<File, OsError> {
    use windows_sys::Win32::Storage::FileSystem::{
        DELETE, FILE_FLAG_DELETE_ON_CLOSE, FILE_SHARE_DELETE, FILE_SHARE_READ,
    };
    let mut source = open_private_file(src)?;
    let mut file = File::options()
        .write(true)
        .create_new(true)
        .custom_flags(FILE_FLAG_DELETE_ON_CLOSE)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE)
        .access_mode(
            windows_sys::Win32::Foundation::GENERIC_WRITE | WRITE_DAC | WRITE_OWNER | DELETE,
        )
        .open(dest)?;
    let descriptor = role_descriptor(&Sid::role(id)?, false, false)?;
    apply_private_acl(&file, descriptor.as_ptr())?;
    io::copy(&mut source, &mut file)?;
    Ok(file)
}

pub fn check_role_dir(path: &Path, id: [u32; 4]) -> Result<(), OsError> {
    let file = open_security(path, false)?;
    if !file.metadata()?.is_dir() {
        return Err(OsError::PermissionViolation {
            path: path.to_path_buf(),
            detail: "expected a Windows service directory".into(),
        });
    }
    check_acl(path, &file, Some(&Sid::role(id)?))
}

fn apply_private_acl(file: &File, sddl: windows_sys::core::PCWSTR) -> io::Result<()> {
    let mut descriptor = Descriptor(null_mut());
    let mut dacl = null_mut();
    let mut present = 0;
    let mut defaulted = 0;
    unsafe {
        if ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl,
            SDDL_REVISION_1,
            &mut descriptor.0,
            null_mut(),
        ) == 0
            || GetSecurityDescriptorDacl(descriptor.0, &mut present, &mut dacl, &mut defaulted) == 0
        {
            return Err(io::Error::last_os_error());
        }
    }
    if present == 0 || dacl.is_null() {
        return Err(io::Error::other("missing owner-only DACL"));
    }
    // An elevated process can default to the Administrators group as owner.
    with_user_sid(|user| {
        let result = unsafe {
            SetSecurityInfo(
                file.as_raw_handle(),
                SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION
                    | DACL_SECURITY_INFORMATION
                    | PROTECTED_DACL_SECURITY_INFORMATION,
                user,
                null_mut(),
                dacl,
                null(),
            )
        };
        if result != 0 {
            return Err(io::Error::from_raw_os_error(result as i32));
        }
        Ok(())
    })
}

pub fn open_regular_file(path: &Path, write: bool) -> Result<File, OsError> {
    use windows_sys::Win32::Storage::FileSystem::{GetFileType, FILE_TYPE_DISK};

    let file = File::options()
        .read(!write)
        .write(write)
        .create(write)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let meta = file.metadata()?;
    if unsafe { GetFileType(file.as_raw_handle()) } != FILE_TYPE_DISK
        || !meta.is_file()
        || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    {
        return Err(OsError::PermissionViolation {
            path: path.to_path_buf(),
            detail: "expected a regular file, not a reparse point".into(),
        });
    }
    if write {
        file.set_len(0)?;
    }
    Ok(file)
}

pub fn open_private_file(path: &Path) -> Result<File, OsError> {
    let file = open_regular_file(path, false)?;
    check_handle(path, &file)?;
    Ok(file)
}

pub(super) fn check_private(path: &Path) -> Result<(), OsError> {
    check_handle(path, &open_security(path, false)?)
}

fn check_handle(path: &Path, file: &File) -> Result<(), OsError> {
    let role = active_role()?;
    check_acl(path, file, role.as_ref())
}

pub(super) fn check_acl(path: &Path, file: &File, role: Option<&Sid>) -> Result<(), OsError> {
    let mut descriptor = Descriptor(null_mut());
    let mut owner = null_mut();
    let mut dacl = null_mut();
    let status = unsafe {
        GetSecurityInfo(
            file.as_raw_handle(),
            SE_FILE_OBJECT,
            OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
            &mut owner,
            null_mut(),
            &mut dacl,
            null_mut(),
            &mut descriptor.0,
        )
    };
    if status != 0 {
        return Err(io::Error::from_raw_os_error(status as i32).into());
    }
    let violation = || OsError::PermissionViolation {
        path: path.to_path_buf(),
        detail: "expected current-user ownership and an owner-only DACL".into(),
    };
    if owner.is_null()
        || dacl.is_null()
        || !with_user_sid(|sid| Ok(unsafe { EqualSid(owner, sid) } != 0))?
    {
        return Err(violation());
    }
    // GetSecurityInfo owns the validated ACL and all the SIDs until descriptor drops.
    for i in 0..unsafe { (*dacl).AceCount } {
        let mut entry = null_mut();
        if unsafe { GetAce(dacl, u32::from(i), &mut entry) } == 0 {
            return Err(io::Error::last_os_error().into());
        }
        match u32::from(unsafe { (*entry.cast::<ACE_HEADER>()).AceType }) {
            ACCESS_DENIED_ACE_TYPE => continue,
            ACCESS_ALLOWED_ACE_TYPE => {
                let sid = unsafe { &raw mut (*entry.cast::<ACCESS_ALLOWED_ACE>()).SidStart }.cast();
                if unsafe {
                    EqualSid(owner, sid) == 0
                        && IsWellKnownSid(sid, WinCreatorOwnerRightsSid) == 0
                        && !role.is_some_and(|role| role.matches(sid))
                } {
                    return Err(violation());
                }
            }
            _ => return Err(violation()),
        }
    }
    Ok(())
}
