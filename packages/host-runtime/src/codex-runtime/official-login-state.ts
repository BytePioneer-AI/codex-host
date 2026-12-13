import { readFile } from "node:fs/promises";
import path from "node:path";

export type OfficialCodexLoginState = "loggedIn" | "notLoggedIn";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Read the official Codex login state afresh from `auth.json` in the given
 * Codex home. No subprocess and no exit-code inference: a missing,
 * unreadable, invalid, or credential-less file means not logged in.
 */
export async function readOfficialCodexLoginState(
  codexHome: string,
): Promise<OfficialCodexLoginState> {
  try {
    const auth: unknown = JSON.parse(await readFile(path.join(codexHome, "auth.json"), "utf8"));
    if (!isRecord(auth)) return "notLoggedIn";
    if (typeof auth.OPENAI_API_KEY === "string" && auth.OPENAI_API_KEY.length > 0) {
      return "loggedIn";
    }
    const tokens = auth.tokens;
    if (!isRecord(tokens)) return "notLoggedIn";
    const values = [tokens.access_token, tokens.refresh_token, tokens.account_id];
    return values.every((value) => typeof value === "string" && value.length > 0)
      ? "loggedIn"
      : "notLoggedIn";
  } catch {
    return "notLoggedIn";
  }
}
