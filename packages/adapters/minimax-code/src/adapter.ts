import { realpathSync, statSync } from "node:fs";
import type {
  HarnessAdapter,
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
import { capabilities, providerCatalog } from "./configuration.js";
import { readHistory, validateSessionRef } from "./history.js";
import { cliVersion, dataRoot, resolveMiniMaxCode, runMiniMaxCode } from "./installation.js";
import { failure, HARNESS_ID, MiniMaxError, nativeError, VERIFIED_VERSION } from "./native.js";
import { MiniMaxSession } from "./session.js";
import { readSubagentHistory } from "./subagent-history.js";

const INSTALLATION = "https://github.com/MiniMax-AI/MiniMax-Code#installation";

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
  if (version !== VERIFIED_VERSION)
    throw new MiniMaxError(
      "unsupported",
      "Only MiniMax Code 0.7.1 has a verified ACP and history layout",
    );
  return version;
}

export class MiniMaxCodeAdapter implements HarnessAdapter {
  readonly harnessId = HARNESS_ID;
  readonly liveCommandCatalog = true;
  readonly #sessions = new Set<MiniMaxSession>();
  readonly #inspections = new Set<AcpTransport>();
  #closed = false;

  constructor(
    readonly environment: NodeJS.ProcessEnv,
    readonly launchCommand?: string,
  ) {}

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
    try {
      this.#requireOpen();
      const cwd = workspace(input.cwd ?? process.cwd());
      const invocation = resolveMiniMaxCode(this.environment, this.launchCommand);
      const version = await verifiedCli(invocation, this.environment, cwd);
      this.#requireOpen();
      transport = new AcpTransport(
        invocation,
        cwd,
        this.environment,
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
      const catalog =
        input.purpose === "availability"
          ? { models: [], thinkingOptions: [], thinkingOptionsScope: "activeModel" }
          : providerCatalog(
              JSON.parse(
                await runMiniMaxCode(
                  invocation,
                  ["provider", "list", "--json"],
                  this.environment,
                  cwd,
                ),
              ),
            );
      this.#requireOpen();
      return harnessInspectionSchema.parse({
        status: "ready",
        catalog,
        capabilities: capabilities(),
      });
    } catch (caught) {
      const error = nativeError(caught);
      return { status: error.code === "notInstalled" ? "notInstalled" : "unavailable", error };
    } finally {
      if (transport) {
        this.#inspections.delete(transport);
        await transport.close();
      }
    }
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
    readSnapshot: async (input) => {
      try {
        this.#requireOpen();
        const cwd = workspace(input.cwd);
        const root = dataRoot(this.environment, cwd);
        const parent = validateSessionRef(input.parent, root);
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
      if (input.kind === "create" && input.executionPolicy === "unattended-full-access") {
        throw new MiniMaxError("unsupported", "MiniMax Code does not support unattended execution");
      }
      const env = { ...this.environment, ...input.environment };
      const cwd = workspace(input.cwd);
      const root = dataRoot(env, cwd);
      if (input.kind === "resume") validateSessionRef(input.nativeRef, root);
      const invocation = resolveMiniMaxCode(env, this.launchCommand);
      const version = await verifiedCli(invocation, env, cwd);
      this.#requireOpen();
      const opened = new MiniMaxSession(cwd, root, invocation, env, () =>
        this.#sessions.delete(opened),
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
    await Promise.all(
      [...this.#sessions]
        .map((session) => session.close())
        .concat([...this.#inspections].map((transport) => transport.close())),
    );
  }
}
