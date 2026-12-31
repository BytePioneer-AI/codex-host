/**
 * The browse picking occupant (package-internal; the `./client` surface
 * exposes only the Loader exports). Same-package tests exercise it directly
 * through this module.
 */
import { createElement, useEffect, useRef } from "react";
import type { ReactElement } from "react";
import type { DirectoryListing } from "@deepseek-ai/dsh-api-remotes/client";
import type { Translate } from "@deepseek-ai/dsh-client-locale/client";
// Type-only: the owner contract of the directory-flow holes.
import type { DirectoryFlowOwnerProps } from "@deepseek-ai/dsh-client-ui-workspace/client";
import { DirectoryBrowser } from "./DirectoryBrowser.tsx";

/** Optional native directory picker options passed through `uiWorkspace.pickDirectory`. */
export interface BrowseFlowNativePickOptions {
  readonly defaultPath?: string;
  readonly title?: string;
}

/** Injected face: the browse wire calls and copy the dialog drives (bound in apply's closure). */
export interface BrowseFlowInjected {
  /** List one directory level (absent path = the Host home directory); the signal aborts a superseded scan. */
  listDirectory: (path?: string, signal?: AbortSignal) => Promise<DirectoryListing>;
  /** Create one child directory under an existing parent. */
  createDirectory: (path: string, name: string) => Promise<string>;
  /** Optional check for local desktop shell native directory picker support. */
  canPickNativeDirectory?: () => boolean;
  /** Optional OS-native directory picker bridged through the desktop shell. */
  pickNativeDirectory?: (options?: BrowseFlowNativePickOptions) => Promise<string | null>;
  /** Localized dialog copy (this package's namespace). */
  t: Translate;
}

/**
 * Flow occupant: prefers the desktop shell's OS-native directory picker when
 * available on the local host, falling back to the in-app `DirectoryBrowser`
 * dialog in plain browsers, mobile, or remote origins.
 * @param props - owner conversation plus the injected browse face.
 * @returns the dialog element (renders nothing while closed or using native dialog).
 */
export function BrowseDirectoryFlow(
  props: DirectoryFlowOwnerProps & BrowseFlowInjected,
): ReactElement {
  const callbacksRef = useRef({
    onPicked: props.onPicked,
    onCancel: props.onCancel,
    onError: props.onError,
    canPickNativeDirectory: props.canPickNativeDirectory,
    pickNativeDirectory: props.pickNativeDirectory,
    t: props.t,
  });
  callbacksRef.current = {
    onPicked: props.onPicked,
    onCancel: props.onCancel,
    onError: props.onError,
    canPickNativeDirectory: props.canPickNativeDirectory,
    pickNativeDirectory: props.pickNativeDirectory,
    t: props.t,
  };

  // Latch whether the current open edge uses the native OS dialog so
  // DirectoryBrowser never flashes on open and never mid-flips while busy.
  const prevOpenRef = useRef(false);
  const nativeSessionRef = useRef(false);
  if (props.open && !prevOpenRef.current) {
    nativeSessionRef.current =
      props.canPickNativeDirectory?.() === true && typeof props.pickNativeDirectory === "function";
  } else if (!props.open) {
    nativeSessionRef.current = false;
  }
  prevOpenRef.current = props.open;

  const useNative = props.open && nativeSessionRef.current;

  useEffect(() => {
    if (!useNative) return;
    const pick = callbacksRef.current.pickNativeDirectory;
    if (typeof pick !== "function") return;
    let cancelled = false;
    void pick({ title: callbacksRef.current.t("browser.title") }).then(
      (picked) => {
        if (cancelled) return;
        const trimmed = typeof picked === "string" ? picked.trim() : "";
        if (trimmed.length > 0) {
          callbacksRef.current.onPicked(trimmed);
        } else {
          callbacksRef.current.onCancel();
        }
      },
      (reason: unknown) => {
        if (cancelled) return;
        callbacksRef.current.onError(reason instanceof Error ? reason.message : String(reason));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [useNative]);

  return createElement(DirectoryBrowser, {
    open: props.open && !useNative,
    busy: props.busy,
    listDirectory: props.listDirectory,
    createDirectory: props.createDirectory,
    t: props.t,
    onOpen: props.onPicked,
    onClose: props.onCancel,
  });
}
