import type { StoredDelegationRecordV1 } from "@codexhost/mapping-store";
import { harnessIdSchema, hostThreadIdSchema } from "@codexhost/shared-contracts";
import { describe, expect, it } from "vitest";

import { busyDelegationChildIds } from "../src/delegation-running.js";

function delegation(
  child: string,
  status: StoredDelegationRecordV1["status"],
): StoredDelegationRecordV1 {
  return {
    formatVersion: 1,
    revision: 1,
    delegationId: hostThreadIdSchema.parse(`del-${child}`),
    parentHostThreadId: hostThreadIdSchema.parse("parent"),
    childHostThreadId: hostThreadIdSchema.parse(child),
    sourceHarnessId: harnessIdSchema.parse("codex"),
    targetHarnessId: harnessIdSchema.parse("pi"),
    status,
    taskDigest: "a".repeat(64),
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-01T01:00:00.000Z",
  };
}

describe("busyDelegationChildIds", () => {
  it("keeps creating/running children and drops settled delegations", () => {
    const busy = busyDelegationChildIds([
      delegation("creating-child", "creating"),
      delegation("running-child", "running"),
      delegation("completed-child", "completed"),
      delegation("failed-child", "failed"),
      delegation("interrupted-child", "interrupted"),
    ]);
    expect([...busy].sort()).toEqual(["creating-child", "running-child"]);
  });

  it("returns an empty set when there are no delegations", () => {
    expect(busyDelegationChildIds([]).size).toBe(0);
  });
});
