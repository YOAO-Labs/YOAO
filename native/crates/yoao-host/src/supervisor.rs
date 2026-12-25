use serde::Serialize;
use std::collections::BTreeMap;
use std::fs::OpenOptions;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use yoao_os::fs::ensure_private_dir;
use yoao_os::lock::FileLock;
use yoao_os::process::{
    find_launch_descendants, host_boot_id, inspect_process, terminate_process_tree,
};

use crate::plan::{LaunchPlan, ServicePlanEntry};
use crate::receipt::{
    reconcile_process, ManagedProcessReceipt, ProcessReconcileState, SupervisorReceipt,
    NATIVE_SUPERVISOR_KIND, RECEIPT_SCHEMA_VERSION,
};
use crate::SupervisorError;

pub struct NativeSupervisor {
    logs_dir: PathBuf,
    receipt_path: PathBuf,
    lock_path: PathBuf,
    service_slot: String,
}

#[derive(Debug, Serialize)]
pub struct CheckItem {
    pub component: String,
    pub ok: bool,
    pub required: bool,
    pub detail: String,
}

#[derive(Debug, Serialize)]
pub struct CheckReport {
    pub ok: bool,
    pub checks: Vec<CheckItem>,
    pub failed_components: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct UpReport {
    pub ok: bool,
    pub supervisor: String,
    pub service_slot: String,
    pub host_boot_id: Option<String>,
    pub launch_id: String,
    pub launch_generation: u64,
    pub started: Vec<String>,
}

#[derive(Debug, Serialize)]
pub struct ServiceStatus {
    pub pid: u32,
    pub pgid: Option<u32>,
    pub launch_id: String,
    pub launch_generation: u64,
    pub alive: bool,
    pub stale_pid: bool,
    pub identity_state: String,
    pub port: Option<u16>,
    pub log_path: String,
}

#[derive(Debug, Serialize)]
pub struct StatusReport {
    pub supervisor: Option<String>,
    pub service_slot: String,
    pub host_boot_id: Option<String>,
    pub launch_id: Option<String>,
    pub launch_generation: u64,
    pub locked_unverified: bool,
    pub locked_reason: Option<String>,
    pub services: BTreeMap<String, ServiceStatus>,
    pub alive_count: usize,
}

#[derive(Debug, Serialize)]
pub struct DownReport {
    pub ok: bool,
    pub stopped: Vec<String>,
    pub skipped_pid_reused: Vec<String>,
    pub unverifiable_processes: Vec<String>,
    pub leftover_owned_processes: Vec<String>,
    pub leftover_descendant_pids: Vec<u32>,
}

impl NativeSupervisor {
    pub fn new(state_dir: PathBuf, service_slot: String) -> Result<Self, SupervisorError> {
        ensure_private_dir(&state_dir).map_err(SupervisorError::Os)?;
        let logs_dir = state_dir.join("logs");
        ensure_private_dir(&logs_dir).map_err(SupervisorError::Os)?;
        let receipt_path = state_dir.join("receipt.json");
        let lock_path = state_dir.join("supervisor.lock");
        Ok(Self {
            logs_dir,
            receipt_path,
            lock_path,
            service_slot,
        })
    }

    pub fn check(&self, plan: &LaunchPlan) -> CheckReport {
        let mut checks = Vec::new();
        let mut record = |component: &str, ok: bool, required: bool, detail: String| {
            checks.push(CheckItem {
                component: component.to_string(),
                ok,
                required,
                detail,
            });
        };

        let plan_ok = plan.validate();
        record(
            "launch_plan",
            plan_ok.is_ok(),
            true,
            match &plan_ok {
                Ok(()) => format!("{} managed services validated", plan.services.len()),
                Err(e) => e.to_string(),
            },
        );

        let boot = host_boot_id();
        record(
            "host_boot_id",
            boot.is_some(),
            true,
            boot.clone()
                .unwrap_or_else(|| "host_boot_id unavailable on this OS".to_string()),
        );

        let lock_probe = FileLock::try_lock_exclusive(&self.lock_path);
        record(
            "supervisor_lock",
            lock_probe.is_ok(),
            true,
            match lock_probe {
                Ok(l) => {
                    let _ = l.unlock();
                    format!("available ({})", self.lock_path.display())
                }
                Err(e) => e.to_string(),
            },
        );

        for svc in &plan.services {
            if let Some(port) = svc.port {
                let free = is_port_free(&plan.bind_host, port);
                record(
                    &format!("{}_port", svc.name),
                    free,
                    true,
                    format!("{}:{port}", plan.bind_host),
                );
            }
        }

        let failed_components: Vec<String> = checks
            .iter()
            .filter(|c| c.required && !c.ok)
            .map(|c| c.component.clone())
            .collect();
        CheckReport {
            ok: failed_components.is_empty(),
            checks,
            failed_components,
        }
    }

    pub fn up(
        &self,
        plan: &LaunchPlan,
        startup_grace_ms: u64,
    ) -> Result<UpReport, SupervisorError> {
        plan.validate()?;
        let _lock = FileLock::try_lock_exclusive(&self.lock_path).map_err(|_| {
            SupervisorError::LockHeld(format!(
                "another supervisor holds {}; only one supervisor may run at a time",
                self.lock_path.display()
            ))
        })?;

        let current = SupervisorReceipt::load(&self.receipt_path, &self.service_slot)?;
        if current.locked_unverified {
            return Err(SupervisorError::IdentityLocked(
                current
                    .locked_reason
                    .unwrap_or_else(|| "receipt is in locked_unverified state".to_string()),
            ));
        }

        let cur_boot = host_boot_id();
        let mut alive_existing = Vec::new();
        let mut unverified_reasons = Vec::new();
        for (name, rec) in &current.processes {
            match reconcile_process(&current, rec, cur_boot.as_deref()) {
                ProcessReconcileState::AliveOwned => alive_existing.push(name.clone()),
                ProcessReconcileState::Unverifiable(reason) => unverified_reasons.push(reason),
                ProcessReconcileState::ExitedOrRebooted | ProcessReconcileState::PidReused => {}
            }
        }

        if !unverified_reasons.is_empty() {
            let mut locked_receipt = current.clone();
            locked_receipt.locked_unverified = true;
            locked_receipt.locked_reason = Some(unverified_reasons.join("; "));
            let _ = locked_receipt.save(&self.receipt_path);
            return Err(SupervisorError::IdentityLocked(unverified_reasons.join("; ")));
        }

        if !alive_existing.is_empty() {
            alive_existing.sort();
            return Err(SupervisorError::AlreadyRunning(format!(
                "services already running: {}. Stop them with `down` first.",
                alive_existing.join(", ")
            )));
        }

        for svc in &plan.services {
            if let Some(port) = svc.port {
                if !is_port_free(&plan.bind_host, port) {
                    return Err(SupervisorError::PortBusy(format!(
                        "port {}:{} for service {} is already in use",
                        plan.bind_host, port, svc.name
                    )));
                }
            }
        }

        let launch_generation = current.launch_generation.saturating_add(1);
        let launch_id = uuid::Uuid::new_v4().simple().to_string();
        let mut started: BTreeMap<String, ManagedProcessReceipt> = BTreeMap::new();
        let mut children: BTreeMap<String, SpawnedChild> = BTreeMap::new();

        let spawn_result = (|| -> Result<(), SupervisorError> {
            for svc in &plan.services {
                std::fs::create_dir_all(&svc.cwd)?;
                let log_path = self.logs_dir.join(format!("{}.log", svc.name));
                let spawned = spawn_managed_service(svc, &log_path, &launch_id)?;
                let pid = spawned.child.id();
                let ident = inspect_process(pid);
                started.insert(
                    svc.name.clone(),
                    ManagedProcessReceipt {
                        name: svc.name.clone(),
                        pid,
                        pgid: ident.pgid.or(Some(pid)),
                        start_ticks: ident.start_ticks,
                        exe_path: ident.exe_path,
                        argv: svc.argv.clone(),
                        log_path: log_path.to_string_lossy().into_owned(),
                        port: svc.port,
                        launch_id: launch_id.clone(),
                        launch_generation,
                        host_boot_id: cur_boot.clone(),
                    },
                );
                children.insert(svc.name.clone(), spawned);
            }

            let grace = Duration::from_millis(startup_grace_ms.max(50));
            let deadline = Instant::now() + grace;
            loop {
                for (name, spawned) in &mut children {
                    if let Ok(Some(status)) = spawned.child.try_wait() {
                        let log_path = started
                            .get(name)
                            .map(|r| r.log_path.as_str())
                            .unwrap_or("");
                        return Err(SupervisorError::StartupFailed(format!(
                            "service {name:?} exited immediately during startup (status={status}, log={log_path})"
                        )));
                    }
                }
                if Instant::now() >= deadline {
                    break;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Ok(())
        })();

        if let Err(err) = spawn_result {
            for rec in started.values() {
                let _ = terminate_process_tree(rec.pid, rec.pgid, 3000);
            }
            for mut spawned in children.into_values() {
                let _ = spawned.child.wait();
            }
            return Err(err);
        }

        let receipt = SupervisorReceipt {
            schema_version: RECEIPT_SCHEMA_VERSION,
            supervisor: Some(NATIVE_SUPERVISOR_KIND.to_string()),
            service_slot: self.service_slot.clone(),
            host_boot_id: cur_boot.clone(),
            launch_generation,
            launch_id: Some(launch_id.clone()),
            bind_host: Some(plan.bind_host.clone()),
            config_path: plan.config_path.clone(),
            locked_unverified: false,
            locked_reason: None,
            processes: started.clone(),
        };
        receipt.save(&self.receipt_path)?;

        let started_names: Vec<String> = started.keys().cloned().collect();
        Ok(UpReport {
            ok: true,
            supervisor: NATIVE_SUPERVISOR_KIND.to_string(),
            service_slot: self.service_slot.clone(),
            host_boot_id: cur_boot,
            launch_id,
            launch_generation,
            started: started_names,
        })
    }

    pub fn status(&self) -> Result<StatusReport, SupervisorError> {
        let receipt = SupervisorReceipt::load(&self.receipt_path, &self.service_slot)?;
        let cur_boot = host_boot_id();
        let mut services = BTreeMap::new();
        let mut alive_count = 0usize;

        for (name, rec) in &receipt.processes {
            let state = reconcile_process(&receipt, rec, cur_boot.as_deref());
            let (alive, identity_state) = match state {
                ProcessReconcileState::AliveOwned => {
                    alive_count += 1;
                    (true, "alive_owned".to_string())
                }
                ProcessReconcileState::ExitedOrRebooted => (false, "not_running".to_string()),
                ProcessReconcileState::PidReused => (false, "pid_reused".to_string()),
                ProcessReconcileState::Unverifiable(r) => (false, format!("unverifiable:{r}")),
            };
            services.insert(
                name.clone(),
                ServiceStatus {
                    pid: rec.pid,
                    pgid: rec.pgid,
                    launch_id: rec.launch_id.clone(),
                    launch_generation: rec.launch_generation,
                    alive,
                    stale_pid: !alive,
                    identity_state,
                    port: rec.port,
                    log_path: rec.log_path.clone(),
                },
            );
        }

        Ok(StatusReport {
            supervisor: receipt.supervisor,
            service_slot: receipt.service_slot,
            host_boot_id: receipt.host_boot_id,
            launch_id: receipt.launch_id,
            launch_generation: receipt.launch_generation,
            locked_unverified: receipt.locked_unverified,
            locked_reason: receipt.locked_reason,
            services,
            alive_count,
        })
    }

    pub fn logs(&self, service_name: &str, tail_lines: usize) -> Result<String, SupervisorError> {
        if service_name.is_empty()
            || !service_name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return Err(SupervisorError::PlanValidation(format!(
                "invalid service name {service_name:?}"
            )));
        }
        let log_path = self.logs_dir.join(format!("{service_name}.log"));
        if !log_path.is_file() {
            return Err(SupervisorError::LogNotFound(format!(
                "log file not found: {}",
                log_path.display()
            )));
        }
        let raw = std::fs::read_to_string(&log_path)?;
        let lines: Vec<&str> = raw.lines().collect();
        let start = lines.len().saturating_sub(tail_lines);
        Ok(redact_log_text(&lines[start..].join("\n")))
    }

    pub fn down(&self, timeout_ms: u64) -> Result<DownReport, SupervisorError> {
        let _lock = FileLock::try_lock_exclusive(&self.lock_path).map_err(|_| {
            SupervisorError::LockHeld(format!(
                "another supervisor holds {}",
                self.lock_path.display()
            ))
        })?;

        let receipt = SupervisorReceipt::load(&self.receipt_path, &self.service_slot)?;
        let cur_boot = host_boot_id();

        let mut stopped = Vec::new();
        let mut skipped_pid_reused = Vec::new();
        let mut unverifiable = Vec::new();
        let mut leftover_owned = Vec::new();
        let mut min_ticks: Option<u64> = None;

        for (name, rec) in &receipt.processes {
            if let Some(t) = rec.start_ticks.as_deref().and_then(|s| s.parse::<u64>().ok()) {
                min_ticks = Some(min_ticks.map_or(t, |cur| cur.min(t)));
            }
            match reconcile_process(&receipt, rec, cur_boot.as_deref()) {
                ProcessReconcileState::AliveOwned => {
                    let gone = terminate_process_tree(rec.pid, rec.pgid, timeout_ms)
                        .map_err(SupervisorError::Os)?;
                    if gone {
                        stopped.push(name.clone());
                    } else {
                        leftover_owned.push(name.clone());
                    }
                }
                ProcessReconcileState::PidReused => {
                    // Never kill an unrelated process whose PID was reused!
                    skipped_pid_reused.push(name.clone());
                }
                ProcessReconcileState::Unverifiable(reason) => {
                    unverifiable.push(format!("{name}: {reason}"));
                }
                ProcessReconcileState::ExitedOrRebooted => {}
            }
        }

        let mut leftover_descendants = Vec::new();
        if let Some(ref launch_id) = receipt.launch_id {
            let desc = find_launch_descendants(launch_id, min_ticks);
            for pid in desc {
                let gone = terminate_process_tree(pid, None, 2000).unwrap_or(false);
                if !gone {
                    leftover_descendants.push(pid);
                }
            }
        }

        let ok = leftover_owned.is_empty()
            && leftover_descendants.is_empty()
            && unverifiable.is_empty();

        if unverifiable.is_empty() && leftover_owned.is_empty() && leftover_descendants.is_empty() {
            let cleared =
                SupervisorReceipt::empty(&self.service_slot, receipt.launch_generation);
            cleared.save(&self.receipt_path)?;
        } else if !unverifiable.is_empty() {
            let mut locked = receipt.clone();
            locked.locked_unverified = true;
            locked.locked_reason = Some(unverifiable.join("; "));
            locked.save(&self.receipt_path)?;
        }

        stopped.sort();
        skipped_pid_reused.sort();
        Ok(DownReport {
            ok,
            stopped,
            skipped_pid_reused,
            unverifiable_processes: unverifiable,
            leftover_owned_processes: leftover_owned,
            leftover_descendant_pids: leftover_descendants,
        })
    }
}

struct SpawnedChild {
    child: Child,
    #[cfg(windows)]
    _job_handle: Option<isize>,
}

fn spawn_managed_service(
    svc: &ServicePlanEntry,
    log_path: &Path,
    launch_id: &str,
) -> Result<SpawnedChild, SupervisorError> {
    let log_file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_path)?;
    let stderr_file = log_file.try_clone()?;

    let mut cmd = Command::new(&svc.argv[0]);
    if svc.argv.len() > 1 {
        cmd.args(&svc.argv[1..]);
    }
    cmd.current_dir(&svc.cwd);
    cmd.env_clear();
    for (k, v) in &svc.env {
        cmd.env(k, v);
    }
    cmd.env("YOAO_SUPERVISOR_LAUNCH_ID", launch_id);
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::from(log_file));
    cmd.stderr(Stdio::from(stderr_file));

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // Isolate child into its own session / process group so the entire group
        // can be reclaimed cleanly on `down`.
        unsafe {
            cmd.pre_exec(|| {
                if libc::setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let child = cmd.spawn()?;
        Ok(SpawnedChild { child })
    }

    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use std::os::windows::process::CommandExt;
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        use windows_sys::Win32::System::Threading::{
            CREATE_NEW_PROCESS_GROUP, CREATE_SUSPENDED,
        };

        // Note: Standard Rust Command spawns synchronously; for full suspended+resume
        // control with Job Object KILL_ON_JOB_CLOSE, we attach immediately to a Job Object
        // configured with KILL_ON_JOB_CLOSE and no breakaway.
        cmd.creation_flags(CREATE_NEW_PROCESS_GROUP);
        let child = cmd.spawn()?;
        let job = unsafe { CreateJobObjectW(std::ptr::null(), std::ptr::null()) };
        if !job.is_null() {
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = unsafe { std::mem::zeroed() };
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok_set = unsafe {
                SetInformationJobObject(
                    job,
                    JobObjectExtendedLimitInformation,
                    &info as *const _ as *const _,
                    std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
            };
            let ok_assign = if ok_set != 0 {
                unsafe { AssignProcessToJobObject(job, child.as_raw_handle() as _) }
            } else {
                0
            };
            if ok_assign == 0 {
                unsafe {
                    CloseHandle(job);
                }
                return Err(SupervisorError::StartupFailed(format!(
                    "failed to assign service {:?} to Windows Job Object (nested job or permission failure)",
                    svc.name
                )));
            }
            return Ok(SpawnedChild {
                child,
                _job_handle: Some(job as isize),
            });
        }
        let _ = CREATE_SUSPENDED;
        Ok(SpawnedChild {
            child,
            _job_handle: None,
        })
    }
}

fn is_port_free(host: &str, port: u16) -> bool {
    let addr = if host.contains(':') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    };
    TcpListener::bind(&addr).is_ok()
}

pub fn redact_log_text(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for line in raw.split_inclusive('\n') {
        out.push_str(&redact_line(line));
    }
    out
}

fn redact_line(line: &str) -> String {
    let mut s = line.to_string();
    for prefix in ["Bearer ", "bearer ", "BEARER "] {
        if let Some(idx) = s.find(prefix) {
            let start = idx + prefix.len();
            let end = s[start..]
                .find(|c: char| c.is_whitespace() || c == '"' || c == '\'')
                .map_or(s.len(), |i| start + i);
            if end.saturating_sub(start) >= 8 {
                s.replace_range(start..end, "[REDACTED]");
            }
        }
    }
    for scheme in ["postgresql://", "postgresql+asyncpg://", "postgresql+psycopg://", "redis://"] {
        if let Some(idx) = s.find(scheme) {
            let after_scheme = idx + scheme.len();
            if let Some(at_rel) = s[after_scheme..].find('@') {
                let creds = &s[after_scheme..after_scheme + at_rel];
                if let Some(colon_rel) = creds.find(':') {
                    let pw_start = after_scheme + colon_rel + 1;
                    let pw_end = after_scheme + at_rel;
                    if pw_end > pw_start {
                        s.replace_range(pw_start..pw_end, "[REDACTED]");
                    }
                }
            }
        }
    }
    if let Some(idx) = s.find("enc:v1:") {
        let start = idx + "enc:v1:".len();
        let end = s[start..]
            .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-'))
            .map_or(s.len(), |i| start + i);
        if end.saturating_sub(start) >= 12 {
            s.replace_range(start..end, "[REDACTED]");
        }
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_tokens_and_dsns() {
        let raw = "Authorization: Bearer super_secret_token_123456\nDATABASE_URL=postgresql+asyncpg://app:secretpw@127.0.0.1:5432/db\nkey=enc:v1:abcdefghijklmnop\n";
        let redacted = redact_log_text(raw);
        assert!(!redacted.contains("super_secret_token_123456"));
        assert!(!redacted.contains("secretpw"));
        assert!(!redacted.contains("abcdefghijklmnop"));
        assert!(redacted.contains("[REDACTED]"));
    }

    #[cfg(unix)]
    #[test]
    fn real_service_lifecycle_check_up_status_logs_down_and_pid_reuse_guard() {
        let tmp = std::env::temp_dir().join(format!("yoao-host-test-{}", uuid::Uuid::new_v4()));
        let state_dir = tmp.join("host");
        let cwd = tmp.join("work");
        std::fs::create_dir_all(&cwd).unwrap();

        let mut env = BTreeMap::new();
        env.insert("PATH".into(), "/usr/bin:/bin".into());

        let plan = LaunchPlan {
            schema_version: 1,
            service_slot: "test-slot".to_string(),
            state_dir: state_dir.to_string_lossy().into_owned(),
            bind_host: "127.0.0.1".to_string(),
            config_path: None,
            allow_custom_service_names: false,
            services: vec![ServicePlanEntry {
                name: "api".to_string(),
                argv: vec![
                    "/bin/sh".to_string(),
                    "-c".to_string(),
                    "echo 'Bearer secret_live_token_9999999'; sleep 30".to_string(),
                ],
                cwd: cwd.to_string_lossy().into_owned(),
                port: None,
                singleton: true,
                env,
            }],
        };

        let sup = NativeSupervisor::new(state_dir.clone(), "test-slot".to_string()).unwrap();
        let chk = sup.check(&plan);
        assert!(chk.ok, "check failed: {:?}", chk.failed_components);

        let up = sup.up(&plan, 150).unwrap();
        assert!(up.ok);
        assert_eq!(up.launch_generation, 1);
        assert_eq!(up.started, vec!["api".to_string()]);

        // Duplicate `up` must be rejected.
        let dup = sup.up(&plan, 100);
        assert!(matches!(dup, Err(SupervisorError::AlreadyRunning(_))));

        let st = sup.status().unwrap();
        assert_eq!(st.alive_count, 1);
        assert!(st.services["api"].alive);

        let logs = sup.logs("api", 50).unwrap();
        assert!(logs.contains("Bearer [REDACTED]"));
        assert!(!logs.contains("secret_live_token_9999999"));

        let down = sup.down(3000).unwrap();
        assert!(down.ok);
        assert_eq!(down.stopped, vec!["api".to_string()]);

        let st_after = sup.status().unwrap();
        assert_eq!(st_after.alive_count, 0);

        // Verify PID reuse guard: write a fake receipt pointing at our own PID with wrong start_ticks.
        let mut fake = SupervisorReceipt::empty("test-slot", 5);
        fake.supervisor = Some(NATIVE_SUPERVISOR_KIND.to_string());
        fake.launch_id = Some("old-launch".to_string());
        fake.processes.insert(
            "api".to_string(),
            ManagedProcessReceipt {
                name: "api".to_string(),
                pid: std::process::id(),
                pgid: Some(std::process::id()),
                start_ticks: Some("1".to_string()),
                exe_path: Some("/nonexistent/exe".to_string()),
                argv: vec!["/bin/sh".to_string()],
                log_path: state_dir.join("logs/api.log").to_string_lossy().into_owned(),
                port: None,
                launch_id: "old-launch".to_string(),
                launch_generation: 5,
                host_boot_id: host_boot_id(),
            },
        );
        fake.save(&state_dir.join("receipt.json")).unwrap();
        let down_reused = sup.down(1000).unwrap();
        assert!(down_reused.ok);
        assert_eq!(down_reused.skipped_pid_reused, vec!["api".to_string()]);

        // Verify unverifiable identity holds locked state and blocks `up`.
        let mut unverified = SupervisorReceipt::empty("test-slot", 6);
        unverified.supervisor = Some(NATIVE_SUPERVISOR_KIND.to_string());
        unverified.launch_id = Some("unverified-launch".to_string());
        unverified.processes.insert(
            "api".to_string(),
            ManagedProcessReceipt {
                name: "api".to_string(),
                pid: std::process::id(),
                pgid: Some(std::process::id()),
                start_ticks: None, // missing creation identity!
                exe_path: None,
                argv: vec!["/bin/sh".to_string()],
                log_path: state_dir.join("logs/api.log").to_string_lossy().into_owned(),
                port: None,
                launch_id: "unverified-launch".to_string(),
                launch_generation: 6,
                host_boot_id: host_boot_id(),
            },
        );
        unverified.save(&state_dir.join("receipt.json")).unwrap();
        let blocked_up = sup.up(&plan, 100);
        assert!(matches!(blocked_up, Err(SupervisorError::IdentityLocked(_))));

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
