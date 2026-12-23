import { execFile } from "node:child_process";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";

import type {
  HarnessAdapter,
  HarnessInspection,
  HarnessResult,
  HarnessSession,
  InspectHarnessInput,
  ReadThreadSnapshotInput,
  HostThreadSnapshot,
  OpenSessionInput,
} from "@codexhost/harness-adapter";
import type { HarnessPluginContext } from "@codexhost/harness-adapter/plugin";
import {
  nativeSessionRefSchema,
  type HarnessInstallationState,
  type HarnessModelRef,
} from "@codexhost/shared-contracts";

import { DesktopImport, resumeSource, transcriptLocator } from "./native-import.js";
import { connect, sameDirectory, type Bridge, type DesktopTurn } from "./bridge.js";
import { isId } from "./paths.js";
import { readCredits } from "./quota.js";
import { agentApiModelKey, DesktopModels } from "./model-catalog.js";
import {
  projectTurn,
  bridgeError,
  capabilities,
  DesktopSession,
  failure,
  harnessId,
} from "./session.js";

async function importFailure(home: string, id: string, cwd?: string) {
  const source = await resumeSource(home, id);
  if (!source || !cwd || !sameDirectory(source.candidate.cwd, cwd))
    return failure("sessionNotFound", "Desktop workspace changed.");
  if (source.candidate.running !== false)
    return failure("sessionBusy", "Cannot confirm that the native conversation is idle.", true);
}

export class DesktopAdapter implements HarnessAdapter {
  readonly harnessId = harnessId;
  readonly #sessions = new Set<DesktopSession>();
  readonly #inspections = new Map<string | undefined, Promise<HarnessInspection>>();
  #closed = false;
  readonly #account = new AbortController();

  readonly sessionImport?: DesktopImport;

  constructor(
    private readonly context: HarnessPluginContext,
    private readonly connectBridge: typeof connect = connect,
  ) {
    const home = this.#desktopHome();
    if (home.ok) this.sessionImport = new DesktopImport(home.value);
  }

  async inspectAccount() {
    const home = this.#desktopHome();
    if (!home.ok) return null;
    try {
      const bridge = await this.connectBridge(home.value);
      const credits = await readCredits(bridge, this.#account.signal);
      return credits ? { credits } : null;
    } catch {
      return null;
    }
  }

  async installation(_action: "check" | "update"): Promise<HarnessInstallationState> {
    const env = this.context.environment;
    const root = env.SystemRoot ?? env.SYSTEMROOT;
    let currentVersion = "Unknown";
    // The CLI ships with the Windows app. Read PE metadata without launching it.
    if (
      !this.context.managedRemoteHost &&
      this.context.platform === "win32" &&
      root &&
      env.LOCALAPPDATA
    ) {
      const result = await promisify(execFile)(
        join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "(Get-Item -LiteralPath $env:APP_EXE).VersionInfo.ProductVersion",
        ],
        {
          windowsHide: true,
          timeout: 5000,
          encoding: "utf8",
          env: {
            SystemRoot: root,
            APP_EXE: join(env.LOCALAPPDATA, "Programs", "antigravity", "Antigravity.exe"),
          },
        },
      ).catch(() => undefined);
      const version = result?.stdout.trim();
      if (version && /^\d+(\.\d+){2,3}$/u.test(version)) currentVersion = version;
    }
    return {
      currentVersion,
      latestVersion: "Unknown",
      latestVersionKind: "unknown",
      versionKind: "application",
      canUpdate: false,
      updateAvailable: false,
      manualUpdateUrl: "https://antigravity.google/download",
      notice: {
        en: "Check for updates in Antigravity Desktop.",
        "zh-CN": "请在原版 Antigravity Desktop 中检查更新。",
      },
    };
  }

  #desktopHome(
    cwd?: string,
    environment?: Record<string, string | undefined>,
  ): HarnessResult<string> {
    if (this.#closed) return failure("invalidState", "Antigravity Desktop adapter is closed.");
    if (this.context.managedRemoteHost || this.context.platform !== "win32") {
      return failure("unsupported", "Antigravity Desktop requires a local Windows Host.");
    }
    if (cwd !== undefined && !isAbsolute(cwd)) {
      return failure("invalidRequest", "The workspace path must be absolute.");
    }
    const base = this.context.environment;
    const home = environment?.USERPROFILE ?? environment?.HOME ?? base.USERPROFILE ?? base.HOME;
    if (!home || !isAbsolute(home)) {
      return failure("configurationRequired", "Set USERPROFILE for Antigravity Desktop.");
    }
    return { ok: true, value: home };
  }

  async #connect(
    cwd?: string,
    environment?: Record<string, string | undefined>,
    importedId?: string,
  ): Promise<HarnessResult<{ bridge: Bridge; models: DesktopModels }>> {
    const profile = this.#desktopHome(cwd, environment);
    if (!profile.ok) return profile;
    const home = profile.value;
    try {
      if (importedId) {
        const error = await importFailure(home, importedId, cwd);
        if (error) return error;
      }
      const bridge = await this.connectBridge(
        home,
        cwd,
        importedId,
        environment?.CODEXHOST_THREAD_ID,
      );
      const models = new DesktopModels(await bridge.ping());
      if (this.#closed) return failure("invalidState", "Antigravity Desktop adapter is closed.");
      return { ok: true, value: { bridge, models } };
    } catch (cause) {
      return { ok: false, error: bridgeError(cause) };
    }
  }

  canRestoreUnlistedModel(ref: HarnessModelRef) {
    // agentapi tiers remain valid when the live picker only lists concrete models.
    return !ref.serviceTier && agentApiModelKey(ref.id) !== undefined;
  }

  async inspect(input: InspectHarnessInput = {}): Promise<HarnessInspection> {
    // Desktop's menu is profile-wide, but /ping also checks access to the workspace.
    const { cwd, refresh } = input;
    if (refresh) this.#inspections.clear();
    const cached = this.#inspections.get(cwd);
    if (cached) return cached;
    const pending = this.#inspect(cwd);
    this.#inspections.set(cwd, pending);
    const result = await pending;
    if (
      (result.status !== "ready" || result.catalog.partial) &&
      this.#inspections.get(cwd) === pending
    )
      this.#inspections.delete(cwd);
    return result;
  }

  async #inspect(cwd?: string): Promise<HarnessInspection> {
    const probe = await this.#connect(cwd);
    if (!probe.ok) {
      return {
        status: probe.error.code === "notInstalled" ? "notInstalled" : "unavailable",
        error: probe.error,
      };
    }
    return {
      status: "ready",
      catalog: probe.value.models.catalog,
      capabilities,
    };
  }

  async readSnapshot(input: ReadThreadSnapshotInput): Promise<HarnessResult<HostThreadSnapshot>> {
    const { nativeRef: ref, cwd } = input;
    const profile = this.#desktopHome(cwd, input.environment);
    if (!profile.ok) return profile;
    const home = profile.value;
    if (
      ref.harnessId !== harnessId ||
      !isId(ref.nativeSessionId) ||
      (ref.locator !== undefined && ref.locator !== transcriptLocator)
    )
      return failure("unsupported", "Unsupported Desktop session.");
    try {
      const imported = ref.locator === transcriptLocator;
      if (imported) {
        const error = await importFailure(home, ref.nativeSessionId, cwd);
        if (error) return error;
      }
      const bridge = await this.connectBridge(
        home,
        cwd,
        imported ? ref.nativeSessionId : undefined,
      );
      const history = await bridge.history(ref.nativeSessionId, cwd, "align");
      return {
        ok: true,
        value: { turns: history.map((turn) => projectTurn(ref, turn)), state: { nativeRef: ref } },
      };
    } catch (err) {
      return { ok: false, error: bridgeError(err) };
    }
  }

  async open(input: OpenSessionInput): Promise<HarnessResult<HarnessSession>> {
    if (this.#closed) return failure("invalidState", "Antigravity Desktop adapter is closed.");
    if (input.kind !== "create" && input.kind !== "resume") {
      return failure("unsupported", "agentapi cannot fork or roll back a conversation.");
    }
    if (input.kind === "create" && input.executionPolicy === "unattended-full-access") {
      return failure("unsupported", "Antigravity Desktop retains its own approval policy.");
    }
    if (input.permissionModeId) {
      return failure("unsupported", "Manage model and permission settings in Antigravity Desktop.");
    }
    let ref = input.kind === "resume" ? input.nativeRef : undefined;
    if (
      input.kind === "resume" &&
      (!nativeSessionRefSchema.safeParse(ref).success ||
        ref?.harnessId !== harnessId ||
        !isId(ref.nativeSessionId) ||
        (ref.locator !== undefined && ref.locator !== transcriptLocator))
    ) {
      return failure("invalidRequest", "Invalid Antigravity Desktop conversation reference.");
    }
    const connected = await this.#connect(
      input.cwd,
      input.environment,
      ref?.locator === transcriptLocator ? ref.nativeSessionId : undefined,
    );
    if (!connected.ok) {
      this.#inspections.delete(input.cwd);
      return connected;
    }
    const { bridge, models } = connected.value;
    const selection = models.resolve(input.model, input.thinkingOptionId);
    if (!selection || models.catalog.partial) this.#inspections.delete(input.cwd);
    if (!selection && models.catalog.partial) {
      return failure("unavailable", "Desktop model catalog is incomplete. Retry shortly.", true);
    }
    if (!selection) return failure("unsupported", "Unknown Desktop model or effort.");
    let turns: DesktopTurn[] = [];
    try {
      if (input.kind === "create") {
        const restored = await bridge.recoverThread?.();
        if (restored)
          ref = { harnessId, formatVersion: 1, nativeSessionId: restored.conversationId };
      }
      if (ref) {
        turns = await bridge.history(ref.nativeSessionId, input.cwd, "align");
        const keys = new Set(turns.map((turn) => turn.legacyTurnKey ?? turn.requestId));
        if (
          input.kind === "resume" &&
          input.knownTurnRefs?.some(
            (turn) =>
              turn.harnessId !== harnessId ||
              turn.nativeSessionId !== input.nativeRef.nativeSessionId ||
              !keys.has(turn.nativeTurnKey),
          )
        ) {
          return failure("protocolError", "Desktop history is missing a mapped Turn.");
        }
      }
    } catch (cause) {
      return { ok: false, error: bridgeError(cause) };
    }
    if (this.#closed) return failure("invalidState", "Antigravity Desktop adapter is closed.");
    const session = new DesktopSession(
      bridge,
      input.cwd,
      ref,
      () => this.#sessions.delete(session),
      selection,
      turns,
    );
    this.#sessions.add(session);
    return { ok: true, value: session };
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#account.abort();
    this.#inspections.clear();
    await this.sessionImport?.scope.close();
    await Promise.all([...this.#sessions].map((session) => session.close()));
  }
}

export function createHarnessAdapter(context: HarnessPluginContext): HarnessAdapter {
  return new DesktopAdapter(context);
}
