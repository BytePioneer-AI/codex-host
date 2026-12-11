import { describe, expect, it, vi } from "vitest";
import {
  classifyDefaultSessionImportError,
  createWebSessionImportHostAdapter,
} from "../src/client/session-import-host-adapter.ts";

describe("session-import-host-adapter", () => {
  it("classifies unavailable, select-host, and generic errors", () => {
    const unavailable = new Error("missing");
    unavailable.name = "RendererSessionImportUnavailableError";
    expect(classifyDefaultSessionImportError(unavailable)).toBe("unavailable");

    const selectHost = new Error("choose host");
    selectHost.name = "SessionImportSelectHostError";
    expect(classifyDefaultSessionImportError(selectHost)).toBe("select-host");

    expect(
      classifyDefaultSessionImportError(Object.assign(new Error("not found"), { code: -32601 })),
    ).toBe("unavailable");
    expect(
      classifyDefaultSessionImportError(Object.assign(new Error("unsupported"), { code: -32076 })),
    ).toBe("unavailable");
    expect(classifyDefaultSessionImportError(new Error("network failed"))).toBe("other");
  });

  it("creates a web host adapter with remote icons enabled and openSession wired", () => {
    const openSession = vi.fn();
    const adapter = createWebSessionImportHostAdapter(openSession);
    expect(adapter.host).toBe("web");
    expect(adapter.useRemoteHarnessIcons).toBe(true);
    expect(adapter.showProjectRecoveryOnOpenFailure).toBe(false);
    expect(adapter.openSession).toBe(openSession);
  });
});
