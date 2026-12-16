import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { HarnessCredentialTransfer } from "@codexhost/harness-adapter";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validates a parsed Codex `auth.json` object for ChatGPT file-backed OAuth credentials. */
export function parseCodexCredentialPayload(auth: unknown): HarnessCredentialTransfer | undefined {
  if (!isRecord(auth)) return undefined;
  if (auth.OPENAI_API_KEY || (auth.auth_mode && auth.auth_mode !== "chatgpt")) return undefined;
  const t = isRecord(auth.tokens) ? auth.tokens : null;
  if (
    !t ||
    ![t.access_token, t.refresh_token, t.account_id].every(
      (v): v is string => typeof v === "string" && v.length > 0,
    )
  ) {
    return undefined;
  }
  const accessToken = t.access_token as string;
  const refreshToken = t.refresh_token as string;
  const accountId = t.account_id as string;
  const accessParts = accessToken.split(".");
  if (accessParts.length < 2 || !accessParts[1]) return undefined;
  let claims: Record<string, unknown>;
  try {
    const decoded: unknown = JSON.parse(Buffer.from(accessParts[1], "base64url").toString("utf8"));
    if (!isRecord(decoded)) return undefined;
    claims = decoded;
  } catch {
    return undefined;
  }
  const exp = typeof claims.exp === "number" ? claims.exp : Number.NaN;
  if (claims.client_id !== "app_EMoamEEZ73f0CkXaXp7hrann" || !Number.isFinite(exp * 1000)) {
    return undefined;
  }
  const authClaims = isRecord(claims["https://api.openai.com/auth"])
    ? claims["https://api.openai.com/auth"]
    : null;
  const account = authClaims?.chatgpt_account_id;
  if (account !== accountId) return undefined;
  let email: unknown;
  try {
    if (typeof t.id_token === "string") {
      const idParts = t.id_token.split(".");
      if (idParts.length >= 2 && idParts[1]) {
        const decodedId: unknown = JSON.parse(
          Buffer.from(idParts[1], "base64url").toString("utf8"),
        );
        if (isRecord(decodedId)) email = decodedId.email;
      }
    }
  } catch {
    /* Optional label only. */
  }
  const sub = typeof claims.sub === "string" ? claims.sub : "";
  const identity = `${accountId}:${sub}`;
  return {
    source: {
      id: `codex:${createHash("sha256").update(identity).digest("hex")}`,
      harnessId: "codex",
      provider: "openai-codex",
      label: typeof email === "string" && email ? email : "Codex",
    },
    oauth: {
      access: accessToken,
      refresh: refreshToken,
      expires: exp * 1000,
      accountId,
    },
  };
}

/** Read-only native Codex source. Keychain/API-key configurations are not exported. */
export async function readCodexCredential(
  environment: NodeJS.ProcessEnv,
): Promise<HarnessCredentialTransfer[]> {
  try {
    const credential = await readCodexCredentialFile(environment);
    return credential ? [credential] : [];
  } catch {
    return [];
  }
}

/** Read and validate afresh; callers may retry a concurrent file read/parse failure. */
export async function readCodexCredentialFile(
  environment: NodeJS.ProcessEnv,
): Promise<HarnessCredentialTransfer | undefined> {
  const home = environment.CODEX_HOME ?? path.join(environment.HOME ?? os.homedir(), ".codex");
  const auth: unknown = JSON.parse(await readFile(path.join(home, "auth.json"), "utf8"));
  return parseCodexCredentialPayload(auth);
}
