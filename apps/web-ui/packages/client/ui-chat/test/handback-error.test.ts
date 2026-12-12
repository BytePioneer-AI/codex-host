import { expect, it } from "vitest";
import { handbackErrorKey } from "../src/client/chat/handback-error.ts";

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
});
