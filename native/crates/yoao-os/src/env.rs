use std::collections::{BTreeMap, BTreeSet};
use std::ffi::OsStr;
use std::path::{Path, PathBuf};

/// Returns true only on Unix when effective UID is 0.
/// On Windows, never equates Administrators group membership to Unix root.
pub fn is_unix_root() -> bool {
    #[cfg(unix)]
    {
        unsafe { libc::geteuid() == 0 }
    }
    #[cfg(not(unix))]
    {
        false
    }
}

#[cfg(unix)]
const OS_ESSENTIAL_ENV_KEYS: &[&str] = &[
    "PATH",
    "HOME",
    "USER",
    "LOGNAME",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TZ",
    "TMPDIR",
    "XDG_RUNTIME_DIR",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "NO_PROXY",
    "no_proxy",
];

#[cfg(windows)]
const OS_ESSENTIAL_ENV_KEYS: &[&str] = &[
    "PATH",
    "Path",
    "SYSTEMROOT",
    "SystemRoot",
    "WINDIR",
    "windir",
    "USERPROFILE",
    "TEMP",
    "TMP",
    "COMSPEC",
    "ComSpec",
    "PATHEXT",
    "LOCALAPPDATA",
    "APPDATA",
    "SYSTEMDRIVE",
    "SystemDrive",
    "PROGRAMDATA",
    "ProgramData",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "OS",
    "NO_PROXY",
    "no_proxy",
];

/// Build a minimal, role-scoped environment preserving OS-essential runtime
/// variables (including Windows SYSTEMROOT/USERPROFILE/TEMP) while stripping
/// arbitrary ambient credentials.
pub fn build_minimal_role_env(
    base_env: &BTreeMap<String, String>,
    role_env: &BTreeMap<String, String>,
    allow_keys: &[String],
) -> BTreeMap<String, String> {
    let mut allowed: BTreeSet<String> = OS_ESSENTIAL_ENV_KEYS
        .iter()
        .map(|k| (*k).to_string())
        .collect();
    for key in allow_keys {
        allowed.insert(key.clone());
    }

    let mut out = BTreeMap::new();
    for (k, v) in base_env {
        if allowed.contains(k) {
            out.insert(k.clone(), v.clone());
        } else {
            #[cfg(windows)]
            {
                let upper = k.to_ascii_uppercase();
                if allowed.iter().any(|a| a.to_ascii_uppercase() == upper) {
                    out.insert(k.clone(), v.clone());
                }
            }
        }
    }
    for (k, v) in role_env {
        out.insert(k.clone(), v.clone());
    }
    out
}

/// Discover an executable tool without assuming symlinks or `bin/` only.
/// Searches `search_dirs` directly, under `bin/`, and under `Scripts/`, plus
/// platform executable suffixes on Windows, then falls back to `PATH`.
pub fn find_tool(
    name: &str,
    search_dirs: &[PathBuf],
    path_env: Option<&OsStr>,
) -> Option<PathBuf> {
    if name.is_empty() {
        return None;
    }
    let candidate_names = candidate_executable_names(name);

    for root in search_dirs {
        for subdir in [PathBuf::new(), PathBuf::from("bin"), PathBuf::from("Scripts")] {
            let dir = if subdir.as_os_str().is_empty() {
                root.clone()
            } else {
                root.join(&subdir)
            };
            for cname in &candidate_names {
                let candidate = dir.join(cname);
                if is_executable_file(&candidate) {
                    return Some(candidate);
                }
            }
        }
    }

    let path_var = path_env
        .map(|v| v.to_os_string())
        .or_else(|| std::env::var_os("PATH"))?;
    for dir in std::env::split_paths(&path_var) {
        for cname in &candidate_names {
            let candidate = dir.join(cname);
            if is_executable_file(&candidate) {
                return Some(candidate);
            }
        }
    }
    None
}

fn candidate_executable_names(name: &str) -> Vec<String> {
    #[allow(unused_mut)]
    let mut names = vec![name.to_string()];
    #[cfg(windows)]
    {
        let lower = name.to_ascii_lowercase();
        if !lower.ends_with(".exe") && !lower.ends_with(".cmd") && !lower.ends_with(".bat") {
            names.push(format!("{name}.exe"));
            names.push(format!("{name}.cmd"));
            names.push(format!("{name}.bat"));
        }
    }
    names
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        (meta.permissions().mode() & 0o111) != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn minimal_role_env_strips_secrets_and_keeps_essentials() {
        let mut base = BTreeMap::new();
        base.insert("PATH".into(), "/usr/bin".into());
        base.insert("HOME".into(), "/home/user".into());
        base.insert("YOAO_MASTER_KEY".into(), "super-secret".into());
        base.insert("AWS_SECRET_ACCESS_KEY".into(), "leak".into());
        base.insert("CUSTOM_ALLOWED".into(), "ok".into());

        let mut role = BTreeMap::new();
        role.insert("ROLE_VAR".into(), "1".into());

        let out = build_minimal_role_env(&base, &role, &["CUSTOM_ALLOWED".into()]);
        assert_eq!(out.get("PATH").map(String::as_str), Some("/usr/bin"));
        assert_eq!(out.get("CUSTOM_ALLOWED").map(String::as_str), Some("ok"));
        assert_eq!(out.get("ROLE_VAR").map(String::as_str), Some("1"));
        assert!(!out.contains_key("YOAO_MASTER_KEY"));
        assert!(!out.contains_key("AWS_SECRET_ACCESS_KEY"));
    }

    #[test]
    fn find_tool_checks_scripts_dir_without_symlinks() {
        let root = std::env::temp_dir().join(format!("yoao-tool-test-{}", uuid::Uuid::new_v4()));
        let scripts = root.join("Scripts");
        std::fs::create_dir_all(&scripts).unwrap();
        let tool = scripts.join("yoao-dummy-tool");
        std::fs::write(&tool, b"#!/bin/sh\nexit 0\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();
        }

        let found = find_tool("yoao-dummy-tool", &[root.clone()], Some(OsStr::new("")));
        assert_eq!(found.as_deref(), Some(tool.as_path()));
        let _ = std::fs::remove_dir_all(&root);
    }
}
