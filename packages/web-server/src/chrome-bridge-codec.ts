import { randomUUID } from "node:crypto";
import { Transform } from "node:stream";

const physicalLimit = 1024 * 1024;
const inlineLimit = 600 * 1024;
const blockSize = 384 * 1024; // 512 KiB after Base64
const messageLimit = 64 * physicalLimit;
export const transferIdleMs = 45_000;

export type Packet = Record<string, unknown>;

function serializeBody(body: Buffer): Buffer {
  if (body.length > physicalLimit) throw new RangeError("Chrome bridge packet is too large");
  const wire = Buffer.allocUnsafe(4 + body.length);
  wire.writeUInt32LE(body.length);
  body.copy(wire, 4);
  return wire;
}

export function* encodePackets(message: Packet): Generator<Buffer> {
  const bytes = Buffer.from(JSON.stringify(message));
  if (bytes.length > messageLimit) throw new RangeError("Chrome bridge message is too large");
  if (bytes.length <= inlineLimit) {
    yield serializeBody(bytes);
    return;
  }
  const transferId = randomUUID();
  const count = Math.ceil(bytes.length / blockSize);
  for (let index = 0; index < count; index++) {
    const payload = bytes.toString("base64", index * blockSize, (index + 1) * blockSize);
    yield serializeBody(
      Buffer.from(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "$/part",
          params: { transferId, index, count, payload, done: index + 1 === count },
        }),
      ),
    );
  }
}

const utf8 = new TextDecoder("utf-8", { fatal: true });
function parse(bytes: Buffer): Packet {
  const value: unknown = JSON.parse(utf8.decode(bytes));
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected an RPC object");
  return value as Packet;
}

/** Emit physical packets so authentication and idle tracking precede reassembly. */
export function packetStream(): Transform {
  const header = Buffer.alloc(4);
  let target = header;
  let filled = 0;
  return new Transform({
    readableObjectMode: true,
    transform(input: Buffer, _encoding, callback) {
      try {
        let offset = 0;
        while (offset < input.length) {
          const copied = input.copy(target, filled, offset);
          filled += copied;
          offset += copied;
          if (filled !== target.length) continue;
          filled = 0;
          if (target === header) {
            const length = header.readUInt32LE();
            if (!length || length > physicalLimit)
              throw new RangeError(`Invalid Chrome packet length: ${length}`);
            target = Buffer.allocUnsafe(length);
          } else {
            this.push(parse(target));
            target = header;
          }
        }
        callback();
      } catch (error) {
        callback(error as Error);
      }
    },
    flush(callback) {
      callback(filled || target !== header ? new Error("Truncated Chrome packet") : undefined);
    },
  });
}

interface Transfer {
  count: number;
  blocks: Buffer[];
  size: number;
  expiry: NodeJS.Timeout;
}

export class PartInbox {
  private readonly transfers = new Map<string, Transfer>();
  private buffered = 0;

  constructor(private readonly capacity = 96 * physicalLimit) {}

  private release(key: string): void {
    const entry = this.transfers.get(key);
    if (!entry) return;
    clearTimeout(entry.expiry);
    this.buffered -= entry.size;
    this.transfers.delete(key);
  }

  dispose(): void {
    for (const key of this.transfers.keys()) this.release(key);
  }

  accept(packet: Packet): Packet | undefined {
    if (packet.jsonrpc !== "2.0") throw new Error("Expected JSON-RPC 2.0");
    if (packet.method !== "$/part") return packet;
    const { transferId, count, index, payload, done } = packet.params as Packet;
    if (
      "id" in packet ||
      typeof transferId !== "string" ||
      !transferId ||
      transferId.length > 96 ||
      typeof count !== "number" ||
      !Number.isInteger(count) ||
      count < 2 ||
      count > Math.ceil(messageLimit / blockSize) ||
      typeof index !== "number" ||
      !Number.isInteger(index) ||
      index >= count ||
      done !== (index === count - 1) ||
      typeof payload !== "string" ||
      !payload ||
      payload.length > 512 * 1024
    ) {
      throw new Error("Malformed bridge part");
    }
    let entry = this.transfers.get(transferId);
    if (index !== (entry?.blocks.length ?? 0) || (entry && count !== entry.count))
      throw new Error("Out-of-order bridge part");
    const block = Buffer.from(payload, "base64");
    if (block.toString("base64") !== payload) throw new Error("Invalid part encoding");
    if (
      (!entry && this.transfers.size >= 16) ||
      this.buffered + block.length > this.capacity ||
      (entry?.size ?? 0) + block.length > messageLimit
    )
      throw new RangeError("Bridge transfer budget exhausted");
    if (!entry) {
      entry = {
        count,
        blocks: [],
        size: 0,
        expiry: setTimeout(() => this.release(transferId), transferIdleMs).unref(),
      };
      this.transfers.set(transferId, entry);
    }
    entry.expiry.refresh();
    entry.blocks.push(block);
    entry.size += block.length;
    this.buffered += block.length;
    if (!done) return;
    this.release(transferId);
    return parse(Buffer.concat(entry.blocks, entry.size));
  }
}
