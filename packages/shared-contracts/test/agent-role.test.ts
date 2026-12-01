import { describe, expect, it } from "vitest";
import {
  BUILTIN_ROLE_AVATAR_IDS,
  roleAvatarSchema,
  rolesGetParamsSchema,
  saveAgentRoleInputSchema,
  threadRoleSnapshotSchema,
} from "../src/index.js";

const input = {
  name: "调研员",
  description: "Verify sources",
  harnessId: "pi",
  avatar: "custom:My_otter-01.jpeg",
  accentColor: "aqua",
  instructions: "# Context\n\n---\n\n正文",
};

describe("Role contracts", () => {
  it("shares the sixteen built-in IDs and rejects unsafe custom avatar paths", () => {
    expect(new Set(BUILTIN_ROLE_AVATAR_IDS).size).toBe(16);
    for (const id of BUILTIN_ROLE_AVATAR_IDS)
      expect(roleAvatarSchema.parse(`builtin:${id}`)).toBe(`builtin:${id}`);
    for (const avatar of [
      "builtin:missing",
      "custom:../otter.png",
      "custom:x.svg",
      "custom:foo.png.jpg",
      `custom:${"a".repeat(65)}.jpg`,
    ]) {
      expect(roleAvatarSchema.safeParse(avatar).success).toBe(false);
    }
  });

  it("allows creation without a slug and freezes only the Thread's identity fields", () => {
    expect(saveAgentRoleInputSchema.parse(input)).toEqual(input);
    expect(rolesGetParamsSchema.safeParse({ slug: "../reviewer" }).success).toBe(false);
    expect(rolesGetParamsSchema.safeParse({ slug: "a".repeat(64) }).success).toBe(true);
    expect(rolesGetParamsSchema.safeParse({ slug: "a".repeat(65) }).success).toBe(false);
    const snapshot = threadRoleSnapshotSchema.parse({ ...input, slug: "researcher" });
    expect(snapshot).toEqual({
      slug: "researcher",
      name: input.name,
      avatar: input.avatar,
      accentColor: input.accentColor,
    });
    expect(Object.isFrozen(snapshot)).toBe(true);
  });
});
