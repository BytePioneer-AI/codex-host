import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CommandCodeAdapter, COMMAND_CODE_API_KEY_METHOD_ID } from "../src/index.js";
import { fixtureCli, type FixtureCli } from "./helpers.js";

let cli: FixtureCli;
const adapters: CommandCodeAdapter[] = [];

beforeEach(async () => {
  cli = await fixtureCli();
});

afterEach(async () => {
  await Promise.allSettled(adapters.splice(0).map((adapter) => adapter.close()));
  await cli.remove();
});

function createAdapter(environment?: NodeJS.ProcessEnv): CommandCodeAdapter {
  const adapter = new CommandCodeAdapter({
    environment: environment ?? cli.environment(),
    authSlotsDir: path.join(cli.root, "auth-slots"),
  });
  adapters.push(adapter);
  return adapter;
}

describe("Command Code auth capability", () => {
  it("manages API key Account slots, injects COMMAND_CODE_API_KEY and switches slots", async () => {
    const adapter = createAdapter();
    const initial = await adapter.auth.handle({
      harnessId: "command-code",
      action: "status",
    });
    expect(initial).toMatchObject({
      harnessId: "command-code",
      mode: "single-slot",
      authenticated: false,
      accounts: [],
      methods: [
        {
          id: COMMAND_CODE_API_KEY_METHOD_ID,
          primitive: "secret-form",
          supportsAddSlot: true,
          remoteSupported: true,
        },
      ],
    });

    const started = await adapter.auth.handle({
      harnessId: "command-code",
      action: "loginStart",
      methodId: COMMAND_CODE_API_KEY_METHOD_ID,
      secrets: { apiKey: "fixture-key-one" },
      options: { label: "Work" },
    });
    expect(started).toMatchObject({
      authenticated: true,
      accounts: [
        {
          label: "Work",
          provider: "Command Code",
          authKind: "api-key",
          active: true,
          removable: true,
          switchable: false,
        },
      ],
    });
    const firstSlot = started.activeAccountId!;
    expect(firstSlot).toMatch(/^slot-/u);

    const base = cli.environment();
    await expect(adapter.auth.resolveEnvironment(base)).resolves.toMatchObject({
      COMMAND_CODE_API_KEY: "fixture-key-one",
    });
    await expect(
      adapter.auth.resolveEnvironment(base, { COMMAND_CODE_API_KEY: "override-key" }),
    ).resolves.toMatchObject({
      COMMAND_CODE_API_KEY: "override-key",
    });
    const lowerOverride = await adapter.auth.resolveEnvironment(base, {
      command_code_api_key: "lower-override",
    });
    expect(lowerOverride.COMMAND_CODE_API_KEY).toBe("lower-override");
    expect(
      Object.keys(lowerOverride).filter((key) => key.toLowerCase() === "command_code_api_key"),
    ).toEqual(["COMMAND_CODE_API_KEY"]);

    await expect(
      adapter.inspect({ cwd: cli.project, purpose: "availability" }),
    ).resolves.toMatchObject({ status: "ready" });
    const invocations = await cli.invocations();
    expect(invocations.some(({ hasApiKey }) => hasApiKey)).toBe(true);
    const log = await readFile(path.join(cli.root, "invocations.jsonl"), "utf8");
    expect(log).not.toContain("fixture-key-one");

    const explicit = await adapter.open({
      kind: "create",
      cwd: cli.project,
      environment: { COMMAND_CODE_API_KEY: "fixture-explicit-key" },
    });
    if (!explicit.ok) throw new Error(explicit.error.message);
    await explicit.value.close();
    const acpInvocations = (await cli.invocations()).filter(({ argv }) => argv[0] === "acp");
    expect(acpInvocations.at(-1)?.apiKeyHash).toBe(
      createHash("sha256").update("fixture-explicit-key").digest("hex").slice(0, 16),
    );

    await expect(
      adapter.auth.preflightMutation!({
        harnessId: "command-code",
        action: "loginStart",
        methodId: COMMAND_CODE_API_KEY_METHOD_ID,
        secrets: { apiKey: "   " },
      }),
    ).rejects.toThrow(/required/u);
    await expect(
      adapter.auth.preflightMutation!({
        harnessId: "command-code",
        action: "loginStart",
        methodId: COMMAND_CODE_API_KEY_METHOD_ID,
        secrets: { apiKey: "fixture-preflight-key" },
      }),
    ).resolves.toBeUndefined();

    const second = await adapter.auth.handle({
      harnessId: "command-code",
      action: "loginStart",
      methodId: COMMAND_CODE_API_KEY_METHOD_ID,
      secrets: { apiKey: "fixture-key-two" },
      options: { label: "Personal" },
      addAsNewSlot: true,
    });
    expect(second.accounts).toHaveLength(2);
    const secondSlot = second.activeAccountId!;
    expect(secondSlot).not.toBe(firstSlot);
    expect(second.accounts.find((account) => account.id === firstSlot)).toMatchObject({
      active: false,
      switchable: true,
    });
    expect(second.accounts.find((account) => account.id === secondSlot)).toMatchObject({
      label: "Personal",
      active: true,
    });

    const switched = await adapter.auth.handle({
      harnessId: "command-code",
      action: "switchAccount",
      accountId: firstSlot,
    });
    expect(switched.activeAccountId).toBe(firstSlot);
    await expect(adapter.auth.resolveEnvironment(base)).resolves.toMatchObject({
      COMMAND_CODE_API_KEY: "fixture-key-one",
    });

    const loggedOut = await adapter.auth.handle({
      harnessId: "command-code",
      action: "logout",
      accountId: firstSlot,
    });
    expect(loggedOut).toMatchObject({ authenticated: false, accounts: [{ label: "Personal" }] });
    const reactivated = await adapter.auth.handle({
      harnessId: "command-code",
      action: "switchAccount",
      accountId: secondSlot,
    });
    expect(reactivated).toMatchObject({
      authenticated: true,
      activeAccountId: secondSlot,
    });

    await expect(
      adapter.auth.handle({
        harnessId: "command-code",
        action: "loginStart",
        methodId: "unknown-method",
        secrets: { apiKey: "fixture-key-three" },
      }),
    ).rejects.toThrow(/Unsupported Command Code auth method/u);
    const controlError = await adapter.auth
      .handle({
        harnessId: "command-code",
        action: "loginStart",
        methodId: COMMAND_CODE_API_KEY_METHOD_ID,
        secrets: { apiKey: "line\nbreak-fixture-secret" },
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(controlError).toBeInstanceOf(Error);
    expect((controlError as Error).message).not.toContain("line\nbreak-fixture-secret");
    expect((controlError as Error).message).not.toContain("\n");
    await expect(
      adapter.auth.handle({
        harnessId: "command-code",
        action: "loginSubmit",
        loginId: "fixture",
        input: "code",
      }),
    ).rejects.toThrow(/does not accept callback submissions/u);
  }, 30_000);

  it("reports native CLI and environment credentials and switches back to them", async () => {
    await cli.writeAuthFile("Native Alice");
    const adapter = createAdapter();
    const nativeStatus = await adapter.auth.handle({
      harnessId: "command-code",
      action: "status",
    });
    expect(nativeStatus).toMatchObject({
      authenticated: true,
      activeAccountId: "native",
      accounts: [
        {
          id: "native",
          label: "Native Alice · Command Code",
          provider: "Command Code",
          authKind: "native-file",
          active: true,
          removable: false,
          switchable: false,
        },
      ],
    });

    const started = await adapter.auth.handle({
      harnessId: "command-code",
      action: "loginStart",
      methodId: COMMAND_CODE_API_KEY_METHOD_ID,
      secrets: { apiKey: "fixture-slot-key" },
      options: { label: "Slot" },
    });
    const slot = started.activeAccountId!;
    expect(started.accounts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "native",
          active: false,
          removable: false,
          switchable: true,
        }),
        expect.objectContaining({ id: slot, active: true, removable: true }),
      ]),
    );
    const backToNative = await adapter.auth.handle({
      harnessId: "command-code",
      action: "switchAccount",
      accountId: "native",
    });
    expect(backToNative).toMatchObject({ activeAccountId: "native", authenticated: true });
    const nativeEnvironment = await adapter.auth.resolveEnvironment(cli.environment());
    expect(nativeEnvironment.COMMAND_CODE_API_KEY).toBeFalsy();
    await expect(
      adapter.auth.handle({
        harnessId: "command-code",
        action: "switchAccount",
        accountId: slot,
      }),
    ).resolves.toMatchObject({ activeAccountId: slot });
    const afterSwitch = await adapter.auth.handle({
      harnessId: "command-code",
      action: "logout",
    });
    expect(afterSwitch).toMatchObject({ activeAccountId: "native", authenticated: true });
    await expect(
      adapter.auth.handle({
        harnessId: "command-code",
        action: "logout",
        accountId: "native",
      }),
    ).rejects.toThrow(/managed by the CLI/u);

    const envAdapter = createAdapter({
      ...cli.environment(),
      COMMAND_CODE_API_KEY: "native-env-key",
    });
    const envStatus = await envAdapter.auth.handle({
      harnessId: "command-code",
      action: "status",
    });
    expect(envStatus).toMatchObject({
      authenticated: true,
      activeAccountId: "env",
      accounts: [
        {
          id: "env",
          label: "Command Code API Key (Environment)",
          authKind: "env",
          active: true,
          removable: false,
        },
      ],
    });
  }, 30_000);
});
