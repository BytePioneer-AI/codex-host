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

it("persists the document the Launcher reads and reports the applied proxy separately", async () => {
  const settings = { proxyUrl: "http://127.0.0.1:7890", bypassList: ["*.corp.example"] };
  await expect(
    handleNetworkProxyRequest(environment, NETWORK_PROXY_SET_METHOD, settings),
  ).resolves.toEqual({ ...settings, appliedProxyUrl: null, appliedBypassList: [] });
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
  });
});
