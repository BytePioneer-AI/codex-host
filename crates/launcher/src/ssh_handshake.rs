//! Headless remote SSH handshake (`codexhost web ssh-handshake`).
//!
//! Ensures the shared Host and background Web service are ready on loopback,
//! obtains (or creates) the remote access token directly from the running Web
//! service via `codexhost/accessTokenGet`, verifies that token against
//! `GET /api/peer/v1/manifest`, and emits a single delimited JSON line on stdout.

use std::error::Error;
use std::io::{self, Write};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::host_service;
use crate::loopback_http::{self, LocalWebTarget, LoopbackHttpRequest, parse_local_web_login_url};
use crate::web_service::{self, Options};

pub(crate) const HANDSHAKE_PREFIX: &str = "__CODEXHOST_SSH_HANDSHAKE__=";
const RPC_TIMEOUT: Duration = Duration::from_secs(15);
const MANIFEST_RETRY_WINDOW: Duration = Duration::from_secs(15);
const MANIFEST_RETRY_DELAY: Duration = Duration::from_millis(250);
const MAX_HTTP_BODY_BYTES: usize = 2 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HandshakePayload {
    pub port: u16,
    pub token: String,
    pub node_id: String,
    pub version: String,
    pub data_dir: String,
}

#[derive(Serialize)]
struct RpcRequest<'a> {
    #[serde(rename = "type")]
    kind: &'a str,
    #[serde(rename = "rpcId")]
    rpc_id: &'a str,
    method: &'a str,
    payload: RpcPayload,
}

#[derive(Serialize)]
struct RpcPayload {
    args: serde_json::Map<String, serde_json::Value>,
}

#[derive(Deserialize)]
struct RpcEnvelope {
    result: RpcResult,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum RpcResult {
    Ok {
        ok: bool,
        value: AccessTokenValue,
    },
    Err {
        #[allow(dead_code)]
        ok: bool,
        error: RpcErrorBody,
    },
}

#[derive(Deserialize)]
struct AccessTokenValue {
    secret: String,
}

#[derive(Deserialize)]
struct RpcErrorBody {
    code: String,
    message: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PeerManifest {
    node_id: Option<String>,
    version: Option<String>,
}

pub(crate) fn format_handshake_line(payload: &HandshakePayload) -> Result<String, Box<dyn Error>> {
    let encoded = serde_json::to_string(payload)?;
    Ok(format!("{HANDSHAKE_PREFIX}{encoded}"))
}

fn fetch_remote_access_token(target: &LocalWebTarget) -> Result<String, Box<dyn Error>> {
    let request_body = serde_json::to_vec(&RpcRequest {
        kind: "client-request",
        rpc_id: "ssh-handshake",
        method: "codexhost/accessTokenGet",
        payload: RpcPayload {
            args: serde_json::Map::new(),
        },
    })?;
    let response = loopback_http::request(&LoopbackHttpRequest {
        addrs: &target.addrs,
        host_header: &target.host_header,
        method: "POST",
        path_and_query: "/api/codexhost/accessTokenGet",
        bearer_token: Some(&target.local_token),
        body: Some(&request_body),
        timeout: RPC_TIMEOUT,
        max_body_bytes: MAX_HTTP_BODY_BYTES,
    })?;
    if response.status != 200 {
        return Err(format!(
            "Local Web rejected codexhost/accessTokenGet (HTTP {})",
            response.status
        )
        .into());
    }
    let envelope: RpcEnvelope = serde_json::from_slice(&response.body)
        .map_err(|_| "Local Web returned invalid JSON for codexhost/accessTokenGet")?;
    let remote_token = match envelope.result {
        RpcResult::Ok { ok: true, value } => value.secret,
        RpcResult::Ok { ok: false, .. } => {
            return Err("Local Web returned unsuccessful access token response".into());
        }
        RpcResult::Err { error, .. } => {
            return Err(format!(
                "Local Web failed to provide remote access token ({}): {}",
                error.code, error.message
            )
            .into());
        }
    };
    if remote_token.is_empty() || remote_token == target.local_token {
        return Err("Local Web did not return a valid remote access token".into());
    }
    Ok(remote_token)
}

fn fetch_and_verify_manifest(
    target: &LocalWebTarget,
    remote_token: &str,
) -> Result<(String, String), Box<dyn Error>> {
    let deadline = Instant::now() + MANIFEST_RETRY_WINDOW;
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err("Timed out waiting for remote Web peer manifest to become ready".into());
        }
        let response = loopback_http::request(&LoopbackHttpRequest {
            addrs: &target.addrs,
            host_header: &target.host_header,
            method: "GET",
            path_and_query: "/api/peer/v1/manifest",
            bearer_token: Some(remote_token),
            body: None,
            timeout: remaining.min(RPC_TIMEOUT),
            max_body_bytes: MAX_HTTP_BODY_BYTES,
        })?;
        if response.status == 503 {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(
                    "Remote Web Host realtime channel did not become ready in time (HTTP 503)"
                        .into(),
                );
            }
            thread::sleep(MANIFEST_RETRY_DELAY.min(left));
            continue;
        }
        if response.status != 200 {
            return Err(format!(
                "Remote Web rejected peer manifest verification (HTTP {})",
                response.status
            )
            .into());
        }
        let manifest: PeerManifest = serde_json::from_slice(&response.body)
            .map_err(|_| "Remote Web returned invalid JSON for /api/peer/v1/manifest")?;
        let node_id = manifest
            .node_id
            .filter(|value| !value.trim().is_empty())
            .ok_or("Remote Web manifest did not include nodeId")?;
        let version = manifest
            .version
            .filter(|value| !value.trim().is_empty())
            .ok_or("Remote Web manifest did not include version")?;
        return Ok((node_id, version));
    }
}

fn complete_handshake(
    login_url: &str,
    web_data_dir: String,
    output: &mut impl Write,
) -> Result<(), Box<dyn Error>> {
    let target = parse_local_web_login_url(login_url)?;
    let remote_token = fetch_remote_access_token(&target)?;
    let (node_id, version) = fetch_and_verify_manifest(&target, &remote_token)?;
    let line = format_handshake_line(&HandshakePayload {
        port: target.port,
        token: remote_token,
        node_id,
        version,
        data_dir: web_data_dir,
    })?;
    writeln!(output, "{line}")?;
    output.flush()?;
    Ok(())
}

pub(crate) fn run(options: &Options) -> Result<(), Box<dyn Error>> {
    let login_url = {
        let _guard = host_service::lifecycle_lock(&options.data, "web-service-lifecycle.lock")?;
        web_service::ensure(options, None)?;
        let owner = web_service::owner(&options.data)?
            .ok_or("Web exited before its address could be read")?;
        owner.access.login_url
    };
    let web_data_dir = options.data.join("web").to_string_lossy().into_owned();
    let mut stdout = io::stdout().lock();
    complete_handshake(&login_url, web_data_dir, &mut stdout)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;
    use std::net::TcpListener;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn formats_single_line_delimited_handshake_json() {
        let payload = HandshakePayload {
            port: 4400,
            token: "remote-token-abc".into(),
            node_id: "node-123".into(),
            version: "1.2.3".into(),
            data_dir: "/home/dev/.codexhost/web".into(),
        };
        let line = format_handshake_line(&payload).unwrap();
        assert!(line.starts_with(HANDSHAKE_PREFIX));
        assert!(!line.contains('\n'));
        assert!(!line.contains('\r'));
        let json_part = line.strip_prefix(HANDSHAKE_PREFIX).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(json_part).unwrap();
        assert_eq!(parsed["port"], 4400);
        assert_eq!(parsed["token"], "remote-token-abc");
        assert_eq!(parsed["nodeId"], "node-123");
        assert_eq!(parsed["version"], "1.2.3");
        assert_eq!(parsed["dataDir"], "/home/dev/.codexhost/web");
    }

    #[test]
    fn exchanges_local_token_for_remote_token_and_verifies_manifest_with_503_retry() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let manifest_attempts = Arc::new(AtomicUsize::new(0));
        let manifest_attempts_server = Arc::clone(&manifest_attempts);

        let server = thread::spawn(move || {
            for _ in 0..3 {
                let (mut stream, _) = listener.accept().unwrap();
                let mut buf = [0_u8; 4096];
                let count = stream.read(&mut buf).unwrap();
                let req = String::from_utf8_lossy(&buf[..count]);
                if req.starts_with("POST /api/codexhost/accessTokenGet ") {
                    assert!(req.contains("Authorization: Bearer local-only-token\r\n"));
                    let body = r#"{"type":"server-response","rpcId":"ssh-handshake","result":{"ok":true,"value":{"secret":"remote-access-secret"}}}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    stream.write_all(resp.as_bytes()).unwrap();
                } else if req.starts_with("GET /api/peer/v1/manifest ") {
                    assert!(req.contains("Authorization: Bearer remote-access-secret\r\n"));
                    let attempt = manifest_attempts_server.fetch_add(1, Ordering::SeqCst);
                    if attempt == 0 {
                        let body = r#"{"error":"Host realtime channel is not ready"}"#;
                        let resp = format!(
                            "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        stream.write_all(resp.as_bytes()).unwrap();
                    } else {
                        let body = r#"{"nodeId":"peer-node-uuid","version":"0.9.8","epoch":"ep-1","platform":"linux","hostname":"devbox","projects":[]}"#;
                        let resp = format!(
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        stream.write_all(resp.as_bytes()).unwrap();
                    }
                } else {
                    panic!("unexpected request: {req}");
                }
            }
        });

        let login_url = format!("http://{addr}/?token=local-only-token");
        let mut out = Vec::new();
        complete_handshake(&login_url, "/srv/.codexhost/web".into(), &mut out).unwrap();
        server.join().unwrap();

        assert_eq!(manifest_attempts.load(Ordering::SeqCst), 2);
        let text = String::from_utf8(out).unwrap();
        assert!(text.ends_with('\n'));
        let line = text.trim_end_matches('\n');
        let json = line.strip_prefix(HANDSHAKE_PREFIX).unwrap();
        let parsed: HandshakePayload = serde_json::from_str(json).unwrap();
        assert_eq!(
            parsed,
            HandshakePayload {
                port: addr.port(),
                token: "remote-access-secret".into(),
                node_id: "peer-node-uuid".into(),
                version: "0.9.8".into(),
                data_dir: "/srv/.codexhost/web".into(),
            }
        );
    }

    #[test]
    fn refuses_if_server_echoes_local_token_as_remote_token() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0_u8; 4096];
            let _ = stream.read(&mut buf);
            let body = r#"{"type":"server-response","rpcId":"ssh-handshake","result":{"ok":true,"value":{"secret":"same-local-token"}}}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                body.len(),
                body
            );
            stream.write_all(resp.as_bytes()).unwrap();
        });

        let login_url = format!("http://{addr}/?token=same-local-token");
        let mut out = Vec::new();
        let err = complete_handshake(&login_url, "/tmp/web".into(), &mut out).unwrap_err();
        server.join().unwrap();
        assert!(out.is_empty());
        assert!(!err.to_string().contains("same-local-token"));
    }
}
