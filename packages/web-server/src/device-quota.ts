import { createPublicKey, randomUUID, sign, verify } from "node:crypto";
import {
  codexAccountSchema,
  deviceQuotaSnapshotSchema,
  harnessIdSchema,
  type DeviceQuotaResult,
} from "@codexhost/shared-contracts";
import { DEVICE_QUOTA_RPC } from "@codexhost/shared-contracts/constants";
import { z } from "zod";
import { workerDevicesListResponseSchema } from "./account-device-pairing-helpers.ts";
import type { WebAccountServices } from "./account-rpc.ts";
import {
  localCodexIdentity,
  localHarnessMatches,
  readDeviceQuota,
  type QuotaChannel,
} from "./device-quota-snapshot.ts";
import { peerFetch } from "./peer-host-client.ts";
import type { PeerHostManager } from "./peer-host-manager.ts";
import { RpcError, type RpcRegistry } from "./transport.ts";

export interface DeviceQuotaServices {
  chHost: { readonly realtime?: QuotaChannel };
  peerManager: Pick<PeerHostManager, "allPeerClients">;
}

const querySchema = z
  .object({
    local: z.boolean(),
    refresh: z.boolean(),
    matchLocalCodex: z.boolean().optional(),
    // Local browser to its own Host only. Never included in a peer request.
    expectedLocalCodex: codexAccountSchema
      .pick({ accountId: true, email: true, planType: true })
      .optional(),
    expectedLocalHarnesses: z
      .array(
        z
          .object({
            key: z.string().min(1).max(512),
            harnessId: harnessIdSchema,
            email: z.string().trim().min(1).max(320).optional(),
            label: z.string().trim().min(1).max(256).optional(),
            plan: z.string().trim().min(1).max(128).optional(),
            balanceLabel: z.string().trim().min(1).max(256).optional(),
          })
          .strict(),
      )
      .max(128)
      .optional(),
    hiddenCodexIds: z.array(z.string().min(1)).optional(),
  })
  .strict();
const requestSchema = z
  .object({
    from: z.string().min(1).max(128),
    to: z.string().min(1).max(128),
    issuedAt: z.number().int(),
    id: z.string().uuid(),
    refresh: z.boolean(),
    signature: z.string().regex(/^[\w-]{86}$/u),
  })
  .strict();
type Request = Omit<z.infer<typeof requestSchema>, "signature">;
type Snapshot = z.infer<typeof deviceQuotaSnapshotSchema>;
export type PeerQuotaTarget = (body: unknown) => Promise<Snapshot | undefined>;

// A normal peer credential grants access to the machine but doesn't identify a CodexHost account.
// Bind each read to both devices and the current account using the registered device identity.
function transcript(scope: string, request: Request) {
  return Buffer.from(
    JSON.stringify([
      "codexhost-device-quota-v1",
      scope,
      request.from,
      request.to,
      request.issuedAt,
      request.id,
      request.refresh,
    ]),
  );
}

export function registerDeviceQuota(
  rpc: RpcRegistry,
  { chHost, peerManager }: DeviceQuotaServices,
  {
    accountClient,
    connectIdentity,
  }: Pick<WebAccountServices, "connectIdentity"> & {
    accountClient: Pick<WebAccountServices["accountClient"], "status" | "fetchAuthorized">;
  },
  self: string,
): PeerQuotaTarget {
  function accountScope() {
    const status = accountClient.status();
    if (status.state !== "signed-in" || !status.user)
      throw new RpcError("account/signed-out", "Sign in to view device quotas");
    return JSON.stringify([status.serviceUrl, status.user.id]);
  }

  async function directory(scope: string) {
    // The interactive listDevices path also attempts automatic pairing. Quota reads never pair.
    const response = await accountClient.fetchAuthorized("/v1/devices", {
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok)
      throw new RpcError("account/devices-list-failed", "Device directory unavailable");
    const { devices } = workerDevicesListResponseSchema.parse(await response.json());
    if (scope !== accountScope()) throw new RpcError("account/changed", "Account changed");
    return devices;
  }

  const localSnapshot = async (scope: string, refresh: boolean) => {
    if (!chHost.realtime) throw new RpcError("quota/unavailable", "Host unavailable");
    const result = await readDeviceQuota(chHost.realtime, refresh, scope, self);
    if (scope !== accountScope()) throw new RpcError("account/changed", "Account changed");
    return deviceQuotaSnapshotSchema.parse(result);
  };

  rpc.register(DEVICE_QUOTA_RPC, async (args, ctx): Promise<DeviceQuotaResult> => {
    if (!ctx.auth || ctx.auth.project) throw new RpcError("auth/required", "Full access required");
    const {
      local,
      refresh,
      matchLocalCodex,
      hiddenCodexIds,
      expectedLocalCodex,
      expectedLocalHarnesses,
    } = querySchema.parse(args);
    const scope = accountScope();
    if (local) {
      const data = await localSnapshot(scope, refresh);
      return [
        { deviceId: self, name: self, state: data.partial ? "partial" : "ready", rows: data.rows },
      ];
    }
    const devices = await directory(scope);
    const clients = peerManager.allPeerClients();
    const targets = devices.flatMap(({ deviceId, name }) => {
      if (deviceId === self) return [];
      const matches = clients.filter((c) => (c.manifest?.nodeId ?? c.record.nodeId) === deviceId);
      const client =
        matches.find((c) => c.isHttpReady && c.manifest?.nodeId === deviceId) ?? matches[0];
      return client ? [{ deviceId, name, client }] : [];
    });
    const result: DeviceQuotaResult = [];
    let next = 0;
    async function worker() {
      while (next < targets.length) {
        const index = next++;
        const { deviceId, name, client } = targets[index]!;
        ctx.signal?.throwIfAborted();
        if (!client.record.enabled || !client.isHttpReady) {
          result[index] = { deviceId, name, state: "offline", rows: [] };
          continue;
        }
        const connection = client.closeSignal;
        try {
          if (!connectIdentity || client.manifest?.nodeId !== deviceId || scope !== accountScope())
            throw new Error("Device identity unavailable");
          const request: Request = {
            from: self,
            to: deviceId,
            issuedAt: Date.now(),
            id: randomUUID(),
            refresh,
          };
          const signature = sign(
            null,
            transcript(scope, request),
            connectIdentity.privateKey,
          ).toString("base64url");
          const response = await peerFetch(client.record, "/api/peer/v1/account/quota", {
            method: "POST",
            body: { ...request, signature },
            timeoutMs: 30000,
            signal: ctx.signal ? AbortSignal.any([ctx.signal, connection]) : connection,
            ...client.outboundFetchOptions(),
          });
          const data = deviceQuotaSnapshotSchema.parse(await response.json());
          connection.throwIfAborted();
          if (client.manifest?.nodeId !== deviceId) throw new Error("Device changed");
          result[index] = {
            deviceId,
            name,
            state: data.partial ? "partial" : "ready",
            rows: data.rows,
          };
        } catch {
          result[index] = { deviceId, name, state: "unavailable", rows: [] };
        }
      }
    }
    await Promise.all([worker(), worker()]);
    // Match only against this Host's own Codex snapshot, never a peer-supplied local marker.
    if (
      matchLocalCodex &&
      chHost.realtime &&
      result.some((device) =>
        device.rows.some((row) => row.harnessId === "codex" && row.subscriptionKey),
      )
    ) {
      const current = await localCodexIdentity(
        chHost.realtime,
        scope,
        hiddenCodexIds ?? [],
        expectedLocalCodex,
      ).catch(() => undefined);
      if (current?.hidden) {
        // A hidden local account has no current usage to compare. Respect its visibility
        // preference without probing it or treating the remote usage as a local reading.
        for (const device of result) {
          device.rows = device.rows.filter(
            (row) => row.harnessId !== "codex" || row.preferenceKey !== current.hidden,
          );
        }
      } else if (current?.match) {
        for (const device of result) {
          if (
            device.rows.some(
              (row) => row.harnessId === "codex" && row.subscriptionKey === current.match,
            )
          ) {
            device.localCodexMatch = current.match;
          }
        }
      }
    }
    if (
      expectedLocalHarnesses?.length &&
      chHost.realtime &&
      result.some((device) =>
        device.rows.some((row) => row.harnessId !== "codex" && row.subscriptionKey),
      )
    ) {
      const matched = await localHarnessMatches(
        chHost.realtime,
        scope,
        expectedLocalHarnesses,
      ).catch(() => undefined);
      if (matched?.size) {
        for (const device of result) {
          const entries = device.rows.flatMap((row) => {
            if (row.harnessId === "codex" || !row.subscriptionKey) return [];
            const localKey = matched.get(row.subscriptionKey);
            return localKey ? [[row.subscriptionKey, localKey] as const] : [];
          });
          if (entries.length) device.localHarnessMatches = Object.fromEntries(entries);
        }
      }
    }
    if (scope !== accountScope()) throw new RpcError("account/changed", "Account changed");
    return result;
  });

  const recent = new Map<string, number>();
  return async (body) => {
    const parsed = requestSchema.safeParse(body);
    if (!parsed.success || !connectIdentity) return;
    const request = parsed.data;
    if (
      request.to !== self ||
      request.from === self ||
      Math.abs(Date.now() - request.issuedAt) > 60000
    )
      return;
    const scope = accountScope();
    const device = (await directory(scope)).find((d) => d.deviceId === request.from);
    if (!device?.hostPublicKey) return;
    const key = createPublicKey({
      format: "jwk",
      key: { kty: "OKP", crv: "Ed25519", x: device.hostPublicKey },
    });
    if (!verify(null, transcript(scope, request), key, Buffer.from(request.signature, "base64url")))
      return;
    const now = Date.now();
    for (const [id, expiry] of recent) if (expiry < now) recent.delete(id);
    if (recent.has(request.id) || recent.size >= 512 || request.issuedAt + 60000 < now) return;
    recent.set(request.id, request.issuedAt + 60000);
    return localSnapshot(scope, request.refresh);
  };
}
