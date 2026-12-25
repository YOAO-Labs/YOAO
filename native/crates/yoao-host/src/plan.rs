use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::SupervisorError;

pub const PLAN_SCHEMA_VERSION: u32 = 1;

/// Authoritative managed service names from `runtime_manifest.py` plus test/custom
/// managed slots when explicitly validated.
const KNOWN_MANAGED_SERVICES: &[&str] = &[
    "api",
    "celery-beat",
    "celery-worker",
    "celery-worker-maintenance",
    "celery-worker-gpu",
    "celery-worker-cpu",
    "celery-worker-export",
    "celery-worker-image-pyramid",
    "celery-worker-gpu-control",
    "celery-worker-jobs-recovery",
    "plugin-deployer",
    "inference",
    "storage-gateway",
    "media-probe",
    "media",
    "mask-store",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ServicePlanEntry {
    pub name: String,
    pub argv: Vec<String>,
    pub cwd: String,
    #[serde(default)]
    pub port: Option<u16>,
    #[serde(default)]
    pub singleton: bool,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LaunchPlan {
    pub schema_version: u32,
    #[serde(default = "default_service_slot")]
    pub service_slot: String,
    pub state_dir: String,
    pub bind_host: String,
    #[serde(default)]
    pub config_path: Option<String>,
    #[serde(default)]
    pub allow_custom_service_names: bool,
    pub services: Vec<ServicePlanEntry>,
}

fn default_service_slot() -> String {
    "default".to_string()
}

impl LaunchPlan {
    pub fn from_file(path: &Path) -> Result<Self, SupervisorError> {
        let raw = std::fs::read_to_string(path).map_err(|e| {
            SupervisorError::PlanValidation(format!("cannot read plan {}: {e}", path.display()))
        })?;
        let plan: Self = serde_json::from_str(&raw).map_err(|e| {
            SupervisorError::PlanValidation(format!("invalid plan JSON {}: {e}", path.display()))
        })?;
        plan.validate()?;
        Ok(plan)
    }

    /// Generate a constrained launch plan once by invoking bundled Python `yoao-host.py export-plan`.
    pub fn generate_via_python(
        config_path: &Path,
        python_bin: &Path,
        host_script: &Path,
        compact: bool,
    ) -> Result<Self, SupervisorError> {
        let mut cmd = Command::new(python_bin);
        cmd.arg(host_script)
            .arg("--config")
            .arg(config_path)
            .arg("export-plan");
        if compact {
            cmd.arg("--compact");
        }
        let output = cmd.output().map_err(|e| {
            SupervisorError::PlanValidation(format!(
                "failed to run bundled Python plan generator ({}): {e}",
                python_bin.display()
            ))
        })?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(SupervisorError::PlanValidation(format!(
                "Python export-plan failed (rc={:?}): {}",
                output.status.code(),
                stderr.trim()
            )));
        }
        let plan: Self = serde_json::from_slice(&output.stdout).map_err(|e| {
            SupervisorError::PlanValidation(format!("invalid JSON from export-plan: {e}"))
        })?;
        plan.validate()?;
        Ok(plan)
    }

    pub fn validate(&self) -> Result<(), SupervisorError> {
        if self.schema_version != PLAN_SCHEMA_VERSION {
            return Err(SupervisorError::PlanValidation(format!(
                "unsupported plan schema_version {}; expected {}",
                self.schema_version, PLAN_SCHEMA_VERSION
            )));
        }
        if self.state_dir.trim().is_empty() || !Path::new(&self.state_dir).is_absolute() {
            return Err(SupervisorError::PlanValidation(format!(
                "state_dir must be a non-empty absolute path, got {:?}",
                self.state_dir
            )));
        }
        if self.service_slot.trim().is_empty()
            || !self
                .service_slot
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return Err(SupervisorError::PlanValidation(format!(
                "invalid service_slot {:?}",
                self.service_slot
            )));
        }
        if self.services.is_empty() {
            return Err(SupervisorError::PlanValidation(
                "launch plan must contain at least one managed service".to_string(),
            ));
        }

        let mut seen_names = BTreeSet::new();
        let mut seen_ports = BTreeSet::new();
        let mut beat_count = 0usize;
        let mut deployer_count = 0usize;

        for svc in &self.services {
            if svc.name.trim().is_empty()
                || !svc
                    .name
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
            {
                return Err(SupervisorError::PlanValidation(format!(
                    "invalid service name {:?}",
                    svc.name
                )));
            }
            if !self.allow_custom_service_names && !KNOWN_MANAGED_SERVICES.contains(&svc.name.as_str()) {
                return Err(SupervisorError::PlanValidation(format!(
                    "unrecognized managed service {:?} (not in runtime manifest)",
                    svc.name
                )));
            }
            if !seen_names.insert(svc.name.clone()) {
                return Err(SupervisorError::PlanValidation(format!(
                    "duplicate service {:?} in launch plan",
                    svc.name
                )));
            }
            if svc.name.starts_with("celery-beat") {
                beat_count += 1;
            }
            if svc.name == "plugin-deployer" {
                deployer_count += 1;
            }
            if svc.argv.is_empty() {
                return Err(SupervisorError::PlanValidation(format!(
                    "service {:?} has empty argv",
                    svc.name
                )));
            }
            for arg in &svc.argv {
                if arg.contains('\0') {
                    return Err(SupervisorError::PlanValidation(format!(
                        "service {:?} argv contains NUL byte",
                        svc.name
                    )));
                }
            }
            let exe = Path::new(&svc.argv[0]);
            if !exe.is_file() {
                return Err(SupervisorError::PlanValidation(format!(
                    "service {:?} executable not found or not a regular file: {}",
                    svc.name,
                    exe.display()
                )));
            }
            let cwd = Path::new(&svc.cwd);
            if !cwd.is_absolute() {
                return Err(SupervisorError::PlanValidation(format!(
                    "service {:?} cwd must be absolute: {:?}",
                    svc.name, svc.cwd
                )));
            }
            if let Some(port) = svc.port {
                if port == 0 {
                    return Err(SupervisorError::PlanValidation(format!(
                        "service {:?} port must be in 1..65535",
                        svc.name
                    )));
                }
                if !seen_ports.insert(port) {
                    return Err(SupervisorError::PlanValidation(format!(
                        "duplicate port {port} in launch plan"
                    )));
                }
            }
            // Enforce critical role-credential boundaries in Rust too.
            if svc.name != "api" {
                for forbidden in ["YOAO_MASTER_KEY", "YOAO_MASTER_KEY_FILE"] {
                    if svc.env.contains_key(forbidden) {
                        return Err(SupervisorError::PlanValidation(format!(
                            "service {:?} must not receive API-only credential {forbidden}",
                            svc.name
                        )));
                    }
                }
            }
            if svc.name != "plugin-deployer" && svc.env.contains_key("YOAO_DEPLOYER_CAP_FILE") {
                return Err(SupervisorError::PlanValidation(format!(
                    "service {:?} must not receive plugin-deployer capability",
                    svc.name
                )));
            }
        }

        if beat_count > 1 {
            return Err(SupervisorError::PlanValidation(
                "refusing launch plan with more than one celery-beat singleton".to_string(),
            ));
        }
        if deployer_count > 1 {
            return Err(SupervisorError::PlanValidation(
                "refusing launch plan with more than one plugin-deployer singleton".to_string(),
            ));
        }
        Ok(())
    }

    pub fn state_path(&self) -> PathBuf {
        PathBuf::from(&self.state_dir)
    }
}
