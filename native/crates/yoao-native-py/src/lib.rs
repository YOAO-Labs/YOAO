use std::collections::BTreeMap;
use std::io::Read;
use std::path::PathBuf;

use pyo3::create_exception;
use pyo3::exceptions::{PyBlockingIOError, PyOSError, PyPermissionError, PyValueError};
use pyo3::prelude::*;
use pyo3::types::{PyBytes, PyDict, PyList};

use yoao_os::env::{
    build_minimal_role_env as os_build_minimal_role_env, find_tool as os_find_tool,
    is_unix_root as os_is_unix_root,
};
use yoao_os::fs::{
    atomic_create_private as os_atomic_create_private, atomic_write_bytes as os_atomic_write_bytes,
    check_private_path as os_check_private_path, ensure_private_dir as os_ensure_private_dir,
    fsync_path as os_fsync_path,
};
use yoao_os::lock::{FileLock, LockMode, LockOptions};
use yoao_os::process::{
    find_launch_descendants as os_find_launch_descendants, host_boot_id as os_host_boot_id,
    inspect_process as os_inspect_process, list_processes as os_list_processes,
    process_cmdline as os_process_cmdline, process_env_var as os_process_env_var,
    terminate_process_tree as os_terminate_process_tree,
    verify_owned_process as os_verify_owned_process, IdentityCheck,
};
use yoao_os::safe_root::{
    browse_directory as os_safe_browse_directory, capture_anchor as os_safe_capture_anchor,
    host_identity as os_safe_host_identity, open_location_directory as os_safe_open_directory,
    probe_directory as os_safe_probe_directory, scan_directory as os_safe_scan_directory,
    validate_absolute_root as os_validate_absolute_root,
    validate_absolute_root_posix as os_validate_absolute_root_posix,
    validate_absolute_root_windows as os_validate_absolute_root_windows, Anchor, PinnedContentFile,
    RootSpec, SafeDirHandle, SafeRootError as OsSafeRootError,
};
use yoao_os::OsError;

create_exception!(yoao_native, SafeRootError, PyValueError);

fn map_safe_root_err(err: OsSafeRootError) -> PyErr {
    SafeRootError::new_err((err.code.to_string(), err.fault_category.map(str::to_string)))
}

fn anchor_to_py<'py>(py: Python<'py>, anchor: &Anchor) -> PyResult<Bound<'py, PyDict>> {
    let d = PyDict::new(py);
    d.set_item("path_digest", &anchor.path_digest)?;
    d.set_item("root", vec![anchor.root[0], anchor.root[1]])?;
    d.set_item("base", vec![anchor.base[0], anchor.base[1]])?;
    Ok(d)
}

fn py_to_u64_pair(obj: &Bound<'_, PyAny>) -> PyResult<[u64; 2]> {
    let pair: Vec<u64> = obj.extract()?;
    if pair.len() != 2 {
        return Err(SafeRootError::new_err((
            "invalid_root_spec",
            Option::<String>::None,
        )));
    }
    Ok([pair[0], pair[1]])
}

fn py_to_anchor(obj: &Bound<'_, PyAny>) -> PyResult<Anchor> {
    let d = obj
        .downcast::<PyDict>()
        .map_err(|_| SafeRootError::new_err(("root_identity_changed", Option::<String>::None)))?;
    let path_digest: String = d
        .get_item("path_digest")?
        .ok_or_else(|| SafeRootError::new_err(("root_identity_changed", Option::<String>::None)))?
        .extract()?;
    let root_obj = d
        .get_item("root")?
        .ok_or_else(|| SafeRootError::new_err(("root_identity_changed", Option::<String>::None)))?;
    let base_obj = d
        .get_item("base")?
        .ok_or_else(|| SafeRootError::new_err(("root_identity_changed", Option::<String>::None)))?;
    Ok(Anchor {
        path_digest,
        root: py_to_u64_pair(&root_obj)?,
        base: py_to_u64_pair(&base_obj)?,
    })
}

fn map_os_err(err: OsError) -> PyErr {
    match err {
        OsError::LockBusy(p) => PyBlockingIOError::new_err(format!("lock busy: {}", p.display())),
        OsError::PermissionViolation { path, detail } => {
            PyPermissionError::new_err(format!("{}: {}", path.display(), detail))
        }
        OsError::InvalidPath { path, detail } => {
            PyValueError::new_err(format!("{}: {}", path.display(), detail))
        }
        OsError::IdentityUnverifiable(msg) => PyOSError::new_err(msg),
        OsError::Io(io_err) => PyOSError::new_err(io_err.to_string()),
    }
}

#[pyclass(name = "FileLock")]
struct PyFileLock {
    inner: Option<FileLock>,
    path: String,
}

#[pymethods]
impl PyFileLock {
    #[getter]
    fn path(&self) -> &str {
        &self.path
    }

    fn fileno(&self) -> PyResult<Option<i32>> {
        Ok(self.inner.as_ref().and_then(|l| l.raw_fd()))
    }

    #[cfg(windows)]
    fn win_handle(&self) -> Option<usize> {
        self.inner.as_ref().and_then(FileLock::raw_handle)
    }

    fn unlock(&mut self) -> PyResult<()> {
        if let Some(lock) = self.inner.take() {
            lock.unlock().map_err(map_os_err)?;
        }
        Ok(())
    }

    fn close(&mut self) -> PyResult<()> {
        self.unlock()
    }

    fn __enter__(slf: PyRef<'_, Self>) -> PyRef<'_, Self> {
        slf
    }

    fn __exit__(
        &mut self,
        _exc_type: Option<&Bound<'_, PyAny>>,
        _exc_val: Option<&Bound<'_, PyAny>>,
        _exc_tb: Option<&Bound<'_, PyAny>>,
    ) -> PyResult<bool> {
        self.unlock()?;
        Ok(false)
    }
}

fn acquire_lock(
    py: Python<'_>,
    path: String,
    mode: LockMode,
    blocking: bool,
    inheritable: bool,
) -> PyResult<PyFileLock> {
    let opts = LockOptions {
        blocking,
        inheritable,
    };
    // A Python thread holding this lock must be able to run unlock().
    let lock = py
        .allow_threads(|| FileLock::acquire(std::path::Path::new(&path), mode, opts))
        .map_err(map_os_err)?;
    Ok(PyFileLock {
        inner: Some(lock),
        path,
    })
}

#[pyfunction]
#[pyo3(signature = (path, blocking = true, inheritable = false))]
fn lock_exclusive(
    py: Python<'_>,
    path: String,
    blocking: bool,
    inheritable: bool,
) -> PyResult<PyFileLock> {
    acquire_lock(py, path, LockMode::Exclusive, blocking, inheritable)
}

#[pyfunction]
#[pyo3(signature = (path, inheritable = false))]
fn try_lock_exclusive(py: Python<'_>, path: String, inheritable: bool) -> PyResult<PyFileLock> {
    lock_exclusive(py, path, false, inheritable)
}

#[pyfunction]
#[pyo3(signature = (path, blocking = true, inheritable = false))]
fn lock_shared(
    py: Python<'_>,
    path: String,
    blocking: bool,
    inheritable: bool,
) -> PyResult<PyFileLock> {
    acquire_lock(py, path, LockMode::Shared, blocking, inheritable)
}

#[pyfunction]
fn atomic_create_private(path: String, data: &[u8]) -> PyResult<()> {
    os_atomic_create_private(&PathBuf::from(path), data).map_err(|err| match err {
        OsError::Io(io) => io.into(),
        other => map_os_err(other),
    })
}

#[pyfunction]
#[pyo3(signature = (path, data, private = true))]
fn atomic_write_bytes(path: String, data: &[u8], private: bool) -> PyResult<()> {
    os_atomic_write_bytes(&PathBuf::from(&path), data, private).map_err(map_os_err)
}

#[pyfunction]
#[pyo3(signature = (path, text, private = true))]
fn atomic_write_text(path: String, text: &str, private: bool) -> PyResult<()> {
    os_atomic_write_bytes(&PathBuf::from(&path), text.as_bytes(), private).map_err(map_os_err)
}

#[pyfunction]
fn fsync_path(path: String) -> PyResult<()> {
    os_fsync_path(&PathBuf::from(&path)).map_err(map_os_err)
}

#[pyfunction]
fn ensure_private_dir(path: String) -> PyResult<()> {
    os_ensure_private_dir(&PathBuf::from(&path)).map_err(map_os_err)
}

#[pyfunction]
#[pyo3(signature = (path, expect_dir = false))]
fn check_private_path(path: String, expect_dir: bool) -> PyResult<()> {
    os_check_private_path(&PathBuf::from(&path), expect_dir).map_err(map_os_err)
}

#[cfg(windows)]
#[pyfunction]
fn create_windows_runtime_dir(path: PathBuf) -> PyResult<()> {
    yoao_os::windows_role::create_runtime_dir(&path)?;
    Ok(())
}

#[cfg(windows)]
#[pyfunction]
fn create_windows_role_dir(path: PathBuf, role: [u32; 4]) -> PyResult<()> {
    if let Err(error) = yoao_os::windows_role::create_role_dir(&path, role) {
        if error.kind() != std::io::ErrorKind::AlreadyExists {
            return Err(error.into());
        }
        yoao_os::fs::check_role_dir(&path, role).map_err(map_os_err)?;
    }
    Ok(())
}

#[cfg(windows)]
#[pyfunction]
fn windows_task_pipe() -> PyResult<(usize, usize)> {
    use std::os::windows::io::IntoRawHandle;
    let (parent, child) = yoao_os::windows_role::task_pipe()?;
    Ok((
        parent.into_raw_handle() as usize,
        child.into_raw_handle() as usize,
    ))
}

#[cfg(windows)]
#[pyfunction]
fn run_windows_role(
    python: PathBuf,
    command_line: String,
    cwd: PathBuf,
    role: [u32; 4],
    inputs: Vec<(PathBuf, PathBuf)>,
) -> PyResult<u32> {
    let _leases = inputs
        .iter()
        .map(|(source, target)| yoao_os::fs::stage_role_input(source, target, role))
        .collect::<Result<Vec<_>, _>>()
        .map_err(map_os_err)?;
    Ok(yoao_os::windows_role::run(
        &python,
        &command_line,
        &cwd,
        role,
    )?)
}

#[cfg(windows)]
#[pyfunction]
#[pyo3(signature = (executable, command_line, cwd, read_only_dirs, read_write_dirs, runtime_dirs, env, timeout_ms = 60_000, memory_limit_bytes = 1_073_741_824))]
#[allow(clippy::too_many_arguments)]
fn run_windows_appcontainer(
    py: Python<'_>,
    executable: PathBuf,
    command_line: String,
    cwd: PathBuf,
    read_only_dirs: Vec<PathBuf>,
    read_write_dirs: Vec<PathBuf>,
    runtime_dirs: Vec<PathBuf>,
    env: BTreeMap<String, String>,
    timeout_ms: u32,
    memory_limit_bytes: usize,
) -> PyResult<(u32, bool)> {
    let spec = yoao_os::windows_appcontainer::AppContainerSpec {
        executable,
        command_line,
        cwd,
        read_only_dirs,
        read_write_dirs,
        runtime_dirs,
        env,
        timeout_ms,
        memory_limit_bytes,
    };
    let outcome = py
        .allow_threads(|| yoao_os::windows_appcontainer::run_inherited_stdio(&spec))?;
    Ok((outcome.exit_code, outcome.timed_out))
}

#[cfg(windows)]
#[pyfunction]
fn probe_windows_appcontainer(
    py: Python<'_>,
    python_exe: PathBuf,
    runtime_dirs: Vec<PathBuf>,
) -> (bool, String) {
    py.allow_threads(|| {
        yoao_os::windows_appcontainer::probe_windows_appcontainer(&python_exe, &runtime_dirs)
    })
}

#[cfg(windows)]
#[pyfunction]
fn publish_staged(source: String, destination: String, seal_blob: bool) -> PyResult<()> {
    yoao_os::fs::publish_staged(
        std::path::Path::new(&source),
        std::path::Path::new(&destination),
        seal_blob,
    )
    .map_err(map_os_err)
}

#[cfg(windows)]
#[pyfunction]
fn open_regular_handle(path: PathBuf, write: bool) -> PyResult<usize> {
    use std::os::windows::io::IntoRawHandle;
    let file = yoao_os::fs::open_regular_file(&path, write).map_err(map_os_err)?;
    Ok(file.into_raw_handle() as usize)
}

#[cfg(windows)]
#[pyfunction]
fn read_private_bytes<'py>(
    py: Python<'py>,
    path: String,
    limit: u64,
) -> PyResult<Bound<'py, PyBytes>> {
    let file =
        yoao_os::fs::open_private_file(std::path::Path::new(&path)).map_err(|err| match err {
            OsError::Io(e) => PyErr::from(e),
            other => map_os_err(other),
        })?;
    let mut bytes = Vec::new();
    file.take(limit).read_to_end(&mut bytes)?;
    Ok(PyBytes::new(py, &bytes))
}

#[pyfunction]
fn is_unix_root() -> bool {
    os_is_unix_root()
}

#[pyfunction]
#[pyo3(signature = (base_env, role_env = None, allow_keys = None))]
fn build_minimal_role_env(
    base_env: BTreeMap<String, String>,
    role_env: Option<BTreeMap<String, String>>,
    allow_keys: Option<Vec<String>>,
) -> BTreeMap<String, String> {
    os_build_minimal_role_env(
        &base_env,
        &role_env.unwrap_or_default(),
        &allow_keys.unwrap_or_default(),
    )
}

#[pyfunction]
#[pyo3(signature = (name, search_dirs = None, path_env = None))]
fn find_tool(
    name: String,
    search_dirs: Option<Vec<String>>,
    path_env: Option<String>,
) -> Option<String> {
    let dirs: Vec<PathBuf> = search_dirs
        .unwrap_or_default()
        .into_iter()
        .map(PathBuf::from)
        .collect();
    let path_os = path_env.as_ref().map(std::ffi::OsStr::new);
    os_find_tool(&name, &dirs, path_os).map(|p| p.to_string_lossy().into_owned())
}

#[pyfunction]
fn host_boot_id() -> Option<String> {
    os_host_boot_id()
}

#[pyfunction]
fn process_identity<'py>(py: Python<'py>, pid: u32) -> PyResult<Bound<'py, PyDict>> {
    let info = os_inspect_process(pid);
    let d = PyDict::new(py);
    d.set_item("pid", info.pid)?;
    d.set_item("pgid", info.pgid)?;
    d.set_item("start_ticks", info.start_ticks)?;
    d.set_item("exe_path", info.exe_path)?;
    d.set_item("launch_id", info.launch_id)?;
    d.set_item("alive", info.alive)?;
    Ok(d)
}

#[pyfunction]
#[pyo3(signature = (pid, expected_start_ticks = None, expected_launch_id = None, expected_exe = None))]
fn verify_owned_process(
    pid: u32,
    expected_start_ticks: Option<String>,
    expected_launch_id: Option<String>,
    expected_exe: Option<String>,
) -> String {
    match os_verify_owned_process(
        pid,
        expected_start_ticks.as_deref(),
        expected_launch_id.as_deref(),
        expected_exe.as_deref(),
    ) {
        IdentityCheck::AliveOwned => "alive_owned".to_string(),
        IdentityCheck::NotRunning => "not_running".to_string(),
        IdentityCheck::PidReused => "pid_reused".to_string(),
        IdentityCheck::Unverifiable(reason) => format!("unverifiable:{reason}"),
    }
}

#[pyfunction]
#[pyo3(signature = (launch_id, min_start_ticks = None))]
fn find_launch_descendants(launch_id: String, min_start_ticks: Option<u64>) -> Vec<u32> {
    os_find_launch_descendants(&launch_id, min_start_ticks)
}

#[pyfunction]
fn process_cmdline(pid: u32) -> Vec<String> {
    os_process_cmdline(pid)
}

#[pyfunction]
fn process_env_var(pid: u32, key: String) -> Option<String> {
    os_process_env_var(pid, &key)
}

#[pyfunction]
fn list_processes() -> Vec<(u32, u32, u32)> {
    os_list_processes()
}

#[pyfunction]
#[pyo3(signature = (pid, pgid = None, timeout_ms = 5000))]
fn terminate_process_tree(pid: u32, pgid: Option<u32>, timeout_ms: u64) -> PyResult<bool> {
    os_terminate_process_tree(pid, pgid, timeout_ms).map_err(map_os_err)
}

#[pyclass(name = "SafeDirectoryHandle")]
struct PySafeDirectoryHandle {
    inner: Option<SafeDirHandle>,
    anchor: Anchor,
}

#[pymethods]
impl PySafeDirectoryHandle {
    fn anchor<'py>(&self, py: Python<'py>) -> PyResult<Bound<'py, PyDict>> {
        anchor_to_py(py, &self.anchor)
    }

    fn fileno(&self) -> Option<i32> {
        self.inner.as_ref().and_then(|h| h.raw_fd())
    }

    fn close(&mut self) -> PyResult<()> {
        if let Some(handle) = self.inner.take() {
            handle.close().map_err(map_safe_root_err)?;
        }
        Ok(())
    }
}

#[pyclass(name = "SafeContentFile")]
struct PySafeContentFile {
    inner: Option<PinnedContentFile>,
}

#[pymethods]
impl PySafeContentFile {
    fn observation<'py>(&self, py: Python<'py>) -> PyResult<Bound<'py, PyDict>> {
        let pinned = self.inner.as_ref().ok_or_else(|| {
            SafeRootError::new_err(("filesystem_unavailable", Option::<String>::None))
        })?;
        let obs = pinned.observation();
        let d = PyDict::new(py);
        d.set_item("identity", vec![obs.identity[0], obs.identity[1]])?;
        d.set_item("size", obs.size)?;
        d.set_item("mode", obs.mode)?;
        d.set_item("mtime_ns", obs.mtime_ns)?;
        d.set_item("ctime_ns", obs.ctime_ns)?;
        d.set_item(
            "source_identity",
            vec![obs.source_identity[0], obs.source_identity[1]],
        )?;
        Ok(d)
    }

    fn fileno(&self) -> Option<i32> {
        self.inner.as_ref().and_then(|f| f.raw_fd())
    }

    #[pyo3(signature = (size = -1))]
    fn read<'py>(&mut self, py: Python<'py>, size: isize) -> PyResult<Bound<'py, PyBytes>> {
        let pinned = self.inner.as_mut().ok_or_else(|| {
            SafeRootError::new_err(("filesystem_unavailable", Option::<String>::None))
        })?;
        let file = pinned.file_mut().map_err(map_safe_root_err)?;
        let mut buf = Vec::new();
        if size < 0 {
            file.read_to_end(&mut buf).map_err(|_| {
                SafeRootError::new_err(("filesystem_unavailable", Option::<String>::None))
            })?;
        } else {
            let cap = size as usize;
            buf.resize(cap, 0);
            let n = file.read(&mut buf).map_err(|_| {
                SafeRootError::new_err(("filesystem_unavailable", Option::<String>::None))
            })?;
            buf.truncate(n);
        }
        Ok(PyBytes::new(py, &buf))
    }

    fn verify_and_close(&mut self) -> PyResult<()> {
        if let Some(pinned) = self.inner.take() {
            pinned.verify_and_close().map_err(map_safe_root_err)?;
        }
        Ok(())
    }

    fn close(&mut self) -> PyResult<()> {
        if let Some(pinned) = self.inner.take() {
            pinned.close_only().map_err(map_safe_root_err)?;
        }
        Ok(())
    }
}

#[pyfunction]
#[pyo3(signature = (root, platform_name = None))]
fn safe_root_validate_absolute_root(root: String, platform_name: Option<String>) -> PyResult<()> {
    match platform_name.as_deref() {
        Some("Windows") | Some("windows") | Some("nt") => os_validate_absolute_root_windows(&root)
            .map(|_| ())
            .map_err(map_safe_root_err),
        Some("Linux") | Some("Darwin") | Some("posix") => {
            os_validate_absolute_root_posix(&root).map_err(map_safe_root_err)
        }
        _ => os_validate_absolute_root(&root).map_err(map_safe_root_err),
    }
}

#[pyfunction]
fn safe_root_host_identity() -> Option<String> {
    os_safe_host_identity()
}

#[pyfunction]
#[pyo3(signature = (root_handle, absolute_root, relative_base = "", binding_revision = 1))]
fn safe_root_capture_anchor<'py>(
    py: Python<'py>,
    root_handle: String,
    absolute_root: String,
    relative_base: &str,
    binding_revision: u64,
) -> PyResult<Bound<'py, PyDict>> {
    let spec = RootSpec::new(root_handle, absolute_root, relative_base, binding_revision)
        .map_err(map_safe_root_err)?;
    let anchor = os_safe_capture_anchor(&spec).map_err(map_safe_root_err)?;
    anchor_to_py(py, &anchor)
}

#[pyfunction]
#[pyo3(signature = (root_handle, absolute_root, relative_base = "", binding_revision = 1, path = "", expected_anchor = None))]
fn safe_root_open_directory(
    root_handle: String,
    absolute_root: String,
    relative_base: &str,
    binding_revision: u64,
    path: &str,
    expected_anchor: Option<&Bound<'_, PyAny>>,
) -> PyResult<PySafeDirectoryHandle> {
    let spec = RootSpec::new(root_handle, absolute_root, relative_base, binding_revision)
        .map_err(map_safe_root_err)?;
    let exp = match expected_anchor {
        Some(obj) => Some(py_to_anchor(obj)?),
        None => None,
    };
    let (handle, anchor) =
        os_safe_open_directory(&spec, path, exp.as_ref()).map_err(map_safe_root_err)?;
    Ok(PySafeDirectoryHandle {
        inner: Some(handle),
        anchor,
    })
}

#[pyfunction]
#[pyo3(signature = (root_handle, absolute_root, relative_base = "", binding_revision = 1, path = "", expected_anchor = None, expected_identity = None))]
fn safe_root_scan_directory<'py>(
    py: Python<'py>,
    root_handle: String,
    absolute_root: String,
    relative_base: &str,
    binding_revision: u64,
    path: &str,
    expected_anchor: Option<&Bound<'_, PyAny>>,
    expected_identity: Option<&Bound<'_, PyAny>>,
) -> PyResult<Bound<'py, PyDict>> {
    let spec = RootSpec::new(root_handle, absolute_root, relative_base, binding_revision)
        .map_err(map_safe_root_err)?;
    let exp_anchor = match expected_anchor {
        Some(obj) => Some(py_to_anchor(obj)?),
        None => None,
    };
    let exp_id = match expected_identity {
        Some(obj) => Some(py_to_u64_pair(obj)?),
        None => None,
    };
    let manifest = os_safe_scan_directory(&spec, path, exp_anchor.as_ref(), exp_id)
        .map_err(map_safe_root_err)?;
    let out = PyDict::new(py);
    out.set_item("identity", vec![manifest.identity[0], manifest.identity[1]])?;
    out.set_item("digest", manifest.digest)?;
    let entries = PyList::empty(py);
    for e in manifest.entries {
        let ed = PyDict::new(py);
        ed.set_item("name", e.name)?;
        ed.set_item("kind", e.kind)?;
        ed.set_item("identity", vec![e.identity[0], e.identity[1]])?;
        ed.set_item("mode", e.mode)?;
        ed.set_item("size", e.size)?;
        ed.set_item("mtime_ns", e.mtime_ns)?;
        ed.set_item("ctime_ns", e.ctime_ns)?;
        entries.append(ed)?;
    }
    out.set_item("entries", entries)?;
    Ok(out)
}

#[pyfunction]
#[pyo3(signature = (root_handle, absolute_root, relative_base = "", binding_revision = 1, path = "", expected_anchor = None, limit = 100, after = None, snapshot = None))]
fn safe_root_browse_directory(
    root_handle: String,
    absolute_root: String,
    relative_base: &str,
    binding_revision: u64,
    path: &str,
    expected_anchor: Option<&Bound<'_, PyAny>>,
    limit: usize,
    after: Option<String>,
    snapshot: Option<String>,
) -> PyResult<(Vec<String>, bool, String)> {
    let spec = RootSpec::new(root_handle, absolute_root, relative_base, binding_revision)
        .map_err(map_safe_root_err)?;
    let exp_anchor = match expected_anchor {
        Some(obj) => Some(py_to_anchor(obj)?),
        None => None,
    };
    let page = os_safe_browse_directory(
        &spec,
        path,
        exp_anchor.as_ref(),
        limit,
        after.as_deref(),
        snapshot.as_deref(),
    )
    .map_err(map_safe_root_err)?;
    Ok((page.names, page.has_more, page.snapshot))
}

#[pyfunction]
#[pyo3(signature = (root_handle, absolute_root, relative_base = "", binding_revision = 1, sample_file = None, expected_anchor = None))]
fn safe_root_probe_directory<'py>(
    py: Python<'py>,
    root_handle: String,
    absolute_root: String,
    relative_base: &str,
    binding_revision: u64,
    sample_file: Option<String>,
    expected_anchor: Option<&Bound<'_, PyAny>>,
) -> PyResult<Bound<'py, PyDict>> {
    let spec = RootSpec::new(root_handle, absolute_root, relative_base, binding_revision)
        .map_err(map_safe_root_err)?;
    let exp_anchor = match expected_anchor {
        Some(obj) => Some(py_to_anchor(obj)?),
        None => None,
    };
    let report = os_safe_probe_directory(&spec, sample_file.as_deref(), exp_anchor.as_ref());
    let out = PyDict::new(py);
    out.set_item("ok", report.ok)?;
    out.set_item("code", report.code)?;
    let caps = PyDict::new(py);
    caps.set_item("list", report.capabilities.list)?;
    caps.set_item("read", report.capabilities.read)?;
    caps.set_item("range", report.capabilities.range)?;
    caps.set_item("write", report.capabilities.write)?;
    caps.set_item("delete", report.capabilities.delete)?;
    caps.set_item("presign", report.capabilities.presign)?;
    out.set_item("capabilities", caps)?;
    match &report.anchor {
        Some(a) => out.set_item("anchor", anchor_to_py(py, a)?)?,
        None => out.set_item("anchor", py.None())?,
    }
    if let Some(host_id) = report.host_id {
        out.set_item("host_id", host_id)?;
    }
    Ok(out)
}

#[pyfunction]
#[pyo3(signature = (root_handle, absolute_root, relative_base = "", binding_revision = 1, source_path = "", path = "", expected_anchor = None, expected_source_identity = None))]
fn safe_root_open_content_file(
    root_handle: String,
    absolute_root: String,
    relative_base: &str,
    binding_revision: u64,
    source_path: &str,
    path: &str,
    expected_anchor: Option<&Bound<'_, PyAny>>,
    expected_source_identity: Option<&Bound<'_, PyAny>>,
) -> PyResult<PySafeContentFile> {
    let spec = RootSpec::new(root_handle, absolute_root, relative_base, binding_revision)
        .map_err(map_safe_root_err)?;
    let anchor = match expected_anchor {
        Some(obj) => py_to_anchor(obj)?,
        None => {
            return Err(SafeRootError::new_err((
                "root_identity_changed",
                Option::<String>::None,
            )))
        }
    };
    let exp_src = match expected_source_identity {
        Some(obj) => Some(py_to_u64_pair(obj)?),
        None => None,
    };
    let pinned = PinnedContentFile::open(&spec, source_path, path, &anchor, exp_src)
        .map_err(map_safe_root_err)?;
    Ok(PySafeContentFile {
        inner: Some(pinned),
    })
}

#[pymodule]
fn yoao_native(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add("SafeRootError", m.py().get_type::<SafeRootError>())?;
    m.add_class::<PyFileLock>()?;
    m.add_class::<PySafeDirectoryHandle>()?;
    m.add_class::<PySafeContentFile>()?;
    m.add_function(wrap_pyfunction!(lock_exclusive, m)?)?;
    m.add_function(wrap_pyfunction!(try_lock_exclusive, m)?)?;
    m.add_function(wrap_pyfunction!(lock_shared, m)?)?;
    m.add_function(wrap_pyfunction!(atomic_create_private, m)?)?;
    m.add_function(wrap_pyfunction!(atomic_write_bytes, m)?)?;
    m.add_function(wrap_pyfunction!(atomic_write_text, m)?)?;
    m.add_function(wrap_pyfunction!(fsync_path, m)?)?;
    m.add_function(wrap_pyfunction!(ensure_private_dir, m)?)?;
    m.add_function(wrap_pyfunction!(check_private_path, m)?)?;
    #[cfg(windows)]
    {
        m.add_function(wrap_pyfunction!(open_regular_handle, m)?)?;
        m.add_function(wrap_pyfunction!(read_private_bytes, m)?)?;
        m.add_function(wrap_pyfunction!(create_windows_runtime_dir, m)?)?;
        m.add_function(wrap_pyfunction!(create_windows_role_dir, m)?)?;
        m.add_function(wrap_pyfunction!(run_windows_role, m)?)?;
        m.add_function(wrap_pyfunction!(run_windows_appcontainer, m)?)?;
        m.add_function(wrap_pyfunction!(probe_windows_appcontainer, m)?)?;
        m.add_function(wrap_pyfunction!(windows_task_pipe, m)?)?;
        m.add_function(wrap_pyfunction!(publish_staged, m)?)?;
    }
    m.add_function(wrap_pyfunction!(is_unix_root, m)?)?;
    m.add_function(wrap_pyfunction!(build_minimal_role_env, m)?)?;
    m.add_function(wrap_pyfunction!(find_tool, m)?)?;
    m.add_function(wrap_pyfunction!(host_boot_id, m)?)?;
    m.add_function(wrap_pyfunction!(process_identity, m)?)?;
    m.add_function(wrap_pyfunction!(verify_owned_process, m)?)?;
    m.add_function(wrap_pyfunction!(find_launch_descendants, m)?)?;
    m.add_function(wrap_pyfunction!(process_cmdline, m)?)?;
    m.add_function(wrap_pyfunction!(process_env_var, m)?)?;
    m.add_function(wrap_pyfunction!(list_processes, m)?)?;
    m.add_function(wrap_pyfunction!(terminate_process_tree, m)?)?;
    m.add_function(wrap_pyfunction!(safe_root_validate_absolute_root, m)?)?;
    m.add_function(wrap_pyfunction!(safe_root_host_identity, m)?)?;
    m.add_function(wrap_pyfunction!(safe_root_capture_anchor, m)?)?;
    m.add_function(wrap_pyfunction!(safe_root_open_directory, m)?)?;
    m.add_function(wrap_pyfunction!(safe_root_scan_directory, m)?)?;
    m.add_function(wrap_pyfunction!(safe_root_browse_directory, m)?)?;
    m.add_function(wrap_pyfunction!(safe_root_probe_directory, m)?)?;
    m.add_function(wrap_pyfunction!(safe_root_open_content_file, m)?)?;
    Ok(())
}
