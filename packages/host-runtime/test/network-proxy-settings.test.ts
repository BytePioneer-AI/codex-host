import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { NETWORK_PROXY_GET_METHOD, NETWORK_PROXY_SET_METHOD } from "@codexhost/shared-contracts";
import { afterEach, beforeEach, expect, it } from "vitest";

import { handleNetworkProxyRequest } from "../src/network-proxy-settings.js";

let dataDirectory: string;
let environment: NodeJS.ProcessEnv;

beforeEach(async () => {
  dataDirectory = await mkdtemp(path.join(os.tmpdir(), "codexhost-network-proxy-"));
  environment = { CODEXHOST_DATA_DIR: dataDirectory };
});
afterEach(() => rm(dataDirectory, { recursive: true, force: true }));

const file = () => path.join(dataDirectory, "network-proxy-v1.json");
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

it("persists the document the Launcher reads and reports the applied proxy separately", async () => {
  const settings = { proxyUrl: "http://127.0.0.1:7890", bypassList: ["*.corp.example"] };
  await expect(
    handleNetworkProxyRequest(environment, NETWORK_PROXY_SET_METHOD, settings),
  ).resolves.toEqual({
    ...settings,
    appliedProxyUrl: null,
    appliedBypassList: [],
    effectiveProxySource: "direct",
    effectiveProxyUrl: null,
  });
  expect(JSON.parse(await readFile(file(), "utf8"))).toEqual({ version: 1, ...settings });

  environment.CODEXHOST_APP_PROXY_URL = settings.proxyUrl;
  environment.CODEXHOST_APP_PROXY_BYPASS_LIST = "old.example,10.0.0.0/8";
  await expect(
    handleNetworkProxyRequest(environment, NETWORK_PROXY_SET_METHOD, {
      ...settings,
      proxyUrl: null,
    }),
  ).resolves.toEqual({
    ...settings,
    proxyUrl: null,
    appliedProxyUrl: "http://127.0.0.1:7890",
    appliedBypassList: ["old.example", "10.0.0.0/8"],
    effectiveProxySource: "app",
    effectiveProxyUrl: "http://127.0.0.1:7890",
  });
});

it("rejects an invalid address without touching the saved settings", async () => {
  await writeFile(file(), "original");
  await expect(
    handleNetworkProxyRequest(environment, NETWORK_PROXY_SET_METHOD, {
      proxyUrl: "socks5://127.0.0.1:1080",
      bypassList: [],
    }),
  ).rejects.toThrow("Proxy address must be");
  expect(await readFile(file(), "utf8")).toBe("original");
  await expect(
    handleNetworkProxyRequest(environment, NETWORK_PROXY_GET_METHOD, {}),
  ).resolves.toEqual({
    proxyUrl: null,
    bypassList: [],
    appliedProxyUrl: null,
    appliedBypassList: [],
    effectiveProxySource: "direct",
    effectiveProxyUrl: null,
  });
});

it("reports env, system (Windows & POSIX markers), app and direct sources with credentials redacted", async () => {
  const credentialed = "http://alice:s3cr3t@127.0.0.1:7890/path?token=abc#frag";
  await expect(
    handleNetworkProxyRequest(
      { ...environment, HTTPS_PROXY: credentialed },
      NETWORK_PROXY_GET_METHOD,
      {},
    ),
  ).resolves.toMatchObject({
    effectiveProxySource: "env",
    effectiveProxyUrl: "http://127.0.0.1:7890",
  });

  await expect(
    handleNetworkProxyRequest(
      {
        ...environment,
        http_proxy: "http://user:p@ss@proxy.example:8080",
        HTTPS_PROXY: "   ",
      },
      NETWORK_PROXY_GET_METHOD,
      {},
    ),
  ).resolves.toMatchObject({
    effectiveProxySource: "env",
    effectiveProxyUrl: "http://proxy.example:8080",
  });

  await expect(
    handleNetworkProxyRequest(
      {
        ...environment,
        HTTPS_PROXY: credentialed,
        CODEXHOST_SYSTEM_HTTPS_PROXY: sha256(credentialed),
      },
      NETWORK_PROXY_GET_METHOD,
      {},
    ),
  ).resolves.toMatchObject({
    effectiveProxySource: "system",
    effectiveProxyUrl: "http://127.0.0.1:7890",
  });

  const socks = "socks5://bob:pw@127.0.0.1:1080";
  await expect(
    handleNetworkProxyRequest(
      {
        ...environment,
        ALL_PROXY: socks,
        CODEXHOST_SYSTEM_PROXY_FALLBACKS: `ALL_PROXY=${sha256(socks)}`,
      },
      NETWORK_PROXY_GET_METHOD,
      {},
    ),
  ).resolves.toMatchObject({
    effectiveProxySource: "system",
    effectiveProxyUrl: "socks5://127.0.0.1:1080",
  });

  // A user override whose value differs from the system marker digest is reported as env.
  await expect(
    handleNetworkProxyRequest(
      {
        ...environment,
        HTTPS_PROXY: "http://127.0.0.1:9000",
        CODEXHOST_SYSTEM_PROXY_FALLBACKS: `HTTPS_PROXY=${sha256("http://127.0.0.1:7890")}`,
      },
      NETWORK_PROXY_GET_METHOD,
      {},
    ),
  ).resolves.toMatchObject({
    effectiveProxySource: "env",
    effectiveProxyUrl: "http://127.0.0.1:9000",
  });

  // App marker takes precedence and still redacts if the variable carries credentials.
  await expect(
    handleNetworkProxyRequest(
      {
        ...environment,
        CODEXHOST_APP_PROXY_URL: "http://alice:pw@127.0.0.1:7890",
        HTTPS_PROXY: "http://127.0.0.1:9999",
      },
      NETWORK_PROXY_GET_METHOD,
      {},
    ),
  ).resolves.toMatchObject({
    effectiveProxySource: "app",
    effectiveProxyUrl: "http://127.0.0.1:7890",
  });

  // Unset or whitespace-only variables report direct.
  await expect(
    handleNetworkProxyRequest(
      { ...environment, HTTP_PROXY: "", HTTPS_PROXY: "   ", ALL_PROXY: "" },
      NETWORK_PROXY_GET_METHOD,
      {},
    ),
  ).resolves.toMatchObject({
    effectiveProxySource: "direct",
    effectiveProxyUrl: null,
  });
});
