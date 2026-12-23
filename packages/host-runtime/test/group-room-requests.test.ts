import * as sharedContracts from "@codexhost/shared-contracts";
import { GROUPS_RPC_METHODS } from "@codexhost/shared-contracts";
import { describe, expect, it } from "vitest";
import { isGroupMethod } from "../src/group-room-requests.js";

describe("group-room-requests RPC registry parity", () => {
  it("registers every method in GROUPS_RPC_METHODS with Host isGroupMethod", () => {
    expect(GROUPS_RPC_METHODS.length).toBeGreaterThan(0);
    expect(new Set(GROUPS_RPC_METHODS).size).toBe(GROUPS_RPC_METHODS.length);
    for (const method of GROUPS_RPC_METHODS) {
      expect(isGroupMethod(method), `Host isGroupMethod missing ${method}`).toBe(true);
    }
  });

  it("includes every exported GROUPS_*_METHOD contract constant in GROUPS_RPC_METHODS", () => {
    const exportedGroupMethods = Object.entries(sharedContracts)
      .filter(
        ([key, value]) => /^GROUPS_[A-Z0-9_]+_METHOD$/u.test(key) && typeof value === "string",
      )
      .map(([, value]) => value as string);
    expect(new Set(GROUPS_RPC_METHODS)).toEqual(new Set(exportedGroupMethods));
  });
});
