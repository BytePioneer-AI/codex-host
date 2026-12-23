import { afterEach, expect, it, vi } from "vitest";
import { protocolOf } from "../src/client/resources.ts";

afterEach(() => vi.restoreAllMocks());

it("keeps the protocol reported by a standard URL parser", () => {
  expect(protocolOf("dsh-resource://PLAN/session/demo")).toBe("plan");
  expect(protocolOf("dsh-resource:////file/session/demo/report.pdf")).toBeUndefined();
});

it("recovers only the file authority when the URL parser leaves hostname empty", () => {
  vi.spyOn(URL.prototype, "hostname", "get").mockReturnValue("");

  expect(protocolOf("dsh-resource://file/session/demo/%E5%9B%BE%2001.png")).toBe("file");
  expect(protocolOf("dsh-resource://file/absolute/D:/report.pdf")).toBe("file");
  expect(protocolOf("dsh-resource://files/session/demo/report.pdf")).toBeUndefined();
  expect(protocolOf("dsh-resource://file@other/session/demo/report.pdf")).toBeUndefined();
  expect(protocolOf("dsh-resource:///file/session/demo/report.pdf")).toBeUndefined();
  expect(protocolOf("sidebar://file/session/demo/report.pdf")).toBeUndefined();
});
