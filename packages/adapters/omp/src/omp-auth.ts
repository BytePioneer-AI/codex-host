import { spawn, type ChildProcess } from "node:child_process";
import os from "node:os";

import { sanitizeDiagnosticTail, type HarnessAuthCapability } from "@codexhost/harness-adapter";
import { commandInvocation } from "@codexhost/harness-discovery";
import {
  harnessAuthStatusSchema,
  harnessIdSchema,
  type HarnessAuthAccount,
  type HarnessAuthMethod,
  type HarnessAuthParams,
  type HarnessAuthStatus,
} from "@codexhost/shared-contracts";

import { resolveOmpExecutable, withNodeRuntimeOnPath } from "./command.js";

const OMP_HARNESS_ID = harnessIdSchema.parse("omp");
const ANSI_ESCAPE = /\u001b\[[0-9;?]*[a-zA-Z]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/gu;
const PROVIDER_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u;
const COMMAND_TIMEOUT_MS = 10_000;
const KILL_GRACE_MS = 1_500;
const MAX_ACCOUNTS = 64;
const MAX_ID_LENGTH = 256;
const MAX_LABEL_LENGTH = 320;
const MAX_PROVIDER_LENGTH = 128;

const WELL_KNOWN_ENV_PROVIDERS: ReadonlyArray<{ envVar: string; provider: string; label: string }> =
  [
    { envVar: "ANTHROPIC_API_KEY", provider: "anthropic", label: "Anthropic (env)" },
    { envVar: "OPENAI_API_KEY", provider: "openai", label: "OpenAI (env)" },
    { envVar: "DEEPSEEK_API_KEY", provider: "deepseek", label: "DeepSeek (env)" },
    { envVar: "OPENROUTER_API_KEY", provider: "openrouter", label: "OpenRouter (env)" },
    { envVar: "GEMINI_API_KEY", provider: "google", label: "Google Gemini (env)" },
    { envVar: "XAI_API_KEY", provider: "xai", label: "xAI (env)" },
    { envVar: "GROQ_API_KEY", provider: "groq", label: "Groq (env)" },
    { envVar: "MISTRAL_API_KEY", provider: "mistral", label: "Mistral (env)" },
  ];

export const OMP_AUTH_METHODS: readonly HarnessAuthMethod[] = [
  {
    id: "omp-api-key",
    label: "Import Provider API Key",
    description:
      "Import a Provider API key into Oh My Pi via `omp auth import -` over stdin without touching agent.db directly.",
    primitive: "secret-form",
    supportsAddSlot: true,
    remoteSupported: true,
    fields: [
      {
        id: "provider",
        label: "Provider",
        type: "select",
        required: true,
        defaultValue: "anthropic",
        options: [
          { value: "anthropic", label: "Anthropic" },
          { value: "openai", label: "OpenAI" },
          { value: "deepseek", label: "DeepSeek" },
          { value: "openrouter", label: "OpenRouter" },
          { value: "google", label: "Google Gemini" },
          { value: "xai", label: "xAI" },
          { value: "custom", label: "Custom Provider" },
        ],
      },
      {
        id: "customProvider",
        label: "Custom Provider ID (when Custom is selected)",
        type: "text",
        placeholder: "groq",
        required: false,
      },
      {
        id: "apiKey",
        label: "API Key",
        type: "secret",
        placeholder: "sk-...",
        required: true,
      },
    ],
  },
];

export interface OmpAuthCommandInput {
  command: string;
  args: string[];
  environment: NodeJS.ProcessEnv;
  stdin?: string;
  timeoutMs?: number;
  killGraceMs?: number;
  signal?: AbortSignal;
}

export interface OmpAuthCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface OmpAuthDependencies {
  resolveCommand?: (environment: NodeJS.ProcessEnv) => string;
  runCommand?: (input: OmpAuthCommandInput) => Promise<OmpAuthCommandResult>;
}

export interface OmpAuthOptions {
  command?: string | undefined;
  environment: NodeJS.ProcessEnv;
  onAuthChanged: () => void;
  dependencies?: OmpAuthDependencies | undefined;
}

function killChildWithEscalation(
  child: ChildProcess,
  isExited: () => boolean,
  killGraceMs: number,
): ReturnType<typeof setTimeout> {
  try {
    child.kill("SIGTERM");
  } catch {
    // Ignore already exited.
  }
  const killTimer = setTimeout(() => {
    if (!isExited()) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore already exited.
      }
    }
  }, killGraceMs);
  killTimer.unref?.();
  return killTimer;
}

export function defaultRunCommand(
  input: OmpAuthCommandInput,
  activeChildren?: Set<ChildProcess>,
): Promise<OmpAuthCommandResult> {
  return new Promise((resolve, reject) => {
    if (input.signal?.aborted) {
      reject(new Error("Oh My Pi auth capability is disposed"));
      return;
    }
    const env = withNodeRuntimeOnPath({
      ...input.environment,
      OMP_SKIP_VERSION_CHECK: "1",
      OMP_TELEMETRY: "0",
    });
    const invocation = commandInvocation(input.command, input.args, env);
    const child = spawn(invocation.command, invocation.arguments, {
      cwd: env.HOME ?? env.USERPROFILE ?? os.homedir(),
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      windowsVerbatimArguments: invocation.windowsVerbatimArguments,
    });
    activeChildren?.add(child);

    let stdout = "";
    let stderr = "";
    let settled = false;
    let exited = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const killGraceMs = input.killGraceMs ?? KILL_GRACE_MS;

    const cleanup = () => {
      clearTimeout(timer);
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
      input.signal?.removeEventListener("abort", onAbort);
      activeChildren?.delete(child);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!exited) {
        killTimer = killChildWithEscalation(child, () => exited, killGraceMs);
      }
      reject(new Error("Oh My Pi auth capability is disposed"));
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (!exited) {
        killTimer = killChildWithEscalation(child, () => exited, killGraceMs);
      }
      reject(new Error("Oh My Pi auth command timed out"));
    }, input.timeoutMs ?? COMMAND_TIMEOUT_MS);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += chunk.toString();
    });

    child.on("error", (error) => {
      exited = true;
      cleanup();
      if (settled) return;
      settled = true;
      reject(error);
    });

    child.on("close", (code) => {
      exited = true;
      cleanup();
      if (settled) return;
      settled = true;
      resolve({
        exitCode: code ?? 1,
        stdout,
        stderr,
      });
    });

    child.stdin?.on("error", () => undefined);
    if (input.stdin !== undefined) {
      child.stdin?.end(input.stdin);
    } else {
      child.stdin?.end();
    }
  });
}

function resolveProviderId(options?: Record<string, string>): string {
  const selected = (options?.provider ?? "").trim();
  const custom = (options?.customProvider ?? "").trim();
  const provider = selected === "custom" ? custom : selected || custom;
  if (!provider) {
    throw new Error("A Provider ID is required");
  }
  if (!PROVIDER_PATTERN.test(provider)) {
    throw new Error("Provider ID may contain only letters, digits, dots, underscores, and hyphens");
  }
  return provider.toLowerCase();
}

/**
 * Extracts only non-secret overview metadata from `omp auth export` JSON.
 * Secret fields (`key`, `access`, `refresh`, `token`, etc.) are never retained or returned.
 */
export function parseSanitizedOmpExport(rawJson: string): HarnessAuthAccount[] {
  const trimmed = rawJson.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const credentials = (parsed as Record<string, unknown>).credentials;
  if (!Array.isArray(credentials)) return [];

  const counts = new Map<string, number>();
  const accounts: HarnessAuthAccount[] = [];
  for (const entry of credentials) {
    if (accounts.length >= MAX_ACCOUNTS) break;
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const rawProvider = typeof record.provider === "string" ? record.provider.trim() : "";
    if (!rawProvider) continue;
    const provider = rawProvider.slice(0, MAX_PROVIDER_LENGTH);

    const cred =
      record.credential &&
      typeof record.credential === "object" &&
      !Array.isArray(record.credential)
        ? (record.credential as Record<string, unknown>)
        : undefined;
    const rawType = typeof cred?.type === "string" ? cred.type.trim().toLowerCase() : "";
    const authKind =
      rawType === "oauth" ? "oauth" : rawType === "api_key" ? "api-key" : "credential";
    const email =
      typeof cred?.email === "string" && cred.email.trim().includes("@")
        ? cred.email.trim().slice(0, MAX_LABEL_LENGTH)
        : undefined;

    const occurrence = (counts.get(provider) ?? 0) + 1;
    counts.set(provider, occurrence);
    const id = (occurrence === 1 ? `omp:${provider}` : `omp:${provider}:${occurrence}`).slice(
      0,
      MAX_ID_LENGTH,
    );
    const label = (
      email ? `${provider} (${email})` : occurrence === 1 ? provider : `${provider} #${occurrence}`
    ).slice(0, MAX_LABEL_LENGTH);

    accounts.push({
      id,
      label,
      ...(email ? { email } : {}),
      provider,
      authKind,
      active: true,
      switchable: false,
      removable: false,
    });
  }
  return accounts;
}

function sanitizeOmpAuthError(raw: string, fallback: string, secretToRedact?: string): string {
  let cleaned = sanitizeDiagnosticTail(raw.replace(ANSI_ESCAPE, ""));
  if (secretToRedact) {
    cleaned = cleaned.replaceAll(secretToRedact, "[redacted]");
  }
  const line = cleaned
    .split(/\r?\n/u)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .at(-1);
  return (line ?? fallback).slice(0, 512);
}

export class OmpAuthController implements HarnessAuthCapability {
  readonly #command: string | undefined;
  readonly #environment: NodeJS.ProcessEnv;
  readonly #onAuthChanged: () => void;
  readonly #resolveCommand: NonNullable<OmpAuthDependencies["resolveCommand"]>;
  readonly #runCommand: NonNullable<OmpAuthDependencies["runCommand"]>;
  readonly #activeChildren = new Set<ChildProcess>();
  readonly #disposeController = new AbortController();
  #disposed = false;

  constructor(options: OmpAuthOptions) {
    this.#command = options.command;
    this.#environment = { ...options.environment };
    this.#onAuthChanged = options.onAuthChanged;
    this.#resolveCommand =
      options.dependencies?.resolveCommand ??
      ((env) =>
        resolveOmpExecutable({
          ...(this.#command ? { command: this.#command } : {}),
          environment: env,
        }));
    this.#runCommand =
      options.dependencies?.runCommand ??
      ((input) => defaultRunCommand(input, this.#activeChildren));
  }

  async handle(params: HarnessAuthParams): Promise<HarnessAuthStatus> {
    if (this.#disposed) {
      throw new Error("Oh My Pi auth capability is disposed");
    }
    switch (params.action) {
      case "status":
        return this.#buildStatus();
      case "loginStart":
        return this.#handleLoginStart(params);
      case "loginStatus":
        return this.#buildStatus();
      case "loginSubmit":
        throw new Error(
          "Oh My Pi API key import completes immediately and does not accept callbacks",
        );
      case "loginCancel":
        return this.#buildStatus();
      case "switchAccount":
        throw new Error(
          "Oh My Pi supports concurrent Provider credentials and does not require switching a global active Account",
        );
      case "logout":
        throw new Error(
          "Oh My Pi manages credentials inside its encrypted store; run `omp` and use `/logout` to remove a stored Provider login",
        );
    }
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#disposeController.abort();
    for (const child of [...this.#activeChildren]) {
      killChildWithEscalation(
        child,
        () => child.exitCode !== null || child.signalCode !== null,
        KILL_GRACE_MS,
      );
    }
    this.#activeChildren.clear();
  }

  async #buildStatus(): Promise<HarnessAuthStatus> {
    const accounts: HarnessAuthAccount[] = [];
    const seenProviders = new Set<string>();
    let commandError: string | undefined;

    try {
      const executable = this.#resolveCommand(this.#environment);
      const result = await this.#runCommand({
        command: executable,
        args: ["auth", "export"],
        environment: this.#environment,
        timeoutMs: 5_000,
        signal: this.#disposeController.signal,
      });
      if (result.exitCode === 0) {
        const exported = parseSanitizedOmpExport(result.stdout);
        for (const account of exported) {
          if (accounts.length >= MAX_ACCOUNTS) break;
          accounts.push(account);
          if (account.provider) seenProviders.add(account.provider.toLowerCase());
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        commandError = "Oh My Pi CLI (omp) is not installed on this Host";
      }
    }

    // Supplement with boolean-only environment variable detection (never read or expose values).
    for (const entry of WELL_KNOWN_ENV_PROVIDERS) {
      if (accounts.length >= MAX_ACCOUNTS) break;
      if (this.#environment[entry.envVar]?.trim() && !seenProviders.has(entry.provider)) {
        seenProviders.add(entry.provider);
        accounts.push({
          id: `omp:env:${entry.provider}`,
          label: entry.label,
          provider: entry.provider,
          authKind: "env-api-key",
          active: true,
          switchable: false,
          removable: false,
        });
      }
    }

    const firstActive = accounts[0];
    return harnessAuthStatusSchema.parse({
      harnessId: OMP_HARNESS_ID,
      mode: "coexistence",
      authenticated: accounts.length > 0,
      ...(firstActive ? { activeAccountId: firstActive.id } : {}),
      accounts,
      methods: [...OMP_AUTH_METHODS],
      ...(commandError && accounts.length === 0 ? { error: commandError } : {}),
    });
  }

  async #handleLoginStart(
    params: Extract<HarnessAuthParams, { action: "loginStart" }>,
  ): Promise<HarnessAuthStatus> {
    if (params.methodId !== "omp-api-key") {
      throw new Error(`Unsupported Oh My Pi login method: ${params.methodId}`);
    }
    const provider = resolveProviderId(params.options);
    const apiKey = (params.secrets?.apiKey ?? "").trim();
    if (!apiKey) {
      throw new Error("An API Key is required");
    }

    const executable = this.#resolveCommand(this.#environment);
    const payload = `${JSON.stringify({
      version: 1,
      credentials: [
        {
          provider,
          credential: {
            type: "api_key",
            key: apiKey,
          },
        },
      ],
    })}\n`;

    const result = await this.#runCommand({
      command: executable,
      args: ["auth", "import", "-"],
      environment: this.#environment,
      stdin: payload,
      timeoutMs: COMMAND_TIMEOUT_MS,
      signal: this.#disposeController.signal,
    });

    if (result.exitCode !== 0) {
      throw new Error(
        sanitizeOmpAuthError(
          result.stderr || result.stdout,
          `Oh My Pi failed to import API key for ${provider}`,
          apiKey,
        ),
      );
    }

    this.#onAuthChanged();
    return this.#buildStatus();
  }
}
