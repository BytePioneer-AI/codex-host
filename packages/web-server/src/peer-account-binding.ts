import { randomUUID } from "node:crypto";
import {
  remotePeerBindAccountParamsSchema,
  type RemotePeerBindAccountResult,
} from "@codexhost/shared-contracts";
import { LOCAL_CREDENTIAL } from "./auth.ts";
import {
  BINDING_TIMEOUT_MS,
  bindingResponse,
  summarizeBindingError,
  type BindingRequest,
  type BindingResponse,
} from "./peer-account-target.ts";
import { peerFetch, type PeerHostClient } from "./peer-host-client.ts";
import type { PeerHostRegisterOptions } from "./peer-host-manager-options.ts";
import { isSshPeerRecord } from "./peer-host-store.ts";
import { RpcError, type RpcContext } from "./transport.ts";

type Failure = Extract<RemotePeerBindAccountResult, { state: "error" }>;
const FIRST_STATUS_TIMEOUT_MS = 60_000;
const relayUnconfirmed: Failure = { state: "error", code: "relay-unconfirmed" };
type EnableRelay = (
  peerId: string,
  signal: AbortSignal,
  activate: (signal: AbortSignal) => Promise<void>,
) => Promise<{ ok: boolean }>;
interface Binding {
  readonly connection: AbortSignal;
  readonly ssh: AbortSignal;
  readonly requestId: string;
  readonly remoteRequestId: string;
  readonly nodeId: string;
  readonly userId: string;
  readonly serviceUrl: string;
  readonly controller: AbortController;
  timer?: NodeJS.Timeout;
  firstStatusTimer?: NodeJS.Timeout;
  expiresAt: number;
  running: boolean;
}

/** After reconnect, a verified connection to the same node may only cancel the old request. */
export function createPeerAccountBinding(
  services: PeerHostRegisterOptions["accountServices"],
  lookup: (peerId: string) => { client: PeerHostClient | undefined; ssh: AbortSignal | undefined },
  enableRelay: EnableRelay,
) {
  const requests = new Map<string, Binding>();
  function forget(peerId: string, binding: Binding) {
    clearTimeout(binding.timer);
    clearTimeout(binding.firstStatusTimer);
    if (requests.get(peerId) === binding) requests.delete(peerId);
  }
  return async (input: unknown, ctx: RpcContext): Promise<RemotePeerBindAccountResult> => {
    if (!ctx.auth?.local || ctx.auth.credential !== LOCAL_CREDENTIAL || ctx.relay || !ctx.loopback)
      throw new RpcError("auth/required", "Local administrator access required");
    const params = remotePeerBindAccountParamsSchema.parse(input);
    const { peerId, action } = params;
    const { client, ssh } = lookup(peerId);
    const port = client?.outboundFetchOptions().managedLoopbackPort?.();
    const previous = requests.get(peerId);
    if (
      !client ||
      !ssh ||
      !isSshPeerRecord(client.record) ||
      !client.record.ssh ||
      !port ||
      !client.isHttpReady ||
      client.state !== "connected"
    ) {
      if (previous && params.action !== "start" && previous.requestId === params.requestId)
        previous.controller.abort();
      return { state: "error", code: "unavailable" };
    }
    const nodeId = client.record.nodeId;
    if (
      !nodeId ||
      !client.manifest?.nodeId ||
      client.manifest.capabilities?.sshAccountBinding !== 1 ||
      client.manifest.shareOrigins === undefined
    )
      return { state: "error", code: "unsupported" };
    if (nodeId !== client.manifest.nodeId) return { state: "error", code: "unavailable" };

    const local = services?.();
    if (!local) return { state: "error", code: "unsupported" };
    const status = local.accountClient.status();
    const detached =
      previous &&
      (previous.connection !== client.closeSignal ||
        previous.ssh !== ssh ||
        previous.controller.signal.aborted ||
        previous.expiresAt <= Date.now());
    let binding: Binding;
    if (params.action === "start") {
      if (status.state !== "signed-in" || !status.user)
        return { state: "error", code: "signed-out" };
      if (previous && !detached) return { state: "error", code: "busy" };
      const trusted = new URL(status.serviceUrl);
      if (trusted.protocol !== "https:" || trusted.origin !== status.serviceUrl)
        return { state: "error", code: "unsupported" };
      binding = {
        connection: client.closeSignal,
        ssh,
        requestId: params.requestId ?? randomUUID(),
        remoteRequestId: randomUUID(),
        nodeId,
        userId: status.user.id,
        serviceUrl: status.serviceUrl,
        controller: new AbortController(),
        expiresAt: Date.now() + BINDING_TIMEOUT_MS,
        running: false,
      };
    } else {
      if (!previous || previous.requestId !== params.requestId)
        return { state: "error", code: "expired" };
      if (previous.nodeId !== nodeId) return { state: "error", code: "unavailable" };
      if (detached && action !== "cancel") return { state: "error", code: "expired" };
      if (previous.running && action !== "cancel") return { state: "error", code: "busy" };
      binding = previous;
      clearTimeout(binding.firstStatusTimer);
    }

    const samePeer = () =>
      !ssh.aborted &&
      lookup(peerId).client === client &&
      client.state === "connected" &&
      client.isHttpReady &&
      client.outboundFetchOptions().managedLoopbackPort?.() === port &&
      client.record.nodeId === binding.nodeId &&
      client.manifest?.nodeId === binding.nodeId;
    const check = (): Failure | undefined => {
      if (!samePeer()) return { state: "error", code: "unavailable" };
      if (
        binding.controller.signal.aborted ||
        requests.get(peerId) !== binding ||
        binding.expiresAt <= Date.now()
      )
        return { state: "error", code: "expired" };
      const current = local.accountClient.status();
      if (current.state !== "signed-in" || !current.user)
        return { state: "error", code: "signed-out" };
      if (current.user.id !== binding.userId || current.serviceUrl !== binding.serviceUrl)
        return { state: "error", code: "account-conflict" };
      return undefined;
    };
    const connection = AbortSignal.any([
      ssh,
      client.closeSignal,
      ...(ctx.signal ? [ctx.signal] : []),
    ]);
    const signal = AbortSignal.any([connection, binding.controller.signal]);
    let activationRequested = false;
    const call = async (
      step: BindingRequest["action"],
      abort: AbortSignal,
      request = binding,
    ): Promise<BindingResponse> => {
      abort.throwIfAborted();
      if (!samePeer() || request.nodeId !== nodeId) return { state: "error", code: "unavailable" };
      const body: BindingRequest = {
        action: step,
        nodeId,
        requestId: request.remoteRequestId,
        userId: request.userId,
        serviceUrl: request.serviceUrl,
      };
      // The peer can persist Relay settings before the enable response reaches us.
      if (step === "enable") activationRequested = true;
      const response = await peerFetch(client.record, "/api/peer/v1/account/bind", {
        method: "POST",
        body,
        signal: abort,
        ...(step === "start" ? { timeoutMs: 20_000 } : {}),
        ...client.outboundFetchOptions(),
      });
      const result = bindingResponse.parse(await response.json());
      abort.throwIfAborted();
      if (
        result.state === "authorized" &&
        (result.userId !== request.userId || result.serviceUrl !== request.serviceUrl)
      )
        return { state: "error", code: "account-conflict" };
      return result;
    };
    const cancel = async (
      request: Binding,
      abort: AbortSignal,
    ): Promise<RemotePeerBindAccountResult> => {
      request.controller.abort();
      const result = await call("cancel", abort, request).catch(() => undefined);
      if (!result) return { state: "error", code: "unavailable" };
      if (result.state === "cancelled" || (result.state === "error" && result.code === "expired"))
        forget(peerId, request);
      return result.state === "cancelled" || result.state === "error"
        ? result
        : { state: "error", code: "failed" };
    };
    if (action === "cancel") return cancel(binding, connection);
    if (action === "start") {
      if (previous && previous.nodeId === nodeId) {
        const cancelled = await cancel(previous, connection);
        if (cancelled.state === "error" && cancelled.code !== "expired") return cancelled;
        if (requests.has(peerId)) return { state: "error", code: "busy" };
      }
      requests.set(peerId, binding);
      binding.timer = setTimeout(() => {
        binding.controller.abort();
        forget(peerId, binding);
      }, BINDING_TIMEOUT_MS).unref();
    }
    let retain = false;
    let activated = false;
    binding.running = true;
    try {
      const invalid = check();
      if (invalid) return invalid;
      const result = await call(action, signal);
      const stale = check();
      if (stale) return stale;
      if (result.state === "pending") {
        binding.expiresAt = Math.min(binding.expiresAt, result.expiresAt);
        if (binding.expiresAt <= Date.now()) return { state: "error", code: "expired" };
        const url = new URL("/device", binding.serviceUrl);
        url.searchParams.set("user_code", result.userCode);
        if (action === "start") {
          // A first poll acknowledges delivery. A lost start and cancel must not block retries.
          binding.firstStatusTimer = setTimeout(() => {
            if (
              requests.get(peerId) !== binding ||
              binding.running ||
              binding.controller.signal.aborted
            )
              return;
            void cancel(binding, AbortSignal.timeout(5000));
          }, FIRST_STATUS_TIMEOUT_MS).unref();
        }
        retain = true;
        return {
          state: "pending",
          requestId: binding.requestId,
          userCode: result.userCode,
          verificationUriComplete: url.href,
          expiresAt: binding.expiresAt,
        };
      }
      if (result.state !== "authorized") {
        return result;
      }
      let failure: Failure | undefined;
      const enabled = await enableRelay(peerId, signal, async (operation) => {
        failure = check();
        if (failure) throw new Error("Peer binding is no longer valid");
        const response = await call("enable", operation);
        if (response.state !== "authorized") {
          failure =
            response.state === "error" && response.code !== "failed" ? response : relayUnconfirmed;
          throw new Error("Peer Relay activation failed");
        }
        activated = true;
      });
      if (ctx.signal?.aborted) return { state: "cancelled" };
      if (failure) return failure;
      if (!activationRequested) return check() ?? { state: "error", code: "unavailable" };
      if (!enabled.ok || check()) return relayUnconfirmed;
      const ready = await call("ready", signal);
      if (ready.state !== "authorized" || check()) return relayUnconfirmed;
      void local.devicePairing?.listDevices().catch(() => undefined);
      return { state: "connected" };
    } catch (error) {
      if (ctx.signal?.aborted) return { state: "cancelled" };
      console.warn(
        `[remote-peers] account binding ${action} failed:`,
        summarizeBindingError(error),
      );
      return activationRequested ? relayUnconfirmed : { state: "error", code: "unavailable" };
    } finally {
      binding.running = false;
      if (!retain && requests.get(peerId) === binding) {
        if (activated) forget(peerId, binding);
        else if (!binding.controller.signal.aborted)
          void cancel(binding, AbortSignal.timeout(5000));
      }
    }
  };
}
