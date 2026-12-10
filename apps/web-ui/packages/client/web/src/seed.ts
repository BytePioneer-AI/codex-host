/**
 * Platform-singleton module-table. These are the ONLY entities the shell
 * shares into the frozen module table for external dynamic bundles — external
 * CJS bundles resolve their externals against exactly this set through the
 * loader's require. Keys come from the platform constant module
 * ({@link ./platform.ts}, the single source of truth with the tsdown client
 * externals).
 *
 * Heavy barrel modules (`ui-primitives` and `ui-dockkit`) are loaded lazily via
 * {@link loadStaticModules} only when an external dynamic plugin needs the
 * runtime module table, so the static built-in Vite graph retains full
 * tree-shaking on first paint.
 */
import * as React from "react";
import * as ReactJsxRuntime from "react/jsx-runtime";
import * as ReactDom from "react-dom";
import * as ReactDomClient from "react-dom/client";
import * as Cordis from "@deepseek-ai/cordis";
import * as ClientStore from "@deepseek-ai/dsh-client-store";
import * as UiSlots from "@deepseek-ai/dsh-client-ui-slots";
import type { PlatformModule } from "./platform.ts";

let cachedFullTable: Record<PlatformModule, unknown> | undefined;
let loadingFullTable: Promise<Record<PlatformModule, unknown>> | undefined;

function baseStaticModules(): Record<string, unknown> {
  return {
    react: React,
    "react/jsx-runtime": ReactJsxRuntime,
    "react-dom": ReactDom,
    "react-dom/client": ReactDomClient,
    "@deepseek-ai/cordis": Cordis,
    "@deepseek-ai/dsh-client-store": ClientStore,
    "@deepseek-ai/dsh-client-ui-slots": UiSlots,
  };
}

/**
 * Lazily populate and return the full platform-singleton table handed to the
 * dynamic module loader when external third-party DSH plugins are active.
 * @returns module specifier → exported entity (one entry per platform word).
 */
export async function loadStaticModules(): Promise<Record<PlatformModule, unknown>> {
  if (cachedFullTable !== undefined) return { ...cachedFullTable };
  if (loadingFullTable === undefined) {
    loadingFullTable = Promise.all([
      import("@deepseek-ai/dsh-client-ui-primitives"),
      import("@deepseek-ai/dsh-client-ui-dockkit"),
    ]).then(([UiPrimitives, UiDockkit]) => {
      const table = {
        react: React,
        "react/jsx-runtime": ReactJsxRuntime,
        "react-dom": ReactDom,
        "react-dom/client": ReactDomClient,
        "@deepseek-ai/cordis": Cordis,
        "@deepseek-ai/dsh-client-store": ClientStore,
        "@deepseek-ai/dsh-client-ui-slots": UiSlots,
        "@deepseek-ai/dsh-client-ui-primitives": UiPrimitives,
        "@deepseek-ai/dsh-client-ui-dockkit": UiDockkit,
      } satisfies Record<PlatformModule, unknown>;
      cachedFullTable = table;
      return table;
    });
  }
  return { ...(await loadingFullTable) };
}

/**
 * Synchronous snapshot of the platform-singleton table. Returns all 9 entries
 * once {@link loadStaticModules} has settled, or the lightweight core entries
 * without pulling barrel-imported UI libraries into the critical boot chunk.
 * @returns module specifier → exported entity.
 */
export function getStaticModules(): Record<string, unknown> {
  return cachedFullTable !== undefined ? { ...cachedFullTable } : baseStaticModules();
}
