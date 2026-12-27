use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::process::Command;

use crate::probe::ReadinessProbe;
use crate::SupervisorError;

pub const PLAN_SCHEMA_VERSION: u32 = 1;
pub const PLAN_SCHEMA_VERSION_V2: u32 = 2;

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

const KNOWN_INFRA_SERVICES: &[&str] = &["postgres", "object-storage", "queue"];

pub const DEFAULT_ONDEMAND_SERVICES: &[&str] = &[
    "celery-worker-export",
    "celery-worker-image-pyramid",
];

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum ActivationMode {
    #[default]
    Always,
    OnDemand,
}

const FORBIDDEN_DEV_SECRET_KEYS: &[&str] = &[
    "dev-secret-change-in-production",
    "change-this-to-a-random-string-in-production",
];

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum ServicePhase {
    Infra,
    #[default]
    App,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InitStepEntry {
    pub name: String,
    pub argv: Vec<String>,
    pub cwd: String,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default = "default_init_timeout_ms")]
    pub timeout_ms: u64,
}

fn default_init_timeout_ms() -> u64 {
    120_000
}

fn default_readiness_timeout_ms() -> u64 {
    30_000
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QueueBackend {
    Valkey,
    Garnet,
}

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
    #[serde(default)]
    pub phase: ServicePhase,
    #[serde(default)]
    pub depends_on: Vec<String>,
    #[serde(default)]
    pub readiness_probe: Option<ReadinessProbe>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queue_backend: Option<QueueBackend>,
    #[serde(default = "default_readiness_timeout_ms")]
    pub readiness_timeout_ms: u64,
    #[serde(default)]
    pub activation: ActivationMode,
    #[serde(default)]
    pub idle_timeout_secs: Option<u64>,
    #[serde(default)]
    pub queues: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct PrivilegeManifest {
    #[serde(default)]
    pub allowed_services: Vec<String>,
    #[serde(default)]
    pub privileged_env_keys: Vec<String>,
    #[serde(default)]
    pub service_allowed_env: BTreeMap<String, Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DataOwnershipGuard {
    pub edition: String,
    pub data_dir: String,
    pub marker_file: String,
    #[serde(default = "default_true")]
    pub reject_dev_defaults: bool,
}

fn default_true() -> bool {
    true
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
    #[serde(default)]
    pub loopback_only: bool,
    #[serde(default)]
    pub data_ownership: Option<DataOwnershipGuard>,
    #[serde(default)]
    pub privilege_manifest: Option<PrivilegeManifest>,
    #[serde(default)]
    pub infra_services: Vec<ServicePlanEntry>,
    #[serde(default)]
    pub init_steps: Vec<InitStepEntry>,
    pub services: Vec<ServicePlanEntry>,
}

fn default_service_slot() -> String {
    "default".to_string()
}

pub fn is_loopback_host(host: &str) -> bool {
    let trimmed = host.trim().trim_matches(|c| c == '[' || c == ']');
    if trimmed.eq_ignore_ascii_case("localhost") {
        return true;
    }
    trimmed
        .parse::<std::net::IpAddr>()
        .map(|ip| ip.is_loopback())
        .unwrap_or(false)
}

fn check_forbidden_dev_defaults(
    target_name: &str,
    argv: &[String],
    env: &BTreeMap<String, String>,
) -> Result<(), SupervisorError> {
    for arg in argv {
        if arg.contains("dev-bootstrap.py") {
            return Err(SupervisorError::PlanValidation(format!(
                "service/step {target_name:?} must not invoke dev-bootstrap.py"
            )));
        }
    }
    if let Some(secret) = env.get("SECRET_KEY") {
        if FORBIDDEN_DEV_SECRET_KEYS.contains(&secret.trim()) {
            return Err(SupervisorError::PlanValidation(format!(
                "service/step {target_name:?} uses forbidden development default SECRET_KEY"
            )));
        }
    }
    if env.get("S3_ACCESS_KEY").map(|s| s.trim()) == Some("minioadmin")
        && env.get("S3_SECRET_KEY").map(|s| s.trim()) == Some("minioadmin")
    {
        return Err(SupervisorError::PlanValidation(format!(
            "service/step {target_name:?} uses forbidden development default S3 minioadmin credentials"
        )));
    }
    for dsn_key in ["DATABASE_URL", "MIGRATION_DATABASE_URL"] {
        if let Some(dsn) = env.get(dsn_key) {
            if dsn.contains("://user:pass@") {
                return Err(SupervisorError::PlanValidation(format!(
                    "service/step {target_name:?} uses forbidden development default credentials in {dsn_key}"
                )));
            }
        }
    }
    if env.get("BOOTSTRAP_ADMIN_PASSWORD").map(|s| s.trim()) == Some("123456") {
        return Err(SupervisorError::PlanValidation(format!(
            "service/step {target_name:?} uses forbidden development default admin password"
        )));
    }
    Ok(())
}

fn validate_identifier(kind: &str, name: &str) -> Result<(), SupervisorError> {
    if name.trim().is_empty()
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err(SupervisorError::PlanValidation(format!(
            "invalid {kind} name {name:?}"
        )));
    }
    Ok(())
}

fn validate_argv_and_cwd(
    kind: &str,
    name: &str,
    argv: &[String],
    cwd: &str,
) -> Result<(), SupervisorError> {
    if argv.is_empty() {
        return Err(SupervisorError::PlanValidation(format!(
            "{kind} {name:?} has empty argv"
        )));
    }
    for arg in argv {
        if arg.contains('\0') {
            return Err(SupervisorError::PlanValidation(format!(
                "{kind} {name:?} argv contains NUL byte"
            )));
        }
    }
    let exe = Path::new(&argv[0]);
    if !exe.is_file() {
        return Err(SupervisorError::PlanValidation(format!(
            "{kind} {name:?} executable not found or not a regular file: {}",
            exe.display()
        )));
    }
    let cwd_path = Path::new(cwd);
    if !cwd_path.is_absolute() {
        return Err(SupervisorError::PlanValidation(format!(
            "{kind} {name:?} cwd must be absolute: {cwd:?}"
        )));
    }
    Ok(())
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

    pub fn generate_via_python(
        config_path: &Path,
        python_bin: &Path,
        host_script: &Path,
        compact: bool,
        on_demand: bool,
    ) -> Result<Self, SupervisorError> {
        let mut cmd = Command::new(python_bin);
        cmd.arg(host_script)
            .arg("--config")
            .arg(config_path)
            .arg("export-plan");
        if compact {
            cmd.arg("--compact");
        }
        if on_demand {
            cmd.arg("--on-demand");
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

    pub fn apply_default_on_demand_override(&mut self) {
        for svc in &mut self.services {
            if DEFAULT_ONDEMAND_SERVICES.contains(&svc.name.as_str()) {
                svc.activation = ActivationMode::OnDemand;
                if svc.idle_timeout_secs.is_none() {
                    svc.idle_timeout_secs = Some(120);
                }
            }
        }
    }

    pub fn all_services_in_start_order(&self) -> Vec<&ServicePlanEntry> {
        self.infra_services
            .iter()
            .chain(self.services.iter())
            .collect()
    }

    pub fn validate(&self) -> Result<(), SupervisorError> {
        if self.schema_version != PLAN_SCHEMA_VERSION
            && self.schema_version != PLAN_SCHEMA_VERSION_V2
        {
            return Err(SupervisorError::PlanValidation(format!(
                "unsupported plan schema_version {}; expected {} or {}",
                self.schema_version, PLAN_SCHEMA_VERSION, PLAN_SCHEMA_VERSION_V2
            )));
        }
        if self.state_dir.trim().is_empty() || !Path::new(&self.state_dir).is_absolute() {
            return Err(SupervisorError::PlanValidation(format!(
                "state_dir must be a non-empty absolute path, got {:?}",
                self.state_dir
            )));
        }
        validate_identifier("service_slot", &self.service_slot)?;

        if self.loopback_only && !is_loopback_host(&self.bind_host) {
            return Err(SupervisorError::PlanValidation(format!(
                "loopback_only runtime refuses non-loopback bind_host {:?}",
                self.bind_host
            )));
        }
        if self.infra_services.is_empty() && self.services.is_empty() {
            return Err(SupervisorError::PlanValidation(
                "launch plan must contain at least one managed service".to_string(),
            ));
        }

        let reject_dev_defaults = self
            .data_ownership
            .as_ref()
            .map(|g| g.reject_dev_defaults)
            .unwrap_or(false);

        if let Some(ref guard) = self.data_ownership {
            if guard.edition != "personal" && guard.edition != "team" {
                return Err(SupervisorError::PlanValidation(format!(
                    "invalid data_ownership.edition {:?}",
                    guard.edition
                )));
            }
            if !Path::new(&guard.data_dir).is_absolute()
                || !Path::new(&guard.marker_file).is_absolute()
            {
                return Err(SupervisorError::PlanValidation(
                    "data_ownership paths must be absolute".to_string(),
                ));
            }
        }

        let mut seen_names = BTreeSet::new();
        let mut seen_ports = BTreeSet::new();
        let mut beat_count = 0usize;
        let mut deployer_count = 0usize;

        for svc in &self.infra_services {
            validate_identifier("infra service", &svc.name)?;
            if !self.allow_custom_service_names
                && !KNOWN_INFRA_SERVICES.contains(&svc.name.as_str())
            {
                return Err(SupervisorError::PlanValidation(format!(
                    "unrecognized infra service {:?}",
                    svc.name
                )));
            }
            if svc.activation == ActivationMode::OnDemand {
                return Err(SupervisorError::PlanValidation(format!(
                    "infra service {:?} cannot use on_demand activation",
                    svc.name
                )));
            }
            for dep in &svc.depends_on {
                if !seen_names.contains(dep) {
                    return Err(SupervisorError::PlanValidation(format!(
                        "infra service {:?} depends on {:?} which is not ordered earlier",
                        svc.name, dep
                    )));
                }
            }
            if !seen_names.insert(svc.name.clone()) {
                return Err(SupervisorError::PlanValidation(format!(
                    "duplicate service {:?} in launch plan",
                    svc.name
                )));
            }
            validate_argv_and_cwd("infra service", &svc.name, &svc.argv, &svc.cwd)?;
            if svc.queue_backend.is_some()
                && (svc.name != "queue"
                    || !matches!(
                        &svc.readiness_probe,
                        Some(ReadinessProbe::Redis { password: Some(pw), .. })
                            if !pw.is_empty() && !pw.chars().any(char::is_control)
                    ))
            {
                return Err(SupervisorError::PlanValidation(
                    "managed queue requires password authentication".into(),
                ));
            }
            if reject_dev_defaults {
                check_forbidden_dev_defaults(&svc.name, &svc.argv, &svc.env)?;
            }
            if let Some(port) = svc.port {
                if port == 0 {
                    return Err(SupervisorError::PlanValidation(format!(
                        "infra service {:?} port must be in 1..65535",
                        svc.name
                    )));
                }
                if !seen_ports.insert(port) {
                    return Err(SupervisorError::PlanValidation(format!(
                        "duplicate port {port} in launch plan"
                    )));
                }
            }
        }

        let mut seen_init = BTreeSet::new();
        for step in &self.init_steps {
            validate_identifier("init step", &step.name)?;
            if !seen_init.insert(step.name.clone()) {
                return Err(SupervisorError::PlanValidation(format!(
                    "duplicate init step {:?} in launch plan",
                    step.name
                )));
            }
            validate_argv_and_cwd("init step", &step.name, &step.argv, &step.cwd)?;
            if reject_dev_defaults {
                check_forbidden_dev_defaults(&step.name, &step.argv, &step.env)?;
            }
        }

        let privileged_set: Option<BTreeSet<&str>> = self.privilege_manifest.as_ref().map(|pm| {
            pm.privileged_env_keys
                .iter()
                .map(|s| s.as_str())
                .collect()
        });

        for svc in &self.services {
            validate_identifier("service", &svc.name)?;
            if !self.allow_custom_service_names {
                let allowed = match self.privilege_manifest.as_ref() {
                    Some(pm) if !pm.allowed_services.is_empty() => {
                        pm.allowed_services.iter().any(|s| s == &svc.name)
                    }
                    _ => KNOWN_MANAGED_SERVICES.contains(&svc.name.as_str()),
                };
                if !allowed {
                    return Err(SupervisorError::PlanValidation(format!(
                        "unrecognized managed service {:?} (not in runtime manifest)",
                        svc.name
                    )));
                }
            }
            for dep in &svc.depends_on {
                if !seen_names.contains(dep) {
                    return Err(SupervisorError::PlanValidation(format!(
                        "service {:?} depends on {:?} which is not ordered earlier",
                        svc.name, dep
                    )));
                }
            }
            if !seen_names.insert(svc.name.clone()) {
                return Err(SupervisorError::PlanValidation(format!(
                    "duplicate service {:?} in launch plan",
                    svc.name
                )));
            }
            if svc.activation == ActivationMode::OnDemand {
                if !self.allow_custom_service_names
                    && !DEFAULT_ONDEMAND_SERVICES.contains(&svc.name.as_str())
                {
                    return Err(SupervisorError::PlanValidation(format!(
                        "service {:?} must stay always-on; only {:?} may use on_demand activation",
                        svc.name, DEFAULT_ONDEMAND_SERVICES
                    )));
                }
                if svc.idle_timeout_secs == Some(0) {
                    return Err(SupervisorError::PlanValidation(format!(
                        "on-demand service {:?} idle_timeout_secs must be >= 1",
                        svc.name
                    )));
                }
            }
            if svc.name.starts_with("celery-beat") {
                beat_count += 1;
            }
            if svc.name == "plugin-deployer" {
                deployer_count += 1;
            }
            validate_argv_and_cwd("service", &svc.name, &svc.argv, &svc.cwd)?;
            if svc.queue_backend.is_some() {
                return Err(SupervisorError::PlanValidation(
                    "queue_backend is only valid on the queue infrastructure service".into(),
                ));
            }
            if reject_dev_defaults {
                check_forbidden_dev_defaults(&svc.name, &svc.argv, &svc.env)?;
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

            if let (Some(pm), Some(priv_keys)) = (self.privilege_manifest.as_ref(), &privileged_set) {
                let allowed_for_svc: BTreeSet<&str> = pm
                    .service_allowed_env
                    .get(&svc.name)
                    .map(|list| list.iter().map(|s| s.as_str()).collect())
                    .unwrap_or_default();
                for env_key in svc.env.keys() {
                    if priv_keys.contains(env_key.as_str())
                        && !allowed_for_svc.contains(env_key.as_str())
                    {
                        return Err(SupervisorError::PlanValidation(format!(
                            "service {:?} must not receive privileged env {:?} per runtime manifest",
                            svc.name, env_key
                        )));
                    }
                }
            } else {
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
                if svc.name != "plugin-deployer"
                    && svc.env.contains_key("YOAO_DEPLOYER_CAP_FILE")
                {
                    return Err(SupervisorError::PlanValidation(format!(
                        "service {:?} must not receive plugin-deployer capability",
                        svc.name
                    )));
                }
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
