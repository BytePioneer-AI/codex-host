/** Lightweight reactive open/close controller shared by trigger, hotkey, and overlay. */
import { createSnapshotStore, type ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import type { CommandPaletteScope } from "./model.ts";

export interface CommandPaletteState {
  readonly open: boolean;
  readonly initialScope: CommandPaletteScope;
  readonly openSeq: number;
}

export interface CommandPaletteController {
  readonly state: ObservableSnapshot<CommandPaletteState>;
  open(scope?: CommandPaletteScope): void;
  close(): void;
  toggle(scope?: CommandPaletteScope): void;
}

export function createCommandPaletteController(): CommandPaletteController {
  const store = createSnapshotStore<CommandPaletteState>({
    open: false,
    initialScope: "all",
    openSeq: 0,
  });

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

  return {
    state: store,
    open,
    close,
    toggle,
  };
}
