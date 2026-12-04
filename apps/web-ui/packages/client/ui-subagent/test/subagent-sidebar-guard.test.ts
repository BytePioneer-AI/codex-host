import { describe, expect, it, vi } from "vitest";
import type { Context as ClientContext } from "@deepseek-ai/cordis";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { SubagentAddress } from "@deepseek-ai/dsh-subagent/client";
import { apply, type SubagentCatalogInjected } from "../src/client/index.ts";

describe("ui-subagent catalogActions.openChildAside", () => {
  it("refuses to open the active main-pane session in the right sidebar while allowing other children", () => {
    const openResource = vi.fn();
    let lineageInject: ((sessionId: SessionId) => SubagentCatalogInjected) | undefined;

    const ctx = {
      effect: vi.fn(),
      inject: vi.fn(),
      locale: { register: vi.fn(), bind: vi.fn() },
      uiWorkspace: { openSession: vi.fn() },
      sidebarRight: { openResource },
      sessions: { refreshProjections: vi.fn() },
      slots: {
        inject: (_name: string, register: () => void) => register(),
        register: (meta: {
          name: string;
          inject?: (sessionId: SessionId) => SubagentCatalogInjected;
        }) => {
          if (meta.name === "conversation.session.header.lineage") {
            lineageInject = meta.inject;
          }
        },
      },
    } as unknown as ClientContext;

    apply(ctx);
    expect(lineageInject).toBeDefined();

    const activeChild = "session-b" as SessionId;
    const siblingChild = "session-c" as SessionId;
    const parent = "session-a" as SessionId;
    const actions = lineageInject!(activeChild);

    const selfAddress: SubagentAddress = {
      parentSessionId: parent,
      childSessionId: activeChild,
      mode: "continuable",
    };
    actions.openChildAside(selfAddress);
    expect(openResource).not.toHaveBeenCalled();

    const otherAddress: SubagentAddress = {
      parentSessionId: parent,
      childSessionId: siblingChild,
      mode: "continuable",
    };
    actions.openChildAside(otherAddress);
    expect(openResource).toHaveBeenCalledTimes(1);
  });
});
