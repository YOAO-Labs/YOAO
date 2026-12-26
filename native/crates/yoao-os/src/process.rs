use serde::{Deserialize, Serialize};
#[cfg(any(unix, test))]
use std::time::Duration;
#[cfg(unix)]
use std::time::Instant;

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
        let mut uuid_buf = [0u8; 64];
        let mut uuid_size = uuid_buf.len();
        let uuid_name = b"kern.bootsessionuuid\0";
        let uuid_rc = unsafe {
            libc::sysctlbyname(
                uuid_name.as_ptr() as *const libc::c_char,
                uuid_buf.as_mut_ptr() as *mut libc::c_void,
                &mut uuid_size,
                std::ptr::null_mut(),
                0,
            )
        };
        if uuid_rc == 0 && uuid_size > 0 {
            let raw = &uuid_buf[..uuid_size.min(uuid_buf.len())];
            let end = raw.iter().position(|&b| b == 0).unwrap_or(raw.len());
            if let Ok(text) = std::str::from_utf8(&raw[..end]) {
                if let Ok(parsed) = uuid::Uuid::parse_str(text.trim()) {
                    return Some(parsed.hyphenated().to_string());
                }
            }
        }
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
            let sec = (tv.tv_sec as u64).to_be_bytes();
            let usec = tv.tv_usec.max(0) as u32;
            let mut bytes = [0u8; 16];
            bytes[0..6].copy_from_slice(&sec[2..8]);
            bytes[6] = 0x80 | (((usec >> 16) as u8) & 0x0f);
            bytes[7] = (usec >> 8) as u8;
            bytes[8] = 0x80 | (((usec >> 2) as u8) & 0x3f);
            bytes[9] = ((usec & 0x03) as u8) | 0x50;
            bytes[10..16].copy_from_slice(b"yoaobt");
            Some(uuid::Uuid::from_bytes(bytes).hyphenated().to_string())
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
fn read_linux_env_var(pid: u32, key: &str) -> (bool, Option<String>) {
    let Ok(raw) = std::fs::read(format!("/proc/{pid}/environ")) else {
        return (false, None);
    };
    if raw.iter().all(|&b| b == 0) {
        return (false, None);
    }
    let mut prefix = Vec::with_capacity(key.len() + 1);
    prefix.extend_from_slice(key.as_bytes());
    prefix.push(b'=');
    for entry in raw.split(|&b| b == 0) {
        if let Some(rest) = entry.strip_prefix(prefix.as_slice()) {
            return (true, Some(String::from_utf8_lossy(rest).into_owned()));
        }
    }
    (true, None)
}

#[cfg(target_os = "linux")]
fn read_linux_launch_id(pid: u32) -> (bool, Option<String>) {
    read_linux_env_var(pid, "YOAO_SUPERVISOR_LAUNCH_ID")
}

/// Parse a platform `start_ticks` string into a monotonic `u64` comparable within one boot.
/// - Linux `/proc/<pid>/stat` field 22 is an integer tick count (`"123456"`).
/// - macOS `proc_bsdinfo` is `"{tv_sec}.{tv_usec}"` (`"1798191207.303003"` -> microseconds).
/// - Windows `FILETIME` is a 64-bit integer tick count.
pub fn parse_start_ticks_u64(raw: &str) -> Option<u64> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Some((sec_s, usec_s)) = trimmed.split_once('.') {
        let sec: u64 = sec_s.parse().ok()?;
        let usec: u64 = usec_s.parse().ok()?;
        if usec >= 1_000_000 {
            return None;
        }
        return sec.checked_mul(1_000_000)?.checked_add(usec);
    }
    trimmed.parse::<u64>().ok()
}

#[cfg(target_os = "macos")]
mod macos_proc {
    pub const PROC_ALL_PIDS: u32 = 1;
    pub const PROC_PIDTBSDINFO: libc::c_int = 3;
    pub const SZOMB: u32 = 5;

    #[repr(C)]
    pub struct ProcBsdInfo {
        pub pbi_flags: u32,
        pub pbi_status: u32,
        pub pbi_xstatus: u32,
        pub pbi_pid: u32,
        pub pbi_ppid: u32,
        pub pbi_uid: libc::uid_t,
        pub pbi_gid: libc::gid_t,
        pub pbi_ruid: libc::uid_t,
        pub pbi_rgid: libc::gid_t,
        pub pbi_svuid: libc::uid_t,
        pub pbi_svgid: libc::gid_t,
        pub rfu_1: u32,
        pub pbi_comm: [u8; 16],
        pub pbi_name: [u8; 32],
        pub pbi_nfiles: u32,
        pub pbi_pgid: u32,
        pub pbi_pjobc: u32,
        pub e_tdev: u32,
        pub e_tpgid: u32,
        pub pbi_nice: i32,
        pub pbi_start_tvsec: u64,
        pub pbi_start_tvusec: u64,
    }

    extern "C" {
        pub fn proc_listpids(
            kind: u32,
            typeinfo: u32,
            buffer: *mut libc::c_void,
            buffersize: libc::c_int,
        ) -> libc::c_int;
        pub fn proc_pidinfo(
            pid: libc::c_int,
            flavor: libc::c_int,
            arg: u64,
            buffer: *mut libc::c_void,
            buffersize: libc::c_int,
        ) -> libc::c_int;
        pub fn proc_pidpath(
            pid: libc::c_int,
            buffer: *mut libc::c_void,
            buffersize: u32,
        ) -> libc::c_int;
    }

    pub fn read_bsdinfo(pid: u32) -> Option<ProcBsdInfo> {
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
        if ret <= 0 || info.pbi_status == SZOMB {
            return None;
        }
        Some(info)
    }

    pub fn list_all_pids() -> Vec<u32> {
        let bytes = unsafe { proc_listpids(PROC_ALL_PIDS, 0, std::ptr::null_mut(), 0) };
        if bytes <= 0 {
            return Vec::new();
        }
        // Allocate extra headroom for newly spawned processes between the two calls.
        let cap = (bytes as usize / std::mem::size_of::<libc::pid_t>()) + 64;
        let mut buf: Vec<libc::pid_t> = vec![0; cap];
        let written = unsafe {
            proc_listpids(
                PROC_ALL_PIDS,
                0,
                buf.as_mut_ptr() as *mut libc::c_void,
                (buf.len() * std::mem::size_of::<libc::pid_t>()) as libc::c_int,
            )
        };
        if written <= 0 {
            return Vec::new();
        }
        let count = (written as usize) / std::mem::size_of::<libc::pid_t>();
        buf.truncate(count);
        buf.into_iter().filter(|&p| p > 0).map(|p| p as u32).collect()
    }

    /// Parse `sysctl([CTL_KERN, KERN_PROCARGS2, pid])` into `(argv, env_value)` for `env_key`.
    /// Layout: `argc: i32`, exec_path + NUL(s), `argc` NUL-terminated argv strings,
    /// then NUL-terminated `KEY=VALUE` env strings until empty string / end.
    pub fn read_procargs2_with_env(pid: u32, env_key: &str) -> Option<(Vec<String>, Option<String>)> {
        let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid as libc::c_int];
        let mut size: libc::size_t = 0;
        let rc1 = unsafe {
            libc::sysctl(
                mib.as_mut_ptr(),
                mib.len() as libc::c_uint,
                std::ptr::null_mut(),
                &mut size,
                std::ptr::null_mut(),
                0,
            )
        };
        if rc1 != 0 || size < std::mem::size_of::<i32>() {
            return None;
        }
        // Add small slack in case argv/env grew slightly.
        let mut buf = vec![0u8; size + 256];
        let mut out_size = buf.len();
        let rc2 = unsafe {
            libc::sysctl(
                mib.as_mut_ptr(),
                mib.len() as libc::c_uint,
                buf.as_mut_ptr() as *mut libc::c_void,
                &mut out_size,
                std::ptr::null_mut(),
                0,
            )
        };
        if rc2 != 0 || out_size < std::mem::size_of::<i32>() {
            return None;
        }
        buf.truncate(out_size);
        let argc = i32::from_ne_bytes([buf[0], buf[1], buf[2], buf[3]]);
        if !(0..=65_536).contains(&argc) {
            return None;
        }
        let mut pos = 4usize;
        // Skip exec_path up to first NUL.
        while pos < buf.len() && buf[pos] != 0 {
            pos += 1;
        }
        // Skip all padding NUL bytes between exec_path and argv[0].
        while pos < buf.len() && buf[pos] == 0 {
            pos += 1;
        }
        let mut argv = Vec::with_capacity(argc as usize);
        for _ in 0..argc {
            if pos >= buf.len() {
                break;
            }
            let start = pos;
            while pos < buf.len() && buf[pos] != 0 {
                pos += 1;
            }
            argv.push(String::from_utf8_lossy(&buf[start..pos]).into_owned());
            if pos < buf.len() {
                pos += 1;
            }
        }
        let mut prefix = Vec::with_capacity(env_key.len() + 1);
        prefix.extend_from_slice(env_key.as_bytes());
        prefix.push(b'=');
        let mut found_val: Option<String> = None;
        while pos < buf.len() {
            if buf[pos] == 0 {
                pos += 1;
                continue;
            }
            let start = pos;
            while pos < buf.len() && buf[pos] != 0 {
                pos += 1;
            }
            let entry = &buf[start..pos];
            if let Some(rest) = entry.strip_prefix(prefix.as_slice()) {
                found_val = Some(String::from_utf8_lossy(rest).into_owned());
                break;
            }
            if pos < buf.len() {
                pos += 1;
            }
        }
        Some((argv, found_val))
    }

    pub fn read_procargs2(pid: u32) -> Option<(Vec<String>, Option<String>)> {
        read_procargs2_with_env(pid, "YOAO_SUPERVISOR_LAUNCH_ID")
    }
}

pub fn inspect_process(pid: u32) -> ProcessIdentity {
    inspect_process_impl(pid, true)
}

/// Inspect process identity without calling `waitpid(pid, WNOHANG)`.
/// Use when the caller still holds an owned `std::process::Child` handle so
/// wait status is never reaped behind `Child::try_wait()`.
pub fn inspect_process_no_reap(pid: u32) -> ProcessIdentity {
    inspect_process_impl(pid, false)
}

fn inspect_process_impl(pid: u32, reap_zombie: bool) -> ProcessIdentity {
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
        if reap_zombie {
            reap_zombie_child(pid);
        }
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
        if reap_zombie {
            reap_zombie_child(pid);
        }
        let Some(info) = macos_proc::read_bsdinfo(pid) else {
            return ProcessIdentity {
                pid,
                pgid: None,
                start_ticks: None,
                exe_path: None,
                launch_id: None,
                alive: false,
            };
        };
        let mut path_buf = vec![0u8; 4096];
        let path_len = unsafe {
            macos_proc::proc_pidpath(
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
        let launch_id = macos_proc::read_procargs2(pid).and_then(|(_, lid)| lid);
        let start_micros = info
            .pbi_start_tvsec
            .saturating_mul(1_000_000)
            .saturating_add(info.pbi_start_tvusec);
        ProcessIdentity {
            pid,
            pgid: Some(info.pbi_pgid),
            start_ticks: Some(start_micros.to_string()),
            exe_path,
            launch_id,
            alive: true,
        }
    }

    #[cfg(windows)]
    {
        let _ = reap_zombie;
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

/// Return a single environment variable from `pid` when readable by the current user.
pub fn process_env_var(pid: u32, key: &str) -> Option<String> {
    if pid == 0 || key.is_empty() {
        return None;
    }
    #[cfg(target_os = "linux")]
    {
        read_linux_env_var(pid, key).1
    }
    #[cfg(target_os = "macos")]
    {
        macos_proc::read_procargs2_with_env(pid, key).and_then(|(_, val)| val)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = (pid, key);
        None
    }
}

/// Return process argv for `pid` when readable by the current user.
pub fn process_cmdline(pid: u32) -> Vec<String> {
    if pid == 0 {
        return Vec::new();
    }
    #[cfg(target_os = "linux")]
    {
        let Ok(raw) = std::fs::read(format!("/proc/{pid}/cmdline")) else {
            return Vec::new();
        };
        raw.split(|&b| b == 0)
            .filter(|part| !part.is_empty())
            .map(|part| String::from_utf8_lossy(part).into_owned())
            .collect()
    }
    #[cfg(target_os = "macos")]
    {
        macos_proc::read_procargs2(pid)
            .map(|(argv, _)| argv)
            .unwrap_or_default()
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        Vec::new()
    }
}

/// Enumerate active non-zombie `(pid, ppid, pgid)` rows visible to the current user.
pub fn list_processes() -> Vec<(u32, u32, u32)> {
    #[cfg(target_os = "linux")]
    {
        let Ok(entries) = std::fs::read_dir("/proc") else {
            return Vec::new();
        };
        let mut rows = Vec::new();
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(name_str) = name.to_str() else {
                continue;
            };
            let Ok(pid) = name_str.parse::<u32>() else {
                continue;
            };
            reap_zombie_child(pid);
            let Ok(content) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else {
                continue;
            };
            let Some(rparen) = content.rfind(')') else {
                continue;
            };
            let fields: Vec<&str> = content[rparen + 2..].split_whitespace().collect();
            if fields.len() <= 2 || fields[0] == "Z" {
                continue;
            }
            if let (Ok(ppid), Ok(pgrp)) = (fields[1].parse::<u32>(), fields[2].parse::<u32>()) {
                rows.push((pid, ppid, pgrp));
            }
        }
        rows.sort_unstable();
        rows
    }
    #[cfg(target_os = "macos")]
    {
        let mut rows = Vec::new();
        for pid in macos_proc::list_all_pids() {
            reap_zombie_child(pid);
            if let Some(info) = macos_proc::read_bsdinfo(pid) {
                rows.push((pid, info.pbi_ppid, info.pbi_pgid));
            }
        }
        rows.sort_unstable();
        rows
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        Vec::new()
    }
}

/// Collect all live transitive descendants of `root_pids` and members of `root_pgids`
/// using the OS process table (`list_processes`), excluding `root_pids` themselves.
/// Captures detached `setsid` grandchildren even when the kernel strips environment
/// variables from platform-signed binaries (e.g. macOS SIP `/bin/sleep`).
pub fn collect_process_tree_descendants(root_pids: &[u32], root_pgids: &[u32]) -> Vec<u32> {
    let rows = list_processes();
    if rows.is_empty() {
        return Vec::new();
    }
    let self_pid = std::process::id();
    let root_set: std::collections::HashSet<u32> = root_pids.iter().copied().collect();
    let pgid_set: std::collections::HashSet<u32> =
        root_pgids.iter().copied().filter(|&g| g > 0).collect();

    let mut children_by_ppid: std::collections::HashMap<u32, Vec<u32>> =
        std::collections::HashMap::new();
    let mut seeds: Vec<u32> = Vec::new();
    for (pid, ppid, pgid) in rows {
        if pid == self_pid {
            continue;
        }
        children_by_ppid.entry(ppid).or_default().push(pid);
        if root_set.contains(&pid) || pgid_set.contains(&pgid) {
            seeds.push(pid);
        }
    }

    let mut visited: std::collections::HashSet<u32> = std::collections::HashSet::new();
    let mut stack = seeds;
    while let Some(cur) = stack.pop() {
        if !visited.insert(cur) {
            continue;
        }
        if let Some(children) = children_by_ppid.get(&cur) {
            for &ch in children {
                if !visited.contains(&ch) {
                    stack.push(ch);
                }
            }
        }
    }

    let mut descendants: Vec<u32> = visited
        .into_iter()
        .filter(|pid| !root_set.contains(pid) && *pid != self_pid)
        .collect();
    descendants.sort_unstable();
    descendants
}

/// Find descendant processes carrying `YOAO_SUPERVISOR_LAUNCH_ID=<launch_id>`.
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
            if let (Some(min_t), Some(t)) = (min_start_ticks, parse_start_ticks_u64(&ticks_s)) {
                if t < min_t {
                    continue;
                }
            }
            found.push(pid);
        }
        found.sort_unstable();
        found
    }
    #[cfg(target_os = "macos")]
    {
        let self_pid = std::process::id();
        let mut found = Vec::new();
        for pid in macos_proc::list_all_pids() {
            if pid == self_pid {
                continue;
            }
            reap_zombie_child(pid);
            let Some(info) = macos_proc::read_bsdinfo(pid) else {
                continue;
            };
            let Some((_, Some(proc_launch))) = macos_proc::read_procargs2(pid) else {
                continue;
            };
            if proc_launch != launch_id {
                continue;
            }
            let ticks_u64 = info
                .pbi_start_tvsec
                .saturating_mul(1_000_000)
                .saturating_add(info.pbi_start_tvusec);
            if let Some(min_t) = min_start_ticks {
                if ticks_u64 < min_t {
                    continue;
                }
            }
            found.push(pid);
        }
        found.sort_unstable();
        found
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = min_start_ticks;
        Vec::new()
    }
}

/// Block until `pid` exits (or is already gone / PID reused relative to `expected_start_ticks`).
/// Uses kernel event notification (`kqueue` `EVFILT_PROC`/`NOTE_EXIT` on macOS,
/// `pidfd_open`+`poll` on Linux, `WaitForSingleObject` on Windows).
pub fn wait_for_pid_exit(pid: u32, expected_start_ticks: Option<&str>) -> Result<(), OsError> {
    if pid == 0 {
        return Ok(());
    }
    let matches_expected = || -> bool {
        let obs = inspect_process(pid);
        if !obs.alive {
            return false;
        }
        if let Some(exp) = expected_start_ticks.filter(|s| !s.is_empty()) {
            return obs.start_ticks.as_deref() == Some(exp);
        }
        true
    };
    if !matches_expected() {
        return Ok(());
    }

    #[cfg(target_os = "macos")]
    {
        let kq = unsafe { libc::kqueue() };
        if kq < 0 {
            return Err(OsError::Io(std::io::Error::last_os_error()));
        }
        let ev = libc::kevent {
            ident: pid as libc::uintptr_t,
            filter: libc::EVFILT_PROC,
            flags: libc::EV_ADD | libc::EV_ENABLE | libc::EV_ONESHOT,
            fflags: libc::NOTE_EXIT,
            data: 0,
            udata: std::ptr::null_mut(),
        };
        let reg = unsafe {
            libc::kevent(
                kq,
                &ev,
                1,
                std::ptr::null_mut(),
                0,
                std::ptr::null(),
            )
        };
        if reg < 0 {
            let err = std::io::Error::last_os_error();
            unsafe {
                libc::close(kq);
            }
            // ESRCH means target already exited before kevent registration.
            if err.raw_os_error() == Some(libc::ESRCH) {
                return Ok(());
            }
            return Err(OsError::Io(err));
        }
        // Re-check identity after registering the kqueue watch to close any TOCTOU window.
        if !matches_expected() {
            unsafe {
                libc::close(kq);
            }
            return Ok(());
        }
        let mut out_ev: libc::kevent = unsafe { std::mem::zeroed() };
        loop {
            let n = unsafe {
                libc::kevent(kq, std::ptr::null(), 0, &mut out_ev, 1, std::ptr::null())
            };
            if n > 0 {
                break;
            }
            if n < 0 {
                let err = std::io::Error::last_os_error();
                if err.kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                unsafe {
                    libc::close(kq);
                }
                return Err(OsError::Io(err));
            }
        }
        unsafe {
            libc::close(kq);
        }
        Ok(())
    }

    #[cfg(target_os = "linux")]
    {
        let pidfd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid as libc::pid_t, 0u32) };
        if pidfd >= 0 {
            if !matches_expected() {
                unsafe {
                    libc::close(pidfd as libc::c_int);
                }
                return Ok(());
            }
            let mut pfd = libc::pollfd {
                fd: pidfd as libc::c_int,
                events: libc::POLLIN,
                revents: 0,
            };
            loop {
                let rc = unsafe { libc::poll(&mut pfd, 1, -1) };
                if rc > 0 {
                    break;
                }
                if rc < 0 && std::io::Error::last_os_error().kind() == std::io::ErrorKind::Interrupted {
                    continue;
                }
                break;
            }
            unsafe {
                libc::close(pidfd as libc::c_int);
            }
            return Ok(());
        }
        while matches_expected() {
            std::thread::sleep(Duration::from_millis(50));
        }
        Ok(())
    }

    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::Threading::{
            OpenProcess, WaitForSingleObject, INFINITE, PROCESS_SYNCHRONIZE,
        };
        let handle = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid) };
        if handle.is_null() {
            return Ok(());
        }
        if matches_expected() {
            unsafe {
                WaitForSingleObject(handle, INFINITE);
            }
        }
        unsafe {
            CloseHandle(handle);
        }
        Ok(())
    }

    #[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
    {
        while matches_expected() {
            std::thread::sleep(Duration::from_millis(50));
        }
        Ok(())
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
        assert!(boot.is_some(), "host_boot_id should be available on this OS");
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        {
            let parsed = uuid::Uuid::parse_str(boot.as_deref().unwrap());
            assert!(
                parsed.is_ok(),
                "host_boot_id must be a valid UUID, got {:?}",
                boot
            );
        }
        let me = inspect_process(std::process::id());
        assert!(me.alive);
        assert!(me.start_ticks.is_some());
        assert!(parse_start_ticks_u64(me.start_ticks.as_deref().unwrap()).is_some());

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

    #[test]
    #[ignore]
    fn sleep_helper_for_descendant_test() {
        if std::env::var_os("YOAO_TEST_SLEEP_HELPER").is_some() {
            std::thread::sleep(Duration::from_secs(30));
        }
    }

    #[cfg(unix)]
    #[test]
    fn finds_setsid_descendants_and_detects_parent_exit_via_kernel_watch() {
        use std::os::unix::process::CommandExt;
        use std::process::Command;

        let launch_id = format!("yoao-test-launch-{}", std::process::id());
        let self_exe = std::env::current_exe().expect("current_exe");
        let mut child_cmd = Command::new(&self_exe);
        child_cmd
            .args([
                "--exact",
                "process::tests::sleep_helper_for_descendant_test",
                "--ignored",
                "--nocapture",
            ])
            .env("YOAO_TEST_SLEEP_HELPER", "1")
            .env("YOAO_SUPERVISOR_LAUNCH_ID", &launch_id);
        unsafe {
            child_cmd.pre_exec(|| {
                if libc::setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let mut child = child_cmd.spawn().expect("spawn test helper child");
        let pid = child.id();
        std::thread::sleep(Duration::from_millis(100));

        let ident = inspect_process(pid);
        assert!(ident.alive);
        assert_eq!(ident.launch_id.as_deref(), Some(launch_id.as_str()));
        let cmdline = process_cmdline(pid);
        assert!(
            cmdline
                .iter()
                .any(|a| a.contains("sleep_helper_for_descendant_test")),
            "expected helper arg in cmdline, got {:?}",
            cmdline
        );
        let found = find_launch_descendants(&launch_id, None);
        assert!(
            found.contains(&pid),
            "expected pid {pid} in launch descendants {:?}",
            found
        );
        let procs = list_processes();
        assert!(procs.iter().any(|&(p, _, _)| p == pid));

        // Verify kernel parent-exit watch wakes promptly when target dies.
        let ticks = ident.start_ticks.clone();
        let watcher = std::thread::spawn(move || {
            wait_for_pid_exit(pid, ticks.as_deref()).expect("wait_for_pid_exit");
        });
        std::thread::sleep(Duration::from_millis(60));
        let _ = terminate_process_tree(pid, ident.pgid, 2000);
        let _ = child.wait();
        watcher.join().expect("watcher thread completed after exit");
    }
}
