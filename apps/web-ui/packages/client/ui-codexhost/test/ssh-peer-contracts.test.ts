import { describe, expect, it } from "vitest";
import {
  isSshCodexhostInstallRequired,
  REMOTE_PEER_SSH_ERROR_CODES,
} from "../src/client/ssh-peer-contracts.ts";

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
