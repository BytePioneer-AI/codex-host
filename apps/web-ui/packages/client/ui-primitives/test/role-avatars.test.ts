import { expect, it } from "vitest";
import { publishRoleAvatars, roleAvatarUrl, sessionRoleAvatar } from "../src/role-avatars.ts";

it("resolves Peer custom portraits on their owning Host and builtins locally", () => {
  expect(roleAvatarUrl("custom:review.png", "remote-peer:fixture-2")).toBe(
    "role-avatars/peer/fixture-2/custom/review.png",
  );
  expect(roleAvatarUrl("custom:review.png")).toBe("role-avatars/custom/review.png");
  expect(roleAvatarUrl("builtin:tester-otter", "remote-peer:fixture-2")).toBe(
    roleAvatarUrl("builtin:tester-otter"),
  );
});

it("keeps the Peer snapshot even when the local Role registry has the same slug", () => {
  const remote = {
    slug: "review",
    name: "Peer Reviewer",
    avatar: "custom:peer.png",
    accentColor: "sage",
  } as const;
  const local = { ...remote, name: "Local Reviewer", avatar: "custom:local.png" } as const;
  publishRoleAvatars([local]);
  try {
    expect(sessionRoleAvatar("web-remote:fixture", remote)).toBe(remote);
    expect(sessionRoleAvatar("web-remote:fixture", null, "review")).toBeUndefined();
    expect(sessionRoleAvatar("local", remote)).toMatchObject({
      name: local.name,
      avatar: local.avatar,
    });
  } finally {
    publishRoleAvatars([]);
  }
});
