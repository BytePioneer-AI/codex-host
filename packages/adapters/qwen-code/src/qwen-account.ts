import { createHash } from "node:crypto";
import { constants, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { AccountCreditsSnapshot } from "@codexhost/shared-contracts";
import { z } from "zod";

import { resolveQwenDirectory } from "./qwen-history.js";

// Qwen Code's SubscriptionSession uses the global settings directory, even
// when transcripts and other runtime files live under QWEN_RUNTIME_DIR.
const settingsSchema = z.object({
  security: z.object({
    auth: z.object({
      selectedType: z.literal("qwen-subscription"),
      enforcedType: z.literal("qwen-subscription").optional(),
    }),
  }),
});
const sessionSchema = z.object({
  baseUrl: z.literal("https://auth.qwen.ai"),
  clientId: z.literal("qwen-code-cli"),
  revision: z.string().min(1),
  tokens: z.object({
    token_type: z.literal("Bearer"),
    access_token: z.string().min(1),
    expiresAt: z.number(),
  }),
});
const profileSchema = z.object({
  sub: z.string().trim().min(1).optional(),
  email: z.email().max(320).optional().catch(undefined),
  member_type: z.string().optional(),
});
const usageSchema = z.object({
  status: z.enum(["ACTIVE", "PENDING"]).optional(),
  remainingPercent: z.number().int().min(0).max(100).optional(),
  lowCredits: z.object({ zeroCredits: z.boolean().optional() }).optional(),
  resetAt: z.number().int().nonnegative().max(8_640_000_000_000_000).optional(),
  memberType: z.string().optional(),
});

async function readSession(home: string) {
  try {
    const settings = JSON.parse(await readFile(path.join(home, "settings.json"), "utf8"));
    if (!settingsSchema.safeParse(settings).success) return null;
    const data = await readFile(path.join(home, "subscription_credentials.json"), {
      encoding: "utf8",
      flag: constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    });
    const session = sessionSchema.parse(JSON.parse(data));
    // Only Qwen Code may refresh or replace the user's native credentials.
    return session.tokens.expiresAt > Date.now() ? session : null;
  } catch {
    return null;
  }
}

async function getJson(url: string, accessToken: string, signal: AbortSignal): Promise<unknown> {
  try {
    const response = await fetch(url, {
      headers: { Accept: "application/json", Authorization: `Bearer ${accessToken}` },
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
    });
    return response.ok ? await response.json() : null;
  } catch {
    return null;
  }
}

function subscriptionPlan(memberType: string | undefined) {
  switch (memberType?.toLowerCase()) {
    case "lite":
      return "Qwen Go";
    case "plus":
      return "Qwen Plus";
    case "pro":
      return "Qwen Pro";
    default:
      return undefined;
  }
}

async function readProfile(token: string, signal: AbortSignal) {
  const result = await getJson("https://auth.qwen.ai/api/oauth/userinfo", token, signal);
  const profile = profileSchema.safeParse(result).data;
  if (!profile) return null;
  const identity = profile.sub ?? profile.email?.toLowerCase();
  // Keep the raw OAuth subject out of both local auth status and device telemetry.
  const suffix = identity
    ? createHash("sha256").update("qwen-code\0").update(identity).digest("hex").slice(0, 16)
    : undefined;
  return {
    id: suffix ? `native-${suffix}` : "native",
    email: profile.email,
    label: !profile.email && suffix ? `Qwen ${suffix}` : undefined,
    memberType: profile.member_type,
  };
}

function weeklyCredits(
  usage: z.infer<typeof usageSchema> | undefined,
): AccountCreditsSnapshot | undefined {
  const remaining = usage?.lowCredits?.zeroCredits ? 0 : usage?.remainingPercent;
  if (remaining === undefined) return undefined;
  return {
    periodType: "weekly",
    usedPercent: 100 - remaining,
    // The native UI describes a pending reset as an estimate. /usage uses milliseconds.
    ...(usage?.resetAt && usage.status !== "PENDING"
      ? { resetsAt: new Date(usage.resetAt).toISOString() }
      : {}),
  };
}

function fileVersion(file: string) {
  const stat = statSync(file, { bigint: true, throwIfNoEntry: false });
  return stat ? `${stat.ino}:${stat.mtimeNs}:${stat.size}` : "-";
}

export function createQwenSubscriptionReader(environment: NodeJS.ProcessEnv | undefined) {
  const configured = environment?.QWEN_HOME ?? process.env.QWEN_HOME;
  const home = configured
    ? resolveQwenDirectory(configured, process.cwd())
    : path.join(os.homedir(), ".qwen");
  // Auth status and quota inspection run concurrently when opening Accounts.
  // Share only the public profile for the same login, never the quota or token.
  let cached:
    { revision: string; until: number; profile: ReturnType<typeof readProfile> } | undefined;

  let controller = new AbortController();
  let generation = 0;
  const read = async (includeUsage: boolean) => {
    const { signal } = controller;
    const session = await readSession(home);
    if (signal.aborted) return null;
    if (!session) {
      cached = undefined;
      return null;
    }
    const { revision, tokens } = session;
    if (cached?.revision !== revision || Date.now() >= cached.until) {
      cached = {
        revision,
        until: Date.now() + 15_000,
        profile: readProfile(tokens.access_token, signal),
      };
    }
    const current = cached;
    const [profile, usageData] = await Promise.all([
      current.profile,
      includeUsage
        ? getJson("https://api.qwen.ai/api/v1/usage", tokens.access_token, signal)
        : null,
    ]);
    if (!profile && current === cached) cached = undefined;
    // A sign-out or provider change during either request invalidates both replies.
    if ((await readSession(home))?.revision !== revision || signal.aborted) return null;
    const usage = usageSchema.safeParse(usageData).data;
    const plan = subscriptionPlan(usage?.memberType ?? profile?.memberType);
    const credits = weeklyCredits(usage);
    if (!profile?.email && !profile?.label && !plan && !credits) return null;
    return {
      id: profile?.id ?? "native",
      identity: {
        ...(profile?.email ? { email: profile.email } : {}),
        ...(profile?.label ? { label: profile.label } : {}),
        ...(plan ? { plan } : {}),
      },
      credits,
    };
  };

  return {
    read,
    version() {
      // The Host checks this even while its last result is still fresh.
      const settings = fileVersion(path.join(home, "settings.json"));
      const login = fileVersion(path.join(home, "subscription_credentials.json"));
      return `${generation}:${settings}:${login}`;
    },
    invalidate() {
      generation++;
      cached = undefined;
      controller.abort();
      controller = new AbortController();
    },
    dispose() {
      cached = undefined;
      controller.abort();
    },
  };
}
