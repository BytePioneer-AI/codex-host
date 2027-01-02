import type { Context } from "@deepseek-ai/cordis";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import { describe, expect, it, vi } from "vitest";
import { InputTriggerController } from "../src/client/controller.ts";
import { sourceMatchesTrigger } from "../src/core/source.ts";
import type { InputTriggerSource } from "../src/types.ts";

function createController(initialSources: InputTriggerSource[]) {
  const sources = [...initialSources];
  const controller = new InputTriggerController({
    actx: {} as Context,
    sessionId: "session-1" as SessionId,
    roster: {
      sources: (trigger) =>
        sources
          .filter((source) => sourceMatchesTrigger(source, trigger))
          .sort((a, b) => (a.order ?? 0) - (b.order ?? 0)),
      all: () => sources,
    },
  });
  return { controller, sources };
}

describe("InputTriggerController lexicon notifications", () => {
  it("does not notify lexicon subscribers on candidate-only invalidations while still refreshing open menus", async () => {
    let notifyCandidates: (() => void) | undefined;
    const candidates = vi.fn(async () => [{ name: "thread-1", label: "Thread 1" }]);
    const source: InputTriggerSource = {
      trigger: "@",
      name: "threads",
      candidates,
      subscribeCandidates: (_session, listener) => {
        notifyCandidates = listener;
        return () => {
          notifyCandidates = undefined;
        };
      },
      onPick: () => "handled",
    };

    const { controller } = createController([source]);
    const lexiconListener = vi.fn();
    const off = controller.lexicon.subscribe(lexiconListener);
    try {
      notifyCandidates?.();
      notifyCandidates?.();
      expect(lexiconListener).not.toHaveBeenCalled();

      // When a menu is open, candidate-only invalidations still refresh candidates without touching lexicon.
      controller.track("@", 1, { tier: "plain" }, 1);
      expect(candidates).toHaveBeenCalledTimes(1);
      notifyCandidates?.();
      await Promise.resolve();
      expect(candidates).toHaveBeenCalledTimes(2);
      expect(lexiconListener).not.toHaveBeenCalled();
    } finally {
      off();
      controller.dispose();
    }
  });

  it("skips redundant lexicon notifications when rolls are unchanged and notifies when they change", () => {
    let notifyLexicon: (() => void) | undefined;
    let names: readonly string[] = ["plan", "review"];
    const lexiconSource: InputTriggerSource = {
      trigger: "/",
      name: "skills",
      candidates: async () => [],
      lexicon: () => names,
      subscribeLexicon: (_session, listener) => {
        notifyLexicon = listener;
        return () => {
          notifyLexicon = undefined;
        };
      },
      onPick: () => "handled",
    };
    const extraNonLexiconSource: InputTriggerSource = {
      trigger: "/",
      name: "screenshot",
      candidates: async () => [],
      onPick: () => "handled",
    };

    const { controller, sources } = createController([lexiconSource]);
    const lexiconListener = vi.fn();
    const off = controller.lexicon.subscribe(lexiconListener);
    try {
      // Same entries (even as a fresh array) must not emit.
      names = ["plan", "review"];
      notifyLexicon?.();
      expect(lexiconListener).not.toHaveBeenCalled();

      // Adding or removing a source without lexicon must not emit.
      sources.push(extraNonLexiconSource);
      controller.sourceAdded(extraNonLexiconSource);
      sources.pop();
      controller.sourceRemoved(extraNonLexiconSource);
      expect(lexiconListener).not.toHaveBeenCalled();

      // Actual roll change emits once with the updated names.
      names = ["plan", "review", "deploy"];
      notifyLexicon?.();
      expect(lexiconListener).toHaveBeenCalledTimes(1);
      expect(controller.lexicon.getSnapshot().get("/")).toEqual(["plan", "review", "deploy"]);
    } finally {
      off();
      controller.dispose();
    }
  });

  it("coalesces same-turn invalidations into one microtask and refetches only invalidated sources", async () => {
    const notifiers = new Map<string, () => void>();
    const inflightSignals = new Map<string, AbortSignal[]>();
    const pendingHealthy = Promise.withResolvers<[{ name: string; label: string }]>();
    let healthyCalls = 0;

    const makeSource = (name: string, slow = false): InputTriggerSource => ({
      trigger: "#",
      name,
      candidates: vi.fn(async (_session, req) => {
        const list = inflightSignals.get(name) ?? [];
        list.push(req.signal);
        inflightSignals.set(name, list);
        if (slow) {
          healthyCalls += 1;
          return pendingHealthy.promise;
        }
        return [{ name: `${name}-item`, label: `${name} item` }];
      }),
      subscribeCandidates: (_session, listener) => {
        notifiers.set(name, listener);
        return () => {
          notifiers.delete(name);
        };
      },
      onPick: () => "handled",
    });

    const sourceA = makeSource("agents");
    const sourceB = makeSource("commands");
    const sourceC = makeSource("files", true);

    const { controller } = createController([sourceA, sourceB, sourceC]);
    try {
      controller.track("#", 1, { tier: "plain" }, 1);
      expect(sourceA.candidates).toHaveBeenCalledTimes(1);
      expect(sourceB.candidates).toHaveBeenCalledTimes(1);
      expect(sourceC.candidates).toHaveBeenCalledTimes(1);

      // Multiple invalidations in the same turn coalesce into one microtask and
      // only refetch invalidated sources (leaving healthy in-flight sourceC untouched).
      notifiers.get("agents")?.();
      notifiers.get("agents")?.();
      notifiers.get("commands")?.();
      await Promise.resolve();

      expect(sourceA.candidates).toHaveBeenCalledTimes(2);
      expect(sourceB.candidates).toHaveBeenCalledTimes(2);
      expect(sourceC.candidates).toHaveBeenCalledTimes(1);
      expect(healthyCalls).toBe(1);
      expect(inflightSignals.get("files")?.[0]?.aborted).toBe(false);

      pendingHealthy.resolve([{ name: "file-1", label: "src/index.ts" }]);
      await Promise.resolve();
      await Promise.resolve();
      const filesGroup = controller.menu.getSnapshot().groups.find((g) => g.source === "files");
      expect(filesGroup?.status).toBe("ready");
      expect(filesGroup?.items).toEqual([{ name: "file-1", label: "src/index.ts" }]);
    } finally {
      controller.dispose();
    }
  });

  it("clears launcher search query on refresh drill without modifying the Composer draft", async () => {
    let level: "root" | "model" | "thinking" = "root";
    const queries: string[] = [];
    const seenLaunchers: Array<string | undefined> = [];
    const source: InputTriggerSource = {
      trigger: "#",
      name: "agents",
      launcher: "command",
      drillExclusive: true,
      header: () =>
        level === "root"
          ? undefined
          : level === "model"
            ? [
                { label: "Agents", value: "root" },
                { label: "Claude Code", value: "model", current: true },
              ]
            : [
                { label: "Agents", value: "root" },
                { label: "Claude Code", value: "model" },
                { label: "Opus 5.5", value: "thinking", current: true },
              ],
      candidates: async (_session, req) => {
        queries.push(req.query);
        const q = req.query.toLowerCase();
        if (level === "root") {
          return [
            { name: "claude-code", label: "Claude Code", value: "claude-code", drill: true },
          ].filter((item) => item.label.toLowerCase().includes(q));
        }
        if (level === "model") {
          return [{ name: "opus", label: "Opus 5.5", value: "opus", drill: true }].filter((item) =>
            item.label.toLowerCase().includes(q),
          );
        }
        return [{ name: "high", label: "High", value: "high" }].filter((item) =>
          item.label.toLowerCase().includes(q),
        );
      },
      onPick: ({ action, candidate, launcher }) => {
        seenLaunchers.push(launcher);
        if (action === "drill") {
          if (candidate.value === "claude-code") level = "model";
          else if (candidate.value === "opus") level = "thinking";
          return "refresh";
        }
        return "handled";
      },
    };
    const owner: InputTriggerSource = {
      trigger: "/",
      name: "command",
      candidates: async () => [],
      onPick: () => "handled",
    };

    const { controller } = createController([owner, source]);
    try {
      controller.toggleSource("command", {
        trigger: "/",
        query: "",
        quoted: false,
        position: "leading",
        span: { start: 0, end: 0, draftRev: 1 },
      });
      await Promise.resolve();

      // Search "Claude" in the launcher, then drill into Claude Code.
      controller.searchLauncher("Claude");
      await Promise.resolve();
      expect(controller.menu.getSnapshot().hit?.query).toBe("Claude");

      controller.pick("agents", 0, "drill");
      await Promise.resolve();
      await Promise.resolve();

      expect(seenLaunchers).toEqual(["command"]);
      expect(controller.menu.getSnapshot().hit?.query).toBe("");
      expect(queries.at(-1)).toBe("");
      const modelGroup = controller.menu.getSnapshot().groups.find((g) => g.source === "agents");
      expect(modelGroup?.status).toBe("ready");
      expect(modelGroup?.items.map((item) => item.label)).toEqual(["Opus 5.5"]);

      // Search "Opus" in model level, then drill into Thinking level -> query clears again.
      controller.searchLauncher("Opus");
      await Promise.resolve();
      controller.pick("agents", 0, "drill");
      await Promise.resolve();
      await Promise.resolve();

      expect(seenLaunchers).toEqual(["command", "command"]);
      expect(controller.menu.getSnapshot().hit?.query).toBe("");
      const thinkingGroup = controller.menu.getSnapshot().groups.find((g) => g.source === "agents");
      expect(thinkingGroup?.status).toBe("ready");
      expect(thinkingGroup?.items.map((item) => item.label)).toEqual(["High"]);
    } finally {
      controller.dispose();
    }
  });

  it("does not flash an empty pending menu when continuing to type after # with no matches, and reopens on match", async () => {
    let slowResolvers: Array<{
      query: string;
      resolve: (items: Array<{ name: string; label: string }>) => void;
    }> = [];
    const seenEpochs: Array<object | undefined> = [];

    const fastSource: InputTriggerSource = {
      trigger: "#",
      name: "agents",
      candidates: async (_session, req) => {
        seenEpochs.push(req.menuEpoch);
        const q = req.query.toLowerCase();
        return [{ name: "claude", label: "Claude" }].filter(
          (item) => q === "" || item.name.includes(q),
        );
      },
      onPick: () => "handled",
    };

    const slowSource: InputTriggerSource = {
      trigger: "#",
      name: "files",
      candidates: (_session, req) =>
        new Promise((resolve) => {
          slowResolvers.push({ query: req.query, resolve });
        }),
      onPick: () => "handled",
    };

    const flush = async () => {
      await Promise.resolve();
      await Promise.resolve();
    };

    const { controller } = createController([fastSource, slowSource]);
    try {
      // Typing bare `#` opens immediately with fast items while slow source is still pending.
      controller.track("#", 1, { tier: "plain" }, 1);
      expect(controller.menu.getSnapshot().open).toBe(true);
      await flush();
      expect(controller.menu.getSnapshot().open).toBe(true);
      const tokenEpoch = seenEpochs.at(-1);
      expect(tokenEpoch).toBeDefined();

      // Typing a non-matching char before slow source settles drops the empty menu immediately
      // instead of leaving an empty skeleton box visible while slow source is pending.
      controller.track("#测", 2, { tier: "plain" }, 2);
      await flush();
      expect(controller.menu.getSnapshot().open).toBe(false);
      slowResolvers.at(-1)?.resolve([]);
      await flush();
      expect(controller.menu.getSnapshot().open).toBe(false);

      // Continuing to type on the same `#` token must never flash `open: true` while pending
      // and must keep the same menuEpoch (no redundant per-keystroke catalog revalidation).
      let opens = 0;
      const off = controller.menu.subscribe(() => {
        if (controller.menu.getSnapshot().open) opens += 1;
      });
      try {
        controller.track("#测试", 3, { tier: "plain" }, 3);
        expect(controller.menu.getSnapshot().open).toBe(false);
        await flush();
        expect(controller.menu.getSnapshot().open).toBe(false);
        slowResolvers.at(-1)?.resolve([]);
        await flush();
        expect(seenEpochs.at(-1)).toBe(tokenEpoch);

        controller.track("#测试一", 4, { tier: "plain" }, 4);
        expect(controller.menu.getSnapshot().open).toBe(false);
        await flush();
        slowResolvers.at(-1)?.resolve([]);
        await flush();
        expect(opens).toBe(0);
        expect(seenEpochs.at(-1)).toBe(tokenEpoch);

        // Typing a query matched only by the slow source stays hidden until candidates arrive.
        controller.track("#read", 5, { tier: "plain" }, 5);
        expect(controller.menu.getSnapshot().open).toBe(false);
        await flush();
        expect(controller.menu.getSnapshot().open).toBe(false);
        slowResolvers.at(-1)?.resolve([{ name: "README.md", label: "README.md" }]);
        await flush();
        expect(controller.menu.getSnapshot().open).toBe(true);
        expect(controller.menu.getSnapshot().highlight).toEqual({ source: "files", index: 0 });
        expect(opens).toBe(1);

        // Backspacing from a non-matching query back to `#c` reopens with fast matches.
        controller.track("#cx", 3, { tier: "plain" }, 6);
        await flush();
        slowResolvers.at(-1)?.resolve([]);
        await flush();
        expect(controller.menu.getSnapshot().open).toBe(false);

        controller.track("#c", 2, { tier: "plain" }, 7);
        await flush();
        expect(controller.menu.getSnapshot().open).toBe(true);
        expect(controller.menu.getSnapshot().highlight).toEqual({ source: "agents", index: 0 });

        // Leaving via whitespace resets menuEpoch for the next `#` token.
        controller.track("#c ", 3, { tier: "plain" }, 8);
        controller.track("#c #", 4, { tier: "plain" }, 9);
        await flush();
        expect(controller.menu.getSnapshot().open).toBe(true);
        expect(seenEpochs.at(-1)).not.toBe(tokenEpoch);
      } finally {
        off();
      }
    } finally {
      slowResolvers = [];
      controller.dispose();
    }
  });

  it("keeps explicitly dismissed trigger token closed while typing, without blocking launcher or new triggers", async () => {
    const source: InputTriggerSource = {
      trigger: "#",
      aliases: ["/"],
      name: "agents",
      candidates: async (_session, req) => {
        const q = req.query.toLowerCase();
        return [{ name: "claude", label: "Claude" }].filter(
          (item) => q === "" || item.name.includes(q),
        );
      },
      onPick: () => "handled",
    };

    const flush = async () => {
      await Promise.resolve();
      await Promise.resolve();
    };

    const { controller } = createController([source]);
    try {
      // Esc dismissal suppresses the whole `#` token even when subsequent chars would match.
      controller.track("#", 1, { tier: "plain" }, 1);
      await flush();
      expect(controller.menu.getSnapshot().open).toBe(true);
      expect(controller.arbitrate("escape", false)).toBe("consumed");
      expect(controller.menu.getSnapshot().open).toBe(false);

      controller.track("#c", 2, { tier: "plain" }, 2);
      controller.track("#claude", 7, { tier: "plain" }, 3);
      await flush();
      expect(controller.menu.getSnapshot().open).toBe(false);

      // Typing a space and starting a new `#` token opens normally.
      controller.track("#claude ", 8, { tier: "plain" }, 4);
      controller.track("#claude #", 9, { tier: "plain" }, 5);
      await flush();
      expect(controller.menu.getSnapshot().open).toBe(true);

      // Outside-click dismiss() also keeps the token closed while typing.
      controller.dismiss();
      controller.track("#claude #c", 10, { tier: "plain" }, 6);
      await flush();
      expect(controller.menu.getSnapshot().open).toBe(false);

      // Closing a launcher opened at offset 0 on an empty draft must not block typing `/` at 0.
      controller.track("", 0, { tier: "plain" }, 7);
      controller.toggleSource("agents", {
        trigger: "/",
        query: "",
        quoted: false,
        position: "leading",
        span: { start: 0, end: 0, draftRev: 7 },
      });
      await flush();
      expect(controller.menu.getSnapshot().open).toBe(true);
      expect(controller.arbitrate("escape", false)).toBe("consumed");
      expect(controller.menu.getSnapshot().open).toBe(false);

      controller.track("/", 1, { tier: "plain" }, 8);
      await flush();
      expect(controller.menu.getSnapshot().open).toBe(true);
    } finally {
      controller.dispose();
    }
  });

  it("keeps text-insert drill menu open while loading the descended directory", async () => {
    let pendingDir: ((items: Array<{ name: string; label: string }>) => void) | undefined;
    const filesSource: InputTriggerSource = {
      trigger: "@",
      aliases: ["#"],
      name: "workspace-file",
      candidates: (_session, req) => {
        if (req.query === "") {
          return Promise.resolve([{ name: "src", label: "src/", value: "@src/", drill: true }]);
        }
        return new Promise((resolve) => {
          pendingDir = resolve;
        });
      },
      onPick: ({ candidate, action, trigger }) => {
        if (action === "drill" && candidate.value) {
          return {
            text: `${trigger === "#" ? "#" : "@"}${candidate.value.slice(1)}`,
            continue: true,
          };
        }
        return "handled";
      },
    };

    let controller!: InputTriggerController;
    const actx = {
      bail: (_target: unknown, event: string, payload: { text: string }) => {
        if (event !== "slash/input-insert-text") return false;
        controller.track(payload.text, payload.text.length, { tier: "plain" }, 2);
        return true;
      },
    } as unknown as Context;
    controller = new InputTriggerController({
      actx,
      sessionId: "session-1" as SessionId,
      roster: {
        sources: (trigger) => (sourceMatchesTrigger(filesSource, trigger) ? [filesSource] : []),
        all: () => [filesSource],
      },
    });
    try {
      controller.track("#", 1, { tier: "plain" }, 1);
      await Promise.resolve();
      await Promise.resolve();
      expect(controller.menu.getSnapshot().open).toBe(true);

      controller.pick("workspace-file", 0, "drill");
      // Text-insert drill re-entered track("#src/") synchronously: menu stays open while loading.
      expect(controller.menu.getSnapshot().open).toBe(true);
      expect(controller.menu.getSnapshot().hit?.query).toBe("src/");

      pendingDir?.([{ name: "src/index.ts", label: "src/index.ts" }]);
      await Promise.resolve();
      await Promise.resolve();
      expect(controller.menu.getSnapshot().open).toBe(true);
      expect(controller.menu.getSnapshot().highlight).toEqual({
        source: "workspace-file",
        index: 0,
      });
    } finally {
      controller.dispose();
    }
  });
});
