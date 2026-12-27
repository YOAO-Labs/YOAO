//! Fail-closed Windows AppContainer sandbox for untrusted stdio format adapters.
//!
//! Combines a non-elevated `LUA_TOKEN` (disabling `BUILTIN\Administrators` while
//! preserving `SeChangeNotifyPrivilege`), a zero-capability ephemeral AppContainer
//! profile (Low Mandatory Level `S-1-16-4096`), fail-closed desktop isolation
//! (private WindowStation+Desktop, private Desktop on current station, or non-interactive
//! station when `WSF_VISIBLE` is unset), `PROC_THREAD_ATTRIBUTE_HANDLE_LIST`, and a
//! `KILL_ON_JOB_CLOSE` Job Object, verified on the suspended child before `ResumeThread`.
use std::collections::BTreeMap;
use std::ffi::{c_void, OsStr};
use std::io::{self, Read};
use std::mem::{size_of, size_of_val, zeroed};
use std::net::TcpListener;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::{Component, Path, PathBuf};
use std::ptr::{null, null_mut};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use windows_sys::core::{HRESULT, PCWSTR};
use windows_sys::Win32::Foundation::{
    DuplicateHandle, LocalFree, SetHandleInformation, DUPLICATE_SAME_ACCESS, ERROR_SUCCESS,
    GENERIC_ALL, GENERIC_EXECUTE, GENERIC_READ, HANDLE, HANDLE_FLAG_INHERIT, WAIT_OBJECT_0,
    WAIT_TIMEOUT,
};
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
    ConvertStringSidToSidW, GetNamedSecurityInfoW, SetEntriesInAclW, SetNamedSecurityInfoW,
    EXPLICIT_ACCESS_W, GRANT_ACCESS, NO_MULTIPLE_TRUSTEE, REVOKE_ACCESS, SDDL_REVISION_1,
    SE_FILE_OBJECT, TRUSTEE_IS_SID, TRUSTEE_IS_UNKNOWN, TRUSTEE_W,
};
use windows_sys::Win32::Security::{
    AclSizeInformation, CreateRestrictedToken, EqualSid, FreeSid, GetAce, GetAclInformation,
    GetSecurityDescriptorDacl, GetTokenInformation, SetTokenInformation, TokenAppContainerSid,
    TokenDefaultDacl, TokenElevation, TokenGroups, TokenIntegrityLevel, TokenIsAppContainer,
    TokenUser, ACCESS_ALLOWED_ACE, ACCESS_DENIED_ACE, ACE_HEADER, ACL, ACL_SIZE_INFORMATION,
    CONTAINER_INHERIT_ACE, DACL_SECURITY_INFORMATION, INHERIT_ONLY_ACE, LUA_TOKEN,
    OBJECT_INHERIT_ACE, PSID, SECURITY_ATTRIBUTES, SECURITY_CAPABILITIES, SID_AND_ATTRIBUTES,
    SUB_CONTAINERS_AND_OBJECTS_INHERIT, TOKEN_ADJUST_DEFAULT, TOKEN_APPCONTAINER_INFORMATION,
    TOKEN_ASSIGN_PRIMARY, TOKEN_DEFAULT_DACL, TOKEN_DUPLICATE, TOKEN_GROUPS,
    TOKEN_INFORMATION_CLASS, TOKEN_MANDATORY_LABEL, TOKEN_QUERY, TOKEN_USER,
};
use windows_sys::Win32::Storage::FileSystem::{
    DELETE, FILE_GENERIC_EXECUTE, FILE_GENERIC_READ, FILE_GENERIC_WRITE,
};
use windows_sys::Win32::System::Console::{
    GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
};
use windows_sys::Win32::System::JobObjects::{
    CreateJobObjectW, IsProcessInJob, JobObjectExtendedLimitInformation, SetInformationJobObject,
    TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_ACTIVE_PROCESS,
    JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION, JOB_OBJECT_LIMIT_JOB_MEMORY,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Pipes::CreatePipe;
use windows_sys::Win32::System::StationsAndDesktops::{
    CloseDesktop, CloseWindowStation, CreateDesktopW, CreateWindowStationW,
    GetProcessWindowStation, GetUserObjectInformationW, SetProcessWindowStation, HDESK, HWINSTA,
    UOI_FLAGS, USEROBJECTFLAGS,
};
use windows_sys::Win32::System::SystemServices::{
    ACCESS_ALLOWED_ACE_TYPE, ACCESS_ALLOWED_CALLBACK_ACE_TYPE,
    ACCESS_ALLOWED_CALLBACK_OBJECT_ACE_TYPE, ACCESS_DENIED_ACE_TYPE,
    ACCESS_DENIED_CALLBACK_ACE_TYPE, ACCESS_DENIED_CALLBACK_OBJECT_ACE_TYPE, SE_GROUP_ENABLED,
    SE_GROUP_USE_FOR_DENY_ONLY,
};
use windows_sys::Win32::System::Threading::{
    CreateProcessAsUserW, DeleteProcThreadAttributeList, GetCurrentProcess, GetExitCodeProcess,
    InitializeProcThreadAttributeList, OpenProcessToken, ResumeThread, TerminateProcess,
    UpdateProcThreadAttribute, WaitForSingleObject, CREATE_NO_WINDOW, CREATE_SUSPENDED,
    CREATE_UNICODE_ENVIRONMENT, EXTENDED_STARTUPINFO_PRESENT, INFINITE, PROCESS_INFORMATION,
    PROC_THREAD_ATTRIBUTE_HANDLE_LIST, PROC_THREAD_ATTRIBUTE_JOB_LIST,
    PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, STARTF_USESTDHANDLES, STARTUPINFOEXW,
};

const LOW_INTEGRITY_SID: &str = "S-1-16-4096";
const ADMIN_GROUP_SID: &str = "S-1-5-32-544";
const ALL_APP_PACKAGES_SID: &str = "S-1-15-2-1";
const EVERYONE_SID: &str = "S-1-1-0";
const WSF_VISIBLE: u32 = 0x0001;
const RX_MASK: u32 = FILE_GENERIC_READ | FILE_GENERIC_EXECUTE;
const MODIFY_MASK: u32 = FILE_GENERIC_READ | FILE_GENERIC_WRITE | FILE_GENERIC_EXECUTE | DELETE;
const MAX_ACTIVE_PROCESSES: u32 = 16;

#[link(name = "userenv")]
extern "system" {
    fn CreateAppContainerProfile(
        pszappcontainername: PCWSTR,
        pszdisplayname: PCWSTR,
        pszdescription: PCWSTR,
        pcapabilities: *const SID_AND_ATTRIBUTES,
        dwcapabilitycount: u32,
        ppsidappcontainersid: *mut PSID,
    ) -> HRESULT;

    fn DeleteAppContainerProfile(pszappcontainername: PCWSTR) -> HRESULT;
}

#[derive(Debug, Clone)]
pub struct AppContainerSpec {
    pub executable: PathBuf,
    pub command_line: String,
    pub cwd: PathBuf,
    pub read_only_dirs: Vec<PathBuf>,
    pub read_write_dirs: Vec<PathBuf>,
    pub runtime_dirs: Vec<PathBuf>,
    pub env: BTreeMap<String, String>,
    pub timeout_ms: u32,
    pub memory_limit_bytes: usize,
}

#[derive(Debug, Clone)]
pub struct AppContainerOutcome {
    pub exit_code: u32,
    pub timed_out: bool,
    pub profile_name: String,
    pub desktop_isolation: &'static str,
}

fn wide(text: impl AsRef<OsStr>) -> io::Result<Vec<u16>> {
    let mut value: Vec<u16> = text.as_ref().encode_wide().collect();
    if value.contains(&0) {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "embedded NUL"));
    }
    value.push(0);
    Ok(value)
}

fn check(ok: i32) -> io::Result<()> {
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

struct Local(*mut c_void);
impl Drop for Local {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { LocalFree(self.0) };
        }
    }
}

fn sid_text(sid: PSID) -> io::Result<String> {
    let mut raw = null_mut();
    unsafe {
        check(ConvertSidToStringSidW(sid, &mut raw))?;
        let _allocation = Local(raw.cast());
        let len = (0..).find(|i| *raw.add(*i) == 0).unwrap();
        Ok(String::from_utf16_lossy(std::slice::from_raw_parts(raw, len)))
    }
}

struct OwnedSid(Local);
impl OwnedSid {
    fn parse(text: &str) -> io::Result<Self> {
        let mut sid = null_mut();
        unsafe { check(ConvertStringSidToSidW(wide(text)?.as_ptr(), &mut sid))? };
        Ok(Self(Local(sid)))
    }

    fn raw(&self) -> PSID {
        self.0 .0
    }

    fn matches(&self, other: PSID) -> bool {
        unsafe { EqualSid(self.raw(), other) != 0 }
    }

    fn entry(&self) -> SID_AND_ATTRIBUTES {
        SID_AND_ATTRIBUTES {
            Sid: self.raw(),
            Attributes: 0,
        }
    }
}

struct AppContainerProfile {
    name: String,
    name_wide: Vec<u16>,
    sid: PSID,
    sid_string: String,
}

impl AppContainerProfile {
    fn create() -> io::Result<Self> {
        let name = format!("YOAO.FA.{}", uuid::Uuid::new_v4().simple());
        let name_wide = wide(&name)?;
        let display = wide("YOAO Format Adapter Sandbox")?;
        let description = wide("Ephemeral zero-capability AppContainer for format adapters")?;
        let mut sid: PSID = null_mut();
        let hr = unsafe {
            CreateAppContainerProfile(
                name_wide.as_ptr(),
                display.as_ptr(),
                description.as_ptr(),
                null(),
                0,
                &mut sid,
            )
        };
        if hr < 0 || sid.is_null() {
            return Err(io::Error::other(format!(
                "CreateAppContainerProfile failed: HRESULT 0x{:08x}",
                hr as u32
            )));
        }
        let sid_string = match sid_text(sid) {
            Ok(text) => text,
            Err(err) => {
                unsafe {
                    FreeSid(sid);
                    DeleteAppContainerProfile(name_wide.as_ptr());
                }
                return Err(err);
            }
        };
        Ok(Self {
            name,
            name_wide,
            sid,
            sid_string,
        })
    }
}

impl Drop for AppContainerProfile {
    fn drop(&mut self) {
        unsafe {
            if !self.sid.is_null() {
                FreeSid(self.sid);
                self.sid = null_mut();
            }
            let _ = DeleteAppContainerProfile(self.name_wide.as_ptr());
        }
    }
}

fn open_token(process: HANDLE, access: u32) -> io::Result<OwnedHandle> {
    let mut raw = null_mut();
    unsafe {
        check(OpenProcessToken(process, access, &mut raw))?;
        Ok(OwnedHandle::from_raw_handle(raw))
    }
}

fn token_info(handle: HANDLE, kind: TOKEN_INFORMATION_CLASS) -> io::Result<Vec<usize>> {
    let mut size = 0;
    unsafe { GetTokenInformation(handle, kind, null_mut(), 0, &mut size) };
    if size == 0 {
        return Err(io::Error::last_os_error());
    }
    let mut data = vec![0usize; (size as usize).div_ceil(size_of::<usize>())];
    unsafe {
        check(GetTokenInformation(
            handle,
            kind,
            data.as_mut_ptr().cast(),
            size,
            &mut size,
        ))?
    };
    Ok(data)
}

fn current_user_sid() -> io::Result<(OwnedSid, String)> {
    let tok = open_token(unsafe { GetCurrentProcess() }, TOKEN_QUERY)?;
    let data = token_info(tok.as_raw_handle(), TokenUser)?;
    let text = sid_text(unsafe { (*data.as_ptr().cast::<TOKEN_USER>()).User.Sid })?;
    let owned = OwnedSid::parse(&text)?;
    Ok((owned, text))
}

fn security_descriptor(sddl: &str) -> io::Result<Local> {
    let mut sd = null_mut();
    unsafe {
        check(ConvertStringSecurityDescriptorToSecurityDescriptorW(
            wide(sddl)?.as_ptr(),
            SDDL_REVISION_1,
            &mut sd,
            null_mut(),
        ))?;
    }
    Ok(Local(sd))
}

fn security_attrs(sd: &Local, inherit: bool) -> SECURITY_ATTRIBUTES {
    SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd.0,
        bInheritHandle: i32::from(inherit),
    }
}

fn normalize_acl_path(path: &Path) -> io::Result<PathBuf> {
    let canonical = std::fs::canonicalize(path)?;
    if !canonical.is_dir() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("AppContainer ACL path is not a directory: {}", path.display()),
        ));
    }
    let raw = canonical.to_string_lossy();
    let cleaned = if let Some(rest) = raw.strip_prefix(r"\\?\") {
        if rest.len() <= 240 && rest.as_bytes().get(1) == Some(&b':') {
            PathBuf::from(rest)
        } else {
            canonical
        }
    } else {
        canonical
    };
    validate_safe_grant_dir(&cleaned)?;
    Ok(cleaned)
}

fn validate_safe_grant_dir(path: &Path) -> io::Result<()> {
    let norm = path.to_string_lossy().to_ascii_lowercase();
    let trimmed = norm.trim_end_matches(['\\', '/']);
    if trimmed.len() <= 2 || trimmed.ends_with(':') {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("refusing to grant AppContainer ACL on drive root: {}", path.display()),
        ));
    }
    for comp in path.components() {
        if let Component::Normal(seg) = comp {
            let low = seg.to_string_lossy().to_ascii_lowercase();
            if matches!(low.as_str(), ".ssh" | ".docker" | ".gnupg" | ".aws") {
                return Err(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    format!("refusing to grant AppContainer ACL on sensitive dir: {}", path.display()),
                ));
            }
        }
    }
    if let Ok(profile) = std::env::var("USERPROFILE") {
        let p_norm = profile.trim_end_matches(['\\', '/']).to_ascii_lowercase();
        if trimmed == p_norm {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "refusing to grant AppContainer ACL on USERPROFILE root",
            ));
        }
    }
    if trimmed == r"c:\users" || trimmed == r"c:\windows" {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            format!("refusing to grant AppContainer ACL on system root: {}", path.display()),
        ));
    }
    Ok(())
}

fn modify_dacl(path: &Path, sid: PSID, access_mode: i32, permissions: u32) -> io::Result<()> {
    let path_w = wide(path)?;
    let mut old_dacl: *mut ACL = null_mut();
    let mut sd: *mut c_void = null_mut();
    let err = unsafe {
        GetNamedSecurityInfoW(
            path_w.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            &mut old_dacl,
            null_mut(),
            &mut sd,
        )
    };
    if err != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(err as i32));
    }
    let _sd_guard = Local(sd);
    let ea = EXPLICIT_ACCESS_W {
        grfAccessPermissions: permissions,
        grfAccessMode: access_mode,
        grfInheritance: SUB_CONTAINERS_AND_OBJECTS_INHERIT,
        Trustee: TRUSTEE_W {
            pMultipleTrustee: null_mut(),
            MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE,
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_UNKNOWN,
            ptstrName: sid.cast(),
        },
    };
    let mut new_dacl: *mut ACL = null_mut();
    let err = unsafe { SetEntriesInAclW(1, &ea, old_dacl, &mut new_dacl) };
    if err != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(err as i32));
    }
    let _dacl_guard = Local(new_dacl.cast());
    let err = unsafe {
        SetNamedSecurityInfoW(
            path_w.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            new_dacl,
            null(),
        )
    };
    if err != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(err as i32));
    }
    Ok(())
}

fn dacl_grants_all_app_packages_rx(path: &Path) -> io::Result<bool> {
    let all_app_pkg = OwnedSid::parse(ALL_APP_PACKAGES_SID)?;
    let everyone = OwnedSid::parse(EVERYONE_SID)?;
    let path_w = wide(path)?;
    let mut old_dacl: *mut ACL = null_mut();
    let mut sd: *mut c_void = null_mut();
    let err = unsafe {
        GetNamedSecurityInfoW(
            path_w.as_ptr(),
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            null_mut(),
            null_mut(),
            &mut old_dacl,
            null_mut(),
            &mut sd,
        )
    };
    if err != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(err as i32));
    }
    let _sd_guard = Local(sd);
    if old_dacl.is_null() {
        return Ok(false);
    }
    let mut size_info: ACL_SIZE_INFORMATION = unsafe { zeroed() };
    unsafe {
        check(GetAclInformation(
            old_dacl,
            (&raw mut size_info).cast(),
            size_of::<ACL_SIZE_INFORMATION>() as u32,
            AclSizeInformation,
        ))?;
    }
    let mut grants_self = false;
    let mut grants_descendants = false;
    let oi_ci = OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE;
    for idx in 0..size_info.AceCount {
        let mut ace_ptr: *mut c_void = null_mut();
        unsafe { check(GetAce(old_dacl, idx, &mut ace_ptr))? };
        if ace_ptr.is_null() {
            return Ok(false);
        }
        let header = unsafe { *(ace_ptr as *const ACE_HEADER) };
        let ace_type = u32::from(header.AceType);
        let flags = u32::from(header.AceFlags);
        match ace_type {
            ACCESS_ALLOWED_CALLBACK_ACE_TYPE
            | ACCESS_DENIED_CALLBACK_ACE_TYPE
            | ACCESS_ALLOWED_CALLBACK_OBJECT_ACE_TYPE
            | ACCESS_DENIED_CALLBACK_OBJECT_ACE_TYPE => {
                return Ok(false);
            }
            ACCESS_DENIED_ACE_TYPE => {
                let ace = ace_ptr as *const ACCESS_DENIED_ACE;
                let mask = unsafe { (*ace).Mask };
                let sid_ptr = unsafe { (&raw const (*ace).SidStart).cast::<c_void>().cast_mut() };
                let denies_rx =
                    (mask & (RX_MASK | GENERIC_READ | GENERIC_EXECUTE | GENERIC_ALL)) != 0;
                if denies_rx && (all_app_pkg.matches(sid_ptr) || everyone.matches(sid_ptr)) {
                    return Ok(false);
                }
            }
            ACCESS_ALLOWED_ACE_TYPE => {
                let ace = ace_ptr as *const ACCESS_ALLOWED_ACE;
                let mask = unsafe { (*ace).Mask };
                let sid_ptr = unsafe { (&raw const (*ace).SidStart).cast::<c_void>().cast_mut() };
                if !all_app_pkg.matches(sid_ptr) {
                    continue;
                }
                let has_rx = (mask & RX_MASK) == RX_MASK
                    || (mask & GENERIC_ALL) != 0
                    || (mask & (GENERIC_READ | GENERIC_EXECUTE))
                        == (GENERIC_READ | GENERIC_EXECUTE);
                if !has_rx {
                    continue;
                }
                if (flags & INHERIT_ONLY_ACE) == 0 {
                    grants_self = true;
                }
                if (flags & oi_ci) == oi_ci {
                    grants_descendants = true;
                }
            }
            _ => {}
        }
    }
    Ok(grants_self && grants_descendants)
}

struct AclGrants {
    ac_sid: OwnedSid,
    granted_paths: Vec<PathBuf>,
}

impl AclGrants {
    fn new(ac_sid_str: &str) -> io::Result<Self> {
        Ok(Self {
            ac_sid: OwnedSid::parse(ac_sid_str)?,
            granted_paths: Vec::new(),
        })
    }

    fn grant(&mut self, path: PathBuf, user_sid: Option<PSID>, mask: u32) -> io::Result<()> {
        if let Some(uid) = user_sid {
            modify_dacl(&path, uid, GRANT_ACCESS, mask)?;
        }
        modify_dacl(&path, self.ac_sid.raw(), GRANT_ACCESS, mask)?;
        if !self.granted_paths.contains(&path) {
            self.granted_paths.push(path);
        }
        Ok(())
    }

    fn grant_runtime(&mut self, path: PathBuf) -> io::Result<()> {
        match modify_dacl(&path, self.ac_sid.raw(), GRANT_ACCESS, RX_MASK) {
            Ok(()) => {
                if !self.granted_paths.contains(&path) {
                    self.granted_paths.push(path);
                }
                Ok(())
            }
            Err(err) if err.kind() == io::ErrorKind::PermissionDenied => {
                if dacl_grants_all_app_packages_rx(&path).unwrap_or(false) {
                    Ok(())
                } else {
                    Err(err)
                }
            }
            Err(err) => Err(err),
        }
    }
}

impl Drop for AclGrants {
    fn drop(&mut self) {
        for path in self.granted_paths.iter().rev() {
            let _ = modify_dacl(path, self.ac_sid.raw(), REVOKE_ACCESS, 0);
        }
    }
}

fn lua_restricted_token(default_dacl_sd: &Local) -> io::Result<OwnedHandle> {
    let source = open_token(
        unsafe { GetCurrentProcess() },
        TOKEN_QUERY | TOKEN_DUPLICATE | TOKEN_ADJUST_DEFAULT | TOKEN_ASSIGN_PRIMARY,
    )?;
    let admin = OwnedSid::parse(ADMIN_GROUP_SID)?;
    let mut raw = null_mut();
    unsafe {
        // Use LUA_TOKEN without DISABLE_MAX_PRIVILEGE so SeChangeNotifyPrivilege
        // remains enabled for traversing user-installed runtimes while Administrators
        // is disabled (DENY_ONLY) and all administrative privileges are stripped.
        check(CreateRestrictedToken(
            source.as_raw_handle(),
            LUA_TOKEN,
            1,
            &admin.entry(),
            0,
            null(),
            0,
            null(),
            &mut raw,
        ))?;
        let token = OwnedHandle::from_raw_handle(raw);
        let (mut present, mut defaulted, mut acl) = (0, 0, null_mut());
        check(GetSecurityDescriptorDacl(
            default_dacl_sd.0,
            &mut present,
            &mut acl,
            &mut defaulted,
        ))?;
        if present == 0 || acl.is_null() {
            return Err(io::Error::other("missing AppContainer default DACL"));
        }
        let default_dacl = TOKEN_DEFAULT_DACL { DefaultDacl: acl };
        check(SetTokenInformation(
            raw,
            TokenDefaultDacl,
            (&raw const default_dacl).cast(),
            size_of_val(&default_dacl) as u32,
        ))?;
        Ok(token)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DesktopIsolationTier {
    PrivateWindowStation,
    PrivateDesktop,
    NonInteractiveInherited,
}

impl DesktopIsolationTier {
    fn as_str(self) -> &'static str {
        match self {
            Self::PrivateWindowStation => "private_window_station",
            Self::PrivateDesktop => "private_desktop",
            Self::NonInteractiveInherited => "non_interactive_station",
        }
    }
}

fn is_non_interactive_station(station: HWINSTA) -> bool {
    let mut flags: USEROBJECTFLAGS = unsafe { zeroed() };
    let mut needed = 0u32;
    let ok = unsafe {
        GetUserObjectInformationW(
            station,
            UOI_FLAGS,
            (&raw mut flags).cast(),
            size_of::<USEROBJECTFLAGS>() as u32,
            &mut needed,
        )
    };
    ok != 0 && (flags.dwFlags & WSF_VISIBLE) == 0
}

struct PrivateDesktop {
    station: HWINSTA,
    desktop: HDESK,
    name: Vec<u16>,
    tier: DesktopIsolationTier,
}

impl PrivateDesktop {
    fn new(sa: &SECURITY_ATTRIBUTES) -> io::Result<Self> {
        let unique = uuid::Uuid::new_v4().simple().to_string();
        let station_name = format!("YOAO-AC-{unique}");
        let desktop_name = format!("YOAO-AC-Desk-{unique}");
        let mut scope = Self {
            station: null_mut(),
            desktop: null_mut(),
            name: wide(format!("{station_name}\\Sandbox"))?,
            tier: DesktopIsolationTier::PrivateWindowStation,
        };
        unsafe {
            let previous = GetProcessWindowStation();
            if previous.is_null() {
                return Err(io::Error::last_os_error());
            }
            scope.station =
                CreateWindowStationW(wide(station_name)?.as_ptr(), 0, GENERIC_ALL, sa);
            if !scope.station.is_null() {
                check(SetProcessWindowStation(scope.station))?;
                scope.desktop = CreateDesktopW(
                    windows_sys::core::w!("Sandbox"),
                    null(),
                    null(),
                    0,
                    GENERIC_ALL,
                    sa,
                );
                let error = io::Error::last_os_error();
                check(SetProcessWindowStation(previous))?;
                if scope.desktop.is_null() {
                    return Err(error);
                }
                return Ok(scope);
            }
            let ws_err = io::Error::last_os_error();
            if ws_err.kind() != io::ErrorKind::PermissionDenied {
                return Err(ws_err);
            }
            let desk_w = wide(&desktop_name)?;
            scope.desktop = CreateDesktopW(desk_w.as_ptr(), null(), null(), 0, GENERIC_ALL, sa);
            if !scope.desktop.is_null() {
                scope.name = desk_w;
                scope.tier = DesktopIsolationTier::PrivateDesktop;
                return Ok(scope);
            }
            let desk_err = io::Error::last_os_error();
            if desk_err.kind() != io::ErrorKind::PermissionDenied
                || !is_non_interactive_station(previous)
            {
                return Err(desk_err);
            }
            scope.name.clear();
            scope.tier = DesktopIsolationTier::NonInteractiveInherited;
        }
        Ok(scope)
    }

    fn lp_desktop_ptr(&mut self) -> *mut u16 {
        if self.name.is_empty() {
            null_mut()
        } else {
            self.name.as_mut_ptr()
        }
    }
}

impl Drop for PrivateDesktop {
    fn drop(&mut self) {
        unsafe {
            if !self.desktop.is_null() {
                CloseDesktop(self.desktop);
            }
            if !self.station.is_null() {
                CloseWindowStation(self.station);
            }
        }
    }
}

fn create_sandbox_job(memory_limit_bytes: usize) -> io::Result<OwnedHandle> {
    unsafe {
        let raw = CreateJobObjectW(null(), null());
        if raw.is_null() {
            return Err(io::Error::last_os_error());
        }
        let job = OwnedHandle::from_raw_handle(raw);
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
        let mut flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION
            | JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
        limits.BasicLimitInformation.ActiveProcessLimit = MAX_ACTIVE_PROCESSES;
        if memory_limit_bytes > 0 {
            flags |= JOB_OBJECT_LIMIT_JOB_MEMORY;
            limits.JobMemoryLimit = memory_limit_bytes;
        }
        limits.BasicLimitInformation.LimitFlags = flags;
        check(SetInformationJobObject(
            raw,
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast(),
            size_of_val(&limits) as u32,
        ))?;
        Ok(job)
    }
}

fn dup_inheritable(handle: HANDLE) -> io::Result<OwnedHandle> {
    unsafe {
        let here = GetCurrentProcess();
        let mut copy = null_mut();
        check(DuplicateHandle(
            here,
            handle,
            here,
            &mut copy,
            0,
            1,
            DUPLICATE_SAME_ACCESS,
        ))?;
        Ok(OwnedHandle::from_raw_handle(copy))
    }
}

struct AttributeList(Vec<usize>);
impl AttributeList {
    fn new(count: u32) -> io::Result<Self> {
        let mut bytes = 0;
        unsafe { InitializeProcThreadAttributeList(null_mut(), count, 0, &mut bytes) };
        let mut data = vec![0usize; bytes.div_ceil(size_of::<usize>())];
        unsafe {
            check(InitializeProcThreadAttributeList(
                data.as_mut_ptr().cast(),
                count,
                0,
                &mut bytes,
            ))?
        };
        Ok(Self(data))
    }

    fn update(&mut self, key: u32, ptr: *const c_void, size: usize) -> io::Result<()> {
        unsafe {
            check(UpdateProcThreadAttribute(
                self.0.as_mut_ptr().cast(),
                0,
                key as usize,
                ptr,
                size,
                null_mut(),
                null(),
            ))
        }
    }
}

impl Drop for AttributeList {
    fn drop(&mut self) {
        unsafe { DeleteProcThreadAttributeList(self.0.as_mut_ptr().cast()) };
    }
}

fn build_unicode_env_block(
    env: &BTreeMap<String, String>,
    fallback_local_app_data: &Path,
) -> io::Result<Vec<u16>> {
    // Windows AppContainer process creation (BasepAppContainerEnvironmentExtension)
    // requires a case-insensitively sorted Unicode environment block containing
    // LOCALAPPDATA; otherwise CreateProcessAsUserW fails with ERROR_ENVVAR_NOT_FOUND (203).
    // Point LOCALAPPDATA/USERPROFILE to the sandbox-private writable dir, never the host profile.
    let mut entries: Vec<(String, String)> = env
        .iter()
        .map(|(k, v)| (k.clone(), v.clone()))
        .collect();
    let has_key = |target: &str, items: &[(String, String)]| {
        items.iter().any(|(k, _)| k.eq_ignore_ascii_case(target))
    };
    let sandbox_dir = fallback_local_app_data.to_string_lossy().into_owned();
    if !has_key("LOCALAPPDATA", &entries) {
        entries.push(("LOCALAPPDATA".to_string(), sandbox_dir.clone()));
    }
    if !has_key("USERPROFILE", &entries) {
        entries.push(("USERPROFILE".to_string(), sandbox_dir));
    }
    entries.sort_by_key(|a| a.0.to_ascii_uppercase());

    let mut block = Vec::new();
    for (key, value) in &entries {
        let mut entry: Vec<u16> = OsStr::new(key).encode_wide().collect();
        if entry.contains(&0) || key.contains('=') {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid environment variable key",
            ));
        }
        entry.push(b'=' as u16);
        let val_w: Vec<u16> = OsStr::new(value).encode_wide().collect();
        if val_w.contains(&0) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "invalid environment variable value",
            ));
        }
        entry.extend_from_slice(&val_w);
        entry.push(0);
        block.extend_from_slice(&entry);
    }
    if block.is_empty() {
        block.push(0);
    }
    block.push(0);
    Ok(block)
}

fn verify_appcontainer_child(
    process: HANDLE,
    job: HANDLE,
    expected_ac_sid: PSID,
) -> io::Result<()> {
    let mut in_job = 0;
    unsafe { check(IsProcessInJob(process, job, &mut in_job))? };
    if in_job == 0 {
        return Err(io::Error::other("AppContainer child not assigned to Job Object"));
    }

    let tok = open_token(process, TOKEN_QUERY)?;
    let handle = tok.as_raw_handle();

    let is_ac = token_info(handle, TokenIsAppContainer)?;
    if unsafe { *(is_ac.as_ptr().cast::<u32>()) } == 0 {
        return Err(io::Error::other("child token is not an AppContainer token"));
    }

    let elevation = token_info(handle, TokenElevation)?;
    if unsafe { *(elevation.as_ptr().cast::<u32>()) } != 0 {
        return Err(io::Error::other("child AppContainer token is still elevated"));
    }

    let label = token_info(handle, TokenIntegrityLevel)?;
    let integrity_sid = unsafe { (*label.as_ptr().cast::<TOKEN_MANDATORY_LABEL>()).Label.Sid };
    if !OwnedSid::parse(LOW_INTEGRITY_SID)?.matches(integrity_sid) {
        return Err(io::Error::other(format!(
            "child integrity level is not Low ({LOW_INTEGRITY_SID}): {}",
            sid_text(integrity_sid).unwrap_or_default()
        )));
    }

    let ac_info = token_info(handle, TokenAppContainerSid)?;
    let child_ac_sid =
        unsafe { (*ac_info.as_ptr().cast::<TOKEN_APPCONTAINER_INFORMATION>()).TokenAppContainer };
    if child_ac_sid.is_null() || unsafe { EqualSid(child_ac_sid, expected_ac_sid) } == 0 {
        return Err(io::Error::other("child AppContainer SID mismatch"));
    }

    let groups_buf = token_info(handle, TokenGroups)?;
    let groups = groups_buf.as_ptr().cast::<TOKEN_GROUPS>();
    let admin = OwnedSid::parse(ADMIN_GROUP_SID)?;
    let entries = unsafe {
        std::slice::from_raw_parts(
            (&raw const (*groups).Groups).cast::<SID_AND_ATTRIBUTES>(),
            (*groups).GroupCount as usize,
        )
    };
    for entry in entries {
        if admin.matches(entry.Sid) {
            let enabled = (entry.Attributes & (SE_GROUP_ENABLED as u32)) != 0;
            let deny_only = (entry.Attributes & (SE_GROUP_USE_FOR_DENY_ONLY as u32)) != 0;
            if enabled || !deny_only {
                return Err(io::Error::other(
                    "BUILTIN\\Administrators is still enabled in AppContainer token",
                ));
            }
        }
    }

    Ok(())
}

fn with_step(step: &str, err: io::Error) -> io::Error {
    io::Error::new(err.kind(), format!("{step}: {err}"))
}

fn spawn_and_wait(
    spec: &AppContainerSpec,
    stdio: [HANDLE; 3],
    after_spawn: Option<Box<dyn FnOnce()>>,
) -> io::Result<AppContainerOutcome> {
    let (user_sid, user_sid_text) = current_user_sid().map_err(|e| with_step("current_user_sid", e))?;
    let profile = AppContainerProfile::create().map_err(|e| with_step("create_profile", e))?;

    let mut acl_grants = AclGrants::new(&profile.sid_string).map_err(|e| with_step("acl_new", e))?;
    for dir in &spec.read_only_dirs {
        let norm = normalize_acl_path(dir).map_err(|e| with_step("norm_ro", e))?;
        acl_grants.grant(norm, Some(user_sid.raw()), RX_MASK).map_err(|e| with_step("grant_ro", e))?;
    }
    for dir in &spec.runtime_dirs {
        let norm = normalize_acl_path(dir).map_err(|e| with_step("norm_rt", e))?;
        acl_grants
            .grant_runtime(norm)
            .map_err(|e| with_step("grant_rt", e))?;
    }
    for dir in &spec.read_write_dirs {
        let norm = normalize_acl_path(dir).map_err(|e| with_step("norm_rw", e))?;
        acl_grants.grant(norm, Some(user_sid.raw()), MODIFY_MASK).map_err(|e| with_step("grant_rw", e))?;
    }

    let sd = security_descriptor(&format!(
        "D:(A;;GA;;;{user_sid_text})(A;;GA;;;{})S:(ML;;NW;;;LW)",
        profile.sid_string
    ))
    .map_err(|e| with_step("security_descriptor", e))?;
    let sa = security_attrs(&sd, false);
    let token = lua_restricted_token(&sd).map_err(|e| with_step("lua_token", e))?;
    let mut desktop = PrivateDesktop::new(&sa).map_err(|e| with_step("private_desktop", e))?;
    let job = create_sandbox_job(spec.memory_limit_bytes).map_err(|e| with_step("create_job", e))?;
    let jobs = [job.as_raw_handle()];

    let mut sec_caps = SECURITY_CAPABILITIES {
        AppContainerSid: profile.sid,
        Capabilities: null_mut(),
        CapabilityCount: 0,
        Reserved: 0,
    };

    let mut attrs = AttributeList::new(3).map_err(|e| with_step("attr_list_new", e))?;
    attrs
        .update(
            PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
            (&raw mut sec_caps).cast(),
            size_of_val(&sec_caps),
        )
        .map_err(|e| with_step("attr_sec_caps", e))?;
    attrs
        .update(
            PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
            stdio.as_ptr().cast(),
            size_of_val(&stdio),
        )
        .map_err(|e| with_step("attr_handle_list", e))?;
    attrs
        .update(
            PROC_THREAD_ATTRIBUTE_JOB_LIST,
            jobs.as_ptr().cast(),
            size_of_val(&jobs),
        )
        .map_err(|e| with_step("attr_job_list", e))?;

    let mut startup: STARTUPINFOEXW = unsafe { zeroed() };
    startup.StartupInfo.cb = size_of_val(&startup) as u32;
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = stdio[0];
    startup.StartupInfo.hStdOutput = stdio[1];
    startup.StartupInfo.hStdError = stdio[2];
    startup.StartupInfo.lpDesktop = desktop.lp_desktop_ptr();
    startup.lpAttributeList = attrs.0.as_mut_ptr().cast();

    let exe_w = wide(&spec.executable)?;
    let mut cmd_w = wide(&spec.command_line)?;
    let cwd_w = wide(&spec.cwd)?;
    let sandbox_local = spec
        .read_write_dirs
        .first()
        .map(PathBuf::as_path)
        .unwrap_or(&spec.cwd);
    let env_block = build_unicode_env_block(&spec.env, sandbox_local)?;

    let mut child: PROCESS_INFORMATION = unsafe { zeroed() };
    unsafe {
        check(CreateProcessAsUserW(
            token.as_raw_handle(),
            exe_w.as_ptr(),
            cmd_w.as_mut_ptr(),
            &sa,
            &sa,
            1,
            CREATE_NO_WINDOW
                | CREATE_SUSPENDED
                | EXTENDED_STARTUPINFO_PRESENT
                | CREATE_UNICODE_ENVIRONMENT,
            env_block.as_ptr().cast(),
            cwd_w.as_ptr(),
            &startup.StartupInfo,
            &mut child,
        ))
        .map_err(|e| with_step("CreateProcessAsUserW", e))?;
    }
    let process = unsafe { OwnedHandle::from_raw_handle(child.hProcess) };
    let thread = unsafe { OwnedHandle::from_raw_handle(child.hThread) };

    if let Err(err) = verify_appcontainer_child(process.as_raw_handle(), job.as_raw_handle(), profile.sid)
    {
        unsafe {
            let _ = TerminateProcess(process.as_raw_handle(), 1);
            let _ = TerminateJobObject(job.as_raw_handle(), 1);
        }
        return Err(err);
    }

    if let Some(cb) = after_spawn {
        cb();
    }

    if unsafe { ResumeThread(thread.as_raw_handle()) } == u32::MAX {
        let err = io::Error::last_os_error();
        unsafe {
            let _ = TerminateJobObject(job.as_raw_handle(), 1);
        }
        return Err(err);
    }

    let wait_ms = if spec.timeout_ms == 0 {
        INFINITE
    } else {
        spec.timeout_ms
    };
    let wait_rc = unsafe { WaitForSingleObject(process.as_raw_handle(), wait_ms) };
    if wait_rc == WAIT_TIMEOUT {
        unsafe {
            let _ = TerminateJobObject(job.as_raw_handle(), 124);
            let _ = WaitForSingleObject(process.as_raw_handle(), 5_000);
        }
        return Ok(AppContainerOutcome {
            exit_code: 124,
            timed_out: true,
            profile_name: profile.name.clone(),
            desktop_isolation: desktop.tier.as_str(),
        });
    }
    if wait_rc != WAIT_OBJECT_0 {
        let err = io::Error::last_os_error();
        unsafe {
            let _ = TerminateJobObject(job.as_raw_handle(), 1);
        }
        return Err(err);
    }

    let mut exit_code = 0u32;
    unsafe { check(GetExitCodeProcess(process.as_raw_handle(), &mut exit_code))? };
    // Ensure any detached grandchildren in the Job Object are terminated before ACL revoke.
    unsafe {
        let _ = TerminateJobObject(job.as_raw_handle(), exit_code);
    }
    Ok(AppContainerOutcome {
        exit_code,
        timed_out: false,
        profile_name: profile.name.clone(),
        desktop_isolation: desktop.tier.as_str(),
    })
}

/// Run a sandboxed adapter inheriting the current process's stdin/stdout/stderr pipes.
pub fn run_inherited_stdio(spec: &AppContainerSpec) -> io::Result<AppContainerOutcome> {
    let streams = [
        dup_inheritable(unsafe { GetStdHandle(STD_INPUT_HANDLE) })?,
        dup_inheritable(unsafe { GetStdHandle(STD_OUTPUT_HANDLE) })?,
        dup_inheritable(unsafe { GetStdHandle(STD_ERROR_HANDLE) })?,
    ];
    let raw = streams.each_ref().map(AsRawHandle::as_raw_handle);
    spawn_and_wait(spec, raw, None)
}

fn create_pipe_pair(inherit_read: bool, inherit_write: bool) -> io::Result<(OwnedHandle, OwnedHandle)> {
    let mut r = null_mut();
    let mut w = null_mut();
    let sa = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: null_mut(),
        bInheritHandle: 1,
    };
    unsafe {
        check(CreatePipe(&mut r, &mut w, &sa, 0))?;
        let rh = OwnedHandle::from_raw_handle(r);
        let wh = OwnedHandle::from_raw_handle(w);
        if !inherit_read {
            check(SetHandleInformation(rh.as_raw_handle(), HANDLE_FLAG_INHERIT, 0))?;
        }
        if !inherit_write {
            check(SetHandleInformation(wh.as_raw_handle(), HANDLE_FLAG_INHERIT, 0))?;
        }
        Ok((rh, wh))
    }
}

/// Live fail-closed kernel self-test verifying AppContainer creation, Low IL,
/// non-elevation, Administrators disabled, Job containment, and loopback `WSAEACCES`.
pub fn probe_windows_appcontainer(
    python_exe: &Path,
    runtime_dirs: &[PathBuf],
) -> (bool, String) {
    let probe_root =
        std::env::temp_dir().join(format!("yoao-ac-probe-{}", uuid::Uuid::new_v4().simple()));
    let pkg_dir = probe_root.join("pkg");
    let out_dir = probe_root.join("out");
    if let Err(err) = std::fs::create_dir_all(&pkg_dir).and_then(|_| std::fs::create_dir_all(&out_dir))
    {
        return (false, format!("probe temp dir failed: {err}"));
    }

    let listener = match TcpListener::bind("127.0.0.1:0") {
        Ok(l) => l,
        Err(err) => {
            let _ = std::fs::remove_dir_all(&probe_root);
            return (false, format!("probe loopback bind failed: {err}"));
        }
    };
    let port = match listener.local_addr() {
        Ok(addr) => addr.port(),
        Err(err) => {
            let _ = std::fs::remove_dir_all(&probe_root);
            return (false, format!("probe local_addr failed: {err}"));
        }
    };
    let _ = listener.set_nonblocking(true);
    let stop_accept = Arc::new(AtomicBool::new(false));
    let saw_hit = Arc::new(AtomicBool::new(false));
    let stop_bg = Arc::clone(&stop_accept);
    let hit_bg = Arc::clone(&saw_hit);
    let accept_thread = thread::spawn(move || {
        while !stop_bg.load(Ordering::Relaxed) {
            match listener.accept() {
                Ok((_stream, _)) => {
                    hit_bg.store(true, Ordering::SeqCst);
                    break;
                }
                Err(ref e) if e.kind() == io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(10));
                }
                Err(_) => break,
            }
        }
    });

    let script = pkg_dir.join("probe.py");
    let code = format!(
        concat!(
            "import socket, sys\n",
            "# 1. External TCP must fail immediately with WSAEACCES (10013) due to zero capabilities.\n",
            "try:\n",
            "    s = socket.create_connection(('1.1.1.1', 80), timeout=1.0)\n",
            "    s.close()\n",
            "    print('EXT_ALLOWED')\n",
            "    sys.exit(2)\n",
            "except OSError as exc:\n",
            "    if getattr(exc, 'winerror', None) != 10013:\n",
            "        print(f'EXT_UNEXPECTED:{{type(exc).__name__}}:{{getattr(exc, \"winerror\", None)}}:{{exc}}')\n",
            "        sys.exit(3)\n",
            "# 2. Loopback TCP to live host listener must never connect (WSAEACCES 10013 or WFP silent drop TimeoutError/10060).\n",
            "try:\n",
            "    s = socket.create_connection(('127.0.0.1', {port}), timeout=0.6)\n",
            "    s.close()\n",
            "    print('LO_ALLOWED')\n",
            "    sys.exit(4)\n",
            "except TimeoutError:\n",
            "    pass\n",
            "except OSError as exc:\n",
            "    if getattr(exc, 'winerror', None) not in (10013, 10060):\n",
            "        print(f'LO_UNEXPECTED:{{type(exc).__name__}}:{{getattr(exc, \"winerror\", None)}}:{{exc}}')\n",
            "        sys.exit(5)\n",
            "print('PROBE_OK_ISOLATED')\n",
            "sys.exit(0)\n",
        ),
        port = port,
    );
    if let Err(err) = std::fs::write(&script, code) {
        stop_accept.store(true, Ordering::SeqCst);
        let _ = accept_thread.join();
        let _ = std::fs::remove_dir_all(&probe_root);
        return (false, format!("probe script write failed: {err}"));
    }

    let mut env = BTreeMap::new();
    let sys_root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".to_string());
    env.insert("SYSTEMROOT".into(), sys_root.clone());
    env.insert("WINDIR".into(), sys_root.clone());
    env.insert(
        "PATH".into(),
        format!(
            "{};{}\\System32",
            python_exe.parent().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default(),
            sys_root
        ),
    );
    env.insert("TEMP".into(), out_dir.to_string_lossy().into_owned());
    env.insert("TMP".into(), out_dir.to_string_lossy().into_owned());
    env.insert("PYTHONUTF8".into(), "1".into());
    env.insert("PYTHONDONTWRITEBYTECODE".into(), "1".into());

    let cmd = format!(
        "\"{}\" -IB -S \"{}\"",
        python_exe.display(),
        script.display()
    );
    let spec = AppContainerSpec {
        executable: python_exe.to_path_buf(),
        command_line: cmd,
        cwd: pkg_dir.clone(),
        read_only_dirs: vec![pkg_dir],
        read_write_dirs: vec![out_dir],
        runtime_dirs: runtime_dirs.to_vec(),
        env,
        timeout_ms: 8_000,
        memory_limit_bytes: 512 * 1024 * 1024,
    };

    let result = (|| -> io::Result<(AppContainerOutcome, String, String)> {
        let (in_r, in_w) = create_pipe_pair(true, false)?;
        let (out_r, out_w) = create_pipe_pair(false, true)?;
        let (err_r, err_w) = create_pipe_pair(false, true)?;
        drop(in_w);
        let raw = [in_r.as_raw_handle(), out_w.as_raw_handle(), err_w.as_raw_handle()];
        let close_child_ends = Box::new(move || {
            drop(in_r);
            drop(out_w);
            drop(err_w);
        });
        let out_thread = thread::spawn(move || {
            let mut file = std::fs::File::from(out_r);
            let mut buf = String::new();
            let _ = file.read_to_string(&mut buf);
            buf
        });
        let err_thread = thread::spawn(move || {
            let mut file = std::fs::File::from(err_r);
            let mut buf = String::new();
            let _ = file.read_to_string(&mut buf);
            buf
        });
        let outcome = spawn_and_wait(&spec, raw, Some(close_child_ends))?;
        let stdout = out_thread.join().unwrap_or_default();
        let stderr = err_thread.join().unwrap_or_default();
        Ok((outcome, stdout, stderr))
    })();

    stop_accept.store(true, Ordering::SeqCst);
    let _ = accept_thread.join();
    let _ = std::fs::remove_dir_all(&probe_root);

    match result {
        Ok((outcome, stdout, stderr)) => {
            if saw_hit.load(Ordering::SeqCst) {
                return (false, "AppContainer child reached host loopback listener".into());
            }
            if outcome.timed_out {
                return (false, "AppContainer probe timed out".into());
            }
            if outcome.exit_code == 0 && stdout.contains("PROBE_OK_ISOLATED") {
                (
                    true,
                    format!("ok:desktop_isolation={}", outcome.desktop_isolation),
                )
            } else {
                (
                    false,
                    format!(
                        "probe exited code={} stdout={:?} stderr={:?}",
                        outcome.exit_code,
                        stdout.trim(),
                        stderr.trim()
                    ),
                )
            }
        }
        Err(err) => (false, format!("AppContainer probe failed: {err}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    #[test]
    fn dacl_check_accepts_split_program_files_and_rejects_inherit_only_or_deny() {
        let program_files =
            PathBuf::from(std::env::var("ProgramFiles").unwrap_or_else(|_| r"C:\Program Files".into()));
        assert!(dacl_grants_all_app_packages_rx(&program_files).unwrap());

        let dir = std::env::temp_dir().join(format!(
            "yoao-dacl-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let icacls = |args: &[&str]| {
            let status = Command::new("icacls").arg(&dir).args(args).status().unwrap();
            assert!(status.success(), "icacls {:?} failed", args);
        };
        let (_, user_sid) = current_user_sid().unwrap();
        let owner_grant = format!("*{user_sid}:(OI)(CI)F");
        icacls(&["/inheritance:r", "/grant:r", &owner_grant]);
        icacls(&["/grant", "*S-1-15-2-1:(OI)(CI)(IO)RX"]);
        assert!(!dacl_grants_all_app_packages_rx(&dir).unwrap());

        icacls(&["/grant", "*S-1-15-2-1:(RX)"]);
        assert!(dacl_grants_all_app_packages_rx(&dir).unwrap());

        icacls(&["/deny", "*S-1-15-2-1:(OI)(CI)RX"]);
        assert!(!dacl_grants_all_app_packages_rx(&dir).unwrap());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
