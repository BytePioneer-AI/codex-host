//! Minimal zero-dependency HTTP/1.1 client strictly restricted to loopback targets.
//!
//! Direct `TcpStream` connections bypass all proxy environment variables
//! (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, etc.), preventing unintended proxy
//! routing or SSRF when talking to local callbacks and the local Web service.

use std::fmt::{self, Display, Formatter};
use std::io::{self, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream};
use std::time::{Duration, Instant};

const MAX_HEADER_BYTES: usize = 64 * 1024;
const MAX_URL_BYTES: usize = 4096;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct StrictLoopbackUrl {
    pub addr: SocketAddr,
    pub host_header: String,
    pub path_and_query: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct LocalWebTarget {
    pub addrs: Vec<SocketAddr>,
    pub host_header: String,
    pub port: u16,
    pub local_token: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct HttpResponse {
    pub status: u16,
    pub body: Vec<u8>,
}

#[derive(Debug)]
pub(crate) enum HttpError {
    InvalidUrl(&'static str),
    InvalidHeaderValue(&'static str),
    TimedOut,
    Connect(io::Error),
    Io(io::Error),
    InvalidResponse(&'static str),
}

impl Display for HttpError {
    fn fmt(&self, formatter: &mut Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidUrl(reason) => write!(formatter, "invalid loopback URL: {reason}"),
            Self::InvalidHeaderValue(reason) => {
                write!(formatter, "invalid HTTP header value: {reason}")
            }
            Self::TimedOut => formatter.write_str("loopback HTTP request timed out"),
            Self::Connect(error) => write!(formatter, "loopback HTTP connect failed: {error}"),
            Self::Io(error) => write!(formatter, "loopback HTTP I/O failed: {error}"),
            Self::InvalidResponse(reason) => {
                write!(formatter, "invalid loopback HTTP response: {reason}")
            }
        }
    }
}

impl std::error::Error for HttpError {}

fn has_forbidden_url_chars(value: &str) -> bool {
    value
        .bytes()
        .any(|byte| byte <= 0x20 || byte == 0x7f || byte == b'#')
}

fn has_crlf_or_nul(value: &str) -> bool {
    value
        .bytes()
        .any(|byte| matches!(byte, b'\r' | b'\n' | b'\0'))
}

/// Strictly validates `http://127.0.0.1:<port>/...` or `http://[::1]:<port>/...`.
///
/// Rejects hostnames (including `localhost`), non-loopback IPs, alternative loopback
/// notations, credentials, fragments, control characters, and zero ports.
pub(crate) fn parse_strict_loopback_url(raw: &str) -> Result<StrictLoopbackUrl, HttpError> {
    if raw.is_empty() || raw.len() > MAX_URL_BYTES {
        return Err(HttpError::InvalidUrl("URL is empty or exceeds size limit"));
    }
    if has_forbidden_url_chars(raw) {
        return Err(HttpError::InvalidUrl(
            "URL contains forbidden control characters, whitespace, or fragment",
        ));
    }
    let rest = raw
        .strip_prefix("http://")
        .ok_or(HttpError::InvalidUrl("URL must use http:// scheme"))?;
    let (authority, path_rest) = rest.split_once('/').ok_or(HttpError::InvalidUrl(
        "URL must include a path starting with /",
    ))?;
    if authority.contains('@') {
        return Err(HttpError::InvalidUrl("URL must not contain credentials"));
    }
    let addr = authority.parse::<SocketAddr>().map_err(|_| {
        HttpError::InvalidUrl("URL authority must be 127.0.0.1:<port> or [::1]:<port>")
    })?;
    if addr.port() == 0 {
        return Err(HttpError::InvalidUrl("URL port must be non-zero"));
    }
    let canonical_authority = match addr.ip() {
        IpAddr::V4(ip) if ip == Ipv4Addr::LOCALHOST => format!("127.0.0.1:{}", addr.port()),
        IpAddr::V6(ip) if ip == Ipv6Addr::LOCALHOST => format!("[::1]:{}", addr.port()),
        _ => {
            return Err(HttpError::InvalidUrl("URL host must be 127.0.0.1 or [::1]"));
        }
    };
    if authority != canonical_authority {
        return Err(HttpError::InvalidUrl(
            "URL authority must be canonical 127.0.0.1:<port> or [::1]:<port>",
        ));
    }
    Ok(StrictLoopbackUrl {
        addr,
        host_header: canonical_authority,
        path_and_query: format!("/{path_rest}"),
    })
}

/// Parses `web-service-ready.json`'s `loginUrl` (`http://127.0.0.1:<port>/?token=...`,
/// `http://[::1]:<port>/?token=...`, or `http://localhost:<port>/?token=...`).
pub(crate) fn parse_local_web_login_url(raw: &str) -> Result<LocalWebTarget, HttpError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_URL_BYTES {
        return Err(HttpError::InvalidUrl(
            "loginUrl is empty or exceeds size limit",
        ));
    }
    if has_forbidden_url_chars(trimmed) {
        return Err(HttpError::InvalidUrl(
            "loginUrl contains forbidden characters",
        ));
    }
    let rest = trimmed
        .strip_prefix("http://")
        .ok_or(HttpError::InvalidUrl("loginUrl must use http://"))?;
    let (authority, path_and_query) = rest
        .split_once('/')
        .ok_or(HttpError::InvalidUrl("loginUrl must include a root path"))?;
    if authority.contains('@') {
        return Err(HttpError::InvalidUrl(
            "loginUrl must not contain credentials",
        ));
    }
    let (addrs, host_header, port) = if let Ok(addr) = authority.parse::<SocketAddr>() {
        if addr.port() == 0 {
            return Err(HttpError::InvalidUrl("loginUrl port must be non-zero"));
        }
        let canonical = match addr.ip() {
            IpAddr::V4(ip) if ip == Ipv4Addr::LOCALHOST => format!("127.0.0.1:{}", addr.port()),
            IpAddr::V6(ip) if ip == Ipv6Addr::LOCALHOST => format!("[::1]:{}", addr.port()),
            _ => {
                return Err(HttpError::InvalidUrl(
                    "loginUrl must target a loopback address",
                ));
            }
        };
        if authority != canonical {
            return Err(HttpError::InvalidUrl(
                "loginUrl authority must be canonical loopback",
            ));
        }
        (vec![addr], canonical, addr.port())
    } else if let Some((host, port_text)) = authority.rsplit_once(':')
        && host.eq_ignore_ascii_case("localhost")
    {
        let port = port_text
            .parse::<u16>()
            .ok()
            .filter(|port| *port != 0)
            .ok_or(HttpError::InvalidUrl("loginUrl port is invalid"))?;
        (
            vec![
                SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), port),
                SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), port),
            ],
            format!("localhost:{port}"),
            port,
        )
    } else {
        return Err(HttpError::InvalidUrl(
            "loginUrl must target 127.0.0.1, [::1], or localhost with an explicit port",
        ));
    };

    let (path, query) = path_and_query.split_once('?').ok_or(HttpError::InvalidUrl(
        "loginUrl does not contain a local authentication token",
    ))?;
    if !path.is_empty() {
        return Err(HttpError::InvalidUrl("loginUrl must target the root path"));
    }
    let local_token = query
        .split('&')
        .find_map(|pair| pair.strip_prefix("token="))
        .filter(|value| !value.is_empty())
        .ok_or(HttpError::InvalidUrl(
            "loginUrl does not contain a local authentication token",
        ))?;
    if has_crlf_or_nul(local_token) {
        return Err(HttpError::InvalidHeaderValue(
            "local token contains forbidden characters",
        ));
    }

    Ok(LocalWebTarget {
        addrs,
        host_header,
        port,
        local_token: local_token.to_owned(),
    })
}

pub(crate) struct LoopbackHttpRequest<'a> {
    pub addrs: &'a [SocketAddr],
    pub host_header: &'a str,
    pub method: &'a str,
    pub path_and_query: &'a str,
    pub bearer_token: Option<&'a str>,
    pub body: Option<&'a [u8]>,
    pub timeout: Duration,
    pub max_body_bytes: usize,
}

pub(crate) fn request(req: &LoopbackHttpRequest<'_>) -> Result<HttpResponse, HttpError> {
    if req.addrs.is_empty() {
        return Err(HttpError::InvalidUrl("no loopback address to connect to"));
    }
    if has_crlf_or_nul(req.host_header)
        || has_crlf_or_nul(req.method)
        || has_crlf_or_nul(req.path_and_query)
    {
        return Err(HttpError::InvalidHeaderValue(
            "request line or host header contains forbidden characters",
        ));
    }
    if let Some(token) = req.bearer_token
        && (token.is_empty() || has_crlf_or_nul(token))
    {
        return Err(HttpError::InvalidHeaderValue(
            "bearer token is empty or contains forbidden characters",
        ));
    }

    let deadline = Instant::now() + req.timeout;
    let mut stream = connect_loopback(req.addrs, deadline)?;
    let _ = stream.set_nodelay(true);

    let mut request_bytes = Vec::with_capacity(256 + req.body.map_or(0, <[u8]>::len));
    request_bytes.extend_from_slice(req.method.as_bytes());
    request_bytes.extend_from_slice(b" ");
    request_bytes.extend_from_slice(req.path_and_query.as_bytes());
    request_bytes.extend_from_slice(b" HTTP/1.1\r\nHost: ");
    request_bytes.extend_from_slice(req.host_header.as_bytes());
    request_bytes.extend_from_slice(b"\r\n");
    if let Some(token) = req.bearer_token {
        request_bytes.extend_from_slice(b"Authorization: Bearer ");
        request_bytes.extend_from_slice(token.as_bytes());
        request_bytes.extend_from_slice(b"\r\n");
    }
    if let Some(payload) = req.body {
        request_bytes.extend_from_slice(b"Content-Type: application/json\r\nContent-Length: ");
        request_bytes.extend_from_slice(payload.len().to_string().as_bytes());
        request_bytes.extend_from_slice(b"\r\n");
    }
    request_bytes.extend_from_slice(b"Connection: close\r\n\r\n");
    if let Some(payload) = req.body {
        request_bytes.extend_from_slice(payload);
    }

    write_all_with_deadline(&mut stream, &request_bytes, deadline)?;
    read_http_response(&mut stream, deadline, req.max_body_bytes)
}

fn remaining_timeout(deadline: Instant) -> Result<Duration, HttpError> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        Err(HttpError::TimedOut)
    } else {
        Ok(remaining)
    }
}

fn connect_loopback(addrs: &[SocketAddr], deadline: Instant) -> Result<TcpStream, HttpError> {
    let mut last_error: Option<io::Error> = None;
    for addr in addrs {
        let remaining = remaining_timeout(deadline)?;
        match TcpStream::connect_timeout(addr, remaining) {
            Ok(stream) => return Ok(stream),
            Err(error) if is_timeout_error(&error) => return Err(HttpError::TimedOut),
            Err(error) => last_error = Some(error),
        }
    }
    Err(HttpError::Connect(last_error.unwrap_or_else(|| {
        io::Error::new(io::ErrorKind::NotConnected, "failed to connect")
    })))
}

fn is_timeout_error(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
    )
}

fn write_all_with_deadline(
    stream: &mut TcpStream,
    mut bytes: &[u8],
    deadline: Instant,
) -> Result<(), HttpError> {
    while !bytes.is_empty() {
        let remaining = remaining_timeout(deadline)?;
        stream
            .set_write_timeout(Some(remaining))
            .map_err(HttpError::Io)?;
        match stream.write(bytes) {
            Ok(0) => {
                return Err(HttpError::Io(io::Error::new(
                    io::ErrorKind::WriteZero,
                    "connection closed while writing request",
                )));
            }
            Ok(written) => bytes = &bytes[written..],
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) if is_timeout_error(&error) => return Err(HttpError::TimedOut),
            Err(error) => return Err(HttpError::Io(error)),
        }
    }
    stream.flush().map_err(HttpError::Io)?;
    Ok(())
}

fn read_chunk_with_deadline(
    stream: &mut TcpStream,
    buffer: &mut [u8],
    deadline: Instant,
) -> Result<usize, HttpError> {
    loop {
        let remaining = remaining_timeout(deadline)?;
        stream
            .set_read_timeout(Some(remaining))
            .map_err(HttpError::Io)?;
        match stream.read(buffer) {
            Ok(count) => return Ok(count),
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) if is_timeout_error(&error) => return Err(HttpError::TimedOut),
            Err(error) => return Err(HttpError::Io(error)),
        }
    }
}

fn find_subsequence(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

fn read_http_response(
    stream: &mut TcpStream,
    deadline: Instant,
    max_body_bytes: usize,
) -> Result<HttpResponse, HttpError> {
    let mut raw = Vec::new();
    let mut temp = [0_u8; 4096];
    let header_end = loop {
        if let Some(position) = find_subsequence(&raw, b"\r\n\r\n") {
            break position;
        }
        if raw.len() > MAX_HEADER_BYTES {
            return Err(HttpError::InvalidResponse("response headers exceed limit"));
        }
        let count = read_chunk_with_deadline(stream, &mut temp, deadline)?;
        if count == 0 {
            return Err(HttpError::InvalidResponse(
                "unexpected EOF before end of HTTP headers",
            ));
        }
        raw.extend_from_slice(&temp[..count]);
    };

    let header_text = std::str::from_utf8(&raw[..header_end])
        .map_err(|_| HttpError::InvalidResponse("response headers are not valid UTF-8"))?;
    let mut lines = header_text.split("\r\n");
    let status_line = lines
        .next()
        .ok_or(HttpError::InvalidResponse("missing HTTP status line"))?;
    let status = parse_status_line(status_line)?;

    let mut chunked = false;
    let mut content_length: Option<usize> = None;
    for line in lines {
        if line.is_empty() {
            continue;
        }
        let (name, value) = line
            .split_once(':')
            .ok_or(HttpError::InvalidResponse("malformed HTTP header line"))?;
        let name = name.trim();
        let value = value.trim();
        if name.eq_ignore_ascii_case("transfer-encoding") {
            if value
                .split(',')
                .any(|part| part.trim().eq_ignore_ascii_case("chunked"))
            {
                chunked = true;
            }
        } else if name.eq_ignore_ascii_case("content-length") {
            let parsed = value
                .parse::<usize>()
                .map_err(|_| HttpError::InvalidResponse("invalid Content-Length header"))?;
            if let Some(existing) = content_length
                && existing != parsed
            {
                return Err(HttpError::InvalidResponse(
                    "conflicting Content-Length headers",
                ));
            }
            content_length = Some(parsed);
        }
    }

    let initial_body = raw.split_off(header_end + 4);
    let body = if chunked {
        read_chunked_body(stream, initial_body, deadline, max_body_bytes)?
    } else if let Some(expected_len) = content_length {
        if expected_len > max_body_bytes {
            return Err(HttpError::InvalidResponse("response body exceeds limit"));
        }
        read_exact_body(stream, initial_body, expected_len, deadline)?
    } else {
        read_eof_body(stream, initial_body, deadline, max_body_bytes)?
    };

    Ok(HttpResponse { status, body })
}

fn parse_status_line(line: &str) -> Result<u16, HttpError> {
    let mut parts = line.split_ascii_whitespace();
    let version = parts
        .next()
        .ok_or(HttpError::InvalidResponse("empty HTTP status line"))?;
    if !matches!(version, "HTTP/1.1" | "HTTP/1.0") {
        return Err(HttpError::InvalidResponse("unsupported HTTP version"));
    }
    let code = parts
        .next()
        .ok_or(HttpError::InvalidResponse("missing HTTP status code"))?;
    if code.len() != 3 || !code.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(HttpError::InvalidResponse("invalid HTTP status code"));
    }
    code.parse::<u16>()
        .map_err(|_| HttpError::InvalidResponse("invalid HTTP status code"))
}

fn read_exact_body(
    stream: &mut TcpStream,
    mut buffer: Vec<u8>,
    expected_len: usize,
    deadline: Instant,
) -> Result<Vec<u8>, HttpError> {
    let mut temp = [0_u8; 4096];
    while buffer.len() < expected_len {
        let needed = (expected_len - buffer.len()).min(temp.len());
        let count = read_chunk_with_deadline(stream, &mut temp[..needed], deadline)?;
        if count == 0 {
            return Err(HttpError::InvalidResponse(
                "unexpected EOF while reading response body",
            ));
        }
        buffer.extend_from_slice(&temp[..count]);
    }
    buffer.truncate(expected_len);
    Ok(buffer)
}

fn read_eof_body(
    stream: &mut TcpStream,
    mut buffer: Vec<u8>,
    deadline: Instant,
    max_body_bytes: usize,
) -> Result<Vec<u8>, HttpError> {
    if buffer.len() > max_body_bytes {
        return Err(HttpError::InvalidResponse("response body exceeds limit"));
    }
    let mut temp = [0_u8; 4096];
    loop {
        let count = read_chunk_with_deadline(stream, &mut temp, deadline)?;
        if count == 0 {
            return Ok(buffer);
        }
        if buffer.len().saturating_add(count) > max_body_bytes {
            return Err(HttpError::InvalidResponse("response body exceeds limit"));
        }
        buffer.extend_from_slice(&temp[..count]);
    }
}

fn read_chunked_body(
    stream: &mut TcpStream,
    mut pending: Vec<u8>,
    deadline: Instant,
    max_body_bytes: usize,
) -> Result<Vec<u8>, HttpError> {
    let mut decoded = Vec::new();
    let mut cursor = 0_usize;
    let mut temp = [0_u8; 4096];

    let fill_until = |stream: &mut TcpStream,
                      pending: &mut Vec<u8>,
                      cursor: &mut usize,
                      needed: usize,
                      temp: &mut [u8]|
     -> Result<(), HttpError> {
        if *cursor > 0 && pending.len() - *cursor < needed {
            pending.drain(..*cursor);
            *cursor = 0;
        }
        while pending.len() - *cursor < needed {
            let count = read_chunk_with_deadline(stream, temp, deadline)?;
            if count == 0 {
                return Err(HttpError::InvalidResponse(
                    "unexpected EOF inside chunked response",
                ));
            }
            pending.extend_from_slice(&temp[..count]);
            if pending.len() - *cursor > max_body_bytes.saturating_add(MAX_HEADER_BYTES) {
                return Err(HttpError::InvalidResponse("chunked response exceeds limit"));
            }
        }
        Ok(())
    };

    loop {
        let line_end = loop {
            if let Some(offset) = find_subsequence(&pending[cursor..], b"\r\n") {
                break cursor + offset;
            }
            if pending.len() - cursor > 1024 {
                return Err(HttpError::InvalidResponse("chunk size line is too long"));
            }
            let count = read_chunk_with_deadline(stream, &mut temp, deadline)?;
            if count == 0 {
                return Err(HttpError::InvalidResponse(
                    "unexpected EOF reading chunk size",
                ));
            }
            pending.extend_from_slice(&temp[..count]);
        };

        let size_line = std::str::from_utf8(&pending[cursor..line_end])
            .map_err(|_| HttpError::InvalidResponse("chunk size line is not UTF-8"))?;
        let hex_size = size_line.split(';').next().unwrap_or("").trim();
        let chunk_size = usize::from_str_radix(hex_size, 16)
            .map_err(|_| HttpError::InvalidResponse("invalid chunk size"))?;
        cursor = line_end + 2;

        if chunk_size == 0 {
            return Ok(decoded);
        }
        if decoded.len().saturating_add(chunk_size) > max_body_bytes {
            return Err(HttpError::InvalidResponse("response body exceeds limit"));
        }

        fill_until(stream, &mut pending, &mut cursor, chunk_size + 2, &mut temp)?;
        decoded.extend_from_slice(&pending[cursor..cursor + chunk_size]);
        if &pending[cursor + chunk_size..cursor + chunk_size + 2] != b"\r\n" {
            return Err(HttpError::InvalidResponse("missing CRLF after chunk data"));
        }
        cursor += chunk_size + 2;
        if cursor >= 8192 {
            pending.drain(..cursor);
            cursor = 0;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::thread;

    #[test]
    fn strict_loopback_url_accepts_ipv4_and_ipv6_loopback_only() {
        let v4 = parse_strict_loopback_url("http://127.0.0.1:4400/api/ssh/askpass?id=1").unwrap();
        assert_eq!(v4.addr, "127.0.0.1:4400".parse::<SocketAddr>().unwrap());
        assert_eq!(v4.host_header, "127.0.0.1:4400");
        assert_eq!(v4.path_and_query, "/api/ssh/askpass?id=1");

        let v6 = parse_strict_loopback_url("http://[::1]:55123/askpass").unwrap();
        assert_eq!(v6.addr, "[::1]:55123".parse::<SocketAddr>().unwrap());
        assert_eq!(v6.host_header, "[::1]:55123");
        assert_eq!(v6.path_and_query, "/askpass");

        for rejected in [
            "",
            "https://127.0.0.1:4400/askpass",
            "http://localhost:4400/askpass",
            "http://127.0.0.2:4400/askpass",
            "http://0.0.0.0:4400/askpass",
            "http://169.254.169.254:80/latest/meta-data",
            "http://example.com:4400/askpass",
            "http://user@127.0.0.1:4400/askpass",
            "http://127.0.0.1:0/askpass",
            "http://127.0.0.1/askpass",
            "http://127.0.0.1:4400",
            "http://127.0.0.1:4400/askpass#frag",
            "http://127.0.0.1:4400/askpass\r\nX-Injected: 1",
            "http://[::ffff:127.0.0.1]:4400/askpass",
            "http://[0:0:0:0:0:0:0:1]:4400/askpass",
            "file:///etc/passwd",
        ] {
            assert!(
                parse_strict_loopback_url(rejected).is_err(),
                "expected rejection for {rejected:?}"
            );
        }
    }

    #[test]
    fn local_web_login_url_extracts_port_and_local_token() {
        let parsed =
            parse_local_web_login_url("http://127.0.0.1:4400/?token=local-secret").unwrap();
        assert_eq!(parsed.port, 4400);
        assert_eq!(parsed.host_header, "127.0.0.1:4400");
        assert_eq!(parsed.local_token, "local-secret");

        let v6 =
            parse_local_web_login_url("http://[::1]:4401/?foo=1&token=v6-secret&bar=2").unwrap();
        assert_eq!(v6.port, 4401);
        assert_eq!(v6.local_token, "v6-secret");

        let localhost = parse_local_web_login_url("http://localhost:4402/?token=lh").unwrap();
        assert_eq!(localhost.port, 4402);
        assert_eq!(localhost.addrs.len(), 2);

        for rejected in [
            "http://192.168.1.5:4400/?token=abc",
            "http://127.0.0.1:4400/",
            "http://127.0.0.1:4400/?token=",
            "https://127.0.0.1:4400/?token=abc",
            "http://127.0.0.1:4400/sub?token=abc",
        ] {
            assert!(
                parse_local_web_login_url(rejected).is_err(),
                "expected rejection for {rejected:?}"
            );
        }
    }

    #[test]
    fn decodes_chunked_and_content_length_responses() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut req = [0_u8; 1024];
            let _ = stream.read(&mut req);
            stream
                .write_all(
                    b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n7\r\n{\"ok\":t\r\n5;ext=1\r\nrue}\n\r\n0\r\n\r\n",
                )
                .unwrap();
        });

        let host_header = addr.to_string();
        let response = request(&LoopbackHttpRequest {
            addrs: &[addr],
            host_header: &host_header,
            method: "GET",
            path_and_query: "/chunked",
            bearer_token: Some("tok"),
            body: None,
            timeout: Duration::from_secs(5),
            max_body_bytes: 1024,
        })
        .unwrap();
        server.join().unwrap();
        assert_eq!(response.status, 200);
        assert_eq!(response.body, b"{\"ok\":true}\n");
    }
}
