import { ZcodeAccountQuota } from "./account-quota.js";
import { createZcodeUsageStatistics } from "./usage-statistics.js";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { HarnessLocalPage } from "@codexhost/harness-adapter/plugin";
import { stat } from "node:fs/promises";
import type {
  HarnessAdapter,
  HarnessInspection,
  HarnessResult,
  HarnessSession,
  InspectHarnessAccountInput,
  InspectHarnessInput,
  OpenSessionInput,
} from "@codexhost/harness-adapter";
import { nativeSessionRefSchema, type HarnessModelRef } from "@codexhost/shared-contracts";
import type { ZcodeInstallation } from "./installation.js";
import { CliTransport, type TransportOptions } from "./transport.js";
import type { ReadSystemKeyOptions } from "./credential-keyring.js";
import {
  createZcodeVerifier,
  type ZcodeVerifier,
  type ZcodeVerifierOptions,
} from "./verification/index.js";
import { ZcodeSession } from "./session.js";
import {
  ZCODE_ID,
  modelCatalog,
  permissionModes,
  selectNativeModel,
  sameNativeModel,
  normalizeStoredZcodeModelRef,
} from "./models.js";
import { ZCODE_CAPABILITIES } from "./capabilities.js";
import { snapshotSchema, record, type NativeModel, type NativeSnapshot } from "./protocol.js";
import { nativeError, ZcodeError, failure } from "./errors.js";
import { sameWorkspaceDirectory } from "./workspace-directory.js";
import { COMMAND_CATALOG } from "./commands.js";
import { ZcodeAuthController, type ZcodeAuthDependencies } from "./auth.js";

export interface ZcodeAdapterOptions {
  environment?: NodeJS.ProcessEnv;
  /** ZCode application location; defaults to CODEXHOST_ZCODE_APP or the platform default. */
  app?: string;
  /** Account-quota fetch; injectable so tests never need the real gateways. */
  fetch?: typeof fetch;
  /** Account-quota App resolution; injectable so tests never need a real ZCode Desktop. */
  resolveInstallation?: () => Promise<ZcodeInstallation>;
  timeoutMs?: number;
  managedRemoteHost?: boolean;
  authDependencies?: ZcodeAuthDependencies;
  openLocalPage?: (url: string) => Promise<HarnessLocalPage>;
  createVerifier?: (options: ZcodeVerifierOptions) => ZcodeVerifier;
  createTransport?: (options: TransportOptions) => CliTransport;
}
/** How long a deferred draft's best-effort close may wait for a native acknowledgement. */
const DRAFT_CLOSE_ACK_TIMEOUT_MS = 1_000;

/** A deferred native draft yields the full model catalog and is discarded unpersisted. */
async function readCatalog(transport: CliTransport) {
  const draft = snapshotSchema.parse(await transport.request("createDraftSession"));
  // A deferred draft never persists before its first input. Cleanup is best effort: a
  // silent or failed session/close must not hold an inspection or session creation, nor
  // fault a live transport later.
  await transport
    .request(
      "closeSession",
      { sessionId: draft.session.sessionId, expectedPersistence: "deferred" },
      { timeoutMs: DRAFT_CLOSE_ACK_TIMEOUT_MS, softTimeout: true },
    )
    .catch(() => undefined);
  return draft.settings;
}

function assertOpenSnapshot(snapshot: NativeSnapshot, cwd: string) {
  if (!sameWorkspaceDirectory(snapshot.session.workspace.workspacePath, cwd))
    throw new ZcodeError("protocolError", "ZCode Session belongs to a different workspace");
  if (snapshot.projection.currentTurnId || snapshot.session.status === "running")
    throw new ZcodeError("sessionBusy", "ZCode Session is executing native work", true);
}

export class ZcodeAdapter implements HarnessAdapter {
  readonly harnessId = ZCODE_ID;
  readonly commandCatalog = COMMAND_CATALOG;
  readonly #inspectedModels = new Map<string, ReturnType<typeof modelCatalog>>();
  readonly normalizeStoredModelRef: NonNullable<HarnessAdapter["normalizeStoredModelRef"]> = (
    ref,
    catalog,
  ) => {
    let match: HarnessModelRef | undefined;
    for (const models of this.#inspectedModels.values()) {
      if (!isDeepStrictEqual(models.catalog, catalog)) continue;
      const candidate = normalizeStoredZcodeModelRef(ref, models.index);
      if (!candidate || (match && match.id !== candidate.id)) return undefined;
      match = candidate;
    }
    return match;
  };
  #closed = false;
  #sessions = new Set<ZcodeSession>();
  #transports = new Set<CliTransport>();
  #opening = new Set<string>();
  #inflightInspect = new Map<
    string,
    { keyOptions: ReadSystemKeyOptions; task: Promise<HarnessInspection> }
  >();
  // One verification page and SDK instance for the whole Host, as in ZCode Desktop.
  #verifier: ZcodeVerifier | undefined;
  #prewarmed = false;
  readonly usageStatistics: ReturnType<typeof createZcodeUsageStatistics>;
  readonly #accountQuota: ZcodeAccountQuota;
  readonly auth: ZcodeAuthController;
  constructor(readonly options: ZcodeAdapterOptions = {}) {
    const environment = options.environment ?? process.env;
    this.usageStatistics = createZcodeUsageStatistics(environment);
    this.auth = new ZcodeAuthController({
      environment,
      app: options.app,
      managedRemoteHost: options.managedRemoteHost === true,
      dependencies: options.authDependencies,
      onAuthChanged: () => {
        this.#inspectedModels.clear();
        this.#accountQuota.reset();
      },
    });
    this.#accountQuota = new ZcodeAccountQuota({
      environment,
      ...(options.app ? { app: options.app } : {}),
      ...(options.fetch ? { fetch: options.fetch } : {}),
      ...(options.resolveInstallation ? { resolveInstallation: options.resolveInstallation } : {}),
    });
  }
  inspectAccounts(input?: InspectHarnessAccountInput) {
    return this.#closed
      ? Promise.resolve([])
      : this.#accountQuota.inspectAccounts(
          input?.allowCredentialRefresh === false ? { allowCredentialRefresh: false } : undefined,
        );
  }
  async inspectAccount(input?: InspectHarnessAccountInput) {
    return (await this.inspectAccounts(input))[0] ?? null;
  }
  credits() {
    return this.#closed ? null : this.#accountQuota.credits();
  }
  refreshCredits() {
    return this.#closed ? Promise.resolve(null) : this.#accountQuota.refreshCredits();
  }
  #sharedVerifier = (appVersion: string) =>
    (this.#verifier ??= (this.options.createVerifier ?? createZcodeVerifier)({
      appVersion,
      ...(this.options.openLocalPage ? { openLocalPage: this.options.openLocalPage } : {}),
    }));
  async #transport(
    cwd: string,
    environment?: NodeJS.ProcessEnv,
    keyOptions?: ReadSystemKeyOptions,
  ) {
    if (this.#closed) throw new ZcodeError("invalidState", "ZCode Adapter is closed");
    if (!(await stat(cwd)).isDirectory())
      throw new ZcodeError("invalidRequest", "ZCode workspace is not a directory");
    const options: TransportOptions = {
      cwd,
      environment: { ...(this.options.environment ?? process.env), ...environment },
      ...(this.options.app ? { app: this.options.app } : {}),
      ...(this.options.timeoutMs ? { timeoutMs: this.options.timeoutMs } : {}),
      ...(keyOptions ? { keyOptions } : {}),
      verifier: this.#sharedVerifier,
    };
    const transport = this.options.createTransport
      ? this.options.createTransport(options)
      : new CliTransport(options);
    this.#transports.add(transport);
    try {
      await transport.start();
      return transport;
    } catch (error) {
      this.#transports.delete(transport);
      await transport.close();
      throw error;
    }
  }
  async inspect(input: InspectHarnessInput = {}): Promise<HarnessInspection> {
    const cwd = path.resolve(input.cwd ?? process.cwd());
    const access = input.credentialAccess;
    return this.#inspect(cwd, access ? { access, requestedAt: performance.now() } : {});
  }
  async #inspect(cwd: string, keyOptions: ReadSystemKeyOptions): Promise<HarnessInspection> {
    const { access } = keyOptions;
    const existing = this.#inflightInspect.get(cwd);
    if (existing) {
      if (access) {
        const { skipped } = existing.keyOptions;
        if (skipped && (skipped === "allow" || access === "retry")) {
          await existing.task;
          return this.#inspect(cwd, keyOptions);
        }
        if (
          !existing.keyOptions.access ||
          (access === "retry" && existing.keyOptions.access !== "retry")
        )
          Object.assign(existing.keyOptions, keyOptions);
      }
      return existing.task;
    }
    const task = this.#runInspect(cwd, keyOptions).finally(() => this.#inflightInspect.delete(cwd));
    this.#inflightInspect.set(cwd, { keyOptions, task });
    return task;
  }
  async #runInspect(cwd: string, keyOptions: ReadSystemKeyOptions): Promise<HarnessInspection> {
    let transport: CliTransport | undefined;
    try {
      transport = await this.#transport(cwd, undefined, keyOptions);
      const settings = await readCatalog(transport);
      const models = modelCatalog(settings);
      const { catalog } = models;
      if (!catalog.models.length) {
        const issue = transport.codingPlanIssue ?? transport.credentialIssue;
        const retryable = !transport.credentialIssue;
        return {
          status: "unavailable",
          // A signed-in account without an active plan is not a login problem; only a signed-out
          // ZCode Desktop needs the login prompt.
          error: issue
            ? {
                code: transport.credentialAccessRequired
                  ? "credentialAccessRequired"
                  : "configurationRequired",
                message: issue,
                retryable,
              }
            : !transport.signedIn
              ? {
                  code: "authenticationRequired",
                  message:
                    "ZCode has no available models. Sign in to ZCode Desktop with a Start Plan or Personal Coding Plan account, or add a personal provider, then re-detect ZCode. Team Coding Plan is not supported.",
                  retryable: true,
                }
              : transport.startPlanChecked
                ? {
                    code: "configurationRequired",
                    message:
                      "ZCode is signed in, but the account has no available models: no active Start Plan or event quota, no Personal Coding Plan, and no personal provider. Free trial and event quotas expire; subscribe to GLM Coding Plan or add a personal provider (API Key) in ZCode Desktop, then re-detect ZCode. Team Coding Plan is not supported.",
                    retryable: true,
                  }
                : {
                    // The balance request failed, so a valid Start Plan may just be unreadable now.
                    code: "configurationRequired",
                    message:
                      "ZCode is signed in, but no models are available: the Start Plan balance could not be checked, and there is no Personal Coding Plan or personal provider. Re-detect ZCode in a moment; if this persists, check the network and the account in ZCode Desktop. Team Coding Plan is not supported.",
                    retryable: true,
                  },
        };
      }
      this.#inspectedModels.set(cwd, models);
      return {
        status: "ready",
        catalog,
        permissionModes: permissionModes(settings.mode.current),
        capabilities: ZCODE_CAPABILITIES,
      };
    } catch (error) {
      const e = nativeError(error);
      return { status: e.code === "notInstalled" ? "notInstalled" : "unavailable", error: e };
    } finally {
      if (transport) {
        await transport.close();
        this.#transports.delete(transport);
      }
    }
  }
  async open(input: OpenSessionInput): Promise<HarnessResult<HarnessSession>> {
    if (input.kind === "fork" || input.kind === "rollbackLastTurn")
      return failure(
        "unsupported",
        "ZCode history derivation is not enabled for the ZCode Adapter",
      );
    const parsedRef =
      input.kind === "resume" ? nativeSessionRefSchema.safeParse(input.nativeRef) : undefined;
    if (parsedRef && !parsedRef.success)
      return failure("invalidRequest", "Invalid ZCode Session reference");
    const nativeRef = parsedRef?.data;
    const locator = record(nativeRef?.locator);
    if (
      nativeRef &&
      (nativeRef.harnessId !== ZCODE_ID ||
        nativeRef.formatVersion !== 1 ||
        locator.backend !== "local-service" ||
        typeof locator.cwd !== "string" ||
        !sameWorkspaceDirectory(locator.cwd, input.cwd))
    )
      return failure("invalidRequest", "ZCode Session identity or workspace does not match");
    const key = nativeRef?.nativeSessionId;
    if (key && (this.#opening.has(key) || [...this.#sessions].some((s) => s.sessionId === key)))
      return failure("sessionBusy", "ZCode Session is already open", true);
    if (key) this.#opening.add(key);
    let transport: CliTransport | undefined;
    let createdId: string | undefined;
    try {
      const prewarm = input.kind === "create" && input.prewarm === true;
      transport = await this.#transport(
        path.resolve(input.cwd),
        input.environment,
        prewarm ? undefined : { access: "allow" },
      );
      const credentialIssue = transport.credentialIssue ?? "ZCode credential access is required";
      // A prewarm without the account overlay cannot be reused for the first real turn.
      if (prewarm && transport.credentialAccessRequired)
        throw new ZcodeError("credentialAccessRequired", credentialIssue);
      let snapshot, settings;
      let requestedModel: NativeModel | undefined;
      let requestedMode: string | undefined;
      if (input.kind === "create") {
        settings = await readCatalog(transport);
        const { catalog, index } = modelCatalog(settings);
        if (transport.credentialAccessRequired && !catalog.models.length)
          throw new ZcodeError("credentialAccessRequired", credentialIssue);
        if (
          input.permissionModeId &&
          !permissionModes().modes.some((m) => m.id === input.permissionModeId)
        )
          throw new ZcodeError("invalidRequest", "Unknown ZCode permission mode");
        requestedModel = input.model
          ? selectNativeModel(input.model, index, settings.model.current, input.thinkingOptionId)
          : undefined;
        requestedMode =
          input.executionPolicy === "unattended-full-access" ? "yolo" : input.permissionModeId;
        const created = await transport.command(null, "createSession", {
          workspaceId: input.cwd,
          config: {
            ...(requestedModel ? { modelSelection: requestedModel } : {}),
            // Some ZCode builds accept auto only after the native Session exists.
            ...(requestedMode && requestedMode !== "auto" ? { mode: requestedMode } : {}),
            ...(input.thinkingOptionId ? { thought: input.thinkingOptionId } : {}),
          },
        });
        const result = record(created.result);
        if (
          result.type !== "createSession" ||
          typeof result.sessionId !== "string" ||
          !result.sessionId
        )
          throw new ZcodeError("protocolError", "ZCode did not return a created Session identity");
        createdId = result.sessionId;
        snapshot = snapshotSchema.parse(
          await transport.request("readSession", { sessionId: createdId }),
        );
        if (snapshot.session.sessionId !== createdId)
          throw new ZcodeError("protocolError", "ZCode read a different Session after creation");
      } else {
        snapshot = snapshotSchema.parse(
          await transport.request("resumeSession", { sessionId: input.nativeRef.nativeSessionId }),
        );
        if (snapshot.session.sessionId !== input.nativeRef.nativeSessionId)
          throw new ZcodeError("protocolError", "ZCode resumed a different Session");
        // session/resume carries the full model catalog; session/read carries only the current one.
        settings = snapshot.settings;
      }
      assertOpenSnapshot(snapshot, input.cwd);
      if (input.kind === "create") {
        if (requestedMode === "auto" && snapshot.settings.mode.current !== requestedMode) {
          const sessionId = snapshot.session.sessionId;
          snapshot = snapshotSchema.parse(
            await transport.request("setMode", { sessionId, mode: requestedMode }),
          );
          if (snapshot.session.sessionId !== sessionId)
            throw new ZcodeError("protocolError", "ZCode changed mode for a different Session");
          assertOpenSnapshot(snapshot, input.cwd);
        }
        if (
          requestedModel &&
          (!snapshot.settings.model.current ||
            !sameNativeModel(snapshot.settings.model.current, requestedModel))
        )
          throw new ZcodeError("nativeFailure", "ZCode did not apply the requested model");
        if (
          input.thinkingOptionId &&
          snapshot.settings.thoughtLevel.current !== input.thinkingOptionId
        )
          throw new ZcodeError(
            "nativeFailure",
            "ZCode did not apply the requested thinking option",
          );
        if (requestedMode && snapshot.settings.mode.current !== requestedMode)
          throw new ZcodeError(
            "nativeFailure",
            "ZCode did not apply the requested permission mode",
          );
      }
      if (this.#closed)
        throw new ZcodeError("invalidState", "ZCode Adapter closed while opening a Session");
      const ownedTransport = transport;
      const session = new ZcodeSession(
        ownedTransport,
        snapshot,
        () => {
          this.#sessions.delete(session);
          this.#transports.delete(ownedTransport);
        },
        settings,
      );
      await session.subscribe();
      this.#sessions.add(session);
      // Desktop warms its SDK after sign-in, so the first model request need not load it cold.
      if (!this.#prewarmed && ownedTransport.startPlan) {
        this.#prewarmed = true;
        this.#sharedVerifier(ownedTransport.appVersion).prewarm();
      }
      return { ok: true, value: session };
    } catch (error) {
      if (transport) {
        if (createdId)
          await transport.request("closeSession", { sessionId: createdId }).catch(() => undefined);
        await transport.close();
        this.#transports.delete(transport);
      }
      return { ok: false, error: nativeError(error) };
    } finally {
      if (key) this.#opening.delete(key);
    }
  }
  async close() {
    this.#closed = true;
    this.#accountQuota.close();
    this.auth.dispose();
    this.#inspectedModels.clear();
    await Promise.all([...this.#sessions].map((session) => session.close()));
    await Promise.all([...this.#transports].map((transport) => transport.close()));
    this.#sessions.clear();
    this.#transports.clear();
    await this.#verifier?.close();
  }
}
