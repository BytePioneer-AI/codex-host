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
      environment,
      Math.min(timeoutMs, 5_000),
      cwd,
    );
    const login = JSON.parse(output);
    if (login?.isAuthenticated !== true || login.hasAccessToken !== true) return null;
    const email = login.userInfo?.email;
    return { email: typeof email === "string" ? email.trim().toLowerCase() : undefined };
  } catch {
    // Older CLIs may lack JSON status. Preserve the original ACP error.
    return null;
  }
}
