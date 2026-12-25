use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;

use yoao_os::fs::atomic_write_bytes;
use yoao_os::process::{host_boot_id, verify_owned_process, IdentityCheck};

use crate::SupervisorError;

pub const RECEIPT_SCHEMA_VERSION: u32 = 2;
pub const NATIVE_SUPERVISOR_KIND: &str = "native-yoao-host";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ManagedProcessReceipt {
    pub name: String,
    pub pid: u32,
    pub pgid: Option<u32>,
    pub start_ticks: Option<String>,
    pub exe_path: Option<String>,
    pub argv: Vec<String>,
    pub log_path: String,
    pub port: Option<u16>,
    pub launch_id: String,
    pub launch_generation: u64,
    pub host_boot_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SupervisorReceipt {
    pub schema_version: u32,
    pub supervisor: Option<String>,
    pub service_slot: String,
    pub host_boot_id: Option<String>,
    pub launch_generation: u64,
    pub launch_id: Option<String>,
    pub bind_host: Option<String>,
    pub config_path: Option<String>,
    #[serde(default)]
    pub locked_unverified: bool,
    #[serde(default)]
    pub locked_reason: Option<String>,
    #[serde(default)]
    pub processes: BTreeMap<String, ManagedProcessReceipt>,
}

impl SupervisorReceipt {
    pub fn empty(service_slot: &str, generation: u64) -> Self {
        Self {
            schema_version: RECEIPT_SCHEMA_VERSION,
            supervisor: None,
            service_slot: service_slot.to_string(),
            host_boot_id: host_boot_id(),
            launch_generation: generation,
            launch_id: None,
            bind_host: None,
            config_path: None,
            locked_unverified: false,
            locked_reason: None,
            processes: BTreeMap::new(),
        }
    }

    pub fn load(path: &Path, service_slot: &str) -> Result<Self, SupervisorError> {
        if !path.is_file() {
            return Ok(Self::empty(service_slot, 0));
        }
        let raw = std::fs::read_to_string(path).map_err(|e| {
            SupervisorError::Receipt(format!("cannot read receipt {}: {e}", path.display()))
        })?;
        let receipt: Self = serde_json::from_str(&raw).map_err(|e| {
            SupervisorError::Receipt(format!("corrupt receipt JSON {}: {e}", path.display()))
        })?;
        Ok(receipt)
    }

    pub fn save(&self, path: &Path) -> Result<(), SupervisorError> {
        let mut bytes = serde_json::to_vec_pretty(self)
            .map_err(|e| SupervisorError::Receipt(format!("serialize receipt: {e}")))?;
        bytes.push(b'\n');
        atomic_write_bytes(path, &bytes, true).map_err(SupervisorError::Os)?;
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProcessReconcileState {
    AliveOwned,
    ExitedOrRebooted,
    PidReused,
    Unverifiable(String),
}

/// Reconcile a single recorded process against current host boot identity,
/// service slot, launch generation, and OS process creation identity.
///
/// Rules:
/// - If both receipt and current host have non-empty `host_boot_id` and they differ,
///   the machine genuinely rebooted so the old PID cannot belong to us.
/// - If `host_boot_id` matches (app restart on the same boot), NEVER assume old processes
///   are gone; verify creation identity (`start_ticks`, `launch_id`, `exe_path`).
/// - If `host_boot_id` is missing on either side while PID is alive, or creation identity
///   cannot be verified, return `Unverifiable` so the supervisor holds locked state.
pub fn reconcile_process(
    receipt: &SupervisorReceipt,
    proc_rec: &ManagedProcessReceipt,
    current_boot_id: Option<&str>,
) -> ProcessReconcileState {
    let rec_boot = proc_rec
        .host_boot_id
        .as_deref()
        .or(receipt.host_boot_id.as_deref())
        .filter(|s| !s.is_empty());
    let cur_boot = current_boot_id.filter(|s| !s.is_empty());

    if let (Some(rb), Some(cb)) = (rec_boot, cur_boot) {
        if rb != cb {
            return ProcessReconcileState::ExitedOrRebooted;
        }
    }

    match verify_owned_process(
        proc_rec.pid,
        proc_rec.start_ticks.as_deref(),
        Some(proc_rec.launch_id.as_str()),
        proc_rec.exe_path.as_deref(),
    ) {
        IdentityCheck::AliveOwned => {
            if rec_boot.is_none() || cur_boot.is_none() {
                ProcessReconcileState::Unverifiable(format!(
                    "process {} (pid={}) is alive without verifiable host_boot_id",
                    proc_rec.name, proc_rec.pid
                ))
            } else {
                ProcessReconcileState::AliveOwned
            }
        }
        IdentityCheck::NotRunning => ProcessReconcileState::ExitedOrRebooted,
        IdentityCheck::PidReused => ProcessReconcileState::PidReused,
        IdentityCheck::Unverifiable(reason) => ProcessReconcileState::Unverifiable(reason),
    }
}
