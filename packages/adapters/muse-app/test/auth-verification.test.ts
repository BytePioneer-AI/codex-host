import { afterEach, expect, it, vi } from "vitest";
import {
  MUSE_APP_HARNESS_ID as harnessId,
  MUSE_BROWSER_METHOD_ID,
  MUSE_COOKIE_METHOD_ID,
  MuseAppAdapter,
  sanitizeMuseDiagnostic,
  type MuseAppAdapterOptions,
} from "../src/index.js";

const adapters: MuseAppAdapter[] = [];
afterEach(async () => {
  await Promise.all(adapters.splice(0).map((adapter) => adapter.close()));
});

function setup(options: MuseAppAdapterOptions) {
  const adapter = new MuseAppAdapter({
    localBrowserDiscovery: false,
    browserPollIntervalMs: 10,
    launchBrowserSession: async () => ({
      cookies: async () => ({ hatch_sess: "sentinel-input" }),
      close: async () => undefined,
    }),
    ...options,
  });
  adapters.push(adapter);
  return adapter.auth;
}

const start = { harnessId, action: "loginStart", methodId: MUSE_BROWSER_METHOD_ID } as const;
const checked = { ok: true, viewer_id: "fixture" };

it.each(["hatch_sess", "hatch_gw", "hatch_vml", "custom"])(
  "masks structured cookie values for %s in embedded diagnostics",
  (name) => {
    const value = 'sentinel ]" sentinel';
    const cookies = [{ name, value }, { value, domain: ".muse.ai", name }, [name, value]];
    const message = sanitizeMuseDiagnostic(`Rejected ${JSON.stringify(cookies, null, 2)} HTTP 403`);
    expect(message).not.toContain("sentinel");
    expect(message).toContain("HTTP 403");
  },
);

it.each(["set-cookie", "cookie"])(
  "masks multiline %s arrays in HTTP 400 responses",
  async (name) => {
    const body = JSON.stringify({ [name]: ["foo=sentinel-response"] }, null, 2);
    const auth = setup({ fetch: async () => new Response(body, { status: 400 }) });
    const login = auth.handle({
      ...start,
      methodId: MUSE_COOKIE_METHOD_ID,
      secrets: { cookies: "hatch_sess=sentinel-input" },
    });
    await expect(login).rejects.toThrow("HTTP 400");
    await expect(login).rejects.not.toThrow("sentinel");
  },
);

it.each([
  [401, {}],
  [403, {}],
  [200, { ...checked, authenticated: false, user: { id: "fixture" } }],
  [200, { error: "challenge_required" }],
] as const)(
  "never saves pasted cookies when /api/session rejects them (%i %j)",
  async (status, body) => {
    const auth = setup({
      fetch: async (url) =>
        url.endsWith("/api/session") ? Response.json(body, { status }) : Response.json(checked),
    });
    await expect(
      auth.handle({
        ...start,
        methodId: MUSE_COOKIE_METHOD_ID,
        secrets: { cookies: "hatch_sess=sentinel-input" },
      }),
    ).rejects.toThrow(/401|403|reject|checkpoint/iu);
    expect(await auth.getActiveCredential()).toBeNull();
  },
);

it("waits through session verification challenges before saving a confirmed account", async () => {
  const confirmed = Promise.withResolvers<Response>();
  let challenged = false;
  let retrySignal: AbortSignal | undefined;
  const auth = setup({
    fetch: async (url, init) => {
      if (url.endsWith("/api/auth/check")) return Response.json(checked);
      if (!challenged) {
        challenged = true;
        return Response.json({ error: "two_factor" }, { status: 403 });
      }
      retrySignal = init?.signal ?? undefined;
      return confirmed.promise;
    },
  });
  const started = await auth.handle(start);
  const poll = { harnessId, action: "loginStatus", loginId: started.activeLogin!.loginId } as const;
  await vi.waitFor(() => expect(retrySignal).toBeDefined());
  expect((await auth.handle(poll)).activeLogin?.state).toBe("waiting");
  expect(await auth.getActiveCredential()).toBeNull();
  confirmed.resolve(Response.json({ authenticated: true }));
  await vi.waitFor(async () =>
    expect((await auth.handle(poll)).activeLogin?.state).toBe("succeeded"),
  );
  expect(retrySignal?.aborted).toBe(true);
});

it.each([502, 503, 504])(
  "fails on exhausted gateway HTTP %i with sanitized details",
  async (status) => {
    const auth = setup({
      fetch: async (url) =>
        url.endsWith(status === 502 ? "/api/auth/check" : "/api/session")
          ? Response.json({ message: "gateway failed hatch_gw=sentinel-different" }, { status })
          : Response.json(checked),
    });
    const started = await auth.handle(start);
    await vi.waitFor(
      async () => {
        const result = await auth.handle({
          harnessId,
          action: "loginStatus",
          loginId: started.activeLogin!.loginId,
        });
        expect(result.activeLogin?.state).toBe("failed");
        expect(result.activeLogin?.error).toContain(`HTTP ${status}`);
        expect(result.activeLogin?.error).toContain("gateway failed");
        expect(JSON.stringify(result)).not.toContain("sentinel");
        expect(result.authenticated).toBe(false);
      },
      { timeout: 2000 },
    );
  },
);

it("resets consecutive CDP failures on a successful cookie read and reports persistent failures", async () => {
  let reads = 0;
  const auth = setup({
    launchBrowserSession: async () => ({
      cookies: async () => {
        if (++reads === 3) return {};
        throw new Error("CDP failed", {
          cause: new Error("ECONNREFUSED hatch_vml=sentinel-other"),
        });
      },
      close: async () => undefined,
    }),
  });
  const started = await auth.handle(start);
  await vi.waitFor(async () => {
    const result = await auth.handle({
      harnessId,
      action: "loginStatus",
      loginId: started.activeLogin!.loginId,
    });
    expect(result.activeLogin?.state).toBe("failed");
    expect(result.activeLogin?.error).toContain("ECONNREFUSED");
    expect(JSON.stringify(result)).not.toContain("sentinel");
    expect(reads).toBeGreaterThan(3);
  });
});

it.each(["loginCancel", "dispose", "timeout"] as const)(
  "aborts verification and stops retries on %s",
  async (action) => {
    const first = Promise.withResolvers<AbortSignal>();
    const requests: string[] = [];
    const auth = setup({
      browserLoginTimeoutMs: action === "timeout" ? 50 : 5000,
      fetch: async (url, init) => {
        requests.push(new URL(url).pathname);
        first.resolve(init!.signal!);
        throw new TypeError("fetch failed");
      },
    });
    const started = await auth.handle(start);
    const signal = await first.promise;
    const loginId = started.activeLogin!.loginId;
    if (action === "dispose") await auth.dispose();
    if (action === "loginCancel") await auth.handle({ harnessId, action, loginId });
    if (action === "timeout") {
      await vi.waitFor(async () =>
        expect(
          (await auth.handle({ harnessId, action: "loginStatus", loginId })).activeLogin?.error,
        ).toContain("timed out"),
      );
    }
    expect(signal.aborted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(requests).toEqual(["/api/auth/check"]);
  },
);
