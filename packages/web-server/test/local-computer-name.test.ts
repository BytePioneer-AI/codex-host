import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REMOTE_PEERS_METHODS } from "@codexhost/shared-contracts";
import { readLocalComputerName, saveLocalComputerName } from "../src/background-service.ts";
import {
  resolveDefaultLocalComputerName,
  resolveLocalComputerNameState,
  stripTrailingLocalSuffix,
  type LocalComputerNameStore,
} from "../src/local-computer-name.ts";
import { PeerHostManager } from "../src/peer-host-manager.ts";
import { PeerHostStore } from "../src/peer-host-store.ts";
import { DataDir } from "../src/store.ts";
import { EventHub, RpcRegistry } from "../src/transport.ts";

const AUTH_CTX = {
  credential: "local",
  local: true,
  release() {},
};

it("derives default local computer name from macOS ComputerName or hostname without .local", () => {
  assert.equal(stripTrailingLocalSuffix("studio-mac.local"), "studio-mac");
  assert.equal(stripTrailingLocalSuffix("  DEV-BOX.LOCAL  "), "DEV-BOX");
  assert.equal(stripTrailingLocalSuffix("workstation.corp"), "workstation.corp");

  // macOS prefers friendly ComputerName from scutil when available.
  assert.equal(
    resolveDefaultLocalComputerName({
      platform: "darwin",
      readMacComputerName: () => "Studio MacBook Pro",
      hostname: () => "studio-macbook.local",
    }),
    "Studio MacBook Pro",
  );

  // macOS falls back to hostname without .local when scutil is unavailable or empty.
  assert.equal(
    resolveDefaultLocalComputerName({
      platform: "darwin",
      readMacComputerName: () => undefined,
      hostname: () => "studio-macbook.local",
    }),
    "studio-macbook",
  );

  // Non-macOS platforms use os.hostname() without trailing .local and do not invoke macOS reader.
  let macReaderCalled = false;
  assert.equal(
    resolveDefaultLocalComputerName({
      platform: "linux",
      readMacComputerName: () => {
        macReaderCalled = true;
        return "Ignored";
      },
      hostname: () => "build-node-01.local",
    }),
    "build-node-01",
  );
  assert.equal(macReaderCalled, false);
});

it("persists custom local name in service.json, restores default when cleared, and enforces auth", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "codexhost-local-name-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const data = new DataDir(dir);
  const store = new PeerHostStore(data);
  const secretToken = "peer-secret-token-should-never-leak";
  store.save([
    {
      peerId: "peer-1",
      name: "Lab Linux",
      origin: "https://lab.example.com",
      token: secretToken,
      enabled: true,
      transportKind: "custom",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ]);

  const defaultName = "Studio MacBook";
  const localNameStore: LocalComputerNameStore = {
    get: () => resolveLocalComputerNameState(readLocalComputerName(data), defaultName),
    set: (name) => resolveLocalComputerNameState(saveLocalComputerName(data, name), defaultName),
  };

  const manager = new PeerHostManager(store, async () => [], new EventHub(), {
    allowLoopback: true,
  });
  t.after(() => manager.close());

  const rpc = new RpcRegistry();
  manager.register(rpc, { localNameStore });

  // Unauthenticated rename is rejected.
  const unauth = await rpc.dispatch(REMOTE_PEERS_METHODS.setLocalName, {
    args: { name: "Unauthorized" },
  });
  assert.equal(unauth.ok, false);
  if (!unauth.ok) {
    assert.equal(unauth.error.code, "auth/required");
  }

  // Initial list returns derived default name and never leaks peer tokens.
  const initial = await rpc.dispatch(REMOTE_PEERS_METHODS.list, { args: {} }, AUTH_CTX);
  assert.equal(initial.ok, true);
  if (initial.ok) {
    const payload = initial.value as {
      localHostname?: string;
      localDefaultHostname?: string;
      localCustomName?: string | null;
    };
    assert.equal(payload.localHostname, defaultName);
    assert.equal(payload.localDefaultHostname, defaultName);
    assert.equal(payload.localCustomName, null);
    assert.equal(JSON.stringify(payload).includes(secretToken), false);
  }

  // Custom name overrides list output and is persisted in service.json.
  const renamed = await rpc.dispatch(
    REMOTE_PEERS_METHODS.setLocalName,
    { args: { name: "  Office Studio  " } },
    AUTH_CTX,
  );
  assert.equal(renamed.ok, true);
  if (renamed.ok) {
    assert.deepEqual(renamed.value, {
      localHostname: "Office Studio",
      localDefaultHostname: defaultName,
      localCustomName: "Office Studio",
    });
  }
  const savedJson = JSON.parse(readFileSync(data.path("service.json"), "utf8")) as {
    localName?: string;
  };
  assert.equal(savedJson.localName, "Office Studio");

  const afterRename = await rpc.dispatch(REMOTE_PEERS_METHODS.list, { args: {} }, AUTH_CTX);
  assert.equal(afterRename.ok, true);
  if (afterRename.ok) {
    const payload = afterRename.value as {
      localHostname?: string;
      localDefaultHostname?: string;
      localCustomName?: string | null;
    };
    assert.equal(payload.localHostname, "Office Studio");
    assert.equal(payload.localDefaultHostname, defaultName);
    assert.equal(payload.localCustomName, "Office Studio");
    assert.equal(JSON.stringify(payload).includes(secretToken), false);
  }

  // Clearing with blank string or null removes localName from service.json and restores default.
  const cleared = await rpc.dispatch(
    REMOTE_PEERS_METHODS.setLocalName,
    { args: { name: "   " } },
    AUTH_CTX,
  );
  assert.equal(cleared.ok, true);
  if (cleared.ok) {
    assert.deepEqual(cleared.value, {
      localHostname: defaultName,
      localDefaultHostname: defaultName,
      localCustomName: null,
    });
  }
  const clearedJson = JSON.parse(readFileSync(data.path("service.json"), "utf8")) as {
    localName?: string;
  };
  assert.equal("localName" in clearedJson, false);
});
