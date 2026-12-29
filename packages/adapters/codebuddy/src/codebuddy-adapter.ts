import { createCodeBuddyUsageStatistics } from "./usage-statistics.js";
import { stat } from "node:fs/promises";
import type {
  HarnessAdapter,
  HarnessAuthCapability,
  HarnessInspection,
  HarnessResult,
  HarnessSession,
  HostThreadSnapshot,
  InspectHarnessInput,
  OpenSessionInput,
  ReadThreadSnapshotInput,
} from "@codexhost/harness-adapter";
import { harnessInspectionSchema, type HarnessCommandCatalog } from "@codexhost/shared-contracts";
import {
  CODEBUDDY_AVAILABILITY_TIMEOUT_MS,
  CodeBuddyAcpClient,
  type CodeBuddyClient,
  type CodeBuddyClientFactory,
  type CodeBuddyInvocationFactory,
} from "./acp-client.js";
import { codeBuddyInvocation } from "./command.js";
import {
  CODEBUDDY_RUNTIME_PROFILE,
  CodeBuddyError,
  failure,
  nativeError,
  record,
  text,
  type CodeBuddyRuntimeProfile,
} from "./common.js";
import {
  capabilitiesForProfile,
  openedConfiguration,
  normalizeStoredCodeBuddyModelRef,
} from "./configuration.js";
import { deriveCodeBuddySession } from "./derivation.js";
import {
  codeBuddyCanonicalCwd,
  readNativeHistory,
  snapshotFromHistory,
  validateNativeRef,
} from "./history.js";
import { CodeBuddySessionImport } from "./session-import.js";
import { CodeBuddySession, type CodeBuddyHistoryReader } from "./session.js";
import { readCodeBuddyChild } from "./subagent-history.js";
import type { HarnessSubagentCapability } from "@codexhost/harness-adapter";
import { CODEBUDDY_COMMAND_CATALOG, nativeCommandsEnabled } from "./slash-commands.js";
import { createCodeBuddyAuth, type CodeBuddyAuthController } from "./auth.js";

export interface CodeBuddyAdapterOptions {
  environment?: NodeJS.ProcessEnv;
  authSlotsDir?: string;
  clientFactory?: CodeBuddyClientFactory;
  readHistory?: CodeBuddyHistoryReader;
  profile?: CodeBuddyRuntimeProfile;
  invocationFactory?: CodeBuddyInvocationFactory;
}

export class CodeBuddyAdapter implements HarnessAdapter {
  readonly normalizeStoredModelRef = normalizeStoredCodeBuddyModelRef;
  readonly harnessId;
  readonly auth?: HarnessAuthCapability;
  readonly #auth?: CodeBuddyAuthController;
  /**
   * A probe starts the native CLI, so the Host must not cut it off before the ACP client gives
   * up on the same cold start.
   */
  readonly availabilityTimeoutMs = CODEBUDDY_AVAILABILITY_TIMEOUT_MS;
  readonly commandCatalog?: HarnessCommandCatalog;
  readonly liveCommandCatalog?: boolean;
  readonly sessionImport: CodeBuddySessionImport;
  readonly usageStatistics: ReturnType<typeof createCodeBuddyUsageStatistics>;
  readonly subagents: HarnessSubagentCapability = {
    supportsAvailableOnly: true,
    readSnapshot: async ({ parent, nativeSubagentId, cwd }) => {
      try {
        if (this.#closed) return failure("invalidState", "Adapter is closed", this.#profile);
        const session = [...this.#sessions].find(
          (s) => s.initialState.nativeRef?.nativeSessionId === parent.nativeSessionId,
        );
        const snapshot = await readCodeBuddyChild(
          parent,
          nativeSubagentId,
          cwd,
          session?.environment ?? this.#environment,
          session?.subagents.state(nativeSubagentId)?.status,
          this.#profile,
        );
        return { ok: true, value: snapshot };
      } catch (error) {
        return { ok: false, error: nativeError(error, this.#profile) };
      }
    },
  };
  readonly #environment: NodeJS.ProcessEnv;
  readonly #profile: CodeBuddyRuntimeProfile;
  readonly #factory: CodeBuddyClientFactory;
  readonly #invocation: CodeBuddyInvocationFactory;
  readonly #sessions = new Set<CodeBuddySession>();
  readonly #inspections = new Set<CodeBuddyClient>();
  readonly #cache = new Map<
    string,
    { availability: Promise<HarnessInspection>; full?: Promise<HarnessInspection> }
  >();
  #closed = false;
  readonly #abort = new AbortController();
  readonly #derivations = new Set<Promise<unknown>>();
  constructor(readonly options: CodeBuddyAdapterOptions = {}) {
    this.#profile = options.profile ?? CODEBUDDY_RUNTIME_PROFILE;
    this.harnessId = this.#profile.harnessId;
    if (nativeCommandsEnabled(this.#profile)) {
      const commandCatalog =
        this.#profile.staticCommandCatalog ??
        (this.#profile.harnessId === CODEBUDDY_RUNTIME_PROFILE.harnessId
          ? CODEBUDDY_COMMAND_CATALOG
          : undefined);
      if (commandCatalog) this.commandCatalog = commandCatalog;
      if (!this.#profile.staticCommandCatalog) this.liveCommandCatalog = true;
    }
    this.#environment = { ...(options.environment ?? process.env) };
    if (this.#profile.harnessId === CODEBUDDY_RUNTIME_PROFILE.harnessId) {
      this.#auth = createCodeBuddyAuth({
        ...(options.authSlotsDir ? { authSlotsDir: options.authSlotsDir } : {}),
        environment: this.#environment,
        onAuthChanged: () => {
          this.#cache.clear();
        },
      });
      this.auth = this.#auth;
    }
    this.sessionImport = new CodeBuddySessionImport(this.#environment, this.#profile);
    this.usageStatistics = createCodeBuddyUsageStatistics(this.#environment, this.#profile);
    this.#invocation = options.invocationFactory ?? codeBuddyInvocation;
    this.#factory =
      options.clientFactory ??
      ((clientOptions) => new CodeBuddyAcpClient(clientOptions, undefined, this.#invocation));
  }

  /**
   * Stateless cold history read from the persisted JSONL: never opens or spawns an ACP Session.
   * Host `readCold` / read-only Side Chat viewers rely on this before considering any resume.
   */
  async readSnapshot(input: ReadThreadSnapshotInput): Promise<HarnessResult<HostThreadSnapshot>> {
    if (this.#closed) return failure("invalidState", "Adapter is closed", this.#profile);
    try {
      validateNativeRef(input.nativeRef, this.#profile);
      const environment = { ...this.#environment };
      if (input.environment) {
        for (const [key, value] of Object.entries(input.environment)) {
          if (value !== undefined) environment[key] = value;
        }
      }
      const readHistory = this.options.readHistory ?? readNativeHistory;
      const contents = await readHistory(input.cwd, input.nativeRef, environment, this.#profile);
      if (this.#closed)
        return failure("invalidState", "Adapter closed while reading history", this.#profile);
      return {
        ok: true,
        value: snapshotFromHistory(contents, input.nativeRef, input.cwd, this.#profile),
      };
    } catch (error) {
      return { ok: false, error: nativeError(error, this.#profile) };
    }
  }

  inspect(input: InspectHarnessInput = {}): Promise<HarnessInspection> {
    const cwd = input.cwd ?? process.cwd();
    if (input.refresh) this.#cache.clear();
    const cached = this.#cache.get(cwd);
    if (input.purpose === "availability") {
      const availability = cached?.availability ?? this.#inspect(cwd);
      if (!cached) this.#cache.set(cwd, { availability });
      const supplemental = this.#profile.supplementalModels;
      if (!supplemental) return availability;
      return availability.then(async (inspection) => {
        if (inspection.status !== "ready") return inspection;
        return harnessInspectionSchema.parse({
          ...inspection,
          catalog: await supplemental.extend(inspection.catalog, []),
        });
      });
    }
    if (cached?.full) return cached.full;
    // Share the handshake with availability callers while the full inspection loads Models.
    const availability = Promise.withResolvers<HarnessInspection>();
    const entry: {
      availability: Promise<HarnessInspection>;
      full?: Promise<HarnessInspection>;
    } = {
      availability: availability.promise,
    };
    entry.full = this.#inspect(cwd, availability.resolve, (failed) => {
      if (this.#cache.get(cwd) === entry) {
        entry.availability = Promise.resolve(failed);
      }
    });
    this.#cache.set(cwd, entry);
    return entry.full;
  }

  async #inspect(
    cwd: string,
    reportAvailability?: (result: HarnessInspection) => void,
    updateAvailability?: (result: HarnessInspection) => void,
  ): Promise<HarnessInspection> {
    let availability: HarnessInspection | undefined;
    let client: CodeBuddyClient | undefined;
    try {
      if (this.#closed) throw new CodeBuddyError("invalidState", "Adapter is closed");
      if (!(await stat(cwd)).isDirectory())
        throw new CodeBuddyError("invalidRequest", "Working directory is not a directory");
      const environment = this.#auth
        ? await this.#auth.resolveEnvironment(this.#environment)
        : this.#environment;
      // Protocol-only disposable Session: no prompt, transcript or user Session is persisted.
      client = this.#factory({
        cwd,
        environment,
        ephemeral: true,
        handlers: {
          update: () => {},
          fault: () => {},
          permission: async () => ({ outcome: { outcome: "cancelled" } }),
          question: async () => ({ outcome: "cancelled" }),
        },
      });
      this.#inspections.add(client);
      await client.initialize();
      availability = harnessInspectionSchema.parse({
        status: "ready",
        catalog: { models: [], thinkingOptions: [] },
        capabilities: {
          configuration: {
            selectModel: false,
            selectThinkingOption: false,
            selectPermissionMode: false,
            permissionModeScope: "live",
          },
          history: capabilitiesForProfile(this.#profile).history,
        },
      });
      const supplemental = this.#profile.supplementalModels;
      if (!reportAvailability) return availability;
      reportAvailability(availability);
      const opened = await client.open(cwd);
      const config = await openedConfiguration(
        opened.configOptions,
        this.#profile,
        environment,
        record(opened.models).availableModels,
      );
      return harnessInspectionSchema.parse({
        status: "ready",
        catalog: supplemental
          ? await supplemental.extend(config.catalog, config.listedIds, config.options)
          : config.catalog,
        permissionModes: config.permissionModes,
        capabilities: capabilitiesForProfile(this.#profile),
      });
    } catch (error) {
      const issue = nativeError(error, this.#profile);
      const failed: HarnessInspection = {
        status: issue.code === "notInstalled" ? "notInstalled" : "unavailable",
        error: issue,
      };
      if (!availability) reportAvailability?.(failed);
      else if (issue.code === "authenticationRequired") updateAvailability?.(failed);
      return failed;
    } finally {
      if (client) {
        await client.close().catch(() => {});
        this.#inspections.delete(client);
      }
    }
  }

  async open(input: OpenSessionInput): Promise<HarnessResult<HarnessSession>> {
    if (this.#closed) return failure("invalidState", "Adapter is closed", this.#profile);
    if (
      input.kind === "create" &&
      input.executionPolicy === "unattended-full-access" &&
      input.permissionModeId &&
      input.permissionModeId !== "fullAccess"
    )
      return failure(
        "invalidRequest",
        "Unattended execution requires native fullAccess permissions",
        this.#profile,
      );
    let session: CodeBuddySession | undefined;
    try {
      if (!(await stat(input.cwd)).isDirectory())
        throw new CodeBuddyError("invalidRequest", "Working directory is not a directory");
      if (this.#closed)
        throw new CodeBuddyError("invalidState", "Adapter closed while opening Session");
      if (input.kind === "resume") validateNativeRef(input.nativeRef, this.#profile);
      const sessionEnvironment = this.#auth
        ? await this.#auth.resolveEnvironment(this.#environment, input.environment)
        : { ...this.#environment, ...input.environment };
      if (input.kind === "fork" || input.kind === "rollbackLastTurn") {
        const capabilities = capabilitiesForProfile(this.#profile).history;
        if (
          (input.kind === "fork" && !capabilities.fork) ||
          (input.kind === "rollbackLastTurn" && !capabilities.rollbackLastTurn)
        )
          throw new CodeBuddyError(
            "unsupported",
            `${this.#profile.displayName} does not expose this verified history operation`,
          );
        const sourceRef = input.sourceRef;
        validateNativeRef(sourceRef, this.#profile);
        const source = [...this.#sessions].find(
          (candidate) =>
            candidate.initialState.nativeRef?.nativeSessionId === sourceRef.nativeSessionId,
        );
        const snapshot = await source?.readSnapshot();
        if (this.#closed)
          throw new CodeBuddyError("invalidState", "Adapter closed while reading source Session");
        if (snapshot && !snapshot.ok) return snapshot;
        const boundCwd = text(record(sourceRef.locator).boundCwd);
        const sourceCwd = (source?.input.cwd ?? boundCwd) || input.cwd;
        if (
          input.kind === "fork" &&
          !capabilities.forkAcrossCwd &&
          codeBuddyCanonicalCwd(sourceCwd) !== codeBuddyCanonicalCwd(input.cwd)
        )
          throw new CodeBuddyError(
            "unsupported",
            `${this.#profile.displayName} does not support cross-directory Fork`,
          );
        const derivation = deriveCodeBuddySession({
          input,
          sourceCwd,
          environment: sessionEnvironment,
          factory: this.#factory,
          invocationFactory: this.#invocation,
          profile: this.#profile,
          signal: this.#abort.signal,
          ...(snapshot?.ok && snapshot.value.state ? { state: snapshot.value.state } : {}),
        });
        this.#derivations.add(derivation);
        try {
          input = await derivation;
        } finally {
          this.#derivations.delete(derivation);
        }
      }
      if (this.#closed)
        throw new CodeBuddyError("invalidState", "Adapter closed while opening Session");
      session = new CodeBuddySession(
        input,
        sessionEnvironment,
        this.#factory,
        this.options.readHistory,
        () => {
          if (session) this.#sessions.delete(session);
        },
        this.#profile,
      );
      this.#sessions.add(session);
      await session.initialize();
      if (this.#closed)
        throw new CodeBuddyError("invalidState", "Adapter closed while opening Session");
      return { ok: true, value: session };
    } catch (error) {
      if (session) {
        await session.close().catch(() => {});
        this.#sessions.delete(session);
      }
      const issue =
        record(error).code === "ENOENT"
          ? new CodeBuddyError("invalidRequest", "Working directory does not exist")
          : error;
      return { ok: false, error: nativeError(issue, this.#profile) };
    }
  }

  async close() {
    this.#closed = true;
    this.#abort.abort();
    await Promise.allSettled([this.sessionImport.close(), ...this.#derivations]);
    const results = await Promise.allSettled(
      [...this.#sessions, ...this.#inspections].map((resource) => resource.close()),
    );
    this.#sessions.clear();
    this.#inspections.clear();
    this.#cache.clear();
    const errors = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    if (errors.length)
      throw new AggregateError(errors, `${this.#profile.displayName} process cleanup failed`);
  }
}
