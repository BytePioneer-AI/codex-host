import { expect, it } from "vitest";
import { handbackErrorKey } from "../src/client/chat/handback-error.ts";
import { describeHandoffReturnIssues } from "@codexhost/shared-contracts/constants";
import { en, zh } from "../src/client/locale.ts";

it("localizes known handback failures by their structured code and keeps unknown errors generic", () => {
  const stale = Object.assign(new Error("Internal diagnostic"), {
    code: "host/rejected",
    details: { hostCode: -32000, code: "CONFLICT" },
  });
  expect(handbackErrorKey(stale)).toBe("handback.error.CONFLICT");
  expect(handbackErrorKey(new Error("The last source Turn changed. Reopen the preview."))).toBe(
    "handback.error.unknown",
  );
  expect(handbackErrorKey({ code: "session/handback-unavailable" })).toBe(
    "handback.error.watchUnavailable",
  );
  expect(handbackErrorKey({ details: { code: "RUNTIME_UNREACHABLE", retryable: true } })).toBe(
    "handback.error.RUNTIME_UNREACHABLE",
  );
  expect(handbackErrorKey({ details: { code: "RUNTIME_UNREACHABLE" } })).toBe(
    "handback.error.unknown",
  );
});

it("distinguishes a published recoverable handback from an unconfirmed delivery failure", () => {
  const details = { code: "DELEGATION_FAILED", retryable: true };
  expect(handbackErrorKey({ details: { ...details, published: true } })).toBe("handback.published");
  expect(handbackErrorKey({ details })).toBe("handback.error.unknown");
  expect(handbackErrorKey({ details: { code: "DELEGATION_FAILED", published: true } })).toBe(
    "handback.error.unknown",
  );
});

it("localizes receipt details without presenting Host diagnostics or losing their identities", () => {
  const receipt = {
    inFlightWatches: [
      {
        kind: "thread",
        provider: "example-plugin",
        id: "watch-one",
        threadId: "release",
        reason: "Notification send already started",
      },
    ],
    watchRebindFailures: [
      { id: "watch-two", code: "CONFLICT", message: "internal conflict" },
      { id: "watch-three", code: "OUTCOME_UNKNOWN", message: "internal state" },
      { id: "watch-four", message: "internal filesystem diagnostic" },
    ],
    groupRebindFailures: [
      { roomTitle: "Review", displayName: "Writer", message: "internal seat diagnostic" },
    ],
  };
  for (const locale of [en, zh]) {
    const issues = describeHandoffReturnIssues(receipt, (kind) => locale[`handback.issue.${kind}`]);
    expect(issues.inFlight).toEqual([`release · watch-one · ${locale["handback.issue.inFlight"]}`]);
    expect(issues.watches).toEqual([
      `watch-two · ${locale["handback.issue.watchConflict"]}`,
      `watch-three · ${locale["handback.issue.watchUnknown"]}`,
      `watch-four · ${locale["handback.issue.watchFailed"]}`,
    ]);
    expect(issues.groups).toEqual([`Review · Writer · ${locale["handback.issue.seatFailed"]}`]);
    expect(JSON.stringify(issues)).not.toMatch(
      /internal|undefined|Notification send already started/,
    );
  }
});
