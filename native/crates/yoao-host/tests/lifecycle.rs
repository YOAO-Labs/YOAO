use serde_json::{json, Value};
use std::fs;
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};
use yoao_os::process::inspect_process;

const HOST: &str = env!("CARGO_BIN_EXE_yoao-host");

// Run this same test executable as a service and its long-running child.
#[test]
#[ignore = "subprocess entry point"]
fn service_tree() {
    let role = std::env::var_os("YOAO_TEST_TREE").unwrap();
    if role == "leaf" {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        fs::write("port.tmp", listener.local_addr().unwrap().to_string()).unwrap();
        fs::rename("port.tmp", "port").unwrap();
        std::thread::sleep(Duration::from_secs(40));
        drop(listener);
        return;
    }
    let mut leaf = Command::new(std::env::current_exe().unwrap());
    leaf.args(["--exact", "service_tree", "--ignored", "--nocapture"])
        .env("YOAO_TEST_TREE", "leaf");
    #[cfg(unix)]
    if role != "init" {
        use std::os::unix::process::CommandExt;
        leaf.process_group(0);
    }
    let mut child = leaf.spawn().unwrap();
    fs::write("leaf.pid", child.id().to_string()).unwrap();
    println!("service running");
    child.wait().unwrap();
}

struct Workspace(PathBuf);

impl Workspace {
    fn new(on_demand: bool) -> Self {
        let dir = std::env::temp_dir().join(format!("yoao 服务 {}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let mut env = json!({"YOAO_TEST_TREE":"root"});
        for name in ["SYSTEMROOT", "TEMP", "TMP", "USERPROFILE"] {
            if let Ok(value) = std::env::var(name) {
                env[name] = value.into();
            }
        }
        let plan = json!({
            "schema_version": 2, "service_slot":"tree", "state_dir":dir.join("state"),
            "bind_host":"127.0.0.1", "services":[{
                "name":"celery-worker-export", "cwd":dir, "env":env,
                "activation":if on_demand {"on_demand"} else {"always"},
                "argv":[std::env::current_exe().unwrap(), "--exact", "service_tree", "--ignored", "--nocapture"]
            }]
        });
        fs::write(dir.join("plan.json"), plan.to_string()).unwrap();
        Self(dir)
    }

    fn run(&self, args: &[&str]) -> Output {
        Command::new(HOST)
            .arg("--plan")
            .arg(self.0.join("plan.json"))
            .args(args)
            .output()
            .unwrap()
    }

    fn json(&self, args: &[&str]) -> Value {
        let out = self.run(args);
        assert!(out.status.success(), "{args:?}: {out:?}");
        serde_json::from_slice(&out.stdout).unwrap()
    }

    fn tree(&self) -> (u32, String) {
        let deadline = Instant::now() + Duration::from_secs(5);
        let port = self.0.join("port");
        let pid = self.0.join("leaf.pid");
        while !port.exists() || !pid.exists() {
            assert!(Instant::now() < deadline, "service did not start");
            std::thread::sleep(Duration::from_millis(20));
        }
        let addr = fs::read_to_string(port).unwrap();
        let leaf = fs::read_to_string(pid).unwrap().parse().unwrap();
        (leaf, addr)
    }

    fn live_tree(&self) -> (u32, String) {
        let tree = self.tree();
        assert!(inspect_process(tree.0).alive);
        TcpStream::connect(&tree.1).expect("grandchild listener must survive CLI exit");
        tree
    }
}

impl Drop for Workspace {
    fn drop(&mut self) {
        self.run(&["down", "--timeout-ms", "500"]);
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn assert_stopped((leaf, addr): (u32, String)) {
    assert!(!inspect_process(leaf).alive, "grandchild {leaf} survived");
    TcpListener::bind(addr).expect("grandchild still owns the listener");
}

#[test]
fn service_survives_up_and_parent_exit_reaps_tree() {
    let ws = Workspace::new(false);
    assert_eq!(ws.json(&["check"])["ok"], true);
    let first = ws.json(&["up"]);
    let tree = ws.live_tree();
    assert!(!ws.run(&["up"]).status.success());
    assert_eq!(ws.json(&["status"])["alive_count"], 1);
    let wrong_slot = Command::new(HOST)
        .arg("--state-dir")
        .arg(ws.0.join("state"))
        .args(["--service-slot", "unrelated", "down"])
        .output()
        .unwrap();
    assert!(!wrong_slot.status.success());
    assert_eq!(ws.live_tree(), tree);
    let logs = ws.run(&["logs", "celery-worker-export"]);
    assert!(String::from_utf8_lossy(&logs.stdout).contains("service running"));
    let mut parent = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "service_tree"])
        .stdout(Stdio::null())
        .spawn()
        .unwrap();
    let pid = parent.id().to_string();
    parent.wait().unwrap();
    let down = ws.json(&["watch-parent", "--parent-pid", &pid, "--timeout-ms", "500"]);
    assert_eq!(down["stopped"], json!(["celery-worker-export"]));
    assert_stopped(tree);
    assert_eq!(ws.json(&["down"])["stopped"], json!([]));
    assert_eq!(
        ws.json(&["status"])["launch_generation"],
        first["launch_generation"]
    );
}

#[test]
fn timed_out_initialization_releases_child_listener() {
    let ws = Workspace::new(false);
    let path = ws.0.join("plan.json");
    let mut plan: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    let service = &plan["services"][0];
    let mut step = json!({
        "name": "prepare", "cwd": ws.0, "env": service["env"],
        "argv": service["argv"], "timeout_ms": 1000
    });
    step["env"]["YOAO_TEST_TREE"] = "init".into();
    plan["init_steps"] = json!([step]);
    fs::write(path, plan.to_string()).unwrap();
    let out = ws.run(&["up"]);
    assert!(!out.status.success());
    assert!(
        String::from_utf8_lossy(&out.stderr).contains("timed out"),
        "{out:?}"
    );
    assert_stopped(ws.tree());
    assert_eq!(ws.json(&["status"])["alive_count"], 0);
}

#[cfg(windows)]
#[test]
fn losing_service_root_closes_last_job_handle() {
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
    use windows_sys::Win32::System::Threading::{
        OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE,
    };

    let ws = Workspace::new(false);
    ws.json(&["up"]);
    let tree = ws.live_tree();
    let pid = ws.json(&["status"])["services"]["celery-worker-export"]["pid"]
        .as_u64()
        .unwrap() as u32;
    let leaf = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, tree.0) };
    assert!(!leaf.is_null());
    let leaf = unsafe { OwnedHandle::from_raw_handle(leaf) };
    assert!(yoao_os::process::terminate_process_tree(pid, None, 1000).unwrap());
    assert_eq!(
        unsafe { WaitForSingleObject(leaf.as_raw_handle(), 2000) },
        WAIT_OBJECT_0
    );
    assert_stopped(tree);
}

#[test]
fn on_demand_wake_owns_one_tree_across_cli_invocations() {
    let ws = Workspace::new(true);
    assert_eq!(ws.json(&["up"])["dormant"], json!(["celery-worker-export"]));
    let wake = ws.json(&["wake", "--service", "export"]);
    let tree = ws.live_tree();
    let again = ws.json(&["wake", "--service", "export"]);
    assert_eq!(again["action"], "already_active");
    assert_eq!(again["pid"], wake["pid"]);
    let receipt = ws.0.join("state/receipt.json");
    let original = fs::read(&receipt).unwrap();
    let mut inconsistent: Value = serde_json::from_slice(&original).unwrap();
    inconsistent["processes"]["celery-worker-export"]["launch_generation"] = 0.into();
    fs::write(&receipt, inconsistent.to_string()).unwrap();
    let down = ws.run(&["down"]);
    fs::write(receipt, original).unwrap();
    assert!(!down.status.success());
    assert_eq!(ws.live_tree(), tree);
    assert_eq!(ws.json(&["down", "--timeout-ms", "500"])["ok"], true);
    assert_stopped(tree);
}
