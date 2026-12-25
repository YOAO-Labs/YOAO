use serde::{Deserialize, Serialize};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::process::Child;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ReadinessProbe {
    ProcessAlive,
    Tcp {
        host: String,
        port: u16,
    },
    Postgres {
        host: String,
        port: u16,
    },
    Redis {
        host: String,
        port: u16,
        #[serde(default)]
        password: Option<String>,
    },
    Http {
        host: String,
        port: u16,
        #[serde(default = "default_http_path")]
        path: String,
        #[serde(default)]
        expected_statuses: Vec<u16>,
    },
}

fn default_http_path() -> String {
    "/health".to_string()
}

fn resolve_addr(host: &str, port: u16) -> Result<SocketAddr, String> {
    (host, port)
        .to_socket_addrs()
        .map_err(|e| format!("cannot resolve {host}:{port}: {e}"))?
        .next()
        .ok_or_else(|| format!("no socket address resolved for {host}:{port}"))
}

fn connect_with_timeout(host: &str, port: u16, timeout: Duration) -> Result<TcpStream, String> {
    let addr = resolve_addr(host, port)?;
    let stream = TcpStream::connect_timeout(&addr, timeout)
        .map_err(|e| format!("tcp connect {host}:{port} failed: {e}"))?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));
    Ok(stream)
}

pub fn probe_once(probe: &ReadinessProbe, io_timeout: Duration) -> Result<(), String> {
    match probe {
        ReadinessProbe::ProcessAlive => Ok(()),
        ReadinessProbe::Tcp { host, port } => {
            let _ = connect_with_timeout(host, *port, io_timeout)?;
            Ok(())
        }
        ReadinessProbe::Postgres { host, port } => {
            let mut stream = connect_with_timeout(host, *port, io_timeout)?;
            let ssl_request: [u8; 8] = [0x00, 0x00, 0x00, 0x08, 0x04, 0xd2, 0x16, 0x2f];
            stream
                .write_all(&ssl_request)
                .map_err(|e| format!("postgres SSLRequest write failed: {e}"))?;
            let mut resp = [0u8; 1];
            stream
                .read_exact(&mut resp)
                .map_err(|e| format!("postgres SSLRequest read failed: {e}"))?;
            if resp[0] == b'S' || resp[0] == b'N' {
                Ok(())
            } else {
                Err(format!(
                    "unexpected postgres SSLRequest reply byte 0x{:02x} (expected 'S' or 'N')",
                    resp[0]
                ))
            }
        }
        ReadinessProbe::Redis {
            host,
            port,
            password,
        } => {
            let mut stream = connect_with_timeout(host, *port, io_timeout)?;
            if let Some(pw) = password.as_deref().filter(|s| !s.is_empty()) {
                let auth_cmd = format!(
                    "*2\r\n$4\r\nAUTH\r\n${}\r\n{}\r\n",
                    pw.len(),
                    pw
                );
                stream
                    .write_all(auth_cmd.as_bytes())
                    .map_err(|e| format!("redis AUTH write failed: {e}"))?;
                let mut auth_buf = [0u8; 128];
                let n = stream
                    .read(&mut auth_buf)
                    .map_err(|e| format!("redis AUTH read failed: {e}"))?;
                let auth_reply = String::from_utf8_lossy(&auth_buf[..n]);
                if !auth_reply.starts_with("+OK") {
                    return Err(format!(
                        "redis AUTH failed: {}",
                        auth_reply.trim()
                    ));
                }
            }
            stream
                .write_all(b"*1\r\n$4\r\nPING\r\n")
                .map_err(|e| format!("redis PING write failed: {e}"))?;
            let mut buf = [0u8; 128];
            let n = stream
                .read(&mut buf)
                .map_err(|e| format!("redis PING read failed: {e}"))?;
            let reply = String::from_utf8_lossy(&buf[..n]);
            if reply.starts_with("+PONG") {
                Ok(())
            } else {
                Err(format!("unexpected redis PING reply: {}", reply.trim()))
            }
        }
        ReadinessProbe::Http {
            host,
            port,
            path,
            expected_statuses,
        } => {
            let mut stream = connect_with_timeout(host, *port, io_timeout)?;
            let req_path = if path.starts_with('/') {
                path.clone()
            } else {
                format!("/{path}")
            };
            let host_header = if host.contains(':') {
                format!("[{host}]:{port}")
            } else {
                format!("{host}:{port}")
            };
            let request = format!(
                "GET {req_path} HTTP/1.1\r\nHost: {host_header}\r\nConnection: close\r\n\r\n"
            );
            stream
                .write_all(request.as_bytes())
                .map_err(|e| format!("http probe write failed: {e}"))?;
            let mut buf = [0u8; 512];
            let n = stream
                .read(&mut buf)
                .map_err(|e| format!("http probe read failed: {e}"))?;
            if n == 0 {
                return Err("http probe received empty response".to_string());
            }
            let head = String::from_utf8_lossy(&buf[..n]);
            let status_line = head.lines().next().unwrap_or("");
            let code = parse_http_status_code(status_line).ok_or_else(|| {
                format!("malformed HTTP status line: {:?}", status_line)
            })?;
            let ok = if expected_statuses.is_empty() {
                (200..=399).contains(&code)
            } else {
                expected_statuses.contains(&code)
            };
            if ok {
                Ok(())
            } else {
                Err(format!(
                    "http probe {req_path} returned status {code} (expected {:?})",
                    expected_statuses
                ))
            }
        }
    }
}

fn parse_http_status_code(status_line: &str) -> Option<u16> {
    let mut parts = status_line.split_whitespace();
    let version = parts.next()?;
    if !version.starts_with("HTTP/") {
        return None;
    }
    parts.next()?.parse::<u16>().ok()
}

pub fn wait_for_readiness(
    service_name: &str,
    probe: &ReadinessProbe,
    child: &mut Child,
    timeout_ms: u64,
    poll_interval_ms: u64,
    log_path: &str,
) -> Result<(), String> {
    if matches!(probe, ReadinessProbe::ProcessAlive) {
        return Ok(());
    }
    let deadline = Instant::now() + Duration::from_millis(timeout_ms.max(100));
    let poll = Duration::from_millis(poll_interval_ms.max(25));

    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                return Err(format!(
                    "service {service_name:?} exited before becoming ready (status={status}, log={log_path})"
                ));
            }
            Ok(None) => {}
            Err(err) => {
                return Err(format!(
                    "service {service_name:?} wait status lost during readiness probe ({err}, log={log_path})"
                ));
            }
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        let io_timeout = remaining
            .min(Duration::from_millis(2000))
            .max(Duration::from_millis(100));
        let last_err = match probe_once(probe, io_timeout) {
            Ok(()) => return Ok(()),
            Err(err) => err,
        };
        if Instant::now() >= deadline {
            return Err(format!(
                "service {service_name:?} failed readiness probe within {timeout_ms}ms: {last_err} (log={log_path})"
            ));
        }
        std::thread::sleep(poll);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;

    #[test]
    fn postgres_probe_accepts_ssl_reply_and_rejects_garbage() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut req = [0u8; 8];
            s.read_exact(&mut req).unwrap();
            assert_eq!(req, [0x00, 0x00, 0x00, 0x08, 0x04, 0xd2, 0x16, 0x2f]);
            s.write_all(b"N").unwrap();
        });
        let probe = ReadinessProbe::Postgres {
            host: "127.0.0.1".to_string(),
            port,
        };
        assert!(probe_once(&probe, Duration::from_millis(500)).is_ok());
        handle.join().unwrap();

        let bad_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let bad_port = bad_listener.local_addr().unwrap().port();
        let bad_handle = std::thread::spawn(move || {
            let (mut s, _) = bad_listener.accept().unwrap();
            let mut req = [0u8; 8];
            let _ = s.read_exact(&mut req);
            let _ = s.write_all(b"X");
        });
        let bad_probe = ReadinessProbe::Postgres {
            host: "127.0.0.1".to_string(),
            port: bad_port,
        };
        assert!(probe_once(&bad_probe, Duration::from_millis(500)).is_err());
        bad_handle.join().unwrap();
    }

    #[test]
    fn redis_probe_verifies_pong_and_rejects_non_pong() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut buf = [0u8; 64];
            let n = s.read(&mut buf).unwrap();
            assert!(String::from_utf8_lossy(&buf[..n]).contains("PING"));
            s.write_all(b"+PONG\r\n").unwrap();
        });
        let probe = ReadinessProbe::Redis {
            host: "127.0.0.1".to_string(),
            port,
            password: None,
        };
        assert!(probe_once(&probe, Duration::from_millis(500)).is_ok());
        handle.join().unwrap();

        let bad_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let bad_port = bad_listener.local_addr().unwrap().port();
        let bad_handle = std::thread::spawn(move || {
            let (mut s, _) = bad_listener.accept().unwrap();
            let mut buf = [0u8; 64];
            let _ = s.read(&mut buf);
            let _ = s.write_all(b"-ERR wrong protocol\r\n");
        });
        let bad_probe = ReadinessProbe::Redis {
            host: "127.0.0.1".to_string(),
            port: bad_port,
            password: None,
        };
        assert!(probe_once(&bad_probe, Duration::from_millis(500)).is_err());
        bad_handle.join().unwrap();
    }

    #[test]
    fn http_probe_checks_expected_status_codes() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut buf = [0u8; 256];
            let _ = s.read(&mut buf);
            s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
                .unwrap();
        });
        let probe = ReadinessProbe::Http {
            host: "127.0.0.1".to_string(),
            port,
            path: "/health".to_string(),
            expected_statuses: vec![200],
        };
        assert!(probe_once(&probe, Duration::from_millis(500)).is_ok());
        handle.join().unwrap();

        let bad_listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let bad_port = bad_listener.local_addr().unwrap().port();
        let bad_handle = std::thread::spawn(move || {
            let (mut s, _) = bad_listener.accept().unwrap();
            let mut buf = [0u8; 256];
            let _ = s.read(&mut buf);
            let _ = s.write_all(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n");
        });
        let bad_probe = ReadinessProbe::Http {
            host: "127.0.0.1".to_string(),
            port: bad_port,
            path: "/health".to_string(),
            expected_statuses: vec![200],
        };
        assert!(probe_once(&bad_probe, Duration::from_millis(500)).is_err());
        bad_handle.join().unwrap();
    }
}
