import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { harnessIdSchema } from "@codexhost/shared-contracts";

import {
  DeepSeekBalanceCache,
  DEEPSEEK_ACCOUNT_BALANCE_ENDPOINT,
  DEEPSEEK_ACCOUNT_TOKEN_HEADER,
  DEEPSEEK_BALANCE_ENDPOINT,
  fetchDeepSeekBalances,
  hasAccountPlatformPatch,
  projectDeepSeekAccountBalances,
  projectDeepSeekBalances,
  readCredentialRef,
  readDeepSeekAccountGrant,
  readDeepSeekAccountGrantToken,
  readDeepSeekApiKey,
} from "../src/account-balance.js";
import { DSH_API_KEY_METHOD_ID } from "../src/auth.js";
import { DeepSeekHarnessAdapter } from "../src/deepseek-harness-adapter.js";

let home: string;

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "dsh-balance-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const CREDENTIALS = [
  "version: 1",
  "refs:",
  "  OTHER_KEY: nope",
  '  DEEPSEEK_API_KEY: "sk-from-file"',
  "records:",
  "  deepseek-account-platform/default:",
  "    kind: grant",
  "    payload:",
  "      DEEPSEEK_API_KEY: sk-nested-not-a-ref",
  "",
].join("\n");

it("reads only the top-level refs entry of the credentials document", () => {
  expect(readCredentialRef(CREDENTIALS, "DEEPSEEK_API_KEY")).toBe("sk-from-file");
  expect(
    readCredentialRef("version: 1\nrecords:\n  DEEPSEEK_API_KEY: x\n", "DEEPSEEK_API_KEY"),
  ).toBeUndefined();
  expect(readCredentialRef("DEEPSEEK_API_KEY: sk-flat\n", "DEEPSEEK_API_KEY")).toBe("sk-flat");
});

it("ignores YAML end-of-line comments around the refs entry", () => {
  const refs = (entry: string) =>
    readCredentialRef(`version: 1\nrefs:\n  ${entry}\n`, "DEEPSEEK_API_KEY");
  expect(
    readCredentialRef(
      'version: 1\nrefs: # API keys\n  DEEPSEEK_API_KEY: "sk-quoted" # primary\n',
      "DEEPSEEK_API_KEY",
    ),
  ).toBe("sk-quoted");
  expect(refs("DEEPSEEK_API_KEY: 'sk-single' # note")).toBe("sk-single");
  expect(refs("DEEPSEEK_API_KEY: sk-bare # note")).toBe("sk-bare");
  // A value that is only a comment holds no key.
  expect(refs("DEEPSEEK_API_KEY: # unset")).toBeUndefined();
});

it("follows DSH precedence: credentials file, then environment, then .env", async () => {
  const environment = { DSH_HOME: home, DEEPSEEK_API_KEY: "sk-env" };
  await writeFile(path.join(home, ".env"), "DEEPSEEK_API_KEY=sk-dotenv\n");
  expect(await readDeepSeekApiKey(environment)).toBe("sk-env");
  expect(await readDeepSeekApiKey({ DSH_HOME: home })).toBe("sk-dotenv");
  await writeFile(path.join(home, ".credentials.yaml"), CREDENTIALS);
  expect(await readDeepSeekApiKey(environment)).toBe("sk-from-file");
});

it("does not send the standard key when DSH uses a non-public API origin", async () => {
  await writeFile(
    path.join(home, ".env"),
    "export DEEPSEEK_BASE_URL='https://proxy.example/api'\n",
  );
  const environment = { DSH_HOME: home, DEEPSEEK_API_KEY: "sk-proxy" };
  const fetchMock = vi.fn<typeof fetch>();
  const inspect = (baseUrl?: string) =>
    fetchDeepSeekBalances({
      environment: { ...environment, ...(baseUrl ? { DEEPSEEK_BASE_URL: baseUrl } : {}) },
      fetch: fetchMock,
    });
  expect(await inspect()).toEqual([]);
  expect(await inspect("https://api.deepseek.com.proxy.example/")).toEqual([]);
  expect(fetchMock).not.toHaveBeenCalled();

  fetchMock.mockResolvedValueOnce(Response.json({ balance_infos: [] }));
  await inspect("https://api.deepseek.com/anthropic");
  expect(fetchMock).toHaveBeenCalledWith(DEEPSEEK_BALANCE_ENDPOINT, expect.anything());
});

it.each(["", "profiles/web"])("does not query through a custom DSH profile (%s)", async (dir) => {
  const profile = path.join(home, dir);
  await mkdir(profile, { recursive: true });
  await writeFile(
    path.join(profile, "cordis.patch.yml"),
    "- id: llm-deepseek\n  config:\n    baseURL: https://proxy.example/api\n",
  );
  const fetchMock = vi.fn<typeof fetch>();
  expect(
    await fetchDeepSeekBalances({
      environment: { DSH_HOME: home, DEEPSEEK_API_KEY: "sk-proxy" },
      fetch: fetchMock,
    }),
  ).toEqual([]);
  expect(fetchMock).not.toHaveBeenCalled();
});

it("still queries official balance when cordis.patch.yml only holds UI or default-model settings", async () => {
  const profile = path.join(home, "profiles", "web");
  await mkdir(profile, { recursive: true });
  await writeFile(
    path.join(profile, "cordis.patch.yml"),
    [
      "# Default DSH patch",
      "- id: ui-settings-general",
      '  name: "@deepseek-ai/dsh-client-ui-settings-general"',
      "  config:",
      "    welcomeNoticeVersion: 2026-09-28.1",
      "- id: agent-default-model",
      '  name: "@deepseek-ai/dsh-agent-default-model"',
      "  config:",
      "    provider: deepseek-official",
      "    model: deepseek-flash",
      "",
    ].join("\n"),
  );
  const fetchMock = vi.fn<typeof fetch>().mockResolvedValueOnce(
    Response.json({
      is_available: true,
      balance_infos: [{ currency: "CNY", total_balance: "42.50" }],
    }),
  );
  expect(
    await fetchDeepSeekBalances({
      environment: { DSH_HOME: home, DEEPSEEK_API_KEY: "sk-official" },
      fetch: fetchMock,
    }),
  ).toEqual([
    {
      label: "DeepSeek API",
      balance: { amount: 42.5, currency: "CNY", label: "DeepSeek API" },
    },
  ]);
  expect(fetchMock).toHaveBeenCalledWith(DEEPSEEK_BALANCE_ENDPOINT, expect.anything());
});

it("projects funded currencies and keeps an exhausted key visible as zero", () => {
  expect(
    projectDeepSeekBalances({
      is_available: true,
      balance_infos: [
        { currency: "CNY", total_balance: "110.00", granted_balance: "10.00" },
        { currency: "USD", total_balance: "0.00" },
      ],
    }),
  ).toEqual([
    { label: "DeepSeek API", balance: { amount: 110, currency: "CNY", label: "DeepSeek API" } },
  ]);
  expect(
    projectDeepSeekBalances({
      balance_infos: [
        { currency: "CNY", total_balance: "1.5" },
        { currency: "USD", total_balance: "2" },
      ],
    }).map((account) => account.label),
  ).toEqual(["DeepSeek API (CNY)", "DeepSeek API (USD)"]);
  expect(
    projectDeepSeekBalances({
      is_available: false,
      balance_infos: [{ currency: "CNY", total_balance: "0.00" }],
    }),
  ).toEqual([
    { label: "DeepSeek API", balance: { amount: 0, currency: "CNY", label: "DeepSeek API" } },
  ]);
  expect(
    projectDeepSeekBalances({ balance_infos: [{ currency: "CNY", total_balance: "-1" }] }),
  ).toEqual([]);
  expect(projectDeepSeekBalances(null)).toEqual([]);
});

it("sends the key only to DeepSeek's balance endpoint and hides failures", async () => {
  const fetchMock = vi.fn(async () =>
    Response.json({ balance_infos: [{ currency: "CNY", total_balance: "3.20" }] }),
  );
  const accounts = await fetchDeepSeekBalances({
    readApiKey: async () => "sk-test",
    fetch: fetchMock as unknown as typeof fetch,
  });
  expect(accounts[0]?.balance).toEqual({ amount: 3.2, currency: "CNY", label: "DeepSeek API" });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe(DEEPSEEK_BALANCE_ENDPOINT);
  expect(init.redirect).toBe("error");
  expect((init.headers as Record<string, string>).Authorization).toBe("Bearer sk-test");

  const unauthorized = vi.fn(async () => new Response("{}", { status: 401 }));
  expect(
    await fetchDeepSeekBalances({
      readApiKey: async () => "sk-test",
      fetch: unauthorized as unknown as typeof fetch,
    }),
  ).toEqual([]);
  const neverCalled = vi.fn();
  expect(
    await fetchDeepSeekBalances({
      readApiKey: async () => undefined,
      fetch: neverCalled as unknown as typeof fetch,
    }),
  ).toEqual([]);
  expect(neverCalled).not.toHaveBeenCalled();
});

it("does not start a request after cancellation during credential lookup", async () => {
  const controller = new AbortController();
  const fetchMock = vi.fn<typeof fetch>();
  const accounts = await fetchDeepSeekBalances({
    signal: controller.signal,
    readApiKey: async () => {
      controller.abort();
      return "sk-test";
    },
    fetch: fetchMock,
  });
  expect(accounts).toEqual([]);
  expect(fetchMock).not.toHaveBeenCalled();
});

it("drops a balance returned after the timeout", async () => {
  const timeout = new AbortController();
  const timeoutMock = vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
  try {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async () => {
      timeout.abort(new DOMException("Timed out", "TimeoutError"));
      return Response.json({ balance_infos: [{ currency: "CNY", total_balance: "5.00" }] });
    });
    expect(
      await fetchDeepSeekBalances({ readApiKey: async () => "sk-test", fetch: fetchMock }),
    ).toEqual([]);
    expect(fetchMock).toHaveBeenCalledWith(
      DEEPSEEK_BALANCE_ENDPOINT,
      expect.objectContaining({ signal: timeout.signal }),
    );
    expect(timeoutMock).toHaveBeenCalledWith(10_000);
  } finally {
    timeoutMock.mockRestore();
  }
});

it("reports the balance as an Adapter account and stops after close", async () => {
  const adapter = new DeepSeekHarnessAdapter({ environment: { DSH_HOME: home } });
  expect(await adapter.inspectAccounts()).toEqual([]);
  expect(await adapter.inspectAccount()).toBeNull();
  expect(adapter.balance()).toBeNull();
  expect(await adapter.refreshBalance()).toBeNull();

  // The key DSH stores under DSH_HOME reaches the balance request.
  await writeFile(path.join(home, ".credentials.yaml"), CREDENTIALS);
  const fetchMock = vi.fn(async () =>
    Response.json({ balance_infos: [{ currency: "CNY", total_balance: "8.80" }] }),
  );
  vi.stubGlobal("fetch", fetchMock);
  try {
    const account = {
      label: "DeepSeek API",
      balance: { amount: 8.8, currency: "CNY", label: "DeepSeek API" },
    };
    expect(await adapter.inspectAccounts()).toEqual([account]);
    expect(await adapter.inspectAccount()).toEqual(account);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(DEEPSEEK_BALANCE_ENDPOINT);
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer sk-from-file");

    expect(adapter.balance()).toEqual(expect.objectContaining({ amount: 8.8, currency: "CNY" }));

    await adapter.close();
    expect(await adapter.inspectAccounts()).toEqual([]);
    expect(adapter.balance()).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("aborts a balance request in flight at close and drops its late result", async () => {
  await writeFile(path.join(home, ".credentials.yaml"), CREDENTIALS);
  let answer: (() => void) | undefined;
  // The response arrives only after close, as if the request ignored the abort.
  const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
    () =>
      new Promise<Response>((resolve) => {
        answer = () =>
          resolve(Response.json({ balance_infos: [{ currency: "CNY", total_balance: "8.80" }] }));
      }),
  );
  vi.stubGlobal("fetch", fetchMock);
  try {
    const adapter = new DeepSeekHarnessAdapter({ environment: { DSH_HOME: home } });
    const inspection = adapter.inspectAccounts();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const signal = fetchMock.mock.calls[0]?.[1].signal;
    expect(signal?.aborted).toBe(false);

    await adapter.close();
    expect(signal?.aborted).toBe(true);
    answer?.();
    expect(await inspection).toEqual([]);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("caches the Composer balance, dedupes requests and throttles refreshes", async () => {
  let now = 0;
  let calls = 0;
  let amount = 5;
  const cache = new DeepSeekBalanceCache(
    async () => {
      calls += 1;
      return amount < 0 ? [] : [{ label: "DeepSeek API", balance: { amount, currency: "CNY" } }];
    },
    () => now,
    30_000,
  );
  expect(cache.read()).toBeNull();
  await Promise.all([cache.refresh(), cache.refresh()]);
  expect(calls).toBe(1);
  expect(cache.read()).toEqual({ amount: 5, currency: "CNY" });

  amount = 4;
  now = 10_000;
  await cache.refresh();
  expect(calls).toBe(1);
  expect(cache.read()?.amount).toBe(5);
  now = 31_000;
  await cache.refresh();
  expect(calls).toBe(2);
  expect(cache.read()?.amount).toBe(4);

  amount = -1;
  await cache.inspect();
  expect(cache.read()).toBeNull();

  amount = 3;
  await cache.inspect();
  cache.close();
  expect(cache.read()).toBeNull();
  expect(await cache.inspect()).toEqual([]);
});

const DSH_ACCOUNT_CREDENTIALS = [
  "version: 1",
  "refs: {}",
  "records:",
  "  deepseek-account-platform/default:",
  "    kind: grant",
  "    payload:",
  "      version: 1",
  "      token: test-platform-grant-token",
  "      issuer: https://platform.deepseek.com",
  "",
].join("\n");

function platformSummaryResponse(
  normalWallets: Array<{ currency: string; balance: string }>,
  bonusWallets: Array<{ currency: string; balance: string }> = [],
  options: { code?: number; bizCode?: number } = {},
) {
  return {
    code: options.code ?? 0,
    msg: "",
    data: {
      biz_code: options.bizCode ?? 0,
      biz_data: {
        normal_wallets: normalWallets,
        bonus_wallets: bonusWallets,
      },
    },
  };
}

it("extracts only valid v1 official Platform grant tokens from .credentials.yaml", () => {
  expect(readDeepSeekAccountGrantToken(DSH_ACCOUNT_CREDENTIALS)).toBe("test-platform-grant-token");
  expect(
    readDeepSeekAccountGrantToken(
      DSH_ACCOUNT_CREDENTIALS.replace("platform.deepseek.com", "staging.example"),
    ),
  ).toBeUndefined();
  expect(
    readDeepSeekAccountGrantToken(
      DSH_ACCOUNT_CREDENTIALS.replace("test-platform-grant-token", "''"),
    ),
  ).toBeUndefined();
  expect(
    readDeepSeekAccountGrantToken(
      DSH_ACCOUNT_CREDENTIALS.replace("test-platform-grant-token", '"bad token with space"'),
    ),
  ).toBeUndefined();
  expect(
    readDeepSeekAccountGrantToken(DSH_ACCOUNT_CREDENTIALS.replace("/default:", "/device:")),
  ).toBeUndefined();
});

it("projects DSH Platform normal and bonus wallets into per-currency account balances", () => {
  expect(
    projectDeepSeekAccountBalances(
      platformSummaryResponse(
        [{ currency: "CNY", balance: "22.4537238800000000" }],
        [{ currency: "CNY", balance: "0" }],
      ),
    ),
  ).toEqual([
    {
      label: "DeepSeek Account",
      balance: { amount: 22.45372388, currency: "CNY", label: "DeepSeek Account" },
    },
  ]);

  // Combines recharge + bonus wallets cleanly without IEEE-754 drift and supports bonus-only balance.
  expect(
    projectDeepSeekAccountBalances(
      platformSummaryResponse(
        [
          { currency: "CNY", balance: "0.1" },
          { currency: "USD", balance: "0" },
        ],
        [
          { currency: "CNY", balance: "0.2" },
          { currency: "USD", balance: "1e+1" },
        ],
      ),
    ),
  ).toEqual([
    {
      label: "DeepSeek Account (CNY)",
      balance: { amount: 0.3, currency: "CNY", label: "DeepSeek Account" },
    },
    {
      label: "DeepSeek Account (USD)",
      balance: { amount: 10, currency: "USD", label: "DeepSeek Account" },
    },
  ]);

  // Exhausted account (including scientific notation and -0.00) keeps first currency as +0.
  const zeroRows = projectDeepSeekAccountBalances(
    platformSummaryResponse(
      [
        { currency: "CNY", balance: "-0.00" },
        { currency: "USD", balance: "0" },
      ],
      [{ currency: "CNY", balance: "0E-16" }],
    ),
  );
  expect(zeroRows).toEqual([
    {
      label: "DeepSeek Account",
      balance: { amount: 0, currency: "CNY", label: "DeepSeek Account" },
    },
  ]);
  expect(Object.is(zeroRows[0]?.balance?.amount, 0)).toBe(true);

  // Negative recharge balance disqualifies that currency rather than fabricating 0 from bonus=0.
  expect(
    projectDeepSeekAccountBalances(
      platformSummaryResponse(
        [{ currency: "CNY", balance: "-1.50" }],
        [{ currency: "CNY", balance: "0" }],
      ),
    ),
  ).toEqual([]);

  // Rejects expired (40003), non-zero biz_code, and malformed envelopes.
  expect(
    projectDeepSeekAccountBalances(
      platformSummaryResponse([{ currency: "CNY", balance: "10" }], [], { code: 40003 }),
    ),
  ).toEqual([]);
  expect(
    projectDeepSeekAccountBalances(
      platformSummaryResponse([{ currency: "CNY", balance: "10" }], [], { bizCode: 17 }),
    ),
  ).toEqual([]);
  expect(projectDeepSeekAccountBalances({ code: 0, data: { biz_code: 0, biz_data: {} } })).toEqual(
    [],
  );
});

it("queries DSH Platform balance with x-dsh-auth-token alongside normal DSH model patches and stays read-only", async () => {
  const webProfile = path.join(home, "profiles", "web");
  await mkdir(webProfile, { recursive: true });
  const credPath = path.join(home, ".credentials.yaml");
  await writeFile(credPath, DSH_ACCOUNT_CREDENTIALS);
  // Real-world DSH patch file containing model overrides and default provider must NOT block account balance.
  expect(hasAccountPlatformPatch("- &loop\n  id: llm-deepseek\n  self: *loop\n")).toBe(false);
  await writeFile(
    path.join(webProfile, "cordis.patch.yml"),
    [
      "# Default DSH web patch (`!!js` allowed in comments)",
      "- id: ui-settings-general",
      '  name: "@deepseek-ai/dsh-client-ui-settings-general"',
      "  config:",
      "    welcomeNoticeVersion: 2026-09-28.1",
      "- id: agent-default-model",
      '  name: "@deepseek-ai/dsh-agent-default-model"',
      "  config:",
      "    provider: deepseek-account",
      "    model: deepseek-flash",
      "- id: llm-deepseek-account",
      "  config:",
      "    defaultContextWindow: 600000",
      "- id: llm-deepseek",
      "  config:",
      "    defaultContextWindow: 600000",
      "",
    ].join("\n"),
  );

  const fetchMock = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json(
        platformSummaryResponse(
          [{ currency: "CNY", balance: "22.45" }],
          [{ currency: "CNY", balance: "5.00" }],
        ),
      ),
    );
  const rows = await fetchDeepSeekBalances({
    environment: { DSH_HOME: home, LANG: "zh_CN.UTF-8" },
    fetch: fetchMock,
  });
  expect(rows).toEqual([
    {
      label: "DeepSeek Account",
      balance: { amount: 27.45, currency: "CNY", label: "DeepSeek Account" },
    },
  ]);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  expect(url).toBe(DEEPSEEK_ACCOUNT_BALANCE_ENDPOINT);
  expect(init.method).toBe("GET");
  expect(init.redirect).toBe("error");
  const headers = init.headers as Record<string, string>;
  expect(headers[DEEPSEEK_ACCOUNT_TOKEN_HEADER]).toBe("test-platform-grant-token");
  expect(headers.Authorization).toBeUndefined();
  expect(headers["x-client-platform"]).toBe("web");
  expect(headers["x-client-locale"]).toBe("zh_CN");
  expect(headers["x-client-bundle-id"]).toBe("");

  // HTTP 401 and code 40003 fail silently and never mutate .credentials.yaml.
  fetchMock.mockResolvedValueOnce(new Response("{}", { status: 401 }));
  expect(
    await fetchDeepSeekBalances({ environment: { DSH_HOME: home }, fetch: fetchMock }),
  ).toEqual([]);
  fetchMock.mockResolvedValueOnce(Response.json({ code: 40003, data: null }));
  expect(
    await fetchDeepSeekBalances({ environment: { DSH_HOME: home }, fetch: fetchMock }),
  ).toEqual([]);
  // Responses exceeding the 64 KiB bound are rejected safely.
  fetchMock.mockResolvedValueOnce(new Response("x".repeat(70_000), { status: 200 }));
  expect(
    await fetchDeepSeekBalances({ environment: { DSH_HOME: home }, fetch: fetchMock }),
  ).toEqual([]);
  expect(await readFile(credPath, "utf8")).toBe(DSH_ACCOUNT_CREDENTIALS);
});

it.each([
  ["deepseek-account plugin patch", "- id: deepseek-account\n  disabled: true\n"],
  [
    "package name patch",
    '- id: custom\n  name: "@deepseek-ai/dsh-deepseek-account"\n  config: {}\n',
  ],
  ["platformOrigin override", "- id: custom\n  config:\n    platformOrigin: https://x.test\n"],
  ["!!js expression", "- id: custom\n  disabled: !!js/function '() => true'\n"],
  ["!!js inline expression", '- id: custom\n  disabled: !!js "true"\n'],
  [
    "verbatim tag:yaml.org,2002:js",
    '- id: llm-deepseek\n  disabled: !<tag:yaml.org,2002:js> "true"\n',
  ],
  [
    "%TAG directive resolving to js tag",
    '%TAG !j! tag:yaml.org,2002:\n---\n- id: llm-deepseek\n  disabled: !j!js "true"\n',
  ],
  ["quoted # before !!js on same line", '- { id: "foo#bar", disabled: !!js "true" }\n'],
  [
    "YAML scalar alias targeting deepseek-account",
    "- id: ui-settings\n  note: &acct deepseek-account\n- id: *acct\n  disabled: true\n",
  ],
  [
    "YAML merge key alias targeting deepseek-account",
    "- id: ui-settings\n  note: &base\n    id: deepseek-account\n- <<: *base\n  disabled: true\n",
  ],
  [
    "YAML alias key overriding platformOrigin",
    "- id: ui-settings\n  note: &key platformOrigin\n- id: llm-deepseek\n  config:\n    *key: https://x.test\n",
  ],
  ["non-sequence yaml", "platformOrigin: https://x.test\n"],
])("skips DSH Platform balance query when cordis.patch.yml contains %s", async (_name, patch) => {
  expect(hasAccountPlatformPatch(patch)).toBe(true);
  await writeFile(path.join(home, ".credentials.yaml"), DSH_ACCOUNT_CREDENTIALS);
  await writeFile(path.join(home, "cordis.patch.yml"), patch);
  const fetchMock = vi.fn<typeof fetch>();
  expect(await readDeepSeekAccountGrant(home)).toBeUndefined();
  expect(
    await fetchDeepSeekBalances({ environment: { DSH_HOME: home }, fetch: fetchMock }),
  ).toEqual([]);
  expect(fetchMock).not.toHaveBeenCalled();
});

it("keeps API key precedence and does not fall back to browser grant when API key is blocked", async () => {
  const combinedCredentials = DSH_ACCOUNT_CREDENTIALS.replace(
    "refs: {}",
    'refs:\n  DEEPSEEK_API_KEY: "sk-priority"',
  );
  await writeFile(path.join(home, ".credentials.yaml"), combinedCredentials);

  const fetchMock = vi.fn<typeof fetch>();
  // With a non-official DEEPSEEK_BASE_URL, API key lookup is blocked and must NOT fall back to browser grant.
  expect(
    await fetchDeepSeekBalances({
      environment: { DSH_HOME: home, DEEPSEEK_BASE_URL: "https://proxy.example/api" },
      fetch: fetchMock,
    }),
  ).toEqual([]);
  expect(fetchMock).not.toHaveBeenCalled();

  // Without proxy override, API key takes precedence over browser grant.
  fetchMock.mockResolvedValueOnce(
    Response.json({ balance_infos: [{ currency: "CNY", total_balance: "9.50" }] }),
  );
  expect(
    await fetchDeepSeekBalances({ environment: { DSH_HOME: home }, fetch: fetchMock }),
  ).toEqual([
    { label: "DeepSeek API", balance: { amount: 9.5, currency: "CNY", label: "DeepSeek API" } },
  ]);
  expect(fetchMock).toHaveBeenCalledWith(DEEPSEEK_BALANCE_ENDPOINT, expect.anything());
});

it.skipIf(process.platform === "win32")(
  "rejects symlinked .credentials.yaml when reading DSH Platform grant",
  async () => {
    const target = path.join(home, "real-credentials.yaml");
    await writeFile(target, DSH_ACCOUNT_CREDENTIALS);
    await symlink(target, path.join(home, ".credentials.yaml"));
    const fetchMock = vi.fn<typeof fetch>();
    expect(
      await fetchDeepSeekBalances({ environment: { DSH_HOME: home }, fetch: fetchMock }),
    ).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

it("reports DSH Platform account balance via Adapter and transitions cleanly across API key slot login/logout", async () => {
  const slotsDir = path.join(home, "auth-slots");
  await writeFile(path.join(home, ".credentials.yaml"), DSH_ACCOUNT_CREDENTIALS);
  const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input) => {
    if (String(input) === DEEPSEEK_ACCOUNT_BALANCE_ENDPOINT) {
      return Response.json(platformSummaryResponse([{ currency: "CNY", balance: "22.45" }]));
    }
    return Response.json({ balance_infos: [{ currency: "CNY", total_balance: "50.00" }] });
  });
  vi.stubGlobal("fetch", fetchMock);
  const adapter = new DeepSeekHarnessAdapter({
    authSlotsDir: slotsDir,
    environment: { DSH_HOME: home },
  });
  try {
    // 1. Browser-signed-in DSH account reports Platform balance to Settings, Orb, and Composer cache.
    const accountRows = await adapter.inspectAccounts();
    expect(accountRows).toEqual([
      {
        label: "DeepSeek Account",
        balance: { amount: 22.45, currency: "CNY", label: "DeepSeek Account" },
      },
    ]);
    expect(adapter.balance()).toEqual({
      amount: 22.45,
      currency: "CNY",
      label: "DeepSeek Account",
    });

    // 2. Logging in an API key slot invalidates the cache and switches balance source to DeepSeek API.
    const harnessId = harnessIdSchema.parse("deepseek-harness");
    await adapter.auth.handle({
      harnessId,
      action: "loginStart",
      methodId: DSH_API_KEY_METHOD_ID,
      secrets: { apiKey: "sk-slot-key" },
    });
    expect(adapter.balance()).toBeNull();
    expect(await adapter.inspectAccounts()).toEqual([
      { label: "DeepSeek API", balance: { amount: 50, currency: "CNY", label: "DeepSeek API" } },
    ]);

    // 3. Logging out removes refs.DEEPSEEK_API_KEY, preserves the browser grant, and resumes Platform balance.
    const afterLogout = await adapter.auth.handle({ harnessId, action: "logout" });
    expect(afterLogout.activeAccountId).toBe("dsh-account");
    expect(adapter.balance()).toBeNull();
    expect(await adapter.refreshBalance()).toEqual({
      amount: 22.45,
      currency: "CNY",
      label: "DeepSeek Account",
    });
  } finally {
    await adapter.close();
    vi.unstubAllGlobals();
  }
});
