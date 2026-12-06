//! Cross-platform OpenSSH `SSH_ASKPASS` bridge (`codexhost internal ssh-askpass`).
//!
//! Invoked by OpenSSH with `SSH_ASKPASS_REQUIRE=force`. Reads the loopback callback
//! URL and one-time bearer token from the environment, forwards the OpenSSH prompt
//! over a direct loopback HTTP POST (ignoring system proxies), and writes the user's
//! response verbatim to stdout on success.

use std::env;
use std::error::Error;
use std::io::{self, Write};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::loopback_http::{self, LoopbackHttpRequest, parse_strict_loopback_url};

const ASKPASS_URL_ENV: &str = "CODEXHOST_SSH_ASKPASS_URL";
const ASKPASS_TOKEN_ENV: &str = "CODEXHOST_SSH_ASKPASS_TOKEN";
const ASKPASS_TIMEOUT_MS_ENV: &str = "CODEXHOST_SSH_ASKPASS_TIMEOUT_MS";
const DEFAULT_TIMEOUT_MS: u64 = 120_000;
const MAX_RESPONSE_BYTES: usize = 256 * 1024;

#[derive(Serialize)]
struct AskpassRequest<'a> {
    prompt: &'a str,
}

#[derive(Deserialize)]
struct AskpassResponse {
    ok: bool,
    response: Option<String>,
}

fn parse_timeout_ms(raw: Option<&str>) -> Result<Duration, Box<dyn Error>> {
    match raw.map(str::trim).filter(|value| !value.is_empty()) {
        None => Ok(Duration::from_millis(DEFAULT_TIMEOUT_MS)),
        Some(value) => {
            let ms = value
                .parse::<u64>()
                .ok()
                .filter(|ms| *ms > 0)
                .ok_or("CODEXHOST_SSH_ASKPASS_TIMEOUT_MS must be a positive integer")?;
            Ok(Duration::from_millis(ms))
        }
    }
}

fn execute_askpass(
    url: &str,
    token: &str,
    timeout: Duration,
    prompt: &str,
    output: &mut impl Write,
) -> Result<(), Box<dyn Error>> {
    if token.is_empty() {
        return Err("CODEXHOST_SSH_ASKPASS_TOKEN is missing or empty".into());
    }
    let endpoint = parse_strict_loopback_url(url)?;
    let body = serde_json::to_vec(&AskpassRequest { prompt })?;
    let response = loopback_http::request(&LoopbackHttpRequest {
        addrs: &[endpoint.addr],
        host_header: &endpoint.host_header,
        method: "POST",
        path_and_query: &endpoint.path_and_query,
        bearer_token: Some(token),
        body: Some(&body),
        timeout,
        max_body_bytes: MAX_RESPONSE_BYTES,
    })?;
    if response.status != 200 {
        return Err(format!("ssh-askpass callback returned HTTP {}", response.status).into());
    }
    let parsed: AskpassResponse = serde_json::from_slice(&response.body)
        .map_err(|_| "ssh-askpass callback returned invalid JSON")?;
    if !parsed.ok {
        return Err("ssh-askpass request was cancelled or rejected".into());
    }
    let answer = parsed
        .response
        .ok_or("ssh-askpass callback omitted response field")?;
    output.write_all(answer.as_bytes())?;
    output.write_all(b"\n")?;
    output.flush()?;
    Ok(())
}

pub fn run(arguments: &[String]) -> Result<(), Box<dyn Error>> {
    let url = env::var(ASKPASS_URL_ENV)
        .map_err(|_| "CODEXHOST_SSH_ASKPASS_URL is required for ssh-askpass")?;
    let token = env::var(ASKPASS_TOKEN_ENV)
        .map_err(|_| "CODEXHOST_SSH_ASKPASS_TOKEN is required for ssh-askpass")?;
    let timeout_raw = env::var(ASKPASS_TIMEOUT_MS_ENV).ok();
    let timeout = parse_timeout_ms(timeout_raw.as_deref())?;
    let prompt = arguments.join(" ");
    let mut stdout = io::stdout().lock();
    execute_askpass(&url, &token, timeout, &prompt, &mut stdout)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;
    use std::net::TcpListener;
    use std::sync::mpsc;
    use std::thread;

    fn spawn_mock_server(
        response_bytes: Vec<u8>,
        delay: Duration,
    ) -> (String, mpsc::Receiver<String>, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx, rx) = mpsc::channel();
        let handle = thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buf = [0_u8; 4096];
                let count = stream.read(&mut buf).unwrap_or(0);
                let _ = tx.send(String::from_utf8_lossy(&buf[..count]).into_owned());
                if !delay.is_zero() {
                    thread::sleep(delay);
                }
                let _ = stream.write_all(&response_bytes);
            }
        });
        (format!("http://{addr}/api/ssh/askpass"), rx, handle)
    }

    #[test]
    fn rejects_non_loopback_urls_without_writing_stdout() {
        let mut out = Vec::new();
        for url in [
            "http://example.com:4400/api/ssh/askpass",
            "https://127.0.0.1:4400/api/ssh/askpass",
            "http://localhost:4400/api/ssh/askpass",
            "http://169.254.169.254:80/latest/meta-data",
            "http://127.0.0.2:4400/api/ssh/askpass",
            "http://user@127.0.0.1:4400/api/ssh/askpass",
        ] {
            let err = execute_askpass(
                url,
                "secret-token-value",
                Duration::from_secs(2),
                "Password: ",
                &mut out,
            )
            .unwrap_err();
            assert!(out.is_empty(), "stdout must stay empty on error");
            assert!(
                !err.to_string().contains("secret-token-value"),
                "error must never leak bearer token"
            );
        }
    }

    #[test]
    fn posts_prompt_and_writes_response_to_stdout() {
        let body = r#"{"ok":true,"response":"my-s3cr3t-pass"}"#;
        let http = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
            body.len(),
            body
        );
        let (url, rx, server) = spawn_mock_server(http.into_bytes(), Duration::ZERO);
        let mut out = Vec::new();
        execute_askpass(
            &url,
            "one-time-token",
            Duration::from_secs(5),
            "root@host's password: ",
            &mut out,
        )
        .unwrap();
        let captured = rx.recv_timeout(Duration::from_secs(2)).unwrap();
        server.join().unwrap();

        assert_eq!(out, b"my-s3cr3t-pass\n");
        assert!(captured.starts_with("POST /api/ssh/askpass HTTP/1.1\r\n"));
        assert!(captured.contains("Authorization: Bearer one-time-token\r\n"));
        assert!(captured.contains("Content-Type: application/json\r\n"));
        assert!(captured.ends_with(r#"{"prompt":"root@host's password: "}"#));
    }

    #[test]
    fn cancellation_and_non_200_fail_without_stdout_or_secret_leak() {
        let body = r#"{"ok":false,"error":"cancelled"}"#;
        let http = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
            body.len(),
            body
        );
        let (url, _rx, server) = spawn_mock_server(http.into_bytes(), Duration::ZERO);
        let mut out = Vec::new();
        let err = execute_askpass(
            &url,
            "secret-bearer-123",
            Duration::from_secs(5),
            "Password: ",
            &mut out,
        )
        .unwrap_err();
        server.join().unwrap();
        assert!(out.is_empty());
        assert!(!err.to_string().contains("secret-bearer-123"));

        let http_401 = b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n".to_vec();
        let (url, _rx, server) = spawn_mock_server(http_401, Duration::ZERO);
        let mut out = Vec::new();
        let err = execute_askpass(
            &url,
            "secret-bearer-456",
            Duration::from_secs(5),
            "Password: ",
            &mut out,
        )
        .unwrap_err();
        server.join().unwrap();
        assert!(out.is_empty());
        assert!(!err.to_string().contains("secret-bearer-456"));
    }

    #[test]
    fn timeout_fails_cleanly_without_stdout() {
        let http = b"HTTP/1.1 200 OK\r\nContent-Length: 26\r\n\r\n{\"ok\":true,\"response\":\"x\"}"
            .to_vec();
        let (url, _rx, server) = spawn_mock_server(http, Duration::from_millis(300));
        let mut out = Vec::new();
        let err = execute_askpass(
            &url,
            "secret-timeout-tok",
            Duration::from_millis(50),
            "Password: ",
            &mut out,
        )
        .unwrap_err();
        server.join().unwrap();
        assert!(out.is_empty());
        assert!(err.to_string().contains("timed out"));
        assert!(!err.to_string().contains("secret-timeout-tok"));
    }
}
