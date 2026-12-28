//! Windows built-in services: a second access check for files, a private desktop,
//! and a job whose last handle stays in the trusted, single-threaded launcher.
use std::ffi::{c_void, OsStr};
use std::io;
use std::mem::{size_of, size_of_val, zeroed};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::Path;
use std::ptr::{null, null_mut};

use windows_sys::Win32::Foundation::{
    DuplicateHandle, LocalFree, DUPLICATE_SAME_ACCESS, GENERIC_ALL, HANDLE, WAIT_OBJECT_0,
};
use windows_sys::Win32::Security::Authorization::{
    ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
    ConvertStringSidToSidW, SDDL_REVISION_1,
};
use windows_sys::Win32::Security::{
    CreateRestrictedToken, EqualSid, GetLengthSid, GetSecurityDescriptorDacl, GetTokenInformation,
    IsTokenRestricted, SetTokenInformation, TokenDefaultDacl, TokenElevation, TokenIntegrityLevel,
    TokenRestrictedSids, TokenUser, DISABLE_MAX_PRIVILEGE, LUA_TOKEN, PSID, SECURITY_ATTRIBUTES,
    SID_AND_ATTRIBUTES, TOKEN_DEFAULT_DACL, TOKEN_DUPLICATE, TOKEN_GROUPS, TOKEN_INFORMATION_CLASS,
    TOKEN_MANDATORY_LABEL, TOKEN_QUERY, TOKEN_USER,
};
use windows_sys::Win32::Security::{TOKEN_ADJUST_DEFAULT, TOKEN_ASSIGN_PRIMARY};
use windows_sys::Win32::Storage::FileSystem::CreateDirectoryW;
use windows_sys::Win32::System::Console::{
    GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
};
use windows_sys::Win32::System::JobObjects::{
    CreateJobObjectW, IsProcessInJob, JobObjectExtendedLimitInformation, SetInformationJobObject,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::StationsAndDesktops::{
    CloseDesktop, CloseWindowStation, CreateDesktopW, CreateWindowStationW,
    GetProcessWindowStation, GetUserObjectInformationW, SetProcessWindowStation, HDESK, HWINSTA,
    UOI_NAME,
};
use windows_sys::Win32::System::SystemServices::SE_GROUP_INTEGRITY;
use windows_sys::Win32::System::Threading::{
    CreateProcessAsUserW, DeleteProcThreadAttributeList, GetCurrentProcess, GetExitCodeProcess,
    InitializeProcThreadAttributeList, OpenProcessToken, ResumeThread, UpdateProcThreadAttribute,
    WaitForSingleObject, CREATE_NO_WINDOW, CREATE_SUSPENDED, EXTENDED_STARTUPINFO_PRESENT,
    INFINITE, PROCESS_INFORMATION, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
    PROC_THREAD_ATTRIBUTE_JOB_LIST, STARTF_USESTDHANDLES, STARTUPINFOEXW,
};

// Resource-manager SIDs are restricting SIDs, not Windows accounts or groups.
const RUNTIME: &str = "S-1-9-1498366287-1";
const ROLE_PREFIX: &str = "S-1-9-1498366287-2-";
const MEDIUM: &str = "S-1-16-8192";
const RESTRICTED_CODE: &str = "S-1-5-12";

fn wide(text: impl AsRef<OsStr>) -> io::Result<Vec<u16>> {
    let mut value: Vec<_> = text.as_ref().encode_wide().collect();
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
        unsafe { LocalFree(self.0) };
    }
}

fn sid_text(sid: PSID) -> io::Result<String> {
    let mut raw = null_mut();
    unsafe {
        check(ConvertSidToStringSidW(sid, &mut raw))?;
        let _allocation = Local(raw.cast());
        let n = (0..).find(|i| *raw.add(*i) == 0).unwrap();
        Ok(String::from_utf16_lossy(std::slice::from_raw_parts(raw, n)))
    }
}

pub(crate) struct Sid(Local);
impl Sid {
    fn parse(text: &str) -> io::Result<Self> {
        let mut sid = null_mut();
        unsafe { check(ConvertStringSidToSidW(wide(text)?.as_ptr(), &mut sid))? };
        Ok(Self(Local(sid)))
    }

    pub(crate) fn role([a, b, c, d]: [u32; 4]) -> io::Result<Self> {
        Self::parse(&format!("{ROLE_PREFIX}{a}-{b}-{c}-{d}"))
    }

    fn raw(&self) -> PSID {
        self.0 .0
    }

    pub(crate) fn matches(&self, other: PSID) -> bool {
        unsafe { EqualSid(self.raw(), other) != 0 }
    }

    fn entry(&self) -> SID_AND_ATTRIBUTES {
        SID_AND_ATTRIBUTES {
            Sid: self.raw(),
            Attributes: 0,
        }
    }
}

fn token(process: HANDLE, access: u32) -> io::Result<OwnedHandle> {
    let mut raw = null_mut();
    unsafe {
        check(OpenProcessToken(process, access, &mut raw))?;
        Ok(OwnedHandle::from_raw_handle(raw))
    }
}

// Token user, groups and mandatory label point back into the aligned buffer.
fn info(handle: HANDLE, kind: TOKEN_INFORMATION_CLASS) -> io::Result<Vec<usize>> {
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

fn current_user() -> io::Result<String> {
    let source = token(unsafe { GetCurrentProcess() }, TOKEN_QUERY)?;
    let user = info(source.as_raw_handle(), TokenUser)?;
    sid_text(unsafe { (*user.as_ptr().cast::<TOKEN_USER>()).User.Sid })
}

fn restricting_role(handle: HANDLE) -> io::Result<Option<Sid>> {
    if unsafe { IsTokenRestricted(handle) } == 0 {
        return Ok(None);
    }
    let data = info(handle, TokenRestrictedSids)?;
    let groups = data.as_ptr().cast::<TOKEN_GROUPS>();
    let entries = unsafe {
        std::slice::from_raw_parts(
            (&raw const (*groups).Groups).cast::<SID_AND_ATTRIBUTES>(),
            (*groups).GroupCount as usize,
        )
    };
    for entry in entries {
        let name = sid_text(entry.Sid)?;
        if name.starts_with(ROLE_PREFIX) {
            return Sid::parse(&name).map(Some);
        }
    }
    Ok(None)
}

pub(crate) fn active_role() -> io::Result<Option<Sid>> {
    let source = token(unsafe { GetCurrentProcess() }, TOKEN_QUERY)?;
    restricting_role(source.as_raw_handle())
}

pub(crate) fn role_descriptor(role: &Sid, directory: bool, writable: bool) -> io::Result<Vec<u16>> {
    let user = current_user()?;
    let sid = sid_text(role.raw())?;
    let flags = if directory { "OICI" } else { "" };
    let access = if writable {
        "FA"
    } else if directory {
        "FRFX"
    } else {
        "FR"
    };
    wide(format!(
        "O:{user}D:P(A;{flags};FA;;;{user})(A;{flags};{access};;;{sid})"
    ))
}

fn descriptor(sddl: &[u16]) -> io::Result<Local> {
    let mut sd = null_mut();
    unsafe {
        check(ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl.as_ptr(),
            SDDL_REVISION_1,
            &mut sd,
            null_mut(),
        ))?;
    }
    Ok(Local(sd))
}

fn security(sd: &Local) -> SECURITY_ATTRIBUTES {
    SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: sd.0,
        bInheritHandle: 0,
    }
}

fn create_directory(path: &Path, role: Sid, writable: bool) -> io::Result<()> {
    let sd = descriptor(&role_descriptor(&role, true, writable)?)?;
    unsafe { check(CreateDirectoryW(wide(path)?.as_ptr(), &security(&sd))) }
}

/// Only a new installation directory may receive the shared read/execute grant.
pub fn create_runtime_dir(path: &Path) -> io::Result<()> {
    create_directory(path, Sid::parse(RUNTIME)?, false)
}

pub fn create_role_dir(path: &Path, role: [u32; 4]) -> io::Result<()> {
    create_directory(path, Sid::role(role)?, true)
}

fn reduced_token(role: &Sid, sd: &Local, shared_station: bool) -> io::Result<OwnedHandle> {
    let source = token(
        unsafe { GetCurrentProcess() },
        TOKEN_QUERY | TOKEN_DUPLICATE | TOKEN_ADJUST_DEFAULT | TOKEN_ASSIGN_PRIMARY,
    )?;
    let admin = Sid::parse("S-1-5-32-544")?;
    let users = Sid::parse("S-1-5-32-545")?;
    let everyone = Sid::parse("S-1-1-0")?;
    let runtime = Sid::parse(RUNTIME)?;
    let restricted = if shared_station {
        Some(Sid::parse(RESTRICTED_CODE)?)
    } else {
        None
    };
    let mut allowed = vec![
        role.entry(),
        runtime.entry(),
        users.entry(),
        everyone.entry(),
    ];
    if let Some(ref rc) = restricted {
        allowed.push(rc.entry());
    }
    let mut raw = null_mut();
    unsafe {
        check(CreateRestrictedToken(
            source.as_raw_handle(),
            DISABLE_MAX_PRIVILEGE | LUA_TOKEN,
            1,
            &admin.entry(),
            0,
            null(),
            allowed.len() as u32,
            allowed.as_ptr(),
            &mut raw,
        ))?;
        let reduced = OwnedHandle::from_raw_handle(raw);
        let medium = Sid::parse(MEDIUM)?;
        let mut label = TOKEN_MANDATORY_LABEL {
            Label: medium.entry(),
        };
        label.Label.Attributes = SE_GROUP_INTEGRITY as u32;
        check(SetTokenInformation(
            raw,
            TokenIntegrityLevel,
            (&raw const label).cast(),
            size_of_val(&label) as u32 + GetLengthSid(medium.raw()),
        ))?;
        // In Session 0 the elevated parent's default ACL can deny the child its own pipes.
        let (mut present, mut defaulted, mut acl) = (0, 0, null_mut());
        check(GetSecurityDescriptorDacl(
            sd.0,
            &mut present,
            &mut acl,
            &mut defaulted,
        ))?;
        if present == 0 || acl.is_null() {
            return Err(io::Error::other("missing role default DACL"));
        }
        let default = TOKEN_DEFAULT_DACL { DefaultDacl: acl };
        check(SetTokenInformation(
            raw,
            TokenDefaultDacl,
            (&raw const default).cast(),
            size_of_val(&default) as u32,
        ))?;
        Ok(reduced)
    }
}

fn current_station_name(station: HWINSTA) -> io::Result<String> {
    let mut needed = 0u32;
    unsafe {
        GetUserObjectInformationW(station, UOI_NAME, null_mut(), 0, &mut needed);
    }
    if needed == 0 {
        return Err(io::Error::last_os_error());
    }
    let mut buf = vec![0u16; (needed as usize).div_ceil(size_of::<u16>())];
    unsafe {
        check(GetUserObjectInformationW(
            station,
            UOI_NAME,
            buf.as_mut_ptr().cast(),
            (buf.len() * size_of::<u16>()) as u32,
            &mut needed,
        ))?;
    }
    let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    Ok(String::from_utf16_lossy(&buf[..len]))
}

struct Desktop {
    station: HWINSTA,
    desktop: HDESK,
    name: Vec<u16>,
    shared_station: bool,
}

impl Desktop {
    fn new(sa: &SECURITY_ATTRIBUTES) -> io::Result<Self> {
        let station_name = format!("YOAO-{}", uuid::Uuid::new_v4());
        unsafe {
            let previous = GetProcessWindowStation();
            if previous.is_null() {
                return Err(io::Error::last_os_error());
            }
            let station = CreateWindowStationW(wide(&station_name)?.as_ptr(), 0, GENERIC_ALL, sa);
            if !station.is_null() {
                let mut scope = Self {
                    station,
                    desktop: null_mut(),
                    name: wide(format!("{station_name}\\Service"))?,
                    shared_station: false,
                };
                check(SetProcessWindowStation(scope.station))?;
                scope.desktop = CreateDesktopW(
                    windows_sys::core::w!("Service"),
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
            let ws_error = io::Error::last_os_error();
            if ws_error.kind() != io::ErrorKind::PermissionDenied {
                return Err(ws_error);
            }
            let current_station = current_station_name(previous)?;
            let desktop_name = format!("YOAO-{}", uuid::Uuid::new_v4());
            let desktop = CreateDesktopW(
                wide(&desktop_name)?.as_ptr(),
                null(),
                null(),
                0,
                GENERIC_ALL,
                sa,
            );
            if desktop.is_null() {
                return Err(io::Error::last_os_error());
            }
            Ok(Self {
                station: null_mut(),
                desktop,
                name: wide(format!("{current_station}\\{desktop_name}"))?,
                shared_station: true,
            })
        }
    }
}

impl Drop for Desktop {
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

/// Named pipes otherwise get the system's pipe ACL, not TokenDefaultDacl.
pub fn task_pipe() -> io::Result<(OwnedHandle, OwnedHandle)> {
    use windows_sys::Win32::Foundation::{GENERIC_READ, GENERIC_WRITE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED, OPEN_EXISTING,
        PIPE_ACCESS_DUPLEX,
    };
    use windows_sys::Win32::System::Pipes::{
        CreateNamedPipeW, SetNamedPipeHandleState, PIPE_READMODE_MESSAGE,
        PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_MESSAGE,
    };

    let role = active_role()?.ok_or_else(|| io::Error::other("missing Windows service token"))?;
    let sd = descriptor(&role_descriptor(&role, false, true)?)?;
    let name = wide(format!(r"\\.\pipe\YOAO-{}", uuid::Uuid::new_v4()))?;
    unsafe {
        let server = CreateNamedPipeW(
            name.as_ptr(),
            PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE | FILE_FLAG_OVERLAPPED,
            PIPE_TYPE_MESSAGE | PIPE_READMODE_MESSAGE | PIPE_REJECT_REMOTE_CLIENTS,
            1,
            65536,
            65536,
            0,
            &security(&sd),
        );
        if server == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        let server = OwnedHandle::from_raw_handle(server);
        let client = CreateFileW(
            name.as_ptr(),
            GENERIC_READ | GENERIC_WRITE,
            0,
            null(),
            OPEN_EXISTING,
            FILE_FLAG_OVERLAPPED,
            null_mut(),
        );
        if client == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        let client = OwnedHandle::from_raw_handle(client);
        check(SetNamedPipeHandleState(
            client.as_raw_handle(),
            &PIPE_READMODE_MESSAGE,
            null(),
            null(),
        ))?;
        Ok((server, client))
    }
}

fn job() -> io::Result<OwnedHandle> {
    unsafe {
        let raw = CreateJobObjectW(null(), null());
        if raw.is_null() {
            return Err(io::Error::last_os_error());
        }
        let job = OwnedHandle::from_raw_handle(raw);
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = zeroed();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        check(SetInformationJobObject(
            raw,
            JobObjectExtendedLimitInformation,
            (&raw const limits).cast(),
            size_of_val(&limits) as u32,
        ))?;
        Ok(job)
    }
}

fn inherit(stream: u32) -> io::Result<OwnedHandle> {
    unsafe {
        let here = GetCurrentProcess();
        let mut copy = null_mut();
        check(DuplicateHandle(
            here,
            GetStdHandle(stream),
            here,
            &mut copy,
            0,
            1,
            DUPLICATE_SAME_ACCESS,
        ))?;
        Ok(OwnedHandle::from_raw_handle(copy))
    }
}

struct Attributes(Vec<usize>);
impl Attributes {
    fn new() -> io::Result<Self> {
        let mut bytes = 0;
        unsafe { InitializeProcThreadAttributeList(null_mut(), 2, 0, &mut bytes) };
        let mut data = vec![0usize; bytes.div_ceil(size_of::<usize>())];
        unsafe {
            check(InitializeProcThreadAttributeList(
                data.as_mut_ptr().cast(),
                2,
                0,
                &mut bytes,
            ))?
        };
        Ok(Self(data))
    }

    fn add(&mut self, key: u32, handles: &[HANDLE]) -> io::Result<()> {
        unsafe {
            check(UpdateProcThreadAttribute(
                self.0.as_mut_ptr().cast(),
                0,
                key as usize,
                handles.as_ptr().cast(),
                size_of_val(handles),
                null_mut(),
                null(),
            ))
        }
    }
}

impl Drop for Attributes {
    fn drop(&mut self) {
        unsafe { DeleteProcThreadAttributeList(self.0.as_mut_ptr().cast()) };
    }
}

fn verify(process: HANDLE, job: HANDLE, role: &Sid) -> io::Result<()> {
    let mut member = 0;
    unsafe { check(IsProcessInJob(process, job, &mut member))? };
    let child = token(process, TOKEN_QUERY)?;
    let handle = child.as_raw_handle();
    let elevation = info(handle, TokenElevation)?;
    let label = info(handle, TokenIntegrityLevel)?;
    let integrity = unsafe { (*label.as_ptr().cast::<TOKEN_MANDATORY_LABEL>()).Label.Sid };
    if member == 0
        || elevation[0] != 0
        || !Sid::parse(MEDIUM)?.matches(integrity)
        || !restricting_role(handle)?.is_some_and(|sid| sid.matches(role.raw()))
    {
        return Err(io::Error::other(
            "child failed Windows role and job verification",
        ));
    }
    Ok(())
}

/// Called only in the isolated launcher, after it has replaced its environment.
pub fn run(python: &Path, command: &str, cwd: &Path, id: [u32; 4]) -> io::Result<u32> {
    let role = Sid::role(id)?;
    let sd = descriptor(&wide(format!(
        "D:P(A;;GA;;;{})(A;;GA;;;{})S:(ML;;NW;;;ME)",
        current_user()?,
        sid_text(role.raw())?
    ))?)?;
    let sa = security(&sd);
    let mut desktop = Desktop::new(&sa)?;
    let reduced = reduced_token(&role, &sd, desktop.shared_station)?;
    let job = job()?;
    let jobs = [job.as_raw_handle()];
    let streams = [
        inherit(STD_INPUT_HANDLE)?,
        inherit(STD_OUTPUT_HANDLE)?,
        inherit(STD_ERROR_HANDLE)?,
    ];
    let handles = streams.each_ref().map(AsRawHandle::as_raw_handle);
    let mut attributes = Attributes::new()?;
    attributes.add(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, &handles)?;
    attributes.add(PROC_THREAD_ATTRIBUTE_JOB_LIST, &jobs)?;
    let mut startup: STARTUPINFOEXW = unsafe { zeroed() };
    startup.StartupInfo.cb = size_of_val(&startup) as u32;
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = handles[0];
    startup.StartupInfo.hStdOutput = handles[1];
    startup.StartupInfo.hStdError = handles[2];
    startup.StartupInfo.lpDesktop = desktop.name.as_mut_ptr();
    startup.lpAttributeList = attributes.0.as_mut_ptr().cast();
    let mut child: PROCESS_INFORMATION = unsafe { zeroed() };
    unsafe {
        check(CreateProcessAsUserW(
            reduced.as_raw_handle(),
            wide(python)?.as_ptr(),
            wide(command)?.as_mut_ptr(),
            &sa,
            &sa,
            1,
            CREATE_NO_WINDOW | CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT,
            null(),
            wide(cwd)?.as_ptr(),
            &startup.StartupInfo,
            &mut child,
        ))?;
        let process = OwnedHandle::from_raw_handle(child.hProcess);
        let thread = OwnedHandle::from_raw_handle(child.hThread);
        verify(process.as_raw_handle(), jobs[0], &role)?;
        if ResumeThread(thread.as_raw_handle()) == u32::MAX {
            return Err(io::Error::last_os_error());
        }
        if WaitForSingleObject(process.as_raw_handle(), INFINITE) != WAIT_OBJECT_0 {
            return Err(io::Error::last_os_error());
        }
        let mut code = 0;
        check(GetExitCodeProcess(process.as_raw_handle(), &mut code))?;
        Ok(code)
    }
}
