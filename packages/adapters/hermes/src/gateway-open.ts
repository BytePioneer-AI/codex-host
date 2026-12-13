import path from "node:path";
import { realpath } from "node:fs/promises";
import type { OpenSessionInput, HarnessSessionCapabilities } from "@codexhost/harness-adapter";
import {
  harnessPermissionModeCatalogSchema,
  nativeSessionRefSchema,
  type HarnessThinkingOption,
  type NativeSessionRef,
} from "@codexhost/shared-contracts";
import {
  type GatewayRecord,
  type GatewaySessionCreateSupport,
  type HermesGatewayTransport,
  gatewayString,
  gatewayRecord,
} from "./gateway-transport.js";
import { HERMES_SURFACE_GUIDANCE } from "./gateway-delegation.js";
import { HermesGatewayHistory, HermesGatewayHistoryError } from "./gateway-history.js";
import { HermesGatewaySessionTransport } from "./gateway-session-transport.js";
import { HermesSession } from "./hermes-session.js";
import type { HermesGatewayModelResolver } from "./hermes-inventory.js";

const CODEXHOST_CLIENT_NAME = { name: "codexhost" } as const;
const CODEXHOST_CLIENT_IDENTITY = { name: "codexhost", kind: "desktop" } as const;

function gatewayCreateSurfaceParams(support: GatewaySessionCreateSupport): GatewayRecord {
  const params: GatewayRecord = {};
  const supportsSource = support.parameters.size === 0 || support.parameters.has("source");
  if (supportsSource && support.sources.has("tui")) params.source = "tui";
  if (support.capabilities.has("client-identity-v1")) params.client = CODEXHOST_CLIENT_IDENTITY;
  else if (support.parameters.has("client") || support.capabilities.has("session-client-v1"))
    params.client = CODEXHOST_CLIENT_NAME;
  return params;
}

async function sameDirectory(left: string, right: string): Promise<boolean> {
  return (
    (await realpath(left).catch(() => path.resolve(left))) ===
    (await realpath(right).catch(() => path.resolve(right)))
  );
}

export const gatewayCapabilities: HarnessSessionCapabilities = {
  configuration: {
    selectModel: true,
    selectThinkingOption: true,
    selectPermissionMode: true,
    permissionModeScope: "live",
  },
  history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
};
export function gatewayPermissionModes() {
  return harnessPermissionModeCatalogSchema.parse({
    modes: [
      {
        id: "default",
        label: "原生审批策略",
        localizations: {
          en: {
            label: "Native approval policy",
            description: "Follow the Hermes global approval policy; disable YOLO for this Session.",
          },
        },
        description: "遵循 Hermes 全局审批策略，关闭本会话 YOLO。",
      },
      {
        id: "dont_ask",
        label: "会话 YOLO",
        localizations: {
          en: {
            label: "Session YOLO",
            description: "Automatically approve Hermes tool actions in this Session.",
          },
        },
        description: "本会话自动批准 Hermes 工具操作。",
        dangerous: true,
      },
    ],
    defaultModeId: "default",
  });
}
export function isGatewayRef(ref: NativeSessionRef): boolean {
  return ref.harnessId === "hermes" && gatewayRecord(ref.locator).transport === "gateway";
}

/** One stdio Gateway owns one public Session, including native identities from import discovery. */
export async function openGatewaySession(
  input: OpenSessionInput,
  transport: HermesGatewayTransport,
  onSettle: (session: HermesSession) => void,
  inheritedPermissionMode?: string,
  resolveGatewayModel?: HermesGatewayModelResolver,
  resolveThinkingOptions?: (modelId: string) => HarnessThinkingOption[] | undefined,
): Promise<HermesSession> {
  const source =
    input.kind === "create" ? null : input.kind === "resume" ? input.nativeRef : input.sourceRef;
  if (
    source &&
    !isGatewayRef(source) &&
    !(input.kind === "resume" && source.harnessId === "hermes" && !source.locator)
  )
    throw new HermesGatewayHistoryError(
      "unsupported",
      "This Hermes native reference is not a supported gateway Session",
    );
  const savedMode = source ? gatewayRecord(source.locator).permissionModeId : undefined;
  const mode =
    (input.kind === "fork" ? inheritedPermissionMode : input.permissionModeId) ??
    (typeof savedMode === "string" ? savedMode : undefined);
  if (mode && mode !== "default" && mode !== "dont_ask")
    throw new HermesGatewayHistoryError(
      "unsupported",
      "Hermes gateway supports only native approval policy and session YOLO",
    );
  if (
    input.kind === "create" &&
    input.executionPolicy === "unattended-full-access" &&
    mode &&
    mode !== "dont_ask"
  )
    throw new HermesGatewayHistoryError(
      "invalidRequest",
      "unattended-full-access requires dont_ask",
    );
  const model = input.kind !== "fork" ? input.model?.id : undefined;
  if (input.kind !== "fork" && input.model && !model)
    throw new HermesGatewayHistoryError("invalidRequest", "Model Ref does not belong to Hermes");
  if (
    source &&
    gatewayRecord(source.locator).cwd &&
    !(await sameDirectory(String(gatewayRecord(source?.locator).cwd), input.cwd))
  )
    throw new HermesGatewayHistoryError(
      "unsupported",
      "Hermes gateway preserves the native Session working directory",
    );
  let nativeRef = source;
  let sourceHistory: HermesGatewayHistory | undefined;
  try {
    const selection = model ? ((await resolveGatewayModel?.(model)) ?? { model }) : undefined;
    // A warm transport from the pool already prepared (delegation skill) and
    // started (bridge + capabilities); skip straight to the session RPCs.
    if (!transport.started) {
      await transport.prepareSession();
      await transport.start();
    }
    if (source && (input.kind === "fork" || input.kind === "rollbackLastTurn")) {
      sourceHistory = new HermesGatewayHistory({
        python: transport.runtime,
        cwd: transport.cwd,
        environment: transport.environment,
        nativeSessionId: source.nativeSessionId,
      });
      nativeRef = await sourceHistory.derive(
        input.kind === "fork" ? { checkpoint: input.checkpoint } : { rollbackLastTurn: true },
      );
    }
    // Explicit routes keep the provider separate from the literal model name.
    const response = await transport.request(
      nativeRef ? "session.resume" : "session.create",
      // Canonical wire (hermes-gateway-v1, CanonicalCreateParams/CanonicalResumeParams):
      // no close_on_disconnect / eager_build keys, and the effort key is "reasoning".
      nativeRef
        ? { session_id: nativeRef.nativeSessionId, omit_messages: true }
        : {
            cwd: input.cwd,
            ...gatewayCreateSurfaceParams(transport.sessionCreateSupport),
            ...selection,
            ...(input.kind === "create" && input.thinkingOptionId
              ? { reasoning: input.thinkingOptionId }
              : {}),
          },
    );
    const runtimeId = gatewayString(response.session_id);
    const storedId = nativeRef?.nativeSessionId || gatewayString(response.stored_session_id);
    if (!runtimeId || !storedId) throw new Error("Hermes gateway did not return Session identity");
    const info = gatewayRecord(response.info);
    // Canonical lazy sessions build their agent on the first prompt and never emit
    // a non-lazy session.info event (the official TUI renders lazy info with
    // placeholders), so waiting here always times out. The lazy snapshot carries
    // cwd/model/provider already.
    const nativeCwd = gatewayString(info.cwd);
    if (nativeCwd && !(await sameDirectory(nativeCwd, input.cwd)))
      throw new HermesGatewayHistoryError(
        "unsupported",
        "Hermes resumed a different native working directory",
      );
    const bridge = new HermesGatewaySessionTransport(
      transport,
      runtimeId,
      storedId,
      info,
      {
        revision: response.revision,
        generation: response.execution_generation,
        subscriptionId: response.subscription_id,
      },
      transport.delegationGuidance,
      resolveGatewayModel,
      HERMES_SURFACE_GUIDANCE,
    );
    // An approval the gateway already waits on rides the create/resume
    // snapshot's prompts list; it is answered on the first turn context.
    bridge.adoptPendingPrompts(response.prompts);
    // Canonical create persists the state.db row itself (source, cwd, frozen
    // model/reasoning policy), and a fresh session's public id IS its physical
    // id, so the create path needs no helper interpreter at all; resume/fork
    // still reconcile through the native reader. After a compaction rotation
    // the public Native Ref and the physical transcript id legitimately
    // diverge (the public id is stable, the physical row moves), so identity
    // reconciliation only requires the physical row to RESOLVE — never to be
    // equal.
    if (nativeRef) {
      // Throws when the persisted row cannot be resolved at all; a resolved
      // row that differs from the public id is a legal compaction rotation.
      await bridge.history.resolvePhysicalSessionId();
    }
    // Every selection is confirmed by the live native agent, including persisted runtime settings.
    if (model) await bridge.setModel(model, selection);
    if (input.kind !== "fork" && input.thinkingOptionId)
      await bridge.setThinking(input.thinkingOptionId);
    const desiredMode =
      input.kind === "create" && input.executionPolicy === "unattended-full-access"
        ? "dont_ask"
        : mode;
    if (desiredMode) await bridge.setPermissionMode(desiredMode);
    const open = await bridge.openResult(selection);
    return new HermesSession({
      nativeRef: nativeSessionRefSchema.parse({
        harnessId: "hermes",
        nativeSessionId: storedId,
        formatVersion: 1,
        locator: {
          transport: "gateway",
          cwd: input.cwd,
          permissionModeId: open.session.modes?.currentModeId,
        },
      }),
      transport: bridge,
      open,
      onSettle,
      watchNativeTitle: (publish) => bridge.watchTitle(publish),
      ...(resolveThinkingOptions ? { resolveThinkingOptions } : {}),
    });
  } catch (error) {
    await transport.close().catch(() => undefined);
    if (sourceHistory && nativeRef)
      await sourceHistory.discardDerived(nativeRef).catch(() => false);
    throw error;
  }
}
