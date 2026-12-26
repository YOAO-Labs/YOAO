use std::fmt;
use std::fs::File;
use std::io::Read;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

pub const MAX_ENTRIES: usize = 5000;
const DIR_BUDGET: Duration = Duration::from_secs(2);

const WINDOWS_RESERVED_NAMES: &[&str] = &[
    "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
    "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SafeRootError {
    pub code: &'static str,
    pub detail: Option<String>,
    pub fault_category: Option<&'static str>,
}

impl SafeRootError {
    pub fn new(code: &'static str) -> Self {
        Self {
            code,
            detail: None,
            fault_category: None,
        }
    }

    pub fn with_detail(code: &'static str, detail: impl Into<String>) -> Self {
        Self {
            code,
            detail: Some(detail.into()),
            fault_category: None,
        }
    }

    pub fn with_fault_category(mut self, category: &'static str) -> Self {
        self.fault_category = Some(category);
        self
    }
}

impl fmt::Display for SafeRootError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.detail {
            Some(detail) => write!(f, "{}: {}", self.code, detail),
            None => f.write_str(self.code),
        }
    }
}

impl std::error::Error for SafeRootError {}

/// Pure-Rust FIPS 180-4 SHA-256 so `yoao-os` stays dependency-minimal and offline-friendly.
pub fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
        0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
        0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
        0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
        0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
        0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
        0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
        0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
        0xc67178f2,
    ];
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
        0x5be0cd19,
    ];
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut padded = Vec::with_capacity(((data.len() + 9 + 63) / 64) * 64);
    padded.extend_from_slice(data);
    padded.push(0x80);
    while (padded.len() % 64) != 56 {
        padded.push(0);
    }
    padded.extend_from_slice(&bit_len.to_be_bytes());

    for chunk in padded.chunks_exact(64) {
        let mut w = [0u32; 64];
        for (i, word) in chunk.chunks_exact(4).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16]
                .wrapping_add(s0)
                .wrapping_add(w[i - 7])
                .wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = hh
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(K[i])
                .wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
        }
        h[0] = h[0].wrapping_add(a);
        h[1] = h[1].wrapping_add(b);
        h[2] = h[2].wrapping_add(c);
        h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e);
        h[5] = h[5].wrapping_add(f);
        h[6] = h[6].wrapping_add(g);
        h[7] = h[7].wrapping_add(hh);
    }

    let mut out = String::with_capacity(64);
    for word in h {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{:08x}", word);
    }
    out
}

/// Format a string matching Python's `json.dumps(..., ensure_ascii=True)`.
fn push_python_json_string(out: &mut String, s: &str) {
    use std::fmt::Write as _;
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{08}' => out.push_str("\\b"),
            '\u{0C}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c if (c as u32) <= 0x7f => out.push(c),
            c if (c as u32) <= 0xffff => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => {
                let mut buf = [0u16; 2];
                let units = c.encode_utf16(&mut buf);
                for u in units {
                    let _ = write!(out, "\\u{:04x}", u);
                }
            }
        }
    }
    out.push('"');
}

pub fn validate_root_handle(handle: &str) -> Result<(), SafeRootError> {
    if handle.is_empty()
        || handle.len() > 64
        || !handle
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(SafeRootError::new("invalid_root_spec"));
    }
    Ok(())
}

pub fn is_windows_reserved_name(component: &str) -> bool {
    let trimmed = component.trim_end_matches(['.', ' ']);
    if trimmed.is_empty() {
        return true;
    }
    let stem = trimmed.split('.').next().unwrap_or(trimmed);
    WINDOWS_RESERVED_NAMES
        .iter()
        .any(|reserved| stem.eq_ignore_ascii_case(reserved))
}

pub fn validate_relative_path(path: &str) -> Result<&str, SafeRootError> {
    validate_relative_path_for_os(path, cfg!(windows))
}

pub fn validate_relative_path_for_os(path: &str, windows_rules: bool) -> Result<&str, SafeRootError> {
    if path.chars().count() > 1000
        || path.starts_with('/')
        || path.contains('\\')
        || path.contains('\0')
    {
        return Err(SafeRootError::new("invalid_relative_path"));
    }
    if path.is_empty() {
        return Ok(path);
    }
    let mut parts = 0usize;
    for part in path.split('/') {
        parts += 1;
        if parts > 32 || part.is_empty() || part == "." || part == ".." {
            return Err(SafeRootError::new("invalid_relative_path"));
        }
        if windows_rules {
            if part.contains(':') || is_windows_reserved_name(part) {
                return Err(SafeRootError::new("invalid_relative_path"));
            }
        }
    }
    Ok(path)
}

pub fn validate_absolute_root_posix(root: &str) -> Result<(), SafeRootError> {
    if root.is_empty() || !root.starts_with('/') || root == "/" || root.contains('\0') {
        return Err(SafeRootError::new("invalid_root_spec"));
    }
    for part in root[1..].split('/') {
        if part.is_empty() || part == "." || part == ".." {
            return Err(SafeRootError::new("invalid_root_spec"));
        }
    }
    Ok(())
}

/// Validate a Windows drive-letter absolute root.
/// Rejects device namespaces (`\\.\`, `\\?\`, `\??\`), UNC roots (`\\server\share`),
/// bare drive roots (`C:\`), alternate data streams (`:`), traversal (`.`/`..`),
/// and reserved device names (`CON`, `NUL`, `COM1`, ...).
pub fn validate_absolute_root_windows(root: &str) -> Result<(char, Vec<String>), SafeRootError> {
    if root.is_empty() || root.contains('\0') {
        return Err(SafeRootError::new("invalid_root_spec"));
    }
    if root.starts_with(r"\\")
        || root.starts_with("//")
        || root.starts_with(r"\??\")
        || root.starts_with("/??/")
    {
        return Err(SafeRootError::new("invalid_root_spec"));
    }
    let bytes = root.as_bytes();
    if bytes.len() < 4
        || !bytes[0].is_ascii_alphabetic()
        || bytes[1] != b':'
        || (bytes[2] != b'\\' && bytes[2] != b'/')
    {
        return Err(SafeRootError::new("invalid_root_spec"));
    }
    let rest = &root[3..];
    if rest.is_empty() || rest.contains(':') {
        return Err(SafeRootError::new("invalid_root_spec"));
    }
    let mut components = Vec::new();
    for part in rest.split(['\\', '/']) {
        if part.is_empty() || part == "." || part == ".." || is_windows_reserved_name(part) {
            return Err(SafeRootError::new("invalid_root_spec"));
        }
        components.push(part.to_string());
    }
    if components.is_empty() {
        return Err(SafeRootError::new("invalid_root_spec"));
    }
    Ok((bytes[0].to_ascii_uppercase() as char, components))
}

pub fn validate_absolute_root(root: &str) -> Result<(), SafeRootError> {
    #[cfg(windows)]
    {
        validate_absolute_root_windows(root).map(|_| ())
    }
    #[cfg(not(windows))]
    {
        validate_absolute_root_posix(root)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RootSpec {
    pub root_handle: String,
    pub absolute_root: String,
    #[serde(default)]
    pub relative_base: String,
    #[serde(default = "default_binding_revision")]
    pub binding_revision: u64,
}

fn default_binding_revision() -> u64 {
    1
}

impl RootSpec {
    pub fn new(
        root_handle: impl Into<String>,
        absolute_root: impl Into<String>,
        relative_base: impl Into<String>,
        binding_revision: u64,
    ) -> Result<Self, SafeRootError> {
        let spec = Self {
            root_handle: root_handle.into(),
            absolute_root: absolute_root.into(),
            relative_base: relative_base.into(),
            binding_revision,
        };
        spec.validate()?;
        Ok(spec)
    }

    pub fn validate(&self) -> Result<(), SafeRootError> {
        validate_root_handle(&self.root_handle)?;
        validate_absolute_root(&self.absolute_root)?;
        validate_relative_path(&self.relative_base)?;
        if self.binding_revision < 1 {
            return Err(SafeRootError::new("invalid_root_spec"));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Anchor {
    pub path_digest: String,
    pub root: [u64; 2],
    pub base: [u64; 2],
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileObservation {
    pub identity: [u64; 2],
    pub size: u64,
    pub mode: u32,
    pub mtime_ns: i64,
    pub ctime_ns: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContentObservation {
    pub identity: [u64; 2],
    pub size: u64,
    pub mode: u32,
    pub mtime_ns: i64,
    pub ctime_ns: i64,
    pub source_identity: [u64; 2],
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScanEntry {
    pub name: String,
    pub kind: String,
    pub identity: [u64; 2],
    pub mode: u32,
    pub size: u64,
    pub mtime_ns: i64,
    pub ctime_ns: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScanManifest {
    pub identity: [u64; 2],
    pub digest: String,
    pub entries: Vec<ScanEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BrowsePage {
    pub names: Vec<String>,
    pub has_more: bool,
    pub snapshot: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProbeCapabilities {
    pub list: String,
    pub read: String,
    pub range: String,
    pub write: String,
    pub delete: String,
    pub presign: String,
}

impl ProbeCapabilities {
    pub fn initial() -> Self {
        Self {
            list: "unknown".to_string(),
            read: "unknown".to_string(),
            range: "unknown".to_string(),
            write: "unsupported".to_string(),
            delete: "unsupported".to_string(),
            presign: "unsupported".to_string(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProbeReport {
    pub ok: bool,
    pub code: String,
    pub capabilities: ProbeCapabilities,
    pub anchor: Option<Anchor>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host_id: Option<String>,
}

pub fn host_identity() -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        std::fs::read("/proc/sys/kernel/random/boot_id")
            .ok()
            .map(|bytes| sha256_hex(&bytes))
    }
    #[cfg(not(target_os = "linux"))]
    {
        crate::process::host_boot_id().map(|id| sha256_hex(id.as_bytes()))
    }
}

fn scan_manifest_digest(identity: [u64; 2], entries: &[ScanEntry]) -> String {
    use std::fmt::Write as _;
    // Exact equivalent of Python:
    // json.dumps([identity, entries], sort_keys=True, ensure_ascii=True)
    let mut s = String::with_capacity(64 + entries.len() * 128);
    let _ = write!(s, "[[{}, {}], [", identity[0], identity[1]);
    for (idx, e) in entries.iter().enumerate() {
        if idx > 0 {
            s.push_str(", ");
        }
        // Sorted keys: ctime_ns, identity, kind, mode, mtime_ns, name, size
        let _ = write!(
            s,
            "{{\"ctime_ns\": {}, \"identity\": [{}, {}], \"kind\": ",
            e.ctime_ns, e.identity[0], e.identity[1]
        );
        push_python_json_string(&mut s, &e.kind);
        let _ = write!(
            s,
            ", \"mode\": {}, \"mtime_ns\": {}, \"name\": ",
            e.mode, e.mtime_ns
        );
        push_python_json_string(&mut s, &e.name);
        let _ = write!(s, ", \"size\": {}}}", e.size);
    }
    s.push_str("]]");
    sha256_hex(s.as_bytes())
}

fn browse_snapshot_digest(identity: [u64; 2], raw: &[(String, u64, u32, i64)]) -> String {
    use std::fmt::Write as _;
    // Exact equivalent of Python:
    // json.dumps([identity, sorted(raw)], ensure_ascii=True)
    let mut s = String::with_capacity(64 + raw.len() * 64);
    let _ = write!(s, "[[{}, {}], [", identity[0], identity[1]);
    for (idx, (name, ino, mode, mtime_ns)) in raw.iter().enumerate() {
        if idx > 0 {
            s.push_str(", ");
        }
        s.push('[');
        push_python_json_string(&mut s, name);
        let _ = write!(s, ", {}, {}, {}]", ino, mode, mtime_ns);
    }
    s.push_str("]]");
    sha256_hex(s.as_bytes())
}

// ============================================================================
// Unix Implementation (Linux openat2 + macOS/BSD component-by-component openat)
// ============================================================================

#[cfg(unix)]
mod imp {
    use super::*;
    use std::ffi::{CStr, CString};
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::FileExt;
    use std::os::unix::io::{AsRawFd, FromRawFd, IntoRawFd, OwnedFd, RawFd};

    #[cfg(target_os = "linux")]
    const RESOLVE_NO_XDEV: u64 = 0x01;
    #[cfg(target_os = "linux")]
    const RESOLVE_NO_SYMLINKS: u64 = 0x04;
    #[cfg(target_os = "linux")]
    const RESOLVE_BENEATH: u64 = 0x08;

    #[cfg(target_os = "linux")]
    #[repr(C)]
    struct OpenHow {
        flags: u64,
        mode: u64,
        resolve: u64,
    }

    pub fn map_unix_errno(err: i32) -> SafeRootError {
        let code = match err {
            libc::ENOSYS | libc::EINVAL => "safe_open_unsupported",
            libc::ENOENT => "path_unavailable",
            libc::ENOTDIR => "not_a_directory",
            libc::EACCES | libc::EPERM => "permission_denied",
            libc::ELOOP => "symlink_rejected",
            libc::EXDEV => "path_boundary_rejected",
            libc::EAGAIN => "path_changed",
            _ => "filesystem_unavailable",
        };
        SafeRootError::new(code)
    }

    fn fstat_fd(fd: RawFd) -> Result<libc::stat, SafeRootError> {
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstat(fd, &mut st) } != 0 {
            return Err(map_unix_errno(
                std::io::Error::last_os_error()
                    .raw_os_error()
                    .unwrap_or(libc::EIO),
            ));
        }
        Ok(st)
    }

    fn stat_identity(st: &libc::stat) -> [u64; 2] {
        [st.st_dev as u64, st.st_ino as u64]
    }

    fn stat_times_ns(st: &libc::stat) -> (i64, i64) {
        let mtime = (st.st_mtime as i64)
            .saturating_mul(1_000_000_000)
            .saturating_add(st.st_mtime_nsec as i64);
        let ctime = (st.st_ctime as i64)
            .saturating_mul(1_000_000_000)
            .saturating_add(st.st_ctime_nsec as i64);
        (mtime, ctime)
    }

    fn stat_observation(st: &libc::stat) -> FileObservation {
        let (mtime_ns, ctime_ns) = stat_times_ns(st);
        FileObservation {
            identity: stat_identity(st),
            size: st.st_size.max(0) as u64,
            mode: st.st_mode as u32,
            mtime_ns,
            ctime_ns,
        }
    }

    #[cfg(target_os = "linux")]
    fn open_beneath_linux(
        parent: RawFd,
        rel_path: &str,
        directory: bool,
        no_xdev: bool,
    ) -> Result<OwnedFd, SafeRootError> {
        let target = if rel_path.is_empty() { "." } else { rel_path };
        let c_path = CString::new(target).map_err(|_| SafeRootError::new("invalid_relative_path"))?;
        let mut flags = (libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NONBLOCK) as u64;
        if directory {
            flags |= libc::O_DIRECTORY as u64;
        }
        let resolve = RESOLVE_BENEATH
            | RESOLVE_NO_SYMLINKS
            | if no_xdev { RESOLVE_NO_XDEV } else { 0 };
        let how = OpenHow {
            flags,
            mode: 0,
            resolve,
        };
        let res = unsafe {
            libc::syscall(
                libc::SYS_openat2,
                parent as libc::c_int,
                c_path.as_ptr(),
                &how as *const OpenHow,
                std::mem::size_of::<OpenHow>(),
            )
        };
        if res < 0 {
            let err = std::io::Error::last_os_error()
                .raw_os_error()
                .unwrap_or(libc::EIO);
            return Err(map_unix_errno(err));
        }
        Ok(unsafe { OwnedFd::from_raw_fd(res as RawFd) })
    }

    /// Component-by-component `openat` + `O_NOFOLLOW` + `st_dev` mount-boundary verification.
    /// Used on macOS/BSD and compiled under `#[cfg(test)]` on Linux so tests exercise it directly.
    #[cfg(any(not(target_os = "linux"), test))]
    pub fn open_beneath_component_walk(
        parent: RawFd,
        rel_path: &str,
        directory: bool,
        no_xdev: bool,
    ) -> Result<OwnedFd, SafeRootError> {
        let parent_stat = fstat_fd(parent)?;
        if (parent_stat.st_mode & libc::S_IFMT) != libc::S_IFDIR {
            return Err(SafeRootError::new("not_a_directory"));
        }
        let root_dev = parent_stat.st_dev;

        if rel_path.is_empty() {
            if !directory {
                return Err(SafeRootError::new("invalid_relative_path"));
            }
            let c_dot = CString::new(".").unwrap();
            let fd = unsafe {
                libc::openat(
                    parent,
                    c_dot.as_ptr(),
                    libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NONBLOCK | libc::O_DIRECTORY | libc::O_NOFOLLOW,
                )
            };
            if fd < 0 {
                return Err(map_unix_errno(
                    std::io::Error::last_os_error()
                        .raw_os_error()
                        .unwrap_or(libc::EIO),
                ));
            }
            let owned = unsafe { OwnedFd::from_raw_fd(fd) };
            let st = fstat_fd(owned.as_raw_fd())?;
            if no_xdev && st.st_dev != root_dev {
                return Err(SafeRootError::new("path_boundary_rejected"));
            }
            return Ok(owned);
        }

        let parts: Vec<&str> = rel_path.split('/').collect();
        let mut current: Option<OwnedFd> = None;

        for (idx, part) in parts.iter().enumerate() {
            if part.is_empty() || *part == "." || *part == ".." || part.contains('\0') {
                return Err(SafeRootError::new("invalid_relative_path"));
            }
            let is_last = idx + 1 == parts.len();
            let expect_dir = !is_last || directory;
            let c_part = CString::new(*part).map_err(|_| SafeRootError::new("invalid_relative_path"))?;

            let mut flags = libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NONBLOCK | libc::O_NOFOLLOW;
            if expect_dir {
                flags |= libc::O_DIRECTORY;
            }
            let dir_fd = current.as_ref().map(|f| f.as_raw_fd()).unwrap_or(parent);
            let next_raw = unsafe { libc::openat(dir_fd, c_part.as_ptr(), flags) };
            if next_raw < 0 {
                let err = std::io::Error::last_os_error()
                    .raw_os_error()
                    .unwrap_or(libc::EIO);
                // On macOS, openat(O_DIRECTORY | O_NOFOLLOW) on a symlink may return ENOTDIR or ELOOP;
                // disambiguate with fstatat(AT_SYMLINK_NOFOLLOW) so symlinks always return symlink_rejected!
                if err == libc::ENOTDIR || err == libc::ELOOP {
                    let mut lst: libc::stat = unsafe { std::mem::zeroed() };
                    if unsafe {
                        libc::fstatat(dir_fd, c_part.as_ptr(), &mut lst, libc::AT_SYMLINK_NOFOLLOW)
                    } == 0
                        && (lst.st_mode & libc::S_IFMT) == libc::S_IFLNK
                    {
                        return Err(SafeRootError::new("symlink_rejected"));
                    }
                }
                return Err(map_unix_errno(err));
            }
            let next = unsafe { OwnedFd::from_raw_fd(next_raw) };
            let st = fstat_fd(next.as_raw_fd())?;
            if no_xdev && st.st_dev != root_dev {
                return Err(SafeRootError::new("path_boundary_rejected"));
            }
            if expect_dir {
                if (st.st_mode & libc::S_IFMT) != libc::S_IFDIR {
                    return Err(SafeRootError::new("not_a_directory"));
                }
            } else if (st.st_mode & libc::S_IFMT) == libc::S_IFLNK {
                return Err(SafeRootError::new("symlink_rejected"));
            }
            current = Some(next);
        }

        current.ok_or_else(|| SafeRootError::new("path_unavailable"))
    }

    pub fn open_beneath(
        parent: RawFd,
        rel_path: &str,
        directory: bool,
        no_xdev: bool,
    ) -> Result<OwnedFd, SafeRootError> {
        #[cfg(target_os = "linux")]
        {
            open_beneath_linux(parent, rel_path, directory, no_xdev)
        }
        #[cfg(not(target_os = "linux"))]
        {
            open_beneath_component_walk(parent, rel_path, directory, no_xdev)
        }
    }

    pub struct SafeDirHandle {
        fd: OwnedFd,
    }

    impl SafeDirHandle {
        pub fn as_raw_fd(&self) -> RawFd {
            self.fd.as_raw_fd()
        }

        pub fn raw_fd(&self) -> Option<i32> {
            Some(self.fd.as_raw_fd())
        }

        pub fn identity(&self) -> Result<[u64; 2], SafeRootError> {
            Ok(stat_identity(&fstat_fd(self.fd.as_raw_fd())?))
        }

        pub fn close(self) -> Result<(), SafeRootError> {
            let raw = self.fd.into_raw_fd();
            if unsafe { libc::close(raw) } != 0 {
                return Err(SafeRootError::new("filesystem_unavailable"));
            }
            Ok(())
        }
    }

    #[cfg(target_os = "macos")]
    fn resolve_macos_sip_root_rel(slash_fd: RawFd, root_rel: &str) -> String {
        let (first, rest) = match root_rel.split_once('/') {
            Some((head, tail)) => (head, Some(tail)),
            None => (root_rel, None),
        };
        let expected_target = match first {
            "tmp" => "private/tmp",
            "var" => "private/var",
            "etc" => "private/etc",
            _ => return root_rel.to_string(),
        };
        let Ok(c_first) = CString::new(first) else {
            return root_rel.to_string();
        };
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstatat(slash_fd, c_first.as_ptr(), &mut st, libc::AT_SYMLINK_NOFOLLOW) }
            != 0
        {
            return root_rel.to_string();
        }
        if (st.st_mode & libc::S_IFMT) != libc::S_IFLNK || st.st_uid != 0 {
            return root_rel.to_string();
        }
        let mut buf = [0u8; 64];
        let n = unsafe {
            libc::readlinkat(
                slash_fd,
                c_first.as_ptr(),
                buf.as_mut_ptr() as *mut libc::c_char,
                buf.len(),
            )
        };
        if n <= 0 || (n as usize) >= buf.len() {
            return root_rel.to_string();
        }
        if &buf[..n as usize] != expected_target.as_bytes() {
            return root_rel.to_string();
        }
        match rest {
            Some(tail) => format!("{expected_target}/{tail}"),
            None => expected_target.to_string(),
        }
    }

    /// Normalize only macOS's root-owned SIP symlinks (`/tmp`, `/var`, `/etc` -> `/private/...`).
    /// Never resolves or follows user symlinks, and never sanitizes invalid root specs
    /// (such as trailing slashes or duplicate slashes) so `RootSpec::validate` still rejects them.
    pub fn canonicalize_macos_sip_root(absolute_root: &str) -> String {
        #[cfg(target_os = "macos")]
        {
            if super::validate_absolute_root_posix(absolute_root).is_err() {
                return absolute_root.to_string();
            }
            if let Some(root_rel) = absolute_root.strip_prefix('/') {
                let c_slash = CString::new("/").unwrap();
                let slash_raw = unsafe {
                    libc::open(
                        c_slash.as_ptr(),
                        libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
                    )
                };
                if slash_raw >= 0 {
                    let slash_fd = unsafe { OwnedFd::from_raw_fd(slash_raw) };
                    let resolved = resolve_macos_sip_root_rel(slash_fd.as_raw_fd(), root_rel);
                    return format!("/{resolved}");
                }
            }
        }
        absolute_root.to_string()
    }

    pub fn open_location_directory(
        spec: &RootSpec,
        rel_path: &str,
        expected_anchor: Option<&Anchor>,
    ) -> Result<(SafeDirHandle, Anchor), SafeRootError> {
        spec.validate()?;
        validate_relative_path(rel_path)?;

        let c_slash = CString::new("/").unwrap();
        let slash_raw = unsafe {
            libc::open(
                c_slash.as_ptr(),
                libc::O_RDONLY | libc::O_DIRECTORY | libc::O_CLOEXEC,
            )
        };
        if slash_raw < 0 {
            return Err(SafeRootError::new("filesystem_unavailable"));
        }
        let slash_fd = unsafe { OwnedFd::from_raw_fd(slash_raw) };

        let root_rel = spec.absolute_root.trim_start_matches('/');
        #[cfg(target_os = "macos")]
        let effective_root_rel = resolve_macos_sip_root_rel(slash_fd.as_raw_fd(), root_rel);
        #[cfg(not(target_os = "macos"))]
        let effective_root_rel = root_rel.to_string();
        let root_fd =
            open_beneath(slash_fd.as_raw_fd(), &effective_root_rel, true, false).map_err(|err| {
            if err.code == "path_unavailable" || err.code == "not_a_directory" {
                err.with_fault_category("root_unavailable")
            } else {
                err
            }
        })?;
        let base_fd = open_beneath(root_fd.as_raw_fd(), &spec.relative_base, true, true)?;
        let root_id = stat_identity(&fstat_fd(root_fd.as_raw_fd())?);
        let base_id = stat_identity(&fstat_fd(base_fd.as_raw_fd())?);
        let anchor = Anchor {
            path_digest: sha256_hex(spec.absolute_root.as_bytes()),
            root: root_id,
            base: base_id,
        };
        if let Some(expected) = expected_anchor {
            if &anchor != expected {
                return Err(SafeRootError::new("root_identity_changed"));
            }
        }
        let target_fd = open_beneath(base_fd.as_raw_fd(), rel_path, true, true)?;
        Ok((SafeDirHandle { fd: target_fd }, anchor))
    }

    struct DirReader {
        dirp: *mut libc::DIR,
    }

    impl DirReader {
        fn open_dup(dir_fd: RawFd) -> Result<Self, SafeRootError> {
            let dup_fd = unsafe { libc::fcntl(dir_fd, libc::F_DUPFD_CLOEXEC, 0) };
            if dup_fd < 0 {
                return Err(SafeRootError::new("filesystem_unavailable"));
            }
            let dirp = unsafe { libc::fdopendir(dup_fd) };
            if dirp.is_null() {
                unsafe {
                    libc::close(dup_fd);
                }
                return Err(SafeRootError::new("filesystem_unavailable"));
            }
            unsafe {
                libc::rewinddir(dirp);
            }
            Ok(Self { dirp })
        }

        fn next_name(&mut self) -> Result<Option<String>, SafeRootError> {
            loop {
                unsafe {
                    set_errno(0);
                    let ent = libc::readdir(self.dirp);
                    if ent.is_null() {
                        let err = std::io::Error::last_os_error()
                            .raw_os_error()
                            .unwrap_or(0);
                        if err != 0 {
                            return Err(map_unix_errno(err));
                        }
                        return Ok(None);
                    }
                    let c_name = CStr::from_ptr((*ent).d_name.as_ptr());
                    let bytes = c_name.to_bytes();
                    if bytes == b"." || bytes == b".." {
                        continue;
                    }
                    let name = std::str::from_utf8(bytes)
                        .map_err(|_| SafeRootError::new("unsupported_path_encoding"))?
                        .to_string();
                    return Ok(Some(name));
                }
            }
        }
    }

    impl Drop for DirReader {
        fn drop(&mut self) {
            unsafe {
                libc::closedir(self.dirp);
            }
        }
    }

    #[cfg(target_os = "linux")]
    unsafe fn set_errno(val: i32) {
        *libc::__errno_location() = val;
    }

    #[cfg(target_os = "macos")]
    unsafe fn set_errno(val: i32) {
        *libc::__error() = val;
    }

    #[cfg(all(unix, not(any(target_os = "linux", target_os = "macos"))))]
    unsafe fn set_errno(_val: i32) {}

    fn lstat_at(dir_fd: RawFd, name: &str) -> Result<libc::stat, SafeRootError> {
        let c_name = CString::new(name).map_err(|_| SafeRootError::new("invalid_relative_path"))?;
        let mut st: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstatat(dir_fd, c_name.as_ptr(), &mut st, libc::AT_SYMLINK_NOFOLLOW) } != 0
        {
            return Err(map_unix_errno(
                std::io::Error::last_os_error()
                    .raw_os_error()
                    .unwrap_or(libc::EIO),
            ));
        }
        Ok(st)
    }

    pub fn scan_directory(
        spec: &RootSpec,
        rel_path: &str,
        expected_anchor: Option<&Anchor>,
        expected_identity: Option<[u64; 2]>,
    ) -> Result<ScanManifest, SafeRootError> {
        let (dir, _) = open_location_directory(spec, rel_path, expected_anchor)?;
        let before = fstat_fd(dir.as_raw_fd())?;
        let identity = stat_identity(&before);
        if let Some(expected_id) = expected_identity {
            if identity != expected_id {
                return Err(SafeRootError::new("directory_identity_changed"));
            }
        }
        let deadline = Instant::now() + DIR_BUDGET;
        let mut entries = Vec::new();
        let mut reader = DirReader::open_dup(dir.as_raw_fd())?;
        while let Some(name) = reader.next_name()? {
            if entries.len() >= MAX_ENTRIES {
                return Err(SafeRootError::new("directory_too_large"));
            }
            if Instant::now() > deadline {
                return Err(SafeRootError::new("directory_budget_exceeded"));
            }
            validate_relative_path(&name)?;
            let st = lstat_at(dir.as_raw_fd(), &name)?;
            let kind = match st.st_mode & libc::S_IFMT {
                libc::S_IFDIR => "directory",
                libc::S_IFREG => "file",
                libc::S_IFLNK => "symlink",
                _ => "special",
            };
            let (mtime_ns, ctime_ns) = stat_times_ns(&st);
            entries.push(ScanEntry {
                name,
                kind: kind.to_string(),
                identity: stat_identity(&st),
                mode: st.st_mode as u32,
                size: st.st_size.max(0) as u64,
                mtime_ns,
                ctime_ns,
            });
        }
        drop(reader);
        let after = fstat_fd(dir.as_raw_fd())?;
        if stat_times_ns(&before) != stat_times_ns(&after) {
            return Err(SafeRootError::new("directory_changed"));
        }
        entries.sort_by(|a, b| a.name.cmp(&b.name));
        let digest = scan_manifest_digest(identity, &entries);
        if Instant::now() > deadline {
            return Err(SafeRootError::new("directory_budget_exceeded"));
        }
        Ok(ScanManifest {
            identity,
            digest,
            entries,
        })
    }

    pub fn browse_directory(
        spec: &RootSpec,
        rel_path: &str,
        expected_anchor: Option<&Anchor>,
        limit: usize,
        after: Option<&str>,
        snapshot: Option<&str>,
    ) -> Result<BrowsePage, SafeRootError> {
        let (dir, _) = open_location_directory(spec, rel_path, expected_anchor)?;
        let identity = dir.identity()?;
        let deadline = Instant::now() + DIR_BUDGET;
        let mut dir_names = Vec::new();
        let mut raw = Vec::new();
        let mut checked = 0usize;
        let mut reader = DirReader::open_dup(dir.as_raw_fd())?;
        while let Some(name) = reader.next_name()? {
            checked += 1;
            if checked > MAX_ENTRIES {
                return Err(SafeRootError::new("directory_too_large"));
            }
            if Instant::now() > deadline {
                return Err(SafeRootError::new("directory_budget_exceeded"));
            }
            let st = lstat_at(dir.as_raw_fd(), &name)?;
            let (mtime_ns, _) = stat_times_ns(&st);
            raw.push((name.clone(), st.st_ino as u64, st.st_mode as u32, mtime_ns));
            if (st.st_mode & libc::S_IFMT) == libc::S_IFDIR {
                dir_names.push(name);
            }
        }
        drop(reader);
        raw.sort_by(|a, b| a.cmp(b));
        let digest = browse_snapshot_digest(identity, &raw);
        if let Some(expected_snap) = snapshot {
            if expected_snap != digest {
                return Err(SafeRootError::new("directory_changed"));
            }
        }
        dir_names.sort();
        let filtered: Vec<String> = dir_names
            .into_iter()
            .filter(|n| match after {
                Some(cursor) => n.as_str() > cursor,
                None => true,
            })
            .collect();
        let has_more = filtered.len() > limit;
        let names = filtered.into_iter().take(limit).collect();
        Ok(BrowsePage {
            names,
            has_more,
            snapshot: digest,
        })
    }

    pub fn probe_directory(
        spec: &RootSpec,
        sample_file: Option<&str>,
        expected_anchor: Option<&Anchor>,
    ) -> ProbeReport {
        let mut capabilities = ProbeCapabilities::initial();
        let mut captured_anchor = None;
        let res: Result<(), SafeRootError> = (|| {
            let (dir, anchor) = open_location_directory(spec, "", expected_anchor)?;
            captured_anchor = Some(anchor.clone());
            browse_directory(spec, "", Some(&anchor), 1, None, None)?;
            capabilities.list = "verified".to_string();
            if let Some(sample) = sample_file {
                let sample = validate_relative_path(sample)?;
                if sample.is_empty() {
                    return Err(SafeRootError::new("sample_file_required"));
                }
                let file_fd = open_beneath(dir.as_raw_fd(), sample, false, true)?;
                let st = fstat_fd(file_fd.as_raw_fd())?;
                if (st.st_mode & libc::S_IFMT) != libc::S_IFREG {
                    return Err(SafeRootError::new("not_a_regular_file"));
                }
                let mut file = File::from(file_fd);
                let mut buf = [0u8; 16];
                let _ = file
                    .read(&mut buf)
                    .map_err(|_| SafeRootError::new("filesystem_unavailable"))?;
                capabilities.read = "verified".to_string();
                let mut range_buf = [0u8; 16];
                let _ = file
                    .read_at(&mut range_buf, 1)
                    .map_err(|_| SafeRootError::new("filesystem_unavailable"))?;
                capabilities.range = "verified".to_string();
            }
            Ok(())
        })();
        match res {
            Ok(()) => ProbeReport {
                ok: true,
                code: "ok".to_string(),
                capabilities,
                anchor: captured_anchor,
                host_id: host_identity(),
            },
            Err(err) => ProbeReport {
                ok: false,
                code: err.code.to_string(),
                capabilities,
                anchor: captured_anchor,
                host_id: None,
            },
        }
    }

    pub struct PinnedContentFile {
        spec: RootSpec,
        source_path: String,
        rel_path: String,
        expected_anchor: Anchor,
        parent: SafeDirHandle,
        file: Option<File>,
        fingerprint: FileObservation,
        observation: ContentObservation,
    }

    impl PinnedContentFile {
        pub fn open(
            spec: &RootSpec,
            source_path: &str,
            rel_path: &str,
            expected_anchor: &Anchor,
            expected_source_identity: Option<[u64; 2]>,
        ) -> Result<Self, SafeRootError> {
            let rel_path = validate_relative_path(rel_path)?;
            if rel_path.is_empty() {
                return Err(SafeRootError::new("invalid_relative_path"));
            }
            let (parent, _) = open_location_directory(spec, source_path, Some(expected_anchor))?;
            let source_identity = parent.identity()?;
            if let Some(exp_src) = expected_source_identity {
                if source_identity != exp_src {
                    return Err(SafeRootError::new("directory_identity_changed"));
                }
            }
            let file_fd = open_beneath(parent.as_raw_fd(), rel_path, false, true)?;
            let before = fstat_fd(file_fd.as_raw_fd())?;
            if (before.st_mode & libc::S_IFMT) != libc::S_IFREG {
                return Err(SafeRootError::new("not_a_regular_file"));
            }
            let fingerprint = stat_observation(&before);
            let observation = ContentObservation {
                identity: fingerprint.identity,
                size: fingerprint.size,
                mode: fingerprint.mode,
                mtime_ns: fingerprint.mtime_ns,
                ctime_ns: fingerprint.ctime_ns,
                source_identity,
            };
            let file = File::from(file_fd);
            Ok(Self {
                spec: spec.clone(),
                source_path: source_path.to_string(),
                rel_path: rel_path.to_string(),
                expected_anchor: expected_anchor.clone(),
                parent,
                file: Some(file),
                fingerprint,
                observation,
            })
        }

        pub fn observation(&self) -> &ContentObservation {
            &self.observation
        }

        pub fn file_mut(&mut self) -> Result<&mut File, SafeRootError> {
            self.file
                .as_mut()
                .ok_or_else(|| SafeRootError::new("filesystem_unavailable"))
        }

        pub fn raw_fd(&self) -> Option<i32> {
            self.file.as_ref().map(|f| f.as_raw_fd())
        }

        pub fn close_only(mut self) -> Result<(), SafeRootError> {
            if let Some(file) = self.file.take() {
                let raw = file.into_raw_fd();
                if unsafe { libc::close(raw) } != 0 {
                    return Err(SafeRootError::new("filesystem_unavailable"));
                }
            }
            self.parent.close()
        }

        /// Re-verify that the opened file, its directory entry, and the pinned parent directory
        /// did not change during reading, then close the file cleanly.
        pub fn verify_and_close(mut self) -> Result<(), SafeRootError> {
            let file = self
                .file
                .take()
                .ok_or_else(|| SafeRootError::new("filesystem_unavailable"))?;
            let after = fstat_fd(file.as_raw_fd())?;
            if stat_observation(&after) != self.fingerprint {
                drop(file);
                return Err(SafeRootError::new("source_changed"));
            }
            let current = open_beneath(self.parent.as_raw_fd(), &self.rel_path, false, true)?;
            let current_st = fstat_fd(current.as_raw_fd())?;
            drop(current);
            if stat_observation(&current_st) != self.fingerprint {
                drop(file);
                return Err(SafeRootError::new("source_changed"));
            }
            let (again, _) = open_location_directory(
                &self.spec,
                &self.source_path,
                Some(&self.expected_anchor),
            )?;
            if again.identity()? != self.parent.identity()? {
                drop(file);
                return Err(SafeRootError::new("source_changed"));
            }
            // Explicit close check (sync/drop via libc::close so EIO is surfaced).
            let raw = file.into_raw_fd();
            if unsafe { libc::close(raw) } != 0 {
                return Err(SafeRootError::new("filesystem_unavailable"));
            }
            Ok(())
        }
    }

    #[allow(dead_code)]
    fn _ensure_osstr_ext_used(_p: &std::path::Path) -> &[u8] {
        _p.as_os_str().as_bytes()
    }
}

// ============================================================================
// Windows Implementation (NtCreateFile relative-to-parent-handle component walk)
// ============================================================================

#[cfg(windows)]
mod imp {
    use super::*;
    use std::ffi::c_void;
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::fs::FileExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
    use windows_sys::Win32::Foundation::{
        HANDLE, INVALID_HANDLE_VALUE, NTSTATUS, UNICODE_STRING,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION,
        FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_GENERIC_READ, FILE_SHARE_DELETE, FILE_SHARE_READ,
        FILE_SHARE_WRITE, OPEN_EXISTING,
    };

    const OBJ_CASE_INSENSITIVE: u32 = 0x0000_0040;
    const FILE_DIRECTORY_FILE: u32 = 0x0000_0001;
    const FILE_SYNCHRONOUS_IO_NONALERT: u32 = 0x0000_0020;
    const FILE_NON_DIRECTORY_FILE: u32 = 0x0000_0040;
    const FILE_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const FILE_OPEN: u32 = 0x0000_0001;
    const FILE_LIST_DIRECTORY: u32 = 0x0001;
    const FILE_READ_ATTRIBUTES: u32 = 0x0080;
    const SYNCHRONIZE: u32 = 0x0010_0000;

    const STATUS_OBJECT_NAME_NOT_FOUND: NTSTATUS = 0xC000_0034u32 as i32;
    const STATUS_OBJECT_PATH_NOT_FOUND: NTSTATUS = 0xC000_003Au32 as i32;
    const STATUS_NOT_A_DIRECTORY: NTSTATUS = 0xC000_0103u32 as i32;
    const STATUS_ACCESS_DENIED: NTSTATUS = 0xC000_0022u32 as i32;
    const STATUS_STOPPED_ON_SYMLINK: NTSTATUS = 0x8000_002Du32 as i32;

    #[repr(C)]
    struct ObjectAttributes {
        length: u32,
        root_directory: HANDLE,
        object_name: *mut UNICODE_STRING,
        attributes: u32,
        security_descriptor: *mut c_void,
        security_quality_of_service: *mut c_void,
    }

    #[repr(C)]
    struct IoStatusBlock {
        status: NTSTATUS,
        information: usize,
    }

    #[link(name = "ntdll")]
    extern "system" {
        fn NtCreateFile(
            file_handle: *mut HANDLE,
            desired_access: u32,
            object_attributes: *mut ObjectAttributes,
            io_status_block: *mut IoStatusBlock,
            allocation_size: *mut i64,
            file_attributes: u32,
            share_access: u32,
            create_disposition: u32,
            create_options: u32,
            ea_buffer: *mut c_void,
            ea_length: u32,
        ) -> NTSTATUS;
    }

    fn map_ntstatus(status: NTSTATUS) -> SafeRootError {
        let code = match status {
            STATUS_OBJECT_NAME_NOT_FOUND | STATUS_OBJECT_PATH_NOT_FOUND => "path_unavailable",
            STATUS_NOT_A_DIRECTORY => "not_a_directory",
            STATUS_ACCESS_DENIED => "permission_denied",
            STATUS_STOPPED_ON_SYMLINK => "symlink_rejected",
            _ => "filesystem_unavailable",
        };
        SafeRootError::new(code)
    }

    fn handle_info(handle: HANDLE) -> Result<BY_HANDLE_FILE_INFORMATION, SafeRootError> {
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        if unsafe { GetFileInformationByHandle(handle, &mut info) } == 0 {
            return Err(SafeRootError::new("filesystem_unavailable"));
        }
        Ok(info)
    }

    fn info_identity(info: &BY_HANDLE_FILE_INFORMATION) -> [u64; 2] {
        let file_id = ((info.nFileIndexHigh as u64) << 32) | (info.nFileIndexLow as u64);
        [info.dwVolumeSerialNumber as u64, file_id]
    }

    fn filetime_to_unix_ns(ft_low: u32, ft_high: u32) -> i64 {
        const EPOCH_DIFF_100NS: i64 = 116_444_736_000_000_000;
        let ticks = (((ft_high as u64) << 32) | (ft_low as u64)) as i64;
        ticks.saturating_sub(EPOCH_DIFF_100NS).saturating_mul(100)
    }

    fn info_observation(info: &BY_HANDLE_FILE_INFORMATION) -> FileObservation {
        let size = ((info.nFileSizeHigh as u64) << 32) | (info.nFileSizeLow as u64);
        let is_dir = (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
        let mode = if is_dir { 0o040755 } else { 0o100644 };
        FileObservation {
            identity: info_identity(info),
            size,
            mode,
            mtime_ns: filetime_to_unix_ns(
                info.ftLastWriteTime.dwLowDateTime,
                info.ftLastWriteTime.dwHighDateTime,
            ),
            ctime_ns: filetime_to_unix_ns(
                info.ftCreationTime.dwLowDateTime,
                info.ftCreationTime.dwHighDateTime,
            ),
        }
    }

    fn open_single_child(
        parent: HANDLE,
        component: &str,
        expect_dir: bool,
        expected_volume: Option<u32>,
    ) -> Result<(OwnedHandle, BY_HANDLE_FILE_INFORMATION), SafeRootError> {
        if component.is_empty()
            || component == "."
            || component == ".."
            || component.contains(['\\', '/', ':', '\0'])
            || is_windows_reserved_name(component)
        {
            return Err(SafeRootError::new("invalid_relative_path"));
        }
        let mut wide: Vec<u16> = component.encode_utf16().collect();
        let byte_len = (wide.len() * 2) as u16;
        let mut uname = UNICODE_STRING {
            Length: byte_len,
            MaximumLength: byte_len,
            Buffer: wide.as_mut_ptr(),
        };
        let mut oa = ObjectAttributes {
            length: std::mem::size_of::<ObjectAttributes>() as u32,
            root_directory: parent,
            object_name: &mut uname,
            attributes: OBJ_CASE_INSENSITIVE,
            security_descriptor: std::ptr::null_mut(),
            security_quality_of_service: std::ptr::null_mut(),
        };
        let mut iosb = IoStatusBlock {
            status: 0,
            information: 0,
        };
        let mut raw_handle: HANDLE = std::ptr::null_mut();
        let desired_access = if expect_dir {
            FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE
        } else {
            FILE_GENERIC_READ | FILE_READ_ATTRIBUTES | SYNCHRONIZE
        };
        let create_options = FILE_OPEN_REPARSE_POINT
            | FILE_SYNCHRONOUS_IO_NONALERT
            | if expect_dir {
                FILE_DIRECTORY_FILE
            } else {
                FILE_NON_DIRECTORY_FILE
            };
        let status = unsafe {
            NtCreateFile(
                &mut raw_handle,
                desired_access,
                &mut oa,
                &mut iosb,
                std::ptr::null_mut(),
                0,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                FILE_OPEN,
                create_options,
                std::ptr::null_mut(),
                0,
            )
        };
        if status < 0 {
            return Err(map_ntstatus(status));
        }
        let owned = unsafe { OwnedHandle::from_raw_handle(raw_handle as RawHandle) };
        let info = handle_info(owned.as_raw_handle() as HANDLE)?;
        if (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 {
            return Err(SafeRootError::new("symlink_rejected"));
        }
        if let Some(vol) = expected_volume {
            if info.dwVolumeSerialNumber != vol {
                return Err(SafeRootError::new("path_boundary_rejected"));
            }
        }
        let is_dir = (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
        if expect_dir && !is_dir {
            return Err(SafeRootError::new("not_a_directory"));
        }
        if !expect_dir && is_dir {
            return Err(SafeRootError::new("not_a_regular_file"));
        }
        Ok((owned, info))
    }

    fn open_drive_root(drive: char) -> Result<(OwnedHandle, BY_HANDLE_FILE_INFORMATION), SafeRootError> {
        let drive_str = format!(r"\\?\{}:\", drive);
        let wide: Vec<u16> = std::ffi::OsStr::new(&drive_str)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        let raw = unsafe {
            CreateFileW(
                wide.as_ptr(),
                FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES | SYNCHRONIZE,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                std::ptr::null(),
                OPEN_EXISTING,
                FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
                std::ptr::null_mut(),
            )
        };
        if raw == INVALID_HANDLE_VALUE {
            return Err(SafeRootError::new("path_unavailable").with_fault_category("root_unavailable"));
        }
        let owned = unsafe { OwnedHandle::from_raw_handle(raw as RawHandle) };
        let info = handle_info(owned.as_raw_handle() as HANDLE)?;
        Ok((owned, info))
    }

    fn walk_components(
        parent: HANDLE,
        parent_vol: u32,
        components: &[&str],
        directory: bool,
        no_xdev: bool,
    ) -> Result<(OwnedHandle, BY_HANDLE_FILE_INFORMATION), SafeRootError> {
        let mut current: Option<(OwnedHandle, BY_HANDLE_FILE_INFORMATION)> = None;
        for (idx, part) in components.iter().enumerate() {
            let is_last = idx + 1 == components.len();
            let expect_dir = !is_last || directory;
            let cur_handle = current
                .as_ref()
                .map(|(h, _)| h.as_raw_handle() as HANDLE)
                .unwrap_or(parent);
            let vol_check = if no_xdev { Some(parent_vol) } else { None };
            current = Some(open_single_child(cur_handle, part, expect_dir, vol_check)?);
        }
        current.ok_or_else(|| SafeRootError::new("path_unavailable"))
    }

    pub struct SafeDirHandle {
        handle: OwnedHandle,
        info: BY_HANDLE_FILE_INFORMATION,
    }

    impl SafeDirHandle {
        pub fn raw_fd(&self) -> Option<i32> {
            None
        }

        pub fn identity(&self) -> Result<[u64; 2], SafeRootError> {
            Ok(info_identity(&handle_info(self.handle.as_raw_handle() as HANDLE)?))
        }

        pub fn close(self) -> Result<(), SafeRootError> {
            drop(self.handle);
            Ok(())
        }
    }

    pub fn canonicalize_macos_sip_root(absolute_root: &str) -> String {
        absolute_root.to_string()
    }

    pub fn open_location_directory(
        spec: &RootSpec,
        rel_path: &str,
        expected_anchor: Option<&Anchor>,
    ) -> Result<(SafeDirHandle, Anchor), SafeRootError> {
        spec.validate()?;
        validate_relative_path(rel_path)?;
        let (drive, root_parts) = validate_absolute_root_windows(&spec.absolute_root)?;
        let (drive_handle, drive_info) = open_drive_root(drive)?;
        let root_refs: Vec<&str> = root_parts.iter().map(|s| s.as_str()).collect();
        let (root_handle, root_info) = walk_components(
            drive_handle.as_raw_handle() as HANDLE,
            drive_info.dwVolumeSerialNumber,
            &root_refs,
            true,
            false,
        )
        .map_err(|err| {
            if err.code == "path_unavailable" || err.code == "not_a_directory" {
                err.with_fault_category("root_unavailable")
            } else {
                err
            }
        })?;
        let (base_handle, base_info) = if spec.relative_base.is_empty() {
            (root_handle, root_info)
        } else {
            let base_parts: Vec<&str> = spec.relative_base.split('/').collect();
            walk_components(
                root_handle.as_raw_handle() as HANDLE,
                root_info.dwVolumeSerialNumber,
                &base_parts,
                true,
                true,
            )?
        };
        let anchor = Anchor {
            path_digest: sha256_hex(spec.absolute_root.as_bytes()),
            root: info_identity(&root_info),
            base: info_identity(&base_info),
        };
        if let Some(expected) = expected_anchor {
            if &anchor != expected {
                return Err(SafeRootError::new("root_identity_changed"));
            }
        }
        let (target_handle, target_info) = if rel_path.is_empty() {
            (base_handle, base_info)
        } else {
            let parts: Vec<&str> = rel_path.split('/').collect();
            walk_components(
                base_handle.as_raw_handle() as HANDLE,
                base_info.dwVolumeSerialNumber,
                &parts,
                true,
                true,
            )?
        };
        Ok((
            SafeDirHandle {
                handle: target_handle,
                info: target_info,
            },
            anchor,
        ))
    }

    fn read_dir_entries_from_handle(
        dir: &SafeDirHandle,
        deadline: Instant,
    ) -> Result<Vec<(String, FileObservation, &'static str)>, SafeRootError> {
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileInformationByHandleEx, FileFullDirectoryInfo,
        };
        // Enumerate via GetFileInformationByHandleEx(FileFullDirectoryInfo) directly on the
        // pinned directory handle — never re-opening by string path!
        #[repr(C)]
        struct FileFullDirInfo {
            next_entry_offset: u32,
            file_index: u32,
            creation_time: i64,
            last_access_time: i64,
            last_write_time: i64,
            change_time: i64,
            end_of_file: i64,
            allocation_size: i64,
            file_attributes: u32,
            file_name_length: u32,
            ea_size: u32,
            file_name: [u16; 1],
        }

        let mut buf = vec![0u8; 64 * 1024];
        let mut results = Vec::new();
        loop {
            let ok = unsafe {
                GetFileInformationByHandleEx(
                    dir.handle.as_raw_handle() as HANDLE,
                    FileFullDirectoryInfo,
                    buf.as_mut_ptr() as *mut c_void,
                    buf.len() as u32,
                )
            };
            if ok == 0 {
                let err = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
                // ERROR_NO_MORE_FILES (18)
                if err == 18 {
                    break;
                }
                return Err(SafeRootError::new("filesystem_unavailable"));
            }
            let mut offset = 0usize;
            loop {
                if Instant::now() > deadline {
                    return Err(SafeRootError::new("directory_budget_exceeded"));
                }
                let entry = unsafe { &*(buf.as_ptr().add(offset) as *const FileFullDirInfo) };
                let char_len = (entry.file_name_length as usize) / 2;
                let name_slice = unsafe {
                    std::slice::from_raw_parts(entry.file_name.as_ptr(), char_len)
                };
                let name = String::from_utf16(name_slice)
                    .map_err(|_| SafeRootError::new("unsupported_path_encoding"))?;
                if name != "." && name != ".." {
                    if results.len() >= MAX_ENTRIES {
                        return Err(SafeRootError::new("directory_too_large"));
                    }
                    let is_reparse = (entry.file_attributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0;
                    let is_dir = (entry.file_attributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
                    let kind = if is_reparse {
                        "symlink"
                    } else if is_dir {
                        "directory"
                    } else {
                        "file"
                    };
                    let mode = if is_reparse {
                        0o120777
                    } else if is_dir {
                        0o040755
                    } else {
                        0o100644
                    };
                    const EPOCH_DIFF_100NS: i64 = 116_444_736_000_000_000;
                    let mtime_ns = entry
                        .last_write_time
                        .saturating_sub(EPOCH_DIFF_100NS)
                        .saturating_mul(100);
                    let ctime_ns = entry
                        .creation_time
                        .saturating_sub(EPOCH_DIFF_100NS)
                        .saturating_mul(100);
                    let obs = FileObservation {
                        identity: [dir.info.dwVolumeSerialNumber as u64, entry.file_index as u64],
                        size: entry.end_of_file.max(0) as u64,
                        mode,
                        mtime_ns,
                        ctime_ns,
                    };
                    results.push((name, obs, kind));
                }
                if entry.next_entry_offset == 0 {
                    break;
                }
                offset += entry.next_entry_offset as usize;
            }
        }
        Ok(results)
    }

    pub fn scan_directory(
        spec: &RootSpec,
        rel_path: &str,
        expected_anchor: Option<&Anchor>,
        expected_identity: Option<[u64; 2]>,
    ) -> Result<ScanManifest, SafeRootError> {
        let (dir, _) = open_location_directory(spec, rel_path, expected_anchor)?;
        let before = handle_info(dir.handle.as_raw_handle() as HANDLE)?;
        let identity = info_identity(&before);
        if let Some(exp) = expected_identity {
            if identity != exp {
                return Err(SafeRootError::new("directory_identity_changed"));
            }
        }
        let deadline = Instant::now() + DIR_BUDGET;
        let raw_entries = read_dir_entries_from_handle(&dir, deadline)?;
        let mut entries = Vec::with_capacity(raw_entries.len());
        for (name, obs, kind) in raw_entries {
            validate_relative_path(&name)?;
            entries.push(ScanEntry {
                name,
                kind: kind.to_string(),
                identity: obs.identity,
                mode: obs.mode,
                size: obs.size,
                mtime_ns: obs.mtime_ns,
                ctime_ns: obs.ctime_ns,
            });
        }
        let after = handle_info(dir.handle.as_raw_handle() as HANDLE)?;
        let before_obs = info_observation(&before);
        let after_obs = info_observation(&after);
        if (before_obs.mtime_ns, before_obs.ctime_ns) != (after_obs.mtime_ns, after_obs.ctime_ns) {
            return Err(SafeRootError::new("directory_changed"));
        }
        entries.sort_by(|a, b| a.name.cmp(&b.name));
        let digest = scan_manifest_digest(identity, &entries);
        Ok(ScanManifest {
            identity,
            digest,
            entries,
        })
    }

    pub fn browse_directory(
        spec: &RootSpec,
        rel_path: &str,
        expected_anchor: Option<&Anchor>,
        limit: usize,
        after: Option<&str>,
        snapshot: Option<&str>,
    ) -> Result<BrowsePage, SafeRootError> {
        let (dir, _) = open_location_directory(spec, rel_path, expected_anchor)?;
        let identity = dir.identity()?;
        let deadline = Instant::now() + DIR_BUDGET;
        let raw_entries = read_dir_entries_from_handle(&dir, deadline)?;
        let mut dir_names = Vec::new();
        let mut raw = Vec::with_capacity(raw_entries.len());
        for (name, obs, kind) in raw_entries {
            raw.push((name.clone(), obs.identity[1], obs.mode, obs.mtime_ns));
            if kind == "directory" {
                dir_names.push(name);
            }
        }
        raw.sort_by(|a, b| a.cmp(b));
        let digest = browse_snapshot_digest(identity, &raw);
        if let Some(expected_snap) = snapshot {
            if expected_snap != digest {
                return Err(SafeRootError::new("directory_changed"));
            }
        }
        dir_names.sort();
        let filtered: Vec<String> = dir_names
            .into_iter()
            .filter(|n| match after {
                Some(cursor) => n.as_str() > cursor,
                None => true,
            })
            .collect();
        let has_more = filtered.len() > limit;
        let names = filtered.into_iter().take(limit).collect();
        Ok(BrowsePage {
            names,
            has_more,
            snapshot: digest,
        })
    }

    pub fn probe_directory(
        spec: &RootSpec,
        sample_file: Option<&str>,
        expected_anchor: Option<&Anchor>,
    ) -> ProbeReport {
        let mut capabilities = ProbeCapabilities::initial();
        let mut captured_anchor = None;
        let res: Result<(), SafeRootError> = (|| {
            let (dir, anchor) = open_location_directory(spec, "", expected_anchor)?;
            captured_anchor = Some(anchor.clone());
            browse_directory(spec, "", Some(&anchor), 1, None, None)?;
            capabilities.list = "verified".to_string();
            if let Some(sample) = sample_file {
                let sample = validate_relative_path(sample)?;
                if sample.is_empty() {
                    return Err(SafeRootError::new("sample_file_required"));
                }
                let parts: Vec<&str> = sample.split('/').collect();
                let (file_handle, _) = walk_components(
                    dir.handle.as_raw_handle() as HANDLE,
                    dir.info.dwVolumeSerialNumber,
                    &parts,
                    false,
                    true,
                )?;
                let mut file = File::from(file_handle);
                let mut buf = [0u8; 16];
                let _ = file
                    .read(&mut buf)
                    .map_err(|_| SafeRootError::new("filesystem_unavailable"))?;
                capabilities.read = "verified".to_string();
                let mut range_buf = [0u8; 16];
                let _ = file
                    .seek_read(&mut range_buf, 1)
                    .map_err(|_| SafeRootError::new("filesystem_unavailable"))?;
                capabilities.range = "verified".to_string();
            }
            Ok(())
        })();
        match res {
            Ok(()) => ProbeReport {
                ok: true,
                code: "ok".to_string(),
                capabilities,
                anchor: captured_anchor,
                host_id: host_identity(),
            },
            Err(err) => ProbeReport {
                ok: false,
                code: err.code.to_string(),
                capabilities,
                anchor: captured_anchor,
                host_id: None,
            },
        }
    }

    pub struct PinnedContentFile {
        spec: RootSpec,
        source_path: String,
        rel_path: String,
        expected_anchor: Anchor,
        parent: SafeDirHandle,
        file: Option<File>,
        fingerprint: FileObservation,
        observation: ContentObservation,
    }

    impl PinnedContentFile {
        pub fn open(
            spec: &RootSpec,
            source_path: &str,
            rel_path: &str,
            expected_anchor: &Anchor,
            expected_source_identity: Option<[u64; 2]>,
        ) -> Result<Self, SafeRootError> {
            let rel_path = validate_relative_path(rel_path)?;
            if rel_path.is_empty() {
                return Err(SafeRootError::new("invalid_relative_path"));
            }
            let (parent, _) = open_location_directory(spec, source_path, Some(expected_anchor))?;
            let source_identity = parent.identity()?;
            if let Some(exp_src) = expected_source_identity {
                if source_identity != exp_src {
                    return Err(SafeRootError::new("directory_identity_changed"));
                }
            }
            let parts: Vec<&str> = rel_path.split('/').collect();
            let (file_handle, before) = walk_components(
                parent.handle.as_raw_handle() as HANDLE,
                parent.info.dwVolumeSerialNumber,
                &parts,
                false,
                true,
            )?;
            let fingerprint = info_observation(&before);
            let observation = ContentObservation {
                identity: fingerprint.identity,
                size: fingerprint.size,
                mode: fingerprint.mode,
                mtime_ns: fingerprint.mtime_ns,
                ctime_ns: fingerprint.ctime_ns,
                source_identity,
            };
            Ok(Self {
                spec: spec.clone(),
                source_path: source_path.to_string(),
                rel_path: rel_path.to_string(),
                expected_anchor: expected_anchor.clone(),
                parent,
                file: Some(File::from(file_handle)),
                fingerprint,
                observation,
            })
        }

        pub fn observation(&self) -> &ContentObservation {
            &self.observation
        }

        pub fn file_mut(&mut self) -> Result<&mut File, SafeRootError> {
            self.file
                .as_mut()
                .ok_or_else(|| SafeRootError::new("filesystem_unavailable"))
        }

        pub fn raw_fd(&self) -> Option<i32> {
            None
        }

        pub fn close_only(mut self) -> Result<(), SafeRootError> {
            let _ = self.file.take();
            self.parent.close()
        }

        pub fn verify_and_close(mut self) -> Result<(), SafeRootError> {
            let file = self
                .file
                .take()
                .ok_or_else(|| SafeRootError::new("filesystem_unavailable"))?;
            let after = handle_info(file.as_raw_handle() as HANDLE)?;
            if info_observation(&after) != self.fingerprint {
                drop(file);
                return Err(SafeRootError::new("source_changed"));
            }
            let parts: Vec<&str> = self.rel_path.split('/').collect();
            let (current, current_info) = walk_components(
                self.parent.handle.as_raw_handle() as HANDLE,
                self.parent.info.dwVolumeSerialNumber,
                &parts,
                false,
                true,
            )?;
            drop(current);
            if info_observation(&current_info) != self.fingerprint {
                drop(file);
                return Err(SafeRootError::new("source_changed"));
            }
            let (again, _) = open_location_directory(
                &self.spec,
                &self.source_path,
                Some(&self.expected_anchor),
            )?;
            if again.identity()? != self.parent.identity()? {
                drop(file);
                return Err(SafeRootError::new("source_changed"));
            }
            drop(file);
            Ok(())
        }
    }
}

pub use imp::{
    browse_directory, canonicalize_macos_sip_root, open_location_directory, probe_directory,
    scan_directory, PinnedContentFile, SafeDirHandle,
};

pub fn capture_anchor(spec: &RootSpec) -> Result<Anchor, SafeRootError> {
    let (_dir, anchor) = open_location_directory(spec, "", None)?;
    Ok(anchor)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn sha256_matches_fips_vectors() {
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn windows_root_validation_rejects_device_paths_ads_traversal_and_reserved() {
        assert!(validate_absolute_root_windows(r"C:\Users\Alice\图片集").is_ok());
        assert!(validate_absolute_root_windows("D:/datasets/batch_01").is_ok());

        for bad in [
            r"C:\",
            "C:/",
            r"\\.\C:\data",
            r"\\?\C:\data",
            r"\??\C:\data",
            r"\\server\share\data",
            r"C:\data:secret_stream",
            r"C:\data\..\escape",
            r"C:\data\.\same",
            r"C:\data\CON",
            r"C:\data\nul.txt",
            "relative/path",
            "/unix/path",
        ] {
            assert!(
                validate_absolute_root_windows(bad).is_err(),
                "expected invalid Windows root: {bad}"
            );
        }
        assert!(validate_relative_path_for_os("sub/photo.jpg:zone", true).is_err());
        assert!(validate_relative_path_for_os("sub/COM1.png", true).is_err());
        assert!(validate_relative_path_for_os("sub/照片_01.jpg", true).is_ok());
    }

    #[test]
    fn safe_root_chinese_long_paths_symlink_escape_and_midpath_swap() {
        let base = std::env::temp_dir().join(format!(
            "yoao-safe-root-中文目录-{}",
            uuid::Uuid::new_v4()
        ));
        let root = base.join("数据集根目录");
        let deep = root
            .join("批次_一")
            .join("子目录_超长名称_测试中文路径_0123456789")
            .join("相机_前视");
        fs::create_dir_all(&deep).unwrap();
        let file_path = deep.join("样本_图像_001.bin");
        fs::write(&file_path, b"0123456789abcdef-chinese-path").unwrap();

        let outside = base.join("outside.txt");
        fs::write(&outside, b"secret").unwrap();

        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, deep.join("escape_file.bin")).unwrap();
            std::os::unix::fs::symlink(&base, root.join("escape_dir")).unwrap();
        }

        let spec = RootSpec::new("local_cn", root.to_string_lossy(), "", 1).unwrap();
        let anchor = capture_anchor(&spec).unwrap();
        let probe = probe_directory(
            &spec,
            Some("批次_一/子目录_超长名称_测试中文路径_0123456789/相机_前视/样本_图像_001.bin"),
            Some(&anchor),
        );
        assert!(probe.ok, "probe failed: {:?}", probe);
        assert_eq!(probe.capabilities.list, "verified");
        assert_eq!(probe.capabilities.read, "verified");
        assert_eq!(probe.capabilities.range, "verified");

        let manifest = scan_directory(
            &spec,
            "批次_一/子目录_超长名称_测试中文路径_0123456789/相机_前视",
            Some(&anchor),
            None,
        )
        .unwrap();
        let mut names: Vec<_> = manifest.entries.iter().map(|e| (&e.name, &e.kind)).collect();
        names.sort();
        assert!(names
            .iter()
            .any(|(n, k)| n.as_str() == "样本_图像_001.bin" && k.as_str() == "file"));
        #[cfg(unix)]
        assert!(names
            .iter()
            .any(|(n, k)| n.as_str() == "escape_file.bin" && k.as_str() == "symlink"));

        // Reject symlink escape on file, dangling symlink, mid-path dir, and symlink named `var` inside root
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(base.join("does_not_exist"), deep.join("dangling.bin"))
                .unwrap();
            std::os::unix::fs::symlink(&base, root.join("var")).unwrap();

            let err = PinnedContentFile::open(
                &spec,
                "批次_一/子目录_超长名称_测试中文路径_0123456789/相机_前视",
                "escape_file.bin",
                &anchor,
                None,
            )
            .err()
            .unwrap();
            assert_eq!(err.code, "symlink_rejected");

            let dangling_err = PinnedContentFile::open(
                &spec,
                "批次_一/子目录_超长名称_测试中文路径_0123456789/相机_前视",
                "dangling.bin",
                &anchor,
                None,
            )
            .err()
            .unwrap();
            assert_eq!(dangling_err.code, "symlink_rejected");

            let err = open_location_directory(&spec, "escape_dir", Some(&anchor))
                .err()
                .unwrap();
            assert_eq!(err.code, "symlink_rejected");

            let inner_var_err = open_location_directory(&spec, "var", Some(&anchor))
                .err()
                .unwrap();
            assert_eq!(inner_var_err.code, "symlink_rejected");
        }

        // Mid-path directory replacement during read is caught by verify_and_close!
        let swap_parent = root.join("swap_dir");
        fs::create_dir_all(&swap_parent).unwrap();
        let target = swap_parent.join("frame.jpg");
        fs::write(&target, b"original-bytes").unwrap();

        let mut pinned = PinnedContentFile::open(&spec, "swap_dir", "frame.jpg", &anchor, None)
            .unwrap();
        let mut content = Vec::new();
        pinned.file_mut().unwrap().read_to_end(&mut content).unwrap();
        assert_eq!(content, b"original-bytes");

        #[cfg(unix)]
        {
            let moved = root.join("swap_dir_old");
            fs::rename(&swap_parent, &moved).unwrap();
            fs::create_dir_all(&swap_parent).unwrap();
            fs::write(swap_parent.join("frame.jpg"), b"original-bytes").unwrap();

            let verify_err = pinned.verify_and_close().unwrap_err();
            assert_eq!(verify_err.code, "source_changed");
        }
        #[cfg(windows)]
        {
            let moved = root.join("swap_dir_old");
            assert!(fs::rename(&swap_parent, &moved).is_err());
            pinned.verify_and_close().unwrap();
        }

        // Root replacement is caught by anchor mismatch
        let moved_root = base.join("数据集根目录_old");
        fs::rename(&root, &moved_root).unwrap();
        fs::create_dir_all(&root).unwrap();
        let anchor_err = open_location_directory(&spec, "", Some(&anchor))
            .err()
            .unwrap();
        assert_eq!(anchor_err.code, "root_identity_changed");

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn component_walk_matches_macos_symlink_and_traversal_guards() {
        use std::os::unix::io::AsRawFd;

        let base = std::env::temp_dir().join(format!(
            "yoao-comp-walk-{}",
            uuid::Uuid::new_v4()
        ));
        let root = base.join("root");
        let mid = root.join("mid");
        fs::create_dir_all(&mid).unwrap();
        fs::write(mid.join("ok.bin"), b"hello").unwrap();
        let outside = base.join("outside.bin");
        fs::write(&outside, b"nope").unwrap();
        std::os::unix::fs::symlink(&outside, mid.join("link.bin")).unwrap();
        std::os::unix::fs::symlink(&base, root.join("link_dir")).unwrap();

        let root_file = File::open(&root).unwrap();
        let ok_fd = imp::open_beneath_component_walk(root_file.as_raw_fd(), "mid/ok.bin", false, true)
            .unwrap();
        let mut f = File::from(ok_fd);
        let mut buf = Vec::new();
        f.read_to_end(&mut buf).unwrap();
        assert_eq!(buf, b"hello");

        let link_err =
            imp::open_beneath_component_walk(root_file.as_raw_fd(), "mid/link.bin", false, true)
                .unwrap_err();
        assert_eq!(link_err.code, "symlink_rejected");

        let dir_link_err =
            imp::open_beneath_component_walk(root_file.as_raw_fd(), "link_dir/outside.bin", false, true)
                .unwrap_err();
        assert_eq!(dir_link_err.code, "symlink_rejected");

        let trav_err =
            imp::open_beneath_component_walk(root_file.as_raw_fd(), "mid/../ok.bin", false, true)
                .unwrap_err();
        assert_eq!(trav_err.code, "invalid_relative_path");

        let _ = fs::remove_dir_all(&base);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_sip_canonicalization_preserves_invalid_root_rejection() {
        assert_eq!(canonicalize_macos_sip_root("/tmp"), "/private/tmp");
        assert_eq!(canonicalize_macos_sip_root("/var"), "/private/var");
        assert_eq!(canonicalize_macos_sip_root("/etc"), "/private/etc");
        assert_eq!(
            canonicalize_macos_sip_root("/tmp/example"),
            "/private/tmp/example"
        );

        for invalid in [
            "/tmp/",
            "/var/",
            "/etc/",
            "///tmp/foo",
            "//var/foo",
            "/tmp/foo/",
            "/tmp/../etc",
        ] {
            let normalized = canonicalize_macos_sip_root(invalid);
            assert_eq!(normalized, invalid);
            let spec = RootSpec {
                root_handle: "h".into(),
                absolute_root: normalized,
                relative_base: String::new(),
                binding_revision: 1,
            };
            assert_eq!(spec.validate().unwrap_err().code, "invalid_root_spec");
        }
    }
}
