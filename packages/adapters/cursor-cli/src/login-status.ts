import { runInstallationCommand } from "@codexhost/harness-discovery";
import { cursorInvocation } from "./command.js";

// Inspect the same CLI that will run ACP. Never return raw output or initiate a login.
export async function cursorNativeLogin(
  environment: NodeJS.ProcessEnv,
  command: string | undefined,
  cwd?: string,
  timeoutMs = 5_000,
): Promise<{ email: string | undefined } | null> {
  if (environment.CURSOR_API_KEY?.trim() || environment.CURSOR_AUTH_TOKEN?.trim()) return null;
  try {
    const status = cursorInvocation(environment, command, ["status", "--format", "json"]);
    const output = await runInstallationCommand(
      status.command,
      status.arguments,
      { ...environment, NO_OPEN_BROWSER: "1" },
      Math.min(timeoutMs, 5_000),
      cwd,
    );
    const login = JSON.parse(output);
    if (login?.isAuthenticated !== true || login.hasAccessToken !== true) return null;
    const userInfo = login.userInfo;
    if (!userInfo || typeof userInfo !== "object" || Array.isArray(userInfo)) return null;
    const record = userInfo as Record<string, unknown>;
    const email =
      typeof record.email === "string" && record.email.trim()
        ? record.email.trim().toLowerCase()
        : undefined;
    const hasIdentity =
      email !== undefined ||
      ["id", "sub", "userId", "name"].some((field) => {
        const value = record[field];
        return (
          (typeof value === "string" && value.trim().length > 0) ||
          (typeof value === "number" && Number.isFinite(value))
        );
      });
    if (!hasIdentity) return null;
    return { email };
  } catch {
    // Older CLIs may lack JSON status. Preserve the original ACP error.
    return null;
  }
}
