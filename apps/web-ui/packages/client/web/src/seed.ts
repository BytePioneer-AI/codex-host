/**
 * Platform-singleton module-table. These are the ONLY entities the shell
 * shares into the frozen module table for external dynamic bundles — external
 * CJS bundles resolve their externals against exactly this set through the
 * loader's require. Keys come from the platform constant module
 * ({@link ./platform.ts}, the single source of truth with the tsdown client
 * externals).
 *
 * The full `ui-primitives` and `ui-dockkit` namespace bridge is isolated behind
 * {@link loadExternalUiBridge} and loaded dynamically ONLY when external
 * third-party DSH plugins require the CJS module table, so Vite retains full
 * tree-shaking of `ui-primitives` inside the Tier-0 entry chunk.
 */
import * as React from "react";
import * as ReactJsxRuntime from "react/jsx-runtime";
import * as ReactDom from "react-dom";
import * as ReactDomClient from "react-dom/client";
import * as Cordis from "@deepseek-ai/cordis";
import * as ClientStore from "@deepseek-ai/dsh-client-store";
import * as UiSlots from "@deepseek-ai/dsh-client-ui-slots";
import type { PlatformModule } from "./platform.ts";

/** Dedicated dynamic loader for the external-plugin full UI namespace bridge. */
export interface ExternalUiBridge {
  readonly uiPrimitives: unknown;
  readonly uiDockkit: unknown;
}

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
 * Dynamically load the full `@deepseek-ai/dsh-client-ui-primitives` and
 * `@deepseek-ai/dsh-client-ui-dockkit` namespace bridge for external CJS plugins.
 * In unified Vite builds, `apps/web/vite.config.ts` routes this bridge into its
 * own dedicated lazy chunk (`external-ui-bridge`) so the Tier-0 entry graph
 * never sees a wildcard namespace import of stateless icon barrels.
 */
async function loadExternalUiBridge(): Promise<ExternalUiBridge> {
  const [uiPrimitives, uiDockkit] = await Promise.all([
    import("@deepseek-ai/dsh-client-ui-primitives"),
    import("@deepseek-ai/dsh-client-ui-dockkit"),
  ]);
  return { uiPrimitives, uiDockkit };
}

/**
 * Lazily populate and return the full platform-singleton table handed to the
 * dynamic module loader when external third-party DSH plugins are active.
 * @returns module specifier → exported entity (one entry per platform word).
 */
export async function loadStaticModules(): Promise<Record<PlatformModule, unknown>> {
  if (cachedFullTable !== undefined) return { ...cachedFullTable };
  if (loadingFullTable === undefined) {
    loadingFullTable = loadExternalUiBridge().then(({ uiPrimitives, uiDockkit }) => {
      const table = {
        react: React,
        "react/jsx-runtime": ReactJsxRuntime,
        "react-dom": ReactDom,
        "react-dom/client": ReactDomClient,
        "@deepseek-ai/cordis": Cordis,
        "@deepseek-ai/dsh-client-store": ClientStore,
        "@deepseek-ai/dsh-client-ui-slots": UiSlots,
        "@deepseek-ai/dsh-client-ui-primitives": uiPrimitives,
        "@deepseek-ai/dsh-client-ui-dockkit": uiDockkit,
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
