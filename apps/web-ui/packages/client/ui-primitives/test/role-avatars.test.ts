// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RoleAvatar } from "../src/RoleAvatar.tsx";
import { publishRoleAvatars, roleAvatarUrl, sessionRoleAvatar } from "../src/role-avatars.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

describe("RoleAvatar peer reconnect recovery", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    vi.useRealTimers();
    act(() => {
      root.unmount();
    });
    host.remove();
  });

  it("recovers a mounted Peer custom avatar after disconnect/reconnect and bounded transient errors", () => {
    vi.useFakeTimers();
    const render = (hostOnline?: boolean) => {
      act(() => {
        root.render(
          createElement(RoleAvatar, {
            avatar: "custom:review.png",
            hostId: "remote-peer:fixture",
            hostOnline,
            fallback: createElement("span", { "data-fallback": "1" }),
          }),
        );
      });
    };

    // Fail while online (e.g. transient 503 right before offline state propagates), then disconnect and reconnect.
    render(true);
    const initial = host.querySelector("img");
    expect(initial?.getAttribute("src")).toBe("role-avatars/peer/fixture/custom/review.png");
    act(() => {
      initial!.dispatchEvent(new Event("error"));
    });
    expect(host.querySelector("img")).toBeNull();
    expect(host.querySelector("[data-fallback]")).not.toBeNull();

    render(false);
    expect(host.querySelector("img")).toBeNull();

    render(true);
    const reconnected = host.querySelector("img");
    expect(reconnected?.getAttribute("src")).toBe("role-avatars/peer/fixture/custom/review.png");

    // Transient failures while online retry with bounded backoff, then settle on fallback.
    for (const delay of [2_000, 4_000, 8_000]) {
      act(() => {
        host.querySelector("img")!.dispatchEvent(new Event("error"));
      });
      expect(host.querySelector("img")).toBeNull();
      act(() => {
        vi.advanceTimersByTime(delay);
      });
      expect(host.querySelector("img")?.getAttribute("src")).toBe(
        "role-avatars/peer/fixture/custom/review.png",
      );
    }
    act(() => {
      host.querySelector("img")!.dispatchEvent(new Event("error"));
    });
    expect(host.querySelector("img")).toBeNull();
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(host.querySelector("img")).toBeNull();
  });
});
