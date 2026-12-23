import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import type {
  HarnessAdapter,
  HarnessAuthCapability,
  HarnessResult,
  HarnessSession,
  HarnessSubagentCapability,
  HostThreadSnapshot,
  InspectHarnessInput,
  OpenSessionInput,
  ReadThreadSnapshotInput,
} from "@codexhost/harness-adapter";
import {
  harnessInspectionSchema,
  type HarnessInspection,
  type HarnessInstallationState,
} from "@codexhost/shared-contracts";
import { AcpTransport } from "./acp-transport.js";
import {
  createMiniMaxAuth,
  type MiniMaxAuthController,
  type MiniMaxRunLogout,
  type MiniMaxSpawnLogin,
} from "./auth.js";
import { capabilities, Configuration } from "./configuration.js";
import { readHistory, validateSessionRef } from "./history.js";
import { cliVersion, dataRoot, resolveMiniMaxCode } from "./installation.js";
import {
  BYPASS_PERMISSIONS,
  failure,
  HARNESS_ID,
  isSessionId,
  MiniMaxError,
  nativeError,
  record,
  supportsCliVersion,
} from "./native.js";
import { MiniMaxSession } from "./session.js";
import { MiniMaxCodeSessionImport } from "./session-import.js";
import { readSubagentHistory } from "./subagent-history.js";

const INSTALLATION = "https://github.com/MiniMax-AI/MiniMax-Code#installation";
const AVAILABILITY_TTL_MS = 30_000;

function workspace(cwd: string): string {
  try {
    const real = realpathSync(cwd);
    if (statSync(real).isDirectory()) return real;
  } catch {
    /* The workspace must exist before opening native storage or a child. */
  }
  throw new MiniMaxError("invalidRequest", "MiniMax Code workspace must be an existing directory");
}

async function verifiedCli(
  invocation: ReturnType<typeof resolveMiniMaxCode>,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<string> {
  const version = await cliVersion(invocation, env, cwd);
  if (!supportsCliVersion(version))
    throw new MiniMaxError("unsupported", "MiniMax Code requires CLI version 0.7.1 or later");
  return version;
}

export interface MiniMaxCodeAdapterOptions {
  readonly authSlotsDir?: string;
  readonly spawnLogin?: MiniMaxSpawnLogin;
  readonly runLogout?: MiniMaxRunLogout;
  readonly promptIdleTimeoutMs?: number;
}

export class MiniMaxCodeAdapter implements HarnessAdapter {
  readonly harnessId = HARNESS_ID;
  readonly liveCommandCatalog = true;
  readonly sessionImport: MiniMaxCodeSessionImport;
  readonly auth: HarnessAuthCapability;
  readonly #auth: MiniMaxAuthController;
  readonly #sessions = new Set<MiniMaxSession>();
  readonly #inspections = new Set<AcpTransport>();
  readonly #promptIdleTimeoutMs: number | undefined;
  #availability: { cwd: string; checkedAt: number } | undefined;
  #closed = false;

  constructor(
    readonly environment: NodeJS.ProcessEnv,
    readonly launchCommand?: string,
    options: MiniMaxCodeAdapterOptions = {},
  ) {
    this.sessionImport = new MiniMaxCodeSessionImport(environment);
    this.#promptIdleTimeoutMs = options.promptIdleTimeoutMs;
    this.#auth = createMiniMaxAuth({
      ...(options.authSlotsDir ? { authSlotsDir: options.authSlotsDir } : {}),
      environment: this.environment,
      resolveInvocation: () => resolveMiniMaxCode(this.environment, this.launchCommand),
      ...(options.spawnLogin ? { spawnLogin: options.spawnLogin } : {}),
      ...(options.runLogout ? { runLogout: options.runLogout } : {}),
      onAuthChanged: () => {
        this.#availability = undefined;
      },
    });
    this.auth = this.#auth;
  }

  async installation(action: "check" | "update"): Promise<HarnessInstallationState> {
    if (action === "update")
      throw new MiniMaxError("unsupported", "Update MiniMax Code using its original installer");
    return {
      currentVersion: await cliVersion(
        resolveMiniMaxCode(this.environment, this.launchCommand),
        this.environment,
      ),
      latestVersion: "Unknown",
      latestVersionKind: "unknown",
      updateAvailable: false,
      canUpdate: false,
      manualUpdateUrl: INSTALLATION,
    };
  }

  async inspect(input: InspectHarnessInput = {}): Promise<HarnessInspection> {
    let transport: AcpTransport | undefined;
    let inspectionSessionId: string | undefined;
    try {
      this.#requireOpen();
      const cwd = workspace(input.cwd ?? process.cwd());
      const availabilityOnly = input.purpose === "availability";
      if (input.refresh) this.#availability = undefined;
      if (
        availabilityOnly &&
        this.#availability?.cwd === cwd &&
        Date.now() - this.#availability.checkedAt < AVAILABILITY_TTL_MS
      )
        return this.#available();
      const env = await this.#auth.resolveEnvironment(this.environment);
      const invocation = resolveMiniMaxCode(env, this.launchCommand);
      const version = await verifiedCli(invocation, env, cwd);
      this.#requireOpen();
      if (availabilityOnly) {
        this.#availability = { cwd, checkedAt: Date.now() };
        return this.#available();
      }
      transport = new AcpTransport(
        invocation,
        cwd,
        env,
        {
          sessionUpdate: () => {},
          requestPermission: () => ({ outcome: { outcome: "cancelled" } }),
        },
        () => {},
      );
      this.#inspections.add(transport);
      const initialized = await transport.initialize(version);
      if (initialized.agentCapabilities?.loadSession !== true)
        throw new MiniMaxError("unsupported", "MiniMax Code does not advertise Session load");
      const response = await transport.rpc(
        transport.connection.newSession({ cwd, mcpServers: [] }),
        30_000,
      );
      if (!isSessionId(response?.sessionId))
        throw new MiniMaxError("protocolError", "MiniMax Code did not return a valid Session ID");
      if (initialized.agentCapabilities.sessionCapabilities?.close != null)
        inspectionSessionId = response.sessionId;
      const configuration = new Configuration(response.configOptions);
      const { catalog, permissionModes } = configuration;
      if (!catalog.models.length || !catalog.defaultModel)
        throw new MiniMaxError(
          "unavailable",
          "MiniMax Code has no ready Model; configure a Provider in mcode",
        );
      this.#requireOpen();
      return harnessInspectionSchema.parse({
        status: "ready",
        catalog,
        ...(permissionModes ? { permissionModes } : {}),
        capabilities: capabilities(configuration),
      });
    } catch (caught) {
      const error = nativeError(caught);
      return { status: error.code === "notInstalled" ? "notInstalled" : "unavailable", error };
    } finally {
      if (transport) {
        await transport.close(inspectionSessionId);
        this.#inspections.delete(transport);
      }
    }
  }

  #available(): HarnessInspection {
    return {
      status: "ready",
      catalog: { models: [], thinkingOptions: [], thinkingOptionsScope: "activeModel" },
      capabilities: capabilities(),
    };
  }

  async readSnapshot(input: ReadThreadSnapshotInput): Promise<HarnessResult<HostThreadSnapshot>> {
    try {
      this.#requireOpen();
      const cwd = workspace(input.cwd);
      const root = dataRoot({ ...this.environment, ...input.environment }, cwd);
      return { ok: true, value: readHistory(root, cwd, validateSessionRef(input.nativeRef, root)) };
    } catch (error) {
      return failure(error);
    }
  }

  readonly subagents: HarnessSubagentCapability = {
    supportsAvailableOnly: true,
    readSnapshot: async (input) => {
      try {
        this.#requireOpen();
        const cwd = workspace(input.cwd);
        const root = record(input.parent.locator)?.dataRoot;
        if (typeof root !== "string" || !path.isAbsolute(root) || root !== path.normalize(root))
          throw new MiniMaxError("invalidRequest", "MiniMax Code parent has an invalid data root");
        const parent = validateSessionRef(input.parent, root);
        if (path.relative(root, realpathSync(root)) !== "")
          throw new MiniMaxError(
            "invalidRequest",
            "MiniMax Code parent data root is not canonical",
          );
        let createdAtMs: number | undefined;
        for (const session of this.#sessions) {
          if (session.root !== root || session.cwd !== cwd) continue;
          createdAtMs = session.childCreatedAtMs(parent, input.nativeSubagentId);
          if (createdAtMs !== undefined) break;
        }
        return {
          ok: true,
          value: readSubagentHistory(root, cwd, parent, input.nativeSubagentId, createdAtMs),
        };
      } catch (error) {
        return failure(error);
      }
    },
  };

  async open(input: OpenSessionInput): Promise<HarnessResult<HarnessSession>> {
    let session: MiniMaxSession | undefined;
    try {
      this.#requireOpen();
      if (input.kind !== "create" && input.kind !== "resume") {
        throw new MiniMaxError(
          "unsupported",
          "MiniMax Code does not support this Session operation",
        );
      }
      if (
        input.kind === "create" &&
        input.executionPolicy === "unattended-full-access" &&
        input.permissionModeId &&
        input.permissionModeId !== BYPASS_PERMISSIONS
      ) {
        throw new MiniMaxError(
          "invalidRequest",
          "unattended-full-access requires MiniMax Code's bypassPermissions mode",
        );
      }
      const env = await this.#auth.resolveEnvironment(this.environment, input.environment);
      const cwd = workspace(input.cwd);
      const root = dataRoot(env, cwd);
      if (input.kind === "resume") validateSessionRef(input.nativeRef, root);
      const invocation = resolveMiniMaxCode(env, this.launchCommand);
      const version = await verifiedCli(invocation, env, cwd);
      this.#requireOpen();
      const opened = new MiniMaxSession(
        cwd,
        root,
        invocation,
        env,
        () => this.#sessions.delete(opened),
        this.#promptIdleTimeoutMs === undefined
          ? {}
          : { promptIdleTimeoutMs: this.#promptIdleTimeoutMs },
      );
      session = opened;
      this.#sessions.add(opened);
      await session.initialize(version, input);
      this.#requireOpen();
      return { ok: true, value: session };
    } catch (error) {
      await session?.close();
      return failure(error);
    }
  }

  #requireOpen(): void {
    if (this.#closed) throw new MiniMaxError("invalidState", "MiniMax Code Adapter is closed");
  }

  async close(): Promise<void> {
    this.#closed = true;
    await Promise.all([
      Promise.resolve(this.#auth.dispose?.()),
      ...[...this.#sessions].map((session) => session.close()),
      ...[...this.#inspections].map((transport) => transport.close()),
      this.sessionImport.close(),
    ]);
  }
}
