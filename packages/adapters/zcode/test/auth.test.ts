import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { harnessAuthStatusSchema } from "@codexhost/shared-contracts";

import { ZcodeAdapter } from "../src/adapter.js";
import {
  buildZcodeLaunchRequest,
  extractZcodeMacAppBundle,
  type ZcodeLaunchRequest,
} from "../src/auth.js";
import { KeychainAccessDeferred, type ReadSystemKeyOptions } from "../src/credential-keyring.js";
import type { ZcodeInstallation } from "../src/installation.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "ch-zcode-auth-"));
  tempDirs.push(dir);
  return dir;
}

function encryptV2Os(plaintext: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const fingerprint = createHash("sha256").update(key).digest("hex").slice(0, 24);
  return `enc:v2:os:${fingerprint}:${iv.toString("base64url")}.${tag.toString("base64url")}.${encrypted.toString("base64url")}`;
}

function fakeInstallation(dataRoot: string): ZcodeInstallation {
  return {
    runtime:
      "/Applications/ZCode.app/Contents/Frameworks/ZCode Helper.app/Contents/MacOS/ZCode Helper",
    version: "3.18.2",
    cli: "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs",
    builtinProviderConfig: path.join(dataRoot, "zcode-builtin.json"),
    personalProviderConfig: path.join(dataRoot, "provider_config.json"),
    dataRoot,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("ZCode external-app-handoff auth", () => {
  it("extracts macOS app bundle and builds platform launch requests", () => {
    expect(
      extractZcodeMacAppBundle(
        "/Applications/ZCode.app/Contents/Frameworks/ZCode Helper.app/Contents/MacOS/ZCode Helper",
      ),
    ).toBe("/Applications/ZCode.app");
    expect(buildZcodeLaunchRequest("/Applications/ZCode.app", "darwin")).toEqual({
      command: "/usr/bin/open",
      args: ["-a", "/Applications/ZCode.app"],
      platform: "darwin",
    });
    expect(buildZcodeLaunchRequest("C:\\Users\\dev\\ZCode\\ZCode.exe", "win32")).toEqual({
      command: "C:\\Users\\dev\\ZCode\\ZCode.exe",
      args: [],
      platform: "win32",
    });
  });

  it("reads credentials strictly read-only, surfaces Keychain deferral, and supports Keychain retry + local app launch", async () => {
    const root = await makeTempDir();
    const dataRoot = path.join(root, ".zcode", "v2");
    await mkdir(dataRoot, { recursive: true });

    const key = randomBytes(32);
    const encodedKey = key.toString("base64url");
    const credentialsFile = path.join(dataRoot, "credentials.json");
    const credentialsPayload = JSON.stringify({
      "oauth:active_provider": encryptV2Os("zai", key),
      "oauth:zai:user_info": encryptV2Os(
        JSON.stringify({ id: "u-1", username: "zdev", displayName: "ZDev User" }),
        key,
      ),
      zcodejwttoken: encryptV2Os("jwt-secret-must-never-leak", key),
    });
    await writeFile(credentialsFile, credentialsPayload, "utf8");
    await writeFile(path.join(dataRoot, "credential-source"), "os\n", "utf8");

    const readKeyCalls: Array<ReadSystemKeyOptions | undefined> = [];
    const launches: ZcodeLaunchRequest[] = [];

    const adapter = new ZcodeAdapter({
      environment: { HOME: root },
      managedRemoteHost: false,
      authDependencies: {
        platform: "darwin",
        resolveInstallation: async () => fakeInstallation(dataRoot),
        readSystemKey: async (_account, options) => {
          readKeyCalls.push(options ? { ...options } : undefined);
          if (options?.access !== "retry") {
            throw new KeychainAccessDeferred();
          }
          return encodedKey;
        },
        launchApp: (req) => {
          launches.push(req);
        },
      },
    });

    try {
      // Passive status must report Keychain deferral without prompting or mutating credentials.json.
      const passive = harnessAuthStatusSchema.parse(
        await adapter.auth.handle({ harnessId: "zcode", action: "status" }),
      );
      expect(passive.mode).toBe("external-app");
      expect(passive.externalAppName).toBe("ZCode Desktop");
      expect(passive.authenticated).toBe(false);
      expect(passive.error).toMatch(/Keychain/i);
      expect(passive.methods.map((m) => m.id)).toEqual(["zcode-desktop", "zcode-keychain-retry"]);

      // Local handoff launches ZCode Desktop without touching credentials.json.
      const handoff = harnessAuthStatusSchema.parse(
        await adapter.auth.handle({
          harnessId: "zcode",
          action: "loginStart",
          methodId: "zcode-desktop",
        }),
      );
      expect(launches).toEqual([
        { command: "/usr/bin/open", args: ["-a", "/Applications/ZCode.app"], platform: "darwin" },
      ]);
      expect(handoff.activeLogin).toMatchObject({
        methodId: "zcode-desktop",
        primitive: "external-app-handoff",
        state: "waiting",
      });

      // Keychain retry re-checks with access: "retry" and detects signed-in user without leaking JWT.
      const retried = harnessAuthStatusSchema.parse(
        await adapter.auth.handle({
          harnessId: "zcode",
          action: "loginStart",
          methodId: "zcode-keychain-retry",
        }),
      );
      expect(retried.authenticated).toBe(true);
      expect(retried.activeAccountId).toBe("zcode:zai");
      expect(retried.accounts).toEqual([
        {
          id: "zcode:zai",
          label: "ZDev User",
          provider: "zai",
          authKind: "external-app",
          active: true,
          switchable: false,
          removable: false,
        },
      ]);
      expect(JSON.stringify(retried)).not.toContain("jwt-secret-must-never-leak");
      expect(readKeyCalls.some((opt) => opt?.access === "retry")).toBe(true);

      // credentials.json must remain completely untouched.
      expect(await readFile(credentialsFile, "utf8")).toBe(credentialsPayload);

      await expect(adapter.auth.handle({ harnessId: "zcode", action: "logout" })).rejects.toThrow(
        /ZCode Desktop/i,
      );
    } finally {
      await adapter.close();
    }
  });

  it("does not launch ZCode Desktop on managedRemoteHost", async () => {
    const root = await makeTempDir();
    const dataRoot = path.join(root, ".zcode", "v2");
    await mkdir(dataRoot, { recursive: true });
    const launches: ZcodeLaunchRequest[] = [];

    const adapter = new ZcodeAdapter({
      environment: { HOME: root },
      managedRemoteHost: true,
      authDependencies: {
        platform: "darwin",
        resolveInstallation: async () => fakeInstallation(dataRoot),
        launchApp: (req) => {
          launches.push(req);
        },
      },
    });
    try {
      const started = await adapter.auth.handle({
        harnessId: "zcode",
        action: "loginStart",
        methodId: "zcode-desktop",
      });
      expect(launches).toHaveLength(0);
      expect(started.activeLogin?.state).toBe("waiting");
    } finally {
      await adapter.close();
    }
  });
});
