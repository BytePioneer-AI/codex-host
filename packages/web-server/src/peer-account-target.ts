import {
  remotePeerBindAccountErrorSchema,
  remotePeerNodeIdSchema,
  type PendingDeviceLogin,
} from "@codexhost/shared-contracts";
import { z } from "zod";
import type { AccountClient } from "./account-client.ts";
import type { RemoteRelay } from "./remote-relay/state.ts";

export const bindingRequest = z.strictObject({
  action: z.enum(["start", "status", "cancel", "enable", "ready"]),
  requestId: z.uuid(),
  nodeId: remotePeerNodeIdSchema,
  userId: z.string().min(1).max(256),
  serviceUrl: z.string().min(1).max(2048),
});
export const bindingResponse = z.discriminatedUnion("state", [
  remotePeerBindAccountErrorSchema,
  z.object({ state: z.literal("cancelled") }),
  z.object({
    state: z.literal("pending"),
    userCode: z.string().regex(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/u),
    expiresAt: z.number().int().positive(),
  }),
  z.object({
    state: z.literal("authorized"),
    userId: z.string().min(1).max(256),
    serviceUrl: z.string().min(1).max(2048),
  }),
]);

export type BindingRequest = z.infer<typeof bindingRequest>;
export type BindingResponse = z.infer<typeof bindingResponse>;
export const BINDING_TIMEOUT_MS = 15 * 60_000;

/** Format an account-binding failure for warning logs without exposing tokens or secrets. */
export function summarizeBindingError(error: unknown): string {
  if (!(error instanceof Error)) return "unknown error";
  const parts: string[] = [];
  const { code, status, data } = error as { code?: unknown; status?: unknown; data?: unknown };
  if (typeof code === "string" && code) parts.push(`code=${code}`);
  if (typeof status === "number") parts.push(`status=${String(status)}`);
  else if (
    data &&
    typeof data === "object" &&
    "status" in data &&
    typeof data.status === "number"
  ) {
    parts.push(`status=${String(data.status)}`);
  }
  const message = (error.message || error.name)
    .replace(/Bearer\s+\S+/giu, "Bearer [redacted]")
    .replace(
      /([?&](?:token|access_?token|refresh_?token|relay_?token|password|secret)=)[^&\s]+/giu,
      "$1[redacted]",
    );
  parts.push(message);
  return parts.join(" ");
}
interface Attempt {
  request: BindingRequest;
  credential: string;
  expiresAt: number;
  login?: PendingDeviceLogin;
  conflict?: boolean;
}

// Do not replace a custom Relay or migrate an active v1 connection as a side effect.
function relayConflict({ kind, enabled, protocol }: RemoteRelay["access"]): boolean {
  return kind === "self-hosted" || (enabled && protocol !== "v2");
}

/** Only one device authorization may own the remote AccountClient at a time. */
export function createPeerAccountTarget(
  nodeId: string,
  account: AccountClient,
  relay: Pick<RemoteRelay, "access" | "setEnabled">,
  refreshDevice: () => void,
) {
  let active: Attempt | undefined;
  function discard(attempt: Attempt) {
    if (active === attempt) active = undefined;
    account.cancelBindingLogin(attempt.login);
  }

  return async (
    request: BindingRequest,
    credential: string,
    signal: AbortSignal,
  ): Promise<BindingResponse> => {
    const { action, requestId, userId, serviceUrl } = request;
    if (request.nodeId !== nodeId) return { state: "error", code: "unavailable" };
    const status = account.status();
    if (serviceUrl !== status.serviceUrl) return { state: "error", code: "account-conflict" };
    if (action === "start") {
      if (account.loginInProgress) return { state: "error", code: "busy" };
      if (status.user && status.user.id !== userId)
        return { state: "error", code: "account-conflict" };
      if (relayConflict(relay.access)) return { state: "error", code: "relay-conflict" };
      const next: Attempt = { request, credential, expiresAt: Date.now() + BINDING_TIMEOUT_MS };
      active = next;
      if (status.state === "signed-out") {
        try {
          next.login = await account.loginStart({
            expectedUserId: userId,
            expiresAt: next.expiresAt,
            onConflict: () => {
              next.conflict = true;
            },
            signal,
          });
          if (active !== next) {
            discard(next);
            return { state: "cancelled" };
          }
          next.expiresAt = Date.parse(next.login.expiresAt);
        } catch (error) {
          if (active === next) active = undefined;
          console.warn(
            "[remote-peers] account binding login start failed:",
            summarizeBindingError(error),
          );
          return { state: "error", code: "failed" };
        }
      }
    }
    const attempt = active;
    if (
      !attempt ||
      credential !== attempt.credential ||
      requestId !== attempt.request.requestId ||
      userId !== attempt.request.userId
    )
      return { state: "error", code: "expired" };
    let current = account.status();
    const cancelled = action === "cancel" || signal.aborted;
    if (cancelled || attempt.expiresAt <= Date.now()) {
      discard(attempt);
      return cancelled ? { state: "cancelled" } : { state: "error", code: "expired" };
    }
    if (account.loginInProgress && !account.ownsBindingLogin(attempt.login))
      return { state: "error", code: "busy" };
    if (attempt.conflict || (current.user && current.user.id !== userId)) {
      discard(attempt);
      return { state: "error", code: "account-conflict" };
    }
    const access = relay.access;
    if (relayConflict(access)) {
      discard(attempt);
      return { state: "error", code: "relay-conflict" };
    }
    if (attempt.login) {
      if (action === "ready") return { state: "error", code: "expired" };
      // The hub rechecks its connection and account after status, before sending enable.
      const approval = account.deviceLoginApproval(
        attempt.login,
        action === "enable" ? "commit" : "check",
      );
      if (approval === "expired") return { state: "error", code: "expired" };
      if (approval === "pending")
        return { state: "pending", userCode: attempt.login.userCode, expiresAt: attempt.expiresAt };
      if (action !== "enable") return { state: "authorized", userId, serviceUrl };
      delete attempt.login;
      current = account.status();
    }
    if (current.state !== "signed-in" || !current.user) return { state: "error", code: "expired" };
    if (action === "enable") {
      // A restored session may have a user profile but no live Relay token yet.
      const token = await account.ensureValidRelayToken().catch(() => undefined);
      if (signal.aborted || active !== attempt || attempt.expiresAt <= Date.now())
        return { state: "error", code: "expired" };
      if (account.loginInProgress) return { state: "error", code: "busy" };
      if (account.status().user?.id !== userId) return { state: "error", code: "account-conflict" };
      if (!token) return { state: "error", code: "relay-failed" };
      const latest = relay.access;
      if (relayConflict(latest)) return { state: "error", code: "relay-conflict" };
      if (!latest.enabled || latest.state.status === "stopped" || latest.state.status === "off") {
        try {
          relay.setEnabled(true, undefined, { kind: "official", protocol: "v2" });
        } catch {
          // Relay settings may have been saved before startup or notification failed.
          return {
            state: "error",
            code: relay.access.enabled ? "relay-unconfirmed" : "relay-failed",
          };
        }
      }
    }
    if (action === "ready") {
      if (!access.enabled || access.state.status !== "connected" || access.state.protocol !== "v2")
        return { state: "error", code: "relay-failed" };
      active = undefined;
      refreshDevice();
    }
    return { state: "authorized", userId: current.user.id, serviceUrl: current.serviceUrl };
  };
}
export type PeerAccountTarget = ReturnType<typeof createPeerAccountTarget>;
