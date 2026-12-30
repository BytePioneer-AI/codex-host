import { afterEach, expect, it, vi } from "vitest";
import { hostRequestManager, subscribeHarnessInspectionChanged } from "../src/console/api.js";
import {
  activeCodexHomeScope,
  publishCodexHomeScope,
} from "../src/renderer-codex-isolation-client.js";

afterEach(() => vi.unstubAllGlobals());

it.each([
  ["codexhost/usage/statistics/get", {}],
  ["codexhost/account/list", {}],
  ["codexhost/harness/auth", { harnessId: "codex", action: "status" }],
] as const)(
  "binds %s to the displayed profile and adopts the replacement before retrying",
  async (method, params) => {
    const isolated = "0123456789abcdef0123456789abcdef";
    vi.stubGlobal("__CODEXHOST_CODEX_HOME_SCOPE__", "shared");
    const request = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: { code: -32090, message: "Host profile changed" },
          codexHomeScope: isolated,
        }),
      ),
    );
    vi.stubGlobal("fetch", request);
    await expect(hostRequestManager().sendRequest(method, params)).rejects.toMatchObject({
      code: -32090,
    });
    expect(JSON.parse(request.mock.calls[0]![1].body)).toMatchObject({ codexHomeScope: "shared" });
    expect(Reflect.get(globalThis, "__CODEXHOST_CODEX_HOME_SCOPE__")).toBe(isolated);
  },
);

it("ignores a late mismatch from before the same profile reconnected", async () => {
  vi.stubGlobal("__CODEXHOST_CODEX_HOME_SCOPE__", "shared");
  const pending = Promise.withResolvers<Response>();
  vi.stubGlobal("fetch", () => pending.promise);
  const request = hostRequestManager().sendRequest("codexhost/account/list", {});
  publishCodexHomeScope(null);
  publishCodexHomeScope("shared");
  pending.resolve(
    Response.json({
      error: { code: -32090, message: "Host profile changed" },
      codexHomeScope: null,
    }),
  );
  await expect(request).rejects.toMatchObject({ code: -32090 });
  expect(activeCodexHomeScope()).toBe("shared");
});

it("connects Console sorting subscriptions to EventSource and closes them", () => {
  const sources: Array<{ url: string; onmessage?: () => void; close(): void }> = [];
  vi.stubGlobal(
    "EventSource",
    class {
      onmessage?: () => void;
      close = vi.fn();
      constructor(readonly url: string) {
        sources.push(this);
      }
    },
  );
  const listener = vi.fn();
  const remove = hostRequestManager().addNotificationCallback?.(
    "codexhost/harness/display-settings/changed",
    listener,
  );
  expect(sources[0]?.url).toBe("/api/host/display-events");
  sources[0]?.onmessage?.();
  expect(listener).toHaveBeenCalledWith({
    method: "codexhost/harness/display-settings/changed",
    params: {},
  });
  remove?.();
  expect(sources[0]?.close).toHaveBeenCalledOnce();
});

it("resyncs inspection events on the first open and after reconnect", () => {
  const addEventListener = vi.fn();
  const close = vi.fn();
  const source = { onopen: () => {}, addEventListener, close };
  vi.stubGlobal(
    "EventSource",
    vi.fn(function () {
      return source;
    }),
  );
  const listener = vi.fn();
  const unsubscribe = subscribeHarnessInspectionChanged(listener);
  source.onopen();
  expect(listener.mock.calls).toEqual([[]]);
  const [type, receive] = addEventListener.mock.calls[0]!;
  expect(type).toBe("harness-inspection-changed");
  receive({
    data: JSON.stringify({
      type,
      cursor: { epoch: "63cbd3b0-4157-4c33-b92f-de0014d3415b", sequence: 1 },
      harnessId: "pi",
    }),
  });
  source.onopen();
  expect(listener.mock.calls).toEqual([[], ["pi"], []]);
  unsubscribe();
  expect(close).toHaveBeenCalledOnce();
});

it("negotiates Console transport before requesting Host sorting capability", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response(JSON.stringify({ events: true })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ result: { events: true } })));
  vi.stubGlobal("fetch", fetch);
  expect(
    await hostRequestManager().sendRequest("codexhost/harness/display-settings/capabilities", {}),
  ).toEqual({ events: true });
  expect(fetch.mock.calls.map((call) => call[0])).toEqual([
    "/api/host/display-capabilities",
    "/api/host/request",
  ]);
});

it("explicitly falls back for an older Console without an event transport", async () => {
  const fetch = vi.fn().mockResolvedValue(new Response("{}", { status: 404 }));
  vi.stubGlobal("fetch", fetch);
  expect(
    await hostRequestManager().sendRequest("codexhost/harness/display-settings/capabilities", {}),
  ).toEqual({ events: false });
  expect(fetch).toHaveBeenCalledOnce();
});
