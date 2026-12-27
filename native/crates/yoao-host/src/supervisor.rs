use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs::OpenOptions;
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use yoao_os::fs::{atomic_write_bytes, ensure_private_dir};
use yoao_os::lock::FileLock;
use yoao_os::process::{
    collect_process_tree_descendants, find_launch_descendants, host_boot_id, inspect_process,
    inspect_process_no_reap, parse_start_ticks_u64, terminate_process_tree, wait_for_pid_exit,
};

use crate::ondemand::{
    clear_slot_wake, read_slot_state, signal_slot_wake, slot_lock_path, slot_state_path,
    slot_wake_path, write_slot_state, OnDemandLifecycleState, OnDemandRegistry,
    OnDemandServiceStatus, ReconcileReport, WakeReport, ONDEMAND_REGISTRY_SCHEMA_VERSION,
};
use crate::plan::{
    ActivationMode, DataOwnershipGuard, InitStepEntry, LaunchPlan, PrivilegeManifest,
    QueueBackend, ServicePlanEntry,
};
use crate::probe::{wait_for_readiness, ReadinessProbe};
use crate::receipt::{
    reconcile_process, FailureDiagnostics, ManagedProcessReceipt, ProcessReconcileState,
    SupervisorReceipt, NATIVE_SUPERVISOR_KIND, RECEIPT_SCHEMA_VERSION,
};
use crate::SupervisorError;

pub struct NativeSupervisor {
    state_dir: PathBuf,
    logs_dir: PathBuf,
    receipt_path: PathBuf,
    lock_path: PathBuf,
    diagnostics_path: PathBuf,
    ondemand_registry_path: PathBuf,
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
    pub dormant: Vec<String>,
    pub init_steps_completed: Vec<String>,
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
    #[serde(default)]
    pub on_demand: BTreeMap<String, OnDemandServiceStatus>,
    pub alive_count: usize,
}

#[derive(Debug, Default, Serialize)]
pub struct DownReport {
    pub ok: bool,
    pub stopped: Vec<String>,
    pub stopped_order: Vec<String>,
    pub skipped_pid_reused: Vec<String>,
    pub unverifiable_processes: Vec<String>,
    pub leftover_owned_processes: Vec<String>,
    pub leftover_descendant_pids: Vec<u32>,
}

#[derive(Debug, Serialize, Deserialize)]
struct WorkspaceOwnerMarker {
    schema_version: u32,
    edition: String,
    data_dir: String,
    service_slot: String,
    host_boot_id: Option<String>,
}

fn verify_data_ownership(
    guard: &DataOwnershipGuard,
    service_slot: &str,
    write_if_missing: bool,
) -> Result<(), SupervisorError> {
    let marker_path = Path::new(&guard.marker_file);
    if marker_path.is_file() {
        let raw = std::fs::read_to_string(marker_path).map_err(|e| {
            SupervisorError::DataOwnership(format!(
                "cannot read workspace ownership marker {}: {e}",
                marker_path.display()
            ))
        })?;
        let marker: WorkspaceOwnerMarker = serde_json::from_str(&raw).map_err(|e| {
            SupervisorError::DataOwnership(format!(
                "corrupt workspace ownership marker {}: {e}",
                marker_path.display()
            ))
        })?;
        if marker.edition != guard.edition {
            return Err(SupervisorError::DataOwnership(format!(
                "workspace {} is owned by edition {:?}, refusing to adopt for {:?}",
                guard.data_dir, marker.edition, guard.edition
            )));
        }
        return Ok(());
    }

    let pg_version = Path::new(&guard.data_dir)
        .join("infra")
        .join("postgres")
        .join("PG_VERSION");
    if guard.edition == "personal" && pg_version.is_file() {
        return Err(SupervisorError::DataOwnership(format!(
            "refusing to adopt existing unowned PostgreSQL data directory at {}",
            pg_version.display()
        )));
    }

    if write_if_missing {
        let marker = WorkspaceOwnerMarker {
            schema_version: 1,
            edition: guard.edition.clone(),
            data_dir: guard.data_dir.clone(),
            service_slot: service_slot.to_string(),
            host_boot_id: host_boot_id(),
        };
        let mut bytes = serde_json::to_vec_pretty(&marker).map_err(|e| {
            SupervisorError::DataOwnership(format!("serialize ownership marker: {e}"))
        })?;
        bytes.push(b'\n');
        atomic_write_bytes(marker_path, &bytes, true).map_err(SupervisorError::Os)?;
    }
    Ok(())
}

struct LaunchFailure {
    phase: String,
    target: String,
    log_path: Option<String>,
    err: SupervisorError,
}

impl NativeSupervisor {
    pub fn new(state_dir: PathBuf, service_slot: String) -> Result<Self, SupervisorError> {
        ensure_private_dir(&state_dir).map_err(SupervisorError::Os)?;
        let logs_dir = state_dir.join("logs");
        ensure_private_dir(&logs_dir).map_err(SupervisorError::Os)?;
        let receipt_path = state_dir.join("receipt.json");
        let lock_path = state_dir.join("supervisor.lock");
        let diagnostics_path = state_dir.join("last-failure.json");
        let ondemand_registry_path = state_dir.join("ondemand-specs.json");
        Ok(Self {
            state_dir,
            logs_dir,
            receipt_path,
            lock_path,
            diagnostics_path,
            ondemand_registry_path,
            service_slot,
        })
    }

    #[cfg(all(test, unix))]
    pub fn diagnostics_path(&self) -> &Path {
        &self.diagnostics_path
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

        let total_services = plan.infra_services.len() + plan.services.len();
        let plan_ok = plan.validate();
        record(
            "launch_plan",
            plan_ok.is_ok(),
            true,
            match &plan_ok {
                Ok(()) => format!(
                    "{total_services} managed services ({} infra, {} init steps, {} app) validated",
                    plan.infra_services.len(),
                    plan.init_steps.len(),
                    plan.services.len()
                ),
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

        if let Some(ref guard) = plan.data_ownership {
            let own = verify_data_ownership(guard, &self.service_slot, false);
            record(
                "data_ownership",
                own.is_ok(),
                true,
                match own {
                    Ok(()) => format!("edition={} data_dir={}", guard.edition, guard.data_dir),
                    Err(e) => e.to_string(),
                },
            );
        }

        for svc in plan.all_services_in_start_order() {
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

        if let Some(ref guard) = plan.data_ownership {
            verify_data_ownership(guard, &self.service_slot, true)?;
        }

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

        for svc in plan.all_services_in_start_order() {
            if let Some(port) = svc.port {
                if !is_port_free(&plan.bind_host, port) {
                    return Err(SupervisorError::PortBusy(format!(
                        "port {}:{} for service {} is already in use",
                        plan.bind_host, port, svc.name
                    )));
                }
            }
        }

        if let Some(guard) = &plan.data_ownership {
            if !plan.infra_services.is_empty() {
                // A directory inherited from an elevated Windows process can
                // otherwise be owned by Administrators, not the pg_ctl user.
                let infra = Path::new(&guard.data_dir).join("infra");
                if !infra.try_exists()? {
                    ensure_private_dir(&infra)?;
                } else {
                    yoao_os::fs::check_private_path(&infra, true)?;
                }
            }
        }

        // The bootstrap CLI and API are separate processes. Never export or
        // persist this per-launch key with the plan or the receipt.
        let session_key = plan.data_ownership.as_ref()
            .filter(|guard| guard.edition == "personal")
            .filter(|_| plan.init_steps.iter().any(|step| step.name == "personal-bootstrap"))
            .map(|_| format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple()));
        let launch_generation = current.launch_generation.saturating_add(1);
        let launch_id = uuid::Uuid::new_v4().simple().to_string();
        let mut started: BTreeMap<String, ManagedProcessReceipt> = BTreeMap::new();
        let mut started_order: Vec<String> = Vec::new();
        let mut dormant_order: Vec<String> = Vec::new();
        let mut ondemand_specs: BTreeMap<String, ServicePlanEntry> = BTreeMap::new();
        let mut children: BTreeMap<String, SpawnedChild> = BTreeMap::new();
        let mut init_completed: Vec<String> = Vec::new();

        let spawn_result = (|| -> Result<(), Box<LaunchFailure>> {
            let mut spawn_and_probe =
                |svc: &ServicePlanEntry, phase_label: &str| -> Result<(), Box<LaunchFailure>> {
                    if let Err(err) = std::fs::create_dir_all(&svc.cwd) {
                        return Err(Box::new(LaunchFailure {
                            phase: phase_label.to_string(),
                            target: svc.name.clone(),
                            log_path: None,
                            err: SupervisorError::Io(err),
                        }));
                    }
                    let log_path = self.logs_dir.join(format!("{}.log", svc.name));
                    let log_path_str = log_path.to_string_lossy().into_owned();
                    let mut spawned =
                        spawn_managed_service(svc, &log_path, &launch_id, session_key.as_deref()).map_err(|err| {
                            Box::new(LaunchFailure {
                                phase: phase_label.to_string(),
                                target: svc.name.clone(),
                                log_path: Some(log_path_str.clone()),
                                err,
                            })
                        })?;
                    let pid = spawned.child.id();
                    let ident = inspect_process_no_reap(pid);
                    started.insert(
                        svc.name.clone(),
                        ManagedProcessReceipt {
                            name: svc.name.clone(),
                            pid,
                            pgid: ident.pgid.or(Some(pid)),
                            start_ticks: ident.start_ticks,
                            exe_path: ident.exe_path,
                            argv: svc.argv.clone(),
                            log_path: log_path_str.clone(),
                            port: svc.port,
                            launch_id: launch_id.clone(),
                            launch_generation,
                            host_boot_id: cur_boot.clone(),
                        },
                    );
                    started_order.push(svc.name.clone());

                    if let Some(ref probe) = svc.readiness_probe {
                        if let Err(msg) = wait_for_readiness(
                            &svc.name,
                            probe,
                            &mut spawned.child,
                            svc.readiness_timeout_ms,
                            50,
                            &log_path_str,
                        ) {
                            children.insert(svc.name.clone(), spawned);
                            return Err(Box::new(LaunchFailure {
                                phase: phase_label.to_string(),
                                target: svc.name.clone(),
                                log_path: Some(log_path_str),
                                err: SupervisorError::StartupFailed(msg),
                            }));
                        }
                    }
                    children.insert(svc.name.clone(), spawned);
                    Ok(())
                };

            for svc in &plan.infra_services {
                spawn_and_probe(svc, "infra")?;
            }

            for step in &plan.init_steps {
                let log_path = self.logs_dir.join(format!("init-{}.log", step.name));
                let log_path_str = log_path.to_string_lossy().into_owned();
                run_init_step(step, &log_path, &launch_id, session_key.as_deref()).map_err(|err| {
                    Box::new(LaunchFailure {
                        phase: "init".to_string(),
                        target: step.name.clone(),
                        log_path: Some(log_path_str),
                        err,
                    })
                })?;
                init_completed.push(step.name.clone());
            }

            let ondemand_service_names: Vec<String> = plan
                .services
                .iter()
                .filter(|svc| svc.activation == ActivationMode::OnDemand)
                .map(|svc| svc.name.clone())
                .collect();
            let current_host_exe = std::env::current_exe().ok();

            for svc in &plan.services {
                if svc.activation == ActivationMode::OnDemand {
                    dormant_order.push(svc.name.clone());
                    ondemand_specs.insert(svc.name.clone(), svc.clone());
                    continue;
                }
                if svc.name == "api" && !ondemand_service_names.is_empty() {
                    let mut api_svc = svc.clone();
                    if let Some(ref exe) = current_host_exe {
                        api_svc
                            .env
                            .entry("YOAO_HOST_BIN".to_string())
                            .or_insert_with(|| exe.to_string_lossy().into_owned());
                    }
                    api_svc
                        .env
                        .entry("YOAO_HOST_STATE_DIR".to_string())
                        .or_insert_with(|| self.state_dir.to_string_lossy().into_owned());
                    api_svc
                        .env
                        .entry("YOAO_HOST_SERVICE_SLOT".to_string())
                        .or_insert_with(|| self.service_slot.clone());
                    api_svc
                        .env
                        .entry("YOAO_ONDEMAND_SERVICES".to_string())
                        .or_insert_with(|| ondemand_service_names.join(","));
                    spawn_and_probe(&api_svc, "app")?;
                } else {
                    spawn_and_probe(svc, "app")?;
                }
            }

            let grace = Duration::from_millis(startup_grace_ms.max(50));
            let deadline = Instant::now() + grace;
            loop {
                for name in &started_order {
                    if let Some(spawned) = children.get_mut(name) {
                        let log_path = started
                            .get(name)
                            .map(|r| r.log_path.as_str())
                            .unwrap_or("");
                        match spawned.child.try_wait() {
                            Ok(Some(status)) => {
                                return Err(Box::new(LaunchFailure {
                                    phase: "startup_grace".to_string(),
                                    target: name.clone(),
                                    log_path: Some(log_path.to_string()),
                                    err: SupervisorError::StartupFailed(format!(
                                        "service {name:?} exited immediately during startup (status={status}, log={log_path})"
                                    )),
                                }));
                            }
                            Ok(None) => {}
                            Err(err) => {
                                return Err(Box::new(LaunchFailure {
                                    phase: "startup_grace".to_string(),
                                    target: name.clone(),
                                    log_path: Some(log_path.to_string()),
                                    err: SupervisorError::StartupFailed(format!(
                                        "service {name:?} wait status lost during startup ({err}, log={log_path})"
                                    )),
                                }));
                            }
                        }
                    }
                }
                if Instant::now() >= deadline {
                    break;
                }
                std::thread::sleep(Duration::from_millis(25));
            }

            for name in &started_order {
                let rec = started.get_mut(name).unwrap();
                if let Some(spawned) = children.get_mut(name) {
                    match spawned.child.try_wait() {
                        Ok(Some(status)) => {
                            return Err(Box::new(LaunchFailure {
                                phase: "receipt_snapshot".to_string(),
                                target: name.clone(),
                                log_path: Some(rec.log_path.clone()),
                                err: SupervisorError::StartupFailed(format!(
                                    "service {name:?} exited before receipt snapshot (status={status}, log={})",
                                    rec.log_path
                                )),
                            }));
                        }
                        Ok(None) => {}
                        Err(err) => {
                            return Err(Box::new(LaunchFailure {
                                phase: "receipt_snapshot".to_string(),
                                target: name.clone(),
                                log_path: Some(rec.log_path.clone()),
                                err: SupervisorError::StartupFailed(format!(
                                    "service {name:?} wait status lost before receipt snapshot ({err}, log={})",
                                    rec.log_path
                                )),
                            }));
                        }
                    }
                }
                let settled = inspect_process_no_reap(rec.pid);
                if !settled.alive {
                    return Err(Box::new(LaunchFailure {
                        phase: "receipt_snapshot".to_string(),
                        target: name.clone(),
                        log_path: Some(rec.log_path.clone()),
                        err: SupervisorError::StartupFailed(format!(
                            "service {name:?} exited before receipt snapshot (log={})",
                            rec.log_path
                        )),
                    }));
                }
                match (rec.start_ticks.as_deref(), settled.start_ticks.as_deref()) {
                    (Some(initial), Some(current_ticks)) if initial == current_ticks => {}
                    (initial, current_ticks) => {
                        return Err(Box::new(LaunchFailure {
                            phase: "receipt_snapshot".to_string(),
                            target: name.clone(),
                            log_path: Some(rec.log_path.clone()),
                            err: SupervisorError::StartupFailed(format!(
                                "service {name:?} process identity changed during startup grace (initial={initial:?}, settled={current_ticks:?}, log={})",
                                rec.log_path
                            )),
                        }));
                    }
                }
                rec.pgid = settled.pgid.or(rec.pgid);
                rec.exe_path = settled.exe_path.or(rec.exe_path.take());
            }
            Ok(())
        })();

        if let Err(failure) = spawn_result {
            let mut rolled_back = Vec::new();
            for name in started_order.iter().rev() {
                if let Some(rec) = started.get(name) {
                    let _ = terminate_process_tree(rec.pid, rec.pgid, 3000);
                    rolled_back.push(name.clone());
                }
            }
            for mut spawned in children.into_values() {
                let _ = spawned.child.wait();
            }
            let min_ticks = started
                .values()
                .filter_map(|r| r.start_ticks.as_deref().and_then(parse_start_ticks_u64))
                .min();
            for pid in find_launch_descendants(&launch_id, min_ticks) {
                let cur = inspect_process(pid);
                if cur.alive {
                    let _ = terminate_process_tree(pid, cur.pgid, 2000);
                }
            }
            let log_tail = failure.log_path.as_deref().and_then(|p| {
                std::fs::read_to_string(p).ok().map(|raw| {
                    let lines: Vec<&str> = raw.lines().collect();
                    let start = lines.len().saturating_sub(50);
                    redact_log_text(&lines[start..].join("\n"))
                })
            });
            let diag = FailureDiagnostics {
                service_slot: self.service_slot.clone(),
                launch_id,
                failed_phase: failure.phase,
                failed_target: failure.target,
                error: redact_log_text(&failure.err.to_string()),
                rolled_back,
                log_tail,
            };
            let _ = diag.save(&self.diagnostics_path);
            return Err(failure.err);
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
            startup_order: started_order.clone(),
            processes: started,
        };
        receipt.save(&self.receipt_path)?;

        let registry = OnDemandRegistry {
            schema_version: ONDEMAND_REGISTRY_SCHEMA_VERSION,
            service_slot: self.service_slot.clone(),
            bind_host: plan.bind_host.clone(),
            privilege_manifest: plan.privilege_manifest.clone(),
            specs: ondemand_specs,
        };
        if registry.specs.is_empty() {
            let _ = std::fs::remove_file(&self.ondemand_registry_path);
        } else {
            registry.save(&self.ondemand_registry_path)?;
            for name in &dormant_order {
                write_slot_state(&self.state_dir, name, OnDemandLifecycleState::Dormant)?;
                clear_slot_wake(&self.state_dir, name);
            }
        }

        #[cfg(windows)]
        for spawned in children.values() {
            if let Err(err) = spawned.job.bind_lifetime(&spawned.child) {
                for name in started_order.iter().rev() {
                    children[name].job.stop(3000)?;
                }
                return Err(SupervisorError::Io(err));
            }
        }

        let _ = std::fs::remove_file(&self.diagnostics_path);

        Ok(UpReport {
            ok: true,
            supervisor: NATIVE_SUPERVISOR_KIND.to_string(),
            service_slot: self.service_slot.clone(),
            host_boot_id: cur_boot,
            launch_id,
            launch_generation,
            started: started_order,
            dormant: dormant_order,
            init_steps_completed: init_completed,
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

        let registry = OnDemandRegistry::load(&self.ondemand_registry_path, &self.service_slot)?;
        let mut on_demand = BTreeMap::new();
        for (name, spec) in &registry.specs {
            let live_entry = services.get(name);
            let alive = live_entry.map(|s| s.alive).unwrap_or(false);
            let pid = live_entry.filter(|s| s.alive).map(|s| s.pid);
            let file_state = read_slot_state(&self.state_dir, name);
            let state = if alive {
                if file_state == Some(OnDemandLifecycleState::Draining) {
                    OnDemandLifecycleState::Draining
                } else {
                    OnDemandLifecycleState::Active
                }
            } else if file_state == Some(OnDemandLifecycleState::Starting) {
                match FileLock::try_lock_exclusive(&slot_lock_path(&self.state_dir, name)) {
                    Ok(lock) => {
                        let _ = lock.unlock();
                        OnDemandLifecycleState::Dormant
                    }
                    Err(_) => OnDemandLifecycleState::Starting,
                }
            } else {
                OnDemandLifecycleState::Dormant
            };
            on_demand.insert(
                name.clone(),
                OnDemandServiceStatus {
                    service: name.clone(),
                    activation: spec.activation,
                    state,
                    pid,
                    alive,
                    queues: spec.queues.clone(),
                    idle_timeout_secs: spec.idle_timeout_secs,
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
            on_demand,
            alive_count,
        })
    }

    pub fn wake(
        &self,
        requested_service: &str,
        startup_grace_ms: u64,
    ) -> Result<WakeReport, SupervisorError> {
        let registry = OnDemandRegistry::load(&self.ondemand_registry_path, &self.service_slot)?;
        let service_name = registry
            .resolve_service_name(requested_service)
            .ok_or_else(|| {
                SupervisorError::PlanValidation(format!(
                    "on-demand service {requested_service:?} is not registered in {}",
                    self.ondemand_registry_path.display()
                ))
            })?
            .to_string();
        let spec = registry.specs.get(&service_name).cloned().ok_or_else(|| {
            SupervisorError::PlanValidation(format!(
                "missing spec for on-demand service {service_name:?}"
            ))
        })?;
        verify_ondemand_spec_privileges(&spec, registry.privilege_manifest.as_ref())?;

        let _slot_lock =
            FileLock::lock_exclusive(&slot_lock_path(&self.state_dir, &service_name))
                .map_err(SupervisorError::Os)?;

        let cur_boot = host_boot_id();
        let (active_launch_id, active_generation, exiting_or_draining) = {
            let _sup_lock =
                FileLock::lock_exclusive(&self.lock_path).map_err(SupervisorError::Os)?;
            let receipt = SupervisorReceipt::load(&self.receipt_path, &self.service_slot)?;
            if receipt.locked_unverified {
                return Err(SupervisorError::IdentityLocked(
                    receipt
                        .locked_reason
                        .unwrap_or_else(|| "receipt is in locked_unverified state".to_string()),
                ));
            }
            let launch_id = receipt.launch_id.clone().ok_or_else(|| {
                SupervisorError::StartupFailed(
                    "cannot wake on-demand service when supervisor is not running".to_string(),
                )
            })?;
            if let Some(existing) = receipt.processes.get(&service_name) {
                match reconcile_process(&receipt, existing, cur_boot.as_deref()) {
                    ProcessReconcileState::AliveOwned => {
                        let slot_state = read_slot_state(&self.state_dir, &service_name);
                        if slot_state == Some(OnDemandLifecycleState::Draining) {
                            signal_slot_wake(&self.state_dir, &service_name)?;
                            (launch_id, receipt.launch_generation, Some((existing.pid, true)))
                        } else if slot_state == Some(OnDemandLifecycleState::Dormant) {
                            (launch_id, receipt.launch_generation, Some((existing.pid, false)))
                        } else {
                            return Ok(WakeReport {
                                ok: true,
                                service: service_name,
                                action: "already_active".to_string(),
                                state: OnDemandLifecycleState::Active,
                                pid: Some(existing.pid),
                                launch_id: Some(existing.launch_id.clone()),
                                launch_generation: existing.launch_generation,
                            });
                        }
                    }
                    ProcessReconcileState::Unverifiable(reason) => {
                        return Err(SupervisorError::IdentityLocked(reason));
                    }
                    ProcessReconcileState::ExitedOrRebooted | ProcessReconcileState::PidReused => {
                        (launch_id, receipt.launch_generation, None)
                    }
                }
            } else {
                (launch_id, receipt.launch_generation, None)
            }
        };

        if let Some((pid, is_draining)) = exiting_or_draining {
            let wait_ms = if is_draining { 500 } else { 5000 };
            let wait_deadline = Instant::now() + Duration::from_millis(wait_ms);
            while Instant::now() < wait_deadline {
                if !inspect_process(pid).alive {
                    break;
                }
                if is_draining
                    && read_slot_state(&self.state_dir, &service_name)
                        == Some(OnDemandLifecycleState::Active)
                {
                    return Ok(WakeReport {
                        ok: true,
                        service: service_name,
                        action: "resumed_from_drain".to_string(),
                        state: OnDemandLifecycleState::Active,
                        pid: Some(pid),
                        launch_id: Some(active_launch_id),
                        launch_generation: active_generation,
                    });
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            if inspect_process(pid).alive {
                return Ok(WakeReport {
                    ok: true,
                    service: service_name,
                    action: if is_draining {
                        "wake_signaled_while_draining".to_string()
                    } else {
                        "waiting_for_exiting_worker".to_string()
                    },
                    state: OnDemandLifecycleState::Draining,
                    pid: Some(pid),
                    launch_id: Some(active_launch_id),
                    launch_generation: active_generation,
                });
            }
        }

        if let Some(port) = spec.port {
            if !is_port_free(&registry.bind_host, port) {
                return Err(SupervisorError::PortBusy(format!(
                    "port {}:{} for on-demand service {} is already in use",
                    registry.bind_host, port, service_name
                )));
            }
        }

        write_slot_state(&self.state_dir, &service_name, OnDemandLifecycleState::Starting)?;
        clear_slot_wake(&self.state_dir, &service_name);

        let mut spawn_spec = spec.clone();
        spawn_spec.env.insert(
            "YOAO_ONDEMAND_SERVICE_NAME".to_string(),
            service_name.clone(),
        );
        spawn_spec.env.insert(
            "YOAO_ONDEMAND_STATE_FILE".to_string(),
            slot_state_path(&self.state_dir, &service_name)
                .to_string_lossy()
                .into_owned(),
        );
        spawn_spec.env.insert(
            "YOAO_ONDEMAND_WAKE_FILE".to_string(),
            slot_wake_path(&self.state_dir, &service_name)
                .to_string_lossy()
                .into_owned(),
        );
        if let Some(idle_secs) = spawn_spec.idle_timeout_secs {
            spawn_spec.env.insert(
                "YOAO_ONDEMAND_IDLE_TIMEOUT_SECS".to_string(),
                idle_secs.to_string(),
            );
        }

        std::fs::create_dir_all(&spawn_spec.cwd)?;
        let log_path = self.logs_dir.join(format!("{service_name}.log"));
        let log_path_str = log_path.to_string_lossy().into_owned();
        let mut spawned =
            match spawn_managed_service(&spawn_spec, &log_path, &active_launch_id, None) {
                Ok(child) => child,
                Err(err) => {
                    let _ = write_slot_state(
                        &self.state_dir,
                        &service_name,
                        OnDemandLifecycleState::Dormant,
                    );
                    return Err(err);
                }
            };
        let pid = spawned.child.id();
        let ident = inspect_process_no_reap(pid);
        let mut rec = ManagedProcessReceipt {
            name: service_name.clone(),
            pid,
            pgid: ident.pgid.or(Some(pid)),
            start_ticks: ident.start_ticks,
            exe_path: ident.exe_path,
            argv: spawn_spec.argv.clone(),
            log_path: log_path_str.clone(),
            port: spawn_spec.port,
            launch_id: active_launch_id.clone(),
            launch_generation: active_generation,
            host_boot_id: cur_boot,
        };

        if let Some(ref probe) = spawn_spec.readiness_probe {
            if let Err(msg) = wait_for_readiness(
                &service_name,
                probe,
                &mut spawned.child,
                spawn_spec.readiness_timeout_ms,
                50,
                &log_path_str,
            ) {
                let _ = terminate_process_tree(rec.pid, rec.pgid, 2000);
                let _ = spawned.child.wait();
                let _ = write_slot_state(
                    &self.state_dir,
                    &service_name,
                    OnDemandLifecycleState::Dormant,
                );
                return Err(SupervisorError::StartupFailed(msg));
            }
        }

        let grace = Duration::from_millis(startup_grace_ms.max(50));
        let deadline = Instant::now() + grace;
        while Instant::now() < deadline {
            match spawned.child.try_wait() {
                Ok(Some(status)) => {
                    let _ = write_slot_state(
                        &self.state_dir,
                        &service_name,
                        OnDemandLifecycleState::Dormant,
                    );
                    return Err(SupervisorError::StartupFailed(format!(
                        "on-demand service {service_name:?} exited during wake startup (status={status}, log={log_path_str})"
                    )));
                }
                Ok(None) => std::thread::sleep(Duration::from_millis(25)),
                Err(err) => {
                    let _ = terminate_process_tree(rec.pid, rec.pgid, 2000);
                    let _ = write_slot_state(
                        &self.state_dir,
                        &service_name,
                        OnDemandLifecycleState::Dormant,
                    );
                    return Err(SupervisorError::StartupFailed(format!(
                        "on-demand service {service_name:?} wait error during wake ({err}, log={log_path_str})"
                    )));
                }
            }
        }

        let settled = inspect_process_no_reap(rec.pid);
        if !settled.alive {
            let _ = write_slot_state(
                &self.state_dir,
                &service_name,
                OnDemandLifecycleState::Dormant,
            );
            return Err(SupervisorError::StartupFailed(format!(
                "on-demand service {service_name:?} exited before receipt snapshot (log={log_path_str})"
            )));
        }
        match (rec.start_ticks.as_deref(), settled.start_ticks.as_deref()) {
            (Some(initial), Some(current_ticks)) if initial == current_ticks => {}
            (initial, current_ticks) => {
                let _ = terminate_process_tree(rec.pid, rec.pgid, 2000);
                let _ = write_slot_state(
                    &self.state_dir,
                    &service_name,
                    OnDemandLifecycleState::Dormant,
                );
                return Err(SupervisorError::StartupFailed(format!(
                    "on-demand service {service_name:?} process identity changed during wake (initial={initial:?}, settled={current_ticks:?})"
                )));
            }
        }
        rec.pgid = settled.pgid.or(rec.pgid);
        rec.exe_path = settled.exe_path.or(rec.exe_path.take());

        {
            let _sup_lock =
                FileLock::lock_exclusive(&self.lock_path).map_err(SupervisorError::Os)?;
            let mut receipt = SupervisorReceipt::load(&self.receipt_path, &self.service_slot)?;
            if receipt.launch_id.as_deref() != Some(active_launch_id.as_str()) {
                let _ = terminate_process_tree(rec.pid, rec.pgid, 2000);
                let _ = spawned.child.wait();
                let _ = write_slot_state(
                    &self.state_dir,
                    &service_name,
                    OnDemandLifecycleState::Dormant,
                );
                return Err(SupervisorError::StartupFailed(format!(
                    "supervisor shut down while waking on-demand service {service_name:?}"
                )));
            }
            receipt.processes.insert(service_name.clone(), rec);
            if !receipt.startup_order.contains(&service_name) {
                receipt.startup_order.push(service_name.clone());
            }
            receipt.save(&self.receipt_path)?;
            write_slot_state(&self.state_dir, &service_name, OnDemandLifecycleState::Active)?;
            #[cfg(windows)]
            spawned.job.bind_lifetime(&spawned.child)?;
        }

        Ok(WakeReport {
            ok: true,
            service: service_name,
            action: "started".to_string(),
            state: OnDemandLifecycleState::Active,
            pid: Some(pid),
            launch_id: Some(active_launch_id),
            launch_generation: active_generation,
        })
    }

    pub fn reconcile(
        &self,
        requested_service: &str,
        pending: u64,
        startup_grace_ms: u64,
    ) -> Result<ReconcileReport, SupervisorError> {
        let registry = OnDemandRegistry::load(&self.ondemand_registry_path, &self.service_slot)?;
        let service_name = registry
            .resolve_service_name(requested_service)
            .ok_or_else(|| {
                SupervisorError::PlanValidation(format!(
                    "on-demand service {requested_service:?} is not registered"
                ))
            })?
            .to_string();

        if pending > 0 {
            let wake = self.wake(&service_name, startup_grace_ms)?;
            return Ok(ReconcileReport {
                ok: wake.ok,
                service: wake.service,
                pending,
                action: wake.action,
                state: wake.state,
                pid: wake.pid,
            });
        }

        let st = self.status()?;
        let current = st.on_demand.get(&service_name);
        let state = current
            .map(|entry| entry.state)
            .unwrap_or(OnDemandLifecycleState::Dormant);
        let pid = current.and_then(|entry| entry.pid);
        let action = match state {
            OnDemandLifecycleState::Dormant => "dormant",
            OnDemandLifecycleState::Starting => "starting",
            OnDemandLifecycleState::Active => "already_active",
            OnDemandLifecycleState::Draining => "draining",
        };
        Ok(ReconcileReport {
            ok: true,
            service: service_name,
            pending,
            action: action.to_string(),
            state,
            pid,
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
        self.down_if_current(timeout_ms, None)
    }

    fn down_if_current(
        &self,
        timeout_ms: u64,
        watched: Option<&SupervisorReceipt>,
    ) -> Result<DownReport, SupervisorError> {
        let _lock = FileLock::try_lock_exclusive(&self.lock_path).map_err(|_| {
            SupervisorError::LockHeld(format!(
                "another supervisor holds {}",
                self.lock_path.display()
            ))
        })?;

        let receipt = SupervisorReceipt::load(&self.receipt_path, &self.service_slot)?;
        if let Some(previous) = watched {
            if previous.launch_id != receipt.launch_id
                || previous.launch_generation != receipt.launch_generation
            {
                return Ok(DownReport {
                    ok: true,
                    ..Default::default()
                });
            }
        }
        let cur_boot = host_boot_id();

        let mut stopped_order = Vec::new();
        let mut skipped_pid_reused = Vec::new();
        let mut unverifiable = Vec::new();
        let mut leftover_owned = Vec::new();
        let mut min_ticks: Option<u64> = None;
        let mut owned_alive: Vec<(String, &ManagedProcessReceipt)> = Vec::new();

        for name in receipt.teardown_order() {
            let Some(rec) = receipt.processes.get(&name) else {
                continue;
            };
            if let Some(t) = rec.start_ticks.as_deref().and_then(parse_start_ticks_u64) {
                min_ticks = Some(min_ticks.map_or(t, |cur| cur.min(t)));
            }
            match reconcile_process(&receipt, rec, cur_boot.as_deref()) {
                ProcessReconcileState::AliveOwned => {
                    owned_alive.push((name, rec));
                }
                ProcessReconcileState::PidReused => {
                    skipped_pid_reused.push(name);
                }
                ProcessReconcileState::Unverifiable(reason) => {
                    unverifiable.push(format!("{name}: {reason}"));
                }
                ProcessReconcileState::ExitedOrRebooted => {}
            }
        }

        if !unverifiable.is_empty() {
            let mut locked = receipt;
            locked.locked_unverified = true;
            locked.locked_reason = Some(unverifiable.join("; "));
            locked.save(&self.receipt_path)?;
            return Ok(DownReport {
                unverifiable_processes: unverifiable,
                skipped_pid_reused,
                ..Default::default()
            });
        }

        let owned_pids: Vec<u32> = owned_alive.iter().map(|(_, rec)| rec.pid).collect();
        let owned_pgids: Vec<u32> = owned_alive
            .iter()
            .filter_map(|(_, rec)| rec.pgid)
            .collect();
        let mut pre_descendants: BTreeMap<u32, Option<String>> = BTreeMap::new();
        for dpid in collect_process_tree_descendants(&owned_pids, &owned_pgids) {
            let ident = inspect_process(dpid);
            if ident.alive {
                pre_descendants.insert(dpid, ident.start_ticks);
            }
        }

        for (name, rec) in owned_alive {
            #[cfg(windows)]
            let gone = crate::windows_job::stop_owned(rec, timeout_ms)?;
            #[cfg(unix)]
            let gone = terminate_process_tree(rec.pid, rec.pgid, timeout_ms)
                .map_err(SupervisorError::Os)?;
            if gone {
                stopped_order.push(name);
            } else {
                leftover_owned.push(name);
            }
        }

        let mut descendant_targets: BTreeMap<u32, Option<String>> = pre_descendants;
        if let Some(ref launch_id) = receipt.launch_id {
            for pid in find_launch_descendants(launch_id, min_ticks) {
                descendant_targets
                    .entry(pid)
                    .or_insert_with(|| inspect_process(pid).start_ticks);
            }
        }

        let mut leftover_descendants = Vec::new();
        for (pid, expected_ticks) in descendant_targets {
            let cur = inspect_process(pid);
            if !cur.alive {
                continue;
            }
            match (expected_ticks.as_deref(), cur.start_ticks.as_deref()) {
                (Some(exp), Some(obs)) if exp == obs => {
                    let gone = terminate_process_tree(pid, cur.pgid, 2000).unwrap_or(false);
                    if !gone {
                        leftover_descendants.push(pid);
                    }
                }
                (Some(_), Some(_)) => {
                    continue;
                }
                _ => {
                    unverifiable.push(format!(
                        "descendant pid {pid}: start_ticks unverifiable before termination"
                    ));
                    continue;
                }
            }
        }

        let ok = leftover_owned.is_empty()
            && leftover_descendants.is_empty()
            && unverifiable.is_empty();

        if ok {
            let cleared =
                SupervisorReceipt::empty(&self.service_slot, receipt.launch_generation);
            cleared.save(&self.receipt_path)?;
            if let Ok(reg) = OnDemandRegistry::load(&self.ondemand_registry_path, &self.service_slot)
            {
                for name in reg.specs.keys() {
                    let _ = std::fs::remove_file(slot_state_path(&self.state_dir, name));
                    clear_slot_wake(&self.state_dir, name);
                }
            }
            let _ = std::fs::remove_file(&self.ondemand_registry_path);
        } else if !unverifiable.is_empty() {
            let mut locked = receipt.clone();
            locked.locked_unverified = true;
            locked.locked_reason = Some(unverifiable.join("; "));
            locked.save(&self.receipt_path)?;
        }

        let mut stopped = stopped_order.clone();
        stopped.sort();
        skipped_pid_reused.sort();
        Ok(DownReport {
            ok,
            stopped,
            stopped_order,
            skipped_pid_reused,
            unverifiable_processes: unverifiable,
            leftover_owned_processes: leftover_owned,
            leftover_descendant_pids: leftover_descendants,
        })
    }

    pub fn watch_parent(
        &self,
        parent_pid: u32,
        parent_start_ticks: Option<&str>,
        timeout_ms: u64,
    ) -> Result<DownReport, SupervisorError> {
        let watched = SupervisorReceipt::load(&self.receipt_path, &self.service_slot)?;
        wait_for_pid_exit(parent_pid, parent_start_ticks).map_err(SupervisorError::Os)?;
        self.down_if_current(timeout_ms, Some(&watched))
    }
}

fn verify_ondemand_spec_privileges(
    svc: &ServicePlanEntry,
    manifest: Option<&PrivilegeManifest>,
) -> Result<(), SupervisorError> {
    if let Some(pm) = manifest {
        let allowed_for_svc: std::collections::BTreeSet<&str> = pm
            .service_allowed_env
            .get(&svc.name)
            .map(|list| list.iter().map(|s| s.as_str()).collect())
            .unwrap_or_default();
        for env_key in svc.env.keys() {
            if pm.privileged_env_keys.iter().any(|k| k == env_key)
                && !allowed_for_svc.contains(env_key.as_str())
            {
                return Err(SupervisorError::PlanValidation(format!(
                    "on-demand service {:?} must not receive privileged env {:?} per runtime manifest",
                    svc.name, env_key
                )));
            }
        }
    }
    Ok(())
}

struct SpawnedChild {
    child: Child,
    #[cfg(windows)]
    job: crate::windows_job::Job,
}

fn apply_session_key(cmd: &mut Command, key: Option<&str>) {
    if let Some(key) = key {
        cmd.env_remove("LOCAL_SESSION_BOOTSTRAP_SECRET_FILE");
        cmd.env("LOCAL_SESSION_BOOTSTRAP_SECRET", key);
    }
}

fn run_init_step(
    step: &InitStepEntry,
    log_path: &Path,
    launch_id: &str,
    session_key: Option<&str>,
) -> Result<(), SupervisorError> {
    std::fs::create_dir_all(&step.cwd)?;
    let log_file = OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(log_path)?;
    let stderr_file = log_file.try_clone()?;

    let mut cmd = Command::new(&step.argv[0]);
    if step.argv.len() > 1 {
        cmd.args(&step.argv[1..]);
    }
    cmd.current_dir(&step.cwd);
    cmd.env_clear();
    for (k, v) in &step.env {
        cmd.env(k, v);
    }
    if step.name == "personal-bootstrap" {
        apply_session_key(&mut cmd, session_key);
    }
    cmd.env("YOAO_SUPERVISOR_LAUNCH_ID", launch_id);
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::from(log_file));
    cmd.stderr(Stdio::from(stderr_file));

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        unsafe {
            cmd.pre_exec(|| {
                if libc::setsid() == -1 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
    }

    #[cfg(unix)]
    let mut child = cmd.spawn()?;
    #[cfg(windows)]
    let (mut child, job) = crate::windows_job::Job::spawn(&mut cmd, launch_id, &step.name)?;
    #[cfg(unix)]
    let pid = child.id();
    #[cfg(unix)]
    let pgid = inspect_process_no_reap(pid).pgid.or(Some(pid));
    let deadline = Instant::now() + Duration::from_millis(step.timeout_ms.max(100));

    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                #[cfg(windows)]
                if !job.stop(2000)? {
                    return Err(SupervisorError::StartupFailed(format!(
                        "init step {:?} left running descendants", step.name
                    )));
                }
                if status.success() {
                    return Ok(());
                }
                return Err(SupervisorError::StartupFailed(format!(
                    "init step {:?} failed with status={status} (log={})",
                    step.name,
                    log_path.display()
                )));
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    #[cfg(windows)]
                    job.stop(2000)?;
                    #[cfg(unix)]
                    terminate_process_tree(pid, pgid, 2000)?;
                    let _ = child.wait();
                    return Err(SupervisorError::StartupFailed(format!(
                        "init step {:?} timed out after {}ms (log={})",
                        step.name,
                        step.timeout_ms,
                        log_path.display()
                    )));
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(err) => {
                #[cfg(windows)]
                job.stop(2000)?;
                #[cfg(unix)]
                terminate_process_tree(pid, pgid, 2000)?;
                let _ = child.wait();
                return Err(SupervisorError::StartupFailed(format!(
                    "init step {:?} wait error: {err} (log={})",
                    step.name,
                    log_path.display()
                )));
            }
        }
    }
}

fn spawn_managed_service(
    svc: &ServicePlanEntry,
    log_path: &Path,
    launch_id: &str,
    session_key: Option<&str>,
) -> Result<SpawnedChild, SupervisorError> {
    if let (Some(backend), Some(ReadinessProbe::Redis { password: Some(pw), .. })) =
        (svc.queue_backend, &svc.readiness_probe)
    {
        // Materialize only after acquiring the workspace lock; argv is persisted.
        let directory = Path::new(&svc.cwd);
        ensure_private_dir(directory).map_err(SupervisorError::Os)?;
        let config = match backend {
            QueueBackend::Valkey => format!("requirepass {}\n", serde_json::json!(pw)),
            QueueBackend::Garnet => serde_json::json!({
                "AuthenticationMode": "Password", "Password": pw,
            })
            .to_string(),
        };
        atomic_write_bytes(&directory.join("queue-auth.conf"), config.as_bytes(), true)
            .map_err(SupervisorError::Os)?;
    }
    let log_file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(log_path)?;
    let stderr_file = log_file.try_clone()?;

    #[cfg(windows)]
    let mut cmd = if svc.name == "postgres"
        && matches!(svc.readiness_probe, Some(ReadinessProbe::Postgres { .. }))
        && Path::new(&svc.argv[0]).file_name() == Some("pg_ctl.exe".as_ref())
    {
        let mut cmd = Command::new(std::env::current_exe()?);
        cmd.arg("postgres-child").arg(&svc.argv[0]);
        cmd
    } else {
        Command::new(&svc.argv[0])
    };
    #[cfg(unix)]
    let mut cmd = Command::new(&svc.argv[0]);
    cmd.args(&svc.argv[1..]);
    cmd.current_dir(&svc.cwd);
    cmd.env_clear();
    for (k, v) in &svc.env {
        cmd.env(k, v);
    }
    if svc.name == "api" {
        apply_session_key(&mut cmd, session_key);
    }
    cmd.env("YOAO_SUPERVISOR_LAUNCH_ID", launch_id);
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::from(log_file));
    cmd.stderr(Stdio::from(stderr_file));

    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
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
        let (child, job) = crate::windows_job::Job::spawn(&mut cmd, launch_id, &svc.name)?;
        Ok(SpawnedChild { child, job })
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
    #[cfg(unix)]
    use crate::plan::PrivilegeManifest;
    use crate::plan::ServicePhase;
    use crate::probe::ReadinessProbe;

    #[cfg(unix)]
    fn free_loopback_port() -> u16 {
        TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port()
    }

    fn simple_service(
        name: &str,
        argv: Vec<String>,
        cwd: &Path,
        port: Option<u16>,
        phase: ServicePhase,
        depends_on: Vec<String>,
        probe: Option<ReadinessProbe>,
    ) -> ServicePlanEntry {
        let mut env = BTreeMap::new();
        env.insert("PATH".into(), "/usr/bin:/bin".into());
        ServicePlanEntry {
            name: name.to_string(),
            argv,
            cwd: cwd.to_string_lossy().into_owned(),
            port,
            singleton: name == "api" || name == "celery-beat" || name == "plugin-deployer",
            env,
            phase,
            depends_on,
            readiness_probe: probe,
            queue_backend: None,
            readiness_timeout_ms: 5_000,
            activation: ActivationMode::Always,
            idle_timeout_secs: None,
            queues: vec![],
        }
    }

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

        let plan = LaunchPlan {
            schema_version: 1,
            service_slot: "test-slot".to_string(),
            state_dir: state_dir.to_string_lossy().into_owned(),
            bind_host: "127.0.0.1".to_string(),
            config_path: None,
            allow_custom_service_names: false,
            loopback_only: true,
            data_ownership: None,
            privilege_manifest: None,
            infra_services: vec![],
            init_steps: vec![],
            services: vec![simple_service(
                "api",
                vec![
                    "/bin/sh".to_string(),
                    "-c".to_string(),
                    "echo 'Bearer secret_live_token_9999999'; sleep 30".to_string(),
                ],
                &cwd,
                None,
                ServicePhase::App,
                vec![],
                None,
            )],
        };

        let sup = NativeSupervisor::new(state_dir.clone(), "test-slot".to_string()).unwrap();
        let chk = sup.check(&plan);
        assert!(chk.ok, "check failed: {:?}", chk.failed_components);

        let up = sup.up(&plan, 150).unwrap();
        assert!(up.ok);
        assert_eq!(up.launch_generation, 1);
        assert_eq!(up.started, vec!["api".to_string()]);

        let dup = sup.up(&plan, 100);
        assert!(matches!(dup, Err(SupervisorError::AlreadyRunning(_))));

        let st = sup.status().unwrap();
        assert_eq!(st.alive_count, 1);
        assert!(st.services["api"].alive);

        let logs = sup.logs("api", 50).unwrap();
        assert!(logs.contains("Bearer [REDACTED]"));
        assert!(!logs.contains("secret_live_token_9999999"));

        let watched = SupervisorReceipt::load(&sup.receipt_path, "test-slot").unwrap();
        let down = sup.down(3000).unwrap();
        assert!(down.ok);
        assert_eq!(down.stopped, vec!["api".to_string()]);

        let replacement = sup.up(&plan, 150).unwrap();
        let stale = sup.down_if_current(500, Some(&watched)).unwrap();
        assert!(stale.ok && stale.stopped.is_empty());
        let current = sup.status().unwrap();
        assert_eq!(current.launch_generation, replacement.launch_generation);
        assert_eq!(current.alive_count, 1);
        assert!(sup.down(3000).unwrap().ok);

        let st_after = sup.status().unwrap();
        assert_eq!(st_after.alive_count, 0);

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

        let mut unverified = SupervisorReceipt::empty("test-slot", 6);
        unverified.supervisor = Some(NATIVE_SUPERVISOR_KIND.to_string());
        unverified.launch_id = Some("unverified-launch".to_string());
        unverified.processes.insert(
            "api".to_string(),
            ManagedProcessReceipt {
                name: "api".to_string(),
                pid: std::process::id(),
                pgid: Some(std::process::id()),
                start_ticks: None,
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

    #[cfg(unix)]
    #[test]
    fn reaps_detached_setsid_grandchild_and_cleans_up_on_parent_exit() {
        let tmp = std::env::temp_dir().join(format!("yoao-host-watch-{}", uuid::Uuid::new_v4()));
        let state_dir = tmp.join("host");
        let cwd = tmp.join("work");
        std::fs::create_dir_all(&cwd).unwrap();

        let gc_pid_file = tmp.join("grandchild.pid");
        let python = "/usr/bin/python3";
        if !Path::new(python).is_file() {
            let _ = std::fs::remove_dir_all(&tmp);
            return;
        }
        let child_script = format!(
            "import subprocess, time; p = subprocess.Popen(['/bin/sleep', '45'], start_new_session=True); open({:?}, 'w').write(str(p.pid)); time.sleep(45)",
            gc_pid_file.to_string_lossy()
        );

        let plan = LaunchPlan {
            schema_version: 1,
            service_slot: "watch-slot".to_string(),
            state_dir: state_dir.to_string_lossy().into_owned(),
            bind_host: "127.0.0.1".to_string(),
            config_path: None,
            allow_custom_service_names: false,
            loopback_only: true,
            data_ownership: None,
            privilege_manifest: None,
            infra_services: vec![],
            init_steps: vec![],
            services: vec![simple_service(
                "api",
                vec![python.to_string(), "-c".to_string(), child_script],
                &cwd,
                None,
                ServicePhase::App,
                vec![],
                None,
            )],
        };

        let sup = NativeSupervisor::new(state_dir.clone(), "watch-slot".to_string()).unwrap();
        let up = sup.up(&plan, 250).unwrap();
        assert!(up.ok);

        let mut gc_pid = 0u32;
        for _ in 0..40 {
            if let Ok(raw) = std::fs::read_to_string(&gc_pid_file) {
                if let Ok(parsed) = raw.trim().parse::<u32>() {
                    gc_pid = parsed;
                    break;
                }
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(gc_pid > 0, "grandchild PID was not written");
        assert!(inspect_process(gc_pid).alive, "detached grandchild should be alive");

        let mut parent = Command::new("/bin/sleep").arg("30").spawn().unwrap();
        let parent_pid = parent.id();
        let parent_ticks = inspect_process(parent_pid).start_ticks;

        let watch_state_dir = state_dir.clone();
        let watcher = std::thread::spawn(move || {
            let wsup = NativeSupervisor::new(watch_state_dir, "watch-slot".to_string()).unwrap();
            wsup.watch_parent(parent_pid, parent_ticks.as_deref(), 3000)
                .unwrap()
        });
        std::thread::sleep(Duration::from_millis(80));

        let _ = parent.kill();
        let _ = parent.wait();
        let report = watcher.join().unwrap();
        assert!(report.ok, "watch_parent down report not ok: {:?}", report);
        assert_eq!(report.stopped, vec!["api".to_string()]);
        assert!(
            !inspect_process(gc_pid).alive,
            "detached setsid grandchild pid {gc_pid} leaked after parent death"
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[cfg(unix)]
    #[test]
    fn dependency_ordered_startup_protocol_probes_init_steps_and_reverse_down() {
        let python = "/usr/bin/python3";
        if !Path::new(python).is_file() {
            return;
        }
        let tmp = std::env::temp_dir().join(format!("yoao-host-d3b1-{}", uuid::Uuid::new_v4()));
        let data_dir = tmp.join("data");
        let state_dir = data_dir.join("host");
        let cwd = tmp.join("work");
        std::fs::create_dir_all(&cwd).unwrap();

        let order_log = tmp.join("order.log");
        let pg_port = free_loopback_port();
        let s3_port = free_loopback_port();
        let q_port = free_loopback_port();
        let api_port = free_loopback_port();

        let pg_script = format!(
            "import socket\nopen({:?}, 'a').write('postgres\\n')\ns = socket.socket()\ns.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)\ns.bind(('127.0.0.1', {pg_port}))\ns.listen(5)\nwhile True:\n    c, _ = s.accept()\n    c.recv(8)\n    c.sendall(b'N')\n    c.close()\n",
            order_log.to_string_lossy()
        );
        let s3_script = format!(
            "import socket\nopen({:?}, 'a').write('object-storage\\n')\ns = socket.socket()\ns.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)\ns.bind(('127.0.0.1', {s3_port}))\ns.listen(5)\nwhile True:\n    c, _ = s.accept()\n    c.recv(256)\n    c.sendall(b'HTTP/1.1 200 OK\\r\\nContent-Length: 2\\r\\n\\r\\nok')\n    c.close()\n",
            order_log.to_string_lossy()
        );
        let q_script = format!(
            "import socket\nopen({:?}, 'a').write('queue\\n')\ns = socket.socket()\ns.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)\ns.bind(('127.0.0.1', {q_port}))\ns.listen(5)\nwhile True:\n    c, _ = s.accept()\n    c.recv(64)\n    c.sendall(b'+PONG\\r\\n')\n    c.close()\n",
            order_log.to_string_lossy()
        );
        let init_script = format!(
            "open({:?}, 'a').write('init-migrate\\n')",
            order_log.to_string_lossy()
        );
        let api_script = format!(
            "import socket\nopen({:?}, 'a').write('api\\n')\ns = socket.socket()\ns.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)\ns.bind(('127.0.0.1', {api_port}))\ns.listen(5)\nwhile True:\n    c, _ = s.accept()\n    c.recv(256)\n    c.sendall(b'HTTP/1.1 200 OK\\r\\nContent-Length: 2\\r\\n\\r\\nok')\n    c.close()\n",
            order_log.to_string_lossy()
        );
        let worker_script = format!(
            "import time; open({:?}, 'a').write('celery-worker\\n'); time.sleep(30)",
            order_log.to_string_lossy()
        );

        let plan = LaunchPlan {
            schema_version: 2,
            service_slot: "d3b1-full".to_string(),
            state_dir: state_dir.to_string_lossy().into_owned(),
            bind_host: "127.0.0.1".to_string(),
            config_path: None,
            allow_custom_service_names: false,
            loopback_only: true,
            data_ownership: Some(DataOwnershipGuard {
                edition: "personal".to_string(),
                data_dir: data_dir.to_string_lossy().into_owned(),
                marker_file: data_dir
                    .join(".yoao-workspace-owner.json")
                    .to_string_lossy()
                    .into_owned(),
                reject_dev_defaults: true,
            }),
            privilege_manifest: None,
            infra_services: vec![
                simple_service(
                    "postgres",
                    vec![python.to_string(), "-c".to_string(), pg_script],
                    &cwd,
                    Some(pg_port),
                    ServicePhase::Infra,
                    vec![],
                    Some(ReadinessProbe::Postgres {
                        host: "127.0.0.1".to_string(),
                        port: pg_port,
                    }),
                ),
                simple_service(
                    "object-storage",
                    vec![python.to_string(), "-c".to_string(), s3_script],
                    &cwd,
                    Some(s3_port),
                    ServicePhase::Infra,
                    vec!["postgres".to_string()],
                    Some(ReadinessProbe::Http {
                        host: "127.0.0.1".to_string(),
                        port: s3_port,
                        path: "/health".to_string(),
                        expected_statuses: vec![200],
                    }),
                ),
                simple_service(
                    "queue",
                    vec![python.to_string(), "-c".to_string(), q_script],
                    &cwd,
                    Some(q_port),
                    ServicePhase::Infra,
                    vec!["object-storage".to_string()],
                    Some(ReadinessProbe::Redis {
                        host: "127.0.0.1".to_string(),
                        port: q_port,
                        password: None,
                    }),
                ),
            ],
            init_steps: vec![InitStepEntry {
                name: "migrate".to_string(),
                argv: vec![python.to_string(), "-c".to_string(), init_script],
                cwd: cwd.to_string_lossy().into_owned(),
                env: BTreeMap::new(),
                timeout_ms: 5_000,
            }],
            services: vec![
                simple_service(
                    "api",
                    vec![python.to_string(), "-c".to_string(), api_script],
                    &cwd,
                    Some(api_port),
                    ServicePhase::App,
                    vec!["queue".to_string()],
                    Some(ReadinessProbe::Http {
                        host: "127.0.0.1".to_string(),
                        port: api_port,
                        path: "/health".to_string(),
                        expected_statuses: vec![200],
                    }),
                ),
                simple_service(
                    "celery-worker",
                    vec![python.to_string(), "-c".to_string(), worker_script],
                    &cwd,
                    None,
                    ServicePhase::App,
                    vec!["api".to_string()],
                    None,
                ),
            ],
        };

        let sup = NativeSupervisor::new(state_dir.clone(), "d3b1-full".to_string()).unwrap();
        let up = sup.up(&plan, 150).unwrap();
        assert!(up.ok);
        assert_eq!(
            up.started,
            vec!["postgres", "object-storage", "queue", "api", "celery-worker"]
        );
        assert_eq!(up.init_steps_completed, vec!["migrate"]);

        let recorded_order: Vec<String> = std::fs::read_to_string(&order_log)
            .unwrap()
            .lines()
            .map(|s| s.to_string())
            .collect();
        assert_eq!(
            recorded_order,
            vec![
                "postgres",
                "object-storage",
                "queue",
                "init-migrate",
                "api",
                "celery-worker"
            ]
        );

        let down = sup.down(3000).unwrap();
        assert!(down.ok);
        assert_eq!(
            down.stopped_order,
            vec!["celery-worker", "api", "queue", "object-storage", "postgres"]
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[cfg(unix)]
    #[test]
    fn probe_and_init_failures_roll_back_in_reverse_order_preserving_data() {
        let python = "/usr/bin/python3";
        if !Path::new(python).is_file() {
            return;
        }
        let tmp = std::env::temp_dir().join(format!("yoao-host-rb-{}", uuid::Uuid::new_v4()));
        let data_dir = tmp.join("data");
        let state_dir = data_dir.join("host");
        let cwd = tmp.join("work");
        std::fs::create_dir_all(&cwd).unwrap();
        let user_data_file = data_dir.join("user-annotations.json");
        std::fs::create_dir_all(&data_dir).unwrap();
        std::fs::write(&user_data_file, r#"{"keep": true}"#).unwrap();

        let pg_port = free_loopback_port();
        let pg_pid_file = tmp.join("pg.pid");
        let pg_script = format!(
            "import os, socket\nopen({:?}, 'w').write(str(os.getpid()))\ns = socket.socket()\ns.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)\ns.bind(('127.0.0.1', {pg_port}))\ns.listen(5)\nwhile True:\n    c, _ = s.accept()\n    c.recv(8)\n    c.sendall(b'N')\n    c.close()\n",
            pg_pid_file.to_string_lossy()
        );
        let bad_init_script =
            "import sys; print('Bearer leaked_init_token_987654321'); sys.exit(2)";

        let plan = LaunchPlan {
            schema_version: 2,
            service_slot: "rb-slot".to_string(),
            state_dir: state_dir.to_string_lossy().into_owned(),
            bind_host: "127.0.0.1".to_string(),
            config_path: None,
            allow_custom_service_names: false,
            loopback_only: true,
            data_ownership: Some(DataOwnershipGuard {
                edition: "personal".to_string(),
                data_dir: data_dir.to_string_lossy().into_owned(),
                marker_file: data_dir
                    .join(".yoao-workspace-owner.json")
                    .to_string_lossy()
                    .into_owned(),
                reject_dev_defaults: true,
            }),
            privilege_manifest: None,
            infra_services: vec![simple_service(
                "postgres",
                vec![python.to_string(), "-c".to_string(), pg_script],
                &cwd,
                Some(pg_port),
                ServicePhase::Infra,
                vec![],
                Some(ReadinessProbe::Postgres {
                    host: "127.0.0.1".to_string(),
                    port: pg_port,
                }),
            )],
            init_steps: vec![InitStepEntry {
                name: "migrate".to_string(),
                argv: vec![python.to_string(), "-c".to_string(), bad_init_script.to_string()],
                cwd: cwd.to_string_lossy().into_owned(),
                env: BTreeMap::new(),
                timeout_ms: 5_000,
            }],
            services: vec![],
        };

        let sup = NativeSupervisor::new(state_dir.clone(), "rb-slot".to_string()).unwrap();
        let err = sup.up(&plan, 100).unwrap_err();
        assert!(matches!(err, SupervisorError::StartupFailed(_)));

        let pg_pid: u32 = std::fs::read_to_string(&pg_pid_file)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        assert!(!inspect_process(pg_pid).alive, "postgres must be rolled back");
        assert!(user_data_file.is_file(), "user data must be preserved");

        let diag_raw = std::fs::read_to_string(sup.diagnostics_path()).unwrap();
        assert!(!diag_raw.contains("leaked_init_token_987654321"));
        assert!(diag_raw.contains("Bearer [REDACTED]"));
        let diag: FailureDiagnostics = serde_json::from_str(&diag_raw).unwrap();
        assert_eq!(diag.failed_phase, "init");
        assert_eq!(diag.failed_target, "migrate");
        assert_eq!(diag.rolled_back, vec!["postgres"]);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[cfg(unix)]
    #[test]
    fn rejects_port_conflict_dev_defaults_team_ownership_and_privilege_leak() {
        let tmp = std::env::temp_dir().join(format!("yoao-host-guard-{}", uuid::Uuid::new_v4()));
        let data_dir = tmp.join("data");
        let state_dir = data_dir.join("host");
        let cwd = tmp.join("work");
        std::fs::create_dir_all(&cwd).unwrap();
        std::fs::create_dir_all(&data_dir).unwrap();

        let occupied = TcpListener::bind("127.0.0.1:0").unwrap();
        let busy_port = occupied.local_addr().unwrap().port();

        let mut base_plan = LaunchPlan {
            schema_version: 2,
            service_slot: "guard-slot".to_string(),
            state_dir: state_dir.to_string_lossy().into_owned(),
            bind_host: "127.0.0.1".to_string(),
            config_path: None,
            allow_custom_service_names: false,
            loopback_only: true,
            data_ownership: Some(DataOwnershipGuard {
                edition: "personal".to_string(),
                data_dir: data_dir.to_string_lossy().into_owned(),
                marker_file: data_dir
                    .join(".yoao-workspace-owner.json")
                    .to_string_lossy()
                    .into_owned(),
                reject_dev_defaults: true,
            }),
            privilege_manifest: Some(PrivilegeManifest {
                allowed_services: vec!["api".to_string(), "celery-worker".to_string()],
                privileged_env_keys: vec![
                    "YOAO_MASTER_KEY".to_string(),
                    "EXPORT_EXECUTION_DATABASE_URL".to_string(),
                ],
                service_allowed_env: BTreeMap::from([
                    ("api".to_string(), vec!["YOAO_MASTER_KEY".to_string()]),
                    ("celery-worker".to_string(), vec![]),
                ]),
            }),
            infra_services: vec![],
            init_steps: vec![],
            services: vec![simple_service(
                "api",
                vec!["/bin/sleep".to_string(), "5".to_string()],
                &cwd,
                Some(busy_port),
                ServicePhase::App,
                vec![],
                None,
            )],
        };

        let sup = NativeSupervisor::new(state_dir.clone(), "guard-slot".to_string()).unwrap();
        let port_err = sup.up(&base_plan, 50).unwrap_err();
        assert!(matches!(port_err, SupervisorError::PortBusy(_)));

        base_plan.services[0].port = None;
        base_plan.services[0]
            .env
            .insert("SECRET_KEY".to_string(), "dev-secret-change-in-production".to_string());
        assert!(matches!(
            base_plan.validate(),
            Err(SupervisorError::PlanValidation(_))
        ));

        base_plan.services[0].env.remove("SECRET_KEY");
        base_plan.bind_host = "0.0.0.0".to_string();
        assert!(matches!(
            base_plan.validate(),
            Err(SupervisorError::PlanValidation(_))
        ));

        base_plan.bind_host = "127.0.0.1".to_string();
        let mut leaky_worker = simple_service(
            "celery-worker",
            vec!["/bin/sleep".to_string(), "5".to_string()],
            &cwd,
            None,
            ServicePhase::App,
            vec![],
            None,
        );
        leaky_worker.env.insert(
            "EXPORT_EXECUTION_DATABASE_URL".to_string(),
            "postgresql://exp:pw@127.0.0.1:5432/db".to_string(),
        );
        base_plan.services.push(leaky_worker);
        assert!(matches!(
            base_plan.validate(),
            Err(SupervisorError::PlanValidation(_))
        ));

        base_plan.services.pop();
        let marker_path = data_dir.join(".yoao-workspace-owner.json");
        std::fs::write(
            &marker_path,
            serde_json::json!({
                "schema_version": 1,
                "edition": "team",
                "data_dir": data_dir.to_string_lossy(),
                "service_slot": "team-slot",
                "host_boot_id": null
            })
            .to_string(),
        )
        .unwrap();
        let own_err = sup.up(&base_plan, 50).unwrap_err();
        assert!(matches!(own_err, SupervisorError::DataOwnership(_)));

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[cfg(unix)]
    #[test]
    fn on_demand_slots_start_dormant_dedupe_concurrent_wake_reconcile_and_clean_down() {
        let tmp = std::env::temp_dir().join(format!("yoao-host-od-{}", uuid::Uuid::new_v4()));
        let state_dir = tmp.join("host");
        let cwd = tmp.join("work");
        std::fs::create_dir_all(&cwd).unwrap();

        let mut export_svc = simple_service(
            "celery-worker-export",
            vec!["/bin/sleep".to_string(), "30".to_string()],
            &cwd,
            None,
            ServicePhase::App,
            vec!["api".to_string()],
            None,
        );
        export_svc.activation = ActivationMode::OnDemand;
        export_svc.idle_timeout_secs = Some(30);
        export_svc.queues = vec!["export".to_string()];

        let mut pyramid_svc = simple_service(
            "celery-worker-image-pyramid",
            vec!["/bin/sleep".to_string(), "30".to_string()],
            &cwd,
            None,
            ServicePhase::App,
            vec!["api".to_string()],
            None,
        );
        pyramid_svc.activation = ActivationMode::OnDemand;
        pyramid_svc.idle_timeout_secs = Some(30);
        pyramid_svc.queues = vec!["image-pyramid".to_string()];

        let plan = LaunchPlan {
            schema_version: 2,
            service_slot: "od-slot".to_string(),
            state_dir: state_dir.to_string_lossy().into_owned(),
            bind_host: "127.0.0.1".to_string(),
            config_path: None,
            allow_custom_service_names: false,
            loopback_only: true,
            data_ownership: None,
            privilege_manifest: None,
            infra_services: vec![],
            init_steps: vec![],
            services: vec![
                simple_service(
                    "api",
                    vec!["/bin/sleep".to_string(), "30".to_string()],
                    &cwd,
                    None,
                    ServicePhase::App,
                    vec![],
                    None,
                ),
                simple_service(
                    "celery-worker-jobs-recovery",
                    vec!["/bin/sleep".to_string(), "30".to_string()],
                    &cwd,
                    None,
                    ServicePhase::App,
                    vec!["api".to_string()],
                    None,
                ),
                export_svc,
                pyramid_svc,
            ],
        };

        let sup = NativeSupervisor::new(state_dir.clone(), "od-slot".to_string()).unwrap();
        let up = sup.up(&plan, 100).unwrap();
        assert!(up.ok);
        assert_eq!(up.started, vec!["api", "celery-worker-jobs-recovery"]);
        assert_eq!(
            up.dormant,
            vec!["celery-worker-export", "celery-worker-image-pyramid"]
        );

        let st0 = sup.status().unwrap();
        assert_eq!(st0.alive_count, 2);
        assert_eq!(
            st0.on_demand["celery-worker-export"].state,
            OnDemandLifecycleState::Dormant
        );
        assert_eq!(
            st0.on_demand["celery-worker-image-pyramid"].state,
            OnDemandLifecycleState::Dormant
        );

        let rec0 = sup.reconcile("image-pyramid", 0, 100).unwrap();
        assert_eq!(rec0.state, OnDemandLifecycleState::Dormant);
        assert_eq!(rec0.pid, None);

        let handles: Vec<_> = (0..6)
            .map(|_| {
                let sd = state_dir.clone();
                std::thread::spawn(move || {
                    let s = NativeSupervisor::new(sd, "od-slot".to_string()).unwrap();
                    s.wake("export", 120).unwrap()
                })
            })
            .collect();
        let results: Vec<WakeReport> = handles.into_iter().map(|h| h.join().unwrap()).collect();
        let started_count = results.iter().filter(|r| r.action == "started").count();
        let already_count = results
            .iter()
            .filter(|r| r.action == "already_active")
            .count();
        assert_eq!(started_count, 1, "concurrent wakes must start exactly one instance");
        assert_eq!(already_count, 5);
        let export_pid = results[0].pid.unwrap();
        assert!(results.iter().all(|r| r.pid == Some(export_pid)));

        let rec1 = sup.reconcile("image-pyramid", 3, 120).unwrap();
        assert_eq!(rec1.action, "started");
        assert_eq!(rec1.state, OnDemandLifecycleState::Active);
        let pyramid_pid = rec1.pid.unwrap();

        write_slot_state(
            &state_dir,
            "celery-worker-export",
            OnDemandLifecycleState::Draining,
        )
        .unwrap();
        let st_draining = sup.status().unwrap();
        assert_eq!(
            st_draining.on_demand["celery-worker-export"].state,
            OnDemandLifecycleState::Draining
        );
        assert_eq!(
            st_draining.on_demand["celery-worker-image-pyramid"].state,
            OnDemandLifecycleState::Active
        );
        assert_eq!(st_draining.alive_count, 4);

        let down = sup.down(3000).unwrap();
        assert!(down.ok);
        assert_eq!(down.stopped.len(), 4);
        assert!(!inspect_process(export_pid).alive);
        assert!(!inspect_process(pyramid_pid).alive);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn rejects_on_demand_for_always_on_critical_services() {
        let tmp = std::env::temp_dir().join(format!("yoao-host-od-rej-{}", uuid::Uuid::new_v4()));
        let state_dir = tmp.join("host");
        let cwd = tmp.join("work");
        std::fs::create_dir_all(&cwd).unwrap();

        for forbidden in [
            "api",
            "celery-beat",
            "celery-worker",
            "celery-worker-gpu-control",
            "celery-worker-jobs-recovery",
        ] {
            let mut svc = simple_service(
                forbidden,
                vec!["/bin/sleep".to_string(), "5".to_string()],
                &cwd,
                None,
                ServicePhase::App,
                vec![],
                None,
            );
            svc.activation = ActivationMode::OnDemand;
            svc.idle_timeout_secs = Some(30);
            let plan = LaunchPlan {
                schema_version: 2,
                service_slot: "rej-slot".to_string(),
                state_dir: state_dir.to_string_lossy().into_owned(),
                bind_host: "127.0.0.1".to_string(),
                config_path: None,
                allow_custom_service_names: false,
                loopback_only: true,
                data_ownership: None,
                privilege_manifest: None,
                infra_services: vec![],
                init_steps: vec![],
                services: vec![svc],
            };
            assert!(
                matches!(plan.validate(), Err(SupervisorError::PlanValidation(_))),
                "service {forbidden} must not be allowed as on_demand"
            );
        }

        let _ = std::fs::remove_dir_all(&tmp);
    }
}
