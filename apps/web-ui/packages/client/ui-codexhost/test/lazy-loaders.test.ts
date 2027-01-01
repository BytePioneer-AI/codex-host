// @vitest-environment jsdom
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { INITIAL_GIT_SESSION_STATE } from "../src/client/git/git-initial-state.ts";
import { LazyGitWorkbenchStore } from "../src/client/git/git-store-loader.ts";
import { setGroupRpcTransport } from "../src/client/groups/api.ts";
import { ensureGroupChatRuntime } from "../src/client/groups/chat-runtime.ts";
import { GROUP_COMPOSER_DRAFTS_STORAGE_KEY } from "../src/client/groups/composer-drafts.ts";
import { GroupStoreCore } from "../src/client/groups/store-core.ts";
import { LazyVoiceInput } from "../src/client/voice-input-loader.ts";
import {
  fallbackVoiceTranslate,
  groupVoiceKey,
  IDLE_VOICE_STATE,
  roomIdFromGroupVoiceKey,
} from "../src/client/voice-status-store.ts";
import { WALLPAPER_META_STORAGE_KEY } from "../src/client/wallpaper.ts";
import { LazyWallpaperController } from "../src/client/wallpaper-loader.ts";
import { LazyWorkspaceDownloadManager } from "../src/client/workspace-downloads-loader.ts";

describe("ui-codexhost lazy loaders and locale fallback", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    setGroupRpcTransport(undefined);
    vi.restoreAllMocks();
  });

  it("translates voice fallback keys with parameter interpolation", () => {
    expect(fallbackVoiceTranslate("voice.label")).toBe("Voice input");
    expect(fallbackVoiceTranslate("voice.cancelled", { time: "0:21" })).toBe(
      "Discarded the 0:21 recording.",
    );
    expect(groupVoiceKey("room-1")).toBe("group:room-1");
    expect(roomIdFromGroupVoiceKey("group:room-1")).toBe("room-1");
    expect(roomIdFromGroupVoiceKey("session-1")).toBeUndefined();
  });

  it("clears persisted room drafts before attachChatRuntime and attaches chat runtime idempotently", async () => {
    localStorage.setItem(
      GROUP_COMPOSER_DRAFTS_STORAGE_KEY,
      JSON.stringify({
        "room-a": { text: "remove me", spans: [] },
        "room-b": { text: "keep me", spans: [] },
      }),
    );
    setGroupRpcTransport(async (method) => {
      if (method === "codexhost/groups/delete") return { deleted: true } as never;
      throw new Error(`Unexpected RPC ${method}`);
    });
    const core = new GroupStoreCore({
      selectGroupPanel: () => {},
      closeGroupPanelIfActive: () => {},
      openNativeThread: () => {},
      isGroupPanelActive: () => false,
      markMemberSessionsRead: () => {},
    });
    try {
      await core.deleteRoom("room-a");
      expect(JSON.parse(localStorage.getItem(GROUP_COMPOSER_DRAFTS_STORAGE_KEY) ?? "{}")).toEqual({
        "room-b": { text: "keep me", spans: [] },
      });

      const first = ensureGroupChatRuntime(core);
      const second = ensureGroupChatRuntime(core);
      expect(second).toBe(first);
      expect(core.composerDrafts).toBe(first.composerDrafts);
      expect(core.messageQueue).toBe(first.messageQueue);
      expect(core.composerDrafts.getSnapshot("room-b").draft.text).toBe("keep me");
    } finally {
      core.dispose();
    }
  });

  it("forwards LazyGitWorkbenchStore subscribers across load and respects dispose", async () => {
    const lazyStore = new LazyGitWorkbenchStore();
    expect(lazyStore.peek()).toBeUndefined();
    expect(lazyStore.getSnapshot("s-1")).toBe(INITIAL_GIT_SESSION_STATE);
    expect(lazyStore.getChangeCount("s-1")).toBe(0);

    const activeListener = vi.fn();
    const removedListener = vi.fn();
    const unsubActive = lazyStore.subscribe("s-1", activeListener);
    const unsubRemoved = lazyStore.subscribe("s-1", removedListener);
    unsubRemoved();

    const loaded = await lazyStore.load();
    expect(loaded).not.toBeNull();
    expect(lazyStore.peek()).toBe(loaded);
    expect(activeListener).toHaveBeenCalledTimes(1);
    expect(removedListener).not.toHaveBeenCalled();

    unsubActive();
    lazyStore.dispose();

    const disposedStore = new LazyGitWorkbenchStore();
    disposedStore.dispose();
    expect(await disposedStore.load()).toBeNull();
  });

  it("exposes the tray on the first LazyWorkspaceDownloadManager item and hides it when empty", async () => {
    const lazyDownloads = new LazyWorkspaceDownloadManager();
    expect(lazyDownloads.peek()).toBeUndefined();
    expect(lazyDownloads.getTraySnapshot()).toBeNull();
    expect(lazyDownloads.getSnapshot().items).toEqual([]);

    const observed: string[] = [];
    const unsub = lazyDownloads.subscribe(() => {
      const feature = lazyDownloads.getTraySnapshot();
      observed.push(feature?.manager.getSnapshot().items[0]?.phase ?? "hidden");
    });
    const loaded = await lazyDownloads.load();
    assert(loaded);
    expect(lazyDownloads.peek()).toBe(loaded);
    expect(observed).toEqual(["hidden"]);

    const downloadId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const id = loaded.handleSidebarBrowserDownloadEvent({
      downloadId,
      tabId: "session-1:tab-1",
      fileName: "sample.mp4",
      state: "started",
      url: `/api/sidebar-browser/downloads/${downloadId}`,
    });
    assert(id);
    expect(observed.at(-1)).toBe("connecting");
    const feature = lazyDownloads.getTraySnapshot();
    expect(feature?.manager).toBe(loaded);
    expect(feature?.Tray).toBeTypeOf("function");
    loaded.cancel(id);
    expect(lazyDownloads.getTraySnapshot()).toBe(feature);
    expect(observed.at(-1)).toBe("cancelled");

    unsub();
    loaded.dismiss(id);
    expect(observed.at(-1)).toBe("cancelled");
    expect(lazyDownloads.getTraySnapshot()).toBeNull();
    lazyDownloads.dispose();
    expect(lazyDownloads.peek()).toBeUndefined();
  });

  it("tracks LazyVoiceInput bindings while unloaded and replays them on load", async () => {
    const transcribe = vi.fn(async () => ({ ok: true as const, text: "hello" }));
    const voice = new LazyVoiceInput(transcribe);
    const actions = {
      captureInsertion: () => ({ start: 0, end: 0, draftRev: 0 }),
      insertText: () => true,
      persistDraft: () => {},
      submit: () => {},
    };
    const listener = vi.fn();
    const unsub = voice.subscribe("s-1", listener);
    const unbind = voice.bind("s-1", actions, true, false);
    expect(voice.getSnapshot("s-1")).toBe(IDLE_VOICE_STATE);
    expect(voice.resolveActiveSessionId("s-1")).toBe("s-1");
    expect(voice.resolveActiveSessionId()).toBe("s-1");

    // Locked / unavailable bindings must not trigger recording.
    await voice.start("s-1");
    voice.toggle("s-1");
    expect(listener).not.toHaveBeenCalled();

    // Unlock and start: loads VoiceInput, replays binding, and transitions out of idle
    // (or fails cleanly when jsdom lacks MediaRecorder).
    voice.syncBinding("s-1", actions, false, true);
    await voice.start("s-1");
    expect(listener).toHaveBeenCalled();

    unbind();
    unsub();
    voice.dispose();
  });

  it("skips idle load when wallpaper meta reports hasImage=false and loads on demand", async () => {
    localStorage.setItem(
      WALLPAPER_META_STORAGE_KEY,
      JSON.stringify({ hasImage: false, opacity: 25, updatedAt: 100 }),
    );
    const lazyWallpaper = new LazyWallpaperController();
    try {
      expect(lazyWallpaper.peek()).toBeUndefined();
      const loaded = await lazyWallpaper.load();
      expect(loaded).not.toBeNull();
      expect(lazyWallpaper.peek()).toBe(loaded);
    } finally {
      lazyWallpaper.dispose();
    }
  });
});
