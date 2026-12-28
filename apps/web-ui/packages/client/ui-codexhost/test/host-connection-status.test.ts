import { describe, expect, it } from "vitest";
import {
  resolveHostConnectionNotice,
  resolveHostConnectionToast,
} from "../src/client/HostConnectionStatus.tsx";

describe("resolveHostConnectionNotice", () => {
  it("suppresses downstream remote history error while host is reconnecting", () => {
    expect(
      resolveHostConnectionNotice({
        carrier: "connected",
        computer: false,
        noticeRecovery: false,
        host: "reconnecting",
        openState: "ready",
        historyError: { code: "remote/offline", message: "Remote peer is not connected" },
      }),
    ).toEqual({
      kind: "connection",
      state: "host",
      nativeReconnecting: true,
    });
  });

  it("suppresses history error while carrier is offline or recovering", () => {
    expect(
      resolveHostConnectionNotice({
        carrier: "disconnected",
        computer: false,
        noticeRecovery: true,
        host: "reconnecting",
        historyError: { code: "remote/offline", message: "Remote peer is not connected" },
      }),
    ).toEqual({
      kind: "connection",
      state: "offline",
      nativeReconnecting: true,
    });

    expect(
      resolveHostConnectionNotice({
        carrier: "connecting",
        computer: false,
        noticeRecovery: false,
        historyError: { code: "remote/offline", message: "Remote peer is not connected" },
      }),
    ).toBeUndefined();

    expect(
      resolveHostConnectionNotice({
        carrier: "connecting",
        computer: false,
        noticeRecovery: true,
        historyError: { code: "remote/offline", message: "Remote peer is not connected" },
      }),
    ).toEqual({
      kind: "connection",
      state: "reconnecting",
      nativeReconnecting: false,
    });
  });

  it("shows remote history error once carrier and host are connected", () => {
    expect(
      resolveHostConnectionNotice({
        carrier: "connected",
        computer: false,
        noticeRecovery: false,
        host: "connected",
        openState: "ready",
        historyError: { code: "remote/unsupported", message: "Legacy peer" },
      }),
    ).toEqual({
      kind: "history",
      code: "remote/unsupported",
      message: "Legacy peer",
      unsupported: true,
    });

    expect(
      resolveHostConnectionNotice({
        carrier: "connected",
        computer: false,
        noticeRecovery: false,
        host: "connected",
        historyError: { code: "remote/read-failed", message: "Temporary failure" },
        retryError: "Still timing out",
      }),
    ).toEqual({
      kind: "history",
      code: "remote/read-failed",
      message: "Still timing out",
      unsupported: false,
    });
  });

  it("merges openState error and openError detail into a single error notice", () => {
    expect(
      resolveHostConnectionNotice({
        carrier: "connected",
        computer: false,
        noticeRecovery: false,
        host: "connected",
        openState: "error",
        openError: { code: "remote/read-failed", message: "Snapshot timed out" },
      }),
    ).toEqual({
      kind: "error",
      code: "remote/read-failed",
      detail: "Snapshot timed out",
      unsupported: false,
    });
  });

  it("returns undefined when connected and healthy", () => {
    expect(
      resolveHostConnectionNotice({
        carrier: "connected",
        computer: false,
        noticeRecovery: false,
        host: "connected",
        openState: "ready",
      }),
    ).toBeUndefined();
  });
});

describe("resolveHostConnectionToast", () => {
  it("suppresses passive peer disconnect message while host is reconnecting", () => {
    const notice = resolveHostConnectionNotice({
      carrier: "connected",
      computer: false,
      noticeRecovery: false,
      host: "reconnecting",
      openState: "ready",
    });
    expect(
      resolveHostConnectionToast({
        nativeInteractionError: null,
        nativeConnection: {
          state: "reconnecting",
          message: "Remote peer offline; check its connection.",
        },
        notice,
      }),
    ).toBeUndefined();
  });

  it("suppresses passive connection message when carrier connection banner is active", () => {
    const notice = resolveHostConnectionNotice({
      carrier: "disconnected",
      computer: false,
      noticeRecovery: true,
      host: "connected",
    });
    expect(
      resolveHostConnectionToast({
        nativeInteractionError: null,
        nativeConnection: {
          state: "connected",
          message: "Remote peer offline; check its connection.",
        },
        notice,
      }),
    ).toBeUndefined();
  });

  it("preserves explicit user-initiated interaction errors even while reconnecting", () => {
    const notice = resolveHostConnectionNotice({
      carrier: "connected",
      computer: false,
      noticeRecovery: false,
      host: "reconnecting",
    });
    expect(
      resolveHostConnectionToast({
        nativeInteractionError: "Approval failed: request expired",
        nativeConnection: {
          state: "reconnecting",
          message: "Remote peer offline; check its connection.",
        },
        notice,
      }),
    ).toBe("Approval failed: request expired");
  });

  it("shows non-disconnect connection warnings when connected without a connection banner", () => {
    expect(
      resolveHostConnectionToast({
        nativeInteractionError: null,
        nativeConnection: {
          state: "connected",
          message: "Remote peer restarted",
        },
        notice: undefined,
      }),
    ).toBe("Remote peer restarted");
  });
});
