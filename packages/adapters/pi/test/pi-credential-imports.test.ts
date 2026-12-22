import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
  mkdirSync,
  existsSync,
  rmSync,
  renameSync,
  symlinkSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PiAdapter } from "../src/pi-adapter.js";
import { createPiCredentialImports } from "../src/pi-credential-imports.js";
import type { HarnessCredentialTransfer } from "@codexhost/harness-adapter";

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});
const credential: HarnessCredentialTransfer = {
  source: {
    id: "codex:account-a",
    harnessId: "codex",
    provider: "openai-codex",
    label: "a@example.com",
  },
  oauth: {
    access: "access-secret",
    refresh: "refresh-secret",
    expires: 2000000000000,
    accountId: "a",
  },
};
function setup(failWrite = false) {
  const home = mkdtempSync(path.join(os.tmpdir(), "pi-import-test-"));
  homes.push(home);
  const authPath = path.join(home, "auth.json");
  writeFileSync(authPath, JSON.stringify({ "openai-codex": { type: "api_key", key: "existing" } }));
  const original = readFileSync(authPath, "utf8");
  const imports = createPiCredentialImports({
    environment: { PI_CODING_AGENT_DIR: home },
    ...(failWrite
      ? {
          writeAuth: () => {
            throw new Error("Disk full");
          },
        }
      : {}),
    resolveInstallation: async () => ({
      providerModules: {
        "openai-codex": "file:///installed/pi/openai-codex.js",
        xai: "file:///installed/pi/xai.js",
      },
      reservedNames: ["openai-codex", "xai"],
      configuredProviderNames: async () => ["extension-only"],
      backend: {
        withLock(fn) {
          const result = fn(readFileSync(authPath, "utf8"));
          if (result.next !== undefined) {
            if (failWrite) throw new Error("Disk full");
            writeFileSync(authPath, result.next);
          }
          return result.result;
        },
      },
    }),
  });
  return { home, authPath, original, imports };
}
describe("Pi credential imports", () => {
  function installedPi() {
    const { home } = setup();
    const prefix = path.join(home, "release");
    const pkg = path.join(prefix, "node_modules/@earendil-works/pi-coding-agent");
    const command = path.join(pkg, "cli.js");
    mkdirSync(path.join(pkg, "dist/core"), { recursive: true });
    writeFileSync(command, "", { mode: 0o755, encoding: "utf8" });
    writeFileSync(
      path.join(pkg, "package.json"),
      JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "module", bin: "cli.js" }),
      "utf8",
    );
    writeFileSync(
      path.join(pkg, "dist/core/auth-storage.js"),
      `import { readFileSync } from "node:fs";
       export class FileAuthStorageBackend {
         constructor(file) { this.file = file; }
         withLock(fn) { return fn(readFileSync(this.file, "utf8")).result; }
       }`,
      "utf8",
    );
    const imports = createPiCredentialImports({
      command,
      environment: { PI_CODING_AGENT_DIR: home },
    });
    return { imports, pkg, prefix, home, command };
  }

  function writeAi(base: string, oauth = true) {
    const ai = path.join(base, "node_modules/@earendil-works/pi-ai");
    mkdirSync(ai, { recursive: true });
    writeFileSync(
      path.join(ai, "package.json"),
      JSON.stringify({
        name: "@earendil-works/pi-ai",
        type: "module",
        exports: { "./providers/*": { import: "./*.js" } },
      }),
      "utf8",
    );
    writeFileSync(
      path.join(ai, "all.js"),
      'export const getBuiltinProviders = () => ["builtin"];',
      "utf8",
    );
    for (const [id, factory] of [
      ["openai-codex", "openaiCodexProvider"],
      ["xai", "xaiProvider"],
    ]) {
      writeFileSync(
        path.join(ai, `${id}.js`),
        `export const ${factory} = () => ({ auth: { oauth: ${oauth} }, getModels: () => [{}] });`,
        "utf8",
      );
    }
    return ai;
  }

  it.each([
    ["nested", false],
    ["hoisted", false],
    ["nested", true],
    ["hoisted", true],
  ])("uses %s Pi provider import exports (linked: %s)", async (layout, linked) => {
    const { imports, pkg, prefix, home } = installedPi();
    if (layout === "nested") writeAi(prefix, false);
    const ai = writeAi(layout === "nested" ? pkg : prefix);
    if (linked) {
      const target = path.join(home, "linked-pi-ai");
      renameSync(ai, target);
      symlinkSync(target, ai, process.platform === "win32" ? "junction" : "dir");
    }
    expect(await imports.list()).toEqual([]);
    await expect(imports.add("builtin", credential)).rejects.toThrow("already exists");
  });

  it("rejects unrelated ancestor providers and preserves the OAuth check", async () => {
    const { imports, prefix, home } = installedPi();
    writeAi(home);
    await expect(imports.list()).rejects.toThrow();
    writeAi(prefix, false);
    await expect(imports.list()).rejects.toThrow("does not support subscription imports");
  });

  it("aborts if the installer switches releases during the offline catalog check", async () => {
    const { home, prefix, command } = installedPi();
    writeAi(prefix);
    const bin = path.join(realpathSync(home), "bin");
    const launcher = path.join(bin, "pi.cmd");
    const install = path.join(home, "install");
    const current = path.join(install, "current-version");
    mkdirSync(bin);
    mkdirSync(path.join(install, "releases"), { recursive: true });
    writeFileSync(launcher, "node pi-launcher.js", { mode: 0o755, encoding: "utf8" });
    writeFileSync(path.join(bin, "pi-launcher.js"), "", "utf8");
    writeFileSync(
      path.join(install, "managed-install.json"),
      JSON.stringify({
        kind: "pi-managed-install",
        schemaVersion: 1,
        layout: "releases-v1",
        entrypoint: { type: "script", path: launcher },
      }),
      "utf8",
    );
    writeFileSync(current, "1.0.0\n", "utf8");
    writeFileSync(
      command,
      `import { writeFileSync } from "node:fs";
       writeFileSync("install/current-version", "2.0.0\\n", "utf8");`,
      "utf8",
    );
    renameSync(prefix, path.join(install, "releases/1.0.0"));
    const imports = createPiCredentialImports({
      command: launcher,
      environment: { PI_CODING_AGENT_DIR: home },
    });
    const authPath = path.join(home, "auth.json");
    const before = readFileSync(authPath, "utf8");
    await expect(imports.add("codex", credential)).rejects.toThrow(/installation changed/i);
    expect(readFileSync(current, "utf8").trim()).toBe("2.0.0");
    expect(readFileSync(authPath, "utf8")).toBe(before);
    expect(existsSync(path.join(home, "extensions/codexhost-account-codex"))).toBe(false);
  });

  it.each([true, false])(
    "reads replacements after probing Pi (providers: %s)",
    async (available) => {
      const { home, imports } = setup();
      await imports.add("codex", credential);
      const { command, prefix } = installedPi();
      if (available) writeAi(prefix);
      const reader = createPiCredentialImports({
        command,
        environment: { PI_CODING_AGENT_DIR: home },
      });
      const pending = reader.snapshot?.();
      const metadata = path.join(home, "extensions/codexhost-account-codex/import.json");
      const replacement = JSON.parse(readFileSync(metadata, "utf8"));
      replacement.record.source.id = "replacement";
      writeFileSync(metadata, JSON.stringify(replacement), "utf8");
      expect(await pending).toEqual({
        providers: available ? imports.providers : [],
        imports: [replacement.record],
      });
    },
  );

  it("rejects stale removal confirmations after a name is reused", async () => {
    const { home, imports, authPath } = setup();
    await imports.add("codex", credential);
    const [original] = await imports.list();
    if (!original) throw new Error("Missing import");
    await imports.remove("codex");
    await imports.add("codex", {
      ...credential,
      source: { ...credential.source, id: "replacement" },
    });
    const { command } = installedPi();
    const adapter = new PiAdapter({ command, environment: { PI_CODING_AGENT_DIR: home } });
    const [current] = await adapter.credentialImports.list();
    if (!current) throw new Error("Missing replacement");
    const expected = { sourceId: current.source.id, importedAt: current.importedAt };
    const before = readFileSync(authPath, "utf8");
    for (const stale of [
      { ...expected, sourceId: original.source.id },
      { ...expected, importedAt: "2000-01-01T00:00:00Z" },
    ]) {
      await expect(adapter.credentialImports.remove("codex", stale)).rejects.toThrow(/changed/i);
      expect(readFileSync(authPath, "utf8")).toBe(before);
      expect(await imports.list()).toEqual([current]);
    }
    await adapter.credentialImports.remove("codex", expected);
    expect(await imports.list()).toEqual([]);
  });

  it("keeps owned imports removable when the active Pi lacks provider exports", async () => {
    const { home, prefix, imports } = installedPi();
    writeAi(prefix);
    await imports.add("codex", credential);
    rmSync(path.join(prefix, "node_modules/@earendil-works/pi-ai"), { recursive: true });
    expect(await imports.snapshot?.()).toMatchObject({
      providers: [],
      imports: [{ name: "codex" }],
    });
    expect(await imports.list()).toMatchObject([{ name: "codex" }]);
    await expect(imports.add("other", credential)).rejects.toThrow();
    await expect(imports.reimport("codex", credential)).rejects.toThrow();
    await imports.remove("codex");
    expect(existsSync(path.join(home, "extensions/codexhost-account-codex"))).toBe(false);
    expect(JSON.parse(readFileSync(path.join(home, "auth.json"), "utf8"))).toEqual({
      "openai-codex": { type: "api_key", key: "existing" },
    });
    await expect(imports.list()).rejects.toThrow();
  });

  it("rebinds the owned extension on reimport and rolls back a failed credential write", async () => {
    const { home, imports } = setup();
    await imports.add("codex", credential);
    const { prefix, command } = installedPi();
    writeAi(prefix);
    const config = { command, environment: { PI_CODING_AGENT_DIR: home } };
    const entry = path.join(home, "extensions/codexhost-account-codex/index.ts");
    const before = readFileSync(entry, "utf8");
    const metadata = path.join(path.dirname(entry), "import.json");
    const previous = readFileSync(metadata, "utf8");
    let atCommit = "";
    let installed = "";
    const failing = createPiCredentialImports({
      ...config,
      writeAuth: () => {
        atCommit = readFileSync(metadata, "utf8");
        installed = readFileSync(entry, "utf8");
        throw new Error("Disk full");
      },
    });
    await expect(failing.reimport("codex", credential)).rejects.toThrow("Disk full");
    // Older Hosts only recognize the exact extension in the primary field.
    expect(JSON.parse(atCommit).extension).toBe(installed);
    expect(JSON.parse(atCommit)).not.toHaveProperty("pendingExtension");
    expect(readFileSync(entry, "utf8")).toBe(before);
    expect(readFileSync(metadata, "utf8")).toBe(previous);
    // Restart after staging the rebind but before replacing the old extension.
    writeFileSync(
      metadata,
      JSON.stringify({ ...JSON.parse(atCommit), pendingExtension: before }),
      "utf8",
    );
    const upgraded = createPiCredentialImports(config);
    expect(await upgraded.list()).toMatchObject([{ name: "codex" }]);
    await upgraded.reimport("codex", credential);
    const rebound = readFileSync(entry, "utf8");
    expect(rebound).toContain("/pi-ai/openai-codex.js");
    expect(await upgraded.list()).toMatchObject([{ name: "codex" }]);
    // After commit the old extension is no longer owned.
    writeFileSync(entry, before, "utf8");
    await expect(upgraded.remove("codex")).rejects.toThrow();
    writeFileSync(entry, rebound, "utf8");
    await upgraded.remove("codex");
    expect(existsSync(entry)).toBe(false);
  });

  it("keeps both errors and a removable import when reimport rollback fails", async () => {
    const { home, imports, authPath } = setup();
    await imports.add("codex", credential);
    const before = readFileSync(authPath, "utf8");
    const { prefix, command } = installedPi();
    writeAi(prefix);
    const dir = path.join(home, "extensions/codexhost-account-codex");
    const parked = path.join(home, "unavailable");
    const failed = createPiCredentialImports({
      command,
      environment: { PI_CODING_AGENT_DIR: home },
      writeAuth: () => {
        renameSync(dir, parked);
        throw new Error("Disk full");
      },
    });
    await expect(failed.reimport("codex", credential)).rejects.toMatchObject({
      errors: [
        expect.objectContaining({ message: "Disk full" }),
        expect.objectContaining({ code: "ENOENT" }),
      ],
    });
    renameSync(parked, dir);
    expect(readFileSync(authPath, "utf8")).toBe(before);
    expect(await imports.list()).toMatchObject([{ name: "codex" }]);
    const entry = path.join(dir, "index.ts");
    const rebound = readFileSync(entry, "utf8");
    writeFileSync(entry, "// user edit", "utf8");
    await expect(imports.reimport("codex", credential)).rejects.toThrow();
    await expect(imports.remove("codex")).rejects.toThrow();
    writeFileSync(entry, rebound, "utf8");
    await imports.remove("codex");
    expect(existsSync(entry)).toBe(false);
  });

  it("adds an independent provider and never takes ownership of existing auth", async () => {
    const { home, authPath, imports } = setup();
    await imports.add("codex", credential);
    const auth = JSON.parse(readFileSync(authPath, "utf8"));
    expect(auth["openai-codex"]).toEqual({ type: "api_key", key: "existing" });
    expect(auth.codex).toMatchObject({ type: "oauth", ...credential.oauth });
    const records = await imports.list();
    expect(records).toEqual([
      expect.objectContaining({ name: "codex", source: credential.source }),
    ]);
    const extension = readFileSync(
      path.join(home, "extensions/codexhost-account-codex/index.ts"),
      "utf8",
    );
    expect(extension).toContain("openaiCodexProvider()");
    expect(extension).toContain("codexhostImportId");
    expect(extension).not.toContain("access-secret");
    expect(JSON.stringify(records)).not.toContain("secret");
    await imports.remove("codex");
    expect(JSON.parse(readFileSync(authPath, "utf8"))).toEqual({
      "openai-codex": { type: "api_key", key: "existing" },
    });
    expect(await imports.list()).toEqual([]);
  });
  it("reimports only the same source into an owned entry", async () => {
    const { authPath, imports } = setup();
    await imports.add("codex", credential);
    await imports.reimport("codex", {
      ...credential,
      oauth: { ...credential.oauth, access: "new-access" },
    });
    const auth = JSON.parse(readFileSync(authPath, "utf8"));
    expect(auth.codex.access).toBe("new-access");
    expect(auth["openai-codex"]).toEqual({ type: "api_key", key: "existing" });
    await expect(
      imports.reimport("codex", {
        ...credential,
        source: { ...credential.source, id: "other-account" },
      }),
    ).rejects.toThrow();
  });
  it("rejects duplicate, built-in and configured provider names", async () => {
    const { home, authPath, imports } = setup();
    await expect(imports.add("openai-codex", credential)).rejects.toThrow();
    await expect(imports.add("extension-only", credential)).rejects.toThrow();
    writeFileSync(
      path.join(home, "models.json"),
      JSON.stringify({ providers: { custom: { models: [] } } }),
    );
    await expect(imports.add("custom", credential)).rejects.toThrow();
    await imports.add("codex", credential);
    const before = readFileSync(authPath, "utf8");
    await expect(imports.add("codex", credential)).rejects.toThrow();
    expect(readFileSync(authPath, "utf8")).toBe(before);
  });
  it("refuses path traversal and preserves externally edited configurations", async () => {
    const { home, authPath, imports } = setup();
    await expect(imports.add("../escape", credential)).rejects.toThrow();
    await imports.add("codex", credential);
    writeFileSync(path.join(home, "extensions/codexhost-account-codex/index.ts"), "// user edit");
    // An externally edited import stops being ours: it leaves the list and writes are refused.
    expect(await imports.list()).toEqual([]);
    expect((await imports.listOthers?.())?.map((login) => login.provider)).toContain("codex");
    const before = readFileSync(authPath, "utf8");
    await expect(imports.remove("codex")).rejects.toThrow();
    expect(readFileSync(authPath, "utf8")).toBe(before);
  });
  it("cleans up newly created files when the credential write fails", async () => {
    const { home, authPath, imports, original } = setup(true);
    await expect(imports.add("codex", credential)).rejects.toThrow("Disk full");
    expect(readFileSync(authPath, "utf8")).toBe(original);
    expect(existsSync(path.join(home, "extensions/codexhost-account-codex"))).toBe(false);
  });
  it("preserves user-added files during removal and supports Grok without API-key fallback", async () => {
    const { home, imports } = setup();
    await imports.add("grok", {
      ...credential,
      source: { ...credential.source, harnessId: "grok", provider: "xai" },
    });
    const dir = path.join(home, "extensions/codexhost-account-grok");
    mkdirSync(path.join(dir, "notes"));
    const extension = readFileSync(path.join(dir, "index.ts"), "utf8");
    expect(extension).toContain("xaiProvider()");
    expect(extension).toContain("auth: { oauth:");
    await imports.remove("grok");
    expect(existsSync(path.join(dir, "notes"))).toBe(true);
  });
  it("drops an import the user rewrote in Pi and lists the remaining credential as a Pi login", async () => {
    const { home, authPath, imports } = setup();
    await imports.add("codex", credential);
    expect(await imports.list()).toHaveLength(1);
    expect((await imports.listOthers?.())?.some((l) => l.provider === "codex")).toBe(false);
    // The user edits auth.json by hand, dropping codexhost's ownership marker.
    const auth = JSON.parse(readFileSync(authPath, "utf8"));
    delete auth.codex.codexhostImportId;
    writeFileSync(authPath, JSON.stringify(auth));
    expect(await imports.list()).toEqual([]);
    expect(await imports.listOthers?.()).toEqual([
      { provider: "codex", type: "oauth" },
      { provider: "openai-codex", type: "api_key" },
    ]);
    // Deleting the credential outright leaves nothing to show anywhere.
    writeFileSync(authPath, JSON.stringify({}));
    expect(await imports.list()).toEqual([]);
    expect(await imports.listOthers?.()).toEqual([]);
    expect(existsSync(path.join(home, "extensions/codexhost-account-codex"))).toBe(true);
  });
  it("skips an import whose metadata is unreadable instead of failing the whole list", async () => {
    const { home, imports } = setup();
    await imports.add("codex", credential);
    writeFileSync(path.join(home, "extensions/codexhost-account-codex/import.json"), "not json");
    expect(await imports.list()).toEqual([]);
  });
  it("lists only the other logins, as Provider and type without any value", async () => {
    const { authPath, imports } = setup();
    expect(await imports.listOthers?.()).toEqual([{ provider: "openai-codex", type: "api_key" }]);
    await imports.add("codex", credential);
    const auth = JSON.parse(readFileSync(authPath, "utf8"));
    writeFileSync(
      authPath,
      JSON.stringify({
        ...auth,
        anthropic: { type: "oauth", access: "a-secret", refresh: "r-secret", expires: 1 },
        weird: "not-an-object",
      }),
    );
    const others = await imports.listOthers?.();
    expect(others).toEqual([
      { provider: "anthropic", type: "oauth" },
      { provider: "openai-codex", type: "api_key" },
      { provider: "weird", type: "unknown" },
    ]);
    expect(JSON.stringify(others)).not.toContain("secret");
    expect(JSON.stringify(others)).not.toContain("existing");
    expect(others?.some((entry) => entry.provider === "codex")).toBe(false);
  });
  it("names the OAuth vendor from the token issuer, whatever the Pi entry is called", async () => {
    const { authPath, imports } = setup();
    const token = (claims: object) =>
      `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig-secret`;
    const oauth = (claims: object) => ({
      type: "oauth",
      access: token(claims),
      refresh: "r-secret",
      expires: 1,
    });
    writeFileSync(
      authPath,
      JSON.stringify({
        "my-codex": oauth({
          iss: "https://auth.openai.com",
          client_id: "app_EMoamEEZ73f0CkXaXp7hrann",
          "https://api.openai.com/profile": { email: "me@example.com" },
        }),
        "my-grok": oauth({
          iss: "https://auth.x.ai",
          client_id: "b1a00492-073a-47ea-816f-4c329264a828",
        }),
        // Same issuer, a different app: not a credential kind codexhost claims to recognize.
        other: oauth({ iss: "https://auth.openai.com", client_id: "app_other" }),
      }),
    );
    expect(await imports.listOthers?.()).toEqual([
      { provider: "my-codex", type: "oauth", label: "me@example.com", vendor: "openai-codex" },
      { provider: "my-grok", type: "oauth", vendor: "xai" },
      { provider: "other", type: "oauth" },
    ]);
  });
  it("derives an account label from a token email locally without returning the token", async () => {
    const { authPath, imports } = setup();
    const token = (claims: object) =>
      `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig-secret`;
    writeFileSync(
      authPath,
      JSON.stringify({
        codex1: {
          type: "oauth",
          access: token({ "https://api.openai.com/profile": { email: "same@example.com" } }),
          refresh: "r-secret",
          expires: 1,
        },
        plain: { type: "oauth", access: "not-a-jwt", refresh: "r", expires: 1 },
        key: { type: "api_key", key: "k-secret" },
      }),
    );
    const others = await imports.listOthers?.();
    expect(others).toEqual([
      { provider: "codex1", type: "oauth", label: "same@example.com" },
      { provider: "key", type: "api_key" },
      { provider: "plain", type: "oauth" },
    ]);
    expect(JSON.stringify(others)).not.toContain("secret");
  });
  it("also lists custom Providers whose key lives in models.json, merged by Provider name", async () => {
    const { home, authPath, imports } = setup();
    writeFileSync(authPath, JSON.stringify({ shared: { type: "api_key", key: "k-secret" } }));
    writeFileSync(
      path.join(home, "models.json"),
      JSON.stringify({
        providers: {
          "keyed-hub": { name: "Keyed Hub", baseUrl: "https://x", apiKey: "m-secret" },
          shared: { name: "shared", baseUrl: "https://y" },
          "no-key": { name: "No Key", baseUrl: "https://z" },
        },
      }),
    );
    const others = await imports.listOthers?.();
    expect(others).toEqual([
      { provider: "keyed-hub", type: "api_key", label: "Keyed Hub" },
      { provider: "shared", type: "api_key" },
    ]);
    expect(JSON.stringify(others)).not.toContain("secret");
  });
  it("removal touches only its own entry, leaving models.json and other logins intact", async () => {
    const { home, authPath, imports } = setup();
    const models = JSON.stringify({
      providers: { "linuxdo-hub": { name: "Hub", baseUrl: "https://x", apiKey: "m-secret" } },
    });
    const modelsPath = path.join(home, "models.json");
    writeFileSync(modelsPath, models);
    writeFileSync(
      authPath,
      JSON.stringify({
        "openai-codex": { type: "api_key", key: "existing" },
        deepseek: { type: "api_key", key: "keep-me" },
      }),
    );
    await imports.add("codex", credential);
    expect(Object.keys(JSON.parse(readFileSync(authPath, "utf8")))).toContain("codex");
    await imports.remove("codex");
    expect(JSON.parse(readFileSync(authPath, "utf8"))).toEqual({
      "openai-codex": { type: "api_key", key: "existing" },
      deepseek: { type: "api_key", key: "keep-me" },
    });
    expect(readFileSync(modelsPath, "utf8")).toBe(models);
    expect(existsSync(path.join(home, "extensions/codexhost-account-codex"))).toBe(false);
  });
  it("is not an import target when Pi has no configuration directory", async () => {
    const { home, imports } = setup();
    rmSync(home, { recursive: true, force: true });
    // The host drops a target whose listing throws, so the whole Pi surface disappears.
    await expect(imports.list()).rejects.toThrow();
  });
  it("returns no other logins when Pi has no auth store or models file", async () => {
    const { authPath, imports } = setup();
    rmSync(authPath);
    expect(await imports.listOthers?.()).toEqual([]);
  });
});
