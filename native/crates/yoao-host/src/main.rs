mod grants;
mod ondemand;
mod plan;
mod probe;
mod receipt;
mod supervisor;
#[cfg(windows)]
mod windows_job;

use clap::{Parser, Subcommand};
use std::path::PathBuf;
use std::process::ExitCode;
use thiserror::Error;

use crate::grants::FolderGrantStore;
use crate::plan::LaunchPlan;
use crate::supervisor::NativeSupervisor;

#[derive(Debug, Error)]
pub enum SupervisorError {
    #[error("plan validation failed: {0}")]
    PlanValidation(String),

    #[error("receipt error: {0}")]
    Receipt(String),

    #[error("supervisor lock held: {0}")]
    LockHeld(String),

    #[error("identity unverifiable (locked): {0}")]
    IdentityLocked(String),

    #[error("services already running: {0}")]
    AlreadyRunning(String),

    #[error("port busy: {0}")]
    PortBusy(String),

    #[error("data ownership conflict: {0}")]
    DataOwnership(String),

    #[error("startup failed: {0}")]
    StartupFailed(String),

    #[error("log not found: {0}")]
    LogNotFound(String),

    #[error(transparent)]
    Os(#[from] yoao_os::OsError),

    #[error("i/o error: {0}")]
    Io(#[from] std::io::Error),
}

#[derive(Parser)]
#[command(
    name = "yoao-host",
    about = "Cross-platform native process supervisor for YOAO runtimes"
)]
struct Cli {
    /// Path to a pre-generated constrained launch plan JSON
    #[arg(long)]
    plan: Option<PathBuf>,

    /// Path to runtime config JSON (invokes bundled Python once to export constrained plan)
    #[arg(long)]
    config: Option<PathBuf>,

    /// Bundled Python binary used when --config is supplied
    #[arg(long)]
    python: Option<PathBuf>,

    /// Path to scripts/ops/yoao-host.py used when --config is supplied
    #[arg(long)]
    host_script: Option<PathBuf>,

    /// State directory override (for status/logs/down without --plan)
    #[arg(long)]
    state_dir: Option<PathBuf>,

    /// Service slot identifier (default: "default")
    #[arg(long, default_value = "default")]
    service_slot: String,

    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    #[cfg(windows)]
    #[command(hide = true)]
    PostgresChild {
        pg_ctl: PathBuf,
        #[arg(trailing_var_arg = true, allow_hyphen_values = true, required = true)]
        args: Vec<String>,
    },
    /// Validate launch plan, executables, lock, and ports
    Check {
        #[arg(long)]
        compact: bool,
        #[arg(long)]
        on_demand: bool,
    },
    /// Start managed services under single-instance lock with durable receipts
    Up {
        #[arg(long)]
        compact: bool,
        #[arg(long)]
        on_demand: bool,
        #[arg(long, default_value_t = 250)]
        startup_grace_ms: u64,
    },
    #[command(about = "Wake an on-demand service slot under per-slot single-instance lock")]
    Wake {
        #[arg(long)]
        service: String,
        #[arg(long, default_value_t = 250)]
        startup_grace_ms: u64,
    },
    #[command(about = "Reconcile an on-demand service slot against pending queue depth")]
    Reconcile {
        #[arg(long)]
        service: String,
        #[arg(long)]
        pending: u64,
        #[arg(long, default_value_t = 250)]
        startup_grace_ms: u64,
    },
    /// Inspect live status and process creation identity of owned services
    Status,
    /// Display redacted logs for one managed service
    Logs {
        service: String,
        #[arg(long, default_value_t = 200)]
        tail: usize,
    },
    /// Gracefully stop all verified owned services and clean up receipts
    Down {
        #[arg(long, default_value_t = 10000)]
        timeout_ms: u64,
    },
    /// Watch a parent process via kernel exit events and stop all owned services when it exits
    WatchParent {
        #[arg(long)]
        parent_pid: u32,
        #[arg(long)]
        parent_start_ticks: Option<String>,
        #[arg(long, default_value_t = 10000)]
        timeout_ms: u64,
    },
    /// Manage host-owned dynamic folder grants (grant/relocate/revoke/list/reverify)
    Grants {
        #[command(subcommand)]
        action: GrantCommands,
    },
}

#[derive(Subcommand)]
enum GrantCommands {
    /// Authorize a local folder and persist its verifiable root binding & anchor
    Grant {
        #[arg(long)]
        path: String,
        #[arg(long)]
        handle: Option<String>,
        #[arg(long)]
        label: Option<String>,
        #[arg(long)]
        auth_token_id: Option<String>,
    },
    /// Relocate an existing folder grant to a new canonical root and bump grant_revision
    Relocate {
        #[arg(long)]
        handle: String,
        #[arg(long)]
        path: String,
        #[arg(long)]
        auth_token_id: Option<String>,
    },
    /// Revoke a folder grant immediately and bump grant_revision
    Revoke {
        #[arg(long)]
        handle: String,
    },
    /// List persisted folder grants
    List {
        #[arg(long)]
        active_only: bool,
    },
    /// Re-verify persisted grants against live filesystem anchors without claiming replaced dirs
    Reverify {
        #[arg(long)]
        handle: Option<String>,
    },
}

fn load_plan(cli: &Cli, compact: bool, on_demand: bool) -> Result<LaunchPlan, SupervisorError> {
    if let Some(ref plan_path) = cli.plan {
        let mut plan = LaunchPlan::from_file(plan_path)?;
        if on_demand {
            plan.apply_default_on_demand_override();
            plan.validate()?;
        }
        return Ok(plan);
    }
    if let Some(ref cfg_path) = cli.config {
        let py = cli.python.clone().ok_or_else(|| {
            SupervisorError::PlanValidation("--python is required with --config".to_string())
        })?;
        let script = cli.host_script.clone().ok_or_else(|| {
            SupervisorError::PlanValidation("--host-script is required with --config".to_string())
        })?;
        return LaunchPlan::generate_via_python(cfg_path, &py, &script, compact, on_demand);
    }
    Err(SupervisorError::PlanValidation(
        "either --plan or --config must be supplied".to_string(),
    ))
}

fn resolve_state_dir(cli: &Cli, plan: Option<&LaunchPlan>) -> Result<(PathBuf, String), SupervisorError> {
    if let Some(p) = plan {
        return Ok((p.state_path(), p.service_slot.clone()));
    }
    if let Some(ref sd) = cli.state_dir {
        return Ok((sd.clone(), cli.service_slot.clone()));
    }
    if let Some(ref plan_path) = cli.plan {
        let p = LaunchPlan::from_file(plan_path)?;
        return Ok((p.state_path(), p.service_slot));
    }
    Err(SupervisorError::PlanValidation(
        "--state-dir or --plan is required".to_string(),
    ))
}

fn run(cli: Cli) -> Result<i32, SupervisorError> {
    match cli.command {
        #[cfg(windows)]
        Commands::PostgresChild { pg_ctl, args } => {
            windows_job::run_postgres(&pg_ctl, &args)?;
            Ok(0)
        }
        Commands::Check { compact, on_demand } => {
            let plan = load_plan(&cli, compact, on_demand)?;
            let sup = NativeSupervisor::new(plan.state_path(), plan.service_slot.clone())?;
            let report = sup.check(&plan);
            println!("{}", serde_json::to_string_pretty(&report).unwrap());
            Ok(if report.ok { 0 } else { 1 })
        }
        Commands::Up {
            compact,
            on_demand,
            startup_grace_ms,
        } => {
            let plan = load_plan(&cli, compact, on_demand)?;
            let sup = NativeSupervisor::new(plan.state_path(), plan.service_slot.clone())?;
            let report = sup.up(&plan, startup_grace_ms)?;
            println!("{}", serde_json::to_string_pretty(&report).unwrap());
            Ok(0)
        }
        Commands::Wake {
            ref service,
            startup_grace_ms,
        } => {
            let (state_dir, slot) = resolve_state_dir(&cli, None)?;
            let sup = NativeSupervisor::new(state_dir, slot)?;
            let report = sup.wake(service, startup_grace_ms)?;
            println!("{}", serde_json::to_string_pretty(&report).unwrap());
            Ok(if report.ok { 0 } else { 1 })
        }
        Commands::Reconcile {
            ref service,
            pending,
            startup_grace_ms,
        } => {
            let (state_dir, slot) = resolve_state_dir(&cli, None)?;
            let sup = NativeSupervisor::new(state_dir, slot)?;
            let report = sup.reconcile(service, pending, startup_grace_ms)?;
            println!("{}", serde_json::to_string_pretty(&report).unwrap());
            Ok(if report.ok { 0 } else { 1 })
        }
        Commands::Status => {
            let (state_dir, slot) = resolve_state_dir(&cli, None)?;
            let sup = NativeSupervisor::new(state_dir, slot)?;
            let report = sup.status()?;
            println!("{}", serde_json::to_string_pretty(&report).unwrap());
            Ok(0)
        }
        Commands::Logs { ref service, tail } => {
            let (state_dir, slot) = resolve_state_dir(&cli, None)?;
            let sup = NativeSupervisor::new(state_dir, slot)?;
            let text = sup.logs(service, tail)?;
            println!("{text}");
            Ok(0)
        }
        Commands::Down { timeout_ms } => {
            let (state_dir, slot) = resolve_state_dir(&cli, None)?;
            let sup = NativeSupervisor::new(state_dir, slot)?;
            let report = sup.down(timeout_ms)?;
            println!("{}", serde_json::to_string_pretty(&report).unwrap());
            Ok(if report.ok { 0 } else { 1 })
        }
        Commands::WatchParent {
            parent_pid,
            ref parent_start_ticks,
            timeout_ms,
        } => {
            let (state_dir, slot) = resolve_state_dir(&cli, None)?;
            let sup = NativeSupervisor::new(state_dir, slot)?;
            let report =
                sup.watch_parent(parent_pid, parent_start_ticks.as_deref(), timeout_ms)?;
            println!("{}", serde_json::to_string_pretty(&report).unwrap());
            Ok(if report.ok { 0 } else { 1 })
        }
        Commands::Grants { ref action } => {
            let (state_dir, _) = resolve_state_dir(&cli, None)?;
            let store = FolderGrantStore::new(state_dir)?;
            match action {
                GrantCommands::Grant {
                    path,
                    handle,
                    label,
                    auth_token_id,
                } => {
                    let record = store.grant(
                        handle.as_deref(),
                        path,
                        label.as_deref(),
                        auth_token_id.as_deref(),
                    )?;
                    println!("{}", serde_json::to_string_pretty(&record).unwrap());
                    Ok(0)
                }
                GrantCommands::Relocate {
                    handle,
                    path,
                    auth_token_id,
                } => {
                    let record = store.relocate(handle, path, auth_token_id.as_deref())?;
                    println!("{}", serde_json::to_string_pretty(&record).unwrap());
                    Ok(0)
                }
                GrantCommands::Revoke { handle } => {
                    let record = store.revoke(handle)?;
                    println!("{}", serde_json::to_string_pretty(&record).unwrap());
                    Ok(0)
                }
                GrantCommands::List { active_only } => {
                    let items = store.list(*active_only)?;
                    println!("{}", serde_json::to_string_pretty(&items).unwrap());
                    Ok(0)
                }
                GrantCommands::Reverify { handle } => {
                    let report = store.reverify(handle.as_deref())?;
                    println!("{}", serde_json::to_string_pretty(&report).unwrap());
                    Ok(if report.ok { 0 } else { 1 })
                }
            }
        }
    }
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    match run(cli) {
        Ok(code) => ExitCode::from(code as u8),
        Err(err) => {
            let payload = serde_json::json!({
                "ok": false,
                "error": err.to_string(),
            });
            eprintln!("{}", serde_json::to_string_pretty(&payload).unwrap());
            ExitCode::from(1)
        }
    }
}
