use std::io;
use std::mem::{size_of, zeroed};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::os::windows::process::{ChildExt, CommandExt};
use std::process::{Child, Command};
use std::ptr::{null, null_mut};
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{
    DuplicateHandle, GetLastError, SetLastError, ERROR_ALREADY_EXISTS, HANDLE, WAIT_OBJECT_0,
};
use windows_sys::Win32::Foundation::{
    SetHandleInformation, HANDLE_FLAG_INHERIT, INVALID_HANDLE_VALUE,
};
use windows_sys::Win32::System::Console::{
    GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
};
use windows_sys::Win32::System::JobObjects::{
    AssignProcessToJobObject, CreateJobObjectW, IsProcessInJob,
    JobObjectBasicAccountingInformation, JobObjectExtendedLimitInformation, OpenJobObjectW,
    QueryInformationJobObject, SetInformationJobObject, TerminateJobObject,
    JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::SystemServices::{JOB_OBJECT_QUERY, JOB_OBJECT_TERMINATE};
use windows_sys::Win32::System::Threading::{
    CreateEventW, GetCurrentProcess, OpenEventW, OpenProcess, ResumeThread, SetEvent,
    WaitForMultipleObjects, WaitForSingleObject, CREATE_NEW_PROCESS_GROUP, CREATE_SUSPENDED,
    EVENT_MODIFY_STATE, INFINITE, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
};

use crate::receipt::ManagedProcessReceipt;
use crate::SupervisorError;

pub(super) struct Job(OwnedHandle);

fn job_name(launch: &str, service: &str) -> Vec<u16> {
    format!("Local\\YOAO.{launch}.{service}\0")
        .encode_utf16()
        .collect()
}

fn owned(handle: HANDLE) -> io::Result<OwnedHandle> {
    if handle.is_null() {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
}

fn checked(result: i32) -> io::Result<()> {
    if result == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

impl Job {
    pub(super) fn spawn(
        command: &mut Command,
        launch: &str,
        service: &str,
    ) -> Result<(Child, Self), SupervisorError> {
        let name = job_name(launch, service);
        unsafe { SetLastError(0) };
        let job = Self(owned(unsafe { CreateJobObjectW(null(), name.as_ptr()) })?);
        if unsafe { GetLastError() } == ERROR_ALREADY_EXISTS {
            return Err(SupervisorError::IdentityLocked(format!(
                "Windows job for {service} is still in use"
            )));
        }
        let mut limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { zeroed() };
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        checked(unsafe {
            SetInformationJobObject(
                job.0.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                (&raw const limits).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        })?;
        // Command redirects the service's standard streams but also passes
        // inheritable handles. The caller must see EOF as soon as this CLI exits.
        for stream in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
            let handle = unsafe { GetStdHandle(stream) };
            if !handle.is_null() && handle != INVALID_HANDLE_VALUE {
                checked(unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0) })?;
            }
        }
        let mut child = command
            .creation_flags(CREATE_NEW_PROCESS_GROUP | CREATE_SUSPENDED)
            .spawn()?;
        if unsafe { AssignProcessToJobObject(job.0.as_raw_handle(), child.as_raw_handle()) } == 0 {
            let err = io::Error::last_os_error();
            child.kill()?;
            child.wait()?;
            return Err(SupervisorError::StartupFailed(format!(
                "cannot assign {service} to Windows Job Object: {err}"
            )));
        }
        if unsafe { ResumeThread(child.main_thread_handle().as_raw_handle()) } != 1 {
            let err = io::Error::last_os_error();
            job.stop(2000)?;
            return Err(SupervisorError::StartupFailed(format!(
                "cannot resume {service} in Windows Job Object: {err}"
            )));
        }
        Ok((child, job))
    }

    // The CLI exits after publishing the receipt. Keep only a non-inheritable,
    // zero-access reference in the service root; its exit kills any descendants.
    pub(super) fn bind_lifetime(&self, root: &Child) -> io::Result<()> {
        let mut lease = null_mut();
        checked(unsafe {
            DuplicateHandle(
                GetCurrentProcess(),
                self.0.as_raw_handle(),
                root.as_raw_handle(),
                &mut lease,
                0,
                0,
                0,
            )
        })
    }

    pub(super) fn stop(&self, timeout_ms: u64) -> io::Result<bool> {
        checked(unsafe { TerminateJobObject(self.0.as_raw_handle(), 1) })?;
        let started = Instant::now();
        loop {
            let mut info: JOBOBJECT_BASIC_ACCOUNTING_INFORMATION = unsafe { zeroed() };
            checked(unsafe {
                QueryInformationJobObject(
                    self.0.as_raw_handle(),
                    JobObjectBasicAccountingInformation,
                    (&raw mut info).cast(),
                    size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                    null_mut(),
                )
            })?;
            if info.ActiveProcesses == 0 {
                return Ok(true);
            }
            if started.elapsed() >= Duration::from_millis(timeout_ms) {
                return Ok(false);
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

fn require_member(job: &OwnedHandle, process: HANDLE) -> Result<(), SupervisorError> {
    let mut member = 0;
    checked(unsafe { IsProcessInJob(process, job.as_raw_handle(), &mut member) })?;
    if member == 0 {
        return Err(SupervisorError::IdentityLocked(
            "process does not belong to the expected Windows job".into(),
        ));
    }
    Ok(())
}

// pg_ctl exits after startup. Keep the job lease in this process until the
// verified postmaster exits or down requests a checkpoint and fast shutdown.
pub(super) fn run_postgres(
    pg_ctl: &std::path::Path,
    args: &[String],
) -> Result<(), SupervisorError> {
    let launch = std::env::var("YOAO_SUPERVISOR_LAUNCH_ID")
        .map_err(|_| SupervisorError::PlanValidation("missing supervisor launch".into()))?;
    let data = std::env::var_os("PGDATA")
        .ok_or_else(|| SupervisorError::PlanValidation("missing PGDATA".into()))?;
    let name = job_name(&launch, "postgres");
    // Holding a job handle here would defeat kill-on-close if up died
    // before assigning the lifetime lease to this process.
    let check_member = |process| {
        let job = owned(unsafe { OpenJobObjectW(JOB_OBJECT_QUERY, 0, name.as_ptr()) })?;
        require_member(&job, process)
    };
    check_member(unsafe { GetCurrentProcess() })?;
    let stop_name = job_name(&launch, "postgres.stop");
    let stop = owned(unsafe { CreateEventW(null(), 1, 0, stop_name.as_ptr()) })?;
    let status = Command::new(pg_ctl).args(args).status()?;
    if !status.success() {
        return Err(SupervisorError::StartupFailed(format!(
            "pg_ctl start: {status}"
        )));
    }
    let pid_file = std::path::Path::new(&data).join("postmaster.pid");
    let mut first_line = String::new();
    io::BufRead::read_line(
        &mut io::BufReader::new(std::fs::File::open(pid_file)?),
        &mut first_line,
    )?;
    let pid = first_line
        .trim()
        .parse::<u32>()
        .map_err(|_| SupervisorError::StartupFailed("invalid postmaster PID".into()))?;
    let server = owned(unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            0,
            pid,
        )
    })?;
    check_member(server.as_raw_handle())?;
    let handles = [server.as_raw_handle(), stop.as_raw_handle()];
    match unsafe { WaitForMultipleObjects(2, handles.as_ptr(), 0, INFINITE) } {
        WAIT_OBJECT_0 => Err(SupervisorError::StartupFailed("postmaster exited".into())),
        value if value == WAIT_OBJECT_0 + 1 => {
            let status = Command::new(pg_ctl)
                .args(["stop", "-w", "-m", "fast"])
                .status()?;
            if !status.success() {
                return Err(SupervisorError::StartupFailed(format!(
                    "pg_ctl stop: {status}"
                )));
            }
            Ok(())
        }
        _ => Err(io::Error::last_os_error().into()),
    }
}

pub(super) fn stop_owned(
    rec: &ManagedProcessReceipt,
    timeout_ms: u64,
) -> Result<bool, SupervisorError> {
    let name = job_name(&rec.launch_id, &rec.name);
    let job = Job(owned(unsafe {
        OpenJobObjectW(JOB_OBJECT_QUERY | JOB_OBJECT_TERMINATE, 0, name.as_ptr())
    })?);
    let root = owned(unsafe {
        OpenProcess(
            PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
            0,
            rec.pid,
        )
    })?;
    require_member(&job.0, root.as_raw_handle())?;
    let started = Instant::now();
    if rec.name == "postgres" {
        let stop_name = job_name(&rec.launch_id, "postgres.stop");
        if let Ok(stop) = owned(unsafe { OpenEventW(EVENT_MODIFY_STATE, 0, stop_name.as_ptr()) }) {
            checked(unsafe { SetEvent(stop.as_raw_handle()) })?;
            let grace = u32::try_from(timeout_ms.saturating_sub(500)).unwrap_or(INFINITE - 1);
            unsafe { WaitForSingleObject(root.as_raw_handle(), grace) };
        }
    }
    Ok(job.stop(timeout_ms.saturating_sub(started.elapsed().as_millis() as u64))?)
}
