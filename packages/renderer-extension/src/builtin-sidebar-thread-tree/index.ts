// Adapted from sduhantao-maker/codexhost-sidebar-thread-tree (v0.1.5), licensed under LGPL-3.0.

import type { DesktopExtensionDefine, DesktopExtensionSlot } from "@codexhost/shared-contracts";
import desktopCss from "./desktop.css";
import {
  BUILTIN_SIDEBAR_THREAD_TREE_CHANGE_EVENT,
  BUILTIN_SIDEBAR_THREAD_TREE_STORAGE_KEY,
  readBuiltinSidebarThreadTreeEnabled,
  setBuiltinSidebarThreadTreeEnabled,
} from "./preference.js";
import {
  BUILTIN_SIDEBAR_THREAD_TREE_ID,
  BUILTIN_SIDEBAR_THREAD_TREE_SLOTS,
  SIDEBAR_THREAD_TREE_EXPANDED_KEY,
  activate,
} from "./sidebar-tree.js";

export const BUILTIN_SIDEBAR_THREAD_TREE_HASH = "builtin-v0.1.5";
export const builtinSidebarThreadTreeCss: string = desktopCss;

export function defineBuiltinSidebarThreadTree(define: DesktopExtensionDefine): void {
  define({ activate });
}

export function createBuiltinSidebarThreadTreeEntry(ownerWindow: Window): {
  id: string;
  hash: string;
  slots: DesktopExtensionSlot[];
  defineScript: (define: DesktopExtensionDefine) => void;
  style: string;
  isEnabled: () => boolean;
} {
  return {
    id: BUILTIN_SIDEBAR_THREAD_TREE_ID,
    hash: BUILTIN_SIDEBAR_THREAD_TREE_HASH,
    slots: [...BUILTIN_SIDEBAR_THREAD_TREE_SLOTS],
    defineScript: defineBuiltinSidebarThreadTree,
    style: builtinSidebarThreadTreeCss,
    isEnabled: () => readBuiltinSidebarThreadTreeEnabled(ownerWindow),
  };
}

export {
  BUILTIN_SIDEBAR_THREAD_TREE_CHANGE_EVENT,
  BUILTIN_SIDEBAR_THREAD_TREE_ID,
  BUILTIN_SIDEBAR_THREAD_TREE_SLOTS,
  BUILTIN_SIDEBAR_THREAD_TREE_STORAGE_KEY,
  SIDEBAR_THREAD_TREE_EXPANDED_KEY,
  activate,
  readBuiltinSidebarThreadTreeEnabled,
  setBuiltinSidebarThreadTreeEnabled,
};
