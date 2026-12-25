use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use yoao_os::fs::{atomic_write_bytes, check_private_path, ensure_private_dir};
use yoao_os::lock::{FileLock, LockMode, LockOptions};
use yoao_os::safe_root::{
    canonicalize_macos_sip_root, capture_anchor, validate_root_handle, Anchor, RootSpec,
};

use crate::SupervisorError;

pub const GRANTS_SCHEMA_VERSION: u32 = 1;
pub const GRANTS_FILENAME: &str = "folder-grants.json";
pub const GRANTS_LOCK_FILENAME: &str = "folder-grants.lock";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GrantStatus {
    Active,
    Revoked,
    PausedAnchorMismatch,
    PausedOffline,
    PausedAuthRequired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SystemAuthState {
    Authorized,
    NeedsReauthorization,
    Revoked,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GrantHistoryEvent {
    pub grant_revision: u64,
    pub action: String,
    pub at_unix_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

/// Persisted, verifiable folder grant binding owned by the host.
/// Never persists raw file descriptors or OS handles.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GrantRecord {
    pub root_handle: String,
    pub canonical_root: String,
    pub grant_revision: u64,
    pub status: GrantStatus,
    pub system_auth_state: SystemAuthState,
    #[serde(default)]
    pub system_auth_token_id: Option<String>,
    pub anchor: Anchor,
    #[serde(default)]
    pub label: Option<String>,
    pub granted_at_unix_ms: u64,
    pub updated_at_unix_ms: u64,
    #[serde(default)]
    pub revoked_at_unix_ms: Option<u64>,
    #[serde(default)]
    pub pause_reason: Option<String>,
    #[serde(default)]
    pub history: Vec<GrantHistoryEvent>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GrantRegistryFile {
    pub schema_version: u32,
    pub registry_revision: u64,
    pub updated_at_unix_ms: u64,
    pub grants: BTreeMap<String, GrantRecord>,
}

impl Default for GrantRegistryFile {
    fn default() -> Self {
        Self {
            schema_version: GRANTS_SCHEMA_VERSION,
            registry_revision: 0,
            updated_at_unix_ms: now_unix_ms(),
            grants: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReverifyItem {
    pub root_handle: String,
    pub grant_revision: u64,
    pub previous_status: GrantStatus,
    pub status: GrantStatus,
    pub pause_reason: Option<String>,
    pub ok: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReverifyReport {
    pub ok: bool,
    pub registry_revision: u64,
    pub results: Vec<ReverifyItem>,
}

fn now_unix_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn generate_root_handle() -> String {
    let raw = uuid::Uuid::new_v4().simple().to_string();
    format!("root_{}", &raw[..16])
}

pub struct FolderGrantStore {
    state_dir: PathBuf,
    registry_path: PathBuf,
    lock_path: PathBuf,
}

impl FolderGrantStore {
    pub fn new(state_dir: PathBuf) -> Result<Self, SupervisorError> {
        ensure_private_dir(&state_dir)?;
        let registry_path = state_dir.join(GRANTS_FILENAME);
        let lock_path = state_dir.join(GRANTS_LOCK_FILENAME);
        Ok(Self {
            state_dir,
            registry_path,
            lock_path,
        })
    }

    #[allow(dead_code)]
    pub fn registry_path(&self) -> &Path {
        &self.registry_path
    }

    fn acquire_lock(&self) -> Result<FileLock, SupervisorError> {
        FileLock::acquire(
            &self.lock_path,
            LockMode::Exclusive,
            LockOptions {
                blocking: true,
                inheritable: false,
            },
        )
        .map_err(|e| SupervisorError::LockHeld(e.to_string()))
    }

    fn load_unlocked(&self) -> Result<GrantRegistryFile, SupervisorError> {
        if !self.registry_path.exists() {
            return Ok(GrantRegistryFile::default());
        }
        check_private_path(&self.registry_path, false)?;
        let bytes = fs::read(&self.registry_path)?;
        let reg: GrantRegistryFile = serde_json::from_slice(&bytes)
            .map_err(|e| SupervisorError::Receipt(format!("invalid grant registry json: {e}")))?;
        if reg.schema_version != GRANTS_SCHEMA_VERSION {
            return Err(SupervisorError::Receipt(format!(
                "unsupported grant registry schema_version {}",
                reg.schema_version
            )));
        }
        Ok(reg)
    }

    fn save_unlocked(&self, reg: &mut GrantRegistryFile) -> Result<(), SupervisorError> {
        ensure_private_dir(&self.state_dir)?;
        reg.registry_revision = reg.registry_revision.saturating_add(1);
        reg.updated_at_unix_ms = now_unix_ms();
        let data = serde_json::to_vec_pretty(reg)
            .map_err(|e| SupervisorError::Receipt(format!("serialize grant registry: {e}")))?;
        atomic_write_bytes(&self.registry_path, &data, true)?;
        Ok(())
    }

    pub fn grant(
        &self,
        handle: Option<&str>,
        absolute_root: &str,
        label: Option<&str>,
        system_auth_token_id: Option<&str>,
    ) -> Result<GrantRecord, SupervisorError> {
        let _lock = self.acquire_lock()?;
        let mut reg = self.load_unlocked()?;

        let root_handle = match handle {
            Some(h) => {
                validate_root_handle(h)
                    .map_err(|e| SupervisorError::PlanValidation(e.to_string()))?;
                h.to_string()
            }
            None => generate_root_handle(),
        };

        let next_rev = reg
            .grants
            .get(&root_handle)
            .map(|existing| existing.grant_revision.saturating_add(1))
            .unwrap_or(1);

        let normalized_root = canonicalize_macos_sip_root(absolute_root);
        let spec = RootSpec::new(&root_handle, &normalized_root, "", next_rev)
            .map_err(|e| SupervisorError::PlanValidation(e.to_string()))?;
        let anchor =
            capture_anchor(&spec).map_err(|e| SupervisorError::PlanValidation(e.to_string()))?;

        let now = now_unix_ms();
        let mut history = reg
            .grants
            .get(&root_handle)
            .map(|g| g.history.clone())
            .unwrap_or_default();
        let action = if next_rev == 1 { "granted" } else { "regranted" };
        history.push(GrantHistoryEvent {
            grant_revision: next_rev,
            action: action.to_string(),
            at_unix_ms: now,
            detail: None,
        });

        let record = GrantRecord {
            root_handle: root_handle.clone(),
            canonical_root: spec.absolute_root,
            grant_revision: next_rev,
            status: GrantStatus::Active,
            system_auth_state: SystemAuthState::Authorized,
            system_auth_token_id: system_auth_token_id.map(str::to_string),
            anchor,
            label: label
                .map(str::to_string)
                .or_else(|| reg.grants.get(&root_handle).and_then(|g| g.label.clone())),
            granted_at_unix_ms: reg
                .grants
                .get(&root_handle)
                .map(|g| g.granted_at_unix_ms)
                .unwrap_or(now),
            updated_at_unix_ms: now,
            revoked_at_unix_ms: None,
            pause_reason: None,
            history,
        };

        reg.grants.insert(root_handle, record.clone());
        self.save_unlocked(&mut reg)?;
        Ok(record)
    }

    pub fn relocate(
        &self,
        handle: &str,
        new_absolute_root: &str,
        system_auth_token_id: Option<&str>,
    ) -> Result<GrantRecord, SupervisorError> {
        let _lock = self.acquire_lock()?;
        let mut reg = self.load_unlocked()?;
        let existing = reg.grants.get(handle).cloned().ok_or_else(|| {
            SupervisorError::PlanValidation(format!("root_not_configured: {handle}"))
        })?;
        let next_rev = existing.grant_revision.saturating_add(1);
        let normalized_root = canonicalize_macos_sip_root(new_absolute_root);
        let spec = RootSpec::new(handle, &normalized_root, "", next_rev)
            .map_err(|e| SupervisorError::PlanValidation(e.to_string()))?;
        let anchor =
            capture_anchor(&spec).map_err(|e| SupervisorError::PlanValidation(e.to_string()))?;
        let now = now_unix_ms();
        let mut history = existing.history;
        history.push(GrantHistoryEvent {
            grant_revision: next_rev,
            action: "relocated".to_string(),
            at_unix_ms: now,
            detail: None,
        });

        let updated = GrantRecord {
            root_handle: handle.to_string(),
            canonical_root: spec.absolute_root,
            grant_revision: next_rev,
            status: GrantStatus::Active,
            system_auth_state: SystemAuthState::Authorized,
            system_auth_token_id: system_auth_token_id
                .map(str::to_string)
                .or(existing.system_auth_token_id),
            anchor,
            label: existing.label,
            granted_at_unix_ms: existing.granted_at_unix_ms,
            updated_at_unix_ms: now,
            revoked_at_unix_ms: None,
            pause_reason: None,
            history,
        };

        reg.grants.insert(handle.to_string(), updated.clone());
        self.save_unlocked(&mut reg)?;
        Ok(updated)
    }

    pub fn revoke(&self, handle: &str) -> Result<GrantRecord, SupervisorError> {
        let _lock = self.acquire_lock()?;
        let mut reg = self.load_unlocked()?;
        let existing = reg.grants.get(handle).cloned().ok_or_else(|| {
            SupervisorError::PlanValidation(format!("root_not_configured: {handle}"))
        })?;
        let next_rev = existing.grant_revision.saturating_add(1);
        let now = now_unix_ms();
        let mut history = existing.history;
        history.push(GrantHistoryEvent {
            grant_revision: next_rev,
            action: "revoked".to_string(),
            at_unix_ms: now,
            detail: None,
        });

        let updated = GrantRecord {
            root_handle: existing.root_handle,
            canonical_root: existing.canonical_root,
            grant_revision: next_rev,
            status: GrantStatus::Revoked,
            system_auth_state: SystemAuthState::Revoked,
            system_auth_token_id: None,
            anchor: existing.anchor,
            label: existing.label,
            granted_at_unix_ms: existing.granted_at_unix_ms,
            updated_at_unix_ms: now,
            revoked_at_unix_ms: Some(now),
            pause_reason: Some("root_grant_revoked".to_string()),
            history,
        };

        reg.grants.insert(handle.to_string(), updated.clone());
        self.save_unlocked(&mut reg)?;
        Ok(updated)
    }

    pub fn list(&self, active_only: bool) -> Result<Vec<GrantRecord>, SupervisorError> {
        let _lock = self.acquire_lock()?;
        let reg = self.load_unlocked()?;
        let mut out: Vec<GrantRecord> = reg
            .grants
            .into_values()
            .filter(|g| !active_only || g.status == GrantStatus::Active)
            .collect();
        out.sort_by(|a, b| a.root_handle.cmp(&b.root_handle));
        Ok(out)
    }

    /// Re-verify persisted grants on startup or on demand.
    /// Compares captured live anchor against persisted anchor:
    /// - Offline / missing volume -> `PausedOffline` (never silently treated as empty!)
    /// - Anchor mismatch (same-named replaced directory) -> `PausedAnchorMismatch` (never silently claimed!)
    /// - Matching anchor with authorized system state -> `Active`
    pub fn reverify(&self, handle: Option<&str>) -> Result<ReverifyReport, SupervisorError> {
        let _lock = self.acquire_lock()?;
        let mut reg = self.load_unlocked()?;
        let target_handles: Vec<String> = match handle {
            Some(h) => {
                if !reg.grants.contains_key(h) {
                    return Err(SupervisorError::PlanValidation(format!(
                        "root_not_configured: {h}"
                    )));
                }
                vec![h.to_string()]
            }
            None => reg.grants.keys().cloned().collect(),
        };

        let mut results = Vec::new();
        let mut changed = false;
        let now = now_unix_ms();

        for h in target_handles {
            let record = reg.grants.get_mut(&h).unwrap();
            let prev = record.status;
            if record.status == GrantStatus::Revoked
                || record.system_auth_state == SystemAuthState::Revoked
            {
                results.push(ReverifyItem {
                    root_handle: h,
                    grant_revision: record.grant_revision,
                    previous_status: prev,
                    status: GrantStatus::Revoked,
                    pause_reason: Some("root_grant_revoked".to_string()),
                    ok: false,
                });
                continue;
            }
            if record.system_auth_state == SystemAuthState::NeedsReauthorization {
                record.status = GrantStatus::PausedAuthRequired;
                record.pause_reason = Some("root_authorization_required".to_string());
                if record.status != prev {
                    record.updated_at_unix_ms = now;
                    changed = true;
                }
                results.push(ReverifyItem {
                    root_handle: h,
                    grant_revision: record.grant_revision,
                    previous_status: prev,
                    status: record.status,
                    pause_reason: record.pause_reason.clone(),
                    ok: false,
                });
                continue;
            }

            let spec = RootSpec::new(
                &record.root_handle,
                &record.canonical_root,
                "",
                record.grant_revision,
            );
            match spec.and_then(|s| capture_anchor(&s)) {
                Ok(live_anchor) => {
                    if live_anchor == record.anchor {
                        record.status = GrantStatus::Active;
                        record.pause_reason = None;
                        if record.status != prev {
                            record.updated_at_unix_ms = now;
                            record.history.push(GrantHistoryEvent {
                                grant_revision: record.grant_revision,
                                action: "reverified_active".to_string(),
                                at_unix_ms: now,
                                detail: None,
                            });
                            changed = true;
                        }
                        results.push(ReverifyItem {
                            root_handle: h,
                            grant_revision: record.grant_revision,
                            previous_status: prev,
                            status: GrantStatus::Active,
                            pause_reason: None,
                            ok: true,
                        });
                    } else {
                        // NEVER overwrite the persisted anchor or silently claim the replaced directory!
                        record.status = GrantStatus::PausedAnchorMismatch;
                        record.pause_reason = Some("root_identity_changed".to_string());
                        if record.status != prev {
                            record.updated_at_unix_ms = now;
                            record.history.push(GrantHistoryEvent {
                                grant_revision: record.grant_revision,
                                action: "paused_anchor_mismatch".to_string(),
                                at_unix_ms: now,
                                detail: Some("root_identity_changed".to_string()),
                            });
                            changed = true;
                        }
                        results.push(ReverifyItem {
                            root_handle: h,
                            grant_revision: record.grant_revision,
                            previous_status: prev,
                            status: GrantStatus::PausedAnchorMismatch,
                            pause_reason: record.pause_reason.clone(),
                            ok: false,
                        });
                    }
                }
                Err(err) => {
                    let pause_status = if err.code == "symlink_rejected" {
                        GrantStatus::PausedAnchorMismatch
                    } else {
                        GrantStatus::PausedOffline
                    };
                    record.status = pause_status;
                    record.pause_reason = Some(err.code.to_string());
                    if record.status != prev {
                        record.updated_at_unix_ms = now;
                        record.history.push(GrantHistoryEvent {
                            grant_revision: record.grant_revision,
                            action: "paused_offline".to_string(),
                            at_unix_ms: now,
                            detail: Some(err.code.to_string()),
                        });
                        changed = true;
                    }
                    results.push(ReverifyItem {
                        root_handle: h,
                        grant_revision: record.grant_revision,
                        previous_status: prev,
                        status: pause_status,
                        pause_reason: record.pause_reason.clone(),
                        ok: false,
                    });
                }
            }
        }

        if changed {
            self.save_unlocked(&mut reg)?;
        }

        let all_ok = results.iter().all(|r| r.ok);
        Ok(ReverifyReport {
            ok: all_ok,
            registry_revision: reg.registry_revision,
            results,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grant_relocate_revoke_regrant_and_reverify_anchor_mismatch_and_offline() {
        let base = std::env::temp_dir().join(format!(
            "yoao-host-grants-测试-{}",
            uuid::Uuid::new_v4()
        ));
        let state_dir = base.join("state");
        let folder_a = base.join("相册_A");
        let folder_b = base.join("相册_B");
        fs::create_dir_all(&folder_a).unwrap();
        fs::create_dir_all(&folder_b).unwrap();

        let store = FolderGrantStore::new(state_dir).unwrap();

        // 1. Grant folder A
        let g1 = store
            .grant(Some("photos_cn"), &folder_a.to_string_lossy(), Some("相册"), None)
            .unwrap();
        assert!(store.registry_path().is_file());
        assert_eq!(g1.root_handle, "photos_cn");
        assert_eq!(g1.grant_revision, 1);
        assert_eq!(g1.status, GrantStatus::Active);

        // 2. Reverify while intact -> Active
        let rv_ok = store.reverify(Some("photos_cn")).unwrap();
        assert!(rv_ok.ok);
        assert_eq!(rv_ok.results[0].status, GrantStatus::Active);

        // 3. Simulate volume offline / folder moved away -> PausedOffline (anchor preserved!)
        let moved_away = base.join("相册_A_unmounted");
        fs::rename(&folder_a, &moved_away).unwrap();
        let rv_off = store.reverify(Some("photos_cn")).unwrap();
        assert!(!rv_off.ok);
        assert_eq!(rv_off.results[0].status, GrantStatus::PausedOffline);
        assert_eq!(
            rv_off.results[0].pause_reason.as_deref(),
            Some("path_unavailable")
        );

        // 4. Create a same-named replacement directory -> PausedAnchorMismatch!
        fs::create_dir_all(&folder_a).unwrap();
        let rv_mismatch = store.reverify(Some("photos_cn")).unwrap();
        assert!(!rv_mismatch.ok);
        assert_eq!(
            rv_mismatch.results[0].status,
            GrantStatus::PausedAnchorMismatch
        );
        assert_eq!(
            rv_mismatch.results[0].pause_reason.as_deref(),
            Some("root_identity_changed")
        );
        // Persisted anchor must still be g1.anchor (never silently replaced!)
        let listed = store.list(false).unwrap();
        assert_eq!(listed[0].anchor, g1.anchor);

        // 5. Restore exact original directory -> reverify recovers Active
        fs::remove_dir_all(&folder_a).unwrap();
        fs::rename(&moved_away, &folder_a).unwrap();
        let rv_restored = store.reverify(Some("photos_cn")).unwrap();
        assert!(rv_restored.ok);
        assert_eq!(rv_restored.results[0].status, GrantStatus::Active);

        // 6. Relocate to folder B -> monotonic grant_revision = 2, new anchor
        let g2 = store
            .relocate("photos_cn", &folder_b.to_string_lossy(), None)
            .unwrap();
        assert_eq!(g2.grant_revision, 2);
        assert_eq!(g2.status, GrantStatus::Active);
        assert_ne!(g2.anchor, g1.anchor);

        // 7. Revoke -> monotonic grant_revision = 3, Revoked
        let g3 = store.revoke("photos_cn").unwrap();
        assert_eq!(g3.grant_revision, 3);
        assert_eq!(g3.status, GrantStatus::Revoked);
        assert_eq!(g3.system_auth_state, SystemAuthState::Revoked);
        assert!(store.list(true).unwrap().is_empty());

        // 8. Re-grant same handle -> monotonic grant_revision = 4
        let g4 = store
            .grant(Some("photos_cn"), &folder_a.to_string_lossy(), None, None)
            .unwrap();
        assert_eq!(g4.grant_revision, 4);
        assert_eq!(g4.status, GrantStatus::Active);

        // 9. Reject symlink roots on grant
        #[cfg(unix)]
        {
            let link_root = base.join("symlink_root");
            std::os::unix::fs::symlink(&folder_a, &link_root).unwrap();
            assert!(store
                .grant(Some("bad_link"), &link_root.to_string_lossy(), None, None)
                .is_err());
        }

        let _ = fs::remove_dir_all(&base);
    }
}
