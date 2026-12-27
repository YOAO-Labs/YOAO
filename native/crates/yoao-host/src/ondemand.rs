use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use yoao_os::fs::{atomic_write_bytes, ensure_private_dir};

use crate::plan::{ActivationMode, PrivilegeManifest, ServicePlanEntry};
use crate::SupervisorError;

pub const ONDEMAND_REGISTRY_SCHEMA_VERSION: u32 = 1;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum OnDemandLifecycleState {
    Dormant,
    Starting,
    Active,
    Draining,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OnDemandRegistry {
    pub schema_version: u32,
    pub service_slot: String,
    pub bind_host: String,
    #[serde(default)]
    pub privilege_manifest: Option<PrivilegeManifest>,
    #[serde(default)]
    pub specs: BTreeMap<String, ServicePlanEntry>,
}

#[derive(Debug, Serialize)]
pub struct OnDemandServiceStatus {
    pub service: String,
    pub activation: ActivationMode,
    pub state: OnDemandLifecycleState,
    pub pid: Option<u32>,
    pub alive: bool,
    pub queues: Vec<String>,
    pub idle_timeout_secs: Option<u64>,
}

#[derive(Debug, Serialize)]
pub struct WakeReport {
    pub ok: bool,
    pub service: String,
    pub action: String,
    pub state: OnDemandLifecycleState,
    pub pid: Option<u32>,
    pub launch_id: Option<String>,
    pub launch_generation: u64,
}

#[derive(Debug, Serialize)]
pub struct ReconcileReport {
    pub ok: bool,
    pub service: String,
    pub pending: u64,
    pub action: String,
    pub state: OnDemandLifecycleState,
    pub pid: Option<u32>,
}

impl OnDemandRegistry {
    pub fn empty(service_slot: &str, bind_host: &str) -> Self {
        Self {
            schema_version: ONDEMAND_REGISTRY_SCHEMA_VERSION,
            service_slot: service_slot.to_string(),
            bind_host: bind_host.to_string(),
            privilege_manifest: None,
            specs: BTreeMap::new(),
        }
    }

    pub fn load(path: &Path, service_slot: &str) -> Result<Self, SupervisorError> {
        if !path.is_file() {
            return Ok(Self::empty(service_slot, "127.0.0.1"));
        }
        let raw = std::fs::read_to_string(path).map_err(|e| {
            SupervisorError::Receipt(format!(
                "cannot read on-demand registry {}: {e}",
                path.display()
            ))
        })?;
        let reg: Self = serde_json::from_str(&raw).map_err(|e| {
            SupervisorError::Receipt(format!(
                "corrupt on-demand registry JSON {}: {e}",
                path.display()
            ))
        })?;
        if reg.service_slot != service_slot {
            return Err(SupervisorError::IdentityLocked(format!(
                "service slot {service_slot:?} does not own this on-demand registry"
            )));
        }
        Ok(reg)
    }

    pub fn save(&self, path: &Path) -> Result<(), SupervisorError> {
        let mut bytes = serde_json::to_vec_pretty(self).map_err(|e| {
            SupervisorError::Receipt(format!("serialize on-demand registry: {e}"))
        })?;
        bytes.push(b'\n');
        atomic_write_bytes(path, &bytes, true).map_err(SupervisorError::Os)?;
        Ok(())
    }

    pub fn resolve_service_name<'a>(&'a self, requested: &str) -> Option<&'a str> {
        let cleaned = requested.trim();
        if self.specs.contains_key(cleaned) {
            return self.specs.get_key_value(cleaned).map(|(k, _)| k.as_str());
        }
        let prefixed = format!("celery-worker-{cleaned}");
        if self.specs.contains_key(&prefixed) {
            return self.specs.get_key_value(&prefixed).map(|(k, _)| k.as_str());
        }
        None
    }
}

pub fn slots_dir(state_dir: &Path) -> Result<PathBuf, SupervisorError> {
    let dir = state_dir.join("slots");
    ensure_private_dir(&dir).map_err(SupervisorError::Os)?;
    Ok(dir)
}

pub fn slot_service_dir(state_dir: &Path, service_name: &str) -> Result<PathBuf, SupervisorError> {
    let dir = slots_dir(state_dir)?.join(service_name);
    if !dir.exists() {
        ensure_private_dir(&dir).map_err(SupervisorError::Os)?;
    } else {
        let meta = std::fs::symlink_metadata(&dir).map_err(SupervisorError::Io)?;
        if meta.file_type().is_symlink() || !meta.is_dir() {
            return Err(SupervisorError::Receipt(format!(
                "invalid on-demand slot directory {}",
                dir.display()
            )));
        }
        #[cfg(unix)]
        yoao_os::fs::check_private_path(&dir, true).map_err(SupervisorError::Os)?;
    }
    Ok(dir)
}

pub fn slot_lock_path(state_dir: &Path, service_name: &str) -> PathBuf {
    state_dir.join("slots").join(format!("{service_name}.lock"))
}

pub fn slot_state_path(state_dir: &Path, service_name: &str) -> PathBuf {
    state_dir.join("slots").join(service_name).join("state")
}

pub fn slot_wake_path(state_dir: &Path, service_name: &str) -> PathBuf {
    state_dir.join("slots").join(service_name).join("wake")
}

pub fn write_slot_state(
    state_dir: &Path,
    service_name: &str,
    state: OnDemandLifecycleState,
) -> Result<(), SupervisorError> {
    let _ = slot_service_dir(state_dir, service_name)?;
    let label = match state {
        OnDemandLifecycleState::Dormant => "dormant\n",
        OnDemandLifecycleState::Starting => "starting\n",
        OnDemandLifecycleState::Active => "active\n",
        OnDemandLifecycleState::Draining => "draining\n",
    };
    #[cfg(windows)]
    let private_file = false;
    #[cfg(not(windows))]
    let private_file = true;
    atomic_write_bytes(
        &slot_state_path(state_dir, service_name),
        label.as_bytes(),
        private_file,
    )
    .map_err(SupervisorError::Os)?;
    Ok(())
}

pub fn read_slot_state(state_dir: &Path, service_name: &str) -> Option<OnDemandLifecycleState> {
    let raw = std::fs::read_to_string(slot_state_path(state_dir, service_name)).ok()?;
    match raw.trim() {
        "dormant" => Some(OnDemandLifecycleState::Dormant),
        "starting" => Some(OnDemandLifecycleState::Starting),
        "active" => Some(OnDemandLifecycleState::Active),
        "draining" => Some(OnDemandLifecycleState::Draining),
        _ => None,
    }
}

pub fn signal_slot_wake(state_dir: &Path, service_name: &str) -> Result<(), SupervisorError> {
    let _ = slot_service_dir(state_dir, service_name)?;
    let token = format!("{}\n", uuid::Uuid::new_v4().simple());
    #[cfg(windows)]
    let private_file = false;
    #[cfg(not(windows))]
    let private_file = true;
    atomic_write_bytes(
        &slot_wake_path(state_dir, service_name),
        token.as_bytes(),
        private_file,
    )
    .map_err(SupervisorError::Os)?;
    Ok(())
}

pub fn clear_slot_wake(state_dir: &Path, service_name: &str) {
    let _ = std::fs::remove_file(slot_wake_path(state_dir, service_name));
}
