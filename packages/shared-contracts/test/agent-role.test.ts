import { describe, expect, it } from "vitest";
import {
  BUILTIN_ROLE_AVATAR_IDS,
  formatRoleModel,
  harnessModelRefKey,
  parseRoleModelRef,
  roleAvatarSchema,
  roleModelToSelectionKey,
  rolesGetParamsSchema,
  saveAgentRoleInputSchema,
  selectionKeyToRoleModel,
  threadHandoffParamsSchema,
  threadInspectionSchema,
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
    expect(new Set(BUILTIN_ROLE_AVATAR_IDS).size).toBe(20);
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

  it("rejects control characters in Role models and round-trips Fast/Ultrafast tier keys", () => {
    const fastKey = harnessModelRefKey({ id: "gpt-5.4", serviceTier: "priority" });
    const ultrafastKey = harnessModelRefKey({ id: "gpt-5.4", serviceTier: "ultrafast" });
    expect(saveAgentRoleInputSchema.safeParse({ ...input, model: fastKey }).success).toBe(false);
    expect(saveAgentRoleInputSchema.safeParse({ ...input, model: "gpt-5.4~fast" }).success).toBe(
      true,
    );
    expect(saveAgentRoleInputSchema.safeParse({ ...input, thinkingOptionId: "high" }).success).toBe(
      true,
    );
    expect(selectionKeyToRoleModel(fastKey)).toBe("gpt-5.4~fast");
    expect(selectionKeyToRoleModel(ultrafastKey)).toBe("gpt-5.4~ultrafast");
    expect(roleModelToSelectionKey("gpt-5.4~fast")).toBe(fastKey);
    expect(roleModelToSelectionKey("gpt-5.4~ultrafast")).toBe(ultrafastKey);
    expect(parseRoleModelRef("gpt-5.4~fast")).toEqual({ id: "gpt-5.4", serviceTier: "priority" });
    expect(formatRoleModel({ id: "gpt-5.4", serviceTier: "ultrafast" })).toBe("gpt-5.4~ultrafast");
    expect(parseRoleModelRef("gpt-5.4")).toEqual({ id: "gpt-5.4" });
  });

  it("preserves native Thinking IDs in Roles and Handoffs using UTF-16 length", () => {
    const handoff = { sourceThreadId: "source", targetHarnessId: "target" };
    for (const id of [
      "high effort",
      "a/b",
      "a".repeat(128),
      " 中文@：:=,%😀 ",
      "e\u0301",
      "😀".repeat(64),
    ]) {
      expect(
        saveAgentRoleInputSchema.parse({ ...input, thinkingOptionId: id }).thinkingOptionId,
      ).toBe(id);
      expect(
        threadHandoffParamsSchema.parse({ ...handoff, targetThinkingOptionId: id })
          .targetThinkingOptionId,
      ).toBe(id);
    }
    for (const id of [
      "",
      " ",
      "a".repeat(129),
      "a\n",
      "\u0085b",
      "\uD800",
      "\uDC00",
      "😀".repeat(64) + "a",
    ]) {
      expect(saveAgentRoleInputSchema.safeParse({ ...input, thinkingOptionId: id }).success).toBe(
        false,
      );
      expect(
        threadHandoffParamsSchema.safeParse({ ...handoff, targetThinkingOptionId: id }).success,
      ).toBe(false);
    }
  });

  it("parses threadInspectionSchema forward-compatibly with unknown future fields", () => {
    expect(
      threadInspectionSchema.parse({
        owner: "codex",
        locked: true,
        futureField: "ignored",
      }),
    ).toMatchObject({ owner: "codex", locked: true });
    expect(
      threadInspectionSchema.parse({
        owner: "external",
        harnessId: "pi",
        transportModelId: "codexhost/pi-native",
        history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
        locked: true,
        futureField: { nested: true },
      }),
    ).toMatchObject({ owner: "external", harnessId: "pi", locked: true });
  });
});
