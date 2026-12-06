import { describe, expect, it } from "vitest";
import {
  DEFAULT_SSH_USER,
  isSshCodexhostInstallRequired,
  REMOTE_PEER_SSH_ERROR_CODES,
  resolveSshUser,
} from "../src/client/ssh-peer-contracts.ts";

describe("resolveSshUser", () => {
  it("uses the default root username when host has no user prefix", () => {
    expect(resolveSshUser(DEFAULT_SSH_USER, undefined)).toBe("root");
  });

  it("lets a parsed user@host prefix override an empty or default root input", () => {
    expect(resolveSshUser("", "ubuntu")).toBe("ubuntu");
    expect(resolveSshUser(DEFAULT_SSH_USER, "ubuntu")).toBe("ubuntu");
  });

  it("preserves an explicit non-default username over parsed user@host", () => {
    expect(resolveSshUser("admin", "ubuntu")).toBe("admin");
  });

  it("omits user when explicitly cleared so OpenSSH falls back to system user or ssh config", () => {
    expect(resolveSshUser("", undefined)).toBeUndefined();
    expect(resolveSshUser("   ", undefined)).toBeUndefined();
  });
});

describe("isSshCodexhostInstallRequired", () => {
  it("returns true only for explicit missing or outdated codexhost error codes", () => {
    expect(isSshCodexhostInstallRequired(REMOTE_PEER_SSH_ERROR_CODES.codexhostMissing)).toBe(true);
    expect(isSshCodexhostInstallRequired(REMOTE_PEER_SSH_ERROR_CODES.codexhostOutdated)).toBe(true);
  });

  it("returns false for auth, network, timeout, and unknown SSH errors", () => {
    for (const code of [
      undefined,
      "",
      "remote/auth-error",
      "remote/ssh-unreachable",
      "remote/ssh-timeout",
      "remote/ssh-failed",
      "remote/ssh-binary-missing",
    ]) {
      expect(isSshCodexhostInstallRequired(code)).toBe(false);
    }
  });
});
