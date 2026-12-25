import { writeFile } from "node:fs/promises";
import path from "node:path";

export async function unifiedFixture(home: string, source: string) {
  const unified = {
    oidc_issuer: "https://cursor.com",
    api_origin: "https://api2.cursor.sh",
    auth_mode: "oidc",
    key: "fixture-only",
  };
  await writeFile(path.join(home, "auth.json"), JSON.stringify({ unified }));
  const command = path.join(home, process.platform === "win32" ? "grok.cmd" : "grok");
  const script = path.join(home, "fixture.cjs");
  await writeFile(
    command,
    process.platform === "win32"
      ? `@"${process.execPath}" "${script}" %*\r\n`
      : `#!/bin/sh\n"${process.execPath}" "${script}" "$@"\n`,
    { mode: 0o755 },
  );
  await writeFile(script, source);
  return { command, environment: { GROK_HOME: home } };
}
