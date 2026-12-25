use serde::{Deserialize, Serialize};
use std::time::{Duration, Instant};

use crate::OsError;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProcessIdentity {
    pub pid: u32,
    pub pgid: Option<u32>,
    pub start_ticks: Option<String>,
    pub exe_path: Option<String>,
    pub launch_id: Option<String>,
    pub alive: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IdentityCheck {
    AliveOwned,
    NotRunning,
    PidReused,
    Unverifiable(String),
}

/// Return a stable per-boot host identifier so app restarts are never mistaken
/// for machine reboots.
pub fn host_boot_id() -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        std::fs::read_to_string("/proc/sys/kernel/random/boot_id")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    }
    #[cfg(target_os = "macos")]
    {
        let mut tv: libc::timeval = unsafe { std::mem::zeroed() };
        let mut size = std::mem::size_of::<libc::timeval>();
        let name = b"kern.boottime\0";
        let rc = unsafe {
            libc::sysctlbyname(
                name.as_ptr() as *const libc::c_char,
                &mut tv as *mut _ as *mut libc::c_void,
                &mut size,
                std::ptr::null_mut(),
                0,
            )
        };
        if rc == 0 && tv.tv_sec > 0 {
            Some(format!("macos-boot-{}-{}", tv.tv_sec, tv.tv_usec))
        } else {
            None
        }
    }
    #[cfg(windows)]
    {
        use std::time::{SystemTime, UNIX_EPOCH};
        use windows_sys::Win32::System::SystemInformation::GetTickCount64;
        let uptime_ms = unsafe { GetTickCount64() };
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .ok()?
            .as_millis() as u64;
        // Bucket to 2-second granularity to avoid clock-jitter drift within one boot.
        let boot_bucket = (now_ms.saturating_sub(uptime_ms)) / 2000;
        Some(format!("win-boot-{boot_bucket}"))
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        None
    }
}

#[cfg(unix)]
fn reap_zombie_child(pid: u32) {
    if pid == 0 {
        return;
    }
    let mut status: libc::c_int = 0;
    unsafe {
        let _ = libc::waitpid(pid as libc::pid_t, &mut status, libc::WNOHANG);
    }
}

#[cfg(target_os = "linux")]
fn read_linux_stat(pid: u32) -> Option<(char, u32, String)> {
    let content = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let rparen = content.rfind(')')?;
    let fields: Vec<&str> = content[rparen + 2..].split_whitespace().collect();
    let state = fields.first()?.chars().next()?;
    let pgrp: u32 = fields.get(2)?.parse().ok()?;
    let start_ticks = fields.get(19)?;
    if !start_ticks.is_ascii() || !start_ticks.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some((state, pgrp, (*start_ticks).to_string()))
}

#[cfg(target_os = "linux")]
fn read_linux_launch_id(pid: u32) -> (bool, Option<String>) {
    let Ok(raw) = std::fs::read(format!("/proc/{pid}/environ")) else {
        return (false, None);
    };
    if raw.iter().all(|&b| b == 0) {
        return (false, None);
    }
    let prefix = b"YOAO_SUPERVISOR_LAUNCH_ID=";
    for entry in raw.split(|&b| b == 0) {
        if let Some(rest) = entry.strip_prefix(prefix) {
            return (true, Some(String::from_utf8_lossy(rest).into_owned()));
        }
    }
    (true, None)
}

pub fn inspect_process(pid: u32) -> ProcessIdentity {
    if pid == 0 {
        return ProcessIdentity {
            pid,
            pgid: None,
            start_ticks: None,
            exe_path: None,
            launch_id: None,
            alive: false,
        };
    }

    #[cfg(target_os = "linux")]
    {
        reap_zombie_child(pid);
        let Some((state, pgrp, start_ticks)) = read_linux_stat(pid) else {
            return ProcessIdentity {
                pid,
                pgid: None,
                start_ticks: None,
                exe_path: None,
                launch_id: None,
                alive: false,
            };
        };
        if state == 'Z' {
            return ProcessIdentity {
                pid,
                pgid: None,
                start_ticks: None,
                exe_path: None,
                launch_id: None,
                alive: false,
            };
        }
        let exe_path = std::fs::read_link(format!("/proc/{pid}/exe"))
            .ok()
            .map(|p| p.to_string_lossy().into_owned());
        let (_readable, launch_id) = read_linux_launch_id(pid);
        ProcessIdentity {
            pid,
            pgid: Some(pgrp),
            start_ticks: Some(start_ticks),
            exe_path,
            launch_id,
            alive: true,
        }
    }

    #[cfg(target_os = "macos")]
    {
        reap_zombie_child(pid);
        // Use libproc proc_pidinfo / proc_pidpath on macOS.
        #[repr(C)]
        struct ProcBsdInfo {
            pbi_flags: u32,
            pbi_status: u32,
            pbi_xstatus: u32,
            pbi_pid: u32,
            pbi_ppid: u32,
            pbi_uid: libc::uid_t,
            pbi_gid: libc::gid_t,
            pbi_ruid: libc::uid_t,
            pbi_rgid: libc::gid_t,
            pbi_svuid: libc::uid_t,
            pbi_svgid: libc::gid_t,
            rfu_1: u32,
            pbi_comm: [u8; 16],
            pbi_name: [u8; 32],
            pbi_nfiles: u32,
            pbi_pgid: u32,
            pbi_pjobc: u32,
            e_tdev: u32,
            e_tpgid: u32,
            pbi_nice: i32,
            pbi_start_tvsec: u64,
            pbi_start_tvusec: u64,
        }
        const PROC_PIDTBSDINFO: libc::c_int = 3;
        extern "C" {
            fn proc_pidinfo(
                pid: libc::c_int,
                flavor: libc::c_int,
                arg: u64,
                buffer: *mut libc::c_void,
                buffersize: libc::c_int,
            ) -> libc::c_int;
            fn proc_pidpath(
                pid: libc::c_int,
                buffer: *mut libc::c_void,
                buffersize: u32,
            ) -> libc::c_int;
        }
        let mut info: ProcBsdInfo = unsafe { std::mem::zeroed() };
        let ret = unsafe {
            proc_pidinfo(
                pid as libc::c_int,
                PROC_PIDTBSDINFO,
                0,
                &mut info as *mut _ as *mut libc::c_void,
                std::mem::size_of::<ProcBsdInfo>() as libc::c_int,
            )
        };
        if ret <= 0 {
            return ProcessIdentity {
                pid,
                pgid: None,
                start_ticks: None,
                exe_path: None,
                launch_id: None,
                alive: false,
            };
        }
        let mut path_buf = vec![0u8; 4096];
        let path_len = unsafe {
            proc_pidpath(
                pid as libc::c_int,
                path_buf.as_mut_ptr() as *mut libc::c_void,
                path_buf.len() as u32,
            )
        };
        let exe_path = if path_len > 0 {
            Some(String::from_utf8_lossy(&path_buf[..path_len as usize]).into_owned())
        } else {
            None
        };
        ProcessIdentity {
            pid,
            pgid: Some(info.pbi_pgid),
            start_ticks: Some(format!("{}.{}", info.pbi_start_tvsec, info.pbi_start_tvusec)),
            exe_path,
            launch_id: None,
            alive: true,
        }
    }

    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{CloseHandle, FILETIME, STILL_ACTIVE};
        use windows_sys::Win32::System::Threading::{
            GetExitCodeProcess, GetProcessTimes, OpenProcess, QueryFullProcessImageNameW,
            PROCESS_QUERY_LIMITED_INFORMATION,
        };

        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if handle.is_null() {
            return ProcessIdentity {
                pid,
                pgid: None,
                start_ticks: None,
                exe_path: None,
                launch_id: None,
                alive: false,
            };
        }

        let mut exit_code = 0u32;
        let alive = unsafe { GetExitCodeProcess(handle, &mut exit_code) != 0 && exit_code == STILL_ACTIVE as u32 };
        if !alive {
            unsafe {
                CloseHandle(handle);
            }
            return ProcessIdentity {
                pid,
                pgid: None,
                start_ticks: None,
                exe_path: None,
                launch_id: None,
                alive: false,
            };
        }

        let mut create_ft: FILETIME = unsafe { std::mem::zeroed() };
        let mut exit_ft: FILETIME = unsafe { std::mem::zeroed() };
        let mut kernel_ft: FILETIME = unsafe { std::mem::zeroed() };
        let mut user_ft: FILETIME = unsafe { std::mem::zeroed() };
        let start_ticks = if unsafe {
            GetProcessTimes(handle, &mut create_ft, &mut exit_ft, &mut kernel_ft, &mut user_ft) != 0
        } {
            let ticks = ((create_ft.dwHighDateTime as u64) << 32) | (create_ft.dwLowDateTime as u64);
            Some(ticks.to_string())
        } else {
            None
        };

        let mut buf = vec![0u16; 32768];
        let mut len = buf.len() as u32;
        let exe_path = if unsafe { QueryFullProcessImageNameW(handle, 0, buf.as_mut_ptr(), &mut len) != 0 } {
            Some(String::from_utf16_lossy(&buf[..len as usize]))
        } else {
            None
        };

        unsafe {
            CloseHandle(handle);
        }
        ProcessIdentity {
            pid,
            pgid: None,
            start_ticks,
            exe_path,
            launch_id: None,
            alive: true,
        }
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        ProcessIdentity {
            pid,
            pgid: None,
            start_ticks: None,
            exe_path: None,
            launch_id: None,
            alive: false,
        }
    }
}

/// Strictly verify whether `pid` is still the exact owned process recorded in a receipt.
/// Never mistakes PID liveness for ownership; returns `Unverifiable` when identity
/// metadata is missing so callers can hold locked state instead of replaying or mis-killing.
pub fn verify_owned_process(
    pid: u32,
    expected_start_ticks: Option<&str>,
    expected_launch_id: Option<&str>,
    expected_exe: Option<&str>,
) -> IdentityCheck {
    if pid == 0 {
        return IdentityCheck::NotRunning;
    }
    let observed = inspect_process(pid);
    if !observed.alive {
        return IdentityCheck::NotRunning;
    }

    let Some(exp_ticks) = expected_start_ticks.filter(|s| !s.is_empty()) else {
        return IdentityCheck::Unverifiable(format!(
            "pid {pid} is alive but receipt lacks creation start_ticks"
        ));
    };

    let Some(obs_ticks) = observed.start_ticks.as_deref() else {
        return IdentityCheck::Unverifiable(format!(
            "pid {pid} is alive but OS start_ticks could not be read"
        ));
    };

    if obs_ticks != exp_ticks {
        return IdentityCheck::PidReused;
    }

    if let Some(exp_launch) = expected_launch_id.filter(|s| !s.is_empty()) {
        if let Some(obs_launch) = observed.launch_id.as_deref() {
            if obs_launch != exp_launch {
                return IdentityCheck::PidReused;
            }
        }
    }

    if let Some(exp_exe) = expected_exe.filter(|s| !s.is_empty()) {
        if let Some(obs_exe) = observed.exe_path.as_deref() {
            let obs_clean = obs_exe.strip_suffix(" (deleted)").unwrap_or(obs_exe);
            if obs_clean != exp_exe {
                return IdentityCheck::PidReused;
            }
        }
    }

    IdentityCheck::AliveOwned
}

/// Find descendant processes carrying `YOAO_SUPERVISOR_LAUNCH_ID=<launch_id>` on Linux.
pub fn find_launch_descendants(launch_id: &str, min_start_ticks: Option<u64>) -> Vec<u32> {
    if launch_id.is_empty() {
        return Vec::new();
    }
    #[cfg(target_os = "linux")]
    {
        let self_pid = std::process::id();
        let Ok(entries) = std::fs::read_dir("/proc") else {
            return Vec::new();
        };
        let mut found = Vec::new();
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name_str) = name.to_str() else {
                continue;
            };
            let Ok(pid) = name_str.parse::<u32>() else {
                continue;
            };
            if pid == self_pid {
                continue;
            }
            let Some((state, _pgrp, ticks_s)) = read_linux_stat(pid) else {
                continue;
            };
            if state == 'Z' {
                continue;
            }
            let (readable, proc_launch) = read_linux_launch_id(pid);
            if !readable || proc_launch.as_deref() != Some(launch_id) {
                continue;
            }
            if let (Some(min_t), Ok(t)) = (min_start_ticks, ticks_s.parse::<u64>()) {
                if t < min_t {
                    continue;
                }
            }
            found.push(pid);
        }
        found.sort_unstable();
        found
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = min_start_ticks;
        Vec::new()
    }
}

#[cfg(target_os = "linux")]
fn try_pidfd_signal(pid: u32, sig: libc::c_int) -> bool {
    let pidfd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid as libc::pid_t, 0u32) };
    if pidfd < 0 {
        return false;
    }
    let rc = unsafe {
        libc::syscall(
            libc::SYS_pidfd_send_signal,
            pidfd as libc::c_int,
            sig,
            std::ptr::null::<libc::siginfo_t>(),
            0u32,
        )
    };
    unsafe {
        libc::close(pidfd as libc::c_int);
    }
    rc == 0
}

/// Terminate an owned process (and its process group on Unix) gracefully,
/// escalating to force-kill after `timeout_ms`. Returns `true` if gone.
pub fn terminate_process_tree(
    pid: u32,
    pgid: Option<u32>,
    timeout_ms: u64,
) -> Result<bool, OsError> {
    if pid == 0 {
        return Ok(true);
    }

    #[cfg(unix)]
    {
        let target_pgid = pgid.filter(|&g| g > 0).unwrap_or(pid);
        unsafe {
            let _ = libc::killpg(target_pgid as libc::pid_t, libc::SIGTERM);
        }
        #[cfg(target_os = "linux")]
        {
            if !try_pidfd_signal(pid, libc::SIGTERM) {
                unsafe {
                    let _ = libc::kill(pid as libc::pid_t, libc::SIGTERM);
                }
            }
        }
        #[cfg(not(target_os = "linux"))]
        unsafe {
            let _ = libc::kill(pid as libc::pid_t, libc::SIGTERM);
        }

        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        while Instant::now() < deadline {
            if !inspect_process(pid).alive {
                return Ok(true);
            }
            std::thread::sleep(Duration::from_millis(30));
        }

        unsafe {
            let _ = libc::killpg(target_pgid as libc::pid_t, libc::SIGKILL);
        }
        #[cfg(target_os = "linux")]
        {
            if !try_pidfd_signal(pid, libc::SIGKILL) {
                unsafe {
                    let _ = libc::kill(pid as libc::pid_t, libc::SIGKILL);
                }
            }
        }
        #[cfg(not(target_os = "linux"))]
        unsafe {
            let _ = libc::kill(pid as libc::pid_t, libc::SIGKILL);
        }

        let kill_deadline = Instant::now() + Duration::from_millis(500);
        while Instant::now() < kill_deadline {
            if !inspect_process(pid).alive {
                return Ok(true);
            }
            std::thread::sleep(Duration::from_millis(25));
        }
        Ok(!inspect_process(pid).alive)
    }

    #[cfg(windows)]
    {
        let _ = pgid;
        use windows_sys::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
        use windows_sys::Win32::System::Threading::{
            OpenProcess, TerminateProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE,
            PROCESS_TERMINATE,
        };

        let handle = unsafe { OpenProcess(PROCESS_TERMINATE | PROCESS_SYNCHRONIZE, 0, pid) };
        if handle.is_null() {
            return Ok(true);
        }
        let _ = unsafe { TerminateProcess(handle, 1) };
        let wait = unsafe { WaitForSingleObject(handle, timeout_ms.min(u32::MAX as u64) as u32) };
        unsafe {
            CloseHandle(handle);
        }
        Ok(wait == WAIT_OBJECT_0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_boot_id_and_self_identity() {
        let boot = host_boot_id();
        assert!(boot.is_some(), "host_boot_id should be available on Linux");
        let me = inspect_process(std::process::id());
        assert!(me.alive);
        assert!(me.start_ticks.is_some());

        assert_eq!(
            verify_owned_process(me.pid, me.start_ticks.as_deref(), None, None),
            IdentityCheck::AliveOwned
        );
        assert_eq!(
            verify_owned_process(me.pid, Some("999999999999"), None, None),
            IdentityCheck::PidReused
        );
        assert!(matches!(
            verify_owned_process(me.pid, None, None, None),
            IdentityCheck::Unverifiable(_)
        ));
    }
}
