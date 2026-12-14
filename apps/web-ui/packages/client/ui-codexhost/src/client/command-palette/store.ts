/** Lightweight reactive open/close controller shared by trigger, hotkey, and overlay. */
import { createSnapshotStore, type ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import type { CommandPaletteScope } from "./model.ts";

export interface CommandPaletteState {
  readonly open: boolean;
  readonly initialScope: CommandPaletteScope;
  readonly openSeq: number;
}

export interface CommandPaletteNotice {
  readonly seq: number;
  readonly text: string;
}

export interface CommandPaletteController {
  readonly state: ObservableSnapshot<CommandPaletteState>;
  readonly notice: ObservableSnapshot<CommandPaletteNotice | null>;
  open(scope?: CommandPaletteScope): void;
  close(): void;
  toggle(scope?: CommandPaletteScope): void;
  showNotice(text: string): void;
  clearNotice(): void;
}

export function createCommandPaletteController(): CommandPaletteController {
  const store = createSnapshotStore<CommandPaletteState>({
    open: false,
    initialScope: "all",
    openSeq: 0,
  });
  const noticeStore = createSnapshotStore<CommandPaletteNotice | null>(null);
  let noticeSeq = 0;

  const open = (scope: CommandPaletteScope = "all"): void => {
    const prev = store.getSnapshot();
    store.set({
      open: true,
      initialScope: scope,
      openSeq: prev.openSeq + 1,
    });
  };

  const close = (): void => {
    const prev = store.getSnapshot();
    if (!prev.open) return;
    store.set({
      ...prev,
      open: false,
    });
  };

  const toggle = (scope: CommandPaletteScope = "all"): void => {
    if (store.getSnapshot().open) close();
    else open(scope);
  };

  const showNotice = (text: string): void => {
    noticeSeq += 1;
    noticeStore.set({ seq: noticeSeq, text });
  };

  const clearNotice = (): void => {
    noticeStore.set(null);
  };

  return {
    state: store,
    notice: noticeStore,
    open,
    close,
    toggle,
    showNotice,
    clearNotice,
  };
}
