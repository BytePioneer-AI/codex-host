// @vitest-environment jsdom
import {
  UPDATE_PREFERENCES_GET_METHOD,
  UPDATE_PREFERENCES_SET_METHOD,
} from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { UPDATE_CHECK_METHOD, UPDATE_RELEASES_METHOD } from "../src/renderer-update-client.js";

interface WebSettingsEntryApi {
  mount(
    pageId: string,
    host: HTMLElement,
    options: { locale: string; colorScheme: "light" | "dark" },
  ): () => void;
}

const cleanups: (() => void)[] = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  localStorage.clear();
  sessionStorage.clear();
});

function stubCssStyleSheet(): void {
  if (typeof globalThis.CSSStyleSheet === "function") {
    try {
      const sheet = new CSSStyleSheet();
      if (typeof sheet.replaceSync === "function") return;
    } catch {
      // Fall through to stub when jsdom lacks constructable stylesheets.
    }
  }
  class FakeCSSStyleSheet {
    replaceSync(): void {}
  }
  vi.stubGlobal("CSSStyleSheet", FakeCSSStyleSheet);
}

async function loadWebSettingsApi(): Promise<WebSettingsEntryApi> {
  stubCssStyleSheet();
  await import("../src/web-settings-entry.js");
  const api = (window as unknown as { __codexhostWebSettingsV1?: WebSettingsEntryApi })
    .__codexhostWebSettingsV1;
  if (!api) throw new Error("window.__codexhostWebSettingsV1 was not registered");
  return api;
}

function stubRpcFetch(handler: (method: string, params: unknown) => unknown) {
  const calls: Array<{ method: string; params: unknown }> = [];
  const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as {
      method: string;
      params?: unknown;
    };
    calls.push({ method: body.method, params: body.params });
    const outcome = handler(body.method, body.params);
    if (outcome instanceof Response) return outcome;
    return Response.json({ result: outcome });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls, fetchMock };
}

describe("Web settings Updates page preferences wiring", () => {
  it("hydrates and updates background staging preference through Web RPC", async () => {
    const { calls } = stubRpcFetch((method, params) => {
      switch (method) {
        case UPDATE_CHECK_METHOD:
          return {
            currentVersion: "0.64.1",
            installation: "npm",
            latestVersion: "0.64.1",
            updateAvailable: false,
            installationAvailable: true,
            releaseNotes: null,
            releaseNotesUrl: null,
            status: null,
            error: null,
          };
        case UPDATE_RELEASES_METHOD:
          return { releases: [], fetchedAt: null, degraded: false };
        case UPDATE_PREFERENCES_GET_METHOD:
          return { backgroundStagingEnabled: true };
        case UPDATE_PREFERENCES_SET_METHOD: {
          const enabled = (params as { backgroundStagingEnabled: boolean })
            .backgroundStagingEnabled;
          return { backgroundStagingEnabled: enabled };
        }
        default:
          return Response.json(
            { error: { code: -32601, message: `Method not found: ${method}` } },
            { status: 400 },
          );
      }
    });

    const api = await loadWebSettingsApi();
    const host = document.createElement("div");
    document.body.append(host);
    cleanups.push(api.mount("updates", host, { locale: "en", colorScheme: "light" }));

    const section = host.shadowRoot?.querySelector<HTMLElement>(
      "section.settings-update-preferences",
    );
    const toggle = section?.querySelector<HTMLInputElement>('input[role="switch"]');
    expect(section).not.toBeNull();
    expect(toggle).not.toBeNull();

    await vi.waitFor(() => {
      expect(section?.hidden).toBe(false);
      expect(toggle?.disabled).toBe(false);
    });
    expect(toggle?.checked).toBe(true);
    expect(calls).toContainEqual({ method: UPDATE_PREFERENCES_GET_METHOD, params: {} });

    toggle!.click();
    await vi.waitFor(() => {
      expect(toggle?.checked).toBe(false);
      expect(toggle?.disabled).toBe(false);
    });
    expect(calls).toContainEqual({
      method: UPDATE_PREFERENCES_SET_METHOD,
      params: { backgroundStagingEnabled: false },
    });
  });

  it("hides the preferences section gracefully when the Host does not support update preferences", async () => {
    const { calls } = stubRpcFetch((method) => {
      if (method === UPDATE_CHECK_METHOD) {
        return {
          currentVersion: "0.64.1",
          installation: "npm",
          latestVersion: "0.64.1",
          updateAvailable: false,
          installationAvailable: true,
          releaseNotes: null,
          releaseNotesUrl: null,
          status: null,
          error: null,
        };
      }
      if (method === UPDATE_RELEASES_METHOD) {
        return { releases: [], fetchedAt: null, degraded: false };
      }
      return Response.json(
        { error: { code: -32601, message: `Method not found: ${method}` } },
        { status: 400 },
      );
    });

    const api = await loadWebSettingsApi();
    const host = document.createElement("div");
    document.body.append(host);
    cleanups.push(api.mount("updates", host, { locale: "en", colorScheme: "dark" }));

    const section = host.shadowRoot?.querySelector<HTMLElement>(
      "section.settings-update-preferences",
    );
    expect(section).not.toBeNull();
    await vi.waitFor(() => {
      expect(calls).toContainEqual({ method: UPDATE_PREFERENCES_GET_METHOD, params: {} });
      expect(section?.hidden).toBe(true);
    });
  });
});
