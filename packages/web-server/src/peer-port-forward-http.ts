import { METHODS, maxHeaderSize } from "node:http";
import { getDefaultHighWaterMark } from "node:stream";

export interface PortMapEntry {
  readonly localPort: number;
  readonly remotePort: number;
  readonly remoteHost?: string;
}

// Only replace the authority. Serializing the full URL would normalize paths and add a slash.
const loopbackNames = new Set(["127.0.0.1", "[::1]", "localhost"]);
type FieldKind = "authority" | "origin" | "link";
type Policy = (value: string) => string | undefined;

function mapAddress(
  kind: FieldKind,
  resolve: (port: number, host: string) => number | undefined,
  downstream = false,
): Policy {
  return (value) => {
    const bare = kind === "authority";
    const url = URL.parse(bare ? `http://${value}` : value);
    if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) return value;
    const { hostname } = url;
    if (!loopbackNames.has(hostname) && !hostname.endsWith(".localhost")) return value;
    const prefix = bare ? "" : value.slice(0, url.protocol.length + 2);
    if (!bare && prefix.toLowerCase() !== `${url.protocol}//`) return value;
    const rest = value.slice(prefix.length);
    const authority = rest.split(/[/?#]/u, 1)[0] ?? "";
    const tail = rest.slice(authority.length);
    if (tail && kind !== "link") return value;
    // Reject credentials, alternate numeric spellings and other URL parser fixups.
    const name = authority.slice(0, hostname.length);
    const suffix = authority.slice(name.length);
    if (name.toLowerCase() !== hostname || (suffix && !/^:\d+$/u.test(suffix))) return value;
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    const target = resolve(port, hostname);
    if (target === undefined) return value;
    const output = downstream && hostname === "[::1]" ? "127.0.0.1" : name;
    if (port === target && output === name) return value;
    url.port = String(target);
    return prefix + output + (url.port ? `:${url.port}` : "") + tail;
  };
}

function embeddable(value: string): string | undefined {
  return (
    value
      .split(",")
      .map((policy) =>
        policy
          .split(";")
          .map((part) => part.trim())
          .filter((part) => part && !/^frame-ancestors(?:\s|$)/iu.test(part))
          .join("; "),
      )
      .filter(Boolean)
      .join(", ") || undefined
  );
}

function fieldPolicies(active: PortMapEntry, bindings: () => readonly PortMapEntry[]) {
  const upstream = (port: number) =>
    port === active.localPort
      ? active.remotePort
      : bindings().find((item) => item.localPort === port)?.remotePort;
  const browser = (port: number, host: string) => {
    const matches = (item: PortMapEntry) =>
      item.remotePort === port && (item.localPort !== port || host === "[::1]");
    const exact = (item: PortMapEntry) =>
      item.remoteHost?.toLowerCase() === host || (host === "[::1]" && item.remoteHost === "::1");
    if (
      matches(active) &&
      (!active.remoteHost || active.remoteHost === "localhost" || exact(active))
    ) {
      return active.localPort;
    }
    const options = bindings().filter(matches);
    return (
      options.find(exact) ??
      options.find((item) => item.remoteHost === "localhost") ??
      options[0]
    )?.localPort;
  };
  return {
    request: new Map<string, Policy>([
      [
        "host",
        mapAddress("authority", (port) =>
          port === active.localPort ? active.remotePort : undefined,
        ),
      ],
      ["origin", mapAddress("origin", upstream)],
      ["referer", mapAddress("link", upstream)],
    ]),
    response: new Map<string, Policy>([
      ["location", mapAddress("link", browser, true)],
      ["access-control-allow-origin", mapAddress("origin", browser, true)],
      ["x-frame-options", () => undefined],
      ["content-security-policy", embeddable],
      ["content-security-policy-report-only", embeddable],
    ]),
  };
}

// A reader suspends only when it exhausts the current input. Keep incomplete metadata
// in latin1 (one character per byte); payload slices never enter the metadata buffer.
type Reader<T> = Generator<void, T, void>;
// Bound an unfinished field block to one stream buffer, and a chunk line to Node's HTTP limit.
const blockBudget = Math.max(getDefaultHighWaterMark(false), maxHeaderSize);
const verbs = METHODS.map((method) => method + " ");
const probeLength = Math.max(...verbs.map((verb) => verb.length));

class Input {
  bytes: Buffer = Buffer.alloc(0);
  output: Buffer[] = [];
  pending = "";

  emitPending(text = this.pending): void {
    if (text) this.output.push(Buffer.from(text, "latin1"));
    this.pending = "";
  }

  copy(count = this.bytes.length): void {
    if (count) this.output.push(this.bytes.subarray(0, count));
    this.bytes = this.bytes.subarray(count);
  }

  *payload(count: number): Reader<void> {
    while (count > 0) {
      if (!this.bytes.length) yield;
      const take = Math.min(count, this.bytes.length);
      this.copy(take);
      count -= take;
    }
  }

  *line(limit: number, prefix?: (start: string) => boolean): Reader<boolean> {
    const offset = this.pending.length;
    for (;;) {
      if (!this.bytes.length) yield;
      const lf = this.bytes.indexOf(10);
      const count = lf < 0 ? this.bytes.length : lf + 1;
      if (this.pending.length + count > limit) return false;
      this.pending += this.bytes.toString("latin1", 0, count);
      this.bytes = this.bytes.subarray(count);
      if (prefix && !prefix(this.pending.slice(offset))) return false;
      if (lf >= 0) return this.pending.length - offset >= 2 && this.pending.endsWith("\r\n");
    }
  }

  *fields(): Reader<boolean> {
    for (;;) {
      const before = this.pending.length;
      if (!(yield* this.line(blockBudget))) return false;
      if (this.pending.length === before + 2) return true;
    }
  }
}

function* chunks(input: Input): Reader<boolean> {
  const possibleSize = (part: string) => /^[\da-f]+[ \t]*(?:;|\r?\n?$)/iu.test(part);
  for (;;) {
    if (!(yield* input.line(maxHeaderSize, possibleSize))) return false;
    const size = Number.parseInt(input.pending, 16);
    if (!Number.isSafeInteger(size)) return false;
    input.emitPending();
    if (!size) {
      if (!(yield* input.fields())) return false;
      input.emitPending();
      return true;
    }
    yield* input.payload(size);
    if (!(yield* input.line(2, (part) => "\r\n".startsWith(part)))) return false;
    input.emitPending();
  }
}

function parseFields(raw: string, policies: Map<string, Policy>) {
  const [start, ...lines] = raw.slice(0, -4).split("\r\n");
  const result = [start];
  const metadata = new Map<string, string>();
  for (const line of lines) {
    const colon = line.indexOf(":");
    if (colon <= 0) return;
    const key = line.slice(0, colon).toLowerCase();
    const value = line.slice(colon + 1).trim();
    const prior = metadata.get(key);
    metadata.set(key, prior === undefined ? value : `${prior},${value}`);
    const policy = policies.get(key);
    const mapped = policy ? policy(value) : value;
    if (mapped !== undefined) {
      result.push(mapped === value ? line : `${line.slice(0, colon + 1)} ${mapped}`);
    }
  }
  return { text: result.join("\r\n") + "\r\n\r\n", metadata };
}

type Exchange = { method: string; negotiate: boolean };

/** One pair of filters per TCP connection. The transport owns dialing, flow control and FINs. */
export function createForwardFilter(active: PortMapEntry, bindings: () => readonly PortMapEntry[]) {
  const rules = fieldPolicies(active, bindings);
  const outstanding: Exchange[] = [];
  let tunnel = false;

  function* messages(input: Input, request: boolean): Reader<void> {
    const signatures = request ? verbs : ["HTTP/1."];
    const prefix = (text: string) => {
      const probe = text.slice(0, probeLength);
      return signatures.some((token) => token.startsWith(probe) || probe.startsWith(token));
    };
    for (;;) {
      if (!input.bytes.length) yield;
      // An unsolicited greeting identifies a server-first protocol, even if it looks like HTTP.
      if (!request && !outstanding.length) return;
      if (!(yield* input.line(blockBudget, prefix))) return;
      const start = input.pending.slice(0, -2);
      const match = request
        ? /^(\S+) \S+ HTTP\/1\.\d$/u.exec(start)
        : /^HTTP\/1\.\d (\d{3})(?: .*)?$/u.exec(start);
      if (!match?.[1] || !(yield* input.fields())) return;
      const head = parseFields(input.pending, request ? rules.request : rules.response);
      if (!head) return;
      const { metadata } = head;
      let negotiation: Exchange | undefined;
      if (request) {
        const method = match[1];
        const negotiate = method === "CONNECT" || metadata.has("upgrade");
        negotiation = { method, negotiate };
        outstanding.push(negotiation);
      } else {
        const status = Number(match[1]);
        const interim = status < 200 && status !== 101;
        const exchange = interim ? outstanding[0] : outstanding.shift();
        if (!exchange) return;
        if (status === 101 || (exchange.method === "CONNECT" && status >= 200 && status < 300)) {
          input.emitPending(head.text);
          return;
        }
        if (!interim) exchange.negotiate = false;
        if (interim || exchange.method === "HEAD" || status === 204 || status === 304) {
          input.emitPending(head.text);
          continue;
        }
      }

      const encoding = metadata.get("transfer-encoding");
      const length = metadata.get("content-length");
      if (
        length !== undefined &&
        (!/^\d+$/u.test(length) || !Number.isSafeInteger(Number(length)))
      ) {
        return;
      }
      if (encoding !== undefined && length !== undefined) return;
      input.emitPending(head.text);
      if (encoding !== undefined) {
        if (
          encoding.split(",").at(-1)?.trim().toLowerCase() !== "chunked" ||
          !(yield* chunks(input))
        ) {
          return;
        }
      } else if (length !== undefined) {
        yield* input.payload(Number(length));
      } else if (!request) {
        // Close-delimited response, including unbounded event streams.
        return;
      }
      // Optimistic protocol bytes may precede the reply. Only the final reply commits the switch.
      while (negotiation?.negotiate) {
        input.copy();
        yield;
      }
    }
  }

  function channel(request: boolean) {
    const input = new Input();
    const reader = messages(input, request);
    const flush = () => {
      input.emitPending();
      return input.output.splice(0);
    };
    const push = (bytes: Buffer) => {
      if (!bytes.length) return [];
      input.bytes = bytes;
      if (tunnel || reader.next().done) {
        tunnel = true;
        outstanding.length = 0;
        input.emitPending();
        input.copy();
      }
      const result = input.output;
      input.output = [];
      return result;
    };
    return { push, flush };
  }

  const client = channel(true);
  const remote = channel(false);
  return {
    clientToRemote: client.push,
    remoteToClient: remote.push,
    flushClientToRemote: client.flush,
    flushRemoteToClient: remote.flush,
  };
}
