import { describe, expect, it } from "vitest";
import {
  hostPathReferenceInsert,
  serializeHostPathReference,
} from "../src/client/host-path-reference.ts";

describe("host path references", () => {
  it("shows a folder by name and sends the agent its absolute path", () => {
    const insert = hostPathReferenceInsert(
      "/Users/me/Downloads/My Payload",
      "folder",
      "/Users/me/app",
    );
    expect(insert).toMatchObject({
      label: "My Payload",
      appearance: "folder",
      ref: "/Users/me/Downloads/My Payload/",
      clipboardText: '@"/Users/me/Downloads/My Payload/"',
    });
    expect(serializeHostPathReference(insert!.ref)).toBe(
      "My Payload (`/Users/me/Downloads/My Payload/`)",
    );
  });

  it("keeps the path intact for backticks and keeps files as mentions", () => {
    expect(serializeHostPathReference("/tmp/a`b/")).toBe('a`b ("/tmp/a`b/")');
    expect(serializeHostPathReference("/work/app/src/main.ts")).toBe("@/work/app/src/main.ts");
    expect(hostPathReferenceInsert('/tmp/bad"name', "folder", undefined)).toBeUndefined();
  });
});
