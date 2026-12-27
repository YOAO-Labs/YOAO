#![cfg(windows)]

use std::fs;
use std::io::{self, Read};
use std::path::Path;
use std::process::Command;
use yoao_os::fs::{
    atomic_write_bytes, check_private_path, ensure_private_dir, open_private_file, stage_role_input,
};
use yoao_os::windows_role::{create_role_dir, create_runtime_dir, run};

fn denied(path: &Path) {
    assert_eq!(
        fs::read(path).unwrap_err().kind(),
        io::ErrorKind::PermissionDenied
    );
}

fn child(root: &Path) {
    for name in [
        "keys/master.key",
        ".ssh/key",
        ".docker/config.json",
        "other.cap",
        "sibling/private",
    ] {
        denied(&root.join(name));
    }
    let own = root.join("own.cap");
    let mut value = String::new();
    open_private_file(&own)
        .unwrap()
        .read_to_string(&mut value)
        .unwrap();
    assert_eq!(value, "own input");
    for path in [own, root.join("runtime/program.dat")] {
        assert_eq!(
            fs::write(path, b"tampered").unwrap_err().kind(),
            io::ErrorKind::PermissionDenied
        );
    }
    let receipt = root.join("scratch/回执");
    atomic_write_bytes(&receipt, b"written", true).unwrap();
    check_private_path(&receipt, false).unwrap();
    let output = Command::new(std::env::current_exe().unwrap())
        .args(["--exact", "service_and_descendants"])
        .env("YOAO_TEST_DESCENDANT", "1")
        .output()
        .unwrap();
    assert!(output.status.success(), "{output:?}");
}

#[test]
fn service_and_descendants() {
    let exe = std::env::current_exe().unwrap();
    if exe.file_name().unwrap() == "role-test.exe" {
        let root = exe.parent().unwrap().parent().unwrap();
        if std::env::var_os("YOAO_TEST_DESCENDANT").is_some() {
            denied(&root.join("other.cap"));
            assert_eq!(fs::read(root.join("scratch/回执")).unwrap(), b"written");
            fs::write(root.join("scratch/grandchild"), b"ok").unwrap();
        } else {
            child(root);
        }
        return;
    }
    let root = std::env::temp_dir().join(format!("YOAO 私有 {}", uuid::Uuid::new_v4()));
    ensure_private_dir(&root).unwrap();
    let program = root.join("runtime");
    create_runtime_dir(&program).unwrap();
    let staged = program.join("role-test.exe");
    fs::copy(exe, &staged).unwrap();
    fs::write(program.join("program.dat"), b"read only").unwrap();
    let role = [1, 2, 3, 4];
    let other = [1, 2, 3, 5];
    for path in [
        "keys/master.key",
        ".ssh/key",
        ".docker/config.json",
        "source",
    ] {
        atomic_write_bytes(&root.join(path), b"own input", true).unwrap();
    }
    let own = stage_role_input(&root.join("source"), &root.join("own.cap"), role).unwrap();
    let other_input =
        stage_role_input(&root.join("source"), &root.join("other.cap"), other).unwrap();
    create_role_dir(&root.join("sibling"), other).unwrap();
    fs::write(root.join("sibling/private"), b"private").unwrap();
    let scratch = root.join("scratch");
    create_role_dir(&scratch, role).unwrap();
    let command = format!(
        "\"{}\" --exact service_and_descendants --nocapture",
        staged.display()
    );
    let result = run(&staged, &command, &scratch, role);
    let marker = fs::read(scratch.join("grandchild"));
    drop((own, other_input));
    assert!(!root.join("own.cap").try_exists().unwrap());
    assert!(!root.join("other.cap").try_exists().unwrap());
    fs::remove_dir_all(root).unwrap();
    assert_eq!(result.unwrap(), 0);
    assert_eq!(marker.unwrap(), b"ok");
}
