import { randomUUID } from "node:crypto";
import type { RemotePeerSshPrepareParams } from "@codexhost/shared-contracts";
import { PeerEndpointError } from "./peer-manifest.ts";
import {
  generateDedicatedSshKey,
  removeSshKeyFiles,
  type SshRuntimeOverrides,
} from "./peer-ssh-tunnel.ts";

const MAX_PENDING = 32;
const TTL_MS = 120_000;

type PendingKey = {
  binding: string;
  keyPath?: string;
  expiry?: ReturnType<typeof setTimeout>;
};

/** Holds uncommitted keys only; consumed keys are owned by the SSH introduction transaction. */
export class PendingSshPeerKeys {
  private readonly entries = new Map<string, PendingKey>();
  private readonly life = new AbortController();

  constructor(
    private readonly keysDir: string,
    private readonly runtime?: SshRuntimeOverrides,
  ) {}

  get signal() {
    return this.life.signal;
  }

  async prepare(input: RemotePeerSshPrepareParams, signal?: AbortSignal, credential?: string) {
    if (this.entries.size >= MAX_PENDING)
      throw new PeerEndpointError(429, "Too many pending SSH introductions");
    const operation = signal ? AbortSignal.any([signal, this.signal]) : this.signal;
    if (operation.aborted) {
      throw new PeerEndpointError(503, "Could not prepare a dedicated SSH key");
    }
    const keyId = randomUUID();
    const entry: PendingKey = { binding: JSON.stringify([credential, input]) };
    this.entries.set(keyId, entry);
    try {
      const { keyPath, publicKey } = await generateDedicatedSshKey({
        ...this.runtime,
        keysDir: this.keysDir,
        keyId,
        signal: operation,
      });
      entry.keyPath = keyPath;
      operation.throwIfAborted();
      entry.expiry = setTimeout(() => this.remove(keyId), TTL_MS);
      entry.expiry.unref();
      return { status: "prepared" as const, keyId, publicKey };
    } catch {
      // close() may have dropped the entry while key generation was winding down.
      if (this.entries.has(keyId)) this.remove(keyId);
      else removeSshKeyFiles(entry.keyPath);
      throw new PeerEndpointError(503, "Could not prepare a dedicated SSH key");
    }
  }

  consume(keyId: string, input: RemotePeerSshPrepareParams, credential?: string): string {
    const entry = this.entries.get(keyId);
    if (!entry?.keyPath || entry.binding !== JSON.stringify([credential, input])) {
      throw new PeerEndpointError(
        400,
        "SSH preparation is missing, expired, or bound to a different target",
      );
    }
    clearTimeout(entry.expiry);
    this.entries.delete(keyId);
    return entry.keyPath;
  }

  private remove(keyId: string) {
    const entry = this.entries.get(keyId);
    clearTimeout(entry?.expiry);
    removeSshKeyFiles(entry?.keyPath);
    this.entries.delete(keyId);
  }

  close() {
    this.life.abort();
    for (const keyId of this.entries.keys()) this.remove(keyId);
  }
}
