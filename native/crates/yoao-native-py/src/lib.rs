use std::collections::BTreeMap;
use std::path::PathBuf;

use pyo3::exceptions::{PyBlockingIOError, PyOSError, PyPermissionError, PyValueError};
use pyo3::prelude::*;
use pyo3::types::PyDict;

use yoao_os::env::{build_minimal_role_env as os_build_minimal_role_env, find_tool as os_find_tool, is_unix_root as os_is_unix_root};
use yoao_os::fs::{
    atomic_write_bytes as os_atomic_write_bytes, check_private_path as os_check_private_path,
    ensure_private_dir as os_ensure_private_dir, fsync_path as os_fsync_path,
};
use yoao_os::lock::{FileLock, LockMode, LockOptions};
use yoao_os::process::{
    find_launch_descendants as os_find_launch_descendants, host_boot_id as os_host_boot_id,
    inspect_process as os_inspect_process, list_processes as os_list_processes,
    process_cmdline as os_process_cmdline, process_env_var as os_process_env_var,
    terminate_process_tree as os_terminate_process_tree,
    verify_owned_process as os_verify_owned_process, IdentityCheck,
};
use yoao_os::OsError;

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

#[pyfunction]
#[pyo3(signature = (path, blocking = true, inheritable = false))]
fn lock_exclusive(path: String, blocking: bool, inheritable: bool) -> PyResult<PyFileLock> {
    let lock = FileLock::acquire(
        &PathBuf::from(&path),
        LockMode::Exclusive,
        LockOptions {
            blocking,
            inheritable,
        },
    )
    .map_err(map_os_err)?;
    Ok(PyFileLock {
        inner: Some(lock),
        path,
    })
}

#[pyfunction]
#[pyo3(signature = (path, inheritable = false))]
fn try_lock_exclusive(path: String, inheritable: bool) -> PyResult<PyFileLock> {
    lock_exclusive(path, false, inheritable)
}

#[pyfunction]
#[pyo3(signature = (path, blocking = true, inheritable = false))]
fn lock_shared(path: String, blocking: bool, inheritable: bool) -> PyResult<PyFileLock> {
    let lock = FileLock::acquire(
        &PathBuf::from(&path),
        LockMode::Shared,
        LockOptions {
            blocking,
            inheritable,
        },
    )
    .map_err(map_os_err)?;
    Ok(PyFileLock {
        inner: Some(lock),
        path,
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

#[pymodule]
fn yoao_native(m: &Bound<'_, PyModule>) -> PyResult<()> {
    m.add_class::<PyFileLock>()?;
    m.add_function(wrap_pyfunction!(lock_exclusive, m)?)?;
    m.add_function(wrap_pyfunction!(try_lock_exclusive, m)?)?;
    m.add_function(wrap_pyfunction!(lock_shared, m)?)?;
    m.add_function(wrap_pyfunction!(atomic_write_bytes, m)?)?;
    m.add_function(wrap_pyfunction!(atomic_write_text, m)?)?;
    m.add_function(wrap_pyfunction!(fsync_path, m)?)?;
    m.add_function(wrap_pyfunction!(ensure_private_dir, m)?)?;
    m.add_function(wrap_pyfunction!(check_private_path, m)?)?;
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
    Ok(())
}
