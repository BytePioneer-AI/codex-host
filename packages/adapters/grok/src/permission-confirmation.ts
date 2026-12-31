import { stripVTControlCharacters } from "node:util";

import { grokPermissionModeSessionMeta, type GrokPermissionMode } from "./permission-modes.js";

export const GROK_PERMISSION_MODE_METHOD = "_x.ai/yolo_mode_changed";
const permissionManagerLog =
  "xai_grok_workspace::permission::manager=info," +
  // Grok 1.0.122 has the same manager in its own crate.
  "xai_grok_permission::manager=info," +
  "xai_grok_pager::acp::agent_host::worker::permissions_push=debug";

export function grokPermissionLogFilter(existing: string | undefined): string {
  return existing ? `${existing},${permissionManagerLog}` : permissionManagerLog;
}

/**
 * Grok has no permission getter or notification reply. Legacy builds report
 * effective flags; unified builds report a Session-scoped mode-change outcome.
 * Unchanged alone cannot distinguish an existing mode from a policy refusal.
 */
export class GrokPermissionConfirmation {
  readonly #expected: { yoloMode: boolean; autoMode: boolean };
  readonly #completion = Promise.withResolvers<"applied" | "unchanged">();
  #yolo: boolean | undefined;
  #auto: boolean | undefined;
  #buffer = "";

  constructor(
    readonly mode: GrokPermissionMode,
    readonly sessionId: string,
  ) {
    this.#expected = grokPermissionModeSessionMeta(mode);
  }

  get completed(): Promise<"applied" | "unchanged"> {
    return this.#completion.promise;
  }

  accept(chunk: string): void {
    this.#buffer += chunk;
    let newline: number;
    while ((newline = this.#buffer.indexOf("\n")) !== -1) {
      const line = stripVTControlCharacters(this.#buffer.slice(0, newline)).trimEnd();
      this.#buffer = this.#buffer.slice(newline + 1);
      const outcome =
        /^\d{4}-\d{2}-\d{2}T\S+\s+DEBUG\s+(?:.*?: )?permission mode change from grok TUI session_id=(\S+) reach=AsRequested outcome=(.+)$/.exec(
          line,
        );
      if (outcome && outcome[1] === this.sessionId) {
        if (outcome[2] === "Unchanged") this.#completion.resolve("unchanged");
        else {
          const applied = /^Set \{ mode: (Ask|Auto|AlwaysApprove), notice: None \}$/.exec(
            outcome[2]!,
          );
          const expected = { ask: "Ask", auto: "Auto", "always-approve": "AlwaysApprove" };
          if (applied?.[1] === expected[this.mode]) this.#completion.resolve("applied");
          else this.reject(new Error("Grok did not apply the requested Permission Mode"));
        }
        continue;
      }
      const match =
        /^\d{4}-\d{2}-\d{2}T\S+\s+INFO\s+(?:.*?: )?(always-approve|auto permission mode) set to: (true|false)$/.exec(
          line,
        );
      if (!match) continue;
      const value = match[2] === "true";
      if (match[1] === "always-approve") this.#yolo = value;
      else this.#auto = value;
      if (
        (this.#yolo !== undefined && this.#yolo !== this.#expected.yoloMode) ||
        (this.#auto !== undefined && this.#auto !== this.#expected.autoMode)
      ) {
        this.reject(new Error("Grok did not apply the requested Permission Mode"));
      } else if (this.#yolo !== undefined && this.#auto !== undefined) {
        this.#completion.resolve("applied");
      }
    }
    // A partial diagnostic line must not retain unbounded process output.
    if (this.#buffer.length > 16_384) this.#buffer = "";
  }

  reject(error: Error): void {
    this.#completion.reject(error);
  }
}
