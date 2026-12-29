// chrome.runtime.Port owns the native length prefix. Count bytes, not UTF-16 code units.
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const blockSize = 384 * 1024;
const messageLimit = 64 * 1024 * 1024;
const connectionLimit = 96 * 1024 * 1024;

function base64(bytes) {
  let text = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    text += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(text);
}

export function* packetsFor(message) {
  const bytes = encoder.encode(JSON.stringify(message));
  if (bytes.length > messageLimit) throw new RangeError("Chrome bridge message is too large");
  if (bytes.length <= 600 * 1024) {
    yield message;
    return;
  }
  // Associate progress with just this call, never extend unrelated RPC deadlines.
  const transferId =
    typeof message.id === "number" && !message.method
      ? `reply:${message.id}:${crypto.randomUUID()}`
      : crypto.randomUUID();
  const count = Math.ceil(bytes.length / blockSize);
  for (let index = 0; index < count; index++) {
    const payload = base64(bytes.subarray(index * blockSize, (index + 1) * blockSize));
    const packet = {
      jsonrpc: "2.0",
      method: "$/part",
      params: { transferId, index, count, payload, done: index + 1 === count },
    };
    if (encoder.encode(JSON.stringify(packet)).length > 1024 * 1024)
      throw new RangeError("Oversized bridge part");
    yield packet;
  }
}

export function openInbox() {
  const transfers = new Map();
  let buffered = 0;
  function release(key) {
    const entry = transfers.get(key);
    clearTimeout(entry.timer);
    buffered -= entry.size;
    transfers.delete(key);
  }
  return {
    dispose() {
      for (const key of transfers.keys()) release(key);
    },
    accept(packet) {
      if (packet?.jsonrpc !== "2.0") throw new Error("Expected JSON-RPC 2.0");
      if (packet.method !== "$/part") return packet;
      const { transferId, index, count, payload, done } = packet.params;
      const entry = transfers.get(transferId) ?? { blocks: [], count, size: 0 };
      if (
        "id" in packet ||
        typeof transferId !== "string" ||
        !transferId ||
        transferId.length > 96 ||
        !Number.isInteger(count) ||
        count < 2 ||
        count > Math.ceil(messageLimit / blockSize) ||
        count !== entry.count ||
        index !== entry.blocks.length ||
        index >= count ||
        done !== (index === count - 1) ||
        typeof payload !== "string" ||
        !payload ||
        payload.length > 512 * 1024
      )
        throw new Error("Invalid bridge part sequence");
      const binary = atob(payload);
      if (btoa(binary) !== payload) throw new Error("Invalid part encoding");
      if (
        (index === 0 && transfers.size >= 16) ||
        buffered + binary.length > connectionLimit ||
        entry.size + binary.length > messageLimit
      )
        throw new RangeError("Bridge transfer budget exhausted");
      const block = new Uint8Array(binary.length);
      for (let i = 0; i < block.length; i++) block[i] = binary.charCodeAt(i);
      entry.blocks.push(block);
      buffered += block.length;
      entry.size += block.length;
      clearTimeout(entry.timer);
      entry.timer = setTimeout(() => release(transferId), 45_000);
      transfers.set(transferId, entry);
      if (!done) return;
      release(transferId);
      const bytes = new Uint8Array(entry.size);
      let offset = 0;
      for (const part of entry.blocks) {
        bytes.set(part, offset);
        offset += part.length;
      }
      return JSON.parse(decoder.decode(bytes));
    },
  };
}
