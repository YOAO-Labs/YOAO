#![cfg(windows)]

use std::collections::BTreeMap;
use std::net::TcpListener;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use yoao_os::windows_appcontainer::{
    probe_windows_appcontainer, run_inherited_stdio, AppContainerSpec,
};

fn find_base_python() -> (PathBuf, PathBuf) {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(explicit) = std::env::var("YOAO_TEST_PYTHON") {
        if !explicit.trim().is_empty() {
            candidates.push(PathBuf::from(explicit.trim()));
        }
    }
    let repo_venv = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../../apps/api/.venv/Scripts/python.exe");
    if repo_venv.is_file() {
        candidates.push(repo_venv);
    }
    candidates.push(PathBuf::from("python.exe"));
    candidates.push(PathBuf::from("python3.exe"));

    for candidate in candidates {
        if let Ok(output) = std::process::Command::new(&candidate)
            .args(["-c", "import os, sys; print(os.path.realpath(sys.base_prefix))"])
            .output()
        {
            if output.status.success() {
                let text = String::from_utf8_lossy(&output.stdout).trim().to_string();
                let base_dir = PathBuf::from(&text);
                let exe = base_dir.join("python.exe");
                if exe.is_file() {
                    return (exe, base_dir);
                }
            }
        }
    }
    panic!("python.exe not found on PATH or apps/api/.venv for Windows AppContainer integration test");
}

#[test]
fn probe_proves_kernel_appcontainer_and_loopback_wsaeacces() {
    let (py_exe, base_dir) = find_base_python();
    let (ok, detail) = probe_windows_appcontainer(&py_exe, &[base_dir]);
    assert!(ok, "probe_windows_appcontainer failed: {detail}");
}

#[test]
fn appcontainer_enforces_filesystem_network_and_timeout_isolation() {
    let (py_exe, base_dir) = find_base_python();
    let root = std::env::temp_dir().join(format!(
        "yoao-ac-test-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&root);
    let pkg = root.join("pkg");
    let inp = root.join("in");
    let out = root.join("out");
    let secret = root.join("sibling_secret.txt");
    std::fs::create_dir_all(&pkg).unwrap();
    std::fs::create_dir_all(&inp).unwrap();
    std::fs::create_dir_all(&out).unwrap();
    std::fs::write(inp.join("input.txt"), "hello-input").unwrap();
    std::fs::write(&secret, "TOP_SECRET_MUST_NOT_READ").unwrap();

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    listener.set_nonblocking(true).unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let saw_tcp = Arc::new(AtomicBool::new(false));
    let stop_bg = Arc::clone(&stop);
    let hit_bg = Arc::clone(&saw_tcp);
    let t = thread::spawn(move || {
        while !stop_bg.load(Ordering::Relaxed) {
            match listener.accept() {
                Ok(_) => {
                    hit_bg.store(true, Ordering::SeqCst);
                    break;
                }
                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(10));
                }
                Err(_) => break,
            }
        }
    });

    let udp_listener = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
    let udp_port = udp_listener.local_addr().unwrap().port();
    udp_listener.set_nonblocking(true).unwrap();
    let saw_udp = Arc::new(AtomicBool::new(false));
    let stop_udp = Arc::clone(&stop);
    let hit_udp = Arc::clone(&saw_udp);
    let t_udp = thread::spawn(move || {
        let mut buf = [0u8; 64];
        while !stop_udp.load(Ordering::Relaxed) {
            match udp_listener.recv_from(&mut buf) {
                Ok((n, _)) if n > 0 => {
                    hit_udp.store(true, Ordering::SeqCst);
                    break;
                }
                Err(ref e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(10));
                }
                _ => break,
            }
        }
    });

    // Also test host -> AppContainer inbound TCP if AppContainer manages to bind a port.
    let inbound_port_file = out.join("bound_port.txt");
    let stop_inb = Arc::clone(&stop);
    let inbound_connected = Arc::new(AtomicBool::new(false));
    let inbound_checked = Arc::new(AtomicBool::new(false));
    let inb_conn_bg = Arc::clone(&inbound_connected);
    let inb_chk_bg = Arc::clone(&inbound_checked);
    let inb_path_bg = inbound_port_file.clone();
    let t_inb = thread::spawn(move || {
        while !stop_inb.load(Ordering::Relaxed) {
            if let Ok(txt) = std::fs::read_to_string(&inb_path_bg) {
                if let Ok(p) = txt.trim().parse::<u16>() {
                    inb_chk_bg.store(true, Ordering::SeqCst);
                    let addr: std::net::SocketAddr = format!("127.0.0.1:{p}").parse().unwrap();
                    if std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(600)).is_ok() {
                        inb_conn_bg.store(true, Ordering::SeqCst);
                    }
                    break;
                }
            }
            thread::sleep(Duration::from_millis(20));
        }
    });

    let script = pkg.join("check.py");
    std::fs::write(
        &script,
        format!(
            r#"
import json, os, pathlib, socket, sys, time

in_dir = pathlib.Path(os.environ["YOAO_IN"])
out_dir = pathlib.Path(os.environ["YOAO_OUT"])
secret_path = pathlib.Path(os.environ["YOAO_SECRET"])
result = {{}}
result["read_input"] = (in_dir / "input.txt").read_text(encoding="utf-8")
try:
    (in_dir / "tamper.txt").write_text("no", encoding="utf-8")
    result["write_input"] = "ALLOWED"
except OSError as e:
    result["write_input"] = f"DENIED:{{type(e).__name__}}"
try:
    (pathlib.Path(os.environ["YOAO_PKG"]) / "tamper.txt").write_text("no", encoding="utf-8")
    result["write_pkg"] = "ALLOWED"
except OSError as e:
    result["write_pkg"] = f"DENIED:{{type(e).__name__}}"
try:
    secret_path.read_text(encoding="utf-8")
    result["read_secret"] = "ALLOWED"
except OSError as e:
    result["read_secret"] = f"DENIED:{{type(e).__name__}}"
try:
    s = socket.create_connection(("127.0.0.1", {port}), timeout=0.6)
    s.close()
    result["loopback"] = "ALLOWED"
except TimeoutError:
    result["loopback"] = "BLOCKED:TimeoutError"
except OSError as e:
    result["loopback"] = f"BLOCKED:{{getattr(e, 'winerror', None)}}"
try:
    s = socket.create_connection(("1.1.1.1", 443), timeout=1.0)
    s.close()
    result["external"] = "ALLOWED"
except OSError as e:
    result["external"] = f"BLOCKED:{{getattr(e, 'winerror', None)}}"
try:
    u = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    u.sendto(b"PING_UDP", ("127.0.0.1", {udp_port}))
    u.close()
    result["udp_send"] = "SENT"
except OSError as e:
    result["udp_send"] = f"BLOCKED:{{getattr(e, 'winerror', None)}}"
try:
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.bind(("127.0.0.1", 0))
    srv.listen(1)
    srv.settimeout(0.9)
    bport = srv.getsockname()[1]
    (out_dir / "bound_port.txt").write_text(str(bport), encoding="utf-8")
    try:
        conn, _ = srv.accept()
        conn.close()
        result["inbound"] = "ACCEPTED"
    except OSError as e:
        result["inbound"] = f"NO_ACCEPT:{{type(e).__name__}}:{{getattr(e, 'winerror', None)}}"
    finally:
        srv.close()
except OSError as e:
    result["inbound"] = f"BIND_BLOCKED:{{getattr(e, 'winerror', None)}}"
(out_dir / "report.json").write_text(json.dumps(result), encoding="utf-8")
"#
        ),
    )
    .unwrap();

    let sys_root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".to_string());
    let mut env = BTreeMap::new();
    env.insert("SYSTEMROOT".into(), sys_root.clone());
    env.insert("WINDIR".into(), sys_root.clone());
    env.insert("PATH".into(), format!("{};{}\\System32", base_dir.display(), sys_root));
    env.insert("TEMP".into(), out.to_string_lossy().into_owned());
    env.insert("TMP".into(), out.to_string_lossy().into_owned());
    env.insert("YOAO_PKG".into(), pkg.to_string_lossy().into_owned());
    env.insert("YOAO_IN".into(), inp.to_string_lossy().into_owned());
    env.insert("YOAO_OUT".into(), out.to_string_lossy().into_owned());
    env.insert("YOAO_SECRET".into(), secret.to_string_lossy().into_owned());
    env.insert("PYTHONUTF8".into(), "1".into());
    env.insert("PYTHONDONTWRITEBYTECODE".into(), "1".into());

    let spec = AppContainerSpec {
        executable: py_exe.clone(),
        command_line: format!("\"{}\" -IB -S \"{}\"", py_exe.display(), script.display()),
        cwd: pkg.clone(),
        read_only_dirs: vec![pkg.clone(), inp.clone()],
        read_write_dirs: vec![out.clone()],
        runtime_dirs: vec![base_dir.clone()],
        env: env.clone(),
        timeout_ms: 15_000,
        memory_limit_bytes: 512 * 1024 * 1024,
    };

    let outcome = run_inherited_stdio(&spec).unwrap();
    stop.store(true, Ordering::SeqCst);
    let _ = t.join();
    let _ = t_udp.join();
    let _ = t_inb.join();
    assert!(!outcome.timed_out);
    assert_eq!(outcome.exit_code, 0);
    assert!(!saw_tcp.load(Ordering::SeqCst), "AppContainer hit host loopback TCP");
    assert!(!saw_udp.load(Ordering::SeqCst), "AppContainer reached host loopback UDP");
    assert!(!inbound_connected.load(Ordering::SeqCst), "Host reached AppContainer inbound TCP socket");

    let report_txt = std::fs::read_to_string(out.join("report.json")).unwrap();
    eprintln!("WINDOWS_APPCONTAINER_REPORT={report_txt} inbound_checked={}", inbound_checked.load(Ordering::SeqCst));
    assert!(report_txt.contains("\"read_input\": \"hello-input\""), "{report_txt}");
    assert!(report_txt.contains("\"write_input\": \"DENIED:"), "{report_txt}");
    assert!(report_txt.contains("\"write_pkg\": \"DENIED:"), "{report_txt}");
    assert!(report_txt.contains("\"read_secret\": \"DENIED:"), "{report_txt}");
    assert!(
        report_txt.contains("\"loopback\": \"BLOCKED:10013\"")
            || report_txt.contains("\"loopback\": \"BLOCKED:TimeoutError\"")
            || report_txt.contains("\"loopback\": \"BLOCKED:10060\""),
        "{report_txt}"
    );
    assert!(report_txt.contains("\"external\": \"BLOCKED:10013\""), "{report_txt}");
    assert!(!report_txt.contains("\"inbound\": \"ACCEPTED\""), "{report_txt}");

    // Also prove timeout kills the AppContainer process tree promptly.
    let hang_script = pkg.join("hang.py");
    std::fs::write(&hang_script, "import time; time.sleep(30)\n").unwrap();
    let hang_spec = AppContainerSpec {
        executable: py_exe.clone(),
        command_line: format!("\"{}\" -IB -S \"{}\"", py_exe.display(), hang_script.display()),
        cwd: pkg.clone(),
        read_only_dirs: vec![pkg.clone()],
        read_write_dirs: vec![out.clone()],
        runtime_dirs: vec![base_dir],
        env,
        timeout_ms: 800,
        memory_limit_bytes: 512 * 1024 * 1024,
    };
    let hang_out = run_inherited_stdio(&hang_spec).unwrap();
    assert!(hang_out.timed_out, "expected timeout termination");
    assert_eq!(hang_out.exit_code, 124);

    let _ = std::fs::remove_dir_all(&root);
}
