import { describe, expect, it } from "vitest";

import {
  GrokPermissionConfirmation,
  grokPermissionLogFilter,
} from "../src/permission-confirmation.js";

const log = (message: string) => `2026-10-23T02:24:56.741602Z  INFO ${message}\n`;

describe("Grok native permission confirmation", () => {
  it("preserves the caller's logging filters and enables the native effective-state signal", () => {
    expect(grokPermissionLogFilter("warn,other=debug")).toBe(
      "warn,other=debug,xai_grok_workspace::permission::manager=info," +
        "xai_grok_permission::manager=info," +
        "xai_grok_pager::acp::agent_host::worker::permissions_push=debug",
    );
  });

  it("requires both actual flags and handles split, colored native log lines", async () => {
    const confirmation = new GrokPermissionConfirmation("auto", "fixture");
    let completed = false;
    void confirmation.completed.then(() => {
      completed = true;
    });
    confirmation.accept(log("Session received SetAutoMode: true"));
    confirmation.accept(log("auto permission mode set to: true").slice(0, 41));
    await Promise.resolve();
    expect(completed).toBe(false);
    confirmation.accept(log("auto permission mode set to: true").slice(41));
    await Promise.resolve();
    expect(completed).toBe(false);
    confirmation.accept(
      log(
        "\u001b[32mxai_grok_workspace::permission::manager: always-approve set to: false\u001b[0m",
      ),
    );
    await confirmation.completed;
    expect(completed).toBe(true);
  });

  it.each([
    ["always-approve", "always-approve set to: false"],
    ["auto", "auto permission mode set to: false"],
    ["ask", "always-approve set to: true"],
  ] as const)("rejects a native clamp of %s", async (mode, message) => {
    const confirmation = new GrokPermissionConfirmation(mode, "fixture");
    const result = expect(confirmation.completed).rejects.toThrow("did not apply");
    confirmation.accept(log(message));
    await result;
  });

  it("ignores unstructured text, requested flags and incomplete records", async () => {
    const confirmation = new GrokPermissionConfirmation("ask", "fixture");
    let completed = false;
    const result = confirmation.completed.then(() => {
      completed = true;
    });
    confirmation.accept("always-approve set to: false\nauto permission mode set to: false\n");
    confirmation.accept(log("SetYoloMode: false") + log("auto_mode=false"));
    confirmation.accept("x".repeat(20_000));
    confirmation.accept(log("always-approve set to: false"));
    confirmation.accept(log("auto permission mode set to: false").trimEnd());
    await Promise.resolve();
    expect(completed).toBe(false);
    confirmation.accept("\n");
    await result;
  });
});

describe("unified Grok native permission confirmation", () => {
  const outcome = (session: string, result: string) =>
    `2026-12-04T12:00:00.000Z DEBUG permission mode change from grok TUI session_id=${session} reach=AsRequested outcome=${result}\n`;

  it.each([
    ["ask", "Ask"],
    ["auto", "Auto"],
    ["always-approve", "AlwaysApprove"],
  ] as const)("confirms the applied %s mode only for the target Session", async (mode, native) => {
    const confirmation = new GrokPermissionConfirmation(mode, "fixture");
    let completed = false;
    void confirmation.completed.then(() => {
      completed = true;
    });
    confirmation.accept(outcome("foreign", `Set { mode: ${native}, notice: None }`));
    await Promise.resolve();
    expect(completed).toBe(false);
    const line = outcome("fixture", `Set { mode: ${native}, notice: None }`);
    confirmation.accept(line.slice(0, 55));
    confirmation.accept(line.slice(55));
    expect(await confirmation.completed).toBe("applied");
  });

  it("keeps Unchanged distinct from an applied mode", async () => {
    const confirmation = new GrokPermissionConfirmation("auto", "fixture");
    confirmation.accept(outcome("fixture", "Unchanged"));
    expect(await confirmation.completed).toBe("unchanged");
  });

  it.each(["Set { mode: Ask, notice: None }", "Set { mode: Auto, notice: Some(Declined) }"])(
    "rejects a clamp or failed push: %s",
    async (result) => {
      const confirmation = new GrokPermissionConfirmation("auto", "fixture");
      const rejected = expect(confirmation.completed).rejects.toThrow("did not apply");
      confirmation.accept(outcome("fixture", result));
      await rejected;
    },
  );
});
