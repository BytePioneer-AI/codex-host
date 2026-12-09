/**
 * Protocol-safe streaming HTTP/1.x header rewriter for locally forwarded remote Peer connections.
 *
 * Rewrites loopback port mappings across Keep-Alive, chunked, HEAD, 1xx, and 204/304 exchanges,
 * strips iframe-blocking headers (`X-Frame-Options` and CSP `frame-ancestors`) on downstream
 * responses, and switches cleanly to raw byte passthrough on `Upgrade`/`101`/`CONNECT` or
 * non-HTTP streams (such as TLS or raw TCP).
 */

const HEADER_TERMINATOR = Buffer.from("\r\n\r\n", "latin1");
const LINE_BREAK = Buffer.from("\r\n", "latin1");
const MAX_HEADER_BLOCK_BYTES = 64 * 1024;
const MAX_CHUNK_HEADER_BYTES = 4 * 1024;

const HTTP_REQUEST_PREFIXES = [
  "GET ",
  "POST ",
  "PUT ",
  "DELETE ",
  "PATCH ",
  "HEAD ",
  "OPTIONS ",
  "CONNECT ",
  "TRACE ",
] as const;

const MAX_REQUEST_PREFIX_LENGTH = 8;
const HTTP_RESPONSE_PREFIX = "HTTP/1.";

export interface PortMapEntry {
  readonly localPort: number;
  readonly remotePort: number;
  readonly remoteHost?: string;
}

function normalizeLoopbackHost(host: string): string {
  const lower = host.toLowerCase();
  if (lower === "::1" || lower === "[::1]") return "[::1]";
  return lower;
}

function hostsMatch(entryHost: string | undefined, candidateHost: string): boolean {
  if (entryHost === undefined) return false;
  return normalizeLoopbackHost(entryHost) === normalizeLoopbackHost(candidateHost);
}

function isLoopbackAuthorityHost(host: string): boolean {
  const lower = host.toLowerCase();
  return (
    lower === "localhost" ||
    lower === "127.0.0.1" ||
    lower === "[::1]" ||
    lower.endsWith(".localhost")
  );
}

function schemeDefaultPort(scheme: string): number {
  return scheme.toLowerCase() === "https" ? 443 : 80;
}

function formatLoopbackOrigin(scheme: string, host: string, port: number): string {
  return port === schemeDefaultPort(scheme) ? `${scheme}://${host}` : `${scheme}://${host}:${port}`;
}

function formatLoopbackHostHeader(host: string, port: number): string {
  return port === 80 ? host : `${host}:${port}`;
}

const LOOPBACK_HOST_PATTERN = /^((?:\[::1\]|[a-z0-9.-]+))(?::(\d+))?$/iu;
const EXACT_ORIGIN_PATTERN = /^(https?):\/\/((?:\[::1\]|[a-z0-9.-]+))(?::(\d+))?$/iu;
const URL_PREFIX_PATTERN = /^(https?):\/\/((?:\[::1\]|[a-z0-9.-]+))(?::(\d+))?(?=$|[/?#])/iu;

function rewriteUpstreamHost(value: string, localPort: number, remotePort: number): string {
  if (localPort === remotePort) return value;
  const match = LOOPBACK_HOST_PATTERN.exec(value.trim());
  if (!match) return value;
  const [, host, portText] = match;
  if (!host || !isLoopbackAuthorityHost(host)) return value;
  const parsedPort = portText ? Number(portText) : 80;
  if (parsedPort !== localPort) return value;
  return formatLoopbackHostHeader(host, remotePort);
}

function rewriteLoopbackUrlPort(
  value: string,
  mappings: readonly PortMapEntry[],
  direction: "to-remote" | "to-local",
  prefixOnly: boolean,
  preferredEntry?: PortMapEntry,
): string {
  const trimmed = value.trim();
  const match = (prefixOnly ? URL_PREFIX_PATTERN : EXACT_ORIGIN_PATTERN).exec(trimmed);
  if (!match) return value;
  const [matched, scheme, host, portText] = match;
  if (!scheme || !host || !isLoopbackAuthorityHost(host)) return value;
  const port = portText ? Number(portText) : schemeDefaultPort(scheme);
  const normalizedHost = normalizeLoopbackHost(host);

  let mapping: PortMapEntry | undefined;
  if (direction === "to-remote") {
    mapping = mappings.find(
      (entry) => entry.localPort === port && entry.localPort !== entry.remotePort,
    );
  } else {
    const candidates = mappings.filter(
      (entry) =>
        entry.remotePort === port &&
        (entry.localPort !== entry.remotePort || normalizedHost === "[::1]"),
    );
    if (
      preferredEntry !== undefined &&
      preferredEntry.remotePort === port &&
      (preferredEntry.localPort !== preferredEntry.remotePort || normalizedHost === "[::1]") &&
      (preferredEntry.remoteHost === undefined ||
        hostsMatch(preferredEntry.remoteHost, host) ||
        normalizeLoopbackHost(preferredEntry.remoteHost) === "localhost")
    ) {
      mapping = preferredEntry;
    } else {
      mapping =
        candidates.find((entry) => hostsMatch(entry.remoteHost, host)) ??
        candidates.find((entry) => entry.remoteHost === "localhost") ??
        candidates[0];
    }
  }
  if (!mapping) return value;
  const targetPort = direction === "to-remote" ? mapping.remotePort : mapping.localPort;
  // Hub forward listeners bind 127.0.0.1 only, so IPv6 loopback response URLs must target 127.0.0.1.
  const targetHost = direction === "to-local" && normalizedHost === "[::1]" ? "127.0.0.1" : host;
  if (targetPort === port && targetHost === host) return value;
  const rewrittenOrigin = formatLoopbackOrigin(scheme, targetHost, targetPort);
  return prefixOnly ? rewrittenOrigin + trimmed.slice(matched.length) : rewrittenOrigin;
}

/**
 * Strip `frame-ancestors` directives from a `Content-Security-Policy` header value while
 * preserving all other CSP directives and policies. Returns `undefined` when nothing remains.
 */
export function stripEmbedBlockingCsp(value: string): string | undefined {
  const keptPolicies: string[] = [];
  for (const rawPolicy of value.split(",")) {
    const keptDirectives: string[] = [];
    for (const rawDirective of rawPolicy.split(";")) {
      const directive = rawDirective.trim();
      if (directive === "") continue;
      const directiveName = directive.split(/\s+/u, 1)[0]?.toLowerCase() ?? "";
      if (directiveName === "frame-ancestors") continue;
      keptDirectives.push(directive);
    }
    if (keptDirectives.length > 0) {
      keptPolicies.push(keptDirectives.join("; "));
    }
  }
  return keptPolicies.length > 0 ? keptPolicies.join(", ") : undefined;
}

function hasHeaderToken(value: string, expectedLower: string): boolean {
  return value
    .toLowerCase()
    .split(",")
    .some((token) => token.trim() === expectedLower);
}

export interface RewrittenHttpRequestHead {
  readonly head: Buffer;
  readonly method: string;
  readonly upgrade: boolean;
  readonly chunked: boolean;
  readonly contentLength: number | null;
  readonly hasUnknownTransferEncoding: boolean;
}

export function rewriteHttpRequestHead(
  rawHead: Buffer,
  localPort: number,
  remotePort: number,
  mappings: readonly PortMapEntry[],
): RewrittenHttpRequestHead {
  const lines = rawHead.toString("latin1").split("\r\n");
  const requestLine = lines[0] ?? "";
  const method = requestLine.split(" ", 1)[0] ?? "";

  let upgrade = method === "CONNECT";
  let chunked = false;
  let hasTransferEncoding = false;
  let contentLength: number | null = null;

  const rewrittenLines: string[] = [requestLine];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    const colon = line.indexOf(":");
    if (colon <= 0) {
      rewrittenLines.push(line);
      continue;
    }
    const name = line.slice(0, colon);
    const lower = name.toLowerCase();
    const trimmed = line.slice(colon + 1).trim();

    if (lower === "upgrade" && trimmed.length > 0) {
      upgrade = true;
    } else if (lower === "connection" && hasHeaderToken(trimmed, "upgrade")) {
      upgrade = true;
    } else if (lower === "transfer-encoding") {
      hasTransferEncoding = true;
      if (hasHeaderToken(trimmed, "chunked")) chunked = true;
    } else if (lower === "content-length") {
      const parsed = Number(trimmed);
      if (/^\d+$/u.test(trimmed) && Number.isSafeInteger(parsed)) contentLength = parsed;
    }

    let updated = trimmed;
    if (lower === "host") {
      updated = rewriteUpstreamHost(trimmed, localPort, remotePort);
    } else if (lower === "origin") {
      updated = rewriteLoopbackUrlPort(trimmed, mappings, "to-remote", false);
    } else if (lower === "referer") {
      updated = rewriteLoopbackUrlPort(trimmed, mappings, "to-remote", true);
    }

    rewrittenLines.push(updated === trimmed ? line : `${name}: ${updated}`);
  }

  return {
    head: Buffer.from(`${rewrittenLines.join("\r\n")}\r\n\r\n`, "latin1"),
    method,
    upgrade,
    chunked,
    contentLength,
    hasUnknownTransferEncoding: hasTransferEncoding && !chunked,
  };
}

export interface RewrittenHttpResponseHead {
  readonly head: Buffer;
  readonly status: number;
  readonly chunked: boolean;
  readonly contentLength: number | null;
  readonly hasUnknownTransferEncoding: boolean;
}

export function rewriteHttpResponseHead(
  rawHead: Buffer,
  mappings: readonly PortMapEntry[],
  preferredEntry?: PortMapEntry,
): RewrittenHttpResponseHead {
  const lines = rawHead.toString("latin1").split("\r\n");
  const statusLine = lines[0] ?? "";
  const statusMatch = /^HTTP\/1\.\d\s+(\d{3})/u.exec(statusLine);
  const status = statusMatch ? Number(statusMatch[1]) : 0;

  let chunked = false;
  let hasTransferEncoding = false;
  let contentLength: number | null = null;

  const rewrittenLines: string[] = [statusLine];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    const colon = line.indexOf(":");
    if (colon <= 0) {
      rewrittenLines.push(line);
      continue;
    }
    const name = line.slice(0, colon);
    const lower = name.toLowerCase();
    const trimmed = line.slice(colon + 1).trim();

    if (lower === "transfer-encoding") {
      hasTransferEncoding = true;
      if (hasHeaderToken(trimmed, "chunked")) chunked = true;
    } else if (lower === "content-length") {
      const parsed = Number(trimmed);
      if (/^\d+$/u.test(trimmed) && Number.isSafeInteger(parsed)) contentLength = parsed;
    }

    if (lower === "x-frame-options") {
      continue;
    }
    if (lower === "content-security-policy" || lower === "content-security-policy-report-only") {
      const cleaned = stripEmbedBlockingCsp(trimmed);
      if (cleaned === undefined) continue;
      rewrittenLines.push(cleaned === trimmed ? line : `${name}: ${cleaned}`);
      continue;
    }

    let updated = trimmed;
    if (lower === "access-control-allow-origin") {
      updated = rewriteLoopbackUrlPort(trimmed, mappings, "to-local", false, preferredEntry);
    } else if (lower === "location") {
      updated = rewriteLoopbackUrlPort(trimmed, mappings, "to-local", true, preferredEntry);
    }

    rewrittenLines.push(updated === trimmed ? line : `${name}: ${updated}`);
  }

  return {
    head: Buffer.from(`${rewrittenLines.join("\r\n")}\r\n\r\n`, "latin1"),
    status,
    chunked,
    contentLength,
    hasUnknownTransferEncoding: hasTransferEncoding && !chunked,
  };
}

type DetectionVerdict = "match" | "mismatch" | "incomplete";

function detectHttpRequestPrefix(buf: Buffer): DetectionVerdict {
  const sample = buf
    .subarray(0, Math.min(buf.length, MAX_REQUEST_PREFIX_LENGTH))
    .toString("latin1");
  let partial = false;
  for (const prefix of HTTP_REQUEST_PREFIXES) {
    if (sample.startsWith(prefix)) return "match";
    if (prefix.startsWith(sample)) partial = true;
  }
  return partial ? "incomplete" : "mismatch";
}

function detectHttpResponsePrefix(buf: Buffer): DetectionVerdict {
  const sample = buf
    .subarray(0, Math.min(buf.length, HTTP_RESPONSE_PREFIX.length))
    .toString("latin1");
  if (sample.startsWith(HTTP_RESPONSE_PREFIX)) return "match";
  if (HTTP_RESPONSE_PREFIX.startsWith(sample)) return "incomplete";
  return "mismatch";
}

type FramingState =
  | { kind: "detect" }
  | { kind: "headers" }
  | { kind: "fixed"; remaining: number }
  | { kind: "chunk-size" }
  | { kind: "chunk-body"; remaining: number }
  | { kind: "chunk-trailers" }
  | { kind: "passthrough" };

class HalfStreamRewriter {
  private state: FramingState = { kind: "detect" };
  private pending: Buffer = Buffer.alloc(0);

  constructor(
    private readonly detectPrefix: (buf: Buffer) => DetectionVerdict,
    private readonly transformHead: (rawHead: Buffer) => { head: Buffer; next: FramingState },
  ) {}

  push(chunk: Uint8Array): Buffer[] {
    if (chunk.byteLength === 0) return [];
    const incoming = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    if (this.state.kind === "passthrough") return [incoming];

    this.pending = this.pending.length === 0 ? incoming : Buffer.concat([this.pending, incoming]);
    const output: Buffer[] = [];

    while (this.pending.length > 0) {
      if (this.state.kind === "passthrough") {
        output.push(this.pending);
        this.pending = Buffer.alloc(0);
        break;
      }

      if (this.state.kind === "detect") {
        const verdict = this.detectPrefix(this.pending);
        if (verdict === "incomplete") break;
        this.state = verdict === "match" ? { kind: "headers" } : { kind: "passthrough" };
        continue;
      }

      if (this.state.kind === "headers") {
        const end = this.pending.indexOf(HEADER_TERMINATOR);
        if (end === -1) {
          if (this.pending.length > MAX_HEADER_BLOCK_BYTES) {
            this.state = { kind: "passthrough" };
            continue;
          }
          break;
        }
        if (end > MAX_HEADER_BLOCK_BYTES) {
          this.state = { kind: "passthrough" };
          continue;
        }
        const rawHead = this.pending.subarray(0, end);
        this.pending = this.pending.subarray(end + HEADER_TERMINATOR.length);
        const { head, next } = this.transformHead(rawHead);
        output.push(head);
        this.state = next;
        continue;
      }

      if (this.state.kind === "fixed") {
        const take = Math.min(this.state.remaining, this.pending.length);
        output.push(this.pending.subarray(0, take));
        this.pending = this.pending.subarray(take);
        this.state.remaining -= take;
        if (this.state.remaining === 0) this.state = { kind: "detect" };
        continue;
      }

      if (this.state.kind === "chunk-size") {
        const lineEnd = this.pending.indexOf(LINE_BREAK);
        if (lineEnd === -1) {
          if (this.pending.length > MAX_CHUNK_HEADER_BYTES) {
            this.state = { kind: "passthrough" };
            continue;
          }
          break;
        }
        const lineText = this.pending.subarray(0, lineEnd).toString("latin1");
        const hexSize = lineText.split(";", 1)[0]?.trim() ?? "";
        if (!/^[0-9a-f]+$/iu.test(hexSize)) {
          this.state = { kind: "passthrough" };
          continue;
        }
        const size = Number.parseInt(hexSize, 16);
        if (!Number.isSafeInteger(size) || size < 0) {
          this.state = { kind: "passthrough" };
          continue;
        }
        const lineBytes = this.pending.subarray(0, lineEnd + LINE_BREAK.length);
        this.pending = this.pending.subarray(lineEnd + LINE_BREAK.length);
        output.push(lineBytes);
        this.state =
          size === 0
            ? { kind: "chunk-trailers" }
            : { kind: "chunk-body", remaining: size + LINE_BREAK.length };
        continue;
      }

      if (this.state.kind === "chunk-body") {
        const take = Math.min(this.state.remaining, this.pending.length);
        output.push(this.pending.subarray(0, take));
        this.pending = this.pending.subarray(take);
        this.state.remaining -= take;
        if (this.state.remaining === 0) this.state = { kind: "chunk-size" };
        continue;
      }

      if (this.state.kind === "chunk-trailers") {
        const lineEnd = this.pending.indexOf(LINE_BREAK);
        if (lineEnd === -1) {
          if (this.pending.length > MAX_HEADER_BLOCK_BYTES) {
            this.state = { kind: "passthrough" };
            continue;
          }
          break;
        }
        const lineBytes = this.pending.subarray(0, lineEnd + LINE_BREAK.length);
        this.pending = this.pending.subarray(lineEnd + LINE_BREAK.length);
        output.push(lineBytes);
        if (lineEnd === 0) this.state = { kind: "detect" };
        continue;
      }
    }

    return output;
  }

  enterPassthrough(): void {
    this.state = { kind: "passthrough" };
  }

  flush(): Buffer[] {
    if (this.pending.length === 0) return [];
    const tail = this.pending;
    this.pending = Buffer.alloc(0);
    this.state = { kind: "passthrough" };
    return [tail];
  }
}

interface PendingRequestMeta {
  readonly isHead: boolean;
  readonly isConnect: boolean;
}

/**
 * Bidirectional streaming HTTP/1.x rewriter for one forwarded TCP connection.
 */
export class PeerHttpForwardRewriter {
  private readonly pendingRequests: PendingRequestMeta[] = [];
  private readonly upstream: HalfStreamRewriter;
  private readonly downstream: HalfStreamRewriter;

  constructor(
    localPort: number,
    remotePort: number,
    getMappings: () => readonly PortMapEntry[],
    remoteHost?: string,
  ) {
    const preferredEntry: PortMapEntry = {
      localPort,
      remotePort,
      ...(remoteHost === undefined ? {} : { remoteHost }),
    };
    this.upstream = new HalfStreamRewriter(detectHttpRequestPrefix, (rawHead) => {
      const parsed = rewriteHttpRequestHead(rawHead, localPort, remotePort, getMappings());
      this.pendingRequests.push({
        isHead: parsed.method === "HEAD",
        isConnect: parsed.method === "CONNECT",
      });
      if (parsed.hasUnknownTransferEncoding) {
        return { head: parsed.head, next: { kind: "passthrough" } };
      }
      if (parsed.chunked) return { head: parsed.head, next: { kind: "chunk-size" } };
      if (parsed.contentLength !== null && parsed.contentLength > 0) {
        return { head: parsed.head, next: { kind: "fixed", remaining: parsed.contentLength } };
      }
      // Stay in `detect` after an `Upgrade` or `CONNECT` proposal until the server confirms `101`
      // or `2xx` CONNECT so rejected upgrades keep rewriting subsequent Keep-Alive requests while
      // non-HTTP upgraded payloads still drop cleanly into passthrough.
      return { head: parsed.head, next: { kind: "detect" } };
    });

    this.downstream = new HalfStreamRewriter(detectHttpResponsePrefix, (rawHead) => {
      const parsed = rewriteHttpResponseHead(rawHead, getMappings(), preferredEntry);
      if (parsed.status === 101) {
        this.pendingRequests.shift();
        this.upstream.enterPassthrough();
        return { head: parsed.head, next: { kind: "passthrough" } };
      }
      if (parsed.status >= 100 && parsed.status < 200) {
        return { head: parsed.head, next: { kind: "detect" } };
      }
      const pending = this.pendingRequests.shift();
      if (pending?.isConnect && parsed.status >= 200 && parsed.status < 300) {
        this.upstream.enterPassthrough();
        return { head: parsed.head, next: { kind: "passthrough" } };
      }
      if (pending?.isHead || parsed.status === 204 || parsed.status === 304) {
        return { head: parsed.head, next: { kind: "detect" } };
      }
      if (parsed.hasUnknownTransferEncoding) {
        return { head: parsed.head, next: { kind: "passthrough" } };
      }
      if (parsed.chunked) return { head: parsed.head, next: { kind: "chunk-size" } };
      if (parsed.contentLength !== null) {
        return parsed.contentLength > 0
          ? { head: parsed.head, next: { kind: "fixed", remaining: parsed.contentLength } }
          : { head: parsed.head, next: { kind: "detect" } };
      }
      return { head: parsed.head, next: { kind: "passthrough" } };
    });
  }

  clientToRemote(data: Uint8Array): Buffer[] {
    return this.upstream.push(data);
  }

  flushClientToRemote(): Buffer[] {
    return this.upstream.flush();
  }

  remoteToClient(data: Uint8Array): Buffer[] {
    return this.downstream.push(data);
  }

  flushRemoteToClient(): Buffer[] {
    return this.downstream.flush();
  }
}
