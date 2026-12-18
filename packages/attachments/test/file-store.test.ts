import { describe, expect, it } from "vitest";
import { safeAttachmentNameForId } from "../src/file-store.js";

describe("safeAttachmentNameForId", () => {
  it("keeps the managed ID within budget for a Windows reserved filename", () => {
    const name = "CON.测试文档" + "a".repeat(142);
    const stored = safeAttachmentNameForId(name, 256);
    const id = `web-file:${"a".repeat(64)}/${encodeURIComponent(stored)}`;
    expect(id.length).toBeLessThanOrEqual(256);
    expect(Buffer.byteLength(stored)).toBeLessThanOrEqual(160);
  });
});
